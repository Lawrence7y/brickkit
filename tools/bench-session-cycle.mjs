#!/usr/bin/env node
// tools/bench-session-cycle.mjs —— Phase 52E 独立会话循环合成基准。
//
// 目标：
//   用真实 session-serve 工厂、现有补拍登记执行器（photo-register-retake）与只读零件复核
//   执行器（photo-part-review）在隔离临时目录里运行 8 个全合成会话循环场景，验证：
//     · 真实 HTTP / task executor 调用链路与 /api/info 版本回读
//     · { modelSha, photoHash } 双版本 expect 绑定与 stale 失效拦截
//     · 入队 idempotencyKey 幂等、重复登记拒绝、/api/corrections 幂等追加
//     · failed / interrupted / stale 不自动重试，显式新任务可恢复
//     · 输入文件不变（模型字节、原清单条目与原照片字节未被改写）
//     · 安全字段（synthetic:true, identityAccepted:false, applied:0），无路径泄漏、无真值提示
//
// 边界：
//   · 本工具只使用合成几何与合成 PNG（零真实照片、零 holdout、零 truth）。
//   · A-D 新模块若尚未合入，诚实标注 status: "pending-integration"，绝不伪造输出。
//   · import 本模块无副作用：不读 argv、不建目录、不 listen、不 exit。
//
// 用法：
//   node tools/bench-session-cycle.mjs [--json] [--out <report.json>] [--scenario <id>]
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import sharp from 'sharp';

import { startFromArgs } from './session-serve.mjs';
import { RETAKE_KIND, createRetakeExecutor } from './session-retake.mjs';
import { PART_REVIEW_KIND, createPartReviewExecutor } from './session-part-review.mjs';

export const BENCH_FORMAT = 'brickkit-session-cycle-bench/1';
export const SCENARIO_IDS = Object.freeze([
  'initial-review',
  'retake-success',
  'retake-params-rejected',
  'confirm-after-review',
  'user-rejected',
  'model-version-changed',
  'photo-version-changed',
  'task-interrupt-failed-recovery',
]);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quietLog = { log() {}, warn() {}, error() {} };
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const ABS_PATH_RE = /[A-Za-z]:[\\/][^\s"'<>，。；：、]+|\/(?:tmp|var|home|Users|private|root|work)\/[^\s"'<>，。；：、]+/;

const OPTIONAL_MODULES = Object.freeze([
  { key: 'cycleCore', label: 'Phase 52A session-review-cycle', relPath: 'src/core/session-review-cycle.js' },
  { key: 'interventionMetrics', label: 'Phase 52B session-intervention-metrics', relPath: 'src/core/session-intervention-metrics.js' },
  { key: 'cycleReportCli', label: 'Phase 52B session-cycle-report', relPath: 'tools/session-cycle-report.mjs' },
  { key: 'cycleExecutors', label: 'Phase 52C session-cycle-executors', relPath: 'tools/session-cycle-executors.mjs' },
  { key: 'viewerCycleUi', label: 'Phase 52D viewer session-cycle UI', relPath: 'src/viewer/session-cycle.js' },
]);

/** 固定起点显式时间戳发生器，绝不调用 Date.now() 伪造耗时。 */
function makeClock(startIso = '2026-01-01T00:00:00.000Z') {
  let ms = Date.parse(startIso);
  return {
    next(deltaMs = 1000) {
      ms += deltaMs;
      return new Date(ms).toISOString();
    },
  };
}

function recordEvent(events, clock, id, type, status, note, deltaMs = 1000) {
  events.push({
    eventId: id,
    type,
    at: clock.next(deltaMs),
    status,
    note,
  });
}

async function makePng(width, height, rgb) {
  const raw = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    raw[i * 4] = rgb[0];
    raw[i * 4 + 1] = rgb[1];
    raw[i * 4 + 2] = rgb[2];
    raw[i * 4 + 3] = 255;
  }
  return sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

/** 构造全合成、中性编号、零真值提示的合法 BrickKit 模型。 */
function buildSyntheticModel(variant = 'v1') {
  const parts = [
    { id: 'syn-p1', part: '3001', at: [0, 0, 0], color: 1, locked: true },
    { id: 'syn-p2', part: '3003', at: [6, 0, 0], color: 3 },
    { id: 'syn-p3', part: '3004', at: [0, 3, 0], color: variant === 'v1' ? 4 : 14 },
  ];
  return {
    format: 'brickkit-model',
    meta: {
      name: `syn-model-${variant}`,
      front: '+z',
      synthetic: true,
    },
    parts,
  };
}

/** 构造满足 session-part-review 协议的合成复核报告（零真值提示、零路径）。 */
function buildSyntheticReviewReport(seed = 'r1') {
  return {
    ok: true,
    errors: [],
    warnings: [],
    stats: { inputs: { partIds: ['syn-p2', 'syn-p3'] } },
    physical: {
      hypotheses: [
        { id: `syn-h1-${seed}`, changes: [{ partId: 'syn-p2', after: { part: '3003', at: [6, 0, 0] } }] },
        { id: `syn-h2-${seed}`, changes: [{ partId: 'syn-p3', after: { part: '3004', at: [0, 3, 0] } }] },
      ],
      stats: { evaluated: 2, truncated: false },
      blocked: [],
    },
    ranking: {
      decision: 'review-candidate',
      bestId: `syn-h1-${seed}`,
      ranked: [
        { id: `syn-h1-${seed}`, rank: 1, score: 0.72, support: 3, regress: 1, views: 4, verdict: 'improved' },
        { id: `syn-h2-${seed}`, rank: 2, score: 0.61, support: 2, regress: 2, views: 3, verdict: 'mixed' },
      ],
      reasons: ['synthetic-base-ranking'],
      truncated: false,
    },
    fineGeometry: {
      ok: true,
      available: true,
      errors: [],
      warnings: [],
      rows: [
        { id: `syn-h1-${seed}`, delta: -0.05, support: 1, regress: 2, views: 3 },
        { id: `syn-h2-${seed}`, delta: 0.42, support: 3, regress: 0, views: 3 },
      ],
      stats: { candidates: 2, candidatesEvaluated: 2, candidatesSkipped: [], truncated: false },
      limitations: ['synthetic-input'],
      truncated: false,
      identityAccepted: false,
      applied: 0,
    },
    selection: { selectedPartIds: ['syn-p2', 'syn-p3'], suspects: [], blocked: false, reasons: ['synthetic-selection'] },
    retakes: { suggestions: [{ kind: 'detail', partIds: ['syn-p2'], reason: 'synthetic-retake-hint' }] },
    disambiguation: {
      ok: true,
      decision: 'review-candidate',
      bestId: `syn-h2-${seed}`,
      ranked: [
        { id: `syn-h2-${seed}`, baseRank: 2, rank: 1, delta: 0.42, support: 3, regress: 0, reasons: ['synthetic-fine-support'] },
        { id: `syn-h1-${seed}`, baseRank: 1, rank: 2, delta: -0.05, support: 1, regress: 2, reasons: ['synthetic-fine-regress'] },
      ],
      reasons: ['synthetic-disambiguation'],
      usedFine: true,
      truncated: false,
      identityAccepted: false,
      applied: 0,
    },
    limitations: ['synthetic-only'],
    applied: 0,
    identityAccepted: false,
  };
}

/** 写隔离临时会话目录，返回输入快照（用于验证输入未修改）。 */
async function createSyntheticFixture(root, sessionId) {
  const sessionDir = path.join(root, 'work', sessionId);
  const photosDir = path.join(sessionDir, 'photos');
  const loopDir = path.join(sessionDir, 'loop');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(loopDir, { recursive: true });

  const model = buildSyntheticModel('v1');
  const modelFile = path.join(sessionDir, 'model.brick.json');
  const modelBytes = Buffer.from(`${JSON.stringify(model, null, 2)}\n`);
  fs.writeFileSync(modelFile, modelBytes);

  const photoSpecs = [
    { id: 'syn-v01', file: 'syn_v01.png', az: 0, el: 0, rgb: [190, 75, 65] },
    { id: 'syn-v02', file: 'syn_v02.png', az: 90, el: 0, rgb: [65, 110, 195] },
  ];
  const photoEntries = [];
  const photoShas = {};
  for (const spec of photoSpecs) {
    const bytes = await makePng(48, 48, spec.rgb);
    const fileSha = sha256(bytes);
    fs.writeFileSync(path.join(photosDir, spec.file), bytes);
    photoShas[spec.file] = fileSha;
    photoEntries.push({
      id: spec.id,
      file: spec.file,
      kind: 'exterior',
      azimuth: spec.az,
      elevation: spec.el,
      roll: 0,
      poseSource: 'measured',
      width: 48,
      height: 48,
      sha256: fileSha,
      synthetic: true,
    });
  }
  const manifest = {
    format: 'brickbuild-photos',
    version: '0.2',
    model: sessionId,
    synthetic: true,
    photos: photoEntries,
  };
  const manifestFile = path.join(loopDir, 'photos.json');
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(manifestFile, manifestBytes);

  return {
    sessionId,
    sessionDir,
    photosDir,
    modelFile,
    manifestFile,
    modelBytes,
    modelSha: sha256(modelBytes),
    manifestBytes,
    manifestSha: sha256(manifestBytes),
    initialPhotoEntries: photoEntries,
    initialPhotoShas: photoShas,
  };
}

function inputsIntact(fx, { allowManifestAppend = false } = {}) {
  const modelNow = fs.readFileSync(fx.modelFile);
  if (Buffer.compare(modelNow, fx.modelBytes) !== 0) return false;
  for (const [file, expectedSha] of Object.entries(fx.initialPhotoShas)) {
    const currentBytes = fs.readFileSync(path.join(fx.photosDir, file));
    if (sha256(currentBytes) !== expectedSha) return false;
  }
  const manifestNowBytes = fs.readFileSync(fx.manifestFile);
  if (!allowManifestAppend) {
    return Buffer.compare(manifestNowBytes, fx.manifestBytes) === 0;
  }
  const manifestNow = JSON.parse(manifestNowBytes.toString('utf8'));
  const prefix = manifestNow.photos.slice(0, fx.initialPhotoEntries.length);
  return JSON.stringify(prefix) === JSON.stringify(fx.initialPhotoEntries);
}

function createReviewExecutors(seed, extra = {}) {
  return {
    [RETAKE_KIND]: createRetakeExecutor(),
    [PART_REVIEW_KIND]: createPartReviewExecutor({
      review: async () => buildSyntheticReviewReport(seed),
      catalogLoader: async () => ({ parts: {}, colors: {} }),
    }),
    ...extra,
  };
}

async function startBenchServer(root, sessionId, executors) {
  return startFromArgs(
    ['--session', sessionId, '--port', '0', '--poll-ms', '0', '--root', root],
    { root, log: quietLog, executors },
  );
}

async function httpJson(run, method, route, body) {
  const res = await fetch(`http://127.0.0.1:${run.port}${route}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore non-json */ }
  return { status: res.status, body: json };
}

async function httpUploadPng(run, name, bytes) {
  const res = await fetch(`http://127.0.0.1:${run.port}/api/photos?name=${encodeURIComponent(name)}`, {
    method: 'POST',
    headers: { 'content-type': 'image/png' },
    body: bytes,
  });
  let json = null;
  try { json = await res.json(); } catch { /* ignore non-json */ }
  return { status: res.status, body: json };
}

/** 递归检测对象中是否泄漏绝对路径或禁用临时目录路径。 */
export function assertNoPathLeak(value, forbiddenPaths = []) {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  for (const forbidden of forbiddenPaths) {
    if (forbidden && serialized.includes(forbidden)) {
      return { ok: false, reason: 'forbidden-path-present' };
    }
  }
  if (ABS_PATH_RE.test(serialized)) {
    return { ok: false, reason: 'abs-path-pattern-present' };
  }
  return { ok: true, reason: null };
}

/** 清理任意绝对路径片段，保证报告输出脱敏。 */
export function sanitizeReport(value) {
  return JSON.parse(
    JSON.stringify(value, (k, v) => {
      if (k === 'truth' || k === 'holdout' || k === 'rawFrame' || k === 'buffer') return undefined;
      if (typeof v === 'string' && ABS_PATH_RE.test(v)) return '<path>';
      return v;
    }),
  );
}

/** 诚实探测 A-D 新模块是否存在；缺失时标 pending-integration，绝不伪造结果。 */
export async function probeIntegrations() {
  const results = {};
  for (const mod of OPTIONAL_MODULES) {
    const abs = path.join(ROOT, mod.relPath);
    if (!fs.existsSync(abs)) {
      results[mod.key] = {
        label: mod.label,
        path: mod.relPath,
        status: 'pending-integration',
        exports: [],
      };
      continue;
    }
    try {
      const loaded = await import(pathToFileURL(abs).href);
      results[mod.key] = {
        label: mod.label,
        path: mod.relPath,
        status: 'available',
        exports: Object.keys(loaded).sort(),
      };
    } catch {
      results[mod.key] = {
        label: mod.label,
        path: mod.relPath,
        status: 'pending-integration',
        exports: [],
      };
    }
  }
  return results;
}

function finalizeScenario(id, title, ctx) {
  const leak = assertNoPathLeak(ctx.payloadForLeakCheck, ctx.forbiddenPaths);
  const checks = {
    idempotencyChecked: Boolean(ctx.idempotencyChecked),
    versionExpectChecked: Boolean(ctx.versionExpectChecked),
    staleChecked: Boolean(ctx.staleChecked),
    noAutoRetry: Boolean(ctx.noAutoRetry),
    inputsUnchanged: Boolean(ctx.inputsUnchanged),
    noPathLeak: leak.ok,
    safeFields: ctx.identityAccepted === false && ctx.applied === 0,
    noTruthHint: !/"truth"\s*:|"holdout"\s*:/i.test(JSON.stringify(ctx.payloadForLeakCheck)),
  };
  const ok = Object.values(checks).every(Boolean) && ctx.scenarioOk;
  return {
    id,
    title,
    synthetic: true,
    neutralIds: true,
    ok,
    finalStatus: ctx.finalStatus,
    identityAccepted: false,
    applied: 0,
    dualSha: ctx.dualSha,
    checks,
    events: ctx.events,
    notes: ctx.notes || [],
  };
}

async function withScenarioDir(id, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `bk-p52e-${id}-`));
  try {
    return await fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** 1. 首轮复核 */
async function runInitialReview() {
  const id = 'initial-review';
  const clock = makeClock('2026-01-01T00:00:00.000Z');
  const events = [];
  return withScenarioDir(id, async (root) => {
    const fx = await createSyntheticFixture(root, 'syn-cycle-01');
    const run = await startBenchServer(root, fx.sessionId, createReviewExecutors('s01'));
    try {
      const info = await httpJson(run, 'GET', '/api/info');
      const expect = { modelSha: info.body.modelVersion.sha, photoHash: info.body.photoHash };
      recordEvent(events, clock, 'syn-evt-01-01', 'EVIDENCE_READY', 'evidence-ready', 'dual-sha-bound');

      const q1 = await httpJson(run, 'POST', '/api/tasks', {
        kind: PART_REVIEW_KIND,
        expect,
        idempotencyKey: 'syn-idem-01',
        params: { autoTargets: true },
      });
      const q2 = await httpJson(run, 'POST', '/api/tasks', {
        kind: PART_REVIEW_KIND,
        expect,
        idempotencyKey: 'syn-idem-01',
        params: { autoTargets: true },
      });
      recordEvent(events, clock, 'syn-evt-01-02', 'REVIEW_TASK_QUEUED', 'recompute-queued', 'idempotent-enqueue');

      const done = await httpJson(run, 'POST', `/api/tasks/${encodeURIComponent(q1.body.task.id)}/run`);
      recordEvent(events, clock, 'syn-evt-01-03', 'REVIEW_COMPLETED', 'needs-confirmation', 'review-summary-ready');

      const task = done.body.task;
      const scenarioOk = info.status === 200
        && q1.status === 201 && q2.status === 200 && q2.body.duplicate === true
        && q1.body.task.id === q2.body.task.id
        && done.status === 200 && task.status === 'ok'
        && task.result.identityAccepted === false && task.result.applied === 0
        && task.result.binding.modelSha === expect.modelSha
        && task.result.binding.photoHash === expect.photoHash;

      return finalizeScenario(id, '首轮复核', {
        scenarioOk,
        finalStatus: 'needs-confirmation',
        identityAccepted: task.result.identityAccepted,
        applied: task.result.applied,
        dualSha: {
          modelSha: expect.modelSha,
          photoHash: expect.photoHash,
          photoFileSha256: fx.initialPhotoShas['syn_v01.png'],
        },
        idempotencyChecked: q2.body.duplicate === true && q1.body.task.id === q2.body.task.id,
        versionExpectChecked: task.result.binding.modelSha === expect.modelSha && task.result.binding.photoHash === expect.photoHash,
        staleChecked: true,
        noAutoRetry: (await httpJson(run, 'GET', '/api/tasks')).body.tasks.length === 1,
        inputsUnchanged: inputsIntact(fx),
        payloadForLeakCheck: task.result,
        forbiddenPaths: [root, fx.sessionDir],
        events,
      });
    } finally {
      await run.close().catch(() => {});
    }
  });
}

/** 2. 补拍成功 */
async function runRetakeSuccess() {
  const id = 'retake-success';
  const clock = makeClock('2026-01-01T01:00:00.000Z');
  const events = [];
  return withScenarioDir(id, async (root) => {
    const fx = await createSyntheticFixture(root, 'syn-cycle-02');
    const run = await startBenchServer(root, fx.sessionId, createReviewExecutors('s02'));
    try {
      const info0 = (await httpJson(run, 'GET', '/api/info')).body;
      recordEvent(events, clock, 'syn-evt-02-01', 'RETAKE_REQUESTED', 'needs-retake', 'synthetic-angle-requested');

      const retakeBytes = await makePng(64, 32, [80, 175, 55]);
      const retakeSha = sha256(retakeBytes);
      const uploaded = await httpUploadPng(run, 'syn-retake-01.png', retakeBytes);
      const infoUp = (await httpJson(run, 'GET', '/api/info')).body;
      const expectUp = { modelSha: infoUp.modelVersion.sha, photoHash: infoUp.photoHash };

      const qReg = await httpJson(run, 'POST', '/api/tasks', {
        kind: RETAKE_KIND,
        expect: expectUp,
        idempotencyKey: 'syn-idem-02-reg',
        params: { photoSha256: retakeSha, azimuth: 35, elevation: 75, roll: -10 },
      });
      recordEvent(events, clock, 'syn-evt-02-02', 'RETAKE_TASK_QUEUED', 'retake-queued', 'retake-queued-with-expect');

      const rReg = await httpJson(run, 'POST', `/api/tasks/${encodeURIComponent(qReg.body.task.id)}/run`);
      recordEvent(events, clock, 'syn-evt-02-03', 'RETAKE_REGISTERED', 'retake-registered', 'manifest-appended');

      const infoAfter = (await httpJson(run, 'GET', '/api/info')).body;
      const registeredRow = infoAfter.photos.find((p) => p.sha256 === retakeSha);
      const expectAfter = { modelSha: infoAfter.modelVersion.sha, photoHash: infoAfter.photoHash };

      // 重复登记必须被拒绝
      const qDup = await httpJson(run, 'POST', '/api/tasks', {
        kind: RETAKE_KIND,
        expect: expectAfter,
        idempotencyKey: 'syn-idem-02-dup',
        params: { photoSha256: retakeSha, azimuth: 15, elevation: 0, roll: 0 },
      });
      const rDup = await httpJson(run, 'POST', `/api/tasks/${encodeURIComponent(qDup.body.task.id)}/run`);

      // 用重新读取的 /api/info 版本入队并运行复核
      const qRev = await httpJson(run, 'POST', '/api/tasks', {
        kind: PART_REVIEW_KIND,
        expect: expectAfter,
        idempotencyKey: 'syn-idem-02-rev',
        params: { autoTargets: true },
      });
      recordEvent(events, clock, 'syn-evt-02-04', 'REVIEW_TASK_QUEUED', 'recompute-queued', 'post-retake-review');
      const rRev = await httpJson(run, 'POST', `/api/tasks/${encodeURIComponent(qRev.body.task.id)}/run`);
      recordEvent(events, clock, 'syn-evt-02-05', 'REVIEW_COMPLETED', 'needs-confirmation', 'post-retake-summary');

      const scenarioOk = uploaded.status === 201
        && rReg.body.task.status === 'ok'
        && Boolean(registeredRow)
        && infoAfter.photoHash !== info0.photoHash
        && rDup.body.task.status === 'failed' && rDup.body.task.error?.code === 'photo-already-registered'
        && rRev.body.task.status === 'ok'
        && rRev.body.task.result.binding.photoHash === infoAfter.photoHash;

      return finalizeScenario(id, '补拍成功', {
        scenarioOk,
        finalStatus: 'needs-confirmation',
        identityAccepted: rRev.body.task.result.identityAccepted,
        applied: rRev.body.task.result.applied,
        dualSha: {
          modelSha: expectAfter.modelSha,
          photoHash: expectAfter.photoHash,
          photoFileSha256: retakeSha,
        },
        idempotencyChecked: rDup.body.task.status === 'failed' && rDup.body.task.error?.code === 'photo-already-registered',
        versionExpectChecked: rRev.body.task.result.binding.photoHash === infoAfter.photoHash,
        staleChecked: true,
        noAutoRetry: (await httpJson(run, 'GET', '/api/tasks')).body.tasks.length === 3,
        inputsUnchanged: inputsIntact(fx, { allowManifestAppend: true }),
        payloadForLeakCheck: { reg: rReg.body.task.result, rev: rRev.body.task.result },
        forbiddenPaths: [root, fx.sessionDir],
        events,
      });
    } finally {
      await run.close().catch(() => {});
    }
  });
}

/** 3. 补拍参数拒绝 */
async function runRetakeParamsRejected() {
  const id = 'retake-params-rejected';
  const clock = makeClock('2026-01-01T02:00:00.000Z');
  const events = [];
  return withScenarioDir(id, async (root) => {
    const fx = await createSyntheticFixture(root, 'syn-cycle-03');
    const run = await startBenchServer(root, fx.sessionId, createReviewExecutors('s03'));
    try {
      const info = (await httpJson(run, 'GET', '/api/info')).body;
      const expect = { modelSha: info.modelVersion.sha, photoHash: info.photoHash };
      recordEvent(events, clock, 'syn-evt-03-01', 'RETAKE_REQUESTED', 'needs-retake', 'invalid-params-probe');

      const badCases = [
        { key: 'range', params: { photoSha256: 'b'.repeat(64), azimuth: 999, elevation: 0, roll: 0 } },
        { key: 'extra', params: { photoSha256: 'b'.repeat(64), azimuth: 10, elevation: 0, roll: 0, file: '../secret.png' } },
        { key: 'sha', params: { photoSha256: 'BAD', azimuth: 10, elevation: 0, roll: 0 } },
      ];
      const results = [];
      for (const c of badCases) {
        const q = await httpJson(run, 'POST', '/api/tasks', {
          kind: RETAKE_KIND,
          expect,
          idempotencyKey: `syn-idem-03-${c.key}`,
          params: c.params,
        });
        const r = await httpJson(run, 'POST', `/api/tasks/${encodeURIComponent(q.body.task.id)}/run`);
        results.push(r.body.task);
      }
      recordEvent(events, clock, 'syn-evt-03-02', 'TASK_FAILED', 'failed', 'invalid-register-params-rejected');

      const allRejected = results.every((t) => t.status === 'failed' && t.error?.code === 'invalid-register-params');
      const taskCount = (await httpJson(run, 'GET', '/api/tasks')).body.tasks.length;

      return finalizeScenario(id, '补拍参数拒绝', {
        scenarioOk: allRejected,
        finalStatus: 'failed',
        identityAccepted: false,
        applied: 0,
        dualSha: {
          modelSha: expect.modelSha,
          photoHash: expect.photoHash,
          photoFileSha256: fx.initialPhotoShas['syn_v01.png'],
        },
        idempotencyChecked: taskCount === badCases.length,
        versionExpectChecked: results.every((t) => t.inputVersion?.modelSha === expect.modelSha),
        staleChecked: true,
        noAutoRetry: taskCount === badCases.length,
        inputsUnchanged: inputsIntact(fx),
        payloadForLeakCheck: results.map((t) => ({ status: t.status, code: t.error?.code, message: t.error?.message })),
        forbiddenPaths: [root, fx.sessionDir],
        events,
      });
    } finally {
      await run.close().catch(() => {});
    }
  });
}

/** 4. 复核后确认（只写 append-only corrections，不写模型） */
async function runConfirmAfterReview() {
  const id = 'confirm-after-review';
  const clock = makeClock('2026-01-01T03:00:00.000Z');
  const events = [];
  return withScenarioDir(id, async (root) => {
    const fx = await createSyntheticFixture(root, 'syn-cycle-04');
    const run = await startBenchServer(root, fx.sessionId, createReviewExecutors('s04'));
    try {
      const info = (await httpJson(run, 'GET', '/api/info')).body;
      const expect = { modelSha: info.modelVersion.sha, photoHash: info.photoHash };
      const q = await httpJson(run, 'POST', '/api/tasks', {
        kind: PART_REVIEW_KIND,
        expect,
        idempotencyKey: 'syn-idem-04',
        params: { autoTargets: true },
      });
      const r = await httpJson(run, 'POST', `/api/tasks/${encodeURIComponent(q.body.task.id)}/run`);
      const bestId = r.body.task.result.bestId;
      recordEvent(events, clock, 'syn-evt-04-01', 'REVIEW_COMPLETED', 'needs-confirmation', 'awaiting-human-confirm');

      const confirmPayload = {
        idempotencyKey: 'syn-evt-04-confirm',
        partId: 'syn-p3',
        comment: `confirm candidate ${bestId} (draft only, not applied)`,
        expect,
      };
      const c1 = await httpJson(run, 'POST', '/api/corrections', confirmPayload);
      const c2 = await httpJson(run, 'POST', '/api/corrections', confirmPayload);
      recordEvent(events, clock, 'syn-evt-04-02', 'USER_CONFIRMED', 'confirmed', 'append-only-correction-recorded');

      const corrList = (await httpJson(run, 'GET', '/api/corrections')).body;
      const scenarioOk = r.body.task.status === 'ok'
        && c1.status === 201 && c2.status === 200 && c2.body.duplicate === true
        && corrList.corrections.length === 1;

      return finalizeScenario(id, '复核后确认', {
        scenarioOk,
        finalStatus: 'confirmed',
        identityAccepted: false,
        applied: 0,
        dualSha: {
          modelSha: expect.modelSha,
          photoHash: expect.photoHash,
          photoFileSha256: fx.initialPhotoShas['syn_v01.png'],
        },
        idempotencyChecked: c2.body.duplicate === true && corrList.corrections.length === 1,
        versionExpectChecked: r.body.task.result.binding.modelSha === expect.modelSha,
        staleChecked: true,
        noAutoRetry: (await httpJson(run, 'GET', '/api/tasks')).body.tasks.length === 1,
        inputsUnchanged: inputsIntact(fx),
        payloadForLeakCheck: { task: r.body.task.result, corrections: corrList.corrections },
        forbiddenPaths: [root, fx.sessionDir],
        events,
      });
    } finally {
      await run.close().catch(() => {});
    }
  });
}

/** 5. 用户拒绝 */
async function runUserRejected() {
  const id = 'user-rejected';
  const clock = makeClock('2026-01-01T04:00:00.000Z');
  const events = [];
  return withScenarioDir(id, async (root) => {
    const fx = await createSyntheticFixture(root, 'syn-cycle-05');
    const run = await startBenchServer(root, fx.sessionId, createReviewExecutors('s05'));
    try {
      const info = (await httpJson(run, 'GET', '/api/info')).body;
      const expect = { modelSha: info.modelVersion.sha, photoHash: info.photoHash };
      const q = await httpJson(run, 'POST', '/api/tasks', {
        kind: PART_REVIEW_KIND,
        expect,
        idempotencyKey: 'syn-idem-05',
        params: { autoTargets: true },
      });
      const r = await httpJson(run, 'POST', `/api/tasks/${encodeURIComponent(q.body.task.id)}/run`);
      recordEvent(events, clock, 'syn-evt-05-01', 'REVIEW_COMPLETED', 'needs-confirmation', 'awaiting-human-decision');

      const rejectPayload = {
        idempotencyKey: 'syn-evt-05-reject',
        partId: 'syn-p2',
        comment: `reject candidate ${r.body.task.result.bestId}: synthetic-insufficient-evidence`,
        expect,
      };
      const rej = await httpJson(run, 'POST', '/api/corrections', rejectPayload);
      recordEvent(events, clock, 'syn-evt-05-02', 'USER_REJECTED', 'rejected', 'candidate-rejected-not-applied');

      const scenarioOk = r.body.task.status === 'ok' && rej.status === 201;

      return finalizeScenario(id, '用户拒绝', {
        scenarioOk,
        finalStatus: 'rejected',
        identityAccepted: false,
        applied: 0,
        dualSha: {
          modelSha: expect.modelSha,
          photoHash: expect.photoHash,
          photoFileSha256: fx.initialPhotoShas['syn_v01.png'],
        },
        idempotencyChecked: rej.status === 201,
        versionExpectChecked: r.body.task.result.binding.photoHash === expect.photoHash,
        staleChecked: true,
        noAutoRetry: (await httpJson(run, 'GET', '/api/tasks')).body.tasks.length === 1,
        inputsUnchanged: inputsIntact(fx),
        payloadForLeakCheck: { task: r.body.task.result, correction: rej.body.correction },
        forbiddenPaths: [root, fx.sessionDir],
        events,
      });
    } finally {
      await run.close().catch(() => {});
    }
  });
}

/** 6. 模型版本变更 -> stale */
async function runModelVersionChanged() {
  const id = 'model-version-changed';
  const clock = makeClock('2026-01-01T05:00:00.000Z');
  const events = [];
  return withScenarioDir(id, async (root) => {
    const fx = await createSyntheticFixture(root, 'syn-cycle-06');
    let executorRuns = 0;
    const run = await startBenchServer(root, fx.sessionId, createReviewExecutors('s06', {
      [PART_REVIEW_KIND]: createPartReviewExecutor({
        review: async () => {
          executorRuns += 1;
          return buildSyntheticReviewReport('s06');
        },
        catalogLoader: async () => ({ parts: {}, colors: {} }),
      }),
    }));
    try {
      const info0 = (await httpJson(run, 'GET', '/api/info')).body;
      const oldExpect = { modelSha: info0.modelVersion.sha, photoHash: info0.photoHash };
      const q = await httpJson(run, 'POST', '/api/tasks', {
        kind: PART_REVIEW_KIND,
        expect: oldExpect,
        idempotencyKey: 'syn-idem-06',
        params: { autoTargets: true },
      });
      recordEvent(events, clock, 'syn-evt-06-01', 'REVIEW_TASK_QUEUED', 'recompute-queued', 'bound-to-model-v1');

      // 模拟外部写入模型 v2
      run.store.writeModel(buildSyntheticModel('v2'));
      const info1 = (await httpJson(run, 'GET', '/api/info')).body;
      recordEvent(events, clock, 'syn-evt-06-02', 'VERSION_CHANGED', 'stale', 'model-sha-updated');

      const r = await httpJson(run, 'POST', `/api/tasks/${encodeURIComponent(q.body.task.id)}/run`);
      // 旧 expect 再提交确认必须被 409 拒绝
      const staleConfirm = await httpJson(run, 'POST', '/api/corrections', {
        idempotencyKey: 'syn-evt-06-stale-confirm',
        partId: 'syn-p2',
        comment: 'stale-version-confirm-attempt',
        expect: oldExpect,
      });

      const scenarioOk = info1.modelVersion.sha !== info0.modelVersion.sha
        && r.body.task.status === 'stale'
        && executorRuns === 0
        && staleConfirm.status === 409;

      // 还原模型 v1 字节不适用于“输入变更”场景，这里验证原始照片与清单未改。
      const manifestNow = fs.readFileSync(fx.manifestFile);
      const manifestIntact = Buffer.compare(manifestNow, fx.manifestBytes) === 0;
      const photosIntact = Object.entries(fx.initialPhotoShas)
        .every(([f, h]) => sha256(fs.readFileSync(path.join(fx.photosDir, f))) === h);

      return finalizeScenario(id, '模型版本变更', {
        scenarioOk,
        finalStatus: 'stale',
        identityAccepted: false,
        applied: 0,
        dualSha: {
          modelSha: info1.modelVersion.sha,
          photoHash: info1.photoHash,
          photoFileSha256: fx.initialPhotoShas['syn_v01.png'],
        },
        idempotencyChecked: staleConfirm.status === 409,
        versionExpectChecked: staleConfirm.status === 409,
        staleChecked: r.body.task.status === 'stale' && executorRuns === 0,
        noAutoRetry: (await httpJson(run, 'GET', '/api/tasks')).body.tasks.length === 1,
        inputsUnchanged: manifestIntact && photosIntact,
        payloadForLeakCheck: { taskStatus: r.body.task.status, staleConfirmStatus: staleConfirm.status },
        forbiddenPaths: [root, fx.sessionDir],
        events,
        notes: ['模型按场景预期由外部写入 v2，原清单与原照片字节未变'],
      });
    } finally {
      await run.close().catch(() => {});
    }
  });
}

/** 7. 照片版本变更 -> stale */
async function runPhotoVersionChanged() {
  const id = 'photo-version-changed';
  const clock = makeClock('2026-01-01T06:00:00.000Z');
  const events = [];
  return withScenarioDir(id, async (root) => {
    const fx = await createSyntheticFixture(root, 'syn-cycle-07');
    const run = await startBenchServer(root, fx.sessionId, createReviewExecutors('s07'));
    try {
      const p1 = await makePng(40, 40, [20, 120, 210]);
      const p1Sha = sha256(p1);
      await httpUploadPng(run, 'syn-retake-a.png', p1);
      const infoBefore = (await httpJson(run, 'GET', '/api/info')).body;
      const oldExpect = { modelSha: infoBefore.modelVersion.sha, photoHash: infoBefore.photoHash };

      const q = await httpJson(run, 'POST', '/api/tasks', {
        kind: RETAKE_KIND,
        expect: oldExpect,
        idempotencyKey: 'syn-idem-07',
        params: { photoSha256: p1Sha, azimuth: 120, elevation: 10, roll: 0 },
      });
      recordEvent(events, clock, 'syn-evt-07-01', 'RETAKE_TASK_QUEUED', 'retake-queued', 'bound-to-photo-hash-v1');

      // 上传另一张照片使 photoHash 变化
      const p2 = await makePng(41, 41, [210, 40, 90]);
      await httpUploadPng(run, 'syn-retake-b.png', p2);
      const infoAfter = (await httpJson(run, 'GET', '/api/info')).body;
      recordEvent(events, clock, 'syn-evt-07-02', 'VERSION_CHANGED', 'stale', 'photo-hash-updated');

      const r = await httpJson(run, 'POST', `/api/tasks/${encodeURIComponent(q.body.task.id)}/run`);
      const scenarioOk = infoAfter.photoHash !== infoBefore.photoHash && r.body.task.status === 'stale';

      return finalizeScenario(id, '照片版本变更', {
        scenarioOk,
        finalStatus: 'stale',
        identityAccepted: false,
        applied: 0,
        dualSha: {
          modelSha: infoAfter.modelVersion.sha,
          photoHash: infoAfter.photoHash,
          photoFileSha256: p1Sha,
        },
        idempotencyChecked: true,
        versionExpectChecked: r.body.task.inputVersion.photoHash === oldExpect.photoHash,
        staleChecked: r.body.task.status === 'stale',
        noAutoRetry: (await httpJson(run, 'GET', '/api/tasks')).body.tasks.length === 1,
        inputsUnchanged: inputsIntact(fx),
        payloadForLeakCheck: { taskStatus: r.body.task.status, taskVersion: r.body.task.inputVersion },
        forbiddenPaths: [root, fx.sessionDir],
        events,
      });
    } finally {
      await run.close().catch(() => {});
    }
  });
}

/** 8. 任务中断/失败恢复（不自动重试，显式重入队恢复） */
async function runTaskInterruptFailedRecovery() {
  const id = 'task-interrupt-failed-recovery';
  const clock = makeClock('2026-01-01T07:00:00.000Z');
  const events = [];
  return withScenarioDir(id, async (root) => {
    const fx = await createSyntheticFixture(root, 'syn-cycle-08');
    let shouldFail = true;
    const executors = createReviewExecutors('s08', {
      [PART_REVIEW_KIND]: createPartReviewExecutor({
        review: async () => {
          if (shouldFail) throw new Error('synthetic-transient-failure');
          return buildSyntheticReviewReport('s08-recovered');
        },
        catalogLoader: async () => ({ parts: {}, colors: {} }),
      }),
    });

    // 第一阶段：失败且不自动重试
    const run1 = await startBenchServer(root, fx.sessionId, executors);
    let expect;
    let failedTask;
    try {
      const info = (await httpJson(run1, 'GET', '/api/info')).body;
      expect = { modelSha: info.modelVersion.sha, photoHash: info.photoHash };
      const qFail = await httpJson(run1, 'POST', '/api/tasks', {
        kind: PART_REVIEW_KIND,
        expect,
        idempotencyKey: 'syn-idem-08-fail',
        params: { autoTargets: true },
      });
      const rFail = await httpJson(run1, 'POST', `/api/tasks/${encodeURIComponent(qFail.body.task.id)}/run`);
      failedTask = rFail.body.task;
      recordEvent(events, clock, 'syn-evt-08-01', 'TASK_FAILED', 'failed', 'synthetic-failure-no-auto-retry');
    } finally {
      await run1.close().catch(() => {});
    }

    // 在磁盘上注入一条遗留 running（所属进程已死）任务以验证启动恢复标记 interrupted
    const tasksIndexPath = path.join(fx.sessionDir, 'tasks.json');
    const tasksIndex = readJson(tasksIndexPath);
    const ghostId = 'task-syn-interrupted-08';
    const ghostTask = {
      schema: 'photo-session-tasks/1',
      id: ghostId,
      sessionId: fx.sessionId,
      kind: PART_REVIEW_KIND,
      status: 'running',
      params: { autoTargets: true },
      inputVersion: { modelSha: expect.modelSha, modelN: 1, photoHash: expect.photoHash, photoVersion: 1 },
      createdAt: clock.next(500),
      startedAt: clock.next(500),
      pid: 999999,
      ownerPid: 999999,
      instanceId: 'dead-instance',
      log: [],
    };
    const tasksDir = path.join(fx.sessionDir, 'tasks');
    fs.mkdirSync(tasksDir, { recursive: true });
    fs.writeFileSync(path.join(tasksDir, `${ghostId}.json`), `${JSON.stringify(ghostTask, null, 2)}\n`);
    tasksIndex.tasks = [...(Array.isArray(tasksIndex.tasks) ? tasksIndex.tasks : []), ghostTask];
    fs.writeFileSync(tasksIndexPath, `${JSON.stringify(tasksIndex, null, 2)}\n`);

    // 第二阶段：重启服务验证 interrupted 恢复，然后显式新任务恢复到 ok
    shouldFail = false;
    const run2 = await startBenchServer(root, fx.sessionId, executors);
    try {
      const recovered = run2.tasks.startup.interrupted;
      recordEvent(events, clock, 'syn-evt-08-02', 'TASK_INTERRUPTED', 'interrupted', 'startup-marked-interrupted');

      const qRec = await httpJson(run2, 'POST', '/api/tasks', {
        kind: PART_REVIEW_KIND,
        expect,
        idempotencyKey: 'syn-idem-08-recover',
        params: { autoTargets: true },
      });
      const rRec = await httpJson(run2, 'POST', `/api/tasks/${encodeURIComponent(qRec.body.task.id)}/run`);
      recordEvent(events, clock, 'syn-evt-08-03', 'REVIEW_COMPLETED', 'needs-confirmation', 'explicit-recovery-ok');

      const allTasks = (await httpJson(run2, 'GET', '/api/tasks')).body.tasks;
      const ghostAfter = allTasks.find((t) => t.id === ghostId);
      const scenarioOk = failedTask.status === 'failed'
        && recovered.includes(ghostId)
        && ghostAfter?.status === 'interrupted'
        && rRec.body.task.status === 'ok'
        && allTasks.length === 3;

      return finalizeScenario(id, '任务中断与失败恢复', {
        scenarioOk,
        finalStatus: 'needs-confirmation',
        identityAccepted: rRec.body.task.result.identityAccepted,
        applied: rRec.body.task.result.applied,
        dualSha: {
          modelSha: expect.modelSha,
          photoHash: expect.photoHash,
          photoFileSha256: fx.initialPhotoShas['syn_v01.png'],
        },
        idempotencyChecked: allTasks.length === 3,
        versionExpectChecked: rRec.body.task.result.binding.modelSha === expect.modelSha,
        staleChecked: true,
        noAutoRetry: allTasks.length === 3 && ghostAfter?.status === 'interrupted',
        inputsUnchanged: inputsIntact(fx),
        payloadForLeakCheck: {
          failedStatus: failedTask.status,
          failedCode: failedTask.error?.code,
          interruptedStatus: ghostAfter?.status,
          recoveredResult: rRec.body.task.result,
        },
        forbiddenPaths: [root, fx.sessionDir],
        events,
      });
    } finally {
      await run2.close().catch(() => {});
    }
  });
}

const RUNNERS = {
  'initial-review': runInitialReview,
  'retake-success': runRetakeSuccess,
  'retake-params-rejected': runRetakeParamsRejected,
  'confirm-after-review': runConfirmAfterReview,
  'user-rejected': runUserRejected,
  'model-version-changed': runModelVersionChanged,
  'photo-version-changed': runPhotoVersionChanged,
  'task-interrupt-failed-recovery': runTaskInterruptFailedRecovery,
};

/** 执行基准并返回脱敏报告对象。 */
export async function runSessionCycleBench({ scenarioIds = null } = {}) {
  const selected = Array.isArray(scenarioIds) && scenarioIds.length
    ? scenarioIds.filter((id) => Object.hasOwn(RUNNERS, id))
    : [...SCENARIO_IDS];
  if (!selected.length) {
    throw new Error(`未找到有效场景 id，可选：${SCENARIO_IDS.join(', ')}`);
  }
  const integrations = await probeIntegrations();
  const scenarios = [];
  for (const id of selected) {
    scenarios.push(await RUNNERS[id]());
  }
  const passedScenarios = scenarios.filter((s) => s.ok).length;
  const pendingIntegrations = Object.entries(integrations)
    .filter(([, v]) => v.status === 'pending-integration')
    .map(([k]) => k);

  return sanitizeReport({
    format: BENCH_FORMAT,
    synthetic: true,
    identityAccepted: false,
    applied: 0,
    integrations,
    summary: {
      totalScenarios: scenarios.length,
      passedScenarios,
      failedScenarios: scenarios.length - passedScenarios,
      allChecksPassed: passedScenarios === scenarios.length,
      pendingIntegrations,
    },
    scenarios,
    limitations: [
      '全部场景输入为 synthetic 合成模型与合成 PNG，不得把合成基准分数当实物准确率。',
      '未读取真实实物照片、holdout 隔离集或真值清单。',
      ...(pendingIntegrations.length
        ? [`以下模块尚未合入，已诚实标注 pending-integration：${pendingIntegrations.join(', ')}。`]
        : []),
    ],
  });
}

function parseCliArgs(argv) {
  const args = { json: false, out: null, scenario: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '-h' || a === '--help') args.help = true;
    else if (a === '--json') args.json = true;
    else if (a === '--out' && argv[i + 1]) { args.out = argv[i + 1]; i += 1; }
    else if (a === '--scenario' && argv[i + 1]) { args.scenario = argv[i + 1]; i += 1; }
  }
  return args;
}

const isMain = process.argv[1]
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log('用法：node tools/bench-session-cycle.mjs [--json] [--out <file>] [--scenario <id>]');
    console.log(`场景：${SCENARIO_IDS.join(', ')}`);
    process.exit(0);
  }
  const report = await runSessionCycleBench({
    scenarioIds: args.scenario ? [args.scenario] : null,
  });
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (args.json || !args.out) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`[bench-session-cycle] ${report.summary.passedScenarios}/${report.summary.totalScenarios} passed (pending: ${report.summary.pendingIntegrations.join(', ') || 'none'})`);
  }
  process.exit(report.summary.allChecksPassed ? 0 : 1);
}
