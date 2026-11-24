#!/usr/bin/env node
// tools/calibrate-optimize-noise.mjs —— 重复渲染波动标定（PRD FR-05 的硬要求）。
//
// PRD 原文：「先用同模型同机位重复渲染测量评分波动，再冻结正式值；容差不得跨过既有硬门禁。
// PRD 的 0.003/0.005 是开发起点，不是已标定真值。」
//
// 本工具做三件事：
//   1. 对**同一模型、同一照片、同一固定相机**重复跑 N 次 diff；
//   2. 统计总分与逐视角分数的离散度，给出 minScoreGain / perViewRegressionTolerance 建议值；
//   3. 把样本与结论写进 `<会话>/optimize/noise.json`，`runOptimize` 会读它并据此设策略
//      （未标定时才退回开发起点值，并在输出里明确 `noise.usable=false`）。
//
// 用法：
//   node tools/calibrate-optimize-noise.mjs <会话id> [--runs 5] [--width 320] [--no-browser]
//                                           [--write-policy] [--json]
//
// 注意：--write-policy 会把建议值写进 `<会话>/optimize.json`（minScoreGain /
// perViewRegressionTolerance），这是**对会话的输入变更**，所以要显式加旗标才写。
import fs from 'node:fs';
import path from 'node:path';

import { resolveLoopPaths, readJsonSafe, writeJsonAtomic, ensureDir, nowIso, relPosix } from './photo-loop/protocol.mjs';
import { runFixed } from './photo-loop/protocol.mjs';
import { measureScoreNoise, DEFAULT_POLICY } from '../src/core/optimize/policy.js';
import { normalizeDiffReport } from '../src/core/optimize/evaluate.js';

export const CALIBRATION_SCHEMA = 'brickkit-optimize-noise/1';

const USAGE = `用法：node tools/calibrate-optimize-noise.mjs <会话id> [选项]

选项：
  --runs <n>        重复次数（默认 5，至少 2）
  --width <n>       diff 渲染宽度（默认 320，必须与 optimize 的比较宽度一致）
  --no-browser      用 CPU 近似（只用于预筛口径，不能作为正式采纳的标定）
  --write-policy    把建议值写进会话 optimize.json（会改变后续采纳阈值）
  --work-root <d>   work/<session> 的父目录（默认仓库根）
  --json            只输出 JSON`;

function parseArgs(argv) {
  const list = argv.map(String);
  if (list.includes('-h') || list.includes('--help')) return { help: true };
  const flag = (name, def = null) => {
    const i = list.indexOf(`--${name}`);
    if (i < 0) return def;
    const v = list[i + 1];
    return v === undefined || v.startsWith('--') ? true : v;
  };
  const has = (n) => list.includes(`--${n}`);
  const num = (n, def) => {
    const raw = flag(n, null);
    if (raw === null || raw === true) return def;
    const v = Number(raw);
    return Number.isFinite(v) ? v : def;
  };
  return {
    help: false,
    sessionId: list.find((t) => !t.startsWith('-')) || '',
    runs: Math.max(2, Math.floor(num('runs', 5))),
    width: Math.floor(num('width', 320)),
    noBrowser: has('no-browser'),
    writePolicy: has('write-policy'),
    workRoot: typeof flag('work-root', null) === 'string' ? flag('work-root', null) : null,
    json: has('json'),
  };
}

/**
 * 跑 N 次同一输入的 diff，返回每次的归一化评估。
 * 相机与照片由调用方固定：这里不允许每次换 width/mode。
 */
export async function measureRuns({ ctx, runs = 5, width = 320, noBrowser = false, runner = runFixed, log = () => {} }) {
  const baseDir = ensureDir(path.join(ctx.sessionDir, 'optimize', 'noise'));
  const out = [];
  for (let i = 1; i <= runs; i += 1) {
    const outDir = ensureDir(path.join(baseDir, `run${i}`));
    const r = await runner('diff', {
      model: ctx.modelFile,
      photos: ctx.manifestFile,
      dir: ctx.photosDir,
      outDir,
    }, { cwd: ctx.repoRoot, timeoutMs: 900000, logFile: path.join(outDir, 'diff.log') });
    const report = readJsonSafe(path.join(outDir, 'report.json'));
    if (!report) throw new Error(`第 ${i} 次 diff 没有产出 report.json（exit ${r.exitCode}）：${String(r.stderr || '').slice(-300)}`);
    const ev = normalizeDiffReport(report, { source: noBrowser ? 'cpu-approx' : 'render' });
    out.push({
      index: i, outDir: relPosix(ctx.repoRoot, outDir),
      overall: ev.overall, perView: ev.perView.map((v) => ({ id: v.id, score: v.score, degraded: v.degraded })),
      gatePassed: ev.gate?.passed === true, source: ev.source,
    });
    log(`  第 ${i}/${runs} 次：overall=${ev.overall}`);
  }
  return out;
}

/** 从多次运行结果算出波动统计与建议阈值。 */
export function summarizeNoise(runs, { width = 320, source = 'render' } = {}) {
  const overalls = runs.map((r) => r.overall).filter((v) => typeof v === 'number');
  const overall = measureScoreNoise(overalls);
  const ids = [...new Set(runs.flatMap((r) => r.perView.map((v) => v.id)))].sort();
  const perView = ids.map((id) => {
    const samples = runs
      .map((r) => r.perView.find((v) => v.id === id)?.score)
      .filter((v) => typeof v === 'number');
    const m = measureScoreNoise(samples);
    return {
      id,
      n: samples.length,
      stdev: m.stdev,
      spread: samples.length ? Math.max(...samples) - Math.min(...samples) : null,
      min: samples.length ? Math.min(...samples) : null,
      max: samples.length ? Math.max(...samples) : null,
      suggestedTolerance: m.suggestedPerViewTolerance,
      usable: m.usable,
    };
  });
  const viewStdevs = perView.map((v) => (Number.isFinite(v.stdev) ? v.stdev : 0));
  const maxPerViewStdev = viewStdevs.length ? Math.max(...viewStdevs) : 0;
  // 「确定性」判定必须容忍浮点求和误差：重复渲染同一输入时 stdev 常落在 1e-16 量级
  // （mean/max 的浮点累加顺序差异），用严格 === 0 会把它误报成「有波动」。
  // 另外必须要求**至少 2 次运行**：单次运行的 stdev 无意义（measureScoreNoise 对 n<2 返回 0），
  // 否则会把「只跑了一次」说成「完全确定」。
  const FLOAT_EPS = 1e-12;
  const overallStdev = Number.isFinite(overall.stdev) ? overall.stdev : 0;
  const enoughRuns = runs.length >= 2 && overall.usable === true;
  const deterministic = enoughRuns && overallStdev <= FLOAT_EPS && maxPerViewStdev <= FLOAT_EPS;
  // 建议阈值取两者中更保守者：总分增益按总分 σ，逐视角容差按**最大的逐视角 σ**。
  const suggestedMinScoreGain = Math.max(DEFAULT_POLICY.minScoreGain, overall.suggestedMinScoreGain ?? DEFAULT_POLICY.minScoreGain);
  const suggestedPerView = Math.max(DEFAULT_POLICY.perViewRegressionTolerance, 3 * maxPerViewStdev);
  return {
    schema: CALIBRATION_SCHEMA,
    generatedAt: nowIso(),
    width, source,
    runs: runs.length,
    overall: {
      mean: overall.mean, stdev: overall.stdev, max: overall.max, p95: overall.p95,
      spread: overalls.length ? Math.max(...overalls) - Math.min(...overalls) : null,
      usable: overall.usable,
    },
    perView,
    maxPerViewStdev,
    deterministic,
    suggested: {
      minScoreGain: Number(suggestedMinScoreGain.toFixed(6)),
      perViewRegressionTolerance: Number(suggestedPerView.toFixed(6)),
    },
    developmentDefaults: {
      minScoreGain: DEFAULT_POLICY.minScoreGain,
      perViewRegressionTolerance: DEFAULT_POLICY.perViewRegressionTolerance,
    },
    note: '同一模型 + 同一批照片 + 固定相机重复渲染的评分离散度；不是逐件还原精度。',
  };
}

export async function calibrate({ ctx, runs = 5, width = 320, noBrowser = false, writePolicy = false, runner = runFixed, log = console.log }) {
  const measured = await measureRuns({ ctx, runs, width, noBrowser, runner, log });
  const summary = summarizeNoise(measured, { width, source: noBrowser ? 'cpu-approx' : 'render' });
  const outFile = writeJsonAtomic(path.join(ctx.sessionDir, 'optimize', 'noise.json'), {
    ...summary,
    samples: measured.map((m) => ({ index: m.index, overall: m.overall, gatePassed: m.gatePassed, outDir: m.outDir })),
  });
  let policyWrite = null;
  if (writePolicy) {
    const policyFile = path.join(ctx.sessionDir, 'optimize.json');
    const existing = readJsonSafe(policyFile);
    const next = {
      ...(existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {}),
      minScoreGain: summary.suggested.minScoreGain,
      perViewRegressionTolerance: summary.suggested.perViewRegressionTolerance,
      _calibratedAt: summary.generatedAt,
      _calibratedFrom: 'optimize/noise.json',
    };
    policyWrite = writeJsonAtomic(policyFile, next);
  }
  return { summary, noiseFile: outFile, policyFile: policyWrite, measured };
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href;
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help || !opts.sessionId) {
    console.log(USAGE);
    process.exit(opts.help ? 0 : 2);
  }
  const repoRoot = process.cwd();
  const layout = resolveLoopPaths({
    repoRoot,
    workRoot: opts.workRoot ? path.resolve(opts.workRoot) : null,
    sessionId: opts.sessionId,
  });
  if (!fs.existsSync(layout.modelFile)) {
    console.error(`缺少会话模型：${layout.modelFile}`);
    process.exit(3);
  }
  if (!fs.existsSync(layout.manifestFile)) {
    console.error(`缺少照片清单：${layout.manifestFile}`);
    process.exit(3);
  }
  const ctx = {
    repoRoot, sessionDir: layout.sessionDir, modelFile: layout.modelFile,
    manifestFile: layout.manifestFile, photosDir: layout.photosDir,
  };
  const quiet = opts.json;
  const out = await calibrate({
    ctx, runs: opts.runs, width: opts.width, noBrowser: opts.noBrowser, writePolicy: opts.writePolicy,
    log: quiet ? () => {} : (m) => console.log(m),
  });
  if (quiet) {
    process.stdout.write(`${JSON.stringify({ summary: out.summary, noiseFile: relPosix(repoRoot, out.noiseFile), policyFile: out.policyFile ? relPosix(repoRoot, out.policyFile) : null }, null, 2)}\n`);
  } else {
    const s = out.summary;
    console.log('');
    console.log(`结论：${s.runs} 次重复渲染 ${s.deterministic ? '完全确定（stdev=0）' : `存在波动（总分 σ=${s.overall.stdev}）`}`);
    console.log(`  总分：mean=${s.overall.mean} σ=${s.overall.stdev} p95=${s.overall.p95}`);
    console.log(`  逐视角最大 σ=${s.maxPerViewStdev}`);
    console.log(`  开发起点 minScoreGain=${s.developmentDefaults.minScoreGain} / tolerance=${s.developmentDefaults.perViewRegressionTolerance}`);
    console.log(`  标定建议 minScoreGain=${s.suggested.minScoreGain} / tolerance=${s.suggested.perViewRegressionTolerance}`);
    console.log(`  样本已写入 ${relPosix(repoRoot, out.noiseFile)}`);
    if (out.policyFile) console.log(`  已写入会话策略 ${relPosix(repoRoot, out.policyFile)}（后续 optimize 会用它）`);
    else console.log('  未写会话策略（如要冻结，加 --write-policy）');
  }
}
