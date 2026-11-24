// 纠正**当前有效性**的产品语义（本轮新增）。
//
// 背景：`corrections.resolution.ndjson` 是 append-only 历史。`applied` 只代表「当时那一版模型上
// 已应用」；模型再改一次后，它不应被改写回 open（审计要原始事实），但也**不能算当前已解决**。
//
// 本文件验证四件事：
//   1. 服务端 `listCorrections()` 派生 `effectiveState` / `effectiveHandled`（`applied` 但
//      `modelShaAfter !== 当前 sha` → `stale`，effectiveHandled=false）；
//   2. 历史 `state` 不被改写（仍是 `applied`），`resolution.status` 仍是 `applied`；
//   3. `deriveLoopState` / `evaluateDeliveryGate` 因「未处理纠正」拒绝 completed / formal；
//   4. 重开/继续处理有明确入口：`POST /api/corrections` 用新的 `comment`/`clientNonce` 生成新 key，
//      旧行仍保留 `applied`（不被覆盖）。
//
// 不跑 diff、不启浏览器；用真实 store + 真实 photo-loop 状态函数。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createSessionStore } from '../src/core/session-store.js';
import {
  createLoopContext, currentBindings, deriveLoopState, evaluateDeliveryGate, mechanismsDigestOf,
  summarizeCorrections, summarizeSession, writeJsonAtomic,
} from '../tools/photo-loop.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quietLog = { log() {}, warn() {}, error() {} };
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

function makeSession(root, sessionId) {
  const store = createSessionStore({ root, sessionId, log: quietLog });
  store.writeModel(`${JSON.stringify({
    format: 'brickbuild', version: '0.2', meta: { name: 'corr-fx', front: '+z' },
    parts: [
      { id: 'base', part: '3958', color: 15, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 },
      { id: 'p070', part: '3001', color: 15, at: [0, 1, 0], rot: 0, up: '+y', snot: 0, step: 2 },
    ],
    steps: [{ index: 1, parts: ['base'] }, { index: 2, parts: ['p070'] }],
  }, null, 2)}\n`);
  fs.mkdirSync(store.paths.photosDir, { recursive: true });
  fs.mkdirSync(path.join(store.paths.sessionDir, 'loop'), { recursive: true });
  return { store, layout: {
    sessionDir: store.paths.sessionDir,
    manifestFile: path.join(store.paths.sessionDir, 'loop', 'photos.json'),
    checkFile: path.join(store.paths.sessionDir, 'loop', 'photos.check.json'),
    runsDir: path.join(store.paths.sessionDir, 'runs'),
  } };
}

/** 造一份完整的证据集，让 loop 除「纠正」之外全部满足 completed。 */
function seedGreenEvidence(layout, ctx) {
  const b = currentBindings(ctx);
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
  for (const p of set.photos) fs.writeFileSync(path.join(store0Photos(layout), p.file), `bytes-${p.id}`);
  // 重新计算绑定（照片刚落地）
  const ctx2 = createLoopContext({ repoRoot: ROOT, workRoot: path.dirname(path.dirname(layout.sessionDir)), sessionId: path.basename(layout.sessionDir), opts: {} });
  const b2 = currentBindings(ctx2);
  writeJsonAtomic(layout.checkFile, {
    complete: true, total: 14, have: [], missing: [], warnings: [], missingFiles: [],
    _binding: {
      manifestDigest: b2.manifestDigest, photoHash: b2.photoHash, modelSha: b2.modelSha,
      mechanismsDigest: mechanismsDigestOf(readJson(path.join(layout.sessionDir, 'model.brick.json'))),
    },
  });
  const run = (id, stage, file, body) => {
    const dir = path.join(layout.runsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(path.join(dir, 'run.json'), {
      schemaVersion: 'photo-loop-run/1', runId: id, stage, status: 'ok',
      startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:01.000Z',
      pid: process.pid, inputDigest: 'fx', inputs: [],
      bindings: { modelSha: b2.modelSha, modelN: b2.modelN, photoHash: b2.photoHash, photoCount: b2.photoCount, manifestDigest: b2.manifestDigest },
      outputs: [], commands: [], exitCode: 0, error: null, nextStage: null,
    });
    writeJsonAtomic(path.join(dir, file), body);
  };
  run('v-ok', 'validate', 'validate.json', { evaluation: { ok: true, errors: 0, errorCodes: [], warnings: 0, structural: [], structuralTotal: 0, advisories: [] } });
  const ids = ['orbit-0', 'orbit-45', 'orbit-90', 'orbit-135', 'orbit-180', 'orbit-225', 'orbit-270', 'orbit-315', 'flat-0', 'flat-90', 'flat-180', 'flat-270', 'top'];
  run('d-ok', 'diff', 'diff.summary.json', { evaluation: {
    ok: true, score: 0.93, threshold: 0.6, gatePassed: true, minPhotoScore: 0.92, failedViews: [],
    scoredPhotos: ids.length, nonDegraded: ids.length, degraded: [], validPhotoIds: ids, missingPhotoIds: [], reasons: [],
  } });
  return { bindings: b2, set };
}

/** photos 目录（layout 里没直接存，按 sessionDir 推导）。 */
const store0Photos = (layout) => path.join(layout.sessionDir, 'photos');

test('applied 纠正的模型已换版 → effectiveState=stale、effectiveHandled=false；历史 state 不改写', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-corr-eff-'));
  try {
    const { store, layout } = makeSession(root, 'eff');
    const corr = store.addCorrection({ partId: 'p070', comment: '换成同色 1×4 板' }).row;
    const before = store.getVersions().model.sha;
    // 真应用（模拟执行器写 resolution）
    store.recordCorrectionResolution({ correctionKey: corr.correctionKey, status: 'applied', by: 'task', taskId: 'task-000001', modelShaBefore: before, modelShaAfter: before });
    let merged = store.listCorrections().corrections.find((c) => c.correctionKey === corr.correctionKey);
    assert.equal(merged.state, 'applied');
    assert.equal(merged.handled, true, '当时版本上确实是已处理');

    // 模型换版（新 sha）
    const model = JSON.parse(fs.readFileSync(store.paths.modelFile, 'utf8'));
    model.meta = { ...(model.meta || {}), changed: 'after-apply' };
    store.writeModel(`${JSON.stringify(model, null, 2)}\n`);
    const after = store.getVersions().model.sha;
    assert.notEqual(after, before);

    merged = store.listCorrections().corrections.find((c) => c.correctionKey === corr.correctionKey);
    // 历史不改写
    assert.equal(merged.state, 'applied', 'append-only 历史不得被改写成 open');
    assert.equal(merged.resolution.status, 'applied');
    // 派生字段反映当前有效性
    assert.equal(merged.effectiveState, 'stale', '当前模型不含该修改 → effectiveState=stale');
    assert.equal(merged.effectiveHandled, false, 'stale 不能算当前已解决');
    assert.equal(merged.staleApplied, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('summarizeCorrections 暴露 openUnresolved / staleApplied，且不改 state', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-corr-sum-'));
  try {
    const { store, layout } = makeSession(root, 'sum');
    const applied = store.addCorrection({ partId: 'p070', comment: 'A' }).row;
    const open = store.addCorrection({ partId: 'p071', comment: 'B' }).row;
    const sha = store.getVersions().model.sha;
    store.recordCorrectionResolution({ correctionKey: applied.correctionKey, status: 'applied', modelShaBefore: sha, modelShaAfter: sha });
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'sum', opts: {} });
    const sum = summarizeCorrections(ctx, []);
    assert.equal(sum.total, 2);
    assert.equal(sum.openUnresolved, 1, `只有 B 是未处理，实得 ${sum.openUnresolved}`);
    assert.equal(sum.staleApplied, 0, '还没换版，A 不算 stale');

    const model = JSON.parse(fs.readFileSync(store.paths.modelFile, 'utf8'));
    model.meta = { ...(model.meta || {}), v: 2 };
    store.writeModel(`${JSON.stringify(model, null, 2)}\n`);
    const sum2 = summarizeCorrections(ctx, []);
    // 新语义：stale 也算「未解决」（阻断交付），所以 openUnresolved = open(B) + stale(A) = 2。
    assert.equal(sum2.openUnresolved, 2, `open(B) + stale(A) 都应计入未解决，实得 ${sum2.openUnresolved}`);
    assert.equal(sum2.staleApplied, 1, 'A 变成 stale');
    assert.equal(sum2.open, 1, '原始 open 计数（按 resolution 是否存在）只数真正没有 resolution 的那条');
    // items 里保留逐条派生，供页面直接渲染
    const a = sum2.items.find((i) => i.correctionKey === applied.correctionKey);
    const b = sum2.items.find((i) => i.correctionKey === open.correctionKey);
    assert.equal(a.effectiveState, 'stale');
    assert.equal(b.effectiveState, 'open');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('有未处理纠正时：loopState 不得 completed，delivery.formal 必须 false', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-corr-gate-'));
  try {
    const { store, layout } = makeSession(root, 'gate');
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'gate', opts: {} });
    seedGreenEvidence(layout, ctx);

    const baseline = summarizeSession(ctx, { stage: null });
    assert.equal(baseline.loopState, 'completed', `夹具前提：无纠正时应 completed（实际 ${baseline.loopState}：${JSON.stringify(baseline.loopReasons)}）`);
    assert.equal(baseline.delivery.formal, true, '夹具前提：证据齐备时应 formal');

    store.addCorrection({ partId: 'p070', comment: '这条还没处理' });
    const withOpen = summarizeSession(ctx, { stage: null });
    assert.equal(withOpen.corrections.openUnresolved, 1);
    assert.notEqual(withOpen.loopState, 'completed', `有 open 纠正时不得 completed，实得 ${withOpen.loopState}`);
    assert.equal(withOpen.loopState, 'pending-confirmation');
    assert.ok(withOpen.loopReasons.some((r) => /未解决的纠正/.test(r)), JSON.stringify(withOpen.loopReasons));
    assert.equal(withOpen.delivery.formal, false, '有 open 纠正时不得正式交付');
    assert.ok(withOpen.delivery.reasons.some((r) => /未解决/.test(r)));

    // 纯函数层同样生效（防止只改 summarizeSession 一层）
    const d1 = deriveLoopState({ pose: { passed: true }, evidence: { missing: [] }, exportGate: { passed: true }, corrections: { openUnresolved: 1, staleApplied: 0 } });
    assert.equal(d1.state, 'pending-confirmation');
    const d2 = evaluateDeliveryGate({ exportGate: { passed: true, reasons: [] }, evidence: { complete: true }, corrections: { openUnresolved: 1, staleApplied: 0 } });
    assert.equal(d2.formal, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('applied 但模型已换版：同样不得 completed / formal，并给出「重开或继续处理」原因', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-corr-stale-'));
  try {
    const { store, layout } = makeSession(root, 'stale');
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'stale', opts: {} });
    seedGreenEvidence(layout, ctx);
    const corr = store.addCorrection({ partId: 'p070', comment: '已应用但要换版' }).row;
    const sha = store.getVersions().model.sha;
    store.recordCorrectionResolution({ correctionKey: corr.correctionKey, status: 'applied', modelShaBefore: sha, modelShaAfter: sha });

    // 换版 + 重建证据（让 exportGate 仍然通过，唯一变量是「applied 已过期」）
    const model = JSON.parse(fs.readFileSync(store.paths.modelFile, 'utf8'));
    model.meta = { ...(model.meta || {}), v: 2 };
    store.writeModel(`${JSON.stringify(model, null, 2)}\n`);
    seedGreenEvidence(layout, createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'stale', opts: {} }));

    const st = summarizeSession(ctx, { stage: null });
    assert.equal(st.corrections.staleApplied, 1, `staleApplied 应为 1，实得 ${st.corrections.staleApplied}`);
    assert.equal(st.exportGate.passed, true, '夹具前提：换版后证据重建，exportGate 应通过');
    assert.notEqual(st.loopState, 'completed', 'stale applied 不得 completed');
    assert.ok(st.loopReasons.some((r) => /无法证明其修改仍在当前模型/.test(r)), JSON.stringify(st.loopReasons));
    assert.equal(st.delivery.formal, false);
    assert.ok(st.delivery.reasons.some((r) => /无法证明其修改仍在当前模型/.test(r)));
    // 历史 state 仍是 applied（不被改写）
    const row = store.listCorrections().corrections.find((c) => c.correctionKey === corr.correctionKey);
    assert.equal(row.state, 'applied');
    assert.equal(row.effectiveState, 'stale');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('重开/继续处理入口：新 comment 生成新 key，旧 applied 行保持不动', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-corr-reopen-'));
  try {
    const { store } = makeSession(root, 'reopen');
    const first = store.addCorrection({ partId: 'p070', comment: '第一次意见' }).row;
    const sha = store.getVersions().model.sha;
    store.recordCorrectionResolution({ correctionKey: first.correctionKey, status: 'applied', modelShaBefore: sha, modelShaAfter: sha });

    const model = JSON.parse(fs.readFileSync(store.paths.modelFile, 'utf8'));
    model.meta = { ...(model.meta || {}), v: 2 };
    store.writeModel(`${JSON.stringify(model, null, 2)}\n`);

    // 继续处理 = 追加一条新纠正（不同 comment → 不同 idempotencyKey → 不同 correctionKey）
    const second = store.addCorrection({ partId: 'p070', comment: '换版后重新处理同一零件' }).row;
    assert.notEqual(second.correctionKey, first.correctionKey, '新纠正必须有自己的 key');
    assert.equal(second.state, 'open', '新纠正处于 open，等待任务处理');

    const merged = store.listCorrections().corrections;
    const oldRow = merged.find((c) => c.correctionKey === first.correctionKey);
    const newRow = merged.find((c) => c.correctionKey === second.correctionKey);
    assert.equal(oldRow.state, 'applied', '历史行不被改写');
    assert.equal(oldRow.effectiveState, 'stale');
    assert.equal(newRow.state, 'open');
    assert.equal(newRow.effectiveState, 'open');

    const sum = summarizeCorrections(createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'reopen', opts: {} }), []);
    // 新语义：重开的那条（open）+ 旧的 stale 都算未解决。
    assert.equal(sum.openUnresolved, 2, `重开(open) + 旧(stale) 都应计入未解决，实得 ${sum.openUnresolved}`);
    assert.equal(sum.staleApplied, 1, '旧的那条仍是 stale');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('模型未变且纠正都已 applied → 仍可 completed / formal（不误伤正常路径）', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-corr-ok-'));
  try {
    const { store, layout } = makeSession(root, 'ok');
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'ok', opts: {} });
    seedGreenEvidence(layout, ctx);
    const corr = store.addCorrection({ partId: 'p070', comment: '会应用' }).row;
    const sha = store.getVersions().model.sha;
    store.recordCorrectionResolution({ correctionKey: corr.correctionKey, status: 'applied', modelShaBefore: sha, modelShaAfter: sha });

    const st = summarizeSession(ctx, { stage: null });
    assert.equal(st.corrections.openUnresolved, 0);
    assert.equal(st.corrections.staleApplied, 0);
    assert.equal(st.loopState, 'completed', `不应误伤：${JSON.stringify(st.loopReasons)}`);
    assert.equal(st.delivery.formal, true);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
