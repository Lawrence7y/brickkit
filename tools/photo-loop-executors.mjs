// tools/photo-loop-executors.mjs —— 照片闭环的服务端任务执行器（W5 接线层）
//
// 职责：把 `POST /api/tasks` 里注册的 7 个 kind 映射到 tools/photo-loop.mjs 的阶段实现，
// 并负责三件**只有服务端这一侧**才有的语义：
//   1) 版本绑定：任务入队时记下 modelSha/photoHash，执行器把它们与当前绑定比对；
//      不一致时**不执行**（抛 `stale-input`），绝不拿旧输入跑出新结论。
//   2) 产物登记：只有阶段成功且产物文件真实存在才登记（registerArtifact），
//      登记用任务的 inputVersion，因此版本一漂移产物立刻 stale。
//   3) 纠正回执：只写 `stageRevise` 明确返回的 receipts；匹配不上的保持 open。
//
// 安全边界：本模块不解析 argv、不 listen、不执行任意命令——所有外部命令都经
// `tools/photo-loop.mjs` 的 COMMANDS 固定表 + `shell: false`。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import {
  TASK_KINDS, createLoopContext, runStage, summarizeSession,
  readJsonFile, PhotoLoopError,
} from './photo-loop.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');

/** 目录对象缓存：多次任务复用同一份 4.6k 件目录，避免每次任务重读 3MB JSON。 */
let catalogCache = null;
let catalogKey = null;

/**
 * 载入**合并后**的目录（`mergeCatalogParts(parts-ldraw, parts)`，与 cli/brickkit.mjs:37-40 同口径）。
 * photo-revise 严格要求合并目录：单传 `parts-ldraw` 会得到 `catalog-not-merged`（审查 B21）。
 *
 * `repoRoot` 缺目录时回退到**代码仓库根**：会话 root 可以是被隔离的临时目录
 * （测试 / 多租户），但零件目录永远属于代码仓库，不属于某个会话。旧实现直接按
 * `ctx.paths.root` 读，隔离 root 下会 `ENOENT: …/catalog/parts.json`。
 */
export function loadCatalog(repoRoot = REPO_ROOT) {
  const candidates = [repoRoot, REPO_ROOT].filter(Boolean);
  const hasCatalog = (dir) => {
    try { return fs.statSync(path.join(dir, 'catalog', 'parts.json')).isFile(); } catch { return false; }
  };
  const base = candidates.find(hasCatalog) || repoRoot || REPO_ROOT;
  const partsFile = path.join(base, 'catalog', 'parts.json');
  const extFile = path.join(base, 'catalog', 'parts-ldraw.json');
  const colorsFile = path.join(base, 'catalog', 'colors.json');
  const key = [partsFile, extFile, colorsFile].map((f) => {
    try { const s = fs.statSync(f); return `${f}:${s.mtimeMs}:${s.size}`; } catch { return `${f}:0`; }
  }).join('|');
  if (catalogCache && catalogKey === key) return catalogCache;
  const parts = readJsonFile(partsFile).parts;
  const ext = readJsonFile(extFile).parts;
  const colors = readJsonFile(colorsFile).colors;
  catalogCache = { parts: mergeCatalogParts(ext, parts), colors };
  catalogKey = key;
  return catalogCache;
}

/**
 * 执行器的统一前置：版本比对 + 上下文构造。
 * 版本不一致 → 抛 `stale-input`（session-tasks 的 claim 也会在锁内复查一次，这里是第二道）。
 */
export function assertInputVersion(ctx, { sessionId = null } = {}) {
  const task = ctx?.task;
  if (!task) throw new PhotoLoopError('invalid-context', '执行器上下文缺少 task');
  const versions = ctx.store.getVersions();
  const modelSha = versions.model.sha ?? null;
  const photoHash = versions.photos.hash ?? null;
  const expected = task.inputVersion || {};
  if (expected.modelSha !== modelSha || expected.photoHash !== photoHash) {
    throw Object.assign(
      new PhotoLoopError('stale-input', '执行前发现模型或照片版本已变化，未执行（任务绑定的是入队时的版本）', {
        details: { expected, current: { modelSha, photoHash } },
      }),
      { code: 'stale-input' },
    );
  }
  return { modelSha, photoHash, sessionId: sessionId || task.sessionId || ctx.sessionId };
}

/**
 * 由执行器上下文构造阶段上下文。直接沿用 `store.paths.sessionDir`（不再自行拼 `work/<id>`，
 * 否则 store 的 root 不是仓库根时会得到 `work/work/<id>`）。
 */
export function loopContextFromTask(ctx, params = {}) {
  const sessionDir = ctx.paths.sessionDir;
  const workRoot = path.dirname(sessionDir);
  return createLoopContext({
    repoRoot: ctx.paths.root,
    workRoot,
    sessionId: ctx.sessionId,
    sessionDir,
    store: ctx.store,
    photos: params.photos || null,
    photoDir: params.photoDir || null,
    opts: {
      init: params.init === true,
      calibrate: params.calibrate === true,
      render: params.render === true,
      withScaffold: params.withScaffold === true,
      adoptScaffold: params.adoptScaffold === true,
      // 构型/尺度/掩膜口径：服务端任务与 CLI 必须同语义（否则「CLI 能跑、页面不能跑」）
      ...(typeof params.archetype === 'string' && params.archetype ? { archetype: params.archetype } : {}),
      ...(typeof params.dimsBase === 'string' && params.dimsBase ? { dimsBase: params.dimsBase } : {}),
      ...(typeof params.dims === 'string' && params.dims ? { dims: params.dims } : {}),
      whiteRescue: params.whiteRescue === true,
      exportKinds: Array.isArray(params.exportKinds) ? params.exportKinds : null,
      correctionKeys: Array.isArray(ctx.correctionKeys) ? ctx.correctionKeys : [],
      spare: Array.isArray(params.spare) ? params.spare : [],
      minValidPhotos: Number.isFinite(params.minValidPhotos) ? params.minValidPhotos : 1,
      maxDegraded: Number.isFinite(params.maxDegraded) ? params.maxDegraded : 0,
      preset: typeof params.preset === 'string' && params.preset ? params.preset : 'full-orbit',
      bom: params.bom ?? null,
      observations: params.observations ?? null,
      noBrowser: params.noBrowser === true,
      // —— 逐规则开关（S05）：服务端任务与 CLI 必须共用同一语义，否则「CLI 能跑、页面不能跑」——
      allowCantileverAdjust: params.allowCantileverAdjust === true,
      allowColorCorrection: params.allowColorCorrection !== false,
      isolateSafeModules: params.isolateSafeModules !== false,
      ...(Number.isFinite(params.reviseMaxActions) ? { reviseMaxActions: params.reviseMaxActions } : {}),
      ...(params.reviseMaxActionsByRule && typeof params.reviseMaxActionsByRule === 'object'
        ? { reviseMaxActionsByRule: params.reviseMaxActionsByRule } : {}),
      ...(Number.isFinite(params.cantileverMinDelta) ? { cantileverMinDelta: params.cantileverMinDelta } : {}),
      allowBomStock: params.allowBomStock === true,
      // —— optimize 模式（S09/S10）——
      objective: typeof params.objective === 'string' && params.objective ? params.objective : 'appearance',
      ...(Number.isFinite(params.maxRounds) ? { maxRounds: params.maxRounds } : {}),
      ...(Number.isFinite(params.maxCandidatesPerRound) ? { maxCandidatesPerRound: params.maxCandidatesPerRound } : {}),
      ...(Number.isFinite(params.patience) ? { patience: params.patience } : {}),
      ...(Number.isFinite(params.maxElapsedMs) ? { maxElapsedMs: params.maxElapsedMs } : {}),
      ...(Number.isFinite(params.maxFinalRenderCalls) ? { maxFinalRenderCalls: params.maxFinalRenderCalls } : {}),
      ...(Number.isFinite(params.minScoreGain) ? { minScoreGain: params.minScoreGain } : {}),
      ...(Number.isFinite(params.perViewRegressionTolerance) ? { perViewRegressionTolerance: params.perViewRegressionTolerance } : {}),
      ...(Number.isFinite(params.renderWidth) ? { renderWidth: params.renderWidth } : {}),
      assumeSymmetry: params.assumeSymmetry === true,
      ...(typeof params.symmetryAxis === 'string' ? { symmetryAxis: params.symmetryAxis } : {}),
      ...(Number.isFinite(params.symmetryMaxAdd) ? { symmetryMaxAdd: params.symmetryMaxAdd } : {}),
      resume: params.resume !== false,
      instanceId: null,
    },
    log: (m) => { try { ctx.log(m); } catch { /* ignore */ } },
  });
}

/**
 * 默认相机机位标定执行器（F17）：使用 CPU 预筛 + Playwright（或 headless `--no-browser`）
 * 调优给定照片的 azimuth / elevation / roll，供 `stageInspect` 写回清单。
 */
export async function realCalibrateFromTask({
  photo = null, file = null, dir = null, model = null, modelFile = null,
  repoRoot = REPO_ROOT, noBrowser = false,
} = {}) {
  const targetModel = model || (() => {
    if (!modelFile || !fs.existsSync(modelFile)) return null;
    try { return JSON.parse(fs.readFileSync(modelFile, 'utf8')); } catch { return null; }
  })();
  const photoPath = file || (photo?.file && dir ? path.join(dir, photo.file) : null);
  if (!targetModel || !photoPath || !fs.existsSync(photoPath)) {
    return { best: null, error: 'calibrate-inputs-missing' };
  }
  const cat = loadCatalog(repoRoot);
  const { calibratePhoto } = await import('../src/core/diff.js');
  return calibratePhoto(targetModel, cat, photoPath, {
    ...(photo || {}),
    ...(dir ? { dir } : {}),
    noBrowser: Boolean(noBrowser),
  });
}

/**
 * 真实的修订实现（审查 B6）。
 *
 * 旧实现只在 `tools/photo-loop.mjs` 的 `isMain` 分支里定义它，服务端（`session-serve` →
 * `createPhotoLoopExecutors()`）从来拿不到，于是 `photo-revise` 任务在真实服务上恒定
 * `failed(revise-unavailable)`，F3 的「纠正被真正应用」只在测试注入替身时成立。现在把它放在
 * 执行器模块里，CLI 与服务端共用同一份实现（CLI 的 `isMain` 也改为委托给这里）。
 *
 * S05：**逐规则开关必须从这里显式转发**。旧签名只传 `{spare, taskId, diagnosis}`，于是
 * `allowCantileverAdjust`（R2）与 `diffReport`（R3）在默认链路上永远是 undefined——
 * R2/R3 在默认 CLI/会话里恒不可达，只有库函数测试能证明它们「存在」。
 *
 * 这里只调用 `photo-revise` 的公开入口；目录必须是合并目录（`assertMergedCatalog` 会再校验）。
 *
 * @param {object} args
 * @param {object} args.model 当前模型
 * @param {object} args.diagnose 绑定当前模型版本的诊断（R1/R2/R4 的证据）
 * @param {object[]} [args.spare] 备件表 [{part,color,qty}]
 * @param {object|null} [args.diffReport] 绑定当前模型+照片版本的 diff 报告（R3 的证据）
 * @param {object} [args.opts] 逐规则开关 {allowCantileverAdjust, allowColorCorrection,
 *   isolateSafeModules, maxActions, maxActionsByRule, cantileverMinDelta, allowBomStock}
 */
export async function realRevisionFromDiagnosis({
  model, diagnose, spare = [], taskId = null, repoRoot = REPO_ROOT,
  diffReport = null, opts = {},
} = {}) {
  const { reviseFromDiagnosis, buildRevisionState, assertMergedCatalog } = await import('../src/core/photo-revise.js');
  const cat = loadCatalog(repoRoot);
  assertMergedCatalog(cat);
  const pre = buildRevisionState(model, cat, { spare });
  // 证据缺失要显式落成「跳过原因」，不要静默少跑一条规则：
  //   · 没绑定 diffReport → R3 在 compile 内 skipped(未启用)，ruleReport 里 enabled=false；
  //   · 没渲染口径厚度 → R1/R2 各自 skipped(no-render-thickness)。
  const revisionOpts = {
    spare,
    ...(taskId ? { taskId } : {}),
    // 执行侧必须拿到诊断：detach 的 R4 证据只能由诊断重新推导（审查 B2）。
    diagnosis: diagnose,
    // R3 的归因证据；null 表示「本轮没有可用 diff」，R3 会被如实跳过。
    ...(diffReport ? { diffReport } : {}),
    allowCantileverAdjust: opts.allowCantileverAdjust === true,
    ...(opts.allowColorCorrection === false ? { allowColorCorrection: false } : {}),
    ...(opts.isolateSafeModules === true ? { isolateSafeModules: true } : {}),
    ...(Number.isFinite(opts.maxActions) ? { maxActions: opts.maxActions } : {}),
    ...(opts.maxActionsByRule && typeof opts.maxActionsByRule === 'object' ? { maxActionsByRule: opts.maxActionsByRule } : {}),
    ...(Number.isFinite(opts.cantileverMinDelta) ? { cantileverMinDelta: opts.cantileverMinDelta } : {}),
    ...(opts.allowBomStock === true ? { allowBomStock: true } : {}),
    ...(pre.ok ? { expectedStateHash: pre.stateHash, expectedInventoryDigest: pre.inventoryDigest } : {}),
  };
  const result = reviseFromDiagnosis(model, diagnose, cat, revisionOpts);
  // 逐规则报告必须随结果一起回传（S05）：调用方据此说明每条规则的状态。
  return {
    ...result,
    ruleReport: result.plan?.ruleReport ?? null,
    budget: result.plan?.budget ?? null,
    revisionOptions: {
      allowCantileverAdjust: revisionOpts.allowCantileverAdjust,
      allowColorCorrection: revisionOpts.allowColorCorrection !== false,
      isolateSafeModules: revisionOpts.isolateSafeModules === true,
      diffReportBound: Boolean(diffReport),
      maxActions: revisionOpts.maxActions ?? null,
    },
  };
}

/**
 * 建 7 个执行器。`overrides` 可注入 calibrate / revision 实现（测试用：不启浏览器、不跑真修订）。
 * 返回的对象可直接作为 `createSessionServer({ executors })` 的入参。
 *
 * `overrides.revision`：
 *   · 不传 → 使用 `realRevisionFromDiagnosis`（服务端默认就能真的修订，不再 revise-unavailable）；
 *   · 传函数 → 用注入实现（测试替身）；
 *   · 传 `null` → 显式禁用（`stageRevise` 会给出 `revise-unavailable`，用于验证失败路径）。
 */
export function createPhotoLoopExecutors(overrides = {}) {
  const resolved = { ...overrides };
  if (!Object.prototype.hasOwnProperty.call(overrides, 'revision')) {
    resolved.revision = realRevisionFromDiagnosis;
  }
  if (!Object.prototype.hasOwnProperty.call(overrides, 'calibrate')) {
    resolved.calibrate = realCalibrateFromTask;
  }
  const executors = {};
  for (const [kind, stage] of Object.entries(TASK_KINDS)) {
    executors[kind] = async (ctx) => runStageTask(ctx, stage, resolved);
  }
  return executors;
}

/**
 * 单个 kind 的执行器（也用于 CLI 测试直接调用）。
 * 返回 `{ artifacts, corrections, ...摘要 }`：artifacts 交给 session-tasks 登记（按任务版本钉住）。
 */
export async function runStageTask(ctx, stage, { runner = null, calibrate = null, revision = null, force = false } = {}) {
  assertInputVersion(ctx);
  const loop = loopContextFromTask(ctx, ctx.params || {});
  if (typeof calibrate === 'function') {
    loop.calibrate = async (arg = {}) => {
      assertInputVersion(ctx);
      return calibrate({
        ...arg,
        modelFile: arg.modelFile || loop.modelFile,
        repoRoot: arg.repoRoot || ctx.paths.root,
        noBrowser: arg.noBrowser ?? loop.opts.noBrowser,
      });
    };
  }
  if (typeof revision === 'function') loop.revision = revision;
  // 导出阶段需要当前状态（机位/重建来源）判断前置
  if (stage === 'export') {
    loop.opts.status = summarizeSession(loop, { stage: null });
  }
  if (runner) loop.runner = runner;

  // —— optimize：显式优化闭环（S09/S10）——
  // 它自己反复跑 validate/diagnose/diff，不走 runStage 的单次阶段语义。
  // 取消：任务层取消会置 `ctx.isCancelled()`（若注入），这里每轮边界都会问一次。
  if (stage === 'optimize') {
    const { runOptimize } = await import('./photo-optimize.mjs');
    const shouldCancel = typeof ctx.isCancelled === 'function' ? () => ctx.isCancelled() : () => false;
    const result = await runOptimize({
      ctx: loop,
      store: ctx.store ?? null,
      shouldCancel,
      log: (m) => { try { ctx.log(m); } catch { /* ignore */ } },
    });
    summarizeSession(loop, { stage: 'optimize' });
    const ok = result.status === 'converged' || result.status === 'budget-exhausted';
    if (result.status === 'failed' || result.status === 'needs-input') {
      throw Object.assign(new PhotoLoopError(
        result.stopReason === 'missing-evidence' ? 'missing-evidence' : 'optimize-failed',
        result.stopDetail || `优化结束：${result.status}`,
        { details: { status: result.status, stopReason: result.stopReason, used: result.used } },
      ), { code: result.stopReason === 'missing-evidence' ? 'missing-evidence' : 'optimize-failed' });
    }
    return {
      ok,
      stage: 'optimize',
      runId: result.runId,
      stageStatus: result.status,
      message: `优化结束（${result.status}）：${result.stopDetail ?? ''}`,
      optimize: {
        status: result.status, stopReason: result.stopReason, stopDetail: result.stopDetail,
        used: result.used, baseline: result.baseline, best: result.best ?? null,
        rounds: result.rounds.map((r) => ({
          round: r.round, accepted: r.accepted, rejected: r.rejected, inconclusive: r.inconclusive,
          candidates: r.candidates.map((c) => ({
            candidateId: c.candidateId, rule: c.rule, decision: c.decision, codes: c.codes, reasons: c.reasons, deltas: c.deltas,
          })),
        })),
        receipts: result.receipts,
      },
      // 被拒候选不产生任何纠正回执：只有 accepted 的才进 corrections。
      corrections: [],
      artifacts: (result.evidenceRuns || []).map((r) => ({ kind: 'loop-optimize-evidence', file: r.dir, note: r.runId })),
      unresolvedCorrections: [],
    };
  }

  const res = await runStage(loop, stage, { force: force || ctx.params?.force === true });
  // failed 与 blocked 都抛错：任务层只有 ok/failed，把「受阻（缺证据）」写成 ok 会让页面把
  // 「没跑成」看成「跑通了」。code 保留阶段原因（model-missing / manifest-missing / export-gated…）。
  if (res.status === 'failed' || res.status === 'blocked') {
    throw Object.assign(new PhotoLoopError(res.error?.code || 'stage-failed', res.error?.message || `${stage} ${res.status}`, {
      details: { stage, stageStatus: res.status, runId: res.runId, commands: res.commands?.map((c) => ({ name: c.name, exitCode: c.exitCode })) },
    }), { code: res.error?.code || 'stage-failed' });
  }
  // 统一刷新 status.json：服务端 SSE 与页面都读它
  summarizeSession(loop, { stage });

  // 产物登记：export 用阶段给出的 artifacts（已带 sha256，文件在 exports/ 下）；
  // 其它阶段登记 run 目录里的证据文件（validate.json / diff report / diagnose.json…）。
  const described = stage === 'export' && Array.isArray(res.artifacts)
    ? res.artifacts.map((a) => ({ kind: a.kind, file: a.file, note: null }))
    : (res.outputs || []).map((o) => ({ kind: kindPrefix(stage), file: relativeToSession(ctx.paths.sessionDir, loop, o.path), note: null }));
  const artifacts = described.filter((a) => a.file);

  const corrections = stage === 'revise' && Array.isArray(res.receipts)
    ? res.receipts.filter((r) => r && typeof r.correctionKey === 'string' && typeof r.status === 'string')
    : [];

  return {
    ok: true,
    stage,
    runId: res.runId,
    stageStatus: res.status,
    ...(res.error ? { stageError: res.error } : {}),
    ...(res.summary?.message ? { message: res.summary.message } : {}),
    ...(res.evaluation ? { evaluation: res.evaluation } : {}),
    ...(res.revise ? { revise: { status: res.revise.status, changed: res.revise.changed, rejected: res.revise.rejected.length } } : {}),
    ...(res.pose ? { pose: { passed: res.pose.passed, measured: res.pose.measured, scored: res.pose.scored, assumed: res.pose.assumed } } : {}),
    ...(res.gate ? { exportGate: res.gate } : {}),
    unresolvedCorrections: Array.isArray(res.unresolved) ? res.unresolved : [],
    artifacts,
    corrections,
  };
}

function kindPrefix(stage) {
  return stage === 'export' ? 'export' : `loop-${stage}`;
}

/** 产物必须落在会话目录内（registerArtifact 会再走一次 resolveInside）。 */
function relativeToSession(sessionDir, loop, repoRelative) {
  const abs = path.resolve(loop.repoRoot, repoRelative);
  const rel = path.relative(sessionDir, abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join('/');
}

/** CLI 便捷：只导出某阶段的摘要（acceptance 脚本用来断言）。 */
export function describeExecutors() {
  return Object.keys(TASK_KINDS);
}
