// S10：真实 HTTP 链路——通过会话服务 POST /api/tasks {kind:'photo-optimize'} 启动优化，
// 观察任务状态、优化结论与「CPU-only 不得正式采纳」。
//
// 为什么用 --no-browser（CPU 近似）：这条用例要跑在常规套件里，不能每次都起浏览器。
// 它验证的是**服务端接线与语义**（任务可启动、能观察、能读到 stopReason、CPU 结果不被采纳）。
// 真实浏览器渲染的多视角采纳链路由验收日志里的 `photo-loop <session> optimize` 提供。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSessionServer } from '../src/core/session-server.js';
import { createSessionStore } from '../src/core/session-store.js';
import { createPhotoLoopExecutors } from '../tools/photo-loop-executors.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quietLog = { log() {}, warn() {}, error() {} };

function mkTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bk-opt-http-'));
}

/** 建一个最小但真实的会话：3 张合成渲染照片 + 一个结构合法的小模型。 */
function makeSession(root, sessionId) {
  const layout = {
    sessionDir: path.join(root, 'work', sessionId),
  };
  layout.photosDir = path.join(layout.sessionDir, 'photos');
  layout.loopDir = path.join(layout.sessionDir, 'loop');
  fs.mkdirSync(layout.photosDir, { recursive: true });
  fs.mkdirSync(layout.loopDir, { recursive: true });

  // 照片直接从既有合成夹具复制（同字节），保证 diff 有真实输入。
  const srcPhotos = path.join(ROOT, 'bench/fixtures/cottage-photos');
  const picked = ['flat_0.png', 'flat_180.png', 'top.png'];
  const srcManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/fixtures/cottage.bench.photos.json'), 'utf8'));
  const photos = [];
  for (const p of srcManifest.photos) {
    if (!picked.includes(p.file)) continue;
    fs.copyFileSync(path.join(srcPhotos, p.file), path.join(layout.photosDir, p.file));
    photos.push({ ...p });
  }
  fs.writeFileSync(path.join(layout.loopDir, 'photos.json'), `${JSON.stringify({ photos }, null, 2)}\n`);

  // 模型：一个结构干净、可以被 diff 打分的 8×2 底板 + 两层砖。
  const model = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'opt-http-fixture', front: '+z' },
    steps: [{ n: 1, title: '底板' }, { n: 2, title: '主体' }],
    parts: [
      { id: 'p1', part: '3007', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'p2', part: '3007', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    ],
  };
  fs.writeFileSync(path.join(layout.sessionDir, 'model.brick.json'), `${JSON.stringify(model, null, 2)}\n`);
  return layout;
}

test('HTTP：POST /api/tasks photo-optimize 能启动、能观察、CPU-only 不被正式采纳', async (t) => {
  const root = mkTempRoot();
  const sessionId = 'opt-http';
  const layout = makeSession(root, sessionId);
  const store = createSessionStore({ root, sessionId, log: quietLog });
  const executors = createPhotoLoopExecutors();

  const app = createSessionServer({
    root, sessionId, executors, pollIntervalMs: 50, allowTaskRun: true, log: quietLog,
  });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const versions = store.getVersions();
  // 1) 未注册的 kind 仍被拒（白名单边界不能被新 kind 冲掉）
  {
    const res = await fetch(`${base}/api/tasks`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'photo-shell', params: {} }),
    });
    assert.equal(res.status, 400, '未知 kind 必须 400');
  }

  // 2) 提交优化任务（CPU 近似：不启浏览器）
  const create = await fetch(`${base}/api/tasks`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      kind: 'photo-optimize',
      inputVersion: { modelSha: versions.model.sha, photoHash: versions.photos.hash },
      params: { noBrowser: true, maxRounds: 1, patience: 1, renderWidth: 160, maxCandidatesPerRound: 2 },
    }),
  });
  assert.equal(create.status, 201, `任务创建应成功：${create.status}`);
  const created = await create.json();
  const task = created.task;
  assert.equal(task.kind, 'photo-optimize');
  assert.equal(task.status, 'queued');

  // 3) 执行并等待终态
  const run = await fetch(`${base}/api/tasks/${task.id}/run`, { method: 'POST' });
  assert.ok([200, 202].includes(run.status), `任务执行应被接受：${run.status}`);

  let view = null;
  const deadline = Date.now() + 60000;
  for (;;) {
    const res = await fetch(`${base}/api/tasks/${task.id}`);
    const payload = await res.json();
    view = payload?.task || payload;
    if (['ok', 'failed', 'cancelled', 'interrupted', 'stale'].includes(view?.status)) break;
    if (Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.ok(view && ['ok', 'failed', 'cancelled', 'interrupted', 'stale'].includes(view.status),
    `必须能观察到任务终态，实际 status=${view?.status}`);

  // 4) 语义：CPU 近似结果不得被正式采纳；无论成功或按缺证据停下，都必须给出明确 stopReason
  const optimizeFile = path.join(layout.sessionDir, 'optimize', 'optimize-run.json');
  if (fs.existsSync(optimizeFile)) {
    const run1 = JSON.parse(fs.readFileSync(optimizeFile, 'utf8'));
    assert.ok(['converged', 'budget-exhausted', 'no-improving-candidate', 'missing-evidence', 'duplicate-candidate']
      .includes(run1.stopReason), `必须给出明确停止原因，实际 ${run1.stopReason}`);
    assert.equal(run1.deliveryEligible, false, '停止优化不得自称可交付');
    const decisions = (run1.rounds || []).flatMap((r) => r.candidates || []);
    for (const d of decisions) {
      if (d.decision === 'accepted') {
        assert.notEqual(d.evaluation?.source, 'cpu-approx', 'CPU 近似结果不得被采纳为正式改进');
      }
    }
    // CPU-only 的候选应被标成 inconclusive（cpu-only-not-formal），不是「低分淘汰」
    const inconclusive = decisions.filter((d) => d.decision === 'inconclusive');
    for (const d of inconclusive) {
      assert.ok(d.codes.includes('cpu-only-not-formal') || d.codes.includes('evaluation-error') || d.codes.includes('score-missing'),
        `inconclusive 必须带机器可读原因：${JSON.stringify(d.codes)}`);
    }
  }

  // 5) 正式模型版本：只有在真正采纳时才允许变化；本次（CPU-only）不得变化
  const after = createSessionStore({ root, sessionId, log: quietLog }).getVersions();
  if (view.status === 'ok') {
    assert.equal(after.model.sha, versions.model.sha, 'CPU-only 不能改动正式模型');
  }
});
