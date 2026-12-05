#!/usr/bin/env node
// tools/photo-optimize.mjs —— 照片优化闭环的真实接线层（S07–S09 的产品链路）
//
// 这一层只做「注入」：把真实的目录、真实的诊断、真实的修订规则、真实的 validate/diff
// 与真实的 store 提交接到 `src/core/optimize/optimizer.js` 的通用循环上。
// 控制流（预算/去重/停止/恢复）全部在 optimizer 里，不在本文件重复实现。
//
// 三条不可退让的边界：
//   1. **试算不写正式模型**：候选只落 `optimize/candidates/<id>/`，评估用的 diff/validate
//      也指向该目录。正式 `store.writeModel` 只在采纳事务里被调用一次。
//   2. **评估用固定相机与同一批照片/掩膜**：候选目录里的照片是正式照片的字节副本，
//      清单原样复制，diff 参数固定（同一 width / mode / roll），不允许逐候选择优机位。
//   3. **停止优化 ≠ 交付**：本模块只产出优化结论与候选回执，从不写 `delivery.formal`。
//
// 用法见 `tools/photo-loop.mjs <session> optimize`；也可被测试直接 import。

import fs from 'node:fs';
import path from 'node:path';

import {
  runFixed, readJsonSafe, readJsonFile, writeJsonAtomic, ensureDir, nowIso, sha256Bytes, relPosix, listRuns,
  currentBindings, manifestDigestOf, modelInputs, manifestInputs, engineInputs, inputDigestOf, newRunId, RUN_SCHEMA, LOOP_PROTOCOL,
} from './photo-loop/protocol.mjs';
import { evaluateValidate, evaluateDiff } from './photo-loop/gates.mjs';
import { pickBoundDiffReport, pickRenderedDiagnose } from './photo-loop/stages.mjs';
import { summarizeSession } from './photo-loop/gates.mjs';
import { loadCatalog } from './photo-loop-executors.mjs';

import {
  buildOptimizationSnapshot, invalidateEvidence,
  DEFAULT_POLICY, measureScoreNoise,
  createCandidateWorkspace, candidateWorkspaceDigest,
  createCandidateEvaluator, withStructure, normalizeValidate, normalizeDiffReport,
  beginTransaction, commitTransaction, recoverTransactions, listTransactions, checkCas, modelShaOf,
  runOptimization, createCheckpointStore, OPTIMIZE_RUN_SCHEMA,
} from '../src/core/optimize/index.js';
import { reviseFromDiagnosis, buildRevisionState, deriveInventory, inventoryDigest, modelRevisionHash } from '../src/core/photo-revise.js';
import { compileSymmetryCandidate } from '../src/core/revise-symmetry.js';

export const OPTIMIZE_CLI_PROTOCOL = 'photo-optimize@1.0.0';

/** 参与打分的照片 kind（与 photo-loop gates 的判定同口径）。 */
const SCORED_KINDS = new Set(['exterior', 'bottom', 'detail', 'manual']);

/** 优化目录布局（全部在会话目录下、但都不在 photos//runs//exports/ 里）。 */
export function optimizePaths(sessionDir) {
  const dir = path.join(sessionDir, 'optimize');
  return {
    dir,
    candidatesRoot: path.join(dir, 'candidates'),
    checkpointFile: path.join(dir, 'checkpoint.json'),
    runFile: path.join(dir, 'optimize-run.json'),
    baselineDir: path.join(dir, 'baseline'),
    txDir: path.join(sessionDir, 'transactions'),
  };
}

/** 目录对象缓存（与 executors 同源，避免每次任务重读 3MB）。 */
let catalogCache = null;
function catalogFor(repoRoot) {
  if (!catalogCache || catalogCache.root !== repoRoot) catalogCache = { root: repoRoot, cat: loadCatalog(repoRoot) };
  return catalogCache.cat;
}

/**
 * 真实评估：结构（validate）+ 真实网格多视角（diff）。
 *
 * 相机与清单由调用方固定，**候选之间不可覆盖**——「不能每个候选各选最优相机」是 PRD FR-05 的硬要求。
 */
export function createNormalizedEvaluator({
  repoRoot, runner = runFixed, noBrowser = false, manifestFile, photosDir, onDiff = null,
} = {}) {
  const runValidateOn = async (modelFile, logDir) => {
    const r = await runner('validate', {
      model: modelFile, photos: fs.existsSync(manifestFile) ? manifestFile : null,
    }, { cwd: repoRoot, timeoutMs: 300000, ...(logDir ? { logFile: path.join(logDir, 'validate.log') } : {}) });
    let raw = null;
    try { raw = JSON.parse(r.stdout); } catch { raw = null; }
    if (!raw) throw new Error(`validate 输出无法解析（exit ${r.exitCode}）：${String(r.stderr || '').slice(-300)}`);
    return raw;
  };
  const runDiffOn = async ({ modelFile, manifest, dir, outDir }) => {
    ensureDir(outDir);
    const r = await runner('diff', { model: modelFile, photos: manifest, dir, outDir }, {
      cwd: repoRoot, timeoutMs: 900000, logFile: path.join(outDir, 'diff.log'),
    });
    const report = readJsonSafe(path.join(outDir, 'report.json'));
    if (!report) throw new Error(`diff 没有产出 report.json（exit ${r.exitCode}）：${String(r.stderr || '').slice(-300)}`);
    return report;
  };
  return async function evaluateNormalized({ modelFile, manifest = manifestFile, dir = photosDir, outDir }) {
    const raw = await runValidateOn(modelFile, outDir);
    const structure = normalizeValidate(raw);
    const t0 = Date.now();
    const report = await runDiffOn({ modelFile, manifest, dir, outDir });
    if (typeof onDiff === 'function') onDiff({ outDir, ms: Date.now() - t0 });
    // `rawReport` / `rawValidate` 只给优化器内部与证据登记用；落盘结论前会被裁掉。
    return {
      ...withStructure(normalizeDiffReport(report, {
        source: noBrowser ? 'cpu-approx' : 'render',
        reportFile: relPosix(repoRoot, path.join(outDir, 'report.json')),
      }), structure),
      rawReport: report,
      rawValidate: raw,
    };
  };
}

/**
 * 跑一次优化。
 *
 * @param {object} opts
 * @param {object} opts.ctx photo-loop 的阶段上下文（含 sessionDir/modelFile/photosDir/manifestFile/opts）
 * @param {object} opts.store session-store（提交走 `store.writeModel`；不传则直接写文件）
 * @param {Function} [opts.shouldCancel]
 * @param {object} [opts.overrides] 测试注入：{ evaluate, generate, now }
 * @returns {Promise<object>} 优化结论（可直接写 status / 回给页面）
 */
export async function runOptimize({
  ctx, store = null, shouldCancel = () => false, overrides = {}, log = null,
} = {}) {
  if (!ctx?.sessionDir) throw new Error('runOptimize 需要 ctx.sessionDir');
  const say = typeof log === 'function' ? log : (m) => ctx.log?.(m);
  const repoRoot = ctx.repoRoot;
  const sessionDir = ctx.sessionDir;
  const paths = optimizePaths(sessionDir);
  ensureDir(paths.dir);
  ensureDir(paths.candidatesRoot);
  ensureDir(paths.baselineDir);

  const opt = ctx.opts || {};
  // 会话级优化配置（`<sessionDir>/optimize.json`）：页面主界面不堆内部参数，
  // 需要调预算/每轮动作数时由会话配置提供，而不是让用户逐个填。
  const sessionConfig = (() => {
    const parsed = readJsonSafe(path.join(sessionDir, 'optimize.json'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  })();
  const pick = (key, fallback = undefined) => (opt[key] !== undefined ? opt[key] : (sessionConfig[key] !== undefined ? sessionConfig[key] : fallback));
  const objective = ['appearance', 'structure-repair', 'bom'].includes(opt.objective) ? opt.objective : 'appearance';
  const policy = {
    ...DEFAULT_POLICY,
    ...(Number.isFinite(pick('maxRounds')) ? { maxRounds: pick('maxRounds') } : {}),
    ...(Number.isFinite(pick('maxCandidatesPerRound')) ? { maxCandidatesPerRound: pick('maxCandidatesPerRound') } : {}),
    ...(Number.isFinite(pick('patience')) ? { patience: pick('patience') } : {}),
    ...(Number.isFinite(pick('maxElapsedMs')) ? { maxElapsedMs: pick('maxElapsedMs') } : {}),
    ...(Number.isFinite(pick('maxFinalRenderCalls')) ? { maxFinalRenderCalls: pick('maxFinalRenderCalls') } : {}),
    ...(Number.isFinite(pick('minScoreGain')) ? { minScoreGain: pick('minScoreGain') } : {}),
    ...(Number.isFinite(pick('perViewRegressionTolerance')) ? { perViewRegressionTolerance: pick('perViewRegressionTolerance') } : {}),
  };
  const width = Number.isFinite(pick('renderWidth')) ? pick('renderWidth') : 320;
  const noBrowser = (pick('noBrowser') === true);
  // 逐规则修订预算也走同一套会话配置（例如 R3 每轮修几件）。
  for (const key of ['reviseMaxActions', 'reviseMaxActionsByRule', 'cantileverMinDelta', 'allowCantileverAdjust', 'isolateSafeModules', 'allowColorCorrection', 'symmetryMaxAdd', 'assumeSymmetry', 'symmetryAxis', 'render', 'minValidPhotos', 'maxDegraded']) {
    if (opt[key] === undefined && sessionConfig[key] !== undefined) opt[key] = sessionConfig[key];
  }

  // —— 前置检查：缺输入是「缺输入」，不是「用法错误」——
  // 旧实现直接 `readJsonFile(ctx.modelFile)`，缺模型时抛 ENOENT 冒到 CLI 层，退出码变成 2
  // （用法错误）。PRD 的状态语义要求缺输入 → `needs-input`（退出码 3），并且要给出可读原因。
  const blocking = [];
  if (!fs.existsSync(ctx.modelFile)) blocking.push({ code: 'model-missing', detail: `会话里没有模型：${relPosix(repoRoot, ctx.modelFile)}（模型由智能体/Harness 写入，优化器不代造）` });
  if (!fs.existsSync(ctx.manifestFile)) blocking.push({ code: 'manifest-missing', detail: `没有照片清单：${relPosix(repoRoot, ctx.manifestFile)}（先跑 photo-loop inspect --init，或 --photos 指定人工清单）` });
  if (blocking.length) {
    const result = {
      schema: OPTIMIZE_RUN_SCHEMA, protocol: OPTIMIZE_CLI_PROTOCOL,
      runId: 'opt-blocked', sessionId: ctx.sessionId,
      status: 'needs-input', stopReason: 'missing-evidence',
      stopDetail: blocking.map((b) => b.detail).join('；'),
      blocking, objective, policy: { ...policy },
      budget: { maxRounds: policy.maxRounds, maxCandidatesPerRound: policy.maxCandidatesPerRound, patience: policy.patience },
      used: { rounds: 0, candidates: 0, finalRenderCalls: 0, elapsedMs: 0 },
      baseline: null, best: null, rounds: [], receipts: [], seenHashes: [],
      deliveryEligible: false, writtenAt: nowIso(), evidenceRuns: [],
    };
    writeJsonAtomic(paths.runFile, result);
    say(`优化前置未满足：${result.stopDetail}`);
    return result;
  }

  // —— 0. 崩溃恢复：先裁决上次未完成的事务（不猜、不重复写）——
  const recovery = recoverTransactions({
    txDir: paths.txDir,
    readModel: () => JSON.parse(fs.readFileSync(ctx.modelFile, 'utf8')),
  });
  for (const r of recovery.recovered) say(`恢复事务 ${r.txId}：${r.state}（${r.note}）`);

  // 模型/清单都不是合法 JSON 时同样是「缺可用输入」，不能把解析异常当崩溃。
  let model = null;
  let manifest = null;
  try { model = readJsonFile(ctx.modelFile); } catch (err) {
    blocking.push({ code: 'model-unreadable', detail: `模型不是合法 JSON：${String(err?.message || err).slice(0, 200)}` });
  }
  try { manifest = readJsonFile(ctx.manifestFile); } catch (err) {
    blocking.push({ code: 'manifest-unreadable', detail: `照片清单不是合法 JSON：${String(err?.message || err).slice(0, 200)}` });
  }
  if (blocking.length) {
    const result = {
      schema: OPTIMIZE_RUN_SCHEMA, protocol: OPTIMIZE_CLI_PROTOCOL,
      runId: 'opt-blocked', sessionId: ctx.sessionId,
      status: 'needs-input', stopReason: 'missing-evidence',
      stopDetail: blocking.map((b) => b.detail).join('；'),
      blocking, objective, policy: { ...policy },
      budget: { maxRounds: policy.maxRounds, maxCandidatesPerRound: policy.maxCandidatesPerRound, patience: policy.patience },
      used: { rounds: 0, candidates: 0, finalRenderCalls: 0, elapsedMs: 0 },
      baseline: null, best: null, rounds: [], receipts: [], seenHashes: [],
      deliveryEligible: false, writtenAt: nowIso(), evidenceRuns: [],
    };
    writeJsonAtomic(paths.runFile, result);
    say(`优化前置未满足：${result.stopDetail}`);
    return result;
  }
  const cat = catalogFor(repoRoot);
  // 备件来源：显式参数优先，其次会话目录下的 `spare.json`（会话级库存），最后空表。
  // 空表不是错误——它只意味着「不能换件/不能改色」，规则会如实 skipped(no-stock)，不凭空补件。
  const spare = Array.isArray(opt.spare) && opt.spare.length
    ? opt.spare
    : (() => {
      const file = path.join(sessionDir, 'spare.json');
      const parsed = readJsonSafe(file);
      return Array.isArray(parsed) ? parsed : [];
    })();
  const inventory = deriveInventory(model, cat, spare);
  const bindingsNow = currentBindings(ctx);

  // —— 1. 优化快照：内容绑定模型/照片/掩膜/机位/尺度/库存/目录/策略/算法 ——
  // `scale` 是**绝对尺度锚点**（不是本次量出来的尺寸）：调用方用 `--expected-dims` 声明了真实尺寸时，
  // 它进快照 digest；候选把模型改小（例如把 10 格宽换成 8 格）就会让 `scaleDigest` 失配，
  // `invalidateEvidence` 据此报 `scale-mismatch`，旧证据不能给改小后的模型继续作证。
  const snapshot = buildOptimizationSnapshot({
    model,
    modelSha: bindingsNow.modelSha,
    photos: manifest,
    photoSetHash: bindingsNow.photoHash,
    photosDir: ctx.photosDir,
    inventory,
    catalog: cat,
    policy,
    objective,
    scale: opt.expectedDims && typeof opt.expectedDims === 'object'
      ? { expected: opt.expectedDims, source: 'expected-dims' }
      : null,
    algorithm: {
      renderWidth: width, mode: 'joint', noBrowser,
      isolateSafeModules: opt.isolateSafeModules !== false,
      allowCantileverAdjust: opt.allowCantileverAdjust === true,
      allowColorCorrection: opt.allowColorCorrection !== false,
      spare: spare.map((s) => `${s.part}|${s.color}|${s.qty ?? 1}`).sort(),
    },
  });

  // —— 2. 基线评估（在正式会话上：当前模型的现有证据）——
  // 统一的评估入口：validate 与 diff 都在调用方给的文件上跑；相机/清单/掩膜固定，
  // 基线、候选、改后重评走**同一个**函数，避免三条路径各自漂移。
  const evaluateNormalized = createNormalizedEvaluator({
    repoRoot,
    runner: overrides.runner ?? runFixed,
    noBrowser,
    manifestFile: ctx.manifestFile,
    photosDir: ctx.photosDir,
    onDiff: overrides.onDiff ?? null,
  });

  // 基线评估（在正式会话上：当前模型的现有证据）。
  // 每轮调用都重跑一次基线：证据必须属于**当前**模型版本，不信任检查点里存的旧评估体。
  const baselineEvalRaw = await evaluateNormalized({ modelFile: ctx.modelFile, outDir: path.join(paths.baselineDir, 'r0') });
  // R3 的归因证据：当前模型+照片的 diff 报告。只放在局部变量里——
  // 它是几 MB 的逐像素归因，既不进 baseline（会被写进检查点），也不进落盘结论。
  let currentDiffReport = baselineEvalRaw.rawReport ?? null;
  const { rawReport: _baselineRaw, ...baselineEval } = baselineEvalRaw;
  const baselineModelSha = bindingsNow.modelSha;
  const baseline = {
    ...baselineEval,
    modelSha: baselineModelSha,
    modelObject: model,
    inventoryDigest: inventoryDigest(inventory),
  };
  // 基线证据登记：这样即便本轮没有接受任何候选，导出前置也有**当前版本**的真实证据，
  // 而不是只能引用「优化之前那次 diff」。
  const registeredRuns = [];
  try {
    registeredRuns.push(registerEvidenceRun(ctx, {
      stage: 'validate', raw: baselineEvalRaw.rawValidate,
      evaluation: evaluateValidate(baselineEvalRaw.rawValidate),
    }));
    registeredRuns.push(registerEvidenceRun(ctx, {
      stage: 'diff', raw: null, evaluation: evaluateDiff(baselineEvalRaw.rawReport, {
        minValidPhotos: Number.isFinite(opt.minValidPhotos) ? opt.minValidPhotos : 1,
        maxDegraded: Number.isFinite(opt.maxDegraded) ? opt.maxDegraded : 0,
      }),
      diffOutDir: path.join(paths.baselineDir, 'r0'),
    }));
  } catch (err) {
    say(`警告：基线证据登记失败（不影响优化结论）：${String(err?.message || err).slice(0, 200)}`);
  }

  // —— 重复渲染波动标定（PRD FR-05）——
  // 只有**测过**才谈 minScoreGain / 逐视角容差是否合理。来源优先级：
  //   1. 显式参数（调用方/会话 optimize.json 明确要用的值）
  //   2. 已标定的 `<sessionDir>/optimize/noise.json`（由 tools/calibrate-optimize-noise.mjs 产出）
  //   3. 策略开发起点值（并明确标记 noise.usable=false）
  let noise = { usable: false, samples: [] };
  if (overrides.noiseSamples) {
    noise = measureScoreNoise(overrides.noiseSamples);
  } else {
    const calibrated = readJsonSafe(path.join(paths.dir, 'noise.json'));
    if (calibrated && calibrated.schema === 'brickkit-optimize-noise/1' && calibrated.overall) {
      noise = {
        usable: calibrated.overall.usable === true,
        calibrated: true,
        runs: calibrated.runs ?? null,
        mean: calibrated.overall.mean ?? null,
        stdev: calibrated.overall.stdev ?? null,
        p95: calibrated.overall.p95 ?? null,
        maxPerViewStdev: calibrated.maxPerViewStdev ?? null,
        deterministic: calibrated.deterministic === true,
        suggested: calibrated.suggested ?? null,
        generatedAt: calibrated.generatedAt ?? null,
        width: calibrated.width ?? null,
        source: calibrated.source ?? null,
      };
    }
  }
  // 标定值只填**未显式指定**的项：显式配置永远优先（否则用户无法覆盖标定结果）。
  // 注意「未指定」必须按**是否为有限数**判断：CLI 的 numeric() 缺省返回 null，
  // 用 `=== undefined` 会把 null 当成「显式给了值」，标定结果就永远应用不上（实测踩到）。
  const explicitGain = Number.isFinite(opt.minScoreGain);
  const explicitTolerance = Number.isFinite(opt.perViewRegressionTolerance);
  if (noise.usable && noise.suggested) {
    noise.effective = {};
    if (!explicitGain && Number.isFinite(noise.suggested.minScoreGain)) {
      policy.minScoreGain = noise.suggested.minScoreGain;
      noise.effective.minScoreGain = { value: policy.minScoreGain, from: 'calibration' };
    } else {
      noise.effective.minScoreGain = { value: policy.minScoreGain, from: explicitGain ? 'explicit' : 'development-default' };
    }
    if (!explicitTolerance && Number.isFinite(noise.suggested.perViewRegressionTolerance)) {
      policy.perViewRegressionTolerance = noise.suggested.perViewRegressionTolerance;
      noise.effective.perViewRegressionTolerance = { value: policy.perViewRegressionTolerance, from: 'calibration' };
    } else {
      noise.effective.perViewRegressionTolerance = { value: policy.perViewRegressionTolerance, from: explicitTolerance ? 'explicit' : 'development-default' };
    }
    // 标定宽度必须与本次比较宽度一致，否则波动结论不适用（不同分辨率下像素级指标不可直接比）。
    if (Number.isFinite(noise.width) && noise.width !== width) {
      noise.mismatchedWidth = true;
      noise.note = `标定宽度 ${noise.width} 与本轮比较宽度 ${width} 不一致：波动结论不适用，已退回开发起点值`;
      if (!explicitGain) noise.effective.minScoreGain = { value: policy.minScoreGain, from: 'development-default(width-mismatch)' };
      if (!explicitTolerance) noise.effective.perViewRegressionTolerance = { value: policy.perViewRegressionTolerance, from: 'development-default(width-mismatch)' };
      policy.minScoreGain = Number.isFinite(opt.minScoreGain) ? opt.minScoreGain : DEFAULT_POLICY.minScoreGain;
      policy.perViewRegressionTolerance = Number.isFinite(opt.perViewRegressionTolerance) ? opt.perViewRegressionTolerance : DEFAULT_POLICY.perViewRegressionTolerance;
    }
  }

  // —— 3. 诊断：R1/R2/R4 的证据来源（默认 no-render：层厚处方会被如实跳过）——
  const diagnoseFor = async ({ modelFile, outDir }) => {
    ensureDir(outDir);
    const out = path.join(outDir, 'diagnose.json');
    const r = await (overrides.runner ?? runFixed)('convert-diagnose', {
      model: modelFile, photos: ctx.manifestFile, dir: ctx.photosDir, out,
      render: opt.render === true,
    }, { cwd: repoRoot, timeoutMs: 600000, logFile: path.join(outDir, 'diagnose.log') });
    const diag = readJsonSafe(out);
    if (!diag) throw new Error(`convert-diagnose 没有产出诊断（exit ${r.exitCode}）：${String(r.stderr || '').slice(-300)}`);
    return diag;
  };

  // —— 4. 候选生成：R1–R4（动作管线）+ 对称（独立候选）——
  const seen = new Set();
  const generate = overrides.generate ?? (async ({ round, model: currentModel, baseline: currentBaseline }) => {
    const roundDir = ensureDir(path.join(paths.dir, `round-${round}`));
    const modelFile = path.join(roundDir, 'current.brick.json');
    const workingModel = currentModel ?? readJsonFile(modelFile);
    fs.writeFileSync(modelFile, `${JSON.stringify(workingModel, null, 2)}\n`, 'utf8');
    let diagnose;
    try {
      diagnose = await diagnoseFor({ modelFile, outDir: roundDir });
    } catch (err) {
      return { candidates: [], stop: { reason: 'missing-evidence', detail: `诊断失败，无法生成候选：${String(err?.message || err).slice(0, 300)}` } };
    }
    // R3 证据：必须是**与当前模型+照片绑定的** diff 报告。
    // 优先级：显式注入 > 当前模型最近一次真实评估（本地变量，随基线/重评刷新）> runs/ 历史绑定报告。
    // 候选自己的评估报告**不回流**当证据（那是另一个模型的内容）。
    const runs = listRuns(ctx.runsDir).runs;
    const boundDiff = opt.diffReport
      ?? currentDiffReport
      ?? pickBoundDiffReport(runs, {
        modelSha: currentBaseline?.modelSha ?? null,
        photoHash: bindingsNow.photoHash,
        manifestDigest: bindingsNow.manifestDigest,
      })?.report
      ?? null;

    const candidates = [];
    const reviseOpts = {
      spare,
      diagnosis: diagnose,
      ...(boundDiff ? { diffReport: boundDiff } : {}),
      isolateSafeModules: opt.isolateSafeModules !== false,
      allowCantileverAdjust: opt.allowCantileverAdjust === true,
      ...(opt.allowColorCorrection === false ? { allowColorCorrection: false } : {}),
      ...(Number.isFinite(opt.reviseMaxActions) ? { maxActions: opt.reviseMaxActions } : {}),
      ...(opt.reviseMaxActionsByRule ? { maxActionsByRule: opt.reviseMaxActionsByRule } : {}),
      ...(Number.isFinite(opt.cantileverMinDelta) ? { cantileverMinDelta: opt.cantileverMinDelta } : {}),
      ...(opt.allowBomStock === true ? { allowBomStock: true } : {}),
    };
    const pre = buildRevisionState(workingModel, cat, { spare });
    const rev = reviseFromDiagnosis(workingModel, diagnose, cat, {
      ...reviseOpts,
      ...(pre.ok ? { expectedStateHash: pre.stateHash, expectedInventoryDigest: pre.inventoryDigest } : {}),
    });
    const ruleReport = rev.plan?.ruleReport ?? [];

    if (rev.changed > 0) {
      const candidateSha = modelShaOf(rev.model);
      candidates.push({
        candidateId: `r${round}-actions`,
        rule: (rev.plan?.rules || []).filter((r) => (rev.applied || []).some((a) => (rev.attribution?.[a.actionId]?.rule ?? a.rule) === r)).join('+') || 'R1-R4',
        model: rev.model,
        modelSha: candidateSha,
        actions: (rev.applied || []).map((a) => ({ actionId: a.actionId, rule: rev.attribution?.[a.actionId]?.rule ?? null, target: a.target?.partInstanceId ?? null })),
        actionDigest: rev.plan?.planHash ?? null,
        inventoryBeforeDigest: rev.inventoryDigestBefore ?? null,
        inventoryAfterDigest: rev.inventoryDigestAfter ?? null,
        evidenceRefs: [
          ...(rev.plan?.bands || []).slice(0, 8).map((b) => `layerProfile#${b.band}`),
          ...(boundDiff ? ['diff:colorMismatchParts'] : []),
        ],
        ruleReport,
        skipped: rev.skipped || [],
        rejected: rev.rejected || [],
      });
    }

    // 对称补件：独立候选（不进动作管线），必须自带对称证据。
    const sym = compileSymmetryCandidate(workingModel, cat, boundDiff, {
      diagnosis: diagnose,
      spare,
      maxAdd: Number.isFinite(opt.symmetryMaxAdd) ? opt.symmetryMaxAdd : 4,
      isolateSafeModules: opt.isolateSafeModules !== false,
      ...(opt.assumeSymmetry === true ? { constraint: { assumeSymmetry: true, axis: opt.symmetryAxis || 'x' } } : {}),
    });
    if (sym.ok) {
      candidates.push({
        candidateId: `r${round}-symmetry`,
        rule: 'SYM',
        model: sym.model,
        modelSha: modelShaOf(sym.model),
        actions: sym.added.map((p) => ({ actionId: `sym:${p.id}`, rule: 'SYM', target: p.id })),
        actionDigest: modelRevisionHash(sym.model),
        inventoryBeforeDigest: rev.inventoryDigestAfter ?? null,
        inventoryAfterDigest: null,
        evidenceRefs: [`symmetry:${sym.evidence.source}`],
        ruleReport: [sym.ruleReport],
        skipped: sym.skipped,
        rejected: [],
      });
    }

    const stop = candidates.length
      ? null
      : {
        reason: ruleReport.every((r) => r.executable === false) ? 'missing-evidence' : 'no-improving-candidate',
        detail: candidatesDetail({ ruleReport, sym, rev }),
      };
    return { candidates, stop, evidence: { diagnose, diffReport: boundDiff } };
  });

  // —— 5. 候选评估：隔离副本 + 真实 validate + 真实多视角 diff ——
  const evaluateCandidate = overrides.evaluateCandidate ?? (async ({ candidate, round }) => {
    const ws = createCandidateWorkspace({
      sessionDir,
      candidatesRoot: paths.candidatesRoot,
      candidateId: `${candidate.candidateId}-r${round}`,
      model: candidate.model,
      manifest,
      photosDir: ctx.photosDir,
    });
    const evaluation = await evaluateNormalized({
      modelFile: ws.modelFile,
      manifest: ws.manifestFile,
      dir: ws.photosDir,
      outDir: ws.outDir,
    });
    // 候选的报告是「另一个模型」的证据，只能用于本次比较，不得成为下一轮的 R3 归因来源。
    const { rawReport: _candRaw, ...candidateEval } = evaluation;
    return {
      ...candidateEval,
      workspace: { dir: relPosix(sessionDir, ws.dir), digest: candidateWorkspaceDigest(ws), copiedPhotos: ws.copiedPhotos?.length ?? 0 },
    };
  });

  // —— 6. 提交：CAS + 写前日志 + store.writeModel ——
  const commitCandidate = overrides.commitCandidate ?? (async ({ candidate, evaluation, receipt, baseline: currentBaseline }) => {
    const currentModel = readJsonFile(ctx.modelFile);
    const cas = checkCas({
      expected: { modelSha: currentBaseline?.modelSha ?? null, photoSetHash: bindingsNow.photoHash, manifestDigest: bindingsNow.manifestDigest },
      current: { modelSha: modelShaOf(currentModel), photoSetHash: bindingsNow.photoHash, manifestDigest: bindingsNow.manifestDigest },
    });
    if (!cas.ok) return { ok: false, conflicts: cas.conflicts, reasons: cas.reasons, committedModelSha: null };
    const tx = beginTransaction({
      txDir: paths.txDir,
      txId: `opt-${candidate.candidateId}-${Date.now().toString(36)}`,
      parentModel: currentModel,
      candidateModel: candidate.model,
      receipt,
      expected: { modelSha: currentBaseline?.modelSha ?? modelShaOf(currentModel), photoSetHash: bindingsNow.photoHash, manifestDigest: bindingsNow.manifestDigest },
    });
    const res = commitTransaction({
      tx,
      writeModel: (m) => {
        const text = `${JSON.stringify(m, null, 2)}\n`;
        if (store && typeof store.writeModel === 'function') store.writeModel(text);
        else fs.writeFileSync(ctx.modelFile, text, 'utf8');
      },
      readModel: () => JSON.parse(fs.readFileSync(ctx.modelFile, 'utf8')),
    });
    return { ok: res.ok, committedModelSha: res.committedModelSha, conflicts: res.conflicts, reasons: res.reasons };
  });

  // —— 7. 接受后重诊断 + 重评分（用新版本生成下一轮候选）——
  const refreshBaseline = overrides.refreshBaseline ?? (async ({ modelSha: committedSha, candidate, round }) => {
    const label = `after-${round}`;
    const outDir = path.join(paths.baselineDir, label);
    const raw = await evaluateNormalized({
      modelFile: ctx.modelFile,
      outDir,
    });
    // 采纳后重新评估的是**新版本模型**：它的报告就是下一轮的 R3 归因证据。
    currentDiffReport = raw.rawReport ?? null;
    // 同时登记成当前版本的有效证据（S10/AC-13）：采纳后导出的必须是这一版的 validate/diff。
    try {
      registeredRuns.push(registerEvidenceRun(ctx, {
        stage: 'validate', raw: raw.rawValidate, evaluation: evaluateValidate(raw.rawValidate),
      }));
      registeredRuns.push(registerEvidenceRun(ctx, {
        stage: 'diff', raw: null,
        evaluation: evaluateDiff(raw.rawReport, {
          minValidPhotos: Number.isFinite(opt.minValidPhotos) ? opt.minValidPhotos : 1,
          maxDegraded: Number.isFinite(opt.maxDegraded) ? opt.maxDegraded : 0,
        }),
        diffOutDir: outDir,
      }));
    } catch (err) {
      say(`警告：采纳后证据登记失败（模型已是新版本，但导出前置可能不满足）：${String(err?.message || err).slice(0, 200)}`);
    }
    const { rawReport: _refreshedRaw, rawValidate: _refreshedValidate, ...evaluation } = raw;
    return { model: candidate.model, evaluation: { ...evaluation, modelSha: committedSha } };
  });

  const checkpoint = createCheckpointStore({ file: paths.checkpointFile });
  const runId = `opt-${sha256Bytes(Buffer.from(`${bindingsNow.modelSha}|${snapshot.digest}|${objective}`, 'utf8')).slice(0, 12)}`;

  const startedAt = Date.now();
  const result = await runOptimization({
    runId,
    objective,
    policy,
    snapshot,
    baseline,
    generateCandidates: generate,
    evaluateCandidate,
    commitCandidate,
    refreshBaseline,
    checkpoint,
    shouldCancel,
    resume: opt.resume !== false,
    log: (m) => say(m),
  });

  // —— 8. 落盘优化结论（与 status.json 分开：优化状态 ≠ 会话交付状态）——
  const output = {
    ...result,
    schema: OPTIMIZE_RUN_SCHEMA,
    protocol: OPTIMIZE_CLI_PROTOCOL,
    sessionId: ctx.sessionId,
    writtenAt: nowIso(),
    elapsedMsReal: Date.now() - startedAt,
    snapshot: {
      digest: snapshot.digest, modelSha: snapshot.modelSha, photoSetHash: snapshot.photoSetHash,
      manifestDigest: snapshot.manifestDigest, inventoryDigest: snapshot.inventoryDigest,
      catalogDigest: snapshot.catalogDigest, policyDigest: snapshot.policyDigest,
    },
    noise,
    baseline: {
      modelSha: baseline.modelSha, overall: baseline.overall,
      structure: baseline.structure ? { errors: baseline.structure.errors, structuralTotal: baseline.structure.structuralTotal } : null,
      perView: (baseline.perView || []).map((v) => ({ id: v.id, score: v.score, degraded: v.degraded })),
    },
    // 「这份结论对哪套输入有效」的自检：快照自己校验自己必须是 valid。
    // 注意必须把**全部**绑定值一起传——少传一个字段会被 invalidateEvidence 判成
    // 「证据未绑定该维度，不可证明一致」，把一份有效快照误报成失效（实测踩到过）。
    evidenceValidity: invalidateEvidence(snapshot, {
      modelSha: snapshot.modelSha,
      photoSetHash: snapshot.photoSetHash,
      manifestDigest: snapshot.manifestDigest,
      maskDigests: (snapshot.maskDigests || []).map((m) => ({ id: m.id, file: m.file, sha256: m.sha256 })),
      poseDigest: snapshot.poseDigest,
      scaleDigest: snapshot.scaleDigest,
      inventoryDigest: snapshot.inventoryDigest,
      catalogDigest: snapshot.catalogDigest,
      policyDigest: snapshot.policyDigest,
      algorithmDigest: snapshot.algorithmDigest,
    }),
    transactions: listTransactions(paths.txDir).slice(0, 8).map((t) => ({ txId: t.txId, state: t.state, candidate: t.candidateModelSha?.slice(0, 12) ?? null })),
    candidatesDir: relPosix(sessionDir, paths.candidatesRoot),
    checkpointFile: relPosix(sessionDir, paths.checkpointFile),
    // 本次优化登记的有效证据 run（导出前置直接用它们；被拒候选不会产生任何登记）。
    evidenceRuns: registeredRuns.map((r) => ({ runId: r.runId, dir: relPosix(sessionDir, r.dir) })),
  };
  // `rawReport` 是 R3 的内部证据载体（几 MB 的逐像素归因），不进落盘结论。
  const stripRaw = (o) => {
    if (!o || typeof o !== 'object') return o;
    const { rawReport, ...rest } = o;
    return rest;
  };
  writeJsonAtomic(paths.runFile, {
    ...output,
    best: output.best ? { ...output.best, evaluation: stripRaw(output.best.evaluation) } : null,
  });
  return { ...output, best: output.best ? { ...output.best, evaluation: stripRaw(output.best.evaluation) } : null };
}

/**
 * 把一次真实评估登记成 photo-loop 的 evidence run（`runs/<runId>/…`）。
 *
 * 为什么必须做：`exportGate` 只认「与当前 modelSha/photoHash/manifestDigest 绑定的
 * validate/diff 证据 run」。优化器明明用真实 validate + 真实多视角 diff 评估了新模型，
 * 但结果只落在 `optimize/` 下——于是采纳之后导出会被判「没有绑定证据」，
 * 用户看到的模型是新的、证据却还是旧的。这一段把两者接上（PRD S10 / AC-13）。
 *
 * 写入形状与 `runStage` 完全一致（status/bindings/outputs.sha256），
 * 因此 `findEvidenceRun` / `inspectEvidenceOfRun` 的篡改复核同样生效。
 */
function registerEvidenceRun(ctx, { stage, modelFile, raw, evaluation, diffOutDir = null }) {
  const bindings = currentBindings(ctx);
  const inputs = [
    ...modelInputs(ctx),
    ...manifestInputs(ctx),
    ...engineInputs(ctx),
  ];
  const inputDigest = inputDigestOf(inputs);
  const runId = newRunId(stage, inputDigest);
  const dir = ensureDir(path.join(ctx.runsDir, runId));
  const record = {
    schemaVersion: RUN_SCHEMA,
    runId, stage, sessionId: ctx.sessionId,
    status: 'ok',
    startedAt: nowIso(), endedAt: nowIso(),
    pid: process.pid,
    instanceId: null,
    protocolVersion: LOOP_PROTOCOL,
    inputDigest,
    inputs: inputs.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256, exists: f.exists })),
    bindings: {
      modelSha: bindings.modelSha, modelN: bindings.modelN,
      photoHash: bindings.photoHash, photoCount: bindings.photoCount,
      manifestDigest: bindings.manifestDigest ?? null,
    },
    outputs: [], commands: [], exitCode: 0, error: null, nextStage: null,
    params: { registeredBy: 'photo-optimize' },
    summary: stage === 'validate' ? { evaluation } : { evaluation },
  };
  writeJsonAtomic(path.join(dir, 'run.json'), record);

  const outputs = [];
  if (stage === 'validate') {
    const file = path.join(dir, 'validate.json');
    writeJsonAtomic(file, { generatedAt: nowIso(), exitCode: 0, evaluation, raw });
    outputs.push({ path: relPosix(ctx.repoRoot, file), bytes: fs.statSync(file).size, sha256: sha256Bytes(fs.readFileSync(file)) });
  } else {
    // diff.summary.json 是 runStage 写的证据文件；report.json 必须放在 <dir>/diff/ 下。
    const file = path.join(dir, 'diff.summary.json');
    writeJsonAtomic(file, { generatedAt: nowIso(), exitCode: 0, evaluation });
    outputs.push({ path: relPosix(ctx.repoRoot, file), bytes: fs.statSync(file).size, sha256: sha256Bytes(fs.readFileSync(file)) });
    if (diffOutDir) {
      const src = path.join(diffOutDir, 'report.json');
      if (fs.existsSync(src)) {
        const dstDir = ensureDir(path.join(dir, 'diff'));
        const dst = path.join(dstDir, 'report.json');
        fs.copyFileSync(src, dst);
        outputs.push({ path: relPosix(ctx.repoRoot, dst), bytes: fs.statSync(dst).size, sha256: sha256Bytes(fs.readFileSync(dst)) });
      }
    }
  }
  writeJsonAtomic(path.join(dir, 'run.json'), { ...record, outputs });
  return { runId, dir, outputs };
}

/** 生成侧「没有候选」时的可读说明：逐规则列出为什么没跑成。 */
function candidatesDetail({ ruleReport, sym, rev }) {  const parts = [];
  for (const r of ruleReport || []) {
    const reasons = (r.reasons || []).join(',') || 'no-evidence';
    parts.push(`${r.rule}: executable=${r.executable} evidence=${r.evidencePresent} [${reasons}]`);
  }
  if (sym && !sym.ok) parts.push(`SYM: ${(sym.ruleReport?.reasons || []).join(',') || sym.evidence?.codes?.join(',')}`);
  if (rev?.rejected?.length) parts.push(`修订被拒 ${rev.rejected.length} 条（${[...new Set(rev.rejected.map((x) => x.code))].join(',')}）`);
  return parts.join('；');
}
