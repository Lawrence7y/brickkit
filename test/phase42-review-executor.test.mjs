// 42D 独立返修：只读零件复核执行器的失败关闭、候选排序与会话绑定。
// 只使用本地 Node 测试：临时目录 + 注入报告 + 临时 session-serve，不构建网页、不碰真实照片/模型/留出数据。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createSessionServer } from '../src/core/session-server.js';
import { PART_REVIEW_KIND, createPartReviewExecutor, summarizeReview } from '../tools/session-part-review.mjs';

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const quietLog = { log() {}, warn() {}, error() {} };
const binding = { modelSha: 'a'.repeat(64), photoHash: 'b'.repeat(64) };

function defaultReport(overrides = {}) {
  return {
    ok: true,
    errors: [],
    warnings: [],
    limitations: [],
    stats: { inputs: { partIds: ['p1'] } },
    physical: { hypotheses: [], stats: { evaluated: 0, truncated: false }, blocked: [] },
    ranking: { decision: 'insufficient', bestId: null, ranked: [], reasons: ['no-evidence'], truncated: false },
    retakes: { suggestions: [] },
    selection: { selectedPartIds: ['p1'], suspects: [], blocked: false, reasons: [] },
    applied: 0,
    identityAccepted: false,
    ...overrides,
  };
}

function fifteenCandidateReport() {
  const modelParts = [
    { id: 'p1', part: '3001', at: [0, 0, 0], rot: 90, up: '+z', snot: 2, color: 5, locked: true },
    { id: 'p2', part: '3002', at: [1, 0, 0] },
    { id: 'p3', part: '3003', at: [2, 0, 0] },
  ];
  const hypotheses = [];
  for (let i = 1; i <= 15; i += 1) {
    const id = `h${String(i).padStart(2, '0')}`;
    hypotheses.push({
      id,
      changes: [{ partId: i === 1 ? 'p1' : 'p2', after: { part: `30${String(i).padStart(2, '0')}`, at: [i, 0, 0] } }],
    });
  }
  // h13 在展示的前 12 项内，用来验证联合变更不会被 firstChangeFor 截断。
  hypotheses[12].changes = [
    { partId: 'p1', after: { part: '3011', color: 7 } },
    { partId: 'p2', after: { part: '3022', at: [1, 1, 0], snot: 1 } },
    { partId: 'p3', after: { part: '3033' } },
  ];
  hypotheses[13].changes = [
    { partId: 'p2', after: { part: '3014', at: [2, 0, 1], rot: 90, up: '-y', snot: 1 } },
    { partId: 'p3', after: { part: '3015', at: [3, 0, 1] } },
  ];
  const ranked = ['h15', 'h13', 'h12', 'h11', 'h10', 'h09', 'h08', 'h07', 'h06', 'h05', 'h04', 'h03', 'h02', 'h01', 'h14']
    .map((id, i) => ({ id, support: 10 - i, regress: 0, views: id === 'h14' ? Array.from({ length: 6 }, (_, j) => ({ verdict: 'ok', delta: j / 10 })) : 2, verdict: 'improved', score: 1 }));
  const fineRows = Array.from({ length: 15 }, (_, i) => ({
    id: `h${String(i + 1).padStart(2, '0')}`, delta: i / 100, support: 1, regress: 0,
    views: i === 13 ? Array.from({ length: 4 }, () => ({ verdict: 'ok', delta: 0.1 })) : 3,
  }));
  const report = defaultReport({
    stats: { inputs: { partIds: ['p1', 'p2'] } },
    physical: { hypotheses, stats: { evaluated: 15, truncated: false }, blocked: [] },
    ranking: { decision: 'review-candidate', bestId: 'h14', ranked, reasons: [], truncated: false },
    fineGeometry: {
      available: true, truncated: true, limitations: ['private /secret/path 只覆盖 3 个机位'],
      rows: fineRows, stats: { truncated: true }, errors: [], warnings: [],
    },
  });
  return { report, modelParts };
}

test('42D-R1: 末位胜者、联合变更、计数与精细几何限制', () => {
  const { report, modelParts } = fifteenCandidateReport();
  const summary = summarizeReview(report, { parts: modelParts }, binding, { mode: 'manual' });
  assert.equal(summary.bestId, 'h14');
  assert.equal(summary.candidates[0].id, 'h14');
  assert.equal(summary.candidateCount, 15);
  assert.equal(summary.candidatesOmitted, 3);
  assert.equal(summary.candidates.length, 12);
  assert.equal(summary.candidates[0].views, 6);
  assert.equal(summary.candidates[0].changes.length, 2);
  assert.deepEqual(summary.candidates[0].changes.map((c) => c.partId), ['p2', 'p3']);

  const joint = summary.candidates.find((c) => c.id === 'h13');
  assert.equal(joint.partId, 'p1');
  assert.equal(joint.afterPart, '3011');
  assert.equal(joint.changes.length, 3);
  assert.deepEqual(Object.keys(joint.changes[0]).sort(), [
    'afterAt', 'afterPart', 'afterRot', 'afterSnot', 'afterUp', 'beforeAt', 'beforePart',
    'beforeRot', 'beforeSnot', 'beforeUp', 'color', 'partId',
  ].sort());
  assert.equal(joint.changes[0].beforeAt, '[0, 0, 0]');
  assert.equal(joint.changes[0].beforeRot, 90);
  assert.equal(joint.changes[0].afterRot, 0);
  assert.equal(joint.changes[0].beforeUp, '+z');
  assert.equal(joint.changes[0].afterUp, '+y');
  assert.equal(joint.changes[0].beforeSnot, 2);
  assert.equal(joint.changes[0].afterSnot, 0);
  assert.equal(joint.changes[0].color, 7);

  assert.equal(summary.fineRows[0].id, 'h14');
  assert.equal(summary.fineRows[0].views, 4);
  assert.equal(summary.fineRowCount, 15);
  assert.equal(summary.fineRowsOmitted, 3);
  assert.equal(summary.fineGeometry.available, false);
  assert.equal(summary.fineGeometry.truncated, true);
  assert.match(summary.fineGeometry.reason, /截断/);
  assert.equal(summary.applied, 0);
  assert.equal(summary.identityAccepted, false);
  assert.doesNotMatch(JSON.stringify(summary), /\/secret\/path/);
});

function denseReviewReport() {
  const hypotheses = Array.from({ length: 12 }, (_, i) => ({
    id: `d${String(i + 1).padStart(2, '0')}`,
    changes: [
      { partId: 'a', after: { part: '3001', at: [i, 0, 0] } },
      { partId: 'b', after: { part: '3002', at: [i, 1, 0] } },
      { partId: 'c', after: { part: '3003', at: [i, 2, 0] } },
    ],
  }));
  const ranked = hypotheses.map((h, i) => ({ id: h.id, support: 12 - i, regress: 0, views: 3, verdict: 'improved', score: 1 }));
  return defaultReport({
    stats: { inputs: { partIds: ['a', 'b', 'c'] } },
    physical: { hypotheses, stats: { evaluated: 36, truncated: false }, blocked: [] },
    ranking: { decision: 'review-candidate', bestId: 'd01', ranked, reasons: [], truncated: false },
    selection: {
      selectedPartIds: ['a'],
      suspects: [{ partId: 'a', views: 3, reasons: ['multi-view-consistent'] }],
      blocked: false, reasons: [],
    },
    retakes: {
      suggestions: [{ kind: 'detail', partIds: ['a'], azimuth: null, elevation: null, reason: 'test' }],
    },
    fineGeometry: { available: false, truncated: false, errors: [], warnings: [], limitations: [], rows: [] },
  });
}

function makeExecContext(t, { params = { autoTargets: true }, report = defaultReport(), withMaskIndex = false, mutate = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-42d-exec-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionId = 'review-exec';
  const sessionDir = path.join(root, 'work', sessionId);
  const photosDir = path.join(sessionDir, 'photos');
  const masksDir = path.join(sessionDir, 'masks');
  fs.mkdirSync(path.join(sessionDir, 'loop'), { recursive: true });
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(masksDir, { recursive: true });
  const model = { parts: [{ id: 'p1', part: '3001', at: [0, 0, 0] }] };
  const modelBytes = Buffer.from(`${JSON.stringify(model)}\n`);
  const modelFile = path.join(sessionDir, 'model.brick.json');
  fs.writeFileSync(modelFile, modelBytes);
  const frontBytes = Buffer.from('front-photo');
  const detailBytes = Buffer.from('detail-photo');
  fs.writeFileSync(path.join(photosDir, 'front.png'), frontBytes);
  fs.writeFileSync(path.join(photosDir, 'detail.png'), detailBytes);
  const manifestFile = path.join(sessionDir, 'loop', 'photos.json');
  const photos = [
    { id: 'front', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, sha256: sha(frontBytes) },
    { id: 'detail', file: 'detail.png', kind: 'detail', sha256: sha(detailBytes) },
  ];
  const writeManifest = (rows = photos) => fs.writeFileSync(manifestFile, `${JSON.stringify({ photos: rows })}\n`);
  writeManifest();
  if (withMaskIndex) {
    fs.writeFileSync(path.join(masksDir, 'index.json'), JSON.stringify({
      masks: {
        'front.png': {
          photoFile: 'front.png', file: 'front.png.mask.png', maskFile: 'masks/front.png.mask.png',
          sha256: 'c'.repeat(64), photoSha256: sha(frontBytes), reviewed: true, method: 'manual',
        },
      },
    }));
  }
  const versions = {
    model: { sha: sha(modelBytes), n: 1, present: true, parseOk: true },
    photos: { hash: 'd'.repeat(64), version: 1, count: 2 },
  };
  const ctx = {
    root,
    sessionId,
    paths: { root, sessionDir, photosDir, modelFile },
    store: { getVersions: () => versions },
    task: {
      id: 'task-1', sessionId, inputVersion: { modelSha: versions.model.sha, photoHash: versions.photos.hash },
    },
    params,
  };
  const seen = { photos: null, options: null };
  const executor = createPartReviewExecutor({
    review: async (modelArg, photoSet, catalog, options) => {
      seen.photos = photoSet;
      seen.options = options;
      if (mutate) mutate({ root, sessionDir, photosDir, manifestFile, versions, writeManifest });
      return typeof report === 'function' ? report({ modelSha256: options.modelSha256 }) : report;
    },
    catalogLoader: () => ({ parts: {}, colors: {} }),
  });
  return { ctx, executor, seen, versions, writeManifest, sessionDir, photosDir, root };
}

test('42D-R2: 合法弃权、会话掩膜索引与只读执行', async (t) => {
  const ctxState = makeExecContext(t, { withMaskIndex: true });
  const result = await ctxState.executor(ctxState.ctx);
  assert.equal(result.ok, true);
  assert.equal(result.applied, 0);
  assert.equal(result.identityAccepted, false);
  assert.equal(ctxState.seen.photos.photos[0].foregroundMask.reviewed, true);
  assert.equal(ctxState.seen.photos.photos[1].foregroundMask, undefined);
  assert.ok(ctxState.seen.options.maskDir.endsWith('masks'));
  assert.ok(!('foregroundMask' in JSON.parse(fs.readFileSync(path.join(ctxState.sessionDir, 'loop', 'photos.json'), 'utf8')).photos[0]));
});

test('42D-R3: 错误报告、绑定不符与写回声明一律失败关闭', async (t) => {
  const cases = [
    ['ok:false', { ok: false, errors: [] }, 'review-incomplete'],
    ['非空错误', defaultReport({ errors: [{ code: 'bad', msg: '失败 /private/model.brick.json' }] }), 'review-errors'],
    ['模型绑定不符', defaultReport({ modelSha256: 'e'.repeat(64) }), 'report-binding-mismatch'],
    ['实例绑定不符', defaultReport({ stats: { inputs: { partIds: ['p2'] } } }), 'report-binding-mismatch'],
    ['applied 非零', defaultReport({ applied: 1 }), 'read-only-violation'],
    ['身份确认', defaultReport({ identityAccepted: true }), 'read-only-violation'],
  ];
  for (const [name, report, code] of cases) {
    const state = makeExecContext(t, { params: { partIds: ['p1'] }, report });
    await assert.rejects(state.executor(state.ctx), (err) => {
      assert.equal(err.code, code, name);
      assert.ok(!String(err.message).includes('/private'), name);
      assert.ok(!String(err.message).includes(state.root), name);
      return true;
    }, name);
  }
});

test('42D-R4: 执行中清单角度、原图文件、数量和版本变化都会作废结果', async (t) => {
  const cases = [
    ['角度变化', ({ manifestFile, photos }) => {
      const rows = JSON.parse(fs.readFileSync(manifestFile, 'utf8')).photos;
      rows[0].azimuth = 90;
      fs.writeFileSync(manifestFile, JSON.stringify({ photos: rows }));
      void photos;
    }, 'input-changed'],
    ['清单缺失机位', ({ writeManifest }) => {
      writeManifest([{ id: 'detail', file: 'detail.png', kind: 'detail' }]);
    }, 'input-changed'],
    ['原图缺失', ({ photosDir }) => fs.unlinkSync(path.join(photosDir, 'front.png')), 'input-changed'],
    ['照片数量变化', ({ photosDir, versions }) => {
      fs.writeFileSync(path.join(photosDir, 'extra.png'), Buffer.from('extra'));
      versions.photos.count = 3;
    }, 'input-changed'],
    ['版本变化', ({ versions }) => {
      versions.model.sha = '1'.repeat(64);
      versions.photos = { hash: '2'.repeat(64), version: 2, count: 2 };
    }, 'stale-input'],
  ];
  for (const [name, mutate, code] of cases) {
    const state = makeExecContext(t, { mutate });
    await assert.rejects(state.executor(state.ctx), (err) => {
      assert.equal(err.code, code, name);
      assert.ok(!String(err.message).includes(state.root), name);
      return true;
    }, name);
  }
});

async function httpJson(base, method, route, body) {
  const res = await fetch(`${base}${route}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* keep null */ }
  return { status: res.status, body: json };
}

async function openTempService({ root, sessionId, withModel, report = defaultReport(), modelParts = [{ id: 'p1', part: '3001' }], executors = null }) {
  if (!root) {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-42d-service-'));
    const sessionDir = path.join(root, 'work', sessionId);
    const photosDir = path.join(sessionDir, 'photos');
    fs.mkdirSync(path.join(sessionDir, 'loop'), { recursive: true });
    fs.mkdirSync(photosDir, { recursive: true });
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dist', 'viewer.html'), '<!doctype html><title>test</title>');
    const photoBytes = Buffer.from('front');
    fs.writeFileSync(path.join(photosDir, 'front.png'), photoBytes);
    fs.writeFileSync(path.join(sessionDir, 'loop', 'photos.json'), JSON.stringify({
      photos: [{ id: 'front', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, sha256: sha(photoBytes) }],
    }));
    if (withModel) {
      fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), `${JSON.stringify({ parts: modelParts })}\n`);
    }
  }
  const execs = executors || {
    [PART_REVIEW_KIND]: createPartReviewExecutor({ review: async () => report, catalogLoader: () => ({ parts: {}, colors: {} }) }),
  };
  const app = createSessionServer({
    root, sessionId, pollIntervalMs: 0, log: quietLog, executors: execs,
  });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  return {
    app,
    base: `http://127.0.0.1:${app.server.address().port}`,
    root,
    sessionDir: path.join(root, 'work', sessionId),
    close: () => app.close(),
  };
}

async function startTempService(t, opts) {
  const service = await openTempService(opts);
  t.after(async () => {
    await service.close().catch(() => {});
    fs.rmSync(service.root, { recursive: true, force: true });
  });
  return service;
}

async function createAndRun(base, params, kind = PART_REVIEW_KIND) {
  const created = await httpJson(base, 'POST', '/api/tasks', { kind, params });
  assert.equal(created.status, 201);
  const id = created.body.task.id;
  const run = await httpJson(base, 'POST', `/api/tasks/${id}/run`);
  return { id, run, detail: await httpJson(base, 'GET', `/api/tasks/${id}`) };
}

test('42D-R5: 合法参数但模型缺失时 /api/tasks/run 必须 failed', async (t) => {
  const { base, root } = await startTempService(t, { sessionId: 'missing-model', withModel: false });
  const { run, detail } = await createAndRun(base, { autoTargets: true });
  assert.equal(run.body.task.status, 'failed');
  assert.equal(run.body.task.error.code, 'model-missing');
  assert.equal(detail.body.task.status, 'failed');
  assert.doesNotMatch(JSON.stringify(run.body), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('42D-R6: session-tasks 存盘后候选合同仍可读', async (t) => {
  const { report } = fifteenCandidateReport();
  const { base } = await startTempService(t, { sessionId: 'stored-summary', withModel: true, report });
  const { run, detail } = await createAndRun(base, { autoTargets: true });
  assert.equal(run.body.task.status, 'ok');
  const result = detail.body.task.result;
  assert.equal(result.candidateCount, 15);
  assert.equal(result.candidatesOmitted, 3);
  assert.equal(result.candidates.length, 12);
  assert.equal(result.candidates[0].id, 'h14');
  assert.equal(result.candidates[0].views, 6);
  assert.equal(result.candidateChanges[0].candidateId, 'h14');
  assert.equal(result.candidateChanges[0].partId, 'p2');
  assert.equal(result.fineGeometry.available, false);
  assert.equal(result.fineGeometry.truncated, true);
  assert.equal(result.fineRows[0].id, 'h14');
  assert.equal(result.applied, 0);
  assert.equal(result.identityAccepted, false);
});

test('42D-R7: 真实 HTTP 读回与重启后保留 suspects/retakes/36 条完整变更', async (t) => {
  const report = denseReviewReport();
  const modelParts = [
    { id: 'a', part: '3001', at: [0, 0, 0] },
    { id: 'b', part: '3002', at: [1, 0, 0] },
    { id: 'c', part: '3003', at: [2, 0, 0] },
  ];
  const first = await openTempService({ sessionId: 'dense-summary', withModel: true, report, modelParts });
  let current = first;
  t.after(async () => {
    await current.close().catch(() => {});
    fs.rmSync(first.root, { recursive: true, force: true });
  });
  const { id, run, detail } = await createAndRun(first.base, { autoTargets: true });
  assert.equal(run.body.task.status, 'ok');

  const result = detail.body.task.result;
  assert.equal(result.candidates.length, 12);
  assert.equal(result.candidateCount, 12);
  assert.equal(result.candidatesOmitted, 0);
  assert.ok(Array.isArray(result.suspects));
  assert.deepEqual(result.suspects[0].reasons, ['multi-view-consistent']);
  assert.ok(Array.isArray(result.retakes));
  assert.deepEqual(result.retakes[0].partIds, ['a']);
  assert.equal(result.retakes[0].azimuth, null);
  assert.equal(result.retakes[0].elevation, null);
  const perCandidate = new Map();
  for (const change of result.candidateChanges) {
    perCandidate.set(change.candidateId, (perCandidate.get(change.candidateId) || 0) + 1);
    assert.ok(Object.prototype.hasOwnProperty.call(change, 'beforeUp'));
    assert.ok(Object.prototype.hasOwnProperty.call(change, 'afterSnot'));
  }
  assert.equal(result.candidateChanges.length, 36);
  assert.equal(perCandidate.size, 12);
  assert.deepEqual([...perCandidate.values()], Array.from({ length: 12 }, () => 3));

  await first.close();
  current = await openTempService({ root: first.root, sessionId: 'dense-summary', withModel: true, report, modelParts });
  const reopened = await httpJson(current.base, 'GET', `/api/tasks/${id}`);
  assert.equal(reopened.body.task.status, 'ok');
  assert.deepEqual(reopened.body.task.result.candidateChanges, result.candidateChanges);
  assert.deepEqual(reopened.body.task.result.suspects, result.suspects);
  assert.deepEqual(reopened.body.task.result.retakes, result.retakes);
});

test('42D-R8: 普通任务仍使用旧的 shrinkValue 限制', async (t) => {
  const genericExecutors = {
    generic: async () => ({
      ok: true,
      format: 'generic/1',
      stage: 'generic',
      suspects: [{ partId: 'a', views: 3, reasons: ['multi-view-consistent'] }],
      retakes: [{ kind: 'detail', partIds: ['a'], azimuth: null, elevation: null, reason: 'test' }],
      candidateChanges: Array.from({ length: 36 }, (_, i) => ({ candidateId: `d${i}`, partId: 'a' })),
    }),
  };
  const { base } = await startTempService(t, { sessionId: 'generic-shrink', withModel: false, executors: genericExecutors });
  const { run, detail } = await createAndRun(base, {}, 'generic');
  assert.equal(run.body.task.status, 'ok');
  const result = detail.body.task.result;
  assert.deepEqual(result.suspects, { count: 1 });
  assert.deepEqual(result.retakes, { count: 1 });
  assert.deepEqual(result.candidateChanges, { count: 36 });
});

test('42D-R9: fineSummary 优先真实错误与截断原因', () => {
  const report = defaultReport({
    fineGeometry: {
      available: false,
      truncated: true,
      errors: [{ code: 'decode-failed', msg: '真实几何解码失败 /private/model.dat' }],
      warnings: [],
      limitations: ['通用限制'],
      rows: [],
    },
  });
  const summary = summarizeReview(report, { parts: [] }, binding);
  assert.match(summary.fineGeometry.reason, /真实几何解码失败/);
  assert.doesNotMatch(summary.fineGeometry.reason, /通用限制/);
  assert.doesNotMatch(JSON.stringify(summary), /\/private\/model\.dat/);
});
