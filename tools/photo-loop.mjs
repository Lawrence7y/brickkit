#!/usr/bin/env node
// tools/photo-loop.mjs —— 照片闭环编排器（W5）
//
// 一句话：把「照片 → 模型 → 校验/对账 → 有限修订 → 导出」串成**可复跑、可恢复、有指纹**的阶段机，
// 并且**严格区分**六种结论，绝不把「跳过了」「没证据」「排队中」「旧版本」写成成功。
//
// ── 阶段与顺序（固定，不可任意拼接）────────────────────────────────────────────
//   inspect  → scaffold? → validate → diagnose → diff → revise → export
//   · scaffold 是**脚手架占位骨架**，不是实物重建。纯照片模式产出的模型只能进
//     `loop/scaffold.brick.json`，必须显式 `--adopt-scaffold` 才会写进会话模型，且状态里永远带
//     `reconstruction: "scaffold-placeholder"`，导出阶段据此拒绝（"CLI 脚手架不能冒充实物重建"）。
//   · 有既有模型时走 inspect → validate → diagnose → diff → revise → export（脚手架可 `--with-scaffold` 附带）。
//
// ── 状态口径（`loopState` 五值，互斥）──────────────────────────────────────────
//   pose-unknown          机位未知/未标定（photo-init 的 az=0 **不算**校准通过）
//   evidence-missing      缺证据（照片文件缺失、哈希漂移、模型缺失、无可用打分照片…）
//   pending-confirmation  可继续：门禁尚未全部具备证据（还没跑 diff/validate，或纠正仍在队列）
//   validation-failed     有结论但不达标（validate 有 error / 6 个结构审计码非零，或 diff 双门槛未过）
//   completed             全部导出前置都通过（结构 + 视觉 + 机位 + 版本绑定）
//
// ── 安全边界 ─────────────────────────────────────────────────────────────────
//   · 所有外部命令走**固定命令集**（本文件 COMMANDS），参数一律数组、`shell: false`，
//     不拼接字符串、不接受任意命令/任意 argv 片段（含换行/控制字符的路径直接拒绝）。
//   · 不写 viewer / bench / photo-revise / core 内部；revise 只调用 photo-revise 的公开入口。
//   · `import` 本模块无副作用：不读 argv、不建目录、不 listen、不 exit。
//
// 用法与退出码见 §CLI（文件末尾）与 docs/photo-loop-implementation.md。


import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { stableHash } from '../src/core/session-store.js';
import { stageInspect, stageScaffold, stageValidate, stageDiagnose, stageDiff, stageRevise, stageExport, pickRenderedDiagnose } from './photo-loop/stages.mjs';
import { wantsOptimize, runOptimizeCli } from './photo-loop/optimize-cli.mjs';
import { engineInputs, manifestInputs, modelInputs, listRuns, currentBindings, fingerprintFiles, PhotoLoopError, STAGE_ORDER, ensureDir, recoverRuns, inputDigestOf, findReusableRun, newRunId, stageDir, RUN_SCHEMA, nowIso, LOOP_PROTOCOL, writeJsonAtomic, sha256Bytes, runFixed, REPO_ROOT, resolveLoopPaths, liveSessionOwner, createLoopContext, readJsonFile } from './photo-loop/protocol.mjs';
import { summarizeSession } from './photo-loop/gates.mjs';

export { REPO_ROOT, LOOP_PROTOCOL, STATUS_SCHEMA, RUN_SCHEMA, CLI_REL, LOOP_STATES, STAGE_ORDER, TASK_KINDS, STRUCTURAL_CODES, DIFF_THRESHOLD, POSE_CRITICAL_KINDS, POSE_FIELDS, PhotoLoopError, existsFile, readJsonFile, readJsonSafe, ensureDir, writeJsonAtomic, COMMANDS, assertArg, runFixed, parseCliJson, fingerprintFiles, inputDigestOf, classifyPhotoPose, resolveLoopPaths, liveSessionOwner, modelBinding, photoBinding, listRuns, findReusableRun, findEvidenceRun, inspectEvidenceOfRun, evidenceOfRun, tamperedEvidenceRuns, recoverRuns, newRunId, createLoopContext, mechanismsDigestOf, manifestDigestOf, currentBindings } from './photo-loop/protocol.mjs';
export { evaluatePose, evaluateValidate, evaluateDiff, deriveLoopState, collectPhotoEvidence, collectObservationCheck, evaluateExportGate, evaluateDeliveryGate, summarizeSession, findLatestRevisionRun, readCorrectionRows, summarizeCorrections } from './photo-loop/gates.mjs';
export { stageInspect, stageScaffold, stageValidate, stageDiagnose, stageDiff, pickRenderedDiagnose, stageRevise, matchCorrectionsToActions, clearExportedFiles, stageExport } from './photo-loop/stages.mjs';

// ------------------------------------------------------------------ 阶段调度

const STAGE_IMPL = {
  inspect: stageInspect,
  scaffold: stageScaffold,
  validate: stageValidate,
  diagnose: stageDiagnose,
  diff: stageDiff,
  revise: stageRevise,
  export: stageExport,
};

/**
 * 每个阶段的输入指纹清单（决定 reuse/stale）。
 * 除文件指纹外，**影响结果的阶段参数也必须进指纹**：备件表、纠正 key、导出子集、
 * `--render`、防真空阈值、`--adopt-scaffold`。否则改了 spare 仍会命中上次的 reused，
 * 把「这一轮的输入」和「上一轮的结论」混在一起（实测踩到过）。
 */
export function stageInputs(ctx, stage) {
  const engine = engineInputs(ctx);
  const params = stageParamsDigest(ctx, stage);
  const withParams = (list) => [...list, params];
  switch (stage) {
    case 'inspect':
      return withParams([...manifestInputs(ctx), ...modelInputs(ctx), ...engine]);
    case 'scaffold':
      return withParams([...manifestInputs(ctx), ...modelInputs(ctx), ...engine]);
    case 'validate':
      return withParams([...modelInputs(ctx), ...manifestInputs(ctx), ...engine]);
    case 'diagnose':
      return withParams([...modelInputs(ctx), ...manifestInputs(ctx), ...engine]);
    case 'diff':
      return withParams([...modelInputs(ctx), ...manifestInputs(ctx), ...engine, ...fingerprintFiles(ctx.repoRoot, ['dist/viewer.html', 'catalog/ldraw/manifest.json'])]);
    case 'revise': {
      // revise 的输入 = 模型 + 渲染口径诊断 + 备件表；诊断内容进指纹（换了诊断就必须重跑）。
      // 诊断必须绑定当前模型版本（与 stageRevise 同一口径），否则它不会被执行、也不该算输入。
      const { runs } = listRuns(ctx.runsDir);
      const rendered = pickRenderedDiagnose(runs, { modelSha: currentBindings(ctx).modelSha });
      return withParams([...modelInputs(ctx), ...(rendered ? fingerprintFiles(ctx.repoRoot, [rendered.file]) : []), ...engine]);
    }
    case 'export':
      return withParams([...modelInputs(ctx), ...manifestInputs(ctx), ...fingerprintFiles(ctx.repoRoot, ['dist/viewer.html']), ...engine]);
    default: throw new PhotoLoopError('unknown-stage', `未知阶段 ${stage}`);
  }
}

/**
 * 阶段参数的稳定摘要，作为一条「伪指纹」并入 inputs。
 * `path` 用 `#params:<stage>` 前缀，`sha256` 是该阶段参数的稳定哈希——这样 run.json 里
 * 仍能一眼看出「这一次的 digest 为什么会变」，而不是一个无来源的魔法值。
 */
export function stageParamsDigest(ctx, stage) {
  const opts = ctx.opts || {};
  const pick = (v) => (v === undefined ? null : v);
  const view = stage === 'revise'
    ? {
      spare: Array.isArray(opts.spare) ? opts.spare.map((s) => ({ part: pick(s?.part), color: pick(s?.color), qty: pick(s?.qty) })) : [],
      correctionKeys: Array.isArray(opts.correctionKeys) ? [...opts.correctionKeys].map(String).sort() : [],
      render: opts.render === true,
      // 逐规则开关必须进指纹：改了 allowCantileverAdjust / 模块隔离，结论就可能不同，
      // 不能命中上一次的 reused（否则「这一轮的输入」和「上一轮的结论」混在一起）。
      allowCantileverAdjust: opts.allowCantileverAdjust === true,
      allowColorCorrection: opts.allowColorCorrection !== false,
      isolateSafeModules: opts.isolateSafeModules !== false,
      reviseMaxActions: pick(opts.reviseMaxActions),
      reviseMaxActionsByRule: pick(opts.reviseMaxActionsByRule),
      cantileverMinDelta: pick(opts.cantileverMinDelta),
      allowBomStock: opts.allowBomStock === true,
    }
    : stage === 'export'
      ? { exportKinds: Array.isArray(opts.exportKinds) ? [...opts.exportKinds].map(String).sort() : null }
      : stage === 'diagnose'
        ? { render: opts.render === true }
        : stage === 'diff'
          ? { minValidPhotos: pick(opts.minValidPhotos), maxDegraded: pick(opts.maxDegraded) }
          : stage === 'inspect'
            ? { init: opts.init === true, calibrate: opts.calibrate === true, maxCalibrations: pick(opts.maxCalibrations), preset: pick(opts.preset), bom: pick(opts.bom) }
            : stage === 'scaffold'
              ? {
                adoptScaffold: opts.adoptScaffold === true,
                scaffoldRefModel: pick(opts.scaffoldRefModel),
                // 构型/尺度/掩膜口径都改变 scaffold 的结论，必须进指纹，否则改了参数仍会命中旧 run
                archetype: pick(opts.archetype),
                dimsBase: pick(opts.dimsBase),
                dims: pick(opts.dims),
                aspectXY: pick(opts.aspectXY),
                expectedDims: opts.expectedDims && typeof opts.expectedDims === 'object'
                  ? `${opts.expectedDims.xStuds}x${opts.expectedDims.zStuds}x${opts.expectedDims.yPlates}`
                  : null,
                whiteRescue: opts.whiteRescue === true,
              }
              : {};
  const digest = stableHash(view);
  return {
    path: `#params:${stage}`,
    abs: null,
    bytes: JSON.stringify(view).length,
    sha256: digest,
    exists: true,
  };
}

/**
 * 跑一个阶段：指纹 → 复用判定 → 崩溃恢复 → 执行 → 落 run.json。
 * @returns {Promise<object>} `{ stage, runId, status: 'ok'|'reused'|'failed'|'blocked', ... }`
 */
export async function runStage(ctx, stage, { force = false, quiet = false } = {}) {
  if (!STAGE_IMPL[stage]) throw new PhotoLoopError('unknown-stage', `未知阶段 ${stage}（可选 ${STAGE_ORDER.join(' / ')}）`);
  ensureDir(ctx.runsDir);
  const recovery = recoverRuns(ctx.runsDir);
  for (const it of recovery.interrupted) ctx.log(`恢复：run ${it.runId}（${it.stage}）标记 interrupted（未完成，不重跑）`);
  for (const c of recovery.corrupt) ctx.log(`警告：run 记录损坏，已跳过：${c.runId}`);

  const inputs = stageInputs(ctx, stage);
  const inputDigest = inputDigestOf(inputs);
  const { runs } = listRuns(ctx.runsDir);
  if (!force) {
    const reusable = findReusableRun(runs, stage, inputDigest);
    if (reusable) {
      ctx.log(`复用：${stage} 已有同输入指纹的成功 run ${reusable.runId}`);
      return {
        stage, runId: reusable.runId, status: 'reused', reusedFrom: reusable.runId,
        inputDigest, outputs: reusable.outputs || [], commands: [],
        ...(reusable.summary ? { summary: reusable.summary } : {}),
        bindings: reusable.bindings || null,
      };
    }
  }
  const runId = newRunId(stage, inputDigest);
  const dir = stageDir(ctx, runId);
  const bindings = currentBindings(ctx);
  const runFile = path.join(dir, 'run.json');
  const record = {
    schemaVersion: RUN_SCHEMA,
    runId, stage, sessionId: ctx.sessionId,
    status: 'running',
    startedAt: nowIso(), endedAt: null,
    pid: process.pid,
    instanceId: ctx.opts.instanceId || null,
    protocolVersion: LOOP_PROTOCOL,
    inputDigest,
    inputs: inputs.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256, exists: f.exists })),
    bindings: {
      modelSha: bindings.modelSha, modelN: bindings.modelN,
      photoHash: bindings.photoHash, photoCount: bindings.photoCount,
      // 清单内容摘要（B3）：只改 az/roll 不改照片字节时，旧证据必须失效。
      manifestDigest: bindings.manifestDigest ?? null,
    },
    outputs: [], commands: [], exitCode: null, error: null, nextStage: null,
    params: sanitizeParams(ctx.opts),
  };
  writeJsonAtomic(runFile, record);

  let result;
  try {
    result = await STAGE_IMPL[stage](ctx, { runId, dir, correctionKeys: ctx.opts.correctionKeys || [] });
  } catch (err) {
    result = { status: 'failed', code: err?.code || 'stage-exception', message: String(err?.message || err), commands: [], outputs: [] };
  }

  const finished = {
    ...record,
    status: result.status,
    endedAt: nowIso(),
    commands: result.commands || [],
    outputs: (result.outputs || []).map((o) => {
      const abs = path.resolve(ctx.repoRoot, o.path);
      let sha256 = null;
      try { sha256 = sha256Bytes(fs.readFileSync(abs)); } catch { sha256 = null; }
      return { ...o, sha256 };
    }),
    exitCode: result.status === 'ok' ? 0 : (result.status === 'blocked' ? 3 : 1),
    error: result.status === 'ok' ? null : { code: result.code || result.status, message: result.message || '' },
    summary: buildRunSummary(stage, result),
    nextStage: nextStageOf(stage, result),
  };
  writeJsonAtomic(runFile, finished);
  if (!quiet) ctx.log(`[${stage}] ${result.status}${result.message ? ` — ${result.message}` : ''}`);
  return {
    stage, runId, status: result.status, inputDigest, dir,
    outputs: finished.outputs, commands: finished.commands,
    error: finished.error, summary: finished.summary, bindings,
    ...(result.receipts ? { receipts: result.receipts } : {}),
    ...(result.unresolved ? { unresolved: result.unresolved } : {}),
    ...(result.evaluation ? { evaluation: result.evaluation } : {}),
    ...(result.pose ? { pose: result.pose } : {}),
    ...(result.coverage ? { coverage: result.coverage } : {}),
    ...(result.artifacts ? { artifacts: result.artifacts } : {}),
    ...(result.gate ? { gate: result.gate } : {}),
    ...(result.delivery ? { delivery: result.delivery } : {}),
    ...(result.delivery ? { gate: result.gate ?? null } : {}),
    ...(result.revise ? { revise: result.revise } : {}),
    ...(result.diagnose ? { diagnose: result.diagnose } : {}),
    ...(result.reconstruction ? { reconstruction: result.reconstruction } : {}),
  };
}

/** 只保留可 JSON 序列化的摘要（run.json 不塞巨大结构）。 */
function buildRunSummary(stage, result) {
  const out = {};
  if (result.evaluation) out.evaluation = result.evaluation;
  if (result.pose) out.pose = { state: result.pose.state, passed: result.pose.passed, measured: result.pose.measured, scored: result.pose.scored, assumed: result.pose.assumed };
  if (result.coverage) out.coverage = result.coverage;
  if (result.diagnose) out.diagnose = result.diagnose;
  if (result.revise) {
    // 审查 B7：receipts / unresolved 必须进 run.json，否则 status.corrections.lastReceipts 恒空。
    // `modelShaAfter` 记改后模型 sha，供 `findLatestRevisionRun` 判定「这条 revise 产出的就是当前模型」。
    out.revise = {
      status: result.revise.status,
      changed: result.revise.changed,
      rejected: result.revise.rejected.length,
      skipped: result.revise.skipped.length,
      gate: result.revise.gate,
      modelShaAfter: result.revise.modelShaAfter ?? null,
      receipts: Array.isArray(result.revise.receipts) ? result.revise.receipts : [],
      unresolved: Array.isArray(result.revise.unresolved) ? result.revise.unresolved : [],
    };
  }
  if (result.reconstruction) out.reconstruction = result.reconstruction;
  // 量纲验收（scaffold 阶段）：必须进 run.json，否则事后只能从 stdout 里翻
  if (result.scale) out.scale = result.scale;
  // 脚手架是否真的写进了会话模型：`latestReconstruction()` 靠这个字段区分 adopted / 仅占位。
  if (typeof result.adopted === 'boolean') out.adopted = result.adopted;
  if (result.gate) out.gate = result.gate;
  if (result.delivery) out.delivery = { formal: result.delivery.formal, reasons: result.delivery.reasons, complete: result.delivery.complete };
  if (Array.isArray(result.artifacts)) out.artifacts = result.artifacts.map((a) => ({ kind: a.kind, file: a.file, bytes: a.bytes, sha256: a.sha256 }));
  if (result.message) out.message = result.message;
  return Object.keys(out).length ? out : null;
}

function nextStageOf(stage, result) {
  if (result.status !== 'ok') return stage;
  const i = STAGE_ORDER.indexOf(stage);
  return i >= 0 && i < STAGE_ORDER.length - 1 ? STAGE_ORDER[i + 1] : null;
}

/** 写进 run.json 的参数只留安全标量（不回传整份模型/诊断）。 */
function sanitizeParams(opts) {
  const keep = ['init', 'calibrate', 'render', 'adoptScaffold', 'minValidPhotos', 'maxDegraded', 'exportKinds', 'tenant', 'preset', 'bom',
    'allowCantileverAdjust', 'allowColorCorrection', 'isolateSafeModules', 'reviseMaxActions', 'cantileverMinDelta', 'allowBomStock',
    'dims', 'dimsBase', 'aspectXY', 'archetype', 'scaffoldRefModel', 'expectedDims'];
  const out = {};
  for (const k of keep) {
    const v = opts?.[k];
    if (v === undefined) continue;
    if (['string', 'number', 'boolean'].includes(typeof v)) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.map((x) => String(x));
  }
  if (Array.isArray(opts?.correctionKeys)) out.correctionKeys = opts.correctionKeys.map(String);
  if (opts?.reviseMaxActionsByRule && typeof opts.reviseMaxActionsByRule === 'object') out.reviseMaxActionsByRule = { ...opts.reviseMaxActionsByRule };
  if (Array.isArray(opts?.spare)) out.spare = opts.spare.map((s) => ({ part: s?.part ?? null, color: s?.color ?? null, qty: s?.qty ?? null }));
  return out;
}

// ------------------------------------------------------------------ 循环

/**
 * 按固定顺序跑一组阶段。`all` = inspect → validate → diagnose → diff → revise → export
 * （scaffold 只有显式 `--with-scaffold` 才插入，因为它产出的是占位骨架）。
 */
/**
 * 按固定顺序跑一组阶段。`all` = inspect → validate → diagnose → diff → revise → export
 * （scaffold 只有显式 `--with-scaffold` 才插入，因为它产出的是占位骨架）。
 *
 * `revise` 在 `all` 里是**可选**阶段：它 blocked（例如没有渲染口径诊断）时不应中断
 * 「validate → diff → export」这条主链——revise 只是改善项，不是导出前置。
 * 其它阶段 blocked/failed 仍然立即停：它们的主链产物是后续阶段的输入。
 */
export async function runLoop(ctx, stages = ['all'], { force = false } = {}) {
  const requested = resolveStageSequence(stages, ctx.opts);
  const results = [];
  for (const stage of requested) {
    const res = await runStage(ctx, stage, { force });
    results.push(res);
    const optional = stage === 'revise';
    const halted = res.status === 'failed' || res.status === 'blocked';
    if (halted && (!optional || res.status === 'failed')) {
      // 阶段失败/受阻就停：后面的阶段建立在它的产物上，硬跑只会把「缺证据」写成「验证失败」。
      const status = summarizeSession(ctx, { stage });
      return { stages: results, stoppedAt: stage, status };
    }
    if (halted && optional) {
      ctx.log(`[${stage}] blocked（${res.error?.code}）：可选阶段，继续后续主链`);
    }
  }
  const status = summarizeSession(ctx, { stage: requested[requested.length - 1] ?? null });
  return { stages: results, stoppedAt: null, status };
}

/** 把 `all` / 逗号列表 / 数组解析成有序阶段列表。未知阶段直接抛错（不静默忽略）。 */
export function resolveStageSequence(stages, opts = {}) {
  // 注意只能对 undefined/null 用默认值：`''` 必须报 no-stage，不能被 `||` 悄悄变成 all。
  const source = stages === undefined || stages === null ? 'all' : stages;
  const list = Array.isArray(source) ? source : String(source).split(',');
  const wanted = new Set();
  for (const raw of list) {
    const s = String(raw || '').trim();
    if (!s) continue;
    if (s === 'all') {
      wanted.add('inspect');
      wanted.add('validate');
      wanted.add('diagnose');
      wanted.add('diff');
      wanted.add('revise');
      wanted.add('export');
      if (opts.withScaffold) wanted.add('scaffold');
      continue;
    }
    if (!STAGE_ORDER.includes(s)) throw new PhotoLoopError('unknown-stage', `未知阶段 ${s}（可选 all / ${STAGE_ORDER.join(' / ')}）`);
    wanted.add(s);
  }
  if (!wanted.size) throw new PhotoLoopError('no-stage', '没有指定任何阶段');
  return STAGE_ORDER.filter((s) => wanted.has(s));
}

/**
 * `optimize` 是**显式优化入口**，不是第七个阶段（PRD FR-06：「保留原 all 单次阶段语义，新增显式优化入口」）。
 * 它自己会反复调用 validate/diagnose/diff，因此不进 STAGE_ORDER，也不会被 `all` 带上。
 * 参数、USAGE 与运行分支都在 `tools/photo-loop/optimize-cli.mjs`——本文件的模块化预算
 * （≤650 行）是既有架构约束，不能因为新增模式而膨胀。
 */

/** 阶段结论 → 进程退出码：0 ok/reused；1 failed；3 blocked（可继续）；2 usage。 */
export function exitCodeForStage(status) {
  if (status === 'ok' || status === 'reused') return 0;
  if (status === 'failed') return 1;
  if (status === 'blocked') return 3;
  return 2;
}

/** 循环结论 → 退出码：completed 0；validation-failed 1；其余（可继续）3。 */
export function exitCodeForLoopState(state) {
  if (state === 'completed') return 0;
  if (state === 'validation-failed') return 1;
  return 3;
}

// ------------------------------------------------------------------ CLI

// `USAGE` 与 `parseArgs` 已抽到 ./photo-loop/cli-args.mjs（F22 行数预算）；
// 这里原样重导出，公共 API 不变。
import { USAGE, parseArgs } from './photo-loop/cli-args.mjs';
export { USAGE, parseArgs };

/** CLI 主入口（可注入 runner/标定/修订实现，便于测试不启浏览器）。 */
export async function runCli(argv = [], {
  log = console, runner = runFixed, calibrate = null, revision = null, repoRoot = REPO_ROOT, shouldCancel = null,
} = {}) {
  const opts = parseArgs(argv);
  if (opts.help) return { help: true, usage: USAGE, exitCode: 0 };
  if (!opts.sessionId) return { exitCode: 2, error: { code: 'invalid-session', message: '缺少会话 id' }, usage: USAGE };
  const repo = opts.repoRoot ? path.resolve(opts.repoRoot) : repoRoot;
  // 单写者（跨进程）：HTTP 服务持有 `<会话>/.session.lock` 时，独立 CLI 不得并发写同一会话的
  // state.json/status.json（审查 F8：旧实现里 liveSessionOwner 全仓无调用）。这里在**建目录/写任何
  // 文件之前**就拒绝——不能先写一份 status.json 再报错。
  const preLayout = resolveLoopPaths({
    repoRoot: repo,
    workRoot: opts.workRoot ? path.resolve(opts.workRoot) : null,
    sessionId: opts.sessionId,
  });
  const owner = liveSessionOwner(preLayout.sessionLockFile);
  if (owner) {
    const message = `会话 ${opts.sessionId} 已被进程 ${owner.pid} 独占（单写者）：请先关闭该服务/进程，或用服务端任务 API 执行；本次未写任何文件`;
    log.error?.(`[photo-loop] ${message}`);
    return {
      exitCode: 3,
      error: { code: 'session-locked', message, details: { ownerPid: owner.pid, lockFile: preLayout.sessionLockFile } },
      summary: { sessionId: opts.sessionId, sessionDir: preLayout.sessionDir, loopState: 'pending-confirmation', loopReasons: [message], stage: null, stoppedAt: null, stages: [], exportGate: { passed: false, reasons: [message] }, nextActions: [], statusFile: null, blockedBy: 'session-locked' },
    };
  }
  const ctx = createLoopContext({
    repoRoot: repo,
    workRoot: opts.workRoot ? path.resolve(opts.workRoot) : null,
    sessionId: opts.sessionId,
    photos: opts.photos, photoDir: opts.photoDir,
    opts: {
      init: opts.init, calibrate: opts.calibrate, maxCalibrations: opts.maxCalibrations, render: opts.render,
      // --init 的覆盖放行旗标：必须进白名单，否则 inspect 永远认为用户没确认，护栏拦死无法重扫
      forceReinit: opts.forceReinit,
      withScaffold: opts.withScaffold, adoptScaffold: opts.adoptScaffold,
      // scaffold 的构型/尺度/掩膜口径（C 阶段接线：任务参数 → ctx.opts → 固定命令表 → CLI）
      archetype: opts.archetype, dimsBase: opts.dimsBase, dims: opts.dims, whiteRescue: opts.whiteRescue,
      // `aspectXY` / `expectedDims` 是「绝对尺度自洽」与「量纲验收」的输入，必须过白名单；
      // 白名单漏一项 = 参数在入口被静默丢弃（--dims 带 -m 被丢就是同一类缺陷）。
      aspectXY: opts.aspectXY, expectedDims: opts.expectedDims, scaffoldRefModel: opts.scaffoldRefModel,
      // 清单绑定（P3 holdout 框架）：`--dataset`/`--object-id` 的拦截已在 parseArgs 里做完，
      // 这里只把「这批尺寸锚来自哪份清单的哪个对象」带进 ctx，供状态与报告复述来源。
      dataset: opts.dataset, objectId: opts.objectId,
      exportKinds: opts.exportKinds, correctionKeys: opts.correctionKeys, spare: opts.spare,
      minValidPhotos: opts.minValidPhotos, maxDegraded: opts.maxDegraded,
      preset: opts.preset, bom: opts.bom, observations: opts.observations,
      allowCantileverAdjust: opts.allowCantileverAdjust,
      allowColorCorrection: opts.allowColorCorrection,
      isolateSafeModules: opts.isolateSafeModules,
      reviseMaxActions: opts.reviseMaxActions,
      reviseMaxActionsByRule: opts.reviseMaxActionsByRule,
      cantileverMinDelta: opts.cantileverMinDelta,
      allowBomStock: opts.allowBomStock,
      // —— optimize 模式 ——
      objective: opts.objective,
      maxRounds: opts.maxRounds,
      maxCandidatesPerRound: opts.maxCandidatesPerRound,
      patience: opts.patience,
      maxElapsedMs: opts.maxElapsedMs,
      maxFinalRenderCalls: opts.maxFinalRenderCalls,
      minScoreGain: opts.minScoreGain,
      perViewRegressionTolerance: opts.perViewRegressionTolerance,
      renderWidth: opts.renderWidth,
      noBrowser: opts.noBrowser,
      assumeSymmetry: opts.assumeSymmetry,
      symmetryAxis: opts.symmetryAxis,
      symmetryMaxAdd: opts.symmetryMaxAdd,
      resume: opts.resume,
    },
    log: (m) => log.log?.(m),
    runner, calibrate, revision,
  });
  ensureDir(ctx.sessionDir);
  // optimize 是**显式优化入口**：自己反复跑 validate/diagnose/diff 并做隔离试算与原子采纳。
  // 它与 `all`（单次阶段链）互不替代，也不改变 `all` 的既有语义。
  // 具体接线在 `photo-loop/optimize-cli.mjs`（模块化预算约束）。
  if (wantsOptimize(opts.stages)) {
    const out = await runOptimizeCli({ ctx, log, shouldCancel });
    return { exitCode: out.exitCode, summary: { ...out.summary, sessionDir: ctx.sessionDir }, status: out.status, optimize: out.optimize, stages: [] };
  }
  const loop = await runLoop(ctx, opts.stages, { force: opts.force });
  const summary = {
    ok: loop.status.loopState === 'completed' || loop.stages.every((s) => s.status === 'ok' || s.status === 'reused'),
    sessionId: ctx.sessionId,
    sessionDir: ctx.sessionDir,
    loopState: loop.status.loopState,
    loopReasons: loop.status.loopReasons,
    stage: loop.status.stage,
    stoppedAt: loop.stoppedAt,
    stages: loop.stages.map((s) => ({
      stage: s.stage, runId: s.runId, status: s.status,
      ...(s.error ? { error: s.error } : {}),
      ...(s.summary?.message ? { message: s.summary.message } : {}),
    })),
    exportGate: loop.status.exportGate,
    nextActions: loop.status.nextActions,
    statusFile: ctx.statusFile,
    // 导出产物清单要能从 --json 直接读到，否则调用方只能翻 status.json，容易把旧产物当本次结果。
    ...(loop.stages.some((s) => s.stage === 'export' && Array.isArray(s.artifacts) && s.artifacts.length)
      ? { artifacts: loop.stages.filter((s) => s.stage === 'export').flatMap((s) => s.artifacts) }
      : {}),
  };
  const exitCode = loop.stoppedAt ? exitCodeForStage(loop.stages[loop.stages.length - 1].status) : exitCodeForLoopState(loop.status.loopState);
  return { exitCode, summary, status: loop.status, stages: loop.stages };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const parsed = (() => { try { return parseArgs(process.argv.slice(2)); } catch { return { help: false, __bad: true }; } })();
  if (parsed.__bad) {
    console.error(USAGE);
    process.exit(2);
  }
  if (parsed.help) {
    console.log(USAGE);
    process.exit(0);
  }
  const quietJson = parsed.json;
  const log = quietJson ? { log() {}, warn() {}, error() {} } : console;
  const repo = parsed.repoRoot ? path.resolve(parsed.repoRoot) : REPO_ROOT;
  const workRoot = path.resolve(parsed.workRoot || REPO_ROOT);
  const modelFile = path.join(workRoot, 'work', parsed.sessionId, 'model.brick.json');
  let realCalibrate = null;
  if (parsed.calibrate) {
    // 延迟 import：只有真的要标定才加载 diff.js / sharp / playwright，以及可能几百 MB 的目录。
    realCalibrate = async ({ file, photo, dir }) => {
      const { calibratePhoto } = await import('../src/core/diff.js');
      const { loadCatalog } = await import('./photo-loop-executors.mjs');
      return calibratePhoto(readJsonFile(modelFile), loadCatalog(repo), file, { subject: photo?.subject ?? null, foregroundMask: photo?.foregroundMask ?? null, kind: photo?.kind, dir });
    };
  }
  // 修订实现总是注入：没有它 revise 阶段会显式 failed(revise-unavailable)，而不是静默跳过。
  // 与服务端执行器共用同一份实现（审查 B6），不再在 isMain 里另抄一遍。
  const realRevision = async ({ model, diagnose, spare, taskId, opts = {}, diffReport = null }) => {
    const { realRevisionFromDiagnosis } = await import('./photo-loop-executors.mjs');
    return realRevisionFromDiagnosis({ model, diagnose, spare, taskId, repoRoot: repo, opts, diffReport });
  };
  runCli(process.argv.slice(2), {
    log,
    calibrate: realCalibrate,
    revision: realRevision,
  }).then((out) => {
    if (quietJson) process.stdout.write(`${JSON.stringify(out.summary ?? { ok: out.ok, error: out.error, exitCode: out.exitCode }, null, 2)}\n`);
    else if (out.exitCode === 2 && out.error) console.error(`[photo-loop] ${out.error.message}`);
    if (out.summary) {
      log.log?.(`[photo-loop] 结论：${out.summary.loopState}（exit ${out.exitCode}）`);
      for (const a of out.summary.nextActions || []) log.log?.(`  · ${a}`);
    }
    process.exit(out.exitCode ?? 2);
  }).catch((err) => {
    console.error(`[photo-loop] 失败：${err?.stack || err}`);
    process.exit(2);
  });
}


