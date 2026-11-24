// tools/photo-loop.mjs + tools/photo-loop-executors.mjs 定向测试（W5 接线层）。
//
// 覆盖口径：
//   1) 纯函数：状态机五值、机位判定（photo-init 的 az=0 不算标定）、validate 结构码、diff 双门槛/防真空
//   2) 指纹与复用：同输入 → reused；改输入 → 重跑；running 遗留 → interrupted（不重跑、不标成功）
//   3) 命令安全边界：固定命令集、参数数组、shell:false、控制字符拒绝
//   4) 阶段真实执行：photo-init（真跑 CLI）+ validate（真跑 CLI，含 6 个结构码）在临时 root 下
//   5) 导出前置：未达标不导出、不产出成功标签；脚手架占位骨架被拒
//   6) 纠正绑定：只对真正被动作触及的 key 写回执；匹配不上的保持 open
//   7) 任务执行器：正常返回 artifacts/corrections；版本漂移 → stale-input
//
// 不测慢路径：不打 diff（单张 26s / 4 张 115s）、不启浏览器、不跑真修订（用注入夹具）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import {
  COMMANDS, DIFF_THRESHOLD, LOOP_STATES, STAGE_ORDER, STRUCTURAL_CODES, TASK_KINDS, USAGE,
  classifyPhotoPose, createLoopContext, deriveLoopState, evaluateDiff, evaluateExportGate,
  evaluatePose, evaluateValidate, exitCodeForLoopState, exitCodeForStage, findReusableRun,
  fingerprintFiles, inputDigestOf, listRuns, matchCorrectionsToActions, parseArgs, parseCliJson,
  pickRenderedDiagnose, readJsonFile, recoverRuns, resolveLoopPaths, resolveStageSequence, currentBindings,
  runFixed, runLoop, runStage, summarizeSession, writeJsonAtomic,
} from '../tools/photo-loop.mjs';
import { createPhotoLoopExecutors, runStageTask } from '../tools/photo-loop-executors.mjs';
import { createSessionStore } from '../src/core/session-store.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quietLog = { log() {}, warn() {}, error() {} };

// ---------------------------------------------------------------- 夹具

function tmpRoot(tag = 'pl') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bk-${tag}-`));
}

/** 一个最小但合法的会话：work/<id>/{photos,model.brick.json}。 */
function makeSession(root, sessionId = 's1', { model = true, manifest = null, photos = [] } = {}) {
  const layout = resolveLoopPaths({ repoRoot: ROOT, workRoot: root, sessionId });
  fs.mkdirSync(layout.photosDir, { recursive: true });
  if (model) {
    fs.writeFileSync(layout.modelFile, `${JSON.stringify({
      format: 'brickbuild', version: '0.2', meta: { name: 'fixture', front: '+z' },
      parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 }],
      steps: [{ index: 1, parts: ['p1'] }],
    }, null, 2)}\n`, 'utf8');
  }
  if (manifest) writeJsonAtomic(layout.manifestFile, manifest);
  for (const p of photos) fs.writeFileSync(path.join(layout.photosDir, p.file), p.bytes || Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  return layout;
}

/** 只要「格式正确」的图能过 check-photos 的分辨率检查；真实 jpg 才能过 photo-init（sharp）。 */
function gtPhotoManifest() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/lantern.photos.gt.json'), 'utf8'));
}

/** 把 GT 4 张 jpg 复制进会话 photos/（清单里的 sha256 才能对上，不制造假漂移）。 */
function installGtPhotos(layout) {
  const src = path.join(ROOT, 'examples/lantern-photos-gt');
  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(layout.photosDir, f));
  return layout;
}

/** 写 GT 清单 + 真照片：只有两者同时到位，sha256 对账才不是假通过。 */
function installGtSet(layout) {
  installGtPhotos(layout);
  writeJsonAtomic(layout.manifestFile, gtPhotoManifest());
  return layout;
}

/** 假 runner：把命令记录成调用日志，按 name 返回预置结果；不真的起进程。 */
function fakeRunner(handlers = {}) {
  const calls = [];
  const fn = async (name, params, opts = {}) => {
    calls.push({ name, params, opts });
    const h = handlers[name];
    const base = { name, file: 'node', args: [], ms: 1, timedOut: false, exitCode: 0, stdout: '', stderr: '', logFile: null };
    if (typeof h === 'function') return { ...base, ...(await h(name, params, opts)) };
    if (h && typeof h === 'object') return { ...base, ...h };
    return base;
  };
  fn.calls = calls;
  return fn;
}

const VALIDATE_CLEAN = { ok: true, errors: [], warnings: [], info: [], stats: { parts: 1 } };

// ---------------------------------------------------------------- 1) 纯函数

test('状态机：五值集合固定，且每种输入落到唯一结论', () => {
  assert.deepEqual([...LOOP_STATES], ['pose-unknown', 'evidence-missing', 'pending-confirmation', 'validation-failed', 'completed']);
  const posePassed = { passed: true };
  const poseFailed = { passed: false };
  const okValidation = { ok: true, errors: 0, structuralTotal: 0, structural: [] };

  assert.equal(deriveLoopState({ pose: poseFailed }).state, 'pose-unknown');
  assert.equal(deriveLoopState({ pose: posePassed, evidence: { missing: ['缺模型'] } }).state, 'evidence-missing');
  assert.equal(deriveLoopState({ pose: posePassed, evidence: { missing: [] }, validation: { ok: false, errors: 2, structuralTotal: 0, structural: [] } }).state, 'validation-failed');
  assert.equal(deriveLoopState({ pose: posePassed, evidence: { missing: [] }, validation: okValidation, diff: { ok: false, reasons: ['score 0.4'] } }).state, 'validation-failed');
  assert.equal(deriveLoopState({ pose: posePassed, evidence: { missing: [] }, validation: okValidation, diff: { ok: true }, exportGate: { passed: true } }).state, 'completed');
  const pending = deriveLoopState({ pose: posePassed, evidence: { missing: [] }, validation: okValidation, diff: null, exportGate: { passed: false, reasons: ['没有 diff 证据'] } });
  assert.equal(pending.state, 'pending-confirmation');
  assert.deepEqual(pending.reasons, ['没有 diff 证据']);
});

test('状态机：优先级固定——机位/证据先于验证失败，验证失败先于待确认', () => {
  const both = deriveLoopState({
    pose: { passed: false },
    evidence: { missing: ['缺模型'] },
    validation: { ok: false, errors: 9, structuralTotal: 0, structural: [] },
  });
  assert.equal(both.state, 'pose-unknown');
  const evidenceWin = deriveLoopState({
    pose: { passed: true }, evidence: { missing: ['缺模型'] },
    validation: { ok: false, errors: 9, structuralTotal: 0, structural: [] },
  });
  assert.equal(evidenceWin.state, 'evidence-missing');
});

test('机位：photo-init 的 az=0/无 roll 判 assumed，绝不判 measured', () => {
  const initLike = { id: 'p1', file: 'a.jpg', kind: 'exterior', azimuth: 0, elevation: 0 };
  const c = classifyPhotoPose(initLike);
  assert.equal(c.poseSource, 'assumed');
  assert.deepEqual(c.missing, ['roll']);
  assert.equal(classifyPhotoPose({ ...initLike, roll: 270 }).poseSource, 'measured');
  assert.equal(classifyPhotoPose({ id: 'p2', file: 'b.jpg', kind: 'exterior', roll: 0 }).poseSource, 'unknown');
});

test('机位：只要有一张参与打分的 exterior 缺 roll，整体就不通过（不许用其它张掩盖）', () => {
  const set = { photos: [
    { id: 'a', file: 'a.jpg', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0 },
    { id: 'b', file: 'b.jpg', kind: 'exterior', azimuth: 90, elevation: 0 },
    { id: 'd', file: 'd.jpg', kind: 'detail', azimuth: 0, elevation: 0 },
  ] };
  const r = evaluatePose(set);
  assert.equal(r.passed, false);
  assert.equal(r.measured, 1);
  assert.equal(r.scored, 2, 'detail 不定义整机姿态，不计入姿态门禁');
  assert.deepEqual(r.assumed.map((a) => a.id), ['b']);
  assert.deepEqual(r.nonCritical.map((x) => x.id), ['d'], 'detail 只登记不阻断');
  const ok = evaluatePose({ photos: set.photos.map((p) => ({ ...p, roll: 0 })) });
  assert.equal(ok.passed, true);
  // 空照片集不算通过（防真空）
  assert.equal(evaluatePose({ photos: [] }).passed, false);
  assert.equal(evaluatePose(null).passed, false);
  // 只有 detail 的照片集不能算「机位已标定」
  assert.equal(evaluatePose({ photos: [{ id: 'd', file: 'd.jpg', kind: 'detail', azimuth: 0, elevation: 0, roll: 0 }] }).passed, false);
});

test('机位：GT 真实清单 4 张全带 roll → measured', () => {
  const r = evaluatePose(gtPhotoManifest());
  assert.equal(r.passed, true);
  assert.equal(r.measured, 4);
  assert.equal(r.assumed.length, 0);
});

test('validate：0 error 但结构码非零 → 不通过（warning 级别不得放过）', () => {
  const clean = evaluateValidate(VALIDATE_CLEAN);
  assert.equal(clean.ok, true);
  assert.equal(clean.structuralTotal, 0);
  assert.deepEqual(clean.structural.map((s) => s.code), [...STRUCTURAL_CODES]);

  const dirty = evaluateValidate({
    ok: true, errors: [],
    warnings: [{ code: 'seam-disconnected', msg: 'x' }, { code: 'cantilever-single-stud', msg: 'y' }, { code: 'insertion-blocked', msg: 'z' }],
  });
  assert.equal(dirty.ok, false);
  assert.equal(dirty.structuralTotal, 2);
  assert.deepEqual(dirty.advisories.map((a) => a.code), ['insertion-blocked'], '非结构码进 advisories，不冒充结构失败');
  const err = evaluateValidate({ ok: false, errors: [{ code: 'floating' }], warnings: [] });
  assert.equal(err.ok, false);
  assert.deepEqual(err.errorCodes, ['floating']);
});

test('diff：双门槛 + 防真空（空集 / 全降级 / gate false / 分数不足）', () => {
  const report = {
    generatedAt: 'x',
    overall: { score: 0.9 },
    structuralGate: { passed: true, minPhotoScore: 0.8, failedViews: [] },
    photos: [{ id: 'a', score: 0.9, degraded: false }, { id: 'b', score: 0.8, degraded: false }],
  };
  const ok = evaluateDiff(report);
  assert.equal(ok.ok, true);
  assert.equal(ok.nonDegraded, 2);

  assert.equal(evaluateDiff({ ...report, photos: [] }).ok, false, '空集绝不算通过');
  assert.equal(evaluateDiff({ ...report, overall: { score: 0.5 } }).ok, false);
  assert.equal(evaluateDiff({ ...report, structuralGate: { passed: false, failedViews: [] } }).ok, false);
  const allDegraded = evaluateDiff({ ...report, photos: report.photos.map((p) => ({ ...p, degraded: true })) });
  assert.equal(allDegraded.ok, false);
  assert.match(allDegraded.reasons.join('；'), /降级照片 2 > maxDegraded 0/);
  // 放宽 degraded 上限是显式参数，不是默认；但仅放宽降级数仍不够——非降级张数下限照样拦
  assert.equal(evaluateDiff({ ...report, photos: report.photos.map((p) => ({ ...p, degraded: true })) }, { maxDegraded: 2 }).ok, false);
  assert.equal(evaluateDiff({ ...report, photos: report.photos.map((p) => ({ ...p, degraded: true })) }, { maxDegraded: 2, minValidPhotos: 0 }).ok, true);
  assert.equal(evaluateDiff(report, { minValidPhotos: 3 }).ok, false);
  assert.equal(DIFF_THRESHOLD, 0.6);
});

test('导出前置：缺模型/脚手架占位/机位未标定/无绑定证据 各自单独阻断', () => {
  const base = {
    pose: { passed: true }, modelPresent: true, reconstruction: null,
    validateRun: { runId: 'v1' }, diffRun: { runId: 'd1' },
    validation: { ok: true }, diff: { ok: true },
    bindings: { modelSha: 'a'.repeat(64), photoHash: 'b'.repeat(64) },
  };
  assert.equal(evaluateExportGate(base).passed, true);
  assert.match(evaluateExportGate({ ...base, modelPresent: false }).reasons.join('；'), /缺少会话模型/);
  assert.match(evaluateExportGate({ ...base, reconstruction: 'scaffold-placeholder' }).reasons.join('；'), /脚手架占位骨架/);
  assert.match(evaluateExportGate({ ...base, pose: { passed: false } }).reasons.join('；'), /机位未标定/);
  assert.match(evaluateExportGate({ ...base, validateRun: null }).reasons.join('；'), /没有与当前版本绑定的 validate 证据/);
  assert.match(evaluateExportGate({ ...base, diffRun: null }).reasons.join('；'), /没有与当前版本绑定的 diff 证据/);
  assert.match(evaluateExportGate({ ...base, validation: { ok: false } }).reasons.join('；'), /validate 未通过/);
  assert.match(evaluateExportGate({ ...base, diff: { ok: false, reasons: ['score 0.1'] } }).reasons.join('；'), /diff 未达双门槛/);
});

test('阶段顺序：all 不含 scaffold；显式点名按固定顺序重排；未知阶段抛错', () => {
  assert.deepEqual(resolveStageSequence('all'), ['inspect', 'validate', 'diagnose', 'diff', 'revise', 'export']);
  assert.deepEqual(resolveStageSequence('all', { withScaffold: true }), ['inspect', 'scaffold', 'validate', 'diagnose', 'diff', 'revise', 'export']);
  assert.deepEqual(resolveStageSequence('export,inspect'), ['inspect', 'export']);
  assert.deepEqual(resolveStageSequence(['diff', 'validate']), ['validate', 'diff']);
  assert.throws(() => resolveStageSequence('nope'), (err) => err.code === 'unknown-stage');
  assert.throws(() => resolveStageSequence(''), (err) => err.code === 'no-stage');
  assert.deepEqual([...STAGE_ORDER], ['inspect', 'scaffold', 'validate', 'diagnose', 'diff', 'revise', 'export']);
});

test('退出码：ok/reused 0；failed 1；blocked 3；completed 0；validation-failed 1；其余可继续 3', () => {
  assert.equal(exitCodeForStage('ok'), 0);
  assert.equal(exitCodeForStage('reused'), 0);
  assert.equal(exitCodeForStage('failed'), 1);
  assert.equal(exitCodeForStage('blocked'), 3);
  assert.equal(exitCodeForLoopState('completed'), 0);
  assert.equal(exitCodeForLoopState('validation-failed'), 1);
  for (const s of ['pose-unknown', 'evidence-missing', 'pending-confirmation']) assert.equal(exitCodeForLoopState(s), 3);
});

// ---------------------------------------------------------------- 2) 命令安全边界

test('固定命令集：每个命令都产出 {file=当前 node, args=数组}，且没有 shell 字段', () => {
  const node = process.execPath;
  const cases = [
    ['photo-init', { dir: 'd', out: 'o' }],
    ['check-photos', { photos: 'p', dir: 'd' }],
    ['scaffold', { photos: 'p', dir: 'd', script: 's', modelOut: 'm' }],
    ['validate', { model: 'm', photos: 'p' }],
    ['convert-diagnose', { model: 'm', photos: 'p', dir: 'd', out: 'o', render: false }],
    ['diff', { model: 'm', photos: 'p', dir: 'd', outDir: 'o' }],
    ['viewer', { model: 'm', out: 'o' }],
    ['booklet', { model: 'm', out: 'o' }],
    ['export-ldraw', { model: 'm', out: 'o' }],
  ];
  for (const [name, params] of cases) {
    const built = COMMANDS[name](params);
    assert.equal(built.file, node, `${name} 必须用当前 Node 执行`);
    assert.ok(Array.isArray(built.args), `${name} 参数必须是数组`);
    assert.ok(built.args.every((a) => typeof a === 'string'), `${name} 参数必须全是字符串`);
    assert.equal('shell' in built, false, `${name} 不得携带 shell 字段`);
  }
  assert.equal(COMMANDS.validate({ model: 'm' }).args.includes('--seam-audit'), true);
  assert.equal(COMMANDS.validate({ model: 'm' }).args.includes('--motion-audit'), true);
  assert.equal(COMMANDS['convert-diagnose']({ model: 'm', photos: 'p', dir: 'd', out: 'o', render: false }).args.includes('--no-render'), true);
  assert.equal(COMMANDS['convert-diagnose']({ model: 'm', photos: 'p', dir: 'd', out: 'o', render: true }).args.includes('--no-render'), false);
});

test('固定命令集：未知命令与含控制字符的参数被拒绝，不会启动子进程', async () => {
  await assert.rejects(() => runFixed('not-a-command', {}), (err) => err.code === 'unknown-command');
  await assert.rejects(() => runFixed('validate', { model: 'a\nb' }), (err) => err.code === 'invalid-arg');
  await assert.rejects(() => runFixed('validate', { model: 'a\0b' }), (err) => err.code === 'invalid-arg');
  await assert.rejects(() => runFixed('validate', { model: '' }), (err) => err.code === 'invalid-arg');
});

test('真实子进程：node --check 通过（shell:false 参数数组）', async () => {
  const r = await runFixed('node-check', { script: path.join(ROOT, 'tools/photo-loop.mjs') }, { cwd: ROOT, timeoutMs: 30000 });
  assert.equal(r.exitCode, 0, r.stderr);
  assert.equal(r.file, process.execPath);
  assert.deepEqual(r.args.slice(0, 1), ['--check']);
});

// ---------------------------------------------------------------- 3) 指纹与复用与恢复

test('指纹：内容变则摘要变，缺失文件改变摘要（不会因为缺失而「相同」）', () => {
  const dir = tmpRoot('pl-fp');
  const a = path.join(dir, 'a.json');
  fs.writeFileSync(a, '{"x":1}\n');
  const f1 = fingerprintFiles(dir, ['a.json', 'missing.json']);
  assert.equal(f1[0].exists, true);
  assert.equal(f1[1].exists, false);
  assert.equal(f1[1].sha256, null);
  const d1 = inputDigestOf(f1);

  fs.writeFileSync(a, '{"x":2}\n');
  const d2 = inputDigestOf(fingerprintFiles(dir, ['a.json', 'missing.json']));
  assert.notEqual(d1, d2);

  // 缺失变存在也必须改变摘要
  fs.writeFileSync(path.join(dir, 'missing.json'), '{}\n');
  const d3 = inputDigestOf(fingerprintFiles(dir, ['a.json', 'missing.json']));
  assert.notEqual(d2, d3);

  // 只有行尾不同也算输入变化（run 缓存只在同一台机器复用，不跨机器归一）
  fs.writeFileSync(a, '{"x":2}\r\n');
  assert.notEqual(d3, inputDigestOf(fingerprintFiles(dir, ['a.json', 'missing.json'])));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('复用判定：只看 inputs 指纹，不看 outputs；different digest 不复用', () => {
  const runs = [
    { runId: 'r1', stage: 'validate', status: 'ok', inputDigest: 'aaa', outputs: [{ path: 'x', sha256: '1' }] },
    { runId: 'r2', stage: 'validate', status: 'ok', inputDigest: 'bbb' },
    { runId: 'r3', stage: 'validate', status: 'failed', inputDigest: 'aaa' },
  ];
  assert.equal(findReusableRun(runs, 'validate', 'aaa').runId, 'r1');
  assert.equal(findReusableRun(runs, 'validate', 'ccc'), null);
  assert.equal(findReusableRun(runs, 'diff', 'aaa'), null);
});

test('崩溃恢复：running 且进程不在 → interrupted；本进程 pid 也视为中断（同步推进）', () => {
  const runsDir = tmpRoot('pl-runs');
  const mk = (runId, extra) => {
    const dir = path.join(runsDir, runId);
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(path.join(dir, 'run.json'), { schemaVersion: 'photo-loop-run/1', runId, stage: 'validate', status: 'running', startedAt: '2026-01-01T00:00:00.000Z', ...extra });
  };
  mk('dead', { pid: 999999 });
  mk('alive', { pid: process.pid });
  mk('finished', { pid: 1, status: 'ok' });
  const r = recoverRuns(runsDir);
  assert.deepEqual(r.interrupted.map((x) => x.runId).sort(), ['alive', 'dead']);
  const after = readJsonFile(path.join(runsDir, 'dead', 'run.json'));
  assert.equal(after.status, 'interrupted');
  assert.equal(after.error.code, 'interrupted');
  assert.match(after.error.message, /未完成/);
  assert.equal(readJsonFile(path.join(runsDir, 'finished', 'run.json')).status, 'ok', '已完成的 run 不被改写');
  fs.rmSync(runsDir, { recursive: true, force: true });
});

test('损坏的 run.json 单独收集，不被静默丢弃', () => {
  const runsDir = tmpRoot('pl-corrupt');
  const dir = path.join(runsDir, 'bad');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'run.json'), '{ not json');
  const r = recoverRuns(runsDir);
  assert.equal(r.corrupt.length, 1);
  assert.equal(r.corrupt[0].runId, 'bad');
  fs.rmSync(runsDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 4) 阶段真实执行

test('inspect：没有清单且没有照片 → blocked(no-photos)，不伪造成功', async () => {
  const root = tmpRoot('pl-insp');
  const layout = makeSession(root, 's1', { model: false });
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 's1', opts: {} });
  const res = await runStage(ctx, 'inspect');
  assert.equal(res.status, 'blocked');
  assert.equal(res.error.code, 'no-photos');
  assert.equal(fs.existsSync(path.join(layout.sessionDir, 'status.json')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('inspect：有照片但没有清单、没 --init → blocked(manifest-missing)，提示下一步', async () => {
  const root = tmpRoot('pl-insp2');
  makeSession(root, 's1', { model: false, photos: [{ file: 'a.png' }] });
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 's1', opts: {} });
  const res = await runStage(ctx, 'inspect');
  assert.equal(res.status, 'blocked');
  assert.equal(res.error.code, 'manifest-missing');
  assert.match(res.error.message, /--init/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('inspect：真实 photo-init + check-photos（GT 4 张）→ 产清单/机位/覆盖，机位判 assumed', async () => {
  const root = tmpRoot('pl-insp3');
  const layout = makeSession(root, 'gt', { model: false });
  const src = path.join(ROOT, 'examples/lantern-photos-gt');
  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(layout.photosDir, f));

  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'gt', opts: { init: true, maxCalibrations: 0 } });
  const res = await runStage(ctx, 'inspect', { force: true });
  assert.equal(res.status, 'ok', JSON.stringify(res.error));
  assert.ok(fs.existsSync(layout.manifestFile), 'photo-init 应产出 loop/photos.json');
  assert.ok(fs.existsSync(layout.poseFile));
  assert.ok(fs.existsSync(layout.checkFile), 'check-photos 结果应落盘');
  const manifest = readJsonFile(layout.manifestFile);
  assert.equal(manifest.photos.length, 4);
  const pose = readJsonFile(layout.poseFile).pose;
  assert.equal(pose.passed, false, 'photo-init 不写 roll，机位必须判 assumed');
  assert.equal(pose.measured, 0);
  assert.equal(pose.assumed.length, 4);
  // 覆盖度必须如实：GT 清单只有 4 机位，14 个槽位不可能 complete
  const coverage = readJsonFile(layout.checkFile);
  assert.equal(coverage.complete, false);
  assert.ok(coverage.missing.length > 0);
  assert.deepEqual(res.coverage.missingSlots.length, coverage.missing.length);
  // run.json 落盘且指纹可复现
  const { runs } = listRuns(layout.runsDir);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].stage, 'inspect');
  assert.equal(runs[0].status, 'ok');
  assert.equal(typeof runs[0].inputDigest, 'string');
  fs.rmSync(root, { recursive: true, force: true });
});

test('inspect：calibrate 注入的实现会把 best.roll 写回清单，机位转 measured', async () => {
  const root = tmpRoot('pl-insp4');
  const layout = makeSession(root, 'cal');
  const src = path.join(ROOT, 'examples/lantern-photos-gt');
  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(layout.photosDir, f));
  // 模拟 photo-init 产物：az/el 有值、roll 缺失 → 机位只能判 assumed
  const stripped = gtPhotoManifest();
  stripped.photos = stripped.photos.map(({ roll, ...rest }) => rest);
  writeJsonAtomic(layout.manifestFile, stripped);
  assert.equal(evaluatePose(readJsonFile(layout.manifestFile)).passed, false);

  const ctx = createLoopContext({
    repoRoot: ROOT, workRoot: root, sessionId: 'cal',
    opts: { calibrate: true, maxCalibrations: 4 },
    calibrate: async ({ photo }) => ({ best: { az: (photo.azimuth ?? 0), el: (photo.elevation ?? 0), roll: 0, iou: 0.9 }, top: [] }),
  });
  const res = await runStage(ctx, 'inspect', { force: true });
  assert.equal(res.status, 'ok', JSON.stringify(res.error));
  assert.equal(res.pose.passed, true);
  assert.equal(res.pose.measured, 4);
  assert.equal(readJsonFile(layout.manifestFile).photos.every((p) => p.roll === 0), true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('stageValidate：真实 CLI 跑 0 error + 0 结构码 → ok，落 validate.json', async () => {
  const root = tmpRoot('pl-val');
  const layout = makeSession(root, 'v');
  // 用 3001 单件（真实目录件号），并显式对齐核心 schema 的 format/version
  fs.writeFileSync(layout.modelFile, `${JSON.stringify({
    format: 'brickbuild', version: '0.2', meta: { name: 'one', front: '+z' },
    parts: [{ id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 }],
    steps: [{ index: 1, parts: ['p1'] }],
  }, null, 2)}\n`, 'utf8');
  installGtSet(layout);

  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'v', opts: {} });
  const res = await runStage(ctx, 'validate', { force: true });
  assert.equal(res.status, 'ok', JSON.stringify(res.error));
  assert.equal(res.evaluation.ok, true, JSON.stringify(res.evaluation));
  assert.equal(res.evaluation.errors, 0);
  assert.equal(res.evaluation.structuralTotal, 0);
  const { runs } = listRuns(layout.runsDir);
  const vrun = runs.find((r) => r.stage === 'validate');
  assert.ok(vrun);
  assert.ok(fs.existsSync(path.join(vrun.dir, 'validate.json')));
  assert.equal(vrun.bindings.modelSha.startsWith('raw:') || vrun.bindings.modelSha.length === 64, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('stageValidate：模型缺失 → blocked(model-missing)，不写 status.json 假结论', async () => {
  const root = tmpRoot('pl-val2');
  const layout = makeSession(root, 'v2', { model: false });
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'v2', opts: {} });
  const res = await runStage(ctx, 'validate', { force: true });
  assert.equal(res.status, 'blocked');
  assert.equal(res.error.code, 'model-missing');
  assert.equal(fs.existsSync(layout.statusFile), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('复用：同输入第二次跑 → reused，不再执行命令（runner 只被调用一次）', async () => {
  const root = tmpRoot('pl-reuse');
  const layout = makeSession(root, 'r');
  installGtSet(layout);
  const runner = fakeRunner({
    validate: { stdout: JSON.stringify(VALIDATE_CLEAN), exitCode: 0 },
  });
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'r', opts: {}, runner });
  const first = await runStage(ctx, 'validate', { force: true });
  assert.equal(first.status, 'ok');
  const callsAfterFirst = runner.calls.length;
  const second = await runStage(ctx, 'validate');
  assert.equal(second.status, 'reused');
  assert.equal(second.runId, first.runId);
  assert.equal(runner.calls.length, callsAfterFirst, '复用不得再执行命令');
  // 输入变化 → 必须重跑
  fs.appendFileSync(layout.modelFile, '\n');
  const third = await runStage(ctx, 'validate');
  assert.equal(third.status, 'ok');
  assert.notEqual(third.runId, first.runId);
  fs.rmSync(root, { recursive: true, force: true });
});

test('复用：阶段参数也是输入——revise 改 spare / 改纠正 key 必须重跑（不能复用上一轮结论）', async () => {
  const root = tmpRoot('pl-reuse-params');
  const layout = makeSession(root, 'rp');
  installGtSet(layout);
  // 造一份渲染口径诊断，让 revise 有输入；它必须绑定**当前模型版本**（旧版本的诊断会被
  // stageRevise 视为无证据 —— 审查 F6 的闸门）。
  const probeCtx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'rp', opts: {} });
  const runDir = path.join(layout.runsDir, 'diagnose-z');
  fs.mkdirSync(runDir, { recursive: true });
  writeJsonAtomic(path.join(runDir, 'run.json'), { runId: 'diagnose-z', stage: 'diagnose', status: 'ok', startedAt: '2026-01-01T00:00:00.000Z', bindings: currentBindings(probeCtx) });
  writeJsonAtomic(path.join(runDir, 'diagnose.json'), {
    ok: true, prescriptions: [], layerProfile: { profile: [{ band: 1, modelMeanRelWidth: 0.9 }] },
    orthoHole: { center: { present: false } }, seamDiagnosis: {},
  });
  let calls = 0;
  const revision = async ({ spare }) => {
    calls += 1;
    return {
      protocolVersion: 'photo-revise@1.0.0', status: 'rejected', changed: 0,
      model: readJsonFile(layout.modelFile), applied: [], rejected: [], skipped: [],
      attribution: {}, gate: [], inventoryDigestBefore: 'i', inventoryDigestAfter: 'i',
      spareSeen: spare.length,
    };
  };
  const optsA = { spare: [], correctionKeys: [] };
  const ctxA = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'rp', opts: optsA, revision });
  const a1 = await runStage(ctxA, 'revise', { force: true });
  assert.equal(a1.status, 'ok');
  assert.equal(calls, 1);
  const a2 = await runStage(ctxA, 'revise');
  assert.equal(a2.status, 'reused');
  assert.equal(calls, 1, '同参数必须复用');

  // 换备件表 → 输入变了，必须重跑
  const ctxB = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'rp', opts: { spare: [{ part: '3710', color: 31, qty: 3 }], correctionKeys: [] }, revision });
  const b1 = await runStage(ctxB, 'revise');
  assert.equal(b1.status, 'ok');
  assert.equal(calls, 2, 'spare 变化必须触发重跑');
  assert.notEqual(b1.runId, a1.runId);

  // 只换纠正 key → 也必须重跑（回执绑定的是这一轮 key）
  const ctxC = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'rp', opts: { spare: [{ part: '3710', color: 31, qty: 3 }], correctionKeys: ['p070'] }, revision });
  const c1 = await runStage(ctxC, 'revise');
  assert.equal(c1.status, 'ok');
  assert.equal(calls, 3, 'correctionKeys 变化必须触发重跑');
  fs.rmSync(root, { recursive: true, force: true });
});

test('run.json 记录 inputs 指纹与绑定值；失败阶段也落盘（含 exitCode 与 error）', async () => {
  const root = tmpRoot('pl-runfile');
  const layout = makeSession(root, 'rf');
  installGtSet(layout);
  const runner = fakeRunner({ validate: { stdout: 'not json', exitCode: 0 } });
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'rf', opts: {}, runner });
  const res = await runStage(ctx, 'validate', { force: true });
  assert.equal(res.status, 'failed');
  assert.equal(res.error.code, 'validate-output');
  const { runs } = listRuns(layout.runsDir);
  const rec = runs[0];
  assert.equal(rec.status, 'failed');
  assert.equal(rec.exitCode, 1);
  assert.ok(Array.isArray(rec.inputs) && rec.inputs.length > 0);
  assert.ok(rec.inputs.every((i) => typeof i.path === 'string' && 'sha256' in i));
  assert.equal(typeof rec.bindings.modelSha, 'string');
  assert.equal(typeof rec.bindings.photoHash, 'string');
  assert.equal(typeof rec.startedAt, 'string');
  assert.equal(typeof rec.endedAt, 'string');
  fs.rmSync(root, { recursive: true, force: true });
});

test('parseCliJson：整段 JSON 与「日志后最后一行 JSON」都能解析；纯文本抛出', () => {
  assert.deepEqual(parseCliJson('{"a":1}'), { a: 1 });
  assert.deepEqual(parseCliJson('log line\n{"b":2}\n'), { b: 2 });
  assert.throws(() => parseCliJson('nope'), (err) => err.code === 'bad-json');
  assert.throws(() => parseCliJson(''), (err) => err.code === 'empty-output');
});

// ---------------------------------------------------------------- 5) 导出前置 / 脚手架

test('export：前置不足 → blocked(export-gated)，一条导出命令都不执行、无 artifacts', async () => {
  const root = tmpRoot('pl-exp');
  makeSession(root, 'e');
  writeJsonAtomic(path.join(root, 'work', 'e', 'loop', 'photos.json'), gtPhotoManifest());
  const runner = fakeRunner();
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'e', opts: {}, runner });
  const status = summarizeSession(ctx, { stage: null });
  const res = await runStage(ctx, 'export', { force: true });
  assert.equal(res.status, 'blocked');
  assert.equal(res.error.code, 'export-gated');
  assert.match(res.error.message, /没有与当前版本绑定的 validate 证据/);
  assert.equal(runner.calls.length, 0, '前置不足时不得执行任何导出命令');
  assert.equal(status.exportGate.passed, false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('export：脚手架占位骨架被单独拒绝（重建来源不是实物模型）', () => {
  const gate = evaluateExportGate({
    pose: { passed: true }, modelPresent: true, reconstruction: 'scaffold-placeholder',
    validateRun: { runId: 'v' }, diffRun: { runId: 'd' }, validation: { ok: true }, diff: { ok: true }, bindings: {},
  });
  assert.equal(gate.passed, false);
  assert.match(gate.reasons.join('；'), /scaffold-placeholder/);
});

test('scaffold：任何失败都不得写入会话模型（占位骨架也不能偷偷变成「模型」）', async () => {
  const root = tmpRoot('pl-scaf');
  const layout = makeSession(root, 'sc', { model: false });
  installGtSet(layout);
  const runner = fakeRunner({
    scaffold: { stdout: JSON.stringify({ ok: false, error: 'scaffold 参数不合法' }), exitCode: 2 },
  });
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'sc', opts: { adoptScaffold: true }, runner });
  const res = await runStage(ctx, 'scaffold', { force: true });
  assert.equal(res.status, 'failed');
  assert.equal(res.error.code, 'scaffold-failed');
  assert.equal(fs.existsSync(layout.modelFile), false, '失败时绝不允许播种 model.brick.json');
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 6) 纠正绑定

test('纠正绑定：applied → applied 回执；rejected → rejected 回执；未命中保持 open', () => {
  const reviseResult = {
    applied: [{ actionId: 'a1', op: 'replace', attribution: { nodeId: 'p070', rule: 'R1' } }],
    rejected: [{ actionId: 'a2', code: 'inventory-insufficient', detail: '库存不足', status: 'rejected' }],
    attribution: { a1: { nodeId: 'p070', rule: 'R1' }, a2: { nodeId: 'p071', rule: 'R1' } },
  };
  const out = matchCorrectionsToActions(['p070', 'p071', 'p999'], reviseResult);
  assert.deepEqual(out.receipts.map((r) => [r.correctionKey, r.status]), [['p070', 'applied'], ['p071', 'rejected']]);
  assert.deepEqual(out.unresolved, [{ correctionKey: 'p999', reason: 'no-matching-action' }]);
  assert.match(out.receipts[1].note, /inventory-insufficient/);
  // 空输入 / 空结果不产生任何伪造回执
  assert.deepEqual(matchCorrectionsToActions([], reviseResult).receipts, []);
  assert.deepEqual(matchCorrectionsToActions(['x'], {}).receipts, []);
  assert.deepEqual(matchCorrectionsToActions(['x'], {}).unresolved, [{ correctionKey: 'x', reason: 'no-matching-action' }]);
});

test('revise：没有渲染口径诊断 → blocked(no-render-diagnose)，不写模型、不产生回执', async () => {
  const root = tmpRoot('pl-rev');
  const layout = makeSession(root, 'rv');
  // 造一份 no-render 诊断（modelMeanRelWidth 全 0）
  const runDir = path.join(layout.runsDir, 'diagnose-x');
  fs.mkdirSync(runDir, { recursive: true });
  writeJsonAtomic(path.join(runDir, 'run.json'), { runId: 'diagnose-x', stage: 'diagnose', status: 'ok', startedAt: '2026-01-01T00:00:00.000Z', bindings: {} });
  writeJsonAtomic(path.join(runDir, 'diagnose.json'), {
    ok: true, prescriptions: [{ band: 1, thicknessMismatch: 0.7 }],
    layerProfile: { profile: [{ band: 1, modelMeanRelWidth: 0, thicknessMismatch: 0.7 }] },
    orthoHole: { center: { present: false } }, seamDiagnosis: {},
  });
  const before = fs.readFileSync(layout.modelFile);
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'rv', opts: { correctionKeys: ['p070'] }, revision: async () => { throw new Error('不该被调用'); } });
  const res = await runStage(ctx, 'revise', { force: true });
  assert.equal(res.status, 'blocked');
  assert.equal(res.error.code, 'no-render-diagnose');
  assert.deepEqual(fs.readFileSync(layout.modelFile), before, '模型必须逐字节不变');
  assert.equal(res.receipts, undefined);
  fs.rmSync(root, { recursive: true, force: true });
});

test('pickRenderedDiagnose：只认 modelMeanRelWidth > 0 的 ok 诊断', () => {
  const dir = tmpRoot('pl-pick');
  const mk = (id, profile) => {
    const d = path.join(dir, id);
    fs.mkdirSync(d, { recursive: true });
    writeJsonAtomic(path.join(d, 'run.json'), { runId: id, stage: 'diagnose', status: 'ok' });
    writeJsonAtomic(path.join(d, 'diagnose.json'), { layerProfile: { profile } });
  };
  mk('norender', [{ band: 1, modelMeanRelWidth: 0 }]);
  mk('render', [{ band: 1, modelMeanRelWidth: 0.9 }]);
  const { runs } = listRuns(dir);
  const picked = pickRenderedDiagnose(runs);
  assert.equal(picked.run.runId, 'render');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('revise：注入的修订实现返回 changed=0 → 阶段 ok 但状态绝不是 completed；回执只写命中的 key', async () => {
  const root = tmpRoot('pl-rev2');
  const layout = makeSession(root, 'rv2');
  installGtSet(layout);
  const probeCtx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'rv2', opts: {} });
  const runDir = path.join(layout.runsDir, 'diagnose-y');
  fs.mkdirSync(runDir, { recursive: true });
  writeJsonAtomic(path.join(runDir, 'run.json'), { runId: 'diagnose-y', stage: 'diagnose', status: 'ok', startedAt: '2026-01-01T00:00:00.000Z', bindings: currentBindings(probeCtx) });
  writeJsonAtomic(path.join(runDir, 'diagnose.json'), {
    ok: true, prescriptions: [{ band: 2, thicknessMismatch: -0.26 }],
    layerProfile: { profile: [{ band: 2, modelMeanRelWidth: 0.99, thicknessMismatch: -0.26 }] },
    orthoHole: { center: { present: false } }, seamDiagnosis: {},
  });
  const before = readJsonFile(layout.modelFile);
  const revision = async () => ({
    protocolVersion: 'photo-revise@1.0.0', status: 'rejected', changed: 0, model: before,
    applied: [], rejected: [{ actionId: 'a1', code: 'inventory-insufficient', detail: '无备件', status: 'rejected' }],
    skipped: [], attribution: { a1: { nodeId: 'p070', rule: 'R1' } },
    gate: [], stateHashBefore: 'h0', stateHashAfter: 'h0', inventoryDigestBefore: 'i0', inventoryDigestAfter: 'i0',
  });
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'rv2', opts: { correctionKeys: ['p070', 'p999'] }, revision });
  const res = await runStage(ctx, 'revise', { force: true });
  assert.equal(res.status, 'ok');
  assert.equal(res.revise.changed, 0);
  assert.deepEqual(res.receipts.map((r) => [r.correctionKey, r.status]), [['p070', 'rejected']]);
  assert.deepEqual(res.unresolved.map((u) => u.correctionKey), ['p999']);
  assert.deepEqual(readJsonFile(layout.modelFile), before, 'changed=0 不得改写模型');
  const status = summarizeSession(ctx, { stage: 'revise' });
  assert.notEqual(status.loopState, 'completed');
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 7) 状态汇总

test('summarizeSession：写 status.json v2，含五值结论、派生的下一步与绑定值', () => {
  const root = tmpRoot('pl-stat');
  const layout = makeSession(root, 'st');
  installGtSet(layout);
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'st', opts: {} });
  const status = summarizeSession(ctx, { stage: 'inspect' });
  assert.equal(status.schemaVersion, '2');
  assert.equal(status.writtenBy, 'photo-loop');
  assert.equal(status.stage, 'inspect');
  assert.ok(LOOP_STATES.includes(status.loopState));
  assert.equal(status.loopState, 'pending-confirmation', '有模型 + 机位齐但没跑 validate/diff → 待确认');
  assert.ok(Array.isArray(status.nextActions) && status.nextActions.length > 0);
  assert.equal(status.model.present, true);
  assert.equal(typeof status.model.sha256, 'string');
  assert.equal(status.photos.count, 4);
  const ondisk = readJsonFile(layout.statusFile);
  assert.equal(ondisk.loopState, status.loopState);
  assert.equal(ondisk.schemaVersion, '2');
  // 服务端 statusInfo 能读出 stage 并判 stale
  const store = createSessionStore({ root, sessionId: 'st', log: quietLog });
  const info = store.statusInfo();
  assert.equal(info.stage, 'inspect');
  assert.equal(info.stale, false);
  assert.equal(info.parseOk, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('summarizeSession：照片哈希漂移 → evidence-missing 且点名文件', () => {
  const root = tmpRoot('pl-drift');
  const layout = makeSession(root, 'dr');
  const set = gtPhotoManifest();
  writeJsonAtomic(layout.manifestFile, set);
  const src = path.join(ROOT, 'examples/lantern-photos-gt');
  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(layout.photosDir, f));
  // 改一张照片的字节（内容漂移但文件名/清单不变）
  fs.writeFileSync(path.join(layout.photosDir, set.photos[0].file), Buffer.from([0xff, 0xd8, 0xff, 0x00]));
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'dr', opts: {} });
  const status = summarizeSession(ctx, { stage: 'inspect' });
  assert.equal(status.loopState, 'evidence-missing');
  assert.ok(status.evidence.drift.length >= 1);
  assert.match(status.loopState === 'evidence-missing' ? status.loopReasons.join('；') : '', /照片哈希漂移/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('summarizeSession：模型缺失 → evidence-missing（不把「没有模型」写成验证失败）', () => {
  const root = tmpRoot('pl-nomodel');
  const layout = makeSession(root, 'nm', { model: false });
  installGtSet(layout);
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'nm', opts: {} });
  const status = summarizeSession(ctx, { stage: null });
  assert.equal(status.loopState, 'evidence-missing');
  assert.match(status.loopReasons.join('；'), /缺少会话模型/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('runLoop：validate 有 error 时阶段仍 ok（命令跑完），但循环结论必须是 validation-failed', async () => {
  const root = tmpRoot('pl-loop');
  const layout = makeSession(root, 'lp');
  installGtSet(layout);
  const runner = fakeRunner({ validate: { stdout: JSON.stringify({ ok: false, errors: [{ code: 'floating' }], warnings: [] }), exitCode: 1 } });
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'lp', opts: {}, runner });
  const out = await runLoop(ctx, ['validate'], { force: true });
  assert.equal(out.stoppedAt, null, '阶段本身返回 ok（命令跑完了），失败由 evaluation 表达');
  assert.equal(out.status.loopState, 'validation-failed');
  assert.match(out.status.loopReasons.join('；'), /validate 有 1 个 error/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('runLoop：阶段 failed/blocked 时立即停止，后续阶段不执行、结论不再是 completed', async () => {
  const root = tmpRoot('pl-loop2');
  const layout = makeSession(root, 'lp2', { model: false });
  installGtSet(layout);
  const runner = fakeRunner();
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'lp2', opts: {}, runner });
  const out = await runLoop(ctx, ['validate', 'diagnose', 'diff'], { force: true });
  assert.equal(out.stoppedAt, 'validate');
  assert.deepEqual(out.stages.map((s) => s.stage), ['validate']);
  assert.equal(out.stages[0].status, 'blocked');
  assert.notEqual(out.status.loopState, 'completed');
  assert.equal(out.status.loopState, 'evidence-missing');
  assert.equal(runner.calls.length, 0, '模型缺失时不应执行任何命令');
  fs.rmSync(root, { recursive: true, force: true });
});

test('runLoop：revise 在 all 里是可选阶段——它 blocked 不阻断主链', async () => {
  const root = tmpRoot('pl-loop3');
  const layout = makeSession(root, 'lp3');
  installGtSet(layout);
  const runner = fakeRunner({ validate: { stdout: JSON.stringify(VALIDATE_CLEAN), exitCode: 0 } });
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'lp3', opts: {}, runner, revision: null });
  const out = await runLoop(ctx, ['validate', 'revise'], { force: true });
  // revise 没有渲染诊断 → blocked(no-render-diagnose)；它是可选阶段，不得让循环 stopsAt=revise。
  assert.deepEqual(out.stages.map((s) => [s.stage, s.status]), [['validate', 'ok'], ['revise', 'blocked']]);
  assert.equal(out.stoppedAt, null, 'revise 受阻不得中断主链');
  assert.notEqual(out.status.loopState, 'completed');
  fs.rmSync(root, { recursive: true, force: true });
});

test('CLI 参数解析：help/缺会话/数值校验/--spare 文件/--export-kinds', () => {
  assert.equal(parseArgs(['--help']).help, true);
  assert.match(USAGE, /photo-loop\.mjs <会话id>/);
  const p = parseArgs(['s1', 'inspect,validate', '--init', '--render', '--min-valid-photos', '2', '--export-kinds', 'viewer,ldraw', '--corrections', 'a,b']);
  assert.equal(p.sessionId, 's1');
  assert.equal(p.stages, 'inspect,validate');
  assert.equal(p.init, true);
  assert.equal(p.render, true);
  assert.equal(p.minValidPhotos, 2);
  assert.deepEqual(p.exportKinds, ['viewer', 'ldraw']);
  assert.deepEqual(p.correctionKeys, ['a', 'b']);
  assert.throws(() => parseArgs(['s1', 'inspect', '--min-valid-photos', 'x']), (err) => err.code === 'invalid-number');
  const dir = tmpRoot('pl-spare');
  const spareFile = path.join(dir, 'spare.json');
  fs.writeFileSync(spareFile, JSON.stringify([{ part: '3710', color: 31, qty: 3 }]));
  assert.deepEqual(parseArgs(['s1', 'revise', `--spare`, `@${spareFile}`]).spare, [{ part: '3710', color: 31, qty: 3 }]);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 8) 任务执行器

test('任务执行器：8 个固定 kind，全部映射到阶段；未知 kind 不在其中', async () => {
  const ex = createPhotoLoopExecutors();
  assert.deepEqual(Object.keys(ex).sort(), Object.values(TASK_KINDS).length ? Object.keys(TASK_KINDS).sort() : []);
  // 第 8 个 kind `photo-optimize` 是 PRD S09/S10 的显式优化入口（会话内可启动/取消/恢复）。
  // 它映射到 `optimize` 而不是第七个阶段：optimize 自己反复跑 validate/diagnose/diff，
  // 不在 STAGE_ORDER 里，因此 `all` 的单次语义不受影响（见同文件的 STAGE_ORDER 断言）。
  assert.deepEqual(Object.keys(ex).sort(), [
    'photo-diagnose', 'photo-diff', 'photo-export', 'photo-inspect', 'photo-optimize', 'photo-revise', 'photo-scaffold', 'photo-validate',
  ]);
  assert.equal(typeof ex['photo-validate'], 'function');
  assert.equal(typeof ex['photo-optimize'], 'function');
  assert.equal(ex.shell, undefined, '不得注册任意命令 kind');
});

test('任务执行器：version 漂移 → stale-input（不执行阶段、不写 run）', async () => {
  const root = tmpRoot('pl-exec');
  const layout = makeSession(root, 'x1');
  installGtSet(layout);
  const store = createSessionStore({ root, sessionId: 'x1', log: quietLog });
  const staleStore = {
    getVersions: () => ({ model: { n: 1, sha: 'different', present: true, parseOk: true }, photos: { version: 1, hash: 'other', count: 4 } }),
    paths: store.paths,
    sessionId: store.sessionId,
  };
  let ran = false;
  const ctx = {
    task: { id: 'task-1', inputVersion: { modelSha: 'expected', photoHash: 'expected-photo' }, params: {}, correctionKeys: [] },
    sessionId: 'x1', paths: layout.paths, store: staleStore, params: {}, correctionKeys: [],
    log: () => {},
  };
  await assert.rejects(
    () => runStageTask(ctx, 'validate', { runner: async () => { ran = true; return { exitCode: 0, stdout: '{}' }; } }),
    (err) => err.code === 'stale-input',
  );
  assert.equal(ran, false, '版本漂移时不得执行阶段命令');
  fs.rmSync(root, { recursive: true, force: true });
});

test('任务执行器：版本一致 → 跑阶段、返回 artifacts（会话目录内相对路径）与 corrections', async () => {
  const root = tmpRoot('pl-exec2');
  const layout = makeSession(root, 'x2');
  installGtSet(layout);
  const store = createSessionStore({ root, sessionId: 'x2', log: quietLog });
  const v = store.getVersions();
  // validate 走真实 CLI（单件模型 0E/0W，约 0.9s）
  const ctx = {
    task: {
      id: 'task-2',
      inputVersion: { modelSha: v.model.sha, photoHash: v.photos.hash, modelN: v.model.n, photoVersion: v.photos.version },
      params: {}, correctionKeys: [],
    },
    sessionId: 'x2', paths: layout.paths, store, params: {}, correctionKeys: [],
    log: () => {},
  };
  const res = await runStageTask(ctx, 'validate');
  assert.equal(res.ok, true);
  assert.equal(res.stage, 'validate');
  assert.equal(res.stageStatus, 'ok');
  assert.equal(res.evaluation.ok, true);
  assert.ok(res.artifacts.length >= 1);
  for (const a of res.artifacts) {
    assert.equal(path.isAbsolute(a.file), false, '产物必须是会话目录内相对路径');
    assert.equal(fs.existsSync(path.join(layout.sessionDir, a.file)), true);
  }
  assert.deepEqual(res.corrections, []);
  // status.json 被刷新（服务端读它）
  assert.equal(readJsonFile(layout.statusFile).stage, 'validate');
  fs.rmSync(root, { recursive: true, force: true });
});

test('任务执行器：阶段失败 → 抛错（任务落 failed），不返回伪造 artifacts', async () => {
  const root = tmpRoot('pl-exec3');
  const layout = makeSession(root, 'x3', { model: false });
  installGtSet(layout);
  const store = createSessionStore({ root, sessionId: 'x3', log: quietLog });
  const v = store.getVersions();
  const ctx = {
    task: { id: 'task-3', inputVersion: { modelSha: v.model.sha, photoHash: v.photos.hash }, params: {}, correctionKeys: [] },
    sessionId: 'x3', paths: layout.paths, store, params: {}, correctionKeys: [],
    log: () => {},
  };
  await assert.rejects(() => runStageTask(ctx, 'validate'), (err) => err.code === 'model-missing');
  fs.rmSync(root, { recursive: true, force: true });
});

test('resolveLoopPaths：非法会话 id 抛错；workRoot 与仓库根解耦', () => {
  assert.throws(() => resolveLoopPaths({ sessionId: '../x' }), (err) => err.code === 'invalid-session');
  const root = tmpRoot('pl-paths');
  const l = resolveLoopPaths({ repoRoot: ROOT, workRoot: root, sessionId: 'abc' });
  assert.equal(l.sessionDir, path.join(root, 'work', 'abc'));
  assert.equal(l.modelFile, path.join(root, 'work', 'abc', 'model.brick.json'));
  assert.equal(l.loopDir, path.join(root, 'work', 'abc', 'loop'));
  assert.equal(l.paths.sessionDirRelative, path.relative(ROOT, l.sessionDir).split(path.sep).join('/'));
  fs.rmSync(root, { recursive: true, force: true });
});

test('导入无副作用：在空目录 import 两个模块不建文件、不退出、不 listen', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pl-import-'));
  const script = `
    const m = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'tools/photo-loop.mjs')).href)});
    const e = await import(${JSON.stringify(pathToFileURL(path.join(ROOT, 'tools/photo-loop-executors.mjs')).href)});
    process.stdout.write(JSON.stringify({
      loop: typeof m.runCli, exec: e.describeExecutors().length,
      stages: m.STAGE_ORDER, kinds: Object.keys(m.TASK_KINDS).length,
    }));
  `;
  try {
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: tmp, encoding: 'utf8', timeout: 30000 });
    assert.equal(out.status, 0, `导入应正常退出：${out.stderr}`);
    const payload = JSON.parse(out.stdout.trim());
    assert.equal(payload.loop, 'function');
    // 8 = 原 7 个阶段 kind + `photo-optimize`（S09/S10 的优化入口）。
    assert.equal(payload.exec, 8);
    assert.deepEqual(payload.stages, [...STAGE_ORDER]);
    assert.equal(payload.kinds, 8);
    assert.deepEqual(fs.readdirSync(tmp), [], '导入不得在 cwd 建任何文件/目录');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
