// 交付语义的关键状态流转回归（本轮复核阻断 1–5）。
//
// 每条都对应复核给的具体反例，全部用真实 store / 真实 HTTP / 真实 photo-loop 状态函数：
//   B1  连续两条 applied（v0→v1 A，v1→v2 B）不得让 A 永久 stale
//   B2  model-stale 时新增机关（mechanisms 变了）必须作废 check 结论，不得 formal
//   B3  POST 纠正后 /api/status 必须与 /api/info 同义（不得仍 completed/formal）
//   B4  非法 resolution status 不得被当成终态解除门禁；store 与 loop 字段名一致
//   B5  needs-photo 属于未解决，阻断 formal
//   B6  「确认仍在当前模型」= 受控 stale → superseded，且只在 stale 时可用
//
// 不跑 diff、不启浏览器。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createSessionServer } from '../src/core/session-server.js';
import { createSessionStore } from '../src/core/session-store.js';
import {
  deriveCorrectionEffectiveness, resolveInheritedFlags, summarizeEffectiveness,
} from '../src/core/correction-effectiveness.js';
import {
  collectPhotoEvidence, createLoopContext, currentBindings, evaluateDeliveryGate, mechanismsDigestOf,
  runStage, summarizeCorrections, summarizeSession, writeJsonAtomic,
} from '../tools/photo-loop.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quietLog = { log() {}, warn() {}, error() {} };
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const sha256Of = (b) => crypto.createHash('sha256').update(b).digest('hex');

function makeSession(root, sessionId) {
  const store = createSessionStore({ root, sessionId, log: quietLog });
  store.writeModel(`${JSON.stringify({
    format: 'brickbuild', version: '0.2', meta: { name: 'flow-fx', front: '+z' },
    parts: [
      { id: 'base', part: '3958', color: 15, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 },
      { id: 'p070', part: '3001', color: 15, at: [0, 1, 0], rot: 0, up: '+y', snot: 0, step: 2 },
      { id: 'p071', part: '3001', color: 15, at: [2, 1, 0], rot: 0, up: '+y', snot: 0, step: 2 },
    ],
    steps: [{ index: 1, parts: ['base'] }, { index: 2, parts: ['p070', 'p071'] }],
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
      runsDir: path.join(store.paths.sessionDir, 'runs'),
    },
  };
}

const ALL_IDS = ['orbit-0', 'orbit-45', 'orbit-90', 'orbit-135', 'orbit-180', 'orbit-225', 'orbit-270', 'orbit-315', 'flat-0', 'flat-90', 'flat-180', 'flat-270', 'top'];

/** 写满 14 机位 + 带全部绑定的 check/validate/diff 证据。
 *  `opts.check = false` 时不写 check（用于验证「check 未被刷新」的场景）。 */
function seedGreenEvidence(layout, { check: writeCheck = true } = {}) {
  const set = {
    format: 'brickbuild-photos', version: '0.2', capture: { reference: '方格纸' },
    photos: [
      ...['orbit-0', 'orbit-45', 'orbit-90', 'orbit-135', 'orbit-180', 'orbit-225', 'orbit-270', 'orbit-315'].map((id) => ({
        id, file: `${id}.png`, kind: 'exterior', azimuth: Number(id.split('-')[1]), elevation: 30, roll: 0, width: 3200, height: 3200,
      })),
      ...['flat-0', 'flat-90', 'flat-180', 'flat-270'].map((id) => ({
        id, file: `${id}.png`, kind: 'exterior', azimuth: Number(id.split('-')[1]), elevation: 0, roll: 0, width: 3200, height: 3200,
      })),
      { id: 'top', file: 'top.png', kind: 'exterior', azimuth: 0, elevation: 88, roll: 0, width: 3200, height: 3200 },
    ],
    skipped: [{ slot: 'bottom', reason: '展示架固定' }],
  };
  writeJsonAtomic(layout.manifestFile, set);
  for (const p of set.photos) fs.writeFileSync(path.join(layout.photosDir, p.file), `bytes-${p.id}`);
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: path.dirname(path.dirname(layout.sessionDir)), sessionId: path.basename(layout.sessionDir), opts: {} });
  const b = currentBindings(ctx);
  if (writeCheck) {
    writeJsonAtomic(layout.checkFile, {
      complete: true, total: 14, have: [], missing: [], warnings: [], missingFiles: [],
      _binding: {
        manifestDigest: b.manifestDigest, photoHash: b.photoHash, modelSha: b.modelSha,
        mechanismsDigest: mechanismsDigestOf(readJson(layout.modelFile)),
      },
    });
  }
  const run = (id, stage, file, body) => {
    const dir = path.join(layout.runsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(path.join(dir, 'run.json'), {
      schemaVersion: 'photo-loop-run/1', runId: id, stage, status: 'ok',
      startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:01.000Z', pid: process.pid,
      inputDigest: 'fx', inputs: [], bindings: {
        modelSha: b.modelSha, modelN: b.modelN, photoHash: b.photoHash, photoCount: b.photoCount, manifestDigest: b.manifestDigest,
      },
      outputs: [], commands: [], exitCode: 0, error: null, nextStage: null,
    });
    writeJsonAtomic(path.join(dir, file), body);
  };
  run('v-ok', 'validate', 'validate.json', { evaluation: { ok: true, errors: 0, errorCodes: [], warnings: 0, structural: [], structuralTotal: 0, advisories: [] } });
  run('d-ok', 'diff', 'diff.summary.json', { evaluation: {
    ok: true, score: 0.93, threshold: 0.6, gatePassed: true, minPhotoScore: 0.92, failedViews: [],
    scoredPhotos: ALL_IDS.length, nonDegraded: ALL_IDS.length, degraded: [], validPhotoIds: ALL_IDS, missingPhotoIds: [], reasons: [],
  } });
  return set;
}

/* ---------------------------------------------------------------- B1 连续 applied */

test('[B1] 连续两条 applied（v0→v1 A，v1→v2 B）：A 被继承，不算 stale，不阻断交付', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-flow-b1-'));
  try {
    const { store, layout } = makeSession(root, 'b1');
    seedGreenEvidence(layout);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b1', opts: {} });

    // v0 → v1：应用 A
    const v0 = store.getVersions().model.sha;
    const a = store.addCorrection({ partId: 'p070', comment: 'A' }).row;
    const m1 = JSON.parse(fs.readFileSync(store.paths.modelFile, 'utf8'));
    m1.meta = { ...(m1.meta || {}), a: true };
    store.writeModel(`${JSON.stringify(m1, null, 2)}\n`);
    const v1 = store.getVersions().model.sha;
    assert.notEqual(v1, v0);
    store.recordCorrectionResolution({ correctionKey: a.correctionKey, status: 'applied', modelShaBefore: v0, modelShaAfter: v1 });

    // v1 → v2：应用 B
    const b = store.addCorrection({ partId: 'p071', comment: 'B' }).row;
    const m2 = JSON.parse(fs.readFileSync(store.paths.modelFile, 'utf8'));
    m2.meta = { ...(m2.meta || {}), b: true };
    store.writeModel(`${JSON.stringify(m2, null, 2)}\n`);
    const v2 = store.getVersions().model.sha;
    assert.notEqual(v2, v1);
    store.recordCorrectionResolution({ correctionKey: b.correctionKey, status: 'applied', modelShaBefore: v1, modelShaAfter: v2 });

    const merged = store.listCorrections().corrections;
    const rowA = merged.find((c) => c.correctionKey === a.correctionKey);
    const rowB = merged.find((c) => c.correctionKey === b.correctionKey);
    assert.equal(rowA.staleApplied, false, 'A 的修改仍在 v2 里（链式继承），不得判 stale');
    assert.equal(rowA.effectiveState, 'applied');
    assert.equal(rowB.staleApplied, false, 'B 是最新一条，直接有效');
    assert.equal(store.listCorrections().summary.staleApplied, 0);
    assert.equal(store.listCorrections().summary.openUnresolved, 0);

    // 重新绑定证据到 v2 后应可 completed/formal（证明连续纠正是可达的正常路径）
    seedGreenEvidence(layout);
    const st = summarizeSession(ctx, { stage: null });
    assert.equal(st.loopState, 'completed', `连续纠正后应可 completed：${JSON.stringify(st.loopReasons)}`);
    assert.equal(st.delivery.formal, true, `连续纠正后应可正式交付：${JSON.stringify(st.delivery.reasons)}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('[B1] 链断开（B 不是从 A 的结果继续）→ A 判 stale；确认后清除', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-flow-b1b-'));
  try {
    const { store } = makeSession(root, 'b1b');
    const v0 = store.getVersions().model.sha;
    const a = store.addCorrection({ partId: 'p070', comment: 'A' }).row;
    const m1 = JSON.parse(fs.readFileSync(store.paths.modelFile, 'utf8'));
    m1.meta = { ...(m1.meta || {}), a: true };
    store.writeModel(`${JSON.stringify(m1, null, 2)}\n`);
    const v1 = store.getVersions().model.sha;
    store.recordCorrectionResolution({ correctionKey: a.correctionKey, status: 'applied', modelShaBefore: v0, modelShaAfter: v1 });

    // 有人从 v0（不是 v1）重新写了一个分支模型 → 新 sha 既不是 v0 也不是 v1
    const m2 = { ...JSON.parse(fs.readFileSync(store.paths.modelFile, 'utf8')), meta: { branch: 'from-v0' } };
    store.writeModel(`${JSON.stringify(m2, null, 2)}\n`);
    const vBranch = store.getVersions().model.sha;
    assert.notEqual(vBranch, v1);
    const b = store.addCorrection({ partId: 'p071', comment: 'B' }).row;
    store.recordCorrectionResolution({ correctionKey: b.correctionKey, status: 'applied', modelShaBefore: v0, modelShaAfter: vBranch });

    const merged = store.listCorrections().corrections;
    const rowA = merged.find((c) => c.correctionKey === a.correctionKey);
    assert.equal(rowA.staleApplied, true, 'B 的起点不是 v1 → A 无法证明仍在当前模型 → stale');
    // 确认入口可以清除
    store.confirmCorrectionStillEffective(a.correctionKey, { by: 'test' });
    const after = store.listCorrections();
    assert.equal(after.summary.staleApplied, 0, '确认后 stale 应清零');
    assert.equal(after.corrections.find((c) => c.correctionKey === a.correctionKey).effectiveState, 'superseded');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- B2 机关集合变化 */

test('[B2] model-stale 且机关集合变化 → check 结论作废，不得 formal（新增 hinge 的照片缺失必须拦）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-flow-b2-'));
  try {
    const { store, layout } = makeSession(root, 'b2');
    // ① 先在没有机关时跑真实 inspect → complete=true
    const set = {
      format: 'brickbuild-photos', version: '0.2', capture: { reference: '方格纸' },
      photos: [
        ...['orbit-0', 'orbit-45', 'orbit-90', 'orbit-135', 'orbit-180', 'orbit-225', 'orbit-270', 'orbit-315'].map((id) => ({
          id, file: `${id}.png`, kind: 'exterior', azimuth: Number(id.split('-')[1]), elevation: 30, roll: 0, width: 3200, height: 3200,
        })),
        ...['flat-0', 'flat-90', 'flat-180', 'flat-270'].map((id) => ({
          id, file: `${id}.png`, kind: 'exterior', azimuth: Number(id.split('-')[1]), elevation: 0, roll: 0, width: 3200, height: 3200,
        })),
        { id: 'top', file: 'top.png', kind: 'exterior', azimuth: 0, elevation: 88, roll: 0, width: 3200, height: 3200 },
      ],
      skipped: [{ slot: 'bottom', reason: '展示架固定' }],
    };
    writeJsonAtomic(layout.manifestFile, set);
    for (const p of set.photos) fs.writeFileSync(path.join(layout.photosDir, p.file), `bytes-${p.id}`);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b2', opts: {} });
    const inspect1 = await runStage(ctx, 'inspect', { force: true, quiet: true });
    assert.equal(inspect1.status, 'ok');
    assert.equal(readJson(layout.checkFile).complete, true, '无机关时应 complete');

    // ② 模型加上 hinge 机关（清单与照片都不动）
    const model = JSON.parse(fs.readFileSync(layout.modelFile, 'utf8'));
    model.mechanisms = [{ id: 'hatch', type: 'hinge', label: '舱盖', parts: ['p070'] }];
    store.writeModel(`${JSON.stringify(model, null, 2)}\n`);

    const ev = collectPhotoEvidence(ctx);
    assert.equal(ev.evidence.checkBinding, 'stale', `机关集合变了必须 stale（旧实现会判 model-stale 并放行），实得 ${ev.evidence.checkBinding}`);
    assert.equal(ev.evidence.complete, false, '机关照片未拍时必须 complete=false');
    assert.ok(ev.evidence.missing.some((m) => /机位覆盖证据不可用/.test(m)), JSON.stringify(ev.evidence.missing));

    // 补 validate/diff 证据（绑新模型），但**不**重写 check —— check 还是加机关前那份。
    seedGreenEvidence(layout, { check: false });
    const st = summarizeSession(ctx, { stage: null });
    // stale check 会进 evidence.missing，所以连「产出文件」也会被拦（比只拦正式交付更严格，方向正确）。
    assert.equal(st.exportGate.passed, false, `证据作废时 exportGate 应为 false：${JSON.stringify(st.exportGate.reasons)}`);
    assert.ok(st.exportGate.reasons.some((r) => /机位覆盖证据不可用/.test(r)), JSON.stringify(st.exportGate.reasons));
    assert.equal(st.delivery.formal, false, '机关照片缺失时不得正式交付');
    assert.equal(st.loopState, 'evidence-missing', `应为 evidence-missing，实得 ${st.loopState}`);

    // 纯函数层：当前模型的 checkPhotos 也确实判 complete=false
    const { checkPhotos } = await import('../src/core/core.js');
    assert.equal(checkPhotos(set, model).complete, false, 'checkPhotos(当前模型) 必须 complete=false');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- B3 POST 后 /api/status */

function httpJson(baseUrl, method, p, body = null) {
  const url = new URL(p, baseUrl);
  const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
  return new Promise((resolve, reject) => {
    const req = http.request({
      method, hostname: url.hostname, port: url.port, path: `${url.pathname}${url.search}`,
      headers: payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {},
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch { json = null; }
        resolve({ status: res.statusCode, body: json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('[B3] POST 一条纠正后：/api/status 不得仍是 completed/formal，且与 /api/info 同义', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-flow-b3-'));
  let app = null;
  try {
    const { store, layout } = makeSession(root, 'b3');
    seedGreenEvidence(layout);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b3', opts: {} });
    const before = summarizeSession(ctx, { stage: null });
    assert.equal(before.loopState, 'completed');
    assert.equal(before.delivery.formal, true);
    // 页面路径需要 dist/viewer.html
    fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, 'dist', 'viewer.html'), path.join(root, 'dist', 'viewer.html'));

    app = createSessionServer({ root, sessionId: 'b3', executors: {}, pollIntervalMs: 0, allowTaskRun: false, log: quietLog });
    await new Promise((resolve, reject) => {
      app.server.once('error', reject);
      app.server.listen(0, '127.0.0.1', resolve);
    });
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    const post = await httpJson(baseUrl, 'POST', '/api/corrections', { partId: 'p070', comment: '新意见' });
    assert.equal(post.status, 201, JSON.stringify(post.body));
    assert.equal(post.body.correction.state, 'open');

    const status = await httpJson(baseUrl, 'GET', '/api/status');
    const info = await httpJson(baseUrl, 'GET', '/api/info');
    assert.equal(info.body.corrections.openUnresolved, 1, '/api/info 必须报告未解决 1 条');
    assert.notEqual(status.body.loopState, 'completed', `POST 后 /api/status 不得仍是 completed，实得 ${status.body.loopState}`);
    assert.equal(status.body.loopState, 'pending-confirmation');
    assert.equal(status.body.delivery?.formal, false, 'POST 后 /api/status 的 delivery.formal 必须为 false');
    assert.equal(status.body._meta?.correctionsDowngraded, true, '_meta 必须标明按纠正降级');
    assert.equal(status.body._meta?.corrections?.openUnresolved, 1);
    // status.json 文件本身不被服务改写（只改视图）
    const onDisk = readJson(path.join(layout.sessionDir, 'status.json'));
    assert.equal(onDisk.loopState, 'completed', 'status.json 文件本身不被服务改写（photo-loop 才是写者）');
    assert.equal(onDisk.delivery.formal, true);
  } finally {
    if (app) { try { await app.close(); } catch { /* ignore */ } }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- B4 非法 status / 字段名 */

test('[B4] 非法 resolution status 不得当终态：记 invalid 并阻断；store 与 loop 一致', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-flow-b4-'));
  try {
    const { store, layout } = makeSession(root, 'b4');
    seedGreenEvidence(layout);
    const corr = store.addCorrection({ partId: 'p070', comment: '脏行测试' }).row;
    // 手写一条非法 status 的 resolution
    fs.appendFileSync(store.paths.resolutionFile, `${JSON.stringify({
      at: '2026-01-01T00:00:02.000Z', correctionKey: corr.correctionKey, idempotencyKey: corr.idempotencyKey,
      status: 'done', by: 'external', note: '非法状态',
    })}\n`);

    const storeView = store.listCorrections();
    const row = storeView.corrections.find((c) => c.correctionKey === corr.correctionKey);
    assert.equal(row.effectiveState, 'open', '非法 status 在 store 侧仍按 open（RESOLUTION_STATUSES 不含 done）');
    assert.equal(storeView.summary.openUnresolved, 1);

    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b4', opts: {} });
    const loopView = summarizeCorrections(ctx, []);
    assert.equal(loopView.openUnresolved, 1, 'loop 侧也必须把它算未解决（旧实现会当成终态放行）');
    assert.equal(loopView.invalidResolutions, 1, '必须单独暴露非法行计数');
    assert.equal(loopView.items.find((i) => i.correctionKey === corr.correctionKey).effectiveState, 'invalid');

    // 两侧字段名一致
    for (const k of ['openUnresolved', 'staleApplied', 'invalidResolutions', 'effectiveHandled']) {
      assert.ok(k in storeView.summary, `store summary 缺 ${k}`);
      assert.ok(k in loopView, `loop summary 缺 ${k}`);
    }

    const st = summarizeSession(ctx, { stage: null });
    assert.notEqual(st.loopState, 'completed', '非法 resolution 不得解除交付门禁');
    assert.equal(st.delivery.formal, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- B5 needs-photo */

test('[B5] needs-photo 属于未解决：不阻断「产出文件」，但阻断 completed/formal', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-flow-b5-'));
  try {
    const { store, layout } = makeSession(root, 'b5');
    seedGreenEvidence(layout);
    const corr = store.addCorrection({ partId: 'p070', comment: '需要补照片' }).row;
    const sha = store.getVersions().model.sha;
    store.recordCorrectionResolution({ correctionKey: corr.correctionKey, status: 'needs-photo', modelShaBefore: sha, modelShaAfter: sha });

    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b5', opts: {} });
    const st = summarizeSession(ctx, { stage: null });
    assert.equal(st.corrections.openUnresolved, 1, 'needs-photo 必须计入未解决');
    assert.deepEqual(st.corrections.unresolvedEffectiveStates, ['needs-photo']);
    assert.equal(st.exportGate.passed, true, '证据齐备时仍可产出文件');
    assert.notEqual(st.loopState, 'completed', 'needs-photo 不得 completed');
    assert.equal(st.delivery.formal, false, 'needs-photo 不得正式交付');
    assert.ok(st.delivery.reasons.some((r) => /未解决/.test(r)), JSON.stringify(st.delivery.reasons));

    // 纯函数层
    const pure = evaluateDeliveryGate({ exportGate: { passed: true, reasons: [] }, evidence: { complete: true }, corrections: { openUnresolved: 1, staleApplied: 0 } });
    assert.equal(pure.formal, false);
    // 派生函数直接判
    const eff = deriveCorrectionEffectiveness({}, { status: 'needs-photo' }, { currentModelSha: sha });
    assert.equal(eff.effectiveState, 'needs-photo');
    assert.equal(eff.effectiveHandled, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- B6 确认入口 */

test('[B6] 确认入口：只在 stale 可用；非 stale 拒绝且不改任何状态', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-flow-b6-'));
  try {
    const { store } = makeSession(root, 'b6');
    // open 状态 → 拒绝
    const openCorr = store.addCorrection({ partId: 'p070', comment: 'open 的' }).row;
    assert.throws(() => store.confirmCorrectionStillEffective(openCorr.correctionKey), (err) => err.code === 'correction-not-stale');
    const afterOpen = store.listCorrections().corrections.find((c) => c.correctionKey === openCorr.correctionKey);
    assert.equal(afterOpen.effectiveState, 'open', '被拒时不得改状态');

    // applied 且当前有效 → 也拒绝（无需确认）
    const c2 = store.addCorrection({ partId: 'p071', comment: 'applied 有效' }).row;
    const sha = store.getVersions().model.sha;
    store.recordCorrectionResolution({ correctionKey: c2.correctionKey, status: 'applied', modelShaBefore: sha, modelShaAfter: sha });
    assert.throws(() => store.confirmCorrectionStillEffective(c2.correctionKey), (err) => err.code === 'correction-not-stale');

    // stale → 允许，且变成 superseded
    const m = JSON.parse(fs.readFileSync(store.paths.modelFile, 'utf8'));
    m.meta = { ...(m.meta || {}), v: 2 };
    store.writeModel(`${JSON.stringify(m, null, 2)}\n`);
    const stale = store.listCorrections().corrections.find((c) => c.correctionKey === c2.correctionKey);
    assert.equal(stale.effectiveState, 'stale', '换版后应为 stale');
    const out = store.confirmCorrectionStillEffective(c2.correctionKey, { by: 'test', note: '人工核对仍在' });
    assert.equal(out.duplicate, false);
    const after = store.listCorrections();
    assert.equal(after.summary.staleApplied, 0, '确认后 stale 应为 0');
    // 本夹具里第一条 open 纠正仍在 → openUnresolved 应为 1（只剩它）
    assert.equal(after.summary.openUnresolved, 1, `只剩那条 open，实得 ${after.summary.openUnresolved}`);
    assert.deepEqual(after.summary.unresolvedEffectiveStates, ['open']);
    assert.equal(after.corrections.find((c) => c.correctionKey === c2.correctionKey).effectiveState, 'superseded');
    // append-only：applied 行仍在
    const rows = fs.readFileSync(store.paths.resolutionFile, 'utf8').trim().split(String.fromCharCode(10)).filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(rows.filter((r) => r.status === 'applied').length, 1);
    assert.equal(rows.filter((r) => r.status === 'superseded').length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- 纯函数：继承链 */

test('[B1] resolveInheritedFlags：链式 applied 判继承，断链不判；superseded 不参与链', () => {
  const chain = [
    { correctionKey: 'a', status: 'applied', modelShaBefore: 'v0', modelShaAfter: 'v1' },
    { correctionKey: 'b', status: 'applied', modelShaBefore: 'v1', modelShaAfter: 'v2' },
  ];
  const m1 = resolveInheritedFlags(chain, 'v2');
  assert.equal(m1.get('a'), true, 'a 被 b 继承');
  assert.equal(m1.get('b'), true, 'b 的终点就是当前模型');
  // 链尾不是当前模型 → 都不算继承
  assert.equal(resolveInheritedFlags(chain, 'v9').get('a'), undefined);
  // 断链
  const broken = [
    { correctionKey: 'a', status: 'applied', modelShaBefore: 'v0', modelShaAfter: 'v1' },
    { correctionKey: 'b', status: 'applied', modelShaBefore: 'v0', modelShaAfter: 'v2' },
  ];
  const m2 = resolveInheritedFlags(broken, 'v2');
  assert.equal(m2.get('a'), undefined, '断链后 a 不被继承');
  assert.equal(m2.get('b'), true);
  // superseded 不参与
  const withSuperseded = [
    { correctionKey: 'a', status: 'applied', modelShaBefore: 'v0', modelShaAfter: 'v1' },
    { correctionKey: 'a', status: 'superseded', modelShaBefore: 'v1', modelShaAfter: 'v2' },
    { correctionKey: 'b', status: 'applied', modelShaBefore: 'v1', modelShaAfter: 'v2' },
  ];
  assert.equal(resolveInheritedFlags(withSuperseded, 'v2').get('b'), true);
});

test('[B4] summarizeEffectiveness 把 needs-photo / invalid / stale 都算 unresolved', () => {
  const s = summarizeEffectiveness([
    { effectiveState: 'open', staleApplied: false, invalidResolution: false, effectiveHandled: false },
    { effectiveState: 'needs-photo', staleApplied: false, invalidResolution: false, effectiveHandled: false },
    { effectiveState: 'invalid', staleApplied: false, invalidResolution: true, effectiveHandled: false },
    { effectiveState: 'stale', staleApplied: true, invalidResolution: false, effectiveHandled: false },
    { effectiveState: 'rejected', staleApplied: false, invalidResolution: false, effectiveHandled: true },
  ]);
  assert.equal(s.openUnresolved, 4);
  assert.equal(s.staleApplied, 1);
  assert.equal(s.invalidResolutions, 1);
  assert.equal(s.effectiveHandled, 1);
  assert.deepEqual(s.unresolvedEffectiveStates, ['invalid', 'needs-photo', 'open', 'stale']);
});
