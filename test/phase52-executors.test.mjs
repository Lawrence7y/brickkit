// Phase 52C：固定白名单循环执行器与编排器的回归测试。
//
// 覆盖（contract C）：
//   · 固定白名单 photo-register-retake -> photo-part-review -> review-global-assembly 与严格顺序；
//   · 参数白名单（retake/part-review 复用既有解析器，global 用新解析器）；
//   · 幂等（显式 idempotencyKey 与 advance 派生键两条路径）；
//   · 版本冲突（expect 不一致 409、登记成功后重读当前版本、跨版本确认拒绝）；
//   · 失败/stale/interrupted(ccancelled) 不自动重试、只能显式恢复入队；
//   · 确认/拒绝只写 append-only cycle 决策与 corrections.resolution，绝不写模型；
//   · review-global-assembly 只读执行器的安全字段（identityAccepted:false / applied:0、路径清洗、有界行）。
//
// 全程使用真实 createSessionStore + createTaskManager（contract C：真实 task manager/executor 注入），
// 只有重的复核/求解实现用注入替身；不联网、不读隔离集。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import sharp from 'sharp';

import { createSessionStore } from '../src/core/session-store.js';
import { createTaskManager } from '../src/core/session-tasks.js';
import {
  CYCLE_SEQUENCE, CYCLE_KINDS, GLOBAL_REVIEW_KIND, PART_REVIEW_KIND, RETAKE_KIND,
  createCycleExecutors, createCycleOrchestrator, createGlobalAssemblyReviewExecutor,
  parseGlobalReviewParams,
} from '../tools/session-cycle-executors.mjs';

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

function fixtureModel(tag = 'a') {
  return {
    format: 'brickkit-model',
    meta: { name: `phase52-executors-${tag}`, front: '+z' },
    parts: [
      { id: 'p1', part: '3001', at: [0, 0, 0], color: 1, locked: true },
      { id: 'p2', part: '3003', at: [6, 0, 0], color: 3 },
    ],
  };
}

async function writeFixture(root, sessionId, photoCount = 2) {
  const sessionDir = path.join(root, 'work', sessionId);
  const photosDir = path.join(sessionDir, 'photos');
  const loopDir = path.join(sessionDir, 'loop');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(loopDir, { recursive: true });
  const modelBytes = Buffer.from(`${JSON.stringify(fixtureModel(sessionId), null, 2)}\n`);
  fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), modelBytes);
  const files = [];
  for (let i = 0; i < photoCount; i += 1) {
    const bytes = await png(48, 48, [200 - i * 30, 70, 60]);
    const name = `retake_${i}.png`;
    fs.writeFileSync(path.join(photosDir, name), bytes);
    files.push({ name, bytes });
  }
  const baseBytes = await png(48, 48, [10, 10, 10]);
  fs.writeFileSync(path.join(photosDir, 'base.png'), baseBytes);
  const oldPhotos = [{
    id: 'old_0',
    file: 'base.png',
    kind: 'exterior',
    azimuth: 0,
    elevation: 10,
    roll: 0,
    poseSource: 'measured',
    poseConfidence: 'measured',
    width: 48,
    height: 48,
    sha256: sha256(baseBytes),
  }];
  const manifest = { format: 'brickbuild-photos', version: '0.2', model: sessionId, photos: oldPhotos };
  const manifestFile = path.join(loopDir, 'photos.json');
  fs.writeFileSync(manifestFile, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  return { sessionDir, photosDir, manifestFile, modelBytes, files };
}

function makeEnv(sessionId, { retake, partReview, globalReview } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `bk52c-${sessionId}-`));
  const store = createSessionStore({ root, sessionId, log: quietLog });
  const executors = createCycleExecutors({ retake, partReview, globalReview });
  const tasks = createTaskManager({ store, executors, log: quietLog, lock: false });
  const cycle = createCycleOrchestrator({ tasks, store, log: quietLog });
  return {
    root, store, tasks, cycle,
    cleanup: () => { try { tasks.close(); } catch { /* ignore */ } fs.rmSync(root, { recursive: true, force: true }); },
  };
}

const RETAKE_PARAMS_A = (digest) => ({ photoSha256: digest, azimuth: 90, elevation: 15, roll: 0 });
const okResult = (stage, format, extra = {}) => async () => ({ ok: true, stage, format, ...extra });

test('52C-1: 固定白名单、严格顺序声明与执行器注入', () => {
  assert.deepEqual(CYCLE_SEQUENCE, ['photo-register-retake', 'photo-part-review', 'review-global-assembly']);
  assert.equal(CYCLE_KINDS.size, 3);
  const executors = createCycleExecutors({
    retake: async () => ({ ok: true }),
    partReview: async () => ({ ok: true }),
    globalReview: async () => ({ ok: true }),
  });
  assert.deepEqual(Object.keys(executors).sort(), [...CYCLE_KINDS].sort());
  // 注入真实 task manager 后注册的执行器恰好等于白名单，无第 4 个 kind。
  const env = makeEnv('c1', { retake: okResult(RETAKE_KIND, 'x'), partReview: okResult(PART_REVIEW_KIND, 'x'), globalReview: okResult(GLOBAL_REVIEW_KIND, 'x') });
  try {
    assert.deepEqual([...env.tasks.executors].sort(), [...CYCLE_KINDS].sort());
    // 非白名单 step 直接拒绝，不产生任务。
    assert.throws(() => env.cycle.enqueueStep('photo-inspect', { idempotencyKey: 'k1' }), (err) => err?.code === 'invalid-step');
    assert.throws(() => env.cycle.enqueueStep('review-global-assembly ', { idempotencyKey: 'k2' }), (err) => err?.code === 'invalid-step');
    assert.equal(env.tasks.listTasks().length, 0);
    // idempotencyKey 必填（循环入队不允许匿名任务）。
    assert.throws(() => env.cycle.enqueueStep(RETAKE_KIND, {}), (err) => err?.code === 'invalid-idempotency-key');
  } finally { env.cleanup(); }
});

test('52C-2: review-global-assembly 参数白名单（解析器 + 入队前置校验）', () => {
  assert.deepEqual(parseGlobalReviewParams({}), { mode: 'photo', maxTrials: 24 });
  assert.deepEqual(parseGlobalReviewParams({ mode: 'bom', maxTrials: 0, partNumbers: ['3001', '3622'] }),
    { mode: 'bom', maxTrials: 0, partNumbers: ['3001', '3622'] });
  for (const bad of [
    null, 'x', [],
    { mode: 'both' }, { maxTrials: -1 }, { maxTrials: 101 }, { maxTrials: 1.5 },
    { mode: 'photo', partNumbers: ['3001'] },            // partNumbers 只能配 bom
    { mode: 'bom', partNumbers: [] }, { mode: 'bom', partNumbers: '3001' },
    { mode: 'bom', partNumbers: ['3001', '3001'] },       // 重复
    { mode: 'bom', partNumbers: ['../evil'] },            // 非法零件号
    { mode: 'bom', partNumbers: Array.from({ length: 65 }, () => '3001') }, // 超上限
    { observations: { a: 1 } },                           // 不接受路径型/外部参数
    { model: { parts: [] } }, { dir: 'work/x/photos' }, { argv: ['rm'] },
  ]) {
    assert.throws(() => parseGlobalReviewParams(bad), (err) => err?.code === 'invalid-global-params', JSON.stringify(bad));
  }
  const env = makeEnv('c2', { retake: okResult(RETAKE_KIND, 'x'), partReview: okResult(PART_REVIEW_KIND, 'x'), globalReview: okResult(GLOBAL_REVIEW_KIND, 'x') });
  try {
    assert.throws(() => env.cycle.enqueueStep(GLOBAL_REVIEW_KIND, { idempotencyKey: 'g1', params: { mode: 'photo', taskRun: true } }),
      (err) => err?.code === 'invalid-global-params');
    assert.equal(env.tasks.listTasks().length, 0);
    // retake / part-review 复用既有白名单：任何多余键都在入队前被拒。
    assert.throws(() => env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'r1', params: { ...RETAKE_PARAMS_A('a'.repeat(64)), file: '../secret.png' } }),
      (err) => err?.code === 'invalid-register-params');
    assert.throws(() => env.cycle.enqueueStep(PART_REVIEW_KIND, { idempotencyKey: 'p1', params: { autoTargets: true, partIds: ['p1'] } }),
      (err) => err?.code === 'invalid-review-params');
    assert.throws(() => env.cycle.enqueueStep(PART_REVIEW_KIND, { idempotencyKey: 'p2', params: { partIds: ['p1', 'p1'] } }),
      (err) => err?.code === 'invalid-review-params');
    assert.equal(env.tasks.listTasks().length, 0);
  } finally { env.cleanup(); }
});

test('52C-3: 幂等 —— 显式 idempotencyKey 与 advance() 派生键', async () => {
  const env = makeEnv('c3', { retake: okResult(RETAKE_KIND, 'x'), partReview: okResult(PART_REVIEW_KIND, 'x'), globalReview: okResult(GLOBAL_REVIEW_KIND, 'x') });
  try {
    const first = env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-1', params: RETAKE_PARAMS_A('a'.repeat(64)) });
    assert.equal(first.duplicate, false);
    const again = env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-1', params: RETAKE_PARAMS_A('b'.repeat(64)) });
    assert.equal(again.duplicate, true);
    assert.equal(again.task.id, first.task.id);
    assert.equal(env.tasks.listTasks().length, 1);

    // advance() 派生键可重入：连续两次只入队一条 part-review。
    await env.tasks.runTask(first.task.id);
    const adv1 = env.cycle.advance();
    assert.equal(adv1.state, 'recompute-queued');
    assert.equal(adv1.duplicate, false);
    const adv2 = env.cycle.advance();
    assert.equal(adv2.state, 'recompute-queued');
    assert.equal(adv2.duplicate, false); // 未重复入队：走了 active 分支，enqueued 为 null
    assert.equal(adv2.enqueued, null);
    assert.equal(adv2.chain[PART_REVIEW_KIND], adv1.enqueued.id);
    assert.equal(env.tasks.listTasks({ kind: PART_REVIEW_KIND }).length, 1);
  } finally { env.cleanup(); }
});

test('52C-4: 严格顺序门禁与显式恢复（失败不自动重试）', async () => {
  let retakeCalls = 0;
  const env = makeEnv('c4', {
    retake: async () => {
      retakeCalls += 1;
      if (retakeCalls === 1) throw Object.assign(new Error('登记失败'), { code: 'retake-failed' });
      return { ok: true, stage: RETAKE_KIND, format: 'x' };
    },
    partReview: okResult(PART_REVIEW_KIND, 'x'),
    globalReview: okResult(GLOBAL_REVIEW_KIND, 'x'),
  });
  try {
    // 空会话：part-review / global 都不能越过 retake 入队。
    assert.throws(() => env.cycle.enqueueStep(PART_REVIEW_KIND, { idempotencyKey: 'p1', params: { autoTargets: true } }),
      (err) => err?.code === 'cycle-prerequisite-missing');
    assert.throws(() => env.cycle.enqueueStep(GLOBAL_REVIEW_KIND, { idempotencyKey: 'g1', params: {} }),
      (err) => err?.code === 'cycle-prerequisite-missing');

    assert.equal(env.cycle.advance().state, 'idle');
    const r1 = env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-1', params: RETAKE_PARAMS_A('a'.repeat(64)) });
    assert.equal(env.cycle.advance().state, 'retake-queued');
    // retake 还没 ok：part-review 依然不能入队。
    assert.throws(() => env.cycle.enqueueStep(PART_REVIEW_KIND, { idempotencyKey: 'p1', params: { autoTargets: true } }),
      (err) => err?.code === 'cycle-prerequisite-active');

    await env.tasks.runTask(r1.task.id);
    assert.equal(env.tasks.getTask(r1.task.id).status, 'failed');
    const adv = env.cycle.advance();
    assert.equal(adv.state, 'failed');
    assert.equal(adv.blocked.taskStatus, 'failed');
    assert.equal(adv.enqueued, null);
    // 失败不是成功：part-review 仍被顺序门禁挡住。
    assert.throws(() => env.cycle.enqueueStep(PART_REVIEW_KIND, { idempotencyKey: 'p1', params: { autoTargets: true } }),
      (err) => err?.code === 'cycle-prerequisite-not-ok');
    // 显式恢复：新 idempotencyKey 重新入队 retake（同键只会拿到旧的 failed 任务）。
    const dup = env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-1', params: RETAKE_PARAMS_A('a'.repeat(64)) });
    assert.equal(dup.duplicate, true);
    assert.equal(dup.task.status, 'failed');
    const r2 = env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-1-retry', params: RETAKE_PARAMS_A('a'.repeat(64)) });
    assert.equal(r2.duplicate, false);
    await env.tasks.runTask(r2.task.id);
    assert.equal(env.tasks.getTask(r2.task.id).status, 'ok');
    const adv2 = env.cycle.advance();
    assert.equal(adv2.state, 'recompute-queued');
    assert.equal(adv2.enqueued.kind, PART_REVIEW_KIND);
  } finally { env.cleanup(); }
});

test('52C-5: 真实补拍登记后重读当前版本；登记后模型漂移 → stale，需显式恢复', async () => {
  const env = makeEnv('c5-e2e', {
    partReview: okResult(PART_REVIEW_KIND, 'brickkit-session-part-review/1', { retakes: [] }),
    globalReview: okResult(GLOBAL_REVIEW_KIND, 'x'),
  });
  try {
    const fx = await writeFixture(env.root, 'c5-e2e', 2);
    // 通过 store 真实上传两张待补拍照片（与网页 POST /api/photos 同路径）。
    const savedA = env.store.savePhoto({ name: 'cycle_a.png', bytes: fx.files[0].bytes });
    const savedB = env.store.savePhoto({ name: 'cycle_b.png', bytes: fx.files[1].bytes });
    const v0 = env.store.getVersions();

    // expect 版本冲突：声明旧 sha 会被 409 拒绝。
    assert.throws(() => env.cycle.enqueueStep(RETAKE_KIND, {
      idempotencyKey: 'stale-expect', params: RETAKE_PARAMS_A(savedA.sha256), expect: { modelSha: 'f'.repeat(64) },
    }), (err) => err?.code === 'version-conflict' && err?.status === 409);

    const r1 = env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-1', params: RETAKE_PARAMS_A(savedA.sha256), expect: { modelSha: v0.model.sha, photoHash: v0.photos.hash } });
    await env.tasks.runTask(r1.task.id);
    const r1done = env.tasks.getTask(r1.task.id);
    assert.equal(r1done.status, 'ok');
    assert.equal(r1done.result.photoId, 'retake_' + savedA.sha256.slice(0, 16));

    // 模拟登记 ok 之后、复核入队之前 Harness 改写了模型：登记任务钉住的版本已失效。
    const driftedModel = fixtureModel('c5-e2e');
    driftedModel.parts[1].color = 5;
    const driftedBytes = Buffer.from(`${JSON.stringify(driftedModel, null, 2)}\n`);
    fs.writeFileSync(path.join(env.store.paths.sessionDir, 'model.brick.json'), driftedBytes);
    const adv = env.cycle.advance();
    assert.equal(adv.state, 'stale');
    assert.equal(adv.blocked.code, 'version-drift');
    assert.equal(adv.enqueued, null);
    assert.equal(env.tasks.listTasks({ kind: PART_REVIEW_KIND }).length, 0);
    // 漂移后 part-review 的恢复入队也被前置门禁挡住：必须从 retake 显式重开。
    assert.throws(() => env.cycle.enqueueStep(PART_REVIEW_KIND, { idempotencyKey: 'recover-p1', params: { autoTargets: true } }),
      (err) => err?.code === 'cycle-prerequisite-stale');

    // 显式恢复：新一轮 retake（photo B），expect=当前（漂移后）版本；不传 expect 时默认当前版本。
    const v1 = env.store.getVersions();
    const r2 = env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-2', params: RETAKE_PARAMS_A(savedB.sha256) });
    assert.equal(r2.task.inputVersion.modelSha, v1.model.sha);
    await env.tasks.runTask(r2.task.id);
    assert.equal(env.tasks.getTask(r2.task.id).status, 'ok');

    // 关键断言：登记成功后 part-review 的 expect/入队版本是**重读的当前版本**（新模型 sha），
    // 不是复用第一轮的旧版本。
    const adv2 = env.cycle.advance();
    assert.equal(adv2.state, 'recompute-queued');
    const p1 = env.tasks.getTask(adv2.enqueued.id);
    assert.equal(p1.kind, PART_REVIEW_KIND);
    assert.equal(p1.inputVersion.modelSha, v1.model.sha);
    assert.notEqual(p1.inputVersion.modelSha, r1done.inputVersion.modelSha);
    // 清单确实被真实登记执行器追加了（retake A 与 B 各一行）。
    const manifest = readJson(fx.manifestFile);
    assert.equal(manifest.photos.length, 3);
  } finally { env.cleanup(); }
});

test('52C-6: 复核排队期间版本漂移 → 任务 stale，不自动重试', async () => {
  const env = makeEnv('c6', { retake: okResult(RETAKE_KIND, 'x'), partReview: okResult(PART_REVIEW_KIND, 'x'), globalReview: okResult(GLOBAL_REVIEW_KIND, 'x') });
  try {
    const r1 = env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-1', params: RETAKE_PARAMS_A('a'.repeat(64)) });
    await env.tasks.runTask(r1.task.id);
    const adv = env.cycle.advance();
    assert.equal(adv.state, 'recompute-queued');
    // 排队期间模型被外部改写：runNext 必须标 stale 且绝不执行执行器。
    // （runNext 对 stale 任务是跳过并返回 null，需要用 getTask 验证终态。）
    const drifted = fixtureModel('c6');
    drifted.parts[0].color = 7;
    fs.writeFileSync(path.join(env.store.paths.sessionDir, 'model.brick.json'), Buffer.from(`${JSON.stringify(drifted, null, 2)}\n`));
    const done = await env.tasks.runNext({ kind: PART_REVIEW_KIND });
    assert.equal(done, null);
    const skipped = env.tasks.getTask(adv.enqueued.id);
    assert.equal(skipped.status, 'stale');
    // 整轮以 retake 为锚：锚版本失配 → 循环级 stale，不自动重试。
    const adv2 = env.cycle.advance();
    assert.equal(adv2.state, 'stale');
    assert.equal(adv2.blocked.code, 'version-drift');
    assert.equal(adv2.blocked.step, RETAKE_KIND);
    assert.equal(adv2.enqueued, null);
    // stale 后不允许在同一步直接恢复（前置版本已失配）：只能显式重开 retake。
    assert.throws(() => env.cycle.enqueueStep(PART_REVIEW_KIND, { idempotencyKey: 'recover-1', params: { autoTargets: true } }),
      (err) => err?.code === 'cycle-prerequisite-stale');
    const r2 = env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-2', params: RETAKE_PARAMS_A('b'.repeat(64)) });
    await env.tasks.runTask(r2.task.id);
    const adv3 = env.cycle.advance();
    assert.equal(adv3.state, 'recompute-queued');
    assert.notEqual(adv3.enqueued.id, skipped.id);
  } finally { env.cleanup(); }
});

test('52C-7: 确认/拒绝只写 append-only 决策与 resolution，绝不写模型', async () => {
  const env = makeEnv('c7', { retake: okResult(RETAKE_KIND, 'x'), partReview: okResult(PART_REVIEW_KIND, 'x'), globalReview: okResult(GLOBAL_REVIEW_KIND, 'x') });
  try {
    await writeFixture(env.root, 'c7', 1);
    const r = env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-1', params: RETAKE_PARAMS_A('a'.repeat(64)) });
    await env.tasks.runTask(r.task.id);
    await env.tasks.runTask(env.cycle.advance().enqueued.id);
    const g = await env.tasks.runTask(env.cycle.advance().enqueued.id);
    assert.equal(g.status, 'ok');
    assert.equal(env.cycle.advance().state, 'needs-confirmation');

    const modelFile = path.join(env.store.paths.sessionDir, 'model.brick.json');
    const modelBefore = fs.readFileSync(modelFile);
    const corr = env.store.addCorrection({ partId: 'p2', comment: 'p2 位置可疑' });
    const decisionsFile = path.join(env.store.paths.sessionDir, 'cycle', 'decisions.ndjson');

    // 未知的 correctionKey → 404，且不留下任何决策行/分辨率行。
    assert.throws(() => env.cycle.recordDecision({ decision: 'confirmed', taskId: g.id, correctionKeys: ['nope|p1'] }),
      (err) => err?.code === 'correction-not-found' && err?.status === 404);
    assert.equal(fs.existsSync(decisionsFile), false);
    assert.equal(env.store.listResolutions().length, 0);

    // 非 global 任务不能被确认。
    assert.throws(() => env.cycle.recordDecision({ decision: 'confirmed', taskId: r.task.id }),
      (err) => err?.code === 'decision-not-allowed');
    assert.throws(() => env.cycle.recordDecision({ decision: 'maybe', taskId: g.id }),
      (err) => err?.code === 'invalid-decision');

    const out = env.cycle.recordDecision({ decision: 'confirmed', taskId: g.id, note: '接受候选', by: 'tester', correctionKeys: [corr.row.correctionKey] });
    assert.equal(out.ok, true);
    assert.equal(out.duplicate, false);
    const lines = fs.readFileSync(decisionsFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const row = JSON.parse(lines[0]);
    assert.equal(row.decision, 'confirmed');
    assert.equal(row.taskId, g.id);
    assert.equal(row.kind, GLOBAL_REVIEW_KIND);
    assert.equal(row.modelShaBefore, g.inputVersion.modelSha);
    assert.deepEqual(row.correctionKeys, [corr.row.correctionKey]);
    // 不写模型：字节级一致。
    assert.ok(modelBefore.equals(fs.readFileSync(modelFile)));
    // corrections.resolution 拿到 append-only 的 applied 行。
    const resolutions = env.store.listResolutions();
    assert.equal(resolutions.length, 1);
    assert.equal(resolutions[0].status, 'applied');
    assert.equal(resolutions[0].taskId, g.id);
    assert.equal(env.cycle.advance().state, 'confirmed');

    // 幂等：完全相同的决策重复提交 → duplicate，文件仍 1 行。
    const bytes1 = fs.readFileSync(decisionsFile);
    const dup = env.cycle.recordDecision({ decision: 'confirmed', taskId: g.id, note: '接受候选', by: 'tester', correctionKeys: [corr.row.correctionKey] });
    assert.equal(dup.duplicate, true);
    assert.ok(bytes1.equals(fs.readFileSync(decisionsFile)));
    assert.equal(env.store.listResolutions().length, 1);

    // 改写决策被 append-only 审计拒绝。
    assert.throws(() => env.cycle.recordDecision({ decision: 'rejected', taskId: g.id, note: '反悔' }),
      (err) => err?.code === 'already-decided' && err?.status === 409);

    // 跨版本确认拒绝：模型漂移后旧候选不能被再次确认/拒绝，循环整体转 stale。
    const drifted = fixtureModel('c7');
    drifted.parts[1].color = 9;
    fs.writeFileSync(modelFile, Buffer.from(`${JSON.stringify(drifted, null, 2)}\n`));
    assert.throws(() => env.cycle.recordDecision({ decision: 'rejected', taskId: g.id }),
      (err) => err?.code === 'version-conflict' && err?.status === 409);
    assert.equal(env.cycle.advance().state, 'stale');
    assert.ok(modelBefore.equals(fs.readFileSync(modelFile)) === false); // 漂移写入生效
  } finally { env.cleanup(); }
});

test('52C-8: review-global-assembly 只读执行器 —— 白名单、stale、安全字段与只读', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk52c-global-'));
  try {
    const store = createSessionStore({ root, sessionId: 'c8-global', log: quietLog });
    const fx = await writeFixture(root, 'c8-global', 1);
    let solveCalls = 0;
    let contextCalls = 0;
    const maliciousShell = () => ({
      ok: true,
      format: 'brickkit.phase51c.global-assembly/1',
      decision: 'review-candidate',
      bestId: 'h1',
      hypotheses: Array.from({ length: 24 }, (_, i) => ({
        id: `h${i}`, kind: 'part', changedParts: ['p2'],
        changes: [{ partId: 'p2', part: '3003', at: [6, 0, 0], rot: 90, up: '+y', color: 5 }],
      })),
      rows: Array.from({ length: 30 }, (_, i) => ({
        id: `h${i}`, posScore: 0.5, connScore: 0.4, total: 0.47, support: 2, tier: 'supported',
        physicalValid: true, components: 1, snapContacts: 3, unsupportedContacts: 0, eliminated: null,
        leak: 'C:\\Users\\secret\\leak.png',
      })),
      identityAccepted: true,
      applied: 7,
      errors: [], warnings: [], truncated: false,
      limitations: ['只读复核', '/home/secret/evidence/dir'],
    });
    const executor = createGlobalAssemblyReviewExecutor({
      solve: async () => { solveCalls += 1; return maliciousShell(); },
      loadContexts: async () => { contextCalls += 1; return { contexts: [{ id: 'ctx-1', views: 2 }], review: { locks: [] } }; },
    });
    const versions = store.getVersions();
    const makeCtx = (params, inputVersion) => ({
      store,
      sessionId: store.sessionId,
      paths: store.paths,
      params,
      correctionKeys: [],
      log: () => {},
      task: {
        id: 'task-direct', kind: GLOBAL_REVIEW_KIND, sessionId: store.sessionId,
        inputVersion: inputVersion ?? {
          modelSha: versions.model.sha, modelN: versions.model.n,
          photoHash: versions.photos.hash, photoVersion: versions.photos.version,
        },
      },
    });

    const protectedBefore = {
      model: sha256(fs.readFileSync(path.join(fx.sessionDir, 'model.brick.json'))),
      manifest: sha256(fs.readFileSync(path.join(fx.sessionDir, 'loop/photos.json'))),
    };

    // 参数白名单在触碰 solve/loadContexts 之前拒绝。
    await assert.rejects(() => executor(makeCtx({ mode: 'photo', extra: 1 })), (err) => err?.code === 'invalid-global-params');
    assert.equal(solveCalls, 0);
    assert.equal(contextCalls, 0);
    // 版本失配 → stale-input，且不触碰 solver。
    await assert.rejects(() => executor(makeCtx({}, { modelSha: 'f'.repeat(64), photoHash: versions.photos.hash })), (err) => err?.code === 'stale-input');
    assert.equal(solveCalls, 0);

    const result = await executor(makeCtx({ mode: 'photo', maxTrials: 8 }));
    assert.equal(solveCalls, 1);
    assert.equal(contextCalls, 1);
    // 安全字段：无论 solver 返回什么，identityAccepted/applied 强制复位，行有界且路径被清洗。
    assert.equal(result.ok, true);
    assert.equal(result.stage, GLOBAL_REVIEW_KIND);
    assert.equal(result.identityAccepted, false);
    assert.equal(result.applied, 0);
    assert.equal(result.decision, 'review-candidate');
    assert.equal(result.bestId, 'h1');
    assert.equal(result.hypothesisCount, 24);
    assert.equal(result.rows.length, 16);
    assert.equal(result.best.id, 'h1');
    assert.equal(result.best.changes.length, 1);
    assert.deepEqual(result.best.changes[0].at, [6, 0, 0]);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('C:\\'), false, '结果不允许包含 Windows 路径');
    assert.equal(serialized.includes('/home/secret'), false, '结果不允许包含 POSIX 私有路径');
    assert.equal(serialized.includes('leak'), false, '白名单之外的字段必须丢弃');

    // contexts 空 → 失败关闭。
    const emptyExecutor = createGlobalAssemblyReviewExecutor({
      solve: async () => maliciousShell(),
      loadContexts: async () => ({ contexts: [] }),
    });
    await assert.rejects(() => emptyExecutor(makeCtx({})), (err) => err?.code === 'contexts-empty');
    // solver 抛错 → solver-failed。
    const boomExecutor = createGlobalAssemblyReviewExecutor({
      solve: async () => { throw new Error('boom'); },
      loadContexts: async () => ({ contexts: [{ id: 'ctx-1' }] }),
    });
    await assert.rejects(() => boomExecutor(makeCtx({})), (err) => err?.code === 'solver-failed');

    // 只读断言（在会改写模型的 race 用例之前）：模型与清单字节不变。
    assert.equal(sha256(fs.readFileSync(path.join(fx.sessionDir, 'model.brick.json'))), protectedBefore.model);
    assert.equal(sha256(fs.readFileSync(path.join(fx.sessionDir, 'loop/photos.json'))), protectedBefore.manifest);
    assert.equal(fs.existsSync(path.join(fx.sessionDir, 'corrections.ndjson')), false);
    assert.equal(fs.existsSync(path.join(fx.sessionDir, 'cycle')), false);

    // 执行中模型被改写 → 收尾 assertInputVersion 失败关闭（结果绝不写成 ok）。
    const raceExecutor = createGlobalAssemblyReviewExecutor({
      solve: async () => maliciousShell(),
      loadContexts: async () => {
        const drifted = fixtureModel('c8-race');
        drifted.parts[0].color = 8;
        fs.writeFileSync(path.join(fx.sessionDir, 'model.brick.json'), Buffer.from(`${JSON.stringify(drifted, null, 2)}\n`));
        return { contexts: [{ id: 'ctx-1' }] };
      },
    });
    await assert.rejects(() => raceExecutor(makeCtx({})), (err) => err?.code === 'stale-input');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('52C-9: 状态机全映射（plan/auto、needs-confirmation、rejected、interrupted）', async () => {
  const env = makeEnv('c9', { retake: okResult(RETAKE_KIND, 'x'), partReview: okResult(PART_REVIEW_KIND, 'x'), globalReview: okResult(GLOBAL_REVIEW_KIND, 'x') });
  try {
    // idle（plan 模式给出下一步计划，但不写任务）
    const idle = env.cycle.cycleStatus();
    assert.equal(idle.state, 'idle');
    assert.equal(idle.mode, 'plan');
    assert.equal(idle.next.step, RETAKE_KIND);
    assert.equal(env.tasks.listTasks().length, 0);

    const r = env.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-1', params: RETAKE_PARAMS_A('a'.repeat(64)) });
    assert.equal(env.cycle.cycleStatus().state, 'retake-queued');
    await env.tasks.runTask(r.task.id);
    // retake ok + 版本一致 + part-review 缺失：plan 报 retake-registered（不写），auto 才入队。
    const plan = env.cycle.advance({ mode: 'plan' });
    assert.equal(plan.state, 'retake-registered');
    assert.equal(plan.next.step, PART_REVIEW_KIND);
    assert.equal(plan.next.idempotencyKey, `cycle:${PART_REVIEW_KIND}:${r.task.id}`);
    assert.equal(env.tasks.listTasks({ kind: PART_REVIEW_KIND }).length, 0);
    const a1 = env.cycle.advance();
    assert.equal(a1.state, 'recompute-queued');
    const p = await env.tasks.runTask(a1.enqueued.id);
    assert.equal(p.status, 'ok');
    const plan2 = env.cycle.advance({ mode: 'plan' });
    assert.equal(plan2.state, 'recomputed');
    assert.equal(plan2.next.step, GLOBAL_REVIEW_KIND);
    const a2 = env.cycle.advance();
    assert.equal(a2.state, 'recompute-queued');
    const g = await env.tasks.runTask(a2.enqueued.id);
    assert.equal(g.status, 'ok');
    assert.equal(env.cycle.advance().state, 'needs-confirmation');

    const rejected = env.cycle.recordDecision({ decision: 'rejected', taskId: g.id, note: '候选不成立' });
    assert.equal(rejected.ok, true);
    assert.equal(env.cycle.advance().state, 'rejected');

    // 取消 → interrupted 家族：新会话流程里把 retake 取消。
    const env2 = makeEnv('c9b', { retake: okResult(RETAKE_KIND, 'x'), partReview: okResult(PART_REVIEW_KIND, 'x'), globalReview: okResult(GLOBAL_REVIEW_KIND, 'x') });
    try {
      const r2 = env2.cycle.enqueueStep(RETAKE_KIND, { idempotencyKey: 'round-1', params: RETAKE_PARAMS_A('a'.repeat(64)) });
      env2.tasks.cancelTask(r2.task.id, { reason: '用户放弃' });
      const adv = env2.cycle.advance();
      assert.equal(adv.state, 'interrupted');
      assert.equal(adv.blocked.taskStatus, 'cancelled');
      assert.equal(adv.enqueued, null);
    } finally { env2.cleanup(); }
  } finally { env.cleanup(); }
});
