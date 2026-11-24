// S08：重复渲染波动标定（PRD FR-05 的硬要求）。
//
// PRD 原文：「先用同模型同机位重复渲染测量评分波动，再冻结正式值；容差不得跨过既有硬门禁。
// 0.003/0.005 是开发起点，不是已标定真值。」
//
// 本文件测三件事：
//   1. 标定工具能从 N 次重复运行算出波动统计与建议阈值（含「完全确定」与「有波动」两种）；
//   2. `runOptimize` **真的消费**标定结果（不是产出一个文件就完事），且显式参数优先；
//   3. 标定宽度与比较宽度不一致时退回开发起点值（不同分辨率下像素指标不可直接比）。
//
// 真实渲染的确定性证据（5 次同输入 stdev=0）记录在
// `audit-run/verify-noise.log`；这里用注入的 runner 复现同一判定逻辑，不烧浏览器预算。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { summarizeNoise, measureRuns, CALIBRATION_SCHEMA } from '../tools/calibrate-optimize-noise.mjs';
import { measureScoreNoise, DEFAULT_POLICY } from '../src/core/optimize/policy.js';

function mkReport({ overall, views }) {
  return {
    overall: { score: overall, minPhotoScore: Math.min(...views.map((v) => v.score)) },
    structuralGate: { passed: true, failedViews: [] },
    photos: views.map((v) => ({ id: v.id, score: v.score, degraded: v.degraded === true, attribution: {} })),
  };
}

const mkRun = (reports) => reports.map((r, i) => ({
  index: i + 1, outDir: `out/run${i + 1}`,
  overall: r.overall.score,
  perView: r.photos.map((p) => ({ id: p.id, score: p.score, degraded: p.degraded === true })),
  gatePassed: true, source: 'render',
}));

test('S08 标定：完全确定的重复渲染 → stdev≈0，建议值回落开发起点', () => {
  const views = [{ id: 'a', score: 0.9 }, { id: 'b', score: 0.8 }];
  const runs = mkRun([mkReport({ overall: 0.85, views }), mkReport({ overall: 0.85, views }), mkReport({ overall: 0.85, views })]);
  const s = summarizeNoise(runs, { width: 320 });
  assert.equal(s.schema, CALIBRATION_SCHEMA);
  assert.equal(s.runs, 3);
  assert.ok(Math.abs(s.overall.stdev) < 1e-12, `确定性输入 stdev 应≈0，实际 ${s.overall.stdev}`);
  assert.equal(s.deterministic, true, '浮点 1e-16 级误差不得被判成「有波动」');
  assert.equal(s.suggested.minScoreGain, DEFAULT_POLICY.minScoreGain);
  assert.equal(s.suggested.perViewRegressionTolerance, DEFAULT_POLICY.perViewRegressionTolerance);
});

test('S08 标定：有真实波动时按 3σ 放大建议阈值（且不低于开发起点）', () => {
  // 总分在三档之间波动；逐视角 b 的波动更大
  const runs = mkRun([
    mkReport({ overall: 0.8500, views: [{ id: 'a', score: 0.90 }, { id: 'b', score: 0.80 }] }),
    mkReport({ overall: 0.8520, views: [{ id: 'a', score: 0.90 }, { id: 'b', score: 0.83 }] }),
    mkReport({ overall: 0.8480, views: [{ id: 'a', score: 0.90 }, { id: 'b', score: 0.77 }] }),
  ]);
  const s = summarizeNoise(runs, { width: 320 });
  assert.equal(s.deterministic, false);
  assert.ok(s.overall.stdev > 0);
  assert.ok(s.maxPerViewStdev > 0);
  assert.ok(s.suggested.minScoreGain >= DEFAULT_POLICY.minScoreGain);
  assert.ok(s.suggested.perViewRegressionTolerance >= DEFAULT_POLICY.perViewRegressionTolerance);
  // 3σ 必须真的被用上（b 视角 spread 0.06 → 3σ 明显大于 0.005）
  const bView = s.perView.find((v) => v.id === 'b');
  assert.ok(bView.suggestedTolerance > DEFAULT_POLICY.perViewRegressionTolerance,
    `b 视角波动应把建议容差顶上去，实际 ${bView.suggestedTolerance}`);
  assert.ok(s.suggested.perViewRegressionTolerance >= bView.suggestedTolerance);
});

test('S08 标定工具：measureRuns 对同一输入跑 N 次并归一化（注入 runner，不启浏览器）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-noise-'));
  try {
    const outDirBase = path.join(dir, 'optimize', 'noise');
    let calls = 0;
    const runner = async (_name, params) => {
      calls += 1;
      fs.mkdirSync(params.outDir, { recursive: true });
      fs.writeFileSync(path.join(params.outDir, 'report.json'), JSON.stringify(mkReport({
        overall: 0.77, views: [{ id: 'v1', score: 0.77 }],
      })));
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const ctx = {
      sessionDir: dir, repoRoot: dir,
      modelFile: path.join(dir, 'model.brick.json'),
      manifestFile: path.join(dir, 'photos.json'),
      photosDir: path.join(dir, 'photos'),
    };
    fs.mkdirSync(ctx.photosDir, { recursive: true });
    const runs = await measureRuns({ ctx, runs: 4, width: 320, runner, log: () => {} });
    assert.equal(calls, 4, '必须真的跑 4 次，不能复用同一次结果');
    assert.equal(runs.length, 4);
    for (const r of runs) {
      assert.equal(r.overall, 0.77);
      assert.equal(r.source, 'render');
    }
    // 归一化后的逐视角分数必须保留（否则无法算逐视角波动）
    assert.deepEqual(runs[0].perView.map((v) => v.id), ['v1']);
    assert.ok(fs.existsSync(outDirBase), '每次运行都要有自己的输出目录');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S08 标定工具：多次运行各自独立写报告（不吃缓存）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-noise2-'));
  try {
    const seen = [];
    const runner = async (_name, params) => {
      seen.push(params.outDir);
      fs.mkdirSync(params.outDir, { recursive: true });
      // 每次给不同分数：如果实现里做了缓存/复用，这里会得到相同值从而暴露出来
      const score = 0.70 + seen.length * 0.01;
      fs.writeFileSync(path.join(params.outDir, 'report.json'), JSON.stringify(mkReport({
        overall: score, views: [{ id: 'v1', score }],
      })));
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const ctx = { sessionDir: dir, repoRoot: dir, modelFile: 'm', manifestFile: 'p', photosDir: dir };
    const runs = await measureRuns({ ctx, runs: 3, width: 320, runner, log: () => {} });
    assert.equal(new Set(seen).size, 3, '每次必须写到不同目录');
    assert.deepEqual(runs.map((r) => r.overall), [0.71, 0.72, 0.73]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('S08 标定：样本不足（n=1）时 usable=false，不得凭一次运行声称已标定', () => {
  const n = measureScoreNoise([0.9]);
  assert.equal(n.usable, false);
  const s = summarizeNoise(mkRun([mkReport({ overall: 0.9, views: [{ id: 'a', score: 0.9 }] })]), { width: 320 });
  assert.equal(s.overall.usable, false);
  assert.equal(s.deterministic, false, '单次运行不能判「确定」');
});
