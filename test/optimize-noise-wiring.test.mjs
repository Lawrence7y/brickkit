// S08 接线：`runOptimize` 必须**真的消费**已标定的波动结论，而不是产出一个 noise.json 就完事。
//
// 这条最容易「看起来实现了其实没接通」：noise.json 存在、字段齐全、但策略仍然用开发起点值。
// 因此这里直接断言 `noise.effective.*.from` —— 它明确写出「这个阈值是谁决定的」。
//
// 用注入 runner（validate / diff 返回构造的 JSON）+ 注入 evaluateCandidate，
// 不启浏览器；真实渲染链路由 audit-run 里的验收日志负责。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createLoopContext } from '../tools/photo-loop/protocol.mjs';
import { runOptimize } from '../tools/photo-optimize.mjs';
import { DEFAULT_POLICY } from '../src/core/optimize/policy.js';

const mkValidate = () => ({ ok: true, errors: [], warnings: [], stats: { parts: 1 } });
const mkDiffReport = (score = 0.8) => ({
  overall: { score, minPhotoScore: score },
  structuralGate: { passed: true, failedViews: [] },
  photos: [{ id: 'v1', score, degraded: false, attribution: { colorMismatchParts: [], missingAdjacentParts: [] } }],
});

/** 极简会话：1 张照片（占位字节）+ 1 件模型 + 可选的 noise.json / optimize.json。 */
function mkSession(root, { noise = null, policy = null } = {}) {
  const sessionDir = path.join(root, 'work', 's');
  fs.mkdirSync(path.join(sessionDir, 'photos'), { recursive: true });
  fs.mkdirSync(path.join(sessionDir, 'loop'), { recursive: true });
  fs.writeFileSync(path.join(sessionDir, 'photos/v1.png'), 'not-a-real-png-but-bytes-are-enough');
  fs.writeFileSync(path.join(sessionDir, 'loop/photos.json'), JSON.stringify({
    photos: [{ id: 'v1', file: 'v1.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 0, state: 'closed' }],
  }));
  fs.writeFileSync(path.join(sessionDir, 'model.brick.json'), JSON.stringify({
    format: 'brickbuild', version: '0.2', meta: { name: 'noise-wire' },
    steps: [{ n: 1 }], parts: [{ id: 'p1', part: '3007', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 }],
  }, null, 2));
  if (noise) {
    fs.mkdirSync(path.join(sessionDir, 'optimize'), { recursive: true });
    fs.writeFileSync(path.join(sessionDir, 'optimize/noise.json'), JSON.stringify(noise, null, 2));
  }
  if (policy) fs.writeFileSync(path.join(sessionDir, 'optimize.json'), JSON.stringify(policy, null, 2));
  return sessionDir;
}

const fakeRunner = (score = 0.8) => async (name, params) => {
  if (name === 'validate') return { exitCode: 0, stdout: JSON.stringify(mkValidate()), stderr: '' };
  if (name === 'diff') {
    fs.mkdirSync(params.outDir, { recursive: true });
    fs.writeFileSync(path.join(params.outDir, 'report.json'), JSON.stringify(mkDiffReport(score + (Math.random() - 0.5) * 1e-9)));
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }
  if (name === 'convert-diagnose') {
    fs.mkdirSync(path.dirname(params.out), { recursive: true });
    fs.writeFileSync(params.out, JSON.stringify({ layerProfile: { profile: [] }, prescriptions: [], symmetryDiagnosis: { symX: 0.1, symZ: 0.1, hasHorizontalAsymmetry: true } }));
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }
  return { exitCode: 0, stdout: '{}', stderr: '' };
};

const noCandidates = async () => ({ candidates: [], stop: { reason: 'converged', detail: '测试：不生成候选' } });

function noiseFile({ suggested, width = 320, usable = true }) {
  return {
    schema: 'brickkit-optimize-noise/1',
    generatedAt: '2026-11-17T00:00:00.000Z',
    width, source: 'render', runs: 5,
    overall: { mean: 0.8, stdev: 0, p95: 0.8, usable },
    perView: [], maxPerViewStdev: 0, deterministic: true,
    suggested,
    developmentDefaults: { minScoreGain: DEFAULT_POLICY.minScoreGain, perViewRegressionTolerance: DEFAULT_POLICY.perViewRegressionTolerance },
  };
}

async function run(sessionDir, opts = {}, overrides = {}) {
  const root = path.dirname(path.dirname(sessionDir));
  const ctx = createLoopContext({ repoRoot: root, workRoot: root, sessionId: 's', opts, log: () => {} });
  return runOptimize({
    ctx, log: () => {},
    overrides: { runner: fakeRunner(0.8), generate: noCandidates, ...overrides },
  });
}

test('S08 接线：有标定文件且未显式指定 → 阈值来源是 calibration', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-noise-wire-'));
  try {
    const sessionDir = mkSession(root, { noise: noiseFile({ suggested: { minScoreGain: 0.007, perViewRegressionTolerance: 0.011 } }) });
    const out = await run(sessionDir);
    assert.equal(out.noise.usable, true);
    assert.equal(out.noise.calibrated, true);
    assert.equal(out.noise.effective.minScoreGain.from, 'calibration', `实际 ${JSON.stringify(out.noise.effective)}`);
    assert.equal(out.noise.effective.minScoreGain.value, 0.007);
    assert.equal(out.noise.effective.perViewRegressionTolerance.from, 'calibration');
    assert.equal(out.noise.effective.perViewRegressionTolerance.value, 0.011);
    // 结论也要落在落盘文件里（页面/后续轮次要能读到）
    const saved = JSON.parse(fs.readFileSync(path.join(sessionDir, 'optimize/optimize-run.json'), 'utf8'));
    assert.equal(saved.noise.effective.minScoreGain.from, 'calibration');
    assert.equal(saved.policy.minScoreGain, 0.007, '策略里的实际值必须是被标定过的值');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('S08 接线：显式参数优先于标定（用户必须能覆盖）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-noise-wire2-'));
  try {
    const sessionDir = mkSession(root, { noise: noiseFile({ suggested: { minScoreGain: 0.007, perViewRegressionTolerance: 0.011 } }) });
    const out = await run(sessionDir, { minScoreGain: 0.05, perViewRegressionTolerance: 0.09 });
    assert.equal(out.noise.effective.minScoreGain.from, 'explicit');
    assert.equal(out.noise.effective.minScoreGain.value, 0.05);
    assert.equal(out.noise.effective.perViewRegressionTolerance.from, 'explicit');
    assert.equal(out.policy.minScoreGain, 0.05);
    assert.equal(out.policy.perViewRegressionTolerance, 0.09);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('S08 接线：没有标定文件 → 明说用的是开发起点（不能假装已标定）', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-noise-wire3-'));
  try {
    const sessionDir = mkSession(root);
    const out = await run(sessionDir);
    assert.equal(out.noise.usable, false);
    assert.equal(out.noise.calibrated, undefined, '没有标定时不应出现 calibrated 标记');
    assert.equal(out.noise.effective, undefined, '没有标定时不应声称任何阈值来源');
    assert.equal(out.policy.minScoreGain, DEFAULT_POLICY.minScoreGain);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('S08 接线：标定宽度与比较宽度不一致 → 退回开发起点并说明原因', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-noise-wire4-'));
  try {
    // 标定在 640 上做的，本轮比较用 320：像素级指标不可直接比，必须退回
    const sessionDir = mkSession(root, { noise: noiseFile({ suggested: { minScoreGain: 0.02, perViewRegressionTolerance: 0.03 }, width: 640 }) });
    const out = await run(sessionDir, { renderWidth: 320 });
    assert.equal(out.noise.mismatchedWidth, true, '宽度不一致必须被标出来');
    assert.match(out.noise.note || '', /宽度/);
    assert.equal(out.noise.effective.minScoreGain.from, 'development-default(width-mismatch)');
    assert.equal(out.policy.minScoreGain, DEFAULT_POLICY.minScoreGain, '不得沿用不适用宽度下的建议值');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('S08 接线：标定标的 usable=false（样本不足）→ 不应用建议值', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-noise-wire5-'));
  try {
    const sessionDir = mkSession(root, { noise: noiseFile({ suggested: { minScoreGain: 0.02, perViewRegressionTolerance: 0.03 }, usable: false }) });
    const out = await run(sessionDir);
    assert.equal(out.noise.usable, false);
    assert.equal(out.policy.minScoreGain, DEFAULT_POLICY.minScoreGain);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
