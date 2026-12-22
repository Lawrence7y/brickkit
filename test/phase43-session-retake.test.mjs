// Phase 43D：网页会话补拍的真实 HTTP 登记、受控清单原子追加与消歧摘要存盘回归。
//
// 本文件只使用本地仓库 Node 与仓库内已安装依赖；不联网、不构建、不改旧会话。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

import { disambiguateParts } from '../src/core/photos/disambiguate-parts.js';

import { startFromArgs } from '../tools/session-serve.mjs';
import {
  RETAKE_KIND, createRetakeExecutor, imageDimensions, parseRetakeParams, ANGLE_LIMITS, verifyImageBytes,
} from '../tools/session-retake.mjs';
import {
  PART_REVIEW_KIND, createPartReviewExecutor, summarizeReview, validateDisambiguation,
} from '../tools/session-part-review.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quietLog = { log() {}, warn() {}, error() {} };
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

async function png(width, height, rgb = [180, 80, 60]) {
  const raw = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    raw[i * 4] = rgb[0]; raw[i * 4 + 1] = rgb[1]; raw[i * 4 + 2] = rgb[2]; raw[i * 4 + 3] = 255;
  }
  return sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

function fixtureModel() {
  return {
    format: 'brickkit-model',
    meta: { name: 'phase43-retake', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', at: [0, 0, 0], color: 1, locked: true },
      { id: 'p2', part: '3003', at: [6, 0, 0], color: 3 },
    ],
  };
}

async function writeFixture(root, sessionId) {
  const sessionDir = path.join(root, 'work', sessionId);
  const photosDir = path.join(sessionDir, 'photos');
  const loopDir = path.join(sessionDir, 'loop');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(loopDir, { recursive: true });
  const model = fixtureModel();
  const modelBytes = Buffer.from(`${JSON.stringify(model, null, 2)}\n`);
  fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), modelBytes);
  const files = [];
  for (const [name, color] of [['old_a.png', [200, 70, 60]], ['old_b.png', [60, 90, 200]]]) {
    const bytes = await png(48, 48, color);
    fs.writeFileSync(path.join(photosDir, name), bytes);
    files.push({ name, bytes });
  }
  const oldPhotos = files.map((f, i) => ({
    id: `old_${i}`,
    file: f.name,
    kind: 'exterior',
    azimuth: i * 90,
    elevation: 0,
    roll: 0,
    poseSource: 'measured',
    width: 48,
    height: 48,
    sha256: sha256(f.bytes),
    foregroundMask: { file: `mask_${i}.png`, sha256: 'a'.repeat(64), reviewed: true },
    metadata: { keep: `tag-${i}` },
    truth: { preserved: true },
  }));
  const manifest = { format: 'brickbuild-photos', version: '0.2', model: sessionId, photos: oldPhotos };
  const manifestFile = path.join(loopDir, 'photos.json');
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(manifestFile, manifestBytes);
  return { sessionDir, photosDir, manifestFile, manifest, manifestBytes, model, modelBytes, oldPhotos };
}

async function start(root, sessionId, options = {}) {
  return startFromArgs(
    ['--session', sessionId, '--port', '0', '--poll-ms', '0', '--root', root],
    { root, log: quietLog, ...options },
  );
}

function baseUrl(run) {
  return `http://127.0.0.1:${run.port}`;
}

async function httpJson(run, method, p, body) {
  const r = await fetch(baseUrl(run) + p, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await r.json(); } catch { /* keep null */ }
  return { status: r.status, body: json };
}

async function httpUpload(run, name, bytes) {
  const r = await fetch(`${baseUrl(run)}/api/photos?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'content-type': 'image/png' },
    body: bytes,
  });
  let json = null;
  try { json = await r.json(); } catch { /* keep null */ }
  return { status: r.status, body: json };
}

async function enqueueAndRun(run, kind, params) {
  const queued = await httpJson(run, 'POST', '/api/tasks', { kind, params });
  assert.equal(queued.status, 201, JSON.stringify(queued.body));
  const done = await httpJson(run, 'POST', `/api/tasks/${encodeURIComponent(queued.body.task.id)}/run`);
  assert.equal(done.status, 200, JSON.stringify(done.body));
  return done.body.task;
}

function sameBytes(a, b) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
}

test('43D-1: 参数白名单、角度范围、真实图片尺寸与完整解码', async () => {
  assert.deepEqual(
    parseRetakeParams({ photoSha256: 'a'.repeat(64), azimuth: 0, elevation: -90, roll: 180 }),
    { photoSha256: 'a'.repeat(64), azimuth: 0, elevation: -90, roll: 180 },
  );
  for (const params of [
    {}, { photoSha256: 'A'.repeat(64), azimuth: 0, elevation: 0, roll: 0 },
    { photoSha256: 'a'.repeat(63), azimuth: 0, elevation: 0, roll: 0 },
    { photoSha256: 'a'.repeat(64), azimuth: 361, elevation: 0, roll: 0 },
    { photoSha256: 'a'.repeat(64), azimuth: 0, elevation: 91, roll: 0 },
    { photoSha256: 'a'.repeat(64), azimuth: 0, elevation: 0, roll: -181 },
    { photoSha256: 'a'.repeat(64), azimuth: NaN, elevation: 0, roll: 0 },
    { photoSha256: 'a'.repeat(64), azimuth: Infinity, elevation: 0, roll: 0 },
    { photoSha256: 'a'.repeat(64), azimuth: 0, elevation: 0, roll: 0, file: '../secret.png' },
    { photoSha256: 'a'.repeat(64), azimuth: 0, elevation: 0, roll: 0, model: { parts: [] } },
    { photoSha256: 'a'.repeat(64), azimuth: 0, elevation: 0, roll: 0, kind: 'exterior' },
    { photoSha256: 'a'.repeat(64), azimuth: 0, elevation: 0, roll: 0, source: 'planned' },
  ]) {
    assert.throws(() => parseRetakeParams(params), (err) => err?.code === 'invalid-register-params');
  }
  assert.deepEqual(ANGLE_LIMITS, {
    azimuth: { min: 0, max: 360 }, elevation: { min: -90, max: 90 }, roll: { min: -180, max: 180 },
  });
  const realPng = await png(37, 19);
  assert.deepEqual(imageDimensions(realPng), { width: 37, height: 19 });
  const decodedPng = await verifyImageBytes(realPng);
  assert.equal(decodedPng.width, 37);
  assert.equal(decodedPng.height, 19);
  assert.equal(decodedPng.format, 'png');
  const jpeg = await sharp(realPng).jpeg().toBuffer();
  assert.deepEqual(await verifyImageBytes(jpeg), { width: 37, height: 19, format: 'jpeg' });
  const webp = await sharp(realPng).webp().toBuffer();
  assert.deepEqual(await verifyImageBytes(webp), { width: 37, height: 19, format: 'webp' });
  const fake = realPng.subarray(0, 33);
  assert.deepEqual(imageDimensions(fake), { width: 37, height: 19 }, '文件头本身仍能被读取');
  await assert.rejects(verifyImageBytes(fake), (err) => err.code === 'image-decode-failed');
});

test('43D-2: 真实 HTTP 上传→登记→重读，旧条目逐项一致，重复/越界/换版失败', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-43d-http-'));
  const sessionId = 'retake-http';
  const fx = await writeFixture(root, sessionId);
  const run = await start(root, sessionId);
  t.after(async () => {
    await run.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });
  const sessionLockBefore = fs.readFileSync(path.join(fx.sessionDir, '.session.lock'), 'utf8');

  const uploadedBytes = await png(64, 32, [90, 170, 40]);
  const uploaded = await httpUpload(run, 'retake-top.png', uploadedBytes);
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  assert.equal(uploaded.body.sha256, sha256(uploadedBytes));
  assert.equal(uploaded.body.file, 'retake-top.png');

  const task = await enqueueAndRun(run, RETAKE_KIND, {
    photoSha256: uploaded.body.sha256, azimuth: 35, elevation: 75, roll: -12,
  });
  assert.equal(task.status, 'ok', JSON.stringify(task.error));
  assert.equal(task.result.stage, RETAKE_KIND);
  assert.notEqual(task.result.stage, PART_REVIEW_KIND);
  assert.equal(task.result.ok, true);
  assert.equal(task.result.photoSha256, uploaded.body.sha256);
  assert.equal(task.result.azimuth, 35);
  assert.equal(task.result.elevation, 75);
  assert.equal(task.result.roll, -12);
  assert.equal(task.result.kind, 'top');
  assert.equal(task.result.width, 64);
  assert.equal(task.result.height, 32);
  assert.match(task.result.photoId, /^retake_[0-9a-f]{16}(?:_\d+)?$/);
  assert.ok(!JSON.stringify(task.result).includes(fx.sessionDir));
  assert.ok(!JSON.stringify(task.result).includes('retake-top.png'));

  const after = readJson(fx.manifestFile);
  assert.deepEqual(after.photos.slice(0, fx.oldPhotos.length), fx.oldPhotos, '原清单条目必须逐项保留');
  assert.equal(after.photos.length, fx.oldPhotos.length + 1);
  const row = after.photos[after.photos.length - 1];
  assert.equal(row.file, 'retake-top.png');
  assert.equal(row.sha256, uploaded.body.sha256);
  assert.equal(row.kind, 'top');
  assert.equal(row.azimuth, 35);
  assert.equal(row.elevation, 75);
  assert.equal(row.roll, -12);
  assert.equal(row.width, 64);
  assert.equal(row.height, 32);
  assert.equal(row.poseSource, 'measured');
  assert.equal(row.angleSource, 'manual-measured');
  assert.equal(row.measuredBy, 'human');
  assert.match(row.source, /manual/);
  assert.equal(row.foregroundMask, undefined, '登记不得伪造掩膜审核');

  const info = await httpJson(run, 'GET', '/api/info');
  assert.equal(info.status, 200);
  const infoPhoto = info.body.photos.find((p) => p.file === 'retake-top.png');
  assert.ok(infoPhoto, '/api/info 必须回传新照片');
  assert.equal(infoPhoto.azimuth, 35);
  assert.equal(infoPhoto.elevation, 75);
  assert.equal(infoPhoto.roll, -12);
  assert.equal(infoPhoto.kind, 'top');
  assert.equal(infoPhoto.id, row.id);

  const manifestAfterFirst = fs.readFileSync(fx.manifestFile, 'utf8');
  const duplicate = await enqueueAndRun(run, RETAKE_KIND, {
    photoSha256: uploaded.body.sha256, azimuth: 10, elevation: 0, roll: 0,
  });
  assert.equal(duplicate.status, 'failed');
  assert.equal(duplicate.error.code, 'photo-already-registered');
  assert.equal(fs.readFileSync(fx.manifestFile, 'utf8'), manifestAfterFirst);

  const outOfRange = await enqueueAndRun(run, RETAKE_KIND, {
    photoSha256: 'b'.repeat(64), azimuth: 999, elevation: 0, roll: 0,
  });
  assert.equal(outOfRange.status, 'failed');
  assert.equal(outOfRange.error.code, 'invalid-register-params');
  assert.equal(fs.readFileSync(fx.manifestFile, 'utf8'), manifestAfterFirst);

  const fakeImage = uploadedBytes.subarray(0, 33);
  const fakeUpload = await httpUpload(run, 'fake-retake.png', fakeImage);
  assert.equal(fakeUpload.status, 201, '上传嗅探只看文件头，伪图会先被存到 store');
  const fakeTask = await enqueueAndRun(run, RETAKE_KIND, {
    photoSha256: fakeUpload.body.sha256, azimuth: 10, elevation: 0, roll: 0,
  });
  assert.equal(fakeTask.status, 'failed');
  assert.equal(fakeTask.error.code, 'image-decode-failed');
  assert.equal(fs.readFileSync(fx.manifestFile, 'utf8'), manifestAfterFirst);

  const secondBytes = await png(40, 40, [10, 20, 200]);
  const second = await httpUpload(run, 'retake-second.png', secondBytes);
  assert.equal(second.status, 201);
  const beforeConcurrent = await httpJson(run, 'POST', '/api/tasks', {
    kind: RETAKE_KIND,
    params: { photoSha256: second.body.sha256, azimuth: 120, elevation: 10, roll: 0 },
  });
  assert.equal(beforeConcurrent.status, 201);
  const third = await httpUpload(run, 'retake-third.png', await png(41, 41, [210, 20, 90]));
  assert.equal(third.status, 201);
  const stale = await httpJson(run, 'POST', `/api/tasks/${beforeConcurrent.body.task.id}/run`);
  assert.equal(stale.status, 200);
  assert.equal(stale.body.task.status, 'stale', '入队后上传换版必须让登记任务失效');
  assert.equal(fs.readFileSync(fx.manifestFile, 'utf8'), manifestAfterFirst);

  assert.equal(fs.readFileSync(path.join(fx.sessionDir, 'model.brick.json'), 'utf8'), fx.modelBytes.toString('utf8'));
  assert.equal(fs.readFileSync(path.join(fx.sessionDir, '.session.lock'), 'utf8'), sessionLockBefore);
  assert.deepEqual(readJson(fx.manifestFile).photos.slice(0, fx.oldPhotos.length), fx.oldPhotos);
});

/** 直接调用执行器的失败路径：每个用例单独目录，避免影响真实会话测试。 */
async function directFailure(t, expectedCode, mutate) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-43d-direct-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fx = await writeFixture(root, 'retake-direct');
  const candidateBytes = await png(24, 18, [1, 99, 7]);
  fs.writeFileSync(path.join(fx.photosDir, 'candidate.png'), candidateBytes);
  const versions = {
    model: { sha: sha256(fx.modelBytes), n: 1, present: true },
    photos: { hash: 'photo-hash', version: 1, count: 3 },
  };
  const store = {
    getVersions: () => versions,
    listPhotoFiles: () => [
      ...fx.oldPhotos.map((p) => ({ file: p.file, sha256: p.sha256, bytes: 48 * 48 })),
      { file: 'candidate.png', sha256: sha256(candidateBytes), bytes: candidateBytes.length },
    ],
  };
  const ctx = {
    sessionId: 'retake-direct',
    task: { sessionId: 'retake-direct', inputVersion: { modelSha: versions.model.sha, photoHash: 'photo-hash' } },
    paths: { sessionDir: fx.sessionDir, photosDir: fx.photosDir, root: ROOT },
    store,
    params: { photoSha256: sha256(candidateBytes), azimuth: 90, elevation: 10, roll: 0 },
  };
  mutate(fx, ctx, candidateBytes);
  await assert.rejects(createRetakeExecutor()(ctx), (err) => {
    assert.equal(err.code, expectedCode, err.message);
    return true;
  });
}

const rewriteManifest = (fx, patch) => {
  const parsed = readJson(fx.manifestFile);
  patch(parsed);
  fs.writeFileSync(fx.manifestFile, `${JSON.stringify(parsed, null, 2)}\n`);
};

test('43D-3: 失败关闭——无模型、无清单、未标定、缺图、摘要不符、逃逸、无候选', async (t) => {
  await directFailure(t, 'model-missing', (fx, ctx) => {
    const versions = ctx.store.getVersions();
    versions.model.present = false;
    versions.model.sha = null;
    ctx.task.inputVersion.modelSha = null;
  });
  await directFailure(t, 'manifest-missing', (fx) => fs.unlinkSync(fx.manifestFile));
  await directFailure(t, 'manifest-unreadable', (fx) => fs.writeFileSync(fx.manifestFile, '{bad json'));
  await directFailure(t, 'manifest-uncalibrated', (fx) => rewriteManifest(fx, (m) => { delete m.photos[0].roll; }));
  await directFailure(t, 'manifest-photo-missing', (fx) => fs.unlinkSync(path.join(fx.photosDir, 'old_a.png')));
  await directFailure(t, 'manifest-photo-hash-mismatch', (fx) => rewriteManifest(fx, (m) => { m.photos[0].sha256 = 'c'.repeat(64); }));
  await directFailure(t, 'directory-escape', (fx) => rewriteManifest(fx, (m) => { m.photos[0].file = '../outside.png'; }));
  await directFailure(t, 'photo-not-found', (fx, ctx) => { ctx.params.photoSha256 = 'd'.repeat(64); });
  await directFailure(t, 'photo-already-registered', (fx, ctx, bytes) => rewriteManifest(fx, (m) => {
    m.photos.push({
      id: 'already', file: 'candidate.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0,
      poseSource: 'measured', width: 24, height: 18, sha256: sha256(bytes),
    });
  }));
});

test('43D-3b: 清单在追加前被并发编辑时失败，不覆盖用户编辑', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-43d-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fx = await writeFixture(root, 'retake-race');
  const candidateBytes = await png(20, 20, [7, 7, 7]);
  fs.writeFileSync(path.join(fx.photosDir, 'candidate.png'), candidateBytes);
  const versions = {
    model: { sha: sha256(fx.modelBytes), n: 1, present: true },
    photos: { hash: 'photo-hash', version: 1, count: 3 },
  };
  let reads = 0;
  const store = {
    getVersions: () => {
      reads += 1;
      if (reads === 4) {
        const parsed = readJson(fx.manifestFile);
        parsed.note = '用户并发编辑';
        fs.writeFileSync(fx.manifestFile, `${JSON.stringify(parsed, null, 2)}\n`);
      }
      return versions;
    },
    listPhotoFiles: () => [
      ...fx.oldPhotos.map((p) => ({ file: p.file, sha256: p.sha256, bytes: 48 * 48 })),
      { file: 'candidate.png', sha256: sha256(candidateBytes), bytes: candidateBytes.length },
    ],
  };
  const ctx = {
    sessionId: 'retake-race',
    task: { sessionId: 'retake-race', inputVersion: { modelSha: versions.model.sha, photoHash: 'photo-hash' } },
    paths: { sessionDir: fx.sessionDir, photosDir: fx.photosDir, root: ROOT },
    store,
    params: { photoSha256: sha256(candidateBytes), azimuth: 90, elevation: 0, roll: 0 },
  };
  await assert.rejects(createRetakeExecutor()(ctx), (err) => err.code === 'manifest-changed');
  assert.equal(readJson(fx.manifestFile).note, '用户并发编辑');
  assert.equal(readJson(fx.manifestFile).photos.length, fx.oldPhotos.length, '失败不得追加新行');
});

function disambiguationReport() {
  return {
    ok: true,
    errors: [],
    warnings: [],
    stats: { inputs: { partIds: [] } },
    physical: {
      hypotheses: [
        { id: 'h1', changes: [{ partId: 'p1', after: { part: '3001', at: [0, 0, 0] } }] },
        { id: 'h2', changes: [{ partId: 'p2', after: { part: '3039', at: [6, 0, 0] } }] },
      ],
      stats: { evaluated: 2, truncated: false },
      blocked: [],
    },
    ranking: {
      decision: 'review-candidate',
      bestId: 'h1',
      ranked: [
        { id: 'h1', rank: 1, score: 0.7, support: 3, regress: 1, views: 4, verdict: 'improved' },
        { id: 'h2', rank: 2, score: 0.6, support: 2, regress: 2, views: 3, verdict: 'mixed' },
      ],
      reasons: ['原排名接近'],
      truncated: false,
    },
    fineGeometry: {
      ok: true,
      available: true,
      errors: [],
      warnings: [],
      rows: [{ id: 'h1', delta: -0.1, support: 1, regress: 2, views: 3 }, { id: 'h2', delta: 0.5, support: 3, regress: 0, views: 3 }],
      stats: { candidates: 2, candidatesEvaluated: 2, candidatesSkipped: [], truncated: false },
      limitations: [],
      truncated: false,
      identityAccepted: false,
      applied: 0,
    },
    selection: { selectedPartIds: ['p1', 'p2'], suspects: [], blocked: false, reasons: ['/private/证据不足'] },
    retakes: { suggestions: [{ kind: 'detail', partIds: ['p2'], reason: '/private/需补拍' }] },
    disambiguation: {
      ok: true,
      decision: 'review-candidate',
      bestId: 'h2',
      ranked: [
        { id: 'h2', baseRank: 2, rank: 1, delta: 0.5, support: 3, regress: 0, reasons: ['三角面支持'] },
        { id: 'h1', baseRank: 1, rank: 2, delta: -0.1, support: 1, regress: 2, reasons: ['精细证据回退'] },
      ],
      reasons: ['精细投影改变排序'],
      usedFine: true,
      truncated: false,
      identityAccepted: false,
      applied: 0,
    },
    limitations: [],
    applied: 0,
    identityAccepted: false,
  };
}

test('43D-4: 消歧协议失败关闭，摘要保留旧字段并新增排序字段', () => {
  const report = disambiguationReport();
  const model = fixtureModel();
  const binding = { modelSha: 'a'.repeat(64), photoHash: 'b'.repeat(64) };
  const summary = summarizeReview(report, model, binding, { mode: 'auto', storageSafe: true });
  assert.equal(summary.ok, true);
  assert.equal(summary.decision, 'review-candidate');
  assert.equal(summary.bestId, 'h2');
  assert.equal(summary.baseDecision, 'review-candidate');
  assert.equal(summary.baseBestId, 'h1');
  assert.equal(summary.usedFine, true);
  assert.equal(summary.truncated, false);
  assert.equal(summary.candidates[0].id, 'h2');
  assert.equal(summary.candidates[0].rank, 1);
  assert.equal(summary.candidates[0].baseRank, 2);
  assert.equal(summary.candidates[0].fineDelta, 0.5);
  assert.equal(summary.candidates[1].id, 'h1');
  assert.equal(summary.candidates[1].rank, 2);
  assert.equal(summary.candidateChanges[0].candidateId, 'h2');
  assert.ok(summary.reasons.includes('精细投影改变排序'));
  assert.doesNotMatch(JSON.stringify(summary), /\/private|C:\\secret/);

  const old = disambiguationReport();
  delete old.disambiguation;
  const legacy = summarizeReview(old, model, binding, { storageSafe: true });
  assert.equal(legacy.bestId, 'h1');
  assert.equal(legacy.baseBestId, 'h1');
  assert.equal(legacy.usedFine, false);
  assert.equal(legacy.candidates[0].rank, 1);
  assert.equal(legacy.candidates[0].baseRank, 1);
  assert.equal(legacy.candidates[0].fineDelta, null);

  const mutations = [
    ['身份确认', (d) => { d.identityAccepted = true; }, 'read-only-violation'],
    ['写回模型', (d) => { d.applied = 1; }, 'read-only-violation'],
    ['未知候选', (d) => { d.bestId = 'ghost'; d.ranked[0].id = 'ghost'; }, 'disambiguation-protocol'],
    ['截断绕过', (d) => { d.ranked.pop(); d.truncated = false; }, 'disambiguation-ranked-incomplete'],
    ['重复 rank', (d) => { d.ranked[1].rank = 1; }, 'disambiguation-rank-invalid'],
    ['负票数', (d) => { d.ranked[1].regress = -1; }, 'disambiguation-metrics-invalid'],
    ['缺字段', (d) => { delete d.usedFine; }, 'disambiguation-protocol'],
  ];
  for (const [name, patch, code] of mutations) {
    const bad = disambiguationReport();
    patch(bad.disambiguation);
    assert.throws(() => validateDisambiguation(bad.disambiguation, { knownIds: ['h1', 'h2'], fine: bad.fineGeometry, report: bad }),
      (err) => err.code === code, name);
  }
  const contradiction = (overrides = {}) => ({
    ok: true,
    physical: { hypotheses: [{ id: 'h', changes: [{ partId: 'p1', after: { part: '3001' } }] }], stats: { truncated: false } },
    ranking: { decision: 'ambiguous', bestId: null, ranked: [{ id: 'h', verdict: 'inconclusive' }], reasons: [], truncated: false },
    fineGeometry: {
      ok: true, available: true, errors: [], warnings: [], truncated: false,
      rows: [{ id: 'h', delta: 50, support: 2, regress: 0, views: 3 }],
      stats: { candidates: 1, candidatesEvaluated: 1, candidatesSkipped: [], truncated: false },
      limitations: [], identityAccepted: false, applied: 0,
    },
    disambiguation: {
      ok: true, decision: 'review-candidate', bestId: 'h',
      ranked: [{ id: 'h', rank: 1, baseRank: 1, delta: 50, support: 2, regress: 0, reasons: [] }],
      reasons: [], usedFine: true, truncated: false, identityAccepted: false, applied: 0,
      ...(overrides.disambiguation || {}),
    },
    ...(overrides.top || {}),
  });
  const badCases = [
    ['不存在但未截断', contradiction({ disambiguation: { bestId: 'missing' } }), 'disambiguation-best-id-invalid'],
    ['物理截断仍唯一', contradiction({ top: { physical: { ...contradiction().physical, stats: { truncated: true } } } }), 'disambiguation-decision-truncated'],
    ['基础排名截断仍唯一', contradiction({ top: { ranking: { ...contradiction().ranking, truncated: true } } }), 'disambiguation-decision-truncated'],
    ['消歧截断仍唯一', contradiction({ disambiguation: { truncated: true } }), 'disambiguation-decision-truncated'],
  ];
  for (const [name, report, code] of badCases) {
    assert.throws(() => summarizeReview(report, model, binding), (err) => err.code === code, name);
  }
  const fineMissing = contradiction();
  fineMissing.fineGeometry.rows.pop();
  assert.throws(() => validateDisambiguation(fineMissing.disambiguation, { knownIds: ['h'], fine: fineMissing.fineGeometry, report: fineMissing }),
    (err) => err.code === 'disambiguation-fine-unavailable');
  const fineError = contradiction();
  fineError.fineGeometry.errors.push({ code: 'decode-failed', msg: '坏图' });
  assert.throws(() => validateDisambiguation(fineError.disambiguation, { knownIds: ['h'], fine: fineError.fineGeometry, report: fineError }),
    (err) => err.code === 'disambiguation-fine-unavailable');
  const fineSkip = contradiction();
  fineSkip.fineGeometry.stats.candidatesSkipped = [{ id: 'h', reason: 'missing-dat' }];
  assert.throws(() => validateDisambiguation(fineSkip.disambiguation, { knownIds: ['h'], fine: fineSkip.fineGeometry, report: fineSkip }),
    (err) => err.code === 'disambiguation-fine-unavailable');
  const fineDup = contradiction();
  fineDup.fineGeometry.rows.push({ ...fineDup.fineGeometry.rows[0] });
  assert.throws(() => validateDisambiguation(fineDup.disambiguation, { knownIds: ['h'], fine: fineDup.fineGeometry, report: fineDup }),
    (err) => err.code === 'disambiguation-fine-unavailable');
  const noFineMetrics = contradiction();
  noFineMetrics.disambiguation.usedFine = false;
  assert.throws(() => validateDisambiguation(noFineMetrics.disambiguation, { knownIds: ['h'], fine: noFineMetrics.fineGeometry, report: noFineMetrics }),
    (err) => err.code === 'disambiguation-metrics-invalid');
  const abstention = {
    ok: true,
    physical: { hypotheses: [], stats: { truncated: false } },
    ranking: { decision: 'insufficient', bestId: null, ranked: [], reasons: ['no-auto-targets'], truncated: false },
    disambiguation: { ok: true, decision: 'insufficient', bestId: null, ranked: [], reasons: ['no-hypotheses'], usedFine: false, truncated: false, identityAccepted: false, applied: 0 },
  };
  const abstained = summarizeReview(abstention, model, binding);
  assert.equal(abstained.decision, 'insufficient');
  assert.equal(abstained.bestId, null);
  assert.equal(abstained.usedFine, false);

  const okFalse = disambiguationReport();
  okFalse.disambiguation.ok = false;
  okFalse.disambiguation.decision = 'insufficient';
  okFalse.disambiguation.bestId = null;
  okFalse.disambiguation.ranked = [];
  const disabled = validateDisambiguation(okFalse.disambiguation, { knownIds: ['h1', 'h2'], fine: okFalse.fineGeometry, report: okFalse });
  assert.equal(disabled.available, false);
  assert.equal(summarizeReview(okFalse, model, binding).bestId, 'h1');
});

test('43D-4b: 真实 43A disambiguateParts 输出可直接通过摘要协议', () => {
  const model = fixtureModel();
  const hypotheses = [
    { id: 'A', changes: [{ partId: 'p1', after: { part: '3001', at: [0, 0, 0] } }] },
    { id: 'B', changes: [{ partId: 'p2', after: { part: '3039', at: [6, 0, 0] } }] },
  ];
  const ranking = {
    ok: true, errors: [], warnings: [], decision: 'ambiguous', bestId: null, truncated: false,
    ranked: [
      { id: 'A', score: 1, support: 0, regress: 0, verdict: 'inconclusive', reasons: ['identical-projection'], views: [] },
      { id: 'B', score: 1, support: 0, regress: 0, verdict: 'inconclusive', reasons: ['identical-projection'], views: [] },
    ],
    reasons: ['no-unique-winner'], stats: {}, identityAccepted: false, applied: 0,
  };
  const view = (group, verdict, delta) => ({
    photoId: `p-${group}`, group, verdict, delta,
    gained: verdict === 'support' ? delta : 0, lost: verdict === 'regression' ? -delta : 0,
    clipped: false, reasons: [],
  });
  const fine = {
    ok: true, available: true, errors: [], warnings: [], truncated: false,
    rows: [
      { id: 'A', delta: 120, support: 2, regress: 0, views: [view(1, 'support', 60), view(2, 'support', 60)] },
      { id: 'B', delta: 0, support: 0, regress: 0, views: [view(1, 'neutral', 0), view(2, 'neutral', 0)] },
    ],
    stats: {
      candidates: 2, candidatesEvaluated: 2, candidatesSkipped: [], truncated: false,
      usableViews: 2, independentViewGroups: 2, maxCandidates: 8,
    },
    limitations: [], identityAccepted: false, applied: 0,
  };
  const real = disambiguateParts(model, {}, [], hypotheses, ranking, fine);
  assert.equal(real.ok, true, JSON.stringify(real));
  assert.equal(real.usedFine, true);
  assert.equal(real.decision, 'review-candidate');
  assert.equal(real.bestId, 'A');
  const report = {
    ok: true, errors: [], warnings: [],
    physical: { hypotheses, stats: { evaluated: 2, truncated: false }, blocked: [] },
    ranking, fineGeometry: fine, disambiguation: real,
  };
  const summary = summarizeReview(report, model, { modelSha: 'a'.repeat(64), photoHash: 'b'.repeat(64) });
  assert.equal(summary.bestId, 'A');
  assert.equal(summary.usedFine, true);
  assert.equal(summary.candidates[0].id, 'A');
  assert.equal(summary.candidates[0].fineDelta, 120);
});

test('43D-5: 真实 HTTP 复核任务使用消歧选项，候选与变更明细能完整存盘', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-43d-review-'));
  const sessionId = 'review-disambiguation';
  await writeFixture(root, sessionId);
  let seenOptions = null;
  const executors = {
    [PART_REVIEW_KIND]: createPartReviewExecutor({
      review: async (model, photoSet, catalog, options) => {
        seenOptions = options;
        return disambiguationReport();
      },
      catalogLoader: async () => ({ parts: {}, colors: {} }),
    }),
  };
  const run = await start(root, sessionId, { executors });
  t.after(async () => {
    await run.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });
  const task = await enqueueAndRun(run, PART_REVIEW_KIND, { autoTargets: true });
  assert.equal(task.status, 'ok', JSON.stringify(task.error));
  assert.ok(seenOptions, '真实 runner 选项必须被捕获');
  assert.equal(seenOptions.disambiguate, true);
  assert.equal(seenOptions.autoTargets, true);
  assert.equal(seenOptions.adaptive, true);
  assert.equal(seenOptions.fineGeometry, true);
  assert.equal(seenOptions.partIds, undefined);
  assert.equal(task.result.stage, PART_REVIEW_KIND);
  assert.equal(task.result.ok, true);
  assert.equal(task.result.bestId, 'h2');
  assert.equal(task.result.baseBestId, 'h1');
  assert.equal(task.result.usedFine, true);
  assert.equal(task.result.candidates[0].rank, 1);
  assert.equal(task.result.candidates[0].baseRank, 2);
  assert.equal(task.result.candidates[0].fineDelta, 0.5);
  assert.ok(task.result.candidateChanges.length >= 2, '存盘后仍须保留 candidateChanges');
  assert.equal(task.result.candidateChanges[0].candidateId, 'h2');
  assert.doesNotMatch(JSON.stringify(task.result), /\/private/);
});

test('43D-6: --no-executors 不注册补拍登记任务', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-43d-none-'));
  const sessionId = 'retake-none';
  await writeFixture(root, sessionId);
  const run = await start(root, sessionId, { executors: {} });
  t.after(async () => {
    await run.close().catch(() => {});
    fs.rmSync(root, { recursive: true, force: true });
  });
  const list = await httpJson(run, 'GET', '/api/tasks');
  assert.deepEqual(list.body.executors, []);
  const queued = await httpJson(run, 'POST', '/api/tasks', {
    kind: RETAKE_KIND,
    params: { photoSha256: 'a'.repeat(64), azimuth: 0, elevation: 0, roll: 0 },
  });
  assert.equal(queued.status, 400);
  assert.equal(queued.body.code, 'unknown-kind');
});
