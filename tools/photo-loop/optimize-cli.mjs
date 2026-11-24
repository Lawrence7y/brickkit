/**
 * @fileoverview `optimize` 模式的 CLI 接线（S09/S10）。
 *
 * 为什么单独成文件：`tools/photo-loop.mjs` 有既有的模块化预算（≤650 行，见
 * `test/m4-optimizations.test.mjs`）。优化模式要加参数、USAGE 段和一个运行分支，
 * 直接塞进主文件会突破预算——那正是 PRD 说的「避免把新逻辑继续堆进巨型入口」。
 *
 * 本模块只做三件事：
 *   1. `parseOptimizeArgs(argv)`：解析 optimize 专属参数（其余仍由主文件统一解析）；
 *   2. `optimizeUsage()`：optimize 的帮助段；
 *   3. `runOptimizeCli({ ctx, log, shouldCancel })`：调用产品实现并组装结论摘要。
 * 控制流（轮次/预算/去重/停止/恢复）全部在 `src/core/optimize/optimizer.js`。
 */

import { summarizeSession } from './gates.mjs';

export const OPTIMIZE_MODE = 'optimize';

/** 请求里是否点名了 optimize 模式。 */
export function wantsOptimize(stages) {
  const source = Array.isArray(stages) ? stages : String(stages ?? '').split(',');
  return source.some((s) => String(s || '').trim() === OPTIMIZE_MODE);
}

/** optimize 的帮助段（由主文件的 USAGE 拼接）。 */
export function optimizeUsage() {
  return `模式（与上面阶段并列，互不替代）：
  optimize  显式优化闭环：基线评估 → 生成候选 → 隔离试算 → 结构+真实多视角比较
            → 改善则 CAS 原子采纳 → 重诊断再评 → 预算/无改善/取消时停止。
            **不接受 all**：它自己反复跑 validate/diagnose/diff。

optimize 选项：
  --objective <name>           appearance（默认）| structure-repair | bom
  --max-rounds <n>             轮次预算（默认 5）
  --max-candidates-per-round <n>  每轮候选上限（默认 8）
  --patience <n>               连续无接受多少轮后收敛（默认 2）
  --max-elapsed-ms <n>         时间预算
  --max-render-calls <n>       正式渲染次数预算
  --min-score-gain <f>         采纳所需总分增益（默认取策略 0.003，需先测噪声）
  --per-view-tolerance <f>     单视角允许退化（默认 0.005）
  --render-width <n>           比较用固定渲染宽度（默认 320）
  --no-browser                 只走 CPU 近似（产出的候选**不能**正式采纳）
  --assume-symmetry            显式声明左右对称（否则要求诊断实测对称）
  --symmetry-axis x|z          对称轴（默认 x）
  --no-resume                  忽略检查点，从第 1 轮重跑`;
}

/**
 * 从已解析的主参数里挑出 optimize 语义（保持与 CLI 一致的 key 名）。
 * 只做形状规范化，不猜默认值——默认值由 `photo-optimize.mjs` 的策略决定。
 */
export function optimizeOptionsFrom(opts) {
  const num = (v) => (Number.isFinite(v) ? v : undefined);
  return {
    objective: typeof opts.objective === 'string' ? opts.objective : 'appearance',
    maxRounds: num(opts.maxRounds),
    maxCandidatesPerRound: num(opts.maxCandidatesPerRound),
    patience: num(opts.patience),
    maxElapsedMs: num(opts.maxElapsedMs),
    maxFinalRenderCalls: num(opts.maxFinalRenderCalls),
    minScoreGain: num(opts.minScoreGain),
    perViewRegressionTolerance: num(opts.perViewRegressionTolerance),
    renderWidth: num(opts.renderWidth),
    noBrowser: opts.noBrowser === true,
    assumeSymmetry: opts.assumeSymmetry === true,
    symmetryAxis: typeof opts.symmetryAxis === 'string' ? opts.symmetryAxis : null,
    symmetryMaxAdd: num(opts.symmetryMaxAdd),
    resume: opts.resume !== false,
  };
}

/**
 * 解析 optimize 专属 flag。主文件把 `flag` / `has` / `numeric` 三个取参函数传进来，
 * 这样本模块不必自己重复实现一遍 CLI 解析（也不必知道 argv 的其它约定）。
 * @param {{flag:Function, has:Function, numeric:Function}} accessors
 */
export function parseOptimizeFlags({ flag, has, numeric }) {
  const str = (name) => (typeof flag(name, null) === 'string' ? flag(name, null) : null);
  return {
    objective: str('objective') || 'appearance',
    maxRounds: numeric('max-rounds', null),
    maxCandidatesPerRound: numeric('max-candidates-per-round', null),
    patience: numeric('patience', null),
    maxElapsedMs: numeric('max-elapsed-ms', null),
    maxFinalRenderCalls: numeric('max-render-calls', null),
    minScoreGain: numeric('min-score-gain', null),
    perViewRegressionTolerance: numeric('per-view-tolerance', null),
    renderWidth: numeric('render-width', null),
    noBrowser: has('no-browser'),
    assumeSymmetry: has('assume-symmetry'),
    symmetryAxis: str('symmetry-axis'),
    symmetryMaxAdd: numeric('symmetry-max-add', null),
    resume: !has('no-resume'),
  };
}

/** 把优化结论压成 CLI 摘要（页面/CLI 共用同一份字段语义）。 */
export function summarizeOptimizeResult(optimizeResult, status) {
  return {
    ok: optimizeResult.status === 'converged' || optimizeResult.status === 'budget-exhausted',
    sessionId: optimizeResult.sessionId ?? null,
    loopState: status.loopState,
    loopReasons: status.loopReasons,
    stage: OPTIMIZE_MODE,
    stoppedAt: optimizeResult.stopReason,
    // 优化状态与会话状态**分开**：停止优化不等于正式交付。
    optimize: {
      status: optimizeResult.status,
      stopReason: optimizeResult.stopReason,
      stopDetail: optimizeResult.stopDetail,
      used: optimizeResult.used,
      baseline: optimizeResult.baseline,
      best: optimizeResult.best ?? null,
      receipts: (optimizeResult.receipts || []).map((r) => ({
        candidateId: r.candidateId, decision: r.decision, codes: r.codes,
        reasons: r.reasons, committedModelSha: r.committedModelSha, source: r.evaluationSource,
      })),
      rounds: (optimizeResult.rounds || []).map((rd) => ({
        round: rd.round, accepted: rd.accepted, rejected: rd.rejected, inconclusive: rd.inconclusive,
        candidates: (rd.candidates || []).map((c) => ({
          candidateId: c.candidateId, rule: c.rule, decision: c.decision, codes: c.codes,
          reasons: c.reasons, deltas: c.deltas,
        })),
      })),
    },
    exportGate: status.exportGate,
    nextActions: status.nextActions,
    statusFile: status.statusFile ?? null,
  };
}

/** 优化状态 → 进程退出码：failed=1、needs-input=3、其余 0。 */
export function optimizeExitCode(status) {
  if (status === 'failed') return 1;
  if (status === 'needs-input') return 3;
  return 0;
}

/**
 * 跑 optimize 模式。
 * @param {object} args
 * @param {object} args.ctx photo-loop 阶段上下文
 * @param {Function} [args.log]
 * @param {Function} [args.shouldCancel]
 */
export async function runOptimizeCli({ ctx, log = console, shouldCancel = null } = {}) {
  const { runOptimize } = await import('../photo-optimize.mjs');
  const result = await runOptimize({
    ctx,
    store: ctx.store ?? null,
    shouldCancel: typeof shouldCancel === 'function' ? shouldCancel : () => false,
    log: (m) => log.log?.(m),
  });
  const status = summarizeSession(ctx, { stage: OPTIMIZE_MODE });
  return {
    exitCode: optimizeExitCode(result.status),
    summary: summarizeOptimizeResult({ ...result, sessionId: ctx.sessionId }, status),
    status,
    optimize: result,
  };
}
