// 照片闭环：失败恢复 / 版本冲突 / 防伪造的**集成**测试（W5 + 审查 F1–F9 回归）。
//
// 与 test/photo-loop.test.mjs 纯函数/单阶段测试的区别：这里把「会话存储 + 任务管理器 + 真实执行器
// （tools/photo-loop-executors.mjs）+ 阶段机」串起来跑，验证跨层语义：
//   ① 伪造动作被拦后**不得**进入 applied/模型（F1，photo-revise 执行层）
//   ② 只写 status:"ok" 的 run.json、不写证据文件 → 导出必须被拦（F2）
//   ③ 真实 correctionKey（`<at>|<partId>`）能结算到 applied，且模型字节真的变了（F3）
//   ④ 旧模型版本的渲染诊断不得被 revise 消费（F6）
//   ⑤ 未采纳的 scaffold 不得把 completed 会话压回 pending-confirmation（F7）
//   ⑥ 另一进程持 `.session.lock` 时独立 CLI 拒绝执行且不写文件（F8）
//   ⑦ 任务 result 保留 evaluation 判定结论（F9）
//   ⑧ 模型换版后任务 stale（版本冲突）、导出前清理旧产物、崩溃遗留任务/阶段标 interrupted（失败恢复）
//
// 隔离：全部临时 root（fs.mkdtempSync）+ 注入执行器/修订实现；不跑 diff、不启浏览器、不联网、
// 不碰真实 work/，也不读写仓库 out/。

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { createSessionStore } from '../src/core/session-store.js';
import { createTaskManager } from '../src/core/session-tasks.js';
import { createPhotoLoopExecutors } from '../tools/photo-loop-executors.mjs';
import crypto from 'node:crypto';
import {
  clearExportedFiles, createLoopContext, currentBindings, evaluateDiff, findEvidenceRun, listRuns,
  runCli, runStage, summarizeSession, writeJsonAtomic,
} from '../tools/photo-loop.mjs';
import { applyRevisionActions, compilePrescriptionsToActions, planHashOf } from '../src/core/photo-revise.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quietLog = { log() {}, warn() {}, error() {} };
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));
/** 与 run.json 的 outputs[].sha256 同口径（原始字节 sha256 十六进制）。 */
const sha256Of = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

const cat = {
  parts: mergeCatalogParts(readJson('catalog/parts-ldraw.json').parts, readJson('catalog/parts.json').parts),
  colors: readJson('catalog/colors.json').colors,
};

function tmpRoot(tag = 'pl-int') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bk-${tag}-`));
}

/** 会话模型：两块 2×2 板 + 一块 2×4 板，id 固定 p070（纠正/归因都用它）。 */
function sessionModel() {
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'fixture', front: '+z' },
    parts: [
      { id: 'base', part: '3958', color: 15, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 },
      { id: 'p070', part: '3020', color: 15, at: [0, 1, 0], rot: 0, up: '+y', snot: 0, step: 2 },
      { id: 'p071', part: '3020', color: 15, at: [0, 1, 2], rot: 0, up: '+y', snot: 0, step: 2 },
    ],
    steps: [{ index: 1, parts: ['base'] }, { index: 2, parts: ['p070', 'p071'] }],
  };
}

/** 真 GT 照片清单 + 真 jpg（sha256 对账不造假）。 */
function installGt(layout) {
  const src = path.join(ROOT, 'examples', 'lantern-photos-gt');
  fs.mkdirSync(layout.photosDir, { recursive: true });
  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(layout.photosDir, f));
  const manifest = readJson(path.join(ROOT, 'examples', 'lantern.photos.gt.json'));
  writeJsonAtomic(layout.manifestFile, manifest);
  return manifest;
}

/**
 * 建会话 + 模型 + GT 照片。返回 { root, layout, store }。
 * `store` 可选：需要任务管理器时用它统一版本视图。
 */
function makeSession(root, sessionId = 's1') {
  const store = createSessionStore({ root, sessionId, log: quietLog });
  store.writeModel(`${JSON.stringify(sessionModel(), null, 2)}\n`);
  const layout = {
    root,
    sessionId,
    sessionDir: store.paths.sessionDir,
    photosDir: store.paths.photosDir,
    modelFile: store.paths.modelFile,
    runsDir: path.join(store.paths.sessionDir, 'runs'),
    exportsDir: path.join(store.paths.sessionDir, 'exports'),
    manifestFile: path.join(store.paths.sessionDir, 'loop', 'photos.json'),
    correctionFile: store.paths.correctionFile,
    resolutionFile: store.paths.resolutionFile,
    statusFile: store.paths.statusFile,
  };
  return { store, layout };
}

/** 写一条证据 run：`files` 里给 { 'validate.json': {...} } 之类；不给就只有 run.json（伪造场景）。 */
function writeRun(layout, runId, stage, bindings, files = {}) {
  const dir = path.join(layout.runsDir, runId);
  fs.mkdirSync(dir, { recursive: true });
  writeJsonAtomic(path.join(dir, 'run.json'), {
    schemaVersion: 'photo-loop-run/1', runId, stage, status: 'ok',
    startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:01.000Z',
    pid: process.pid, inputDigest: 'fixture', inputs: [], bindings,
    outputs: [], commands: [], exitCode: 0, error: null, nextStage: null,
  });
  for (const [name, value] of Object.entries(files)) writeJsonAtomic(path.join(dir, name), value);
  return dir;
}

const okValidation = { ok: true, errors: 0, errorCodes: [], warnings: 0, structural: [], structuralTotal: 0, advisories: [] };
const okDiff = { ok: true, score: 0.93, threshold: 0.6, gatePassed: true, minPhotoScore: 0.91, failedViews: [], scoredPhotos: 4, nonDegraded: 4, degraded: [], reasons: [] };

/** 渲染口径诊断文件（modelMeanRelWidth > 0）。 */
const renderedDiagnose = () => ({
  ok: true,
  prescriptions: [{ band: 2, yPlates: [1, 2], thicknessMismatch: -0.26, issue: '层厚过满' }],
  layerProfile: { bands: 5, profile: [{ band: 2, yPlates: [1, 2], modelMeanRelWidth: 0.99, thicknessMismatch: -0.26 }] },
  orthoHole: { center: { present: false } },
  seamDiagnosis: {},
});

/* ---------------------------------------------------------------- ① F1：伪造动作不得执行 */

test('[F1] 伪造 detach（无 R4 归因）被剔除：不进入 applied、模型里的目标件仍在', () => {
  const m = sessionModel();
  const diag = {
    layerProfile: { bands: 5, profile: [{ band: 2, yPlates: [1, 2], thicknessMismatch: 0.3, photoMeanRelWidth: 0.75, modelMeanRelWidth: 0.45, parts: [] }] },
    prescriptions: [{ band: 2, layerRange: [1, 2], thicknessMismatch: 0.3, issue: '层厚失配' }],
  };
  const good = compilePrescriptionsToActions(m, diag, cat, {});
  assert.ok(good.actions.length >= 1, '夹具前提：正常计划至少有 1 条动作');
  // 攻击者自己用公开的 planHashOf 重算：完整性校验会被绕过（这正是需要语义复核的原因）。
  const forgedActions = [...good.actions, {
    id: 'evil-detach-p070', op: 'detach',
    target: { partInstanceId: 'p070' }, repair: { detachNodeId: 'p070' },
  }];
  const plan = { ...good, actions: forgedActions, planHash: planHashOf(forgedActions, good.sourceModelHash, good.gate, good.attribution) };
  const res = applyRevisionActions(m, cat, plan, { spare: [{ part: '3001', color: 15, qty: 3 }] });
  const appliedIds = res.applied.map((a) => a.actionId);
  assert.ok(!appliedIds.includes('evil-detach-p070'), '被拒的伪造动作不得出现在 applied');
  const rejected = res.rejected.find((r) => r.actionId === 'evil-detach-p070');
  assert.ok(rejected, '伪造动作必须出现在 rejected');
  assert.equal(rejected.code, 'plan-not-derivable');
  assert.ok(res.model.parts.some((p) => p.id === 'p070'), '目标件 p070 必须仍在模型里（未被删）');
  // 同一条动作不能既 applied 又 rejected。
  assert.equal(res.applied.filter((a) => res.rejected.some((r) => r.actionId === a.actionId)).length, 0);
});

/* ---------------------------------------------------------------- ② F2：零证据不得导出 */

test('[F2] 只有 status:ok 的 run.json、没有证据文件 → findEvidenceRun 为 null，导出被拦且不写任何文件', async () => {
  const root = tmpRoot('pl-f2');
  try {
    const { store, layout } = makeSession(root, 'f2');
    installGt(layout);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'f2', opts: {}, runner: async () => { throw new Error('不得执行任何外部命令'); } });
    const bindings = currentBindings(ctx);
    writeRun(layout, 'validate-fake', 'validate', bindings, {});   // 无 validate.json
    writeRun(layout, 'diff-fake', 'diff', bindings, {});           // 无 diff.summary.json
    const { runs } = listRuns(layout.runsDir);
    assert.equal(findEvidenceRun(runs, 'validate', bindings), null, '缺 validate.json 不得算证据');
    assert.equal(findEvidenceRun(runs, 'diff', bindings), null, '缺 diff.summary.json 不得算证据');

    const status = summarizeSession(ctx, { stage: null });
    assert.equal(status.exportGate.passed, false, '零证据导出前置必须为 false');
    assert.notEqual(status.loopState, 'completed');
    assert.ok(status.exportGate.reasons.some((r) => /validate 证据/.test(r)), `应点名缺 validate 证据：${JSON.stringify(status.exportGate.reasons)}`);

    const res = await runStage(ctx, 'export', { force: true });
    assert.equal(res.status, 'blocked');
    assert.equal(res.error.code, 'export-gated');
    assert.equal(fs.existsSync(layout.exportsDir) ? fs.readdirSync(layout.exportsDir).length : 0, 0, '导出目录必须为空');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('[F2] 有 run.json 但证据文件缺 evaluation 结论 → 仍不算证据（空壳文件挡不住）', () => {
  const root = tmpRoot('pl-f2b');
  try {
    const { layout } = makeSession(root, 'f2b');
    installGt(layout);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'f2b', opts: {} });
    const bindings = currentBindings(ctx);
    writeRun(layout, 'validate-shell', 'validate', bindings, { 'validate.json': {} });
    writeRun(layout, 'diff-shell', 'diff', bindings, { 'diff.summary.json': { generatedAt: 'x' } });
    const { runs } = listRuns(layout.runsDir);
    assert.equal(findEvidenceRun(runs, 'validate', bindings), null, '没有 evaluation 的 validate.json 不是证据');
    assert.equal(findEvidenceRun(runs, 'diff', bindings), null, '没有 evaluation 的 diff.summary.json 不是证据');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- ③ F3：真实 correctionKey 结算 */

test('[F3] 真实 correctionKey（<at>|<partId>）经任务执行器结算为 applied，模型字节真的改变', async () => {
  const root = tmpRoot('pl-f3');
  const managers = [];
  try {
    const { store, layout } = makeSession(root, 'f3');
    installGt(layout);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'f3', store, sessionDir: layout.sessionDir, opts: {} });
    const bindings = currentBindings(ctx);
    writeRun(layout, 'diagnose-render', 'diagnose', bindings, { 'diagnose.json': renderedDiagnose() });

    const correction = store.addCorrection({ partId: 'p070', comment: '这一层应换成同色 1x4 板' }).row;
    assert.match(correction.correctionKey, /^\d{4}-\d{2}-\d{2}T[^|]+\|p070$/, '真实 key 必须是 <at>|<partId>');
    // nodeId 形式入不了队：两条链必须靠 rows 解析才能相交（旧实现的断点）。
    assert.throws(() => store.assertCorrectionKeys(['p070']), (err) => err.code === 'correction-not-found');

    const modelBefore = fs.readFileSync(layout.modelFile);
    let sawDiagnoseRun = null;
    const revision = async ({ model }) => {
      const next = clone(model);
      next.parts = next.parts.map((p) => (p.id === 'p070' ? { ...p, part: '3001' } : p));   // 真实改模型
      return {
        protocolVersion: 'photo-revise@1.0.0', status: 'applied', changed: 1, model: next,
        applied: [{ actionId: 'r1-b2-p070', op: 'replace' }],
        rejected: [], skipped: [],
        attribution: { 'r1-b2-p070': { rule: 'R1', nodeId: 'p070', fromPart: '3020', toPart: '3001', color: 15 } },
        gate: [], stateHashBefore: 'h0', stateHashAfter: 'h1',
        inventoryDigestBefore: 'i0', inventoryDigestAfter: 'i1',
      };
    };
    const manager = createTaskManager({
      store, log: quietLog, executors: createPhotoLoopExecutors({ revision }),
    });
    managers.push(manager);

    const task = manager.enqueue({ kind: 'photo-revise', correctionKeys: [correction.correctionKey], params: {} }).task;
    assert.equal(task.correctionKeys[0], correction.correctionKey);
    const done = await manager.runTask(task.id);
    assert.equal(done.status, 'ok', `任务应成功：${done.error?.code || ''} ${done.error?.message || ''}`);
    assert.equal(done.result.correctionsResolved, 1, '必须结算 1 条纠正');
    assert.equal(done.result.revise.changed, 1);

    const merged = store.listCorrections({ tasks: manager.listTasks() }).corrections;
    const row = merged.find((c) => c.correctionKey === correction.correctionKey);
    assert.equal(row.state, 'applied', '纠正必须 applied，而不是停在 open');
    assert.equal(row.handled, true);
    assert.equal(row.resolution.status, 'applied');
    const resolutions = store.listResolutions();
    assert.equal(resolutions.length, 1);
    assert.equal(resolutions[0].taskId, task.id, 'resolution 行必须记录结算任务');
    assert.equal(resolutions[0].correctionKey, correction.correctionKey);
    assert.notEqual(resolutions[0].modelShaAfter, resolutions[0].modelShaBefore, '结算必须带真实的改后模型 sha');

    // 模型字节真的变了，且新 sha 与 resolution 记录一致。
    const after = fs.readFileSync(layout.modelFile);
    assert.notDeepEqual(after, modelBefore, '修订 changed>0 必须真的写回模型');
    assert.ok(readJson(layout.modelFile).parts.some((p) => p.id === 'p070' && p.part === '3001'));
    const info = store.getVersions();
    assert.equal(resolutions[0].modelShaAfter, info.model.sha, 'resolution.modelShaAfter 必须等于当前模型 sha');
    // 第二轮诊断的 run 绑定旧 sha，因此下一次 revise 不会复用这条旧诊断（见 F6 用例）。
    const runs = listRuns(layout.runsDir).runs;
    sawDiagnoseRun = runs.find((r) => r.runId === 'diagnose-render');
    assert.ok(sawDiagnoseRun, '诊断 run 仍在（不删证据）');
  } finally {
    for (const m of managers) { try { m.close(); } catch { /* ignore */ } }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('[F3] 任务 ok 但没有返回纠正结果 → 纠正仍是 open（不得把 ack 当处理完成）', async () => {
  const root = tmpRoot('pl-f3b');
  const managers = [];
  try {
    const { store, layout } = makeSession(root, 'f3b');
    installGt(layout);
    const correction = store.addCorrection({ partId: 'p071', comment: '不处理' }).row;
    const manager = createTaskManager({ store, log: quietLog, executors: { 'photo-validate': async () => ({ ok: true, artifacts: [], corrections: [] }) } });
    managers.push(manager);
    const task = manager.enqueue({ kind: 'photo-validate', correctionKeys: [correction.correctionKey] }).task;
    const done = await manager.runTask(task.id);
    assert.equal(done.status, 'ok');
    const row = store.listCorrections({ tasks: manager.listTasks() }).corrections.find((c) => c.correctionKey === correction.correctionKey);
    assert.equal(row.state, 'open', '没有 resolution 行就必须保持 open');
    assert.equal(row.handled, false);
    assert.equal(store.listResolutions().length, 0);
  } finally {
    for (const m of managers) { try { m.close(); } catch { /* ignore */ } }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- ④ F6：旧诊断不得消费 */

test('[F6] 渲染诊断绑定在旧模型 sha 上 → revise blocked(no-render-diagnose)，模型逐字节不变', async () => {
  const root = tmpRoot('pl-f6');
  try {
    const { layout } = makeSession(root, 'f6');
    installGt(layout);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'f6', opts: { correctionKeys: [] }, revision: async () => { throw new Error('旧诊断不得被消费'); } });
    const bindings = currentBindings(ctx);
    // 诊断 run 绑定一个**不存在于当前模型**的旧 sha。
    writeRun(layout, 'diagnose-old', 'diagnose', { ...bindings, modelSha: 'f'.repeat(64) }, { 'diagnose.json': renderedDiagnose() });
    const before = fs.readFileSync(layout.modelFile);
    const res = await runStage(ctx, 'revise', { force: true });
    assert.equal(res.status, 'blocked');
    assert.equal(res.error.code, 'no-render-diagnose');
    assert.match(res.error.message, /旧版本/);
    assert.deepEqual(fs.readFileSync(layout.modelFile), before, '模型必须逐字节不变');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- ⑤ F7：未采纳的 scaffold */

test('[F7] 未采纳（adopted:false）的 scaffold 不改变 completed；采纳的才压成 scaffold-placeholder', async () => {
  const root = tmpRoot('pl-f7');
  try {
    const { layout } = makeSession(root, 'f7');
    installGt(layout);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'f7', opts: {} });
    const bindings = currentBindings(ctx);
    writeRun(layout, 'validate-ok', 'validate', bindings, { 'validate.json': { evaluation: okValidation } });
    writeRun(layout, 'diff-ok', 'diff', bindings, { 'diff.summary.json': { evaluation: okDiff } });
    // 只在 loop/ 下生成、未写入模型的脚手架
    writeRun(layout, 'scaffold-loop', 'scaffold', bindings, {});
    const scaffoldDir = path.join(layout.runsDir, 'scaffold-loop');
    const runFile = path.join(scaffoldDir, 'run.json');
    const rec = readJson(runFile);
    rec.summary = { reconstruction: 'scaffold-placeholder', adopted: false, message: '未写入会话模型' };
    rec.params = { adoptScaffold: false };
    writeJsonAtomic(runFile, rec);

    const status = summarizeSession(ctx, { stage: null });
    assert.equal(status.reconstruction, null, '未采纳的脚手架不得标记 reconstruction');
    assert.equal(status.loopState, 'completed', `未采纳脚手架不应压回 pending：${JSON.stringify(status.loopReasons)}`);
    assert.equal(status.exportGate.passed, true);

    // 采纳的脚手架（adopted:true）必须被识别为占位骨架并阻断导出。
    rec.summary.adopted = true;
    rec.params = { adoptScaffold: true };
    writeJsonAtomic(runFile, rec);
    const adopted = summarizeSession(ctx, { stage: null });
    assert.equal(adopted.reconstruction, 'scaffold-placeholder');
    assert.equal(adopted.exportGate.passed, false);
    assert.match(adopted.exportGate.reasons.join('；'), /脚手架占位骨架/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('[B3] 更晚的未采纳 scaffold 不得抹掉「当前模型仍是占位骨架」；真实模型覆盖后不得永久占位', async () => {
  const root = tmpRoot('pl-b3');
  try {
    const { layout } = makeSession(root, 'b3');
    installGt(layout);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b3', opts: {} });
    const bindings = currentBindings(ctx);
    // ① 先采纳一次脚手架：模型就是该脚手架（bindings 与当前模型一致）
    const adoptedDir = path.join(layout.runsDir, 'scaffold-adopted');
    writeRun(layout, 'scaffold-adopted', 'scaffold', bindings, {});
    const adoptedRun = path.join(adoptedDir, 'run.json');
    const rec = readJson(adoptedRun);
    rec.startedAt = '2026-01-02T00:00:00.000Z';
    rec.summary = { reconstruction: 'scaffold-placeholder', adopted: true, message: '已写入会话模型' };
    rec.params = { adoptScaffold: true };
    writeJsonAtomic(adoptedRun, rec);

    // ② 之后又跑了一次未采纳的 scaffold（更新的 startedAt），不写模型
    const loopDir = path.join(layout.runsDir, 'scaffold-looponly');
    writeRun(layout, 'scaffold-looponly', 'scaffold', bindings, {});
    const loopRun = path.join(loopDir, 'run.json');
    const rec2 = readJson(loopRun);
    rec2.startedAt = '2026-01-03T00:00:00.000Z';
    rec2.summary = { reconstruction: 'scaffold-placeholder', adopted: false, message: '只在 loop/ 下' };
    rec2.params = { adoptScaffold: false };
    writeJsonAtomic(loopRun, rec2);

    const stillPlaceholder = summarizeSession(ctx, { stage: null });
    assert.equal(stillPlaceholder.reconstruction, 'scaffold-placeholder',
      `当前模型仍是 adopted 的脚手架，不能因为后跑过一次未采纳 scaffold 就抹掉占位标记（B3）`);
    assert.equal(stillPlaceholder.exportGate.passed, false);

    // ③ 用户用真实重建覆盖模型（模型 sha 变了）→ 占位标记必须消失，不能再永久压回 pending
    const rebuilt = sessionModel();
    rebuilt.meta = { ...(rebuilt.meta || {}), rebuilt: true };
    fs.writeFileSync(layout.modelFile, `${JSON.stringify(rebuilt, null, 2)}
`);
    const bindingsNow = currentBindings(ctx);
    writeRun(layout, 'validate-new', 'validate', bindingsNow, { 'validate.json': { evaluation: okValidation } });
    writeRun(layout, 'diff-new', 'diff', bindingsNow, { 'diff.summary.json': { evaluation: okDiff } });
    const afterRebuild = summarizeSession(ctx, { stage: null });
    assert.equal(afterRebuild.reconstruction, null, '模型被真实内容覆盖后不得再标记为脚手架占位（B3 误挡）');
    assert.equal(afterRebuild.exportGate.passed, true, `真实重建 + 证据齐备应可导出：${JSON.stringify(afterRebuild.exportGate.reasons)}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- ⑥ F8：独立 CLI 尊重会话写锁 */

test('[F8] 另一进程持 .session.lock 时 runCli 拒绝执行（exit 3）且不写 status.json / runs', async () => {
  const root = tmpRoot('pl-f8');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
  try {
    const sessionId = 'f8';
    const sessionDir = path.join(root, 'work', sessionId);
    fs.mkdirSync(sessionDir, { recursive: true });
    writeJsonAtomic(path.join(sessionDir, '.session.lock'), { pid: child.pid, sessionId, at: new Date().toISOString() });

    const logs = [];
    const res = await runCli([sessionId, 'validate', '--work-root', root], {
      log: { log: (m) => logs.push(m), error: (m) => logs.push(m) },
      runner: async () => { throw new Error('持锁时不得执行任何外部命令'); },
    });
    assert.equal(res.exitCode, 3);
    assert.equal(res.error.code, 'session-locked');
    assert.equal(res.summary.loopState, 'pending-confirmation');
    assert.equal(fs.existsSync(path.join(sessionDir, 'status.json')), false, '被锁拒绝时不得写 status.json');
    assert.equal(fs.existsSync(path.join(sessionDir, 'runs')), false, '被锁拒绝时不得建 runs/');
    assert.ok(logs.some((l) => /独占/.test(String(l))));
  } finally {
    child.kill();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('[F8] 锁的持有进程已死 → 不阻断（陈旧锁由服务端接管逻辑处理，CLI 不误报占用）', async () => {
  const root = tmpRoot('pl-f8b');
  try {
    const sessionDir = path.join(root, 'work', 'f8b');
    fs.mkdirSync(sessionDir, { recursive: true });
    writeJsonAtomic(path.join(sessionDir, '.session.lock'), { pid: 999999, sessionId: 'f8b' });
    // 只跑到「锁检查通过」为止：缺模型时 validate 会 blocked(model-missing)，但不会报 session-locked。
    const res = await runCli(['f8b', 'validate', '--work-root', root], { log: quietLog, runner: async () => ({ exitCode: 3, stdout: '', stderr: '', ms: 0 }) });
    assert.notEqual(res.error?.code, 'session-locked');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- ⑦ F9：任务结果保留判定结论 */

test('[F9] 任务 result 保留嵌套判定结论（evaluation.ok/score/gatePassed 不再被压成 keys）', async () => {
  const root = tmpRoot('pl-f9');
  const managers = [];
  try {
    const { store } = makeSession(root, 'f9');
    const manager = createTaskManager({
      store, log: quietLog, executors: {
        probe: async () => ({
          ok: true,
          evaluation: { ok: false, score: 0.21, gatePassed: false, reasons: ['score 0.21 < 0.6'] },
          failedViews: [{ id: 'front', score: 0.2 }],
          huge: Buffer.alloc(16),
        }),
      },
    });
    managers.push(manager);
    const task = manager.enqueue({ kind: 'probe' }).task;
    const done = await manager.runTask(task.id);
    assert.equal(done.status, 'ok');
    assert.equal(done.result.evaluation.ok, false, '判定结论不得丢失');
    assert.equal(done.result.evaluation.score, 0.21);
    assert.equal(done.result.evaluation.gatePassed, false);
    assert.deepEqual(done.result.evaluation.reasons, ['score 0.21 < 0.6']);
    assert.deepEqual(done.result.failedViews, [{ id: 'front', score: 0.2 }]);
    assert.equal(done.result.huge.bytes, 16, '二进制只记字节数');
  } finally {
    for (const m of managers) { try { m.close(); } catch { /* ignore */ } }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- ⑧ 失败恢复 / 版本冲突 / 旧产物 */

test('版本冲突：任务入队后模型换版 → 执行时标 stale，执行器一次都没跑', async () => {
  const root = tmpRoot('pl-stale');
  const managers = [];
  try {
    const { store } = makeSession(root, 'stale');
    let calls = 0;
    const manager = createTaskManager({
      store, log: quietLog, executors: { step: async () => { calls += 1; return { ok: true }; } },
    });
    managers.push(manager);
    const task = manager.enqueue({ kind: 'step' }).task;
    const next = sessionModel();
    next.meta = { ...(next.meta || {}), changed: 'after-enqueue' };
    store.writeModel(`${JSON.stringify(next, null, 2)}\n`);
    const done = await manager.runTask(task.id);
    assert.equal(done.status, 'stale', '版本漂移必须标 stale，不得执行');
    assert.equal(done.error.code, 'stale-input');
    assert.equal(calls, 0, 'stale 任务不得调用执行器');
  } finally {
    for (const m of managers) { try { m.close(); } catch { /* ignore */ } }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('失败恢复：遗留 running 任务（死 pid）→ 新 manager 标 interrupted，不标 ok、不写纠正结果', async () => {
  const root = tmpRoot('pl-rec');
  const managers = [];
  try {
    const { store, layout } = makeSession(root, 'rec');
    const correction = store.addCorrection({ partId: 'p070', comment: '遗留任务不处理' }).row;
    const manager = createTaskManager({ store, log: quietLog, executors: { step: async () => ({ ok: true }) } });
    managers.push(manager);
    // 先入队一条正常任务，确保 tasks.json 落盘（空会话不会建这个文件）。
    manager.enqueue({ kind: 'step', idempotencyKey: 'seed' });
    const tasksFile = path.join(layout.sessionDir, 'tasks.json');
    const db = readJson(tasksFile);
    db.tasks.push({
      id: 'task-999999', seq: 999999, kind: 'step', status: 'running',
      idempotencyKey: null, createdAt: '1970-01-01T00:00:00.000Z', startedAt: '1970-01-01T00:00:00.000Z',
      endedAt: null, instanceId: 'inst-dead', pid: 999999, inputVersion: {}, correctionKeys: [correction.correctionKey],
      params: {}, note: null, result: null, artifacts: [], error: null, superseded: false, log: [],
    });
    db.seq = Math.max(db.seq || 0, 999999);
    fs.writeFileSync(tasksFile, `${JSON.stringify(db, null, 2)}\n`);

    const reborn = createTaskManager({ store, log: quietLog, executors: { step: async () => ({ ok: true }) } });
    managers.push(reborn);
    const recovered = reborn.getTask('task-999999');
    assert.equal(recovered.status, 'interrupted');
    assert.equal(recovered.error.code, 'interrupted');
    assert.match(recovered.error.message, /已不在|中断/);
    const row = store.listCorrections({ tasks: reborn.listTasks() }).corrections.find((c) => c.correctionKey === correction.correctionKey);
    assert.equal(row.state, 'open', '中断任务不得把纠正标成已处理');
    assert.equal(store.listResolutions().length, 0);
  } finally {
    for (const m of managers) { try { m.close(); } catch { /* ignore */ } }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('失败恢复：遗留 running 的 run.json（死 pid）在下一次阶段执行时标 interrupted，且新 run 正常产出', async () => {
  const root = tmpRoot('pl-runrec');
  try {
    const { layout } = makeSession(root, 'runrec');
    installGt(layout);
    writeRun(layout, 'validate-dead', 'validate', {}, {});
    const runFile = path.join(layout.runsDir, 'validate-dead', 'run.json');
    const rec = readJson(runFile);
    rec.status = 'running'; rec.pid = 999999; rec.endedAt = null;
    writeJsonAtomic(runFile, rec);

    const runner = async (name) => (name === 'validate'
      ? { exitCode: 0, stdout: JSON.stringify({ ok: true, errors: [], warnings: [], stats: { parts: 3 } }), stderr: '', ms: 1 }
      : { exitCode: 0, stdout: '{}', stderr: '', ms: 1 });
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'runrec', opts: {}, runner });
    const res = await runStage(ctx, 'validate', { force: true });
    assert.equal(res.status, 'ok');
    assert.equal(readJson(runFile).status, 'interrupted', '遗留 running 必须标 interrupted');
    assert.ok(fs.existsSync(path.join(layout.runsDir, res.runId, 'validate.json')), '新 run 必须产出证据文件');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('旧产物：导出被拦时清理 exports/ 里上一版的 viewer/booklet/mpd', async () => {
  const root = tmpRoot('pl-exp');
  try {
    const { layout } = makeSession(root, 'exp');
    installGt(layout);
    fs.mkdirSync(layout.exportsDir, { recursive: true });
    for (const f of ['viewer.html', 'booklet.pdf', 'model.mpd']) fs.writeFileSync(path.join(layout.exportsDir, f), 'stale');
    fs.writeFileSync(path.join(layout.exportsDir, 'user-note.txt'), 'keep me');
    assert.deepEqual(clearExportedFiles(layout.exportsDir).sort(), ['booklet.pdf', 'model.mpd', 'viewer.html']);
    assert.deepEqual(fs.readdirSync(layout.exportsDir), ['user-note.txt'], '只清本模块会写的三个名字');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('旧产物：导出阶段被 gate 拦下时 exports/ 不得留下上一版文件', async () => {
  const root = tmpRoot('pl-exp2');
  try {
    const { layout } = makeSession(root, 'exp2');
    installGt(layout);
    fs.mkdirSync(layout.exportsDir, { recursive: true });
    fs.writeFileSync(path.join(layout.exportsDir, 'viewer.html'), '<html>old</html>');
    let calls = 0;
    const ctx = createLoopContext({
      repoRoot: ROOT, workRoot: root, sessionId: 'exp2', opts: {},
      runner: async () => { calls += 1; return { exitCode: 0, stdout: '', stderr: '', ms: 0 }; },
    });
    const res = await runStage(ctx, 'export', { force: true });
    assert.equal(res.status, 'blocked');
    assert.equal(calls, 0, '前置不足不得执行导出命令');
    assert.equal(fs.existsSync(path.join(layout.exportsDir, 'viewer.html')), false, '旧 viewer.html 必须被清理');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- B4：照片不完整不得导出 */

test('[B4] 清单 4 张但磁盘只有 1 张 → diff 的缺失照片登记为 missing，导出前置为 false', async () => {
  const root = tmpRoot('pl-b4');
  try {
    const { layout } = makeSession(root, 'b4');
    const manifest = installGt(layout);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b4', opts: {} });
    // 删掉 3 张照片，只留 1 张；清单不动（模拟真实「少照片」会话）
    const keep = manifest.photos[0].file;
    for (const f of fs.readdirSync(layout.photosDir)) {
      if (f !== keep) fs.rmSync(path.join(layout.photosDir, f));
    }
    const bindings = currentBindings(ctx);
    // diff 结果：只有 1 张被打分，其余 3 张 score 缺失（与真实 runDiff 的 error 行同形）
    const report = {
      generatedAt: '2026-01-01T00:00:00.000Z',
      overall: { score: 0.93 },
      structuralGate: { passed: true, minPhotoScore: 0.93, failedViews: [] },
      photos: [
        { id: 'lantern_gt_base_ortho', score: 0.93, degraded: false },
        { id: 'lantern_gt_side_flat_1', error: 'file missing' },
        { id: 'lantern_gt_side_flat_2', error: 'file missing' },
        { id: 'lantern_gt_top_ortho', error: 'file missing' },
      ],
    };
    // 直接走 evaluateDiff：缺失照片必须被登记，不能因为「未打分」就从统计里消失
    const evaluation = evaluateDiff(report, { minValidPhotos: 1 });
    assert.equal(evaluation.ok, false, '有 3 张照片没参与时不得判通过（B4）');
    assert.deepEqual(evaluation.missingPhotoIds.sort(), ['lantern_gt_side_flat_1', 'lantern_gt_side_flat_2', 'lantern_gt_top_ortho']);
    assert.deepEqual(evaluation.validPhotoIds, ['lantern_gt_base_ortho']);
    assert.match(evaluation.reasons.join('；'), /没有被打分/);

    // 即使把 diff 的 ok 强行置 true，导出前置也必须因为照片证据不完整而拒绝
    writeRun(layout, 'validate-b4', 'validate', bindings, { 'validate.json': { evaluation: okValidation } });
    writeRun(layout, 'diff-b4', 'diff', bindings, { 'diff.summary.json': { evaluation: { ...evaluation, ok: true, reasons: [] } } });
    const status = summarizeSession(ctx, { stage: null });
    assert.equal(status.evidence.photoCountExpected, 4);
    assert.equal(status.evidence.photoCountPresent, 1);
    assert.equal(status.exportGate.passed, false, '照片只有 1/4 时导出必须被拦');
    assert.match(status.exportGate.reasons.join('；'), /照片/);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- B5：证据文件被改写不得通过 */

test('[B5] 证据文件被原地改写（run.json 里有真实 sha256）→ 不再算证据，且状态点名被篡改', async () => {
  const root = tmpRoot('pl-b5');
  try {
    const { layout } = makeSession(root, 'b5');
    installGt(layout);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b5', opts: {} });
    const bindings = currentBindings(ctx);
    writeRun(layout, 'validate-b5', 'validate', bindings, { 'validate.json': { evaluation: { ...okValidation, ok: false, errors: 2 } } });
    writeRun(layout, 'diff-b5', 'diff', bindings, { 'diff.summary.json': { evaluation: { ...okDiff, ok: false, score: 0.2, reasons: ['score 0.2 < 0.6'] } } });
    // 用真实阶段收尾逻辑补上 outputs[].sha256（等价于 runStage 写 run.json 的行为）
    for (const [runId, file] of [['validate-b5', 'validate.json'], ['diff-b5', 'diff.summary.json']]) {
      const runFile = path.join(layout.runsDir, runId, 'run.json');
      const rec = readJson(runFile);
      const abs = path.join(layout.runsDir, runId, file);
      rec.outputs = [{ path: path.relative(ROOT, abs).split(path.sep).join('/'), bytes: fs.statSync(abs).size, sha256: sha256Of(fs.readFileSync(abs)) }];
      writeJsonAtomic(runFile, rec);
    }
    const failed = summarizeSession(ctx, { stage: null });
    assert.equal(failed.loopState, 'validation-failed');
    assert.equal(failed.exportGate.passed, false);

    // 原地把失败证据改写成「通过」
    const vFile = path.join(layout.runsDir, 'validate-b5', 'validate.json');
    writeJsonAtomic(vFile, { evaluation: { ...okValidation, ok: true } });
    const dFile = path.join(layout.runsDir, 'diff-b5', 'diff.summary.json');
    writeJsonAtomic(dFile, { evaluation: { ...okDiff, ok: true } });

    const after = summarizeSession(ctx, { stage: null });
    assert.equal(after.exportGate.passed, false, '证据被改写后不得当通过（B5）');
    assert.notEqual(after.loopState, 'completed');
    assert.equal(after.evidenceTampered.length, 2, `两条证据都必须被点名：${JSON.stringify(after.evidenceTampered)}`);
    assert.ok(after.evidenceTampered.every((t) => t.expected && t.actual && t.expected !== t.actual));
    assert.ok(after.exportGate.reasons.some((r) => /validate 证据|diff 证据/.test(r)), JSON.stringify(after.exportGate.reasons));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- B7：status.revise 不再是空 */

test('[B7] changed>0 的 revise 写回模型后仍出现在 status.revise，且 receipts 不丢', async () => {
  const root = tmpRoot('pl-b7');
  try {
    const { layout } = makeSession(root, 'b7');
    installGt(layout);
    const probe = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b7', opts: {} });
    // 诊断必须绑定**修订前**的模型版本
    writeRun(layout, 'diagnose-b7', 'diagnose', currentBindings(probe), { 'diagnose.json': renderedDiagnose() });
    const corrected = clone(sessionModel());
    corrected.parts = corrected.parts.map((p) => (p.id === 'p070' ? { ...p, part: '3001' } : p));
    const revision = async () => ({
      protocolVersion: 'photo-revise@1.0.0', status: 'applied', changed: 1, model: corrected,
      applied: [{ actionId: 'r1-b2-p070', op: 'replace' }], rejected: [], skipped: [],
      attribution: { 'r1-b2-p070': { rule: 'R1', nodeId: 'p070' } },
      gate: [], stateHashBefore: 'h0', stateHashAfter: 'h1', inventoryDigestBefore: 'i0', inventoryDigestAfter: 'i1',
    });
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b7', opts: { correctionKeys: ['p070'] }, revision });
    const res = await runStage(ctx, 'revise', { force: true });
    assert.equal(res.status, 'ok');
    assert.equal(res.revise.changed, 1);
    assert.equal(res.receipts.length, 1, '夹具前提：有一条回执');

    const status = summarizeSession(ctx, { stage: 'revise' });
    assert.ok(status.revise, 'changed>0 的 revise 必须出现在 status.revise（B7）');
    assert.equal(status.revise.changed, 1);
    assert.equal(status.revise.receipts.length, 1, 'receipts 必须随 status 暴露');
    assert.equal(status.corrections.lastReceipts.length, 1, 'lastReceipts 不得恒空');
    // run.json 里也要有 receipts：页面/执行器读 run 时同样需要
    const { runs } = listRuns(layout.runsDir);
    const reviseRun = runs.find((r) => r.stage === 'revise');
    assert.equal(reviseRun.summary.revise.receipts.length, 1);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- B6：服务端默认就能修订 */

test('[B6] createPhotoLoopExecutors() 默认注入真实 revision（不再 revise-unavailable）', async () => {
  const root = tmpRoot('pl-b6');
  const managers = [];
  try {
    const { store, layout } = makeSession(root, 'b6');
    installGt(layout);
    const probe = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b6', store, sessionDir: layout.sessionDir, opts: {} });
    writeRun(layout, 'diagnose-b6', 'diagnose', currentBindings(probe), { 'diagnose.json': renderedDiagnose() });
    const correction = store.addCorrection({ partId: 'p070', comment: 'B6：真修订入口' }).row;

    // 直接使用默认执行器（不注入 revision）：B6 的断点正是「默认没注入」。
    const manager = createTaskManager({ store, log: quietLog, executors: createPhotoLoopExecutors() });
    managers.push(manager);
    const task = manager.enqueue({ kind: 'photo-revise', correctionKeys: [correction.correctionKey], params: {} }).task;
    const done = await manager.runTask(task.id);
    assert.notEqual(done.error?.code, 'revise-unavailable', '默认执行器不得再报 revise-unavailable（B6）');
    assert.equal(done.status, 'ok', `任务应成功：${done.error?.code || ''} ${done.error?.message || ''}`);
    // 默认实现在这份夹具上不产生动作（无 spare、无孔洞），阶段结论必须是 ok + changed=0，
    // 而不是「实现缺失」。
    assert.equal(done.result.revise.changed, 0);
    const row = store.listCorrections({ tasks: manager.listTasks() }).corrections.find((c) => c.correctionKey === correction.correctionKey);
    assert.equal(row.state, 'open', '没有回执的纠正保持 open（不把「跑过了」当「处理完」）');
  } finally {
    for (const m of managers) { try { m.close(); } catch { /* ignore */ } }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- B6-2：真实服务端修订端到端 */

test('[B6-2] 真实执行器 + 真实 photo-revise：层厚处方真被采纳，纠正结算为 applied，模型字节改变', async () => {
  const root = tmpRoot('pl-b6b');
  const managers = [];
  try {
    // 模型：一块 2×2 底板 + 一块 2×4 **砖**（3001）；诊断说这层「过满」→ 砖换板（3020）。
    const model = {
      format: 'brickbuild', version: '0.2', meta: { name: 'b6-revise', front: '+z' },
      parts: [
        { id: 'base', part: '3958', color: 15, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 },
        { id: 'p070', part: '3001', color: 15, at: [0, 1, 0], rot: 0, up: '+y', snot: 0, step: 2 },
      ],
      steps: [{ index: 1, parts: ['base'] }, { index: 2, parts: ['p070'] }],
    };
    const { store, layout } = makeSession(root, 'b6b');
    store.writeModel(`${JSON.stringify(model, null, 2)}\n`);
    installGt(layout);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b6b', store, sessionDir: layout.sessionDir, opts: {} });
    // 渲染口径诊断，绑定当前模型版本；band 2 y[1,2] 正是那块 3001 所在的层
    writeRun(layout, 'diagnose-b6b', 'diagnose', currentBindings(ctx), { 'diagnose.json': renderedDiagnose() });

    const correction = store.addCorrection({ partId: 'p070', comment: 'B6-2：这层换成同色 1×4 板' }).row;
    const modelBefore = fs.readFileSync(layout.modelFile);

    // 默认执行器（不注入 revision）+ 真实 photo-revise：靠 spare 提供 3020
    const manager = createTaskManager({
      store, log: quietLog,
      executors: createPhotoLoopExecutors(),
    });
    managers.push(manager);
    const task = manager.enqueue({
      kind: 'photo-revise',
      correctionKeys: [correction.correctionKey],
      params: { spare: [{ part: '3020', color: 15, qty: 1 }] },
    }).task;
    const done = await manager.runTask(task.id);
    assert.equal(done.status, 'ok', `任务应成功：${done.error?.code || ''} ${done.error?.message || ''}`);
    assert.equal(done.result.revise.changed, 1, `真实修订应采纳 1 条：${JSON.stringify(done.result.revise)}`);
    assert.equal(done.result.correctionsResolved, 1, '纠正必须被真正结算（不是只有 ack）');

    // 模型字节真的变了：p070 从 3001 变成 3020
    const after = readJson(layout.modelFile);
    assert.equal(after.parts.find((p) => p.id === 'p070').part, '3020');
    assert.notDeepEqual(fs.readFileSync(layout.modelFile), modelBefore);

    const row = store.listCorrections({ tasks: manager.listTasks() }).corrections.find((c) => c.correctionKey === correction.correctionKey);
    assert.equal(row.state, 'applied');
    const res = store.listResolutions();
    assert.equal(res.length, 1);
    assert.equal(res[0].correctionKey, correction.correctionKey);
    assert.equal(res[0].taskId, task.id);
    assert.notEqual(res[0].modelShaAfter, res[0].modelShaBefore, 'resolution 必须带真实的改后模型 sha');
    assert.equal(res[0].modelShaAfter, store.getVersions().model.sha);
  } finally {
    for (const m of managers) { try { m.close(); } catch { /* ignore */ } }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
