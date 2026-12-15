// Part F1 门禁接入 photo-loop（Track B / Task B2.5）定向测试。
//
// 覆盖口径（计划 §8 Task B2.5 的 Acceptance）：
//   1) diagnose 阶段：**没有真值绑定**时明确写 `partF1: null`——不得冒充 `0`，更不得冒充 `ok: true`；
//   2) diagnose 阶段：有真值 + 上界夹具时写出 `{ partOnlyF1, partColorF1, connF1, gate }`；
//   3) diagnose 阶段：有真值但缺上界时，`gate` 按 `evaluatePartF1Gate` 口径如实 `ok:false, code:'ceiling-missing'`；
//   4) `evaluateExportGate`：`partF1.ok === false`（兼容直接 verdict 与 `{ gate: {...} }` 两种形状）拒绝导出，
//      理由含 `part-f1-low` 与具体原因码，并给出机器可审计的 `checks`；
//   5) `partF1.ok === true` / `partF1 === null` / 未传 时判定逻辑与旧行为逐字一致；
//   6) `LOOP_STATES` / `STAGE_ORDER` / `STRUCTURAL_CODES` 逐字不变（冻结枚举不得为本功能改动）。
//
// 不跑慢路径：convert-diagnose 由假 runner 提供产物，不真的起 CLI、不打 diff、不渲染。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  LOOP_STATES, STAGE_ORDER, STRUCTURAL_CODES, createLoopContext, runStage, summarizeSession,
} from '../tools/photo-loop.mjs';
import { evaluateExportGate } from '../tools/photo-loop/gates.mjs';
import { expectedPartF1Binding, readRunPartF1 } from '../tools/photo-loop/protocol.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quietLog = { log() {}, warn() {}, error() {} };

// ---------------------------------------------------------------- 夹具

function tmpRoot(tag = 'pf1') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `bk-${tag}-`));
}

const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

/** 最小但合法、且能进入 `evaluateAgainstGroundTruth` 的模型（两块 2×4 砖叠放）。 */
function sessionModel() {
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'part-f1-fixture', front: '+z' },
    parts: [
      { id: 'p1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 },
      { id: 'p2', part: '3001', color: 4, at: [0, 1, 0], rot: 0, up: '+y', snot: 0, step: 1 },
    ],
    steps: [{ index: 1, parts: ['p1', 'p2'] }],
  };
}

/** 与产物完全不同的真值（零件身份 F1 = 0），用来验证「低于门槛 → 拒绝导出」。 */
function mismatchedTruthModel() {
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'part-f1-truth', front: '+z' },
    parts: [
      { id: 't1', part: '3004', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 },
      { id: 't2', part: '3004', color: 0, at: [0, 1, 0], rot: 0, up: '+y', snot: 0, step: 1 },
    ],
    steps: [{ index: 1, parts: ['t1', 't2'] }],
  };
}

/** GT 4 张真照片 + 清单：只有两者同时到位，sha256 对账 / 机位标定才不是假通过。 */
function installGtSet(layout) {
  const src = path.join(ROOT, 'examples', 'lantern-photos-gt');
  for (const f of fs.readdirSync(src)) fs.copyFileSync(path.join(src, f), path.join(layout.photosDir, f));
  fs.copyFileSync(path.join(ROOT, 'examples', 'lantern.photos.gt.json'), layout.manifestFile);
  return layout;
}

/**
 * 建会话目录：`work/<id>/{photos,model.brick.json,loop/photos.json}`。
 * `truth` / `ceilings` 可选落盘到会话目录外/内的临时路径，并返回其绝对路径。
 */
function makeSession(root, sessionId, { model = true, truth = null, ceilings = null } = {}) {
  const sessionDir = path.join(root, 'work', sessionId);
  const photosDir = path.join(sessionDir, 'photos');
  const loopDir = path.join(sessionDir, 'loop');
  const modelFile = path.join(sessionDir, 'model.brick.json');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.mkdirSync(loopDir, { recursive: true });
  if (model) fs.writeFileSync(modelFile, `${JSON.stringify(sessionModel(), null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(loopDir, 'photos.json'), `${JSON.stringify({
    photos: [{ id: 'ref_front', file: 'front.jpg', kind: 'exterior', azimuth: 0, elevation: 5, roll: 0 }],
  }, null, 2)}\n`, 'utf8');
  const out = { sessionDir, photosDir, loopDir, modelFile, manifestFile: path.join(loopDir, 'photos.json') };
  if (truth) {
    const truthFile = path.join(root, 'truth', `${sessionId}.truth.brick.json`);
    fs.mkdirSync(path.dirname(truthFile), { recursive: true });
    fs.writeFileSync(truthFile, `${JSON.stringify(truth, null, 2)}\n`, 'utf8');
    out.truthFile = truthFile;
  }
  if (ceilings) {
    const ceilingsFile = path.join(root, 'fixtures', `${sessionId}.ceilings.json`);
    fs.mkdirSync(path.dirname(ceilingsFile), { recursive: true });
    fs.writeFileSync(ceilingsFile, `${JSON.stringify(ceilings, null, 2)}\n`, 'utf8');
    out.ceilingsFile = ceilingsFile;
  }
  return out;
}

/** 假 runner：convert-diagnose 自己把产物写到 `params.out`，不真的起 CLI。 */
function fakeRunner({ diagnose = {} } = {}) {
  const calls = [];
  const fn = async (name, params, opts = {}) => {
    calls.push({ name, params, opts });
    const base = { name, file: 'node', args: [], ms: 1, timedOut: false, exitCode: 0, stdout: '', stderr: '', logFile: null };
    if (name === 'convert-diagnose') {
      fs.writeFileSync(params.out, `${JSON.stringify({
        ok: true,
        solvedDimensions: { xStuds: 2, zStuds: 4, yPlates: 6 },
        layerProfile: { profile: [] },
        prescriptions: diagnose.prescriptions ?? [],
        orthoHole: { center: { present: false } },
        seamDiagnosis: { hasDetachedCantilevers: false, hasVerticalThroughSeams: false },
        ...diagnose,
      }, null, 2)}\n`, 'utf8');
    }
    return base;
  };
  fn.calls = calls;
  return fn;
}

// ---------------------------------------------------------------- 1) diagnose：无真值绑定

test('diagnose：没有真值绑定时明确写 partF1: null（绝不冒充 0 或 ok:true）', async () => {
  const root = tmpRoot('pf1-none');
  const layout = makeSession(root, 'none');
  const runner = fakeRunner();
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'none', opts: {}, runner, log: quietLog });
  const res = await runStage(ctx, 'diagnose', { force: true });
  assert.equal(res.status, 'ok');

  // ① 阶段返回的 run 摘要
  assert.ok('partF1' in res.summary.diagnose, 'run 摘要必须显式带 partF1 字段（缺失也要写成 null）');
  assert.equal(res.summary.diagnose.partF1, null, '没有真值不得冒充零件级结论');

  // ② run.json（旧记录兼容口径：缺字段读作 null）
  const runJson = readJson(path.join(layout.sessionDir, 'runs', res.runId, 'run.json'));
  assert.equal(runJson.summary.diagnose.partF1, null);
  assert.equal(readRunPartF1(runJson), null, '旧/空 run 读作 null，不推断为 0');

  // ③ diagnose 产物（阶段摘要 + 诊断本体上的旁挂字段）
  const product = readJson(path.join(layout.sessionDir, 'runs', res.runId, 'diagnose.summary.json'));
  assert.equal(product.partF1, null);
  const diagJson = readJson(path.join(layout.sessionDir, 'runs', res.runId, 'diagnose.json'));
  assert.equal(diagJson.partF1, null, '诊断本体也必须显式写 null，而不是缺字段');

  // ④ 运行摘要（status.json）
  const status = summarizeSession(ctx, { stage: 'diagnose' });
  assert.equal(status.partF1, null);
  assert.equal(status.exportGate.checks.partF1.present, false, '没有零件级结论时 checks 必须说明「未评测」而非「通过」');
  assert.equal(status.exportGate.checks.partF1.ok, null);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 2) diagnose：有真值 + 上界

test('diagnose：有真值 + 上界夹具时写出 { partOnlyF1, partColorF1, connF1, gate }', async () => {
  const root = tmpRoot('pf1-ok');
  const ceilings = {
    schema: 'brickkit-part-f1-ceilings/1',
    models: {
      fixture: { truth: 'placeholder', tier: 'B2', partOnlyMax: 1, partColorMax: 1, connMax: 1 },
    },
  };
  const layout = makeSession(root, 'ok', { truth: sessionModel(), ceilings });
  // 夹具按真值路径匹配：写进夹具后重新落盘（makeSession 只写了占位 truth 字符串）
  const fixture = readJson(layout.ceilingsFile);
  fixture.models.fixture.truth = layout.truthFile.split(path.sep).join('/');
  fs.writeFileSync(layout.ceilingsFile, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');

  const ctx = createLoopContext({
    repoRoot: ROOT, workRoot: root, sessionId: 'ok', log: quietLog,
    runner: fakeRunner(),
    opts: { truth: layout.truthFile, ceilings: layout.ceilingsFile },
  });
  const res = await runStage(ctx, 'diagnose', { force: true });
  assert.equal(res.status, 'ok');
  const partF1 = res.summary.diagnose.partF1;
  assert.ok(partF1 && typeof partF1 === 'object', '有真值时必须写出零件级结论');
  assert.equal(partF1.partOnlyF1, 1);
  assert.equal(partF1.partColorF1, 1);
  assert.equal(partF1.connF1, 1);
  assert.equal(partF1.gate.ok, true);
  assert.equal(partF1.gate.code, null);
  // 上界与门槛必须可审计（不是只有一个布尔）
  assert.equal(partF1.gate.required.partOnlyMin, 0.4);
  // binding.truth 的记录口径是「相对 repoRoot 的 posix 字符串」；跨盘时 Node 的
  // path.relative 返回绝对路径，这是平台语义，不是绑定契约变更。用 path.resolve
  // 重新核对实际文件身份，避免只靠当前机器是否跨盘来决定断言。
  const expectedTruth = path.relative(ROOT, layout.truthFile).split(path.sep).join('/');
  assert.equal(partF1.binding.truth, expectedTruth);
  assert.equal(partF1.binding.truth.includes('\\'), false, 'binding.truth 必须用正斜线');
  assert.equal(path.resolve(ROOT, partF1.binding.truth), layout.truthFile, '归一化路径必须指回同一真值文件');

  const status = summarizeSession(ctx, { stage: 'diagnose' });
  assert.equal(status.partF1.gate.ok, true);
  assert.equal(status.exportGate.checks.partF1.present, true);
  assert.equal(status.exportGate.checks.partF1.ok, true);

  // 旧 run.json 兼容：没有 partF1 字段的 diagnose run 读作 null
  assert.equal(readRunPartF1({ summary: { diagnose: { generatedAt: 'x' } } }), null);
  assert.equal(readRunPartF1({}), null);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 2.5) 同根同盘绑定回归（不靠本机偶然跨盘）

test('expectedPartF1Binding：同根同盘的真值路径归一为相对 posix 且可解析回同一文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-pf1-paths-'));
  const repoRoot = path.join(root, 'repo');
  fs.mkdirSync(repoRoot, { recursive: true });
  const outside = path.join(root, 'outside.truth.json');
  const inside = path.join(repoRoot, 'inside.truth.json');
  fs.writeFileSync(outside, '{}', 'utf8');
  fs.writeFileSync(inside, '{}', 'utf8');

  const absBinding = expectedPartF1Binding({ repoRoot, opts: { truth: outside } });
  const expectedAbs = path.relative(repoRoot, outside).split(path.sep).join('/');
  assert.equal(absBinding.truth, expectedAbs);
  assert.equal(path.isAbsolute(absBinding.truth), false, '同根同盘应记录相对路径');
  assert.equal(absBinding.truth.includes('\\'), false, '必须使用正斜线');
  assert.equal(path.resolve(repoRoot, absBinding.truth), outside);
  assert.equal(absBinding.truthFile, outside, '真实读取路径仍是绝对路径');

  const relInput = path.relative(repoRoot, inside);
  const relBinding = expectedPartF1Binding({ repoRoot, opts: { truth: relInput } });
  const expectedRel = path.relative(repoRoot, inside).split(path.sep).join('/');
  assert.equal(relBinding.truth, expectedRel);
  assert.equal(relBinding.truth.includes('\\'), false);
  assert.equal(path.resolve(repoRoot, relBinding.truth), inside);
  assert.equal(relBinding.truthFile, inside);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 3) diagnose：有真值但缺上界

test('diagnose：有真值但缺上界时 gate 如实 ok:false / code:ceiling-missing', async () => {
  const root = tmpRoot('pf1-noc');
  const layout = makeSession(root, 'noc', { truth: sessionModel() });
  const ctx = createLoopContext({
    repoRoot: ROOT, workRoot: root, sessionId: 'noc', log: quietLog,
    runner: fakeRunner(),
    opts: { truth: layout.truthFile },
  });
  const res = await runStage(ctx, 'diagnose', { force: true });
  assert.equal(res.status, 'ok');
  const partF1 = res.summary.diagnose.partF1;
  assert.ok(partF1, '有真值就必须给出结论（哪怕是失败结论）');
  assert.equal(partF1.partOnlyF1, 1, '观测值如实记录');
  assert.equal(partF1.gate.ok, false);
  assert.equal(partF1.gate.code, 'ceiling-missing');
  assert.match(partF1.gate.reasons.join('；'), /缺少可达上界/);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 4) exportGate：拒绝导出

test('exportGate：partF1.ok === false 时拒绝导出，理由含 part-f1-low 与具体原因码', () => {
  const base = {
    pose: { passed: true }, modelPresent: true, reconstruction: null,
    validateRun: { runId: 'v1' }, diffRun: { runId: 'd1' },
    validation: { ok: true }, diff: { ok: true },
    bindings: { modelSha: 'a'.repeat(64), photoHash: 'b'.repeat(64) },
  };
  assert.equal(evaluateExportGate(base).passed, true, '不传 partF1 时旧行为逐字不变');

  // 形状一：直接 verdict
  const direct = evaluateExportGate({ ...base, partF1: { ok: false, code: 'part-only-low', reasons: ['Part-only F1 0.2 < 门槛 0.4'] } });
  assert.equal(direct.passed, false);
  const joined = direct.reasons.join('；');
  assert.match(joined, /part-f1-low/);
  assert.match(joined, /part-only-low/);
  assert.match(joined, /Part-only F1 0\.2/);
  assert.equal(direct.checks.partF1.present, true);
  assert.equal(direct.checks.partF1.ok, false);
  assert.equal(direct.checks.partF1.code, 'part-only-low');
  assert.ok(direct.checks.partF1.reasons.length >= 1, 'checks 必须保留具体原因便于机器审计');

  // 形状二：{ gate: verdict }
  const nested = evaluateExportGate({
    ...base,
    partF1: { partOnlyF1: 0.31, partColorF1: 0.02, connF1: 0.9, gate: { ok: false, code: 'ceiling-missing', reasons: ['缺少可达上界'] } },
  });
  assert.equal(nested.passed, false);
  assert.match(nested.reasons.join('；'), /part-f1-low/);
  assert.match(nested.reasons.join('；'), /ceiling-missing/);
  assert.equal(nested.checks.partF1.code, 'ceiling-missing');

  // regression 也照样点名
  const regressed = evaluateExportGate({ ...base, partF1: { ok: false, code: 'regression', reasons: ['Part-only F1 从 0.8 回落到 0.6'] } });
  assert.equal(regressed.passed, false);
  assert.match(regressed.reasons.join('；'), /part-f1-low/);
  assert.match(regressed.reasons.join('；'), /regression/);

  // ok 不是布尔（不可判）时 fail-closed，不得当通过
  const unverified = evaluateExportGate({ ...base, partF1: { code: 'part-only-low', reasons: ['缺少 ok 字段'] } });
  assert.equal(unverified.passed, false);
  assert.match(unverified.reasons.join('；'), /part-f1-low/);
});

test('exportGate：partF1.ok === true / partF1 === null 时按原逻辑判定', () => {
  const base = {
    pose: { passed: true }, modelPresent: true, reconstruction: null,
    validateRun: { runId: 'v1' }, diffRun: { runId: 'd1' },
    validation: { ok: true }, diff: { ok: true },
    bindings: { modelSha: 'a'.repeat(64), photoHash: 'b'.repeat(64) },
  };
  const passedPartF1 = evaluateExportGate({ ...base, partF1: { partOnlyF1: 0.9, partColorF1: 0.5, connF1: 0.8, gate: { ok: true, code: null, reasons: [] } } });
  assert.equal(passedPartF1.passed, true);
  assert.equal(passedPartF1.checks.partF1.ok, true);
  assert.equal(passedPartF1.reasons.length, 0);

  assert.equal(evaluateExportGate({ ...base, partF1: null }).passed, true);
  assert.equal(evaluateExportGate({ ...base, partF1: undefined }).passed, true);

  // 原有阻断项不受影响（同时传 partF1 ok:true 也不得把缺模型洗成通过）
  const broken = evaluateExportGate({ ...base, modelPresent: false, partF1: { ok: true } });
  assert.equal(broken.passed, false);
  assert.match(broken.reasons.join('；'), /缺少会话模型/);
});

test('exportGate：part F1 未通过时 stageExport 被拦（理由可读，且不产出文件）', async () => {
  const root = tmpRoot('pf1-exp');
  const layout = makeSession(root, 'exp', { truth: mismatchedTruthModel() });
  writeCeilings(layout, { partOnlyMax: 1, partColorMax: 1, connMax: 1 });
  const ctx = createLoopContext({
    repoRoot: ROOT, workRoot: root, sessionId: 'exp', log: quietLog,
    runner: fakeRunner(),
    opts: { truth: layout.truthFile, ceilings: layout.ceilingsFile },
  });
  const diag = await runStage(ctx, 'diagnose', { force: true });
  assert.equal(diag.summary.diagnose.partF1.gate.ok, false, '零件全错必须给出失败结论');
  const res = await runStage(ctx, 'export', { force: true });
  assert.equal(res.status, 'blocked');
  assert.equal(res.error.code, 'export-gated');
  assert.match(res.error.message, /part-f1-low/);
  assert.equal(fs.existsSync(path.join(layout.sessionDir, 'exports', 'viewer.html')), false);
  fs.rmSync(root, { recursive: true, force: true });
});

/** 给会话写一份上界夹具（按真值路径匹配），并回填 path 到 layout。 */
function writeCeilings(layout, caps) {
  const file = path.join(layout.sessionDir, 'loop', 'part-f1-ceilings.json');
  fs.writeFileSync(file, `${JSON.stringify({
    schema: 'brickkit-part-f1-ceilings/1',
    models: { fixture: { tier: 'B2', truth: (layout.truthFile || '').split(path.sep).join('/'), ...caps } },
  }, null, 2)}\n`, 'utf8');
  layout.ceilingsFile = file;
  return file;
}

test('diagnose：分组式配置 partF1:{truth,ceilings} 同样被识别（不是只有扁平 opts）', async () => {
  const root = tmpRoot('pf1-nested');
  const layout = makeSession(root, 'nested', { truth: sessionModel() });
  writeCeilings(layout, { partOnlyMax: 1, partColorMax: 1, connMax: 1 });
  const ctx = createLoopContext({
    repoRoot: ROOT, workRoot: root, sessionId: 'nested', log: quietLog,
    runner: fakeRunner(),
    opts: { partF1: { truth: layout.truthFile, ceilings: layout.ceilingsFile } },
  });
  const res = await runStage(ctx, 'diagnose', { force: true });
  assert.equal(res.status, 'ok');
  assert.equal(res.summary.diagnose.partF1.gate.ok, true);
  assert.equal(res.summary.diagnose.partF1.binding.ceilingsMatched, true);
  fs.rmSync(root, { recursive: true, force: true });
});

test('零件级证据过期：换了真值绑定但命中旧 diagnose 复用时，不拿旧结论作证（并给 --force 重跑动作）', async () => {
  const root = tmpRoot('pf1-stale');
  const layout = makeSession(root, 'stale', { truth: sessionModel() });
  installGtSet(layout);
  writeCeilings(layout, { partOnlyMax: 1, partColorMax: 1, connMax: 1 });
  // 真实 inspect：产出与当前清单/模型绑定的 check.json，否则证据缺失会盖住「待确认」状态
  const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'stale', log: quietLog });
  const inspected = await runStage(ctx, 'inspect', { force: true });
  assert.equal(inspected.status, 'ok', JSON.stringify(inspected.error));

  // 带真值绑定跑一次 diagnose（convert-diagnose 用假 runner）
  const ctxDiag = createLoopContext({
    repoRoot: ROOT, workRoot: root, sessionId: 'stale', log: quietLog,
    runner: fakeRunner(),
    opts: { truth: layout.truthFile, ceilings: layout.ceilingsFile },
  });
  const res = await runStage(ctxDiag, 'diagnose', { force: true });
  assert.equal(res.summary.diagnose.partF1.gate.ok, true);

  // 同一个会话换成“另一份真值”（模型与清单未变，诊断 run 会被复用）
  const otherTruth = path.join(root, 'truth', 'other.brick.json');
  fs.writeFileSync(otherTruth, `${JSON.stringify(mismatchedTruthModel(), null, 2)}\n`, 'utf8');
  const ctx2 = createLoopContext({
    repoRoot: ROOT, workRoot: root, sessionId: 'stale', log: quietLog,
    runner: fakeRunner(),
    opts: { truth: otherTruth, ceilings: layout.ceilingsFile },
  });
  const status = summarizeSession(ctx2, { stage: 'diagnose' });
  assert.equal(status.partF1, null, '旧绑定下的零件级结论不得给新绑定作证');
  assert.equal(status.partF1Reason, 'part-f1-binding-stale');
  assert.equal(status.loopState, 'pending-confirmation');
  assert.match(status.nextActions.join('；'), /--force 重跑 diagnose/);
  fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------- 6) 冻结枚举逐字不变

test('冻结枚举逐字不变：LOOP_STATES 五值 / STAGE_ORDER 七阶段 / STRUCTURAL_CODES 顺序', () => {
  assert.deepEqual([...LOOP_STATES], ['pose-unknown', 'evidence-missing', 'pending-confirmation', 'validation-failed', 'completed']);
  assert.equal(LOOP_STATES.length, 5);
  assert.deepEqual([...STAGE_ORDER], ['inspect', 'scaffold', 'validate', 'diagnose', 'diff', 'revise', 'export']);
  assert.equal(STAGE_ORDER.length, 7);
  assert.deepEqual([...STRUCTURAL_CODES], [
    'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
    'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
  ]);
});
