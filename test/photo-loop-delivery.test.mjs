// 交付门禁与生产导出路径回归（独立复核 B1–B5 + 产品完整性决策）。
//
// 覆盖：
//   B1 生产导出路径必须携带照片证据（旧实现 stageExport 漏传 evidence → 清单 sha 漂移仍导出）
//   B3 diff 证据必须绑定清单内容（只改 roll/az 不改照片字节 → 旧证据必须失效）
//   B5 delivery 判定：complete:false → nonFormal；complete:true → formal；exportGate=false → nonFormal
//   产品决策：GT4（4/14）只能草稿；不按 model id / 文件名豁免
//
// 全部临时 root + 真实 store/loop 上下文；不跑 diff、不启浏览器。

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createSessionStore } from '../src/core/session-store.js';
import {
  collectPhotoEvidence, createLoopContext, currentBindings, deriveLoopState, evaluateDeliveryGate, evaluateExportGate,
  listRuns, manifestDigestOf, mechanismsDigestOf, runStage, summarizeSession, writeJsonAtomic,
} from '../tools/photo-loop.mjs';
// `readBoundScale` 只经子模块导出：`tools/photo-loop.mjs` 的导出符号数被 M4 预算精确钉死（73），
// 不为了一个测试内省函数去动那个门面。
import { readBoundScale } from '../tools/photo-loop/gates.mjs';
import { calibFingerprint, readCalibCache, writeCalibCache } from '../tools/photo-loop-calib-cache.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quietLog = { log() {}, warn() {}, error() {} };
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const sha256Of = (b) => crypto.createHash('sha256').update(b).digest('hex');

const CALIB_ENGINE_FILES = ['src/core/diff.js', 'src/ldraw/loader.mjs'];
const CALIB_CATALOG_FILES = ['catalog/parts.json', 'catalog/parts-ldraw.json', 'catalog/ldraw/manifest.json'];

function tmpRoot(tag = 'deliv') { return fs.mkdtempSync(path.join(os.tmpdir(), `bk-${tag}-`)); }

/** 会话模型：两块 2×2 板（与 photo-loop-recovery 同款最小模型）。 */
function sessionModel() {
  return {
    format: 'brickbuild', version: '0.2', meta: { name: 'fixture', front: '+z' },
    parts: [
      { id: 'base', part: '3958', color: 15, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 },
      { id: 'p070', part: '3020', color: 15, at: [0, 1, 0], rot: 0, up: '+y', snot: 0, step: 2 },
    ],
    steps: [{ index: 1, parts: ['base'] }, { index: 2, parts: ['p070'] }],
  };
}

/** 建会话 + 模型 + GT 4 张真照片（清单 sha256 与磁盘一致）。 */
function makeSession(root, sessionId, { manifestShaValid = true } = {}) {
  const store = createSessionStore({ root, sessionId, log: quietLog });
  store.writeModel(`${JSON.stringify(sessionModel(), null, 2)}\n`);
  const layout = {
    sessionDir: store.paths.sessionDir,
    photosDir: store.paths.photosDir,
    modelFile: store.paths.modelFile,
    runsDir: path.join(store.paths.sessionDir, 'runs'),
    exportsDir: path.join(store.paths.sessionDir, 'exports'),
    manifestFile: path.join(store.paths.sessionDir, 'loop', 'photos.json'),
    checkFile: path.join(store.paths.sessionDir, 'loop', 'photos.check.json'),
    statusFile: store.paths.statusFile,
  };
  fs.mkdirSync(layout.photosDir, { recursive: true });
  fs.mkdirSync(path.join(store.paths.sessionDir, 'loop'), { recursive: true });
  const gt = readJson(path.join(ROOT, 'examples', 'lantern.photos.gt.json'));
  const manifest = JSON.parse(JSON.stringify(gt));
  for (const p of manifest.photos) {
    const src = path.join(ROOT, 'examples', 'lantern-photos-gt', p.file);
    fs.copyFileSync(src, path.join(layout.photosDir, p.file));
    const digest = sha256Of(fs.readFileSync(src));
    p.sha256 = manifestShaValid ? digest : 'f'.repeat(64);
  }
  writeJsonAtomic(layout.manifestFile, manifest);
  return { store, layout, manifest };
}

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

/** 写 check-photos 结论（P0-2：必须带输入绑定，否则新实现不采信）。 */
function writeCheck(layout, ctx, body) {
  const b = currentBindings(ctx);
  const model = readJson(layout.modelFile);
  writeJsonAtomic(layout.checkFile, {
    ...body,
    _binding: {
      manifestDigest: b.manifestDigest, photoHash: b.photoHash, modelSha: b.modelSha,
      mechanismsDigest: mechanismsDigestOf(model), generatedAt: '2026-01-01T00:00:00.000Z',
    },
  });
}

/** 写 run 并把 outputs[].sha256 填成现值（等价于 runStage 的真实行为）。 */
function writeRunWithDigests(layout, runId, stage, bindings, files) {
  const dir = writeRun(layout, runId, stage, bindings, files);
  const runFile = path.join(dir, 'run.json');
  const rec = readJson(runFile);
  rec.outputs = Object.keys(files).map((name) => {
    const abs = path.join(dir, name);
    return { path: path.relative(ROOT, abs).split(path.sep).join('/'), bytes: fs.statSync(abs).size, sha256: sha256Of(fs.readFileSync(abs)) };
  });
  writeJsonAtomic(runFile, rec);
  return dir;
}

const okValidation = { ok: true, errors: 0, errorCodes: [], warnings: 0, structural: [], structuralTotal: 0, advisories: [] };
const okDiff = {
  ok: true, score: 0.93, threshold: 0.6, gatePassed: true, minPhotoScore: 0.92, failedViews: [],
  scoredPhotos: 4, nonDegraded: 4, degraded: [], validPhotoIds: ['lantern_gt_base_ortho', 'lantern_gt_side_flat_1', 'lantern_gt_side_flat_2', 'lantern_gt_top_ortho'],
  missingPhotoIds: [], reasons: [],
};

/* ---------------------------------------------------------------- B1：生产导出路径必须带证据 */

test('[B1] 清单 sha 漂移：summarizeSession 拦、stageExport 也必须拦（旧实现只拦前者）', async () => {
  const root = tmpRoot('b1');
  try {
    // 照片文件都在盘上，但清单登记的 sha256 全错 → 只有 evidence 能揭示
    const { layout } = makeSession(root, 'b1', { manifestShaValid: false });
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b1', opts: {} });
    const bindings = currentBindings(ctx);

    // 让 validate/diff 证据都「看起来齐全」，确保拦截只能来自 evidence
    writeRunWithDigests(layout, 'v-ok', 'validate', bindings, { 'validate.json': { evaluation: okValidation } });
    writeRunWithDigests(layout, 'd-ok', 'diff', bindings, { 'diff.summary.json': { evaluation: okDiff } });
    // 也补一份「看似齐备」的 check-photos（complete:true），把拦截原因限定在 sha 漂移
    writeCheck(layout, ctx, { complete: true, total: 4, have: [{ slot: 'front' }], missing: [], warnings: [], missingFiles: [] });

    const status = summarizeSession(ctx, { stage: null });
    assert.equal(status.exportGate.passed, false, 'sha 漂移时 summarizeSession 的 exportGate 必须为 false');
    assert.ok(status.exportGate.reasons.some((r) => /照片哈希漂移|照片证据不完整/.test(r)), JSON.stringify(status.exportGate.reasons));

    let commands = 0;
    const runner = async () => { commands += 1; return { exitCode: 0, stdout: '{}', stderr: '', ms: 1 }; };
    const ctx2 = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b1', opts: {}, runner });
    const res = await runStage(ctx2, 'export', { force: true });
    assert.equal(res.status, 'blocked', `stageExport 必须被拦，实得 ${res.status}`);
    assert.equal(res.error.code, 'export-gated');
    assert.equal(commands, 0, '被拦时不得执行任何导出命令');
    assert.equal(fs.existsSync(layout.exportsDir) ? fs.readdirSync(layout.exportsDir).length : 0, 0, 'exports/ 不得有文件');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('[B1] stageExport 与 summarizeSession 的 gate 结论必须一致（同一份 evidence）', async () => {
  const root = tmpRoot('b1b');
  try {
    const { layout } = makeSession(root, 'b1b');
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b1b', opts: {} });
    const ev = collectPhotoEvidence(ctx);
    assert.equal(ev.evidence.missing.length, 0, '夹具前提：照片齐备');
    assert.deepEqual(ev.requiredPhotoIds.sort(), ['lantern_gt_base_ortho', 'lantern_gt_side_flat_1', 'lantern_gt_side_flat_2', 'lantern_gt_top_ortho']);

    const bindings = currentBindings(ctx);
    writeRunWithDigests(layout, 'v-ok', 'validate', bindings, { 'validate.json': { evaluation: okValidation } });
    writeRunWithDigests(layout, 'd-ok', 'diff', bindings, { 'diff.summary.json': { evaluation: okDiff } });
    writeCheck(layout, ctx, { complete: false, total: 14, have: [{ slot: 'front' }], missing: [{ slot: 'back' }], warnings: [], missingFiles: [] });

    const status = summarizeSession(ctx, { stage: null });
    // runner 必须真的写出文件：stageExport 会对产物 statSync（假成功会抛 -> 被兜成 failed，
    // 那样比较的是「异常」而不是「gate 结论」）。
    const runner = async (name, params) => {
      fs.mkdirSync(path.dirname(params.out), { recursive: true });
      fs.writeFileSync(params.out, `${name} fixture
`);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '', ms: 1 };
    };
    const viaStage = await runStage(createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b1b', opts: {}, runner }), 'export', { force: true });
    assert.equal(status.exportGate.passed, viaStage.gate?.passed ?? viaStage.summary?.gate?.passed ?? null,
      `两条路径的 exportGate 必须一致：summarize=${status.exportGate.passed} stage=${viaStage.gate?.passed}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- B3：证据绑定清单内容 */

test('[B3] 只改清单 roll（照片字节不动）：manifestDigest 变、旧 diff 证据失效', async () => {
  const root = tmpRoot('b3');
  try {
    const { layout, manifest } = makeSession(root, 'b3');
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b3', opts: {} });
    const before = currentBindings(ctx);
    assert.equal(typeof before.manifestDigest, 'string');

    const bindings = { ...before };
    writeRunWithDigests(layout, 'v-ok', 'validate', bindings, { 'validate.json': { evaluation: okValidation } });
    writeRunWithDigests(layout, 'd-ok', 'diff', bindings, { 'diff.summary.json': { evaluation: okDiff } });
    writeCheck(layout, ctx, { complete: true, total: 4, have: [], missing: [], warnings: [], missingFiles: [] });

    const pass = summarizeSession(ctx, { stage: null });
    assert.equal(pass.exportGate.passed, true, `基线应可导出：${JSON.stringify(pass.exportGate.reasons)}`);

    // 只改 roll / azimuth，不动照片文件（photoHash 不变）
    const edited = JSON.parse(JSON.stringify(manifest));
    edited.photos[0].roll = 90;
    edited.photos[1].azimuth = 45;
    writeJsonAtomic(layout.manifestFile, edited);

    const afterBindings = currentBindings(ctx);
    assert.equal(afterBindings.photoHash, before.photoHash, '夹具前提：照片字节没变，photoHash 应相同');
    assert.notEqual(afterBindings.manifestDigest, before.manifestDigest, '清单内容变了，manifestDigest 必须变');

    const after = summarizeSession(ctx, { stage: null });
    assert.equal(after.exportGate.passed, false, '清单改了之后旧 diff 证据必须失效（B3）');
    assert.match(after.exportGate.reasons.join('；'), /没有与当前版本绑定的 diff 证据|validate 证据/);
    assert.notEqual(after.loopState, 'completed');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('[B3] manifestDigestOf：字段顺序无关，roll/kind/state 变化会改变摘要', () => {
  const base = { photos: [
    { id: 'a', file: 'a.jpg', sha256: 'x', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, state: 'closed' },
    { id: 'b', file: 'b.jpg', sha256: 'y', kind: 'exterior', azimuth: 90, elevation: 0, roll: 0, state: 'closed' },
  ] };
  const d0 = manifestDigestOf(base);
  const reordered = { photos: [base.photos[1], base.photos[0]] };
  assert.equal(manifestDigestOf(reordered), d0, '清单顺序不应影响摘要');

  for (const [field, value] of [['roll', 90], ['azimuth', 180], ['elevation', 30], ['kind', 'top'], ['state', 'open']]) {
    const edited = JSON.parse(JSON.stringify(base));
    edited.photos[0][field] = value;
    assert.notEqual(manifestDigestOf(edited), d0, `${field} 变化必须改变摘要`);
  }
});

/* ---------------------------------------------------------------- B5：交付判定 */

test('[B5] evaluateDeliveryGate：complete:false→nonFormal；complete:true→formal；exportGate=false→nonFormal', () => {
  const okGate = { passed: true, reasons: [] };
  const draft = evaluateDeliveryGate({ exportGate: okGate, evidence: { complete: false } });
  assert.equal(draft.formal, false);
  assert.equal(draft.complete, false);
  assert.ok(draft.reasons.some((r) => /机位覆盖不完整/.test(r)));

  const formal = evaluateDeliveryGate({ exportGate: okGate, evidence: { complete: true } });
  assert.equal(formal.formal, true);
  assert.deepEqual(formal.reasons, []);

  const structurallyFailed = evaluateDeliveryGate({ exportGate: { passed: false, reasons: ['validate 未通过'] }, evidence: { complete: true } });
  assert.equal(structurallyFailed.formal, false, 'exportGate 未过时不得正式交付');
  assert.ok(structurallyFailed.reasons.includes('validate 未通过'), 'exportGate 的原因必须合并');

  // 完全没有 check-photos 结论（evidence.complete 既非 true 也非 false）→ 不正式
  const unknown = evaluateDeliveryGate({ exportGate: okGate, evidence: { complete: null } });
  assert.equal(unknown.formal, false, '没有机位覆盖结论时必须按草稿处理（缺证据 ≠ 齐备）');
});

test('[B5] summarizeSession 写 status.delivery；GT4（4/14）在 exportGate 通过时仍是草稿', async () => {
  const root = tmpRoot('b5');
  try {
    const { layout } = makeSession(root, 'b5');
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b5', opts: {} });
    const bindings = currentBindings(ctx);
    writeRunWithDigests(layout, 'v-ok', 'validate', bindings, { 'validate.json': { evaluation: okValidation } });
    writeRunWithDigests(layout, 'd-ok', 'diff', bindings, { 'diff.summary.json': { evaluation: okDiff } });
    // 真实 GT 形态：14 个机位只有 4 张
    writeCheck(layout, ctx, {
      complete: false, total: 14, have: [{ slot: 'front' }, { slot: 'right' }, { slot: 'top' }, { slot: 'base' }],
      missing: Array.from({ length: 10 }, (_, i) => ({ slot: `missing-${i}` })), warnings: [], missingFiles: [],
    });
    const status = summarizeSession(ctx, { stage: null });
    assert.equal(status.exportGate.passed, true, 'complete:false 不应阻断「产出文件」');
    assert.equal(status.delivery.formal, false, 'complete:false 必须 nonFormal');
    assert.equal(status.delivery.complete, false);
    assert.ok(status.delivery.reasons.some((r) => /机位覆盖不完整/.test(r)));
    // status.json 落盘也要带 delivery（页面/HTTP 读它）
    const onDisk = readJson(layout.statusFile);
    assert.equal(onDisk.delivery.formal, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('[B5] stageExport：草稿允许产出但消息必须写「非正式交付」，formal 时不写', async () => {
  const root = tmpRoot('b5b');
  try {
    const { layout } = makeSession(root, 'b5b');
    const bindings = currentBindings(createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b5b', opts: {} }));
    writeRunWithDigests(layout, 'v-ok', 'validate', bindings, { 'validate.json': { evaluation: okValidation } });
    writeRunWithDigests(layout, 'd-ok', 'diff', bindings, { 'diff.summary.json': { evaluation: okDiff } });
    const bindingsForCheck = currentBindings(createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b5b', opts: {} }));
    writeJsonAtomic(layout.checkFile, {
      complete: false, total: 14, have: [{ slot: 'front' }], missing: [{ slot: 'back' }], warnings: [], missingFiles: [],
      _binding: {
        manifestDigest: bindingsForCheck.manifestDigest, photoHash: bindingsForCheck.photoHash,
        modelSha: bindingsForCheck.modelSha, mechanismsDigest: mechanismsDigestOf(readJson(layout.modelFile)),
      },
    });

    const runner = async (name, params) => {
      fs.mkdirSync(path.dirname(params.out), { recursive: true });
      fs.writeFileSync(params.out, `${name} fixture\n`);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }), stderr: '', ms: 1 };
    };
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'b5b', opts: { exportKinds: ['viewer'] }, runner });
    const res = await runStage(ctx, 'export', { force: true });
    assert.equal(res.status, 'ok', `草稿应能产出：${res.error?.code || ''} ${res.error?.message || ''}`);
    assert.equal(res.delivery?.formal, false);
    assert.match(res.summary.message, /非正式交付/, `草稿导出消息必须写明非正式：${res.summary.message}`);
    // run.json 里也要有 delivery
    const runFile = path.join(layout.runsDir, res.runId, 'run.json');
    assert.equal(readJson(runFile).summary.delivery.formal, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- 量纲验收进入交付门禁 */

test('[scale] export gate 拒绝 available=true 且 scale.ok=false 的模型', () => {
  const base = {
    pose: { passed: true }, modelPresent: true, reconstruction: 'real',
    validateRun: { runId: 'v' }, diffRun: { runId: 'd' },
    validation: okValidation, diff: okDiff,
    bindings: { modelSha: 'a', photoHash: 'b' },
  };
  // 前提：不放 scale 时这份夹具是可以通过的（否则下面断言不到 scale 的作用）
  assert.equal(evaluateExportGate(base).passed, true);

  const failed = evaluateExportGate({ ...base, scale: { available: true, ok: false, reasons: ['宽(X, 格) 实测 8 与期望 10 相差 20.0% > 容差 15%'] } });
  assert.equal(failed.passed, false);
  assert.ok(failed.reasons.some((r) => r.includes('尺度')), JSON.stringify(failed.reasons));
  assert.deepEqual(failed.scale, { available: true, ok: false, reasons: ['宽(X, 格) 实测 8 与期望 10 相差 20.0% > 容差 15%'] });

  // 通过的量纲验收不额外加理由
  const passed = evaluateExportGate({ ...base, scale: { available: true, ok: true, reasons: [] } });
  assert.equal(passed.passed, true);
  assert.deepEqual(passed.reasons, []);

  // available:false（无锚点）既不阻断也不能被读成「尺度已核验」
  const noAnchor = evaluateExportGate({ ...base, scale: { available: false, ok: true, reasons: [] } });
  assert.equal(noAnchor.passed, true, '无锚点时不得阻断既有流程');
  assert.equal(noAnchor.scale.available, false, '状态里必须如实保留 available:false');
});

test('[scale] deriveLoopState：available=true 且 ok=false → validation-failed（理由点名尺度）', () => {
  const common = {
    pose: { passed: true },
    evidence: { missing: [] },
    validation: okValidation,
    diff: okDiff,
  };
  const failed = deriveLoopState({ ...common, scale: { available: true, ok: false, reasons: ['整体偏小'] } });
  assert.equal(failed.state, 'validation-failed');
  assert.ok(failed.reasons.some((r) => r.includes('量纲') && r.includes('整体偏小')), JSON.stringify(failed.reasons));

  // 无锚点 / 通过都不改判定（这里没有 exportGate，落到 pending-confirmation）
  for (const scale of [{ available: false, ok: true, reasons: [] }, { available: true, ok: true, reasons: [] }, null]) {
    const s = deriveLoopState({ ...common, scale });
    assert.equal(s.state, 'pending-confirmation', `scale=${JSON.stringify(scale)} 不应改变状态`);
  }
  // 既有调用方不传 scale 时行为完全不变
  assert.equal(deriveLoopState(common).state, 'pending-confirmation');
});

test('[scale] summarizeSession 读取绑定 validate run 的 scale.json 并写进 status', async () => {
  const root = tmpRoot('scale');
  try {
    const { layout } = makeSession(root, 'scale');
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'scale', opts: {} });
    const bindings = currentBindings(ctx);
    // 一个「结构通过但尺寸偏小」的 validate run：scale.json 是真实产物文件，不是手写进 status 的
    writeRunWithDigests(layout, 'v-scale', 'validate', bindings, {
      'validate.json': { evaluation: okValidation },
      'scale.json': {
        scale: { available: true, ok: false, built: { xStuds: 8, zStuds: 8, yPlates: 20 }, reasons: ['宽(X, 格) 实测 8 与期望 10 相差 20.0% > 容差 15%'] },
      },
    });
    writeRunWithDigests(layout, 'd-ok', 'diff', bindings, { 'diff.summary.json': { evaluation: okDiff } });
    writeCheck(layout, ctx, { complete: true, total: 4, have: [], missing: [], warnings: [], missingFiles: [] });

    const status = summarizeSession(ctx, { stage: null });
    assert.equal(status.scale.available, true);
    assert.equal(status.scale.ok, false);
    assert.equal(status.exportGate.passed, false, '尺度失败必须拦住导出');
    assert.ok(status.exportGate.reasons.some((r) => r.includes('尺度验收未通过')), JSON.stringify(status.exportGate.reasons));
    assert.equal(status.loopState, 'validation-failed');
    // 落盘的 status.json 同样带 scale（页面/HTTP 读它）
    assert.equal(readJson(layout.statusFile).scale.ok, false);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('[scale] readBoundScale：锚点换过就作废，按当前模型现算（不拿旧锚点的结论冒充）', () => {
  const root = tmpRoot('scale-anchor');
  try {
    const { layout } = makeSession(root, 'scale-anchor');
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'scale-anchor', opts: {} });
    const bindings = currentBindings(ctx);
    writeRunWithDigests(layout, 'v-a', 'validate', bindings, {
      'validate.json': { evaluation: okValidation },
      'scale.json': { scale: { available: true, ok: true, expected: { xStuds: 10, zStuds: 10, yPlates: 36 }, reasons: [] } },
    });

    // ① 锚点相同 → 直接用 run 证据
    const same = readBoundScale(ctx, { runs: listRuns(layout.runsDir).runs, bindings, expectedDims: { xStuds: 10, zStuds: 10, yPlates: 36 } });
    assert.equal(same.source, 'run');
    assert.equal(same.scale.ok, true);

    // ② 锚点换成一个明显更大的真值 → 旧证据必须作废，按当前模型（两块 2×2 的小模型）现算并失败
    const changed = readBoundScale(ctx, { runs: listRuns(layout.runsDir).runs, bindings, expectedDims: { xStuds: 20, zStuds: 20, yPlates: 60 } });
    assert.equal(changed.source, 'recomputed');
    assert.match(String(changed.reason), /scale-anchor-changed/);
    assert.equal(changed.scale.available, true, '有锚点就必须真的量一次');
    assert.equal(changed.scale.ok, false, '2×2 小板对 20×20×60 真值必须判失败');
    assert.deepEqual(changed.scale.expected, { xStuds: 20, zStuds: 20, yPlates: 60 });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- 不按名字豁免 */

test('[B5] 不按 model id / 文件名豁免：任意会话 id + 任意模型名，complete:false 一律 nonFormal', async () => {
  const root = tmpRoot('b5c');
  try {
    // 故意用「lantern」相关命名，证明判据不看名字
    const { layout } = makeSession(root, 'lantern-gt-official');
    const model = sessionModel();
    model.meta.name = 'lantern v10 official';
    fs.writeFileSync(layout.modelFile, `${JSON.stringify(model, null, 2)}\n`);
    const ctx = createLoopContext({ repoRoot: ROOT, workRoot: root, sessionId: 'lantern-gt-official', opts: {} });
    writeCheck(layout, ctx, { complete: false, total: 14, have: [], missing: [{ slot: 'x' }], warnings: [], missingFiles: [] });
    const status = summarizeSession(ctx, { stage: null });
    assert.equal(status.delivery.formal, false, 'GT 命名的会话也必须是草稿');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

/* ---------------------------------------------------------------- 校准缓存（可证明复用） */

test('[calib-cache] 缓存只按「模型+照片+引擎+目录+扫描宽度」指纹命中；指纹不符则必须重跑', () => {
  const root = tmpRoot('calib-cache');
  try {
    const cacheDir = path.join(root, 'calib-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const opts = { repoRoot: ROOT, cacheDir };

    // 输入全部来自公开示例；临时副本用来制造失效，不读历史 out/、不读用户私有照片。
    const manifest = readJson(path.join(ROOT, 'examples', 'lantern.photos.gt.json'));
    const photoRel = manifest.photos.find((p) => p.file)?.file;
    assert.ok(photoRel, '公开示例清单必须有照片文件');
    const modelFile = path.join(ROOT, 'examples', 'lantern.reconstructed.v10.brick.json');
    const photoFile = path.join(ROOT, 'examples', 'lantern-photos-gt', photoRel);
    const width = 64;
    const fingerprint = calibFingerprint({ modelFile, photoFile, width, repoRoot: ROOT });
    assert.match(fingerprint, /^[0-9a-f]{64}$/, '指纹必须是 64 位 sha256');

    // 真实写入：文件名 = 指纹，文件内 fingerprint 一致，result 可用且记录原耗时。
    const result = { best: { az: 37, el: 12, roll: 90, iou: 0.912 } };
    const cacheFile = writeCalibCache(fingerprint, {
      originalMs: 9876, capturedAt: '2026-01-01T00:00:00.000Z',
      photoRel, width, result,
    }, opts);
    assert.equal(path.basename(cacheFile, '.json'), fingerprint);

    // 命中：同输入必须复用同一份缓存，并读出可用 best.roll 与原耗时。
    const hit = readCalibCache(fingerprint, opts);
    assert.ok(hit, '同指纹必须命中缓存');
    assert.equal(path.basename(hit.file, '.json'), hit.body.fingerprint);
    assert.ok(Number.isFinite(hit.body.result.best.roll), '命中结果必须含可用 best.roll');
    assert.ok(Number.isFinite(hit.body.originalMs), '必须记录原始耗时，不得把未执行写成本轮实跑');
    assert.equal(calibFingerprint({ modelFile, photoFile, width, repoRoot: ROOT }), fingerprint, '重复计算必须稳定');

    // 失效：模型、照片、扫描宽度任一变化都不能命中旧缓存。
    const changedModel = path.join(root, 'changed-model.brick.json');
    fs.writeFileSync(changedModel, `${fs.readFileSync(modelFile, 'utf8')}\n// fixture-change\n`);
    const changedPhoto = path.join(root, `changed${path.extname(photoFile)}`);
    fs.writeFileSync(changedPhoto, Buffer.concat([fs.readFileSync(photoFile), Buffer.from([0])]));
    for (const params of [
      { modelFile: changedModel, photoFile, width },
      { modelFile, photoFile: changedPhoto, width },
      { modelFile, photoFile, width: width + 1 },
    ]) {
      const missed = calibFingerprint({ ...params, repoRoot: ROOT });
      assert.notEqual(missed, fingerprint, '输入变化必须改变指纹');
      assert.equal(readCalibCache(missed, opts), null, '指纹不符必须未命中并重跑');
    }

    // 引擎与目录件字节变化同样必须失效：复制到临时 repo 后逐项改一个字节。
    const repoCopy = path.join(root, 'repo');
    const boundRels = [...CALIB_ENGINE_FILES, ...CALIB_CATALOG_FILES];
    for (const rel of boundRels) {
      const dest = path.join(repoCopy, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(ROOT, rel), dest);
    }
    assert.equal(calibFingerprint({ modelFile, photoFile, width, repoRoot: repoCopy }), fingerprint,
      '逐字节复制的引擎/目录件必须复现同一指纹');
    for (const rel of boundRels) {
      const dest = path.join(repoCopy, rel);
      fs.appendFileSync(dest, '\n// cache-invalidation-fixture\n');
      const missed = calibFingerprint({ modelFile, photoFile, width, repoRoot: repoCopy });
      assert.notEqual(missed, fingerprint, `${rel} 变化必须改变指纹`);
      assert.equal(readCalibCache(missed, opts), null, `${rel} 变化后不得命中旧缓存`);
      fs.copyFileSync(path.join(ROOT, rel), dest);
    }

    // 文件名与内部 fingerprint 不一致的缓存文件也必须被真实 readCalibCache 拒绝。
    const forgedFp = 'f'.repeat(64);
    writeCalibCache(forgedFp, hit.body, opts);
    assert.notEqual(readJson(path.join(cacheDir, `${forgedFp}.json`)).fingerprint, forgedFp);
    assert.equal(readCalibCache(forgedFp, opts), null, '内部指纹不符的缓存不得命中');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
