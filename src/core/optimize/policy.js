// 优化策略：噪声标定、候选比较、停止判定。全部是纯函数，不渲染、不读盘、不持有状态。
//
// 边界（PRD §4 优化循环 / §5 候选比较）：
//   · 分数、门禁、结构计数一律由调用方（diff / 渲染器）给出，本模块只做判定。缺字段按
//     「证据不足」处理，绝不把「没给数」当成「没退化」——这是本轮优化的核心安全语义。
//   · 决策分三态：accepted（可以写回模型）/ rejected（明确不行）/ inconclusive（不通过，但
//     也不能当作低分——评估异常、CPU 预筛、证据降级的候选都不该污染收敛统计）。
//   · codes 是机器可读短码（集成方按码统计与告警），reasons 是中文可读句子（含具体数字）。
//   · 阈值取自 policy（DEFAULT_POLICY 是 PRD 的开发起点，不是已标定真值）；
//     measureScoreNoise 标定后由调用方写回 policy.noiseFloor。
//
// 判定顺序（compareCandidate，前一档命中即返回，不跨档混合）：
//   证据不足 → 结构硬约束 → 逐视角门禁 → objective 判定
// 判定顺序（decideStop，前一档命中即返回）：
//   取消/中断/失败 → 证据与结构支持性 → 预算 → 去重 → 候选可用性 → 收敛

/** 优化目标：外观 / 结构修复 / BOM 误差 */
export const OBJECTIVES = Object.freeze(['appearance', 'structure-repair', 'bom']);

/** 默认策略：PRD 开发起点，不是已标定真值 */
export const DEFAULT_POLICY = Object.freeze({
  minScoreGain: 0.003,
  perViewRegressionTolerance: 0.005,
  maxRounds: 5,
  maxCandidatesPerRound: 8,
  patience: 2,
  noiseFloor: null,   // 由 measureScoreNoise 标定后填入；null = 未标定
});

/** 停止原因（decideStop 的 reason 只能取自这里） */
export const STOP_REASONS = Object.freeze([
  'converged',
  'no-improving-candidate',
  'missing-evidence',
  'unsupported-structure',
  'budget-exhausted',
  'cancelled',
  'interrupted',
  'failed',
  'duplicate-candidate',
]);

/** 候选判定三态（回执校验共用同一份枚举，避免两处漂移） */
export const DECISIONS = Object.freeze(['accepted', 'rejected', 'inconclusive']);

/** 评估来源：只有 render 是正式口径，cpu-approx 仅用于预筛 */
export const EVALUATION_SOURCES = Object.freeze(['render', 'cpu-approx']);

// ---------------------------------------------------------------- 通用小工具

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const r6 = (v) => Math.round(v * 1e6) / 1e6 || 0;
const fmt = (v) => (typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v * 1e4) / 1e4) : 'null');

/** policy 补默认值：显式给的非有限值（NaN/字符串）同样回落默认，避免禁用阈值 */
function resolvePolicy(policy) {
  const p = policy && typeof policy === 'object' ? policy : {};
  const pick = (key) => num(p[key]) ?? DEFAULT_POLICY[key];
  return {
    ...DEFAULT_POLICY,
    ...p,
    minScoreGain: pick('minScoreGain'),
    perViewRegressionTolerance: pick('perViewRegressionTolerance'),
    maxRounds: pick('maxRounds'),
    maxCandidatesPerRound: pick('maxCandidatesPerRound'),
    patience: pick('patience'),
    noiseFloor: num(p.noiseFloor),
  };
}

/** 把一侧评估结果规范化成判定用的内部形状（缺字段一律 null，不猜） */
function normalizeSide(side) {
  const s = side && typeof side === 'object' ? side : {};
  const structure = s.structure && typeof s.structure === 'object' ? s.structure : null;
  const rawCodes = structure?.codes && typeof structure.codes === 'object' ? structure.codes : {};
  const perView = (Array.isArray(s.perView) ? s.perView : [])
    .filter((v) => v && typeof v === 'object')
    .map((v) => ({
      id: v.id ?? null,
      score: num(v.score),
      degraded: v.degraded === true,
      structuralGatePassed: v.structuralGatePassed === true ? true
        : (v.structuralGatePassed === false ? false : null),
      failedReasons: (Array.isArray(v.failedReasons) ? v.failedReasons : []).filter((r) => typeof r === 'string'),
    }));
  return {
    overall: num(s.overall),
    perView,
    structureErrors: num(structure?.errors),
    structuralTotal: num(structure?.structuralTotal),
    structureCodes: rawCodes,
    bomMismatch: num(s.bom?.partMismatch),
    targetDefects: num(s.targetDefects),
    source: typeof s.source === 'string' && s.source ? s.source : null,
    error: typeof s.error === 'string' && s.error ? s.error : null,
  };
}

// ---------------------------------------------------------------- 噪声标定

/**
 * 用同一模型、同一机位重复渲染的总分标定分数噪声。
 *
 * stdev 用样本标准差（n-1）；p95 用最近秩法（rank = ceil(0.95·n)，1 起）。
 * suggested 值 = max(PRD 起点, 3σ)：3σ 是「同一模型重复渲染几乎不会越过的抖动带」，
 * 低于它就无法把真实改善与渲染抖动区分开。
 *
 * @param {number[]} samples 重复渲染的总分数组
 * @returns {{n:number, mean:number|null, stdev:number|null, max:number|null, p95:number|null,
 *   suggestedMinScoreGain:number|null, suggestedPerViewTolerance:number|null, usable:boolean}}
 */
export function measureScoreNoise(samples) {
  const values = (Array.isArray(samples) ? samples : []).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const n = values.length;
  if (n === 0) {
    return {
      n: 0, mean: null, stdev: null, max: null, p95: null,
      suggestedMinScoreGain: null, suggestedPerViewTolerance: null, usable: false,
    };
  }
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const max = values.reduce((a, b) => (b > a ? b : a), values[0]);
  const sorted = [...values].sort((a, b) => a - b);
  const p95 = sorted[Math.min(n, Math.max(1, Math.ceil(0.95 * n))) - 1];
  // n < 2 时没有样本方差，suggested 只能是 null（不能拿单次渲染假装标定过）
  if (n < 2) {
    return {
      n, mean, stdev: null, max, p95,
      suggestedMinScoreGain: null, suggestedPerViewTolerance: null, usable: false,
    };
  }
  const variance = values.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1);
  const stdev = Math.sqrt(variance);
  const usable = Number.isFinite(stdev);
  return {
    n,
    mean,
    stdev: usable ? stdev : null,
    max,
    p95,
    suggestedMinScoreGain: usable ? r6(Math.max(DEFAULT_POLICY.minScoreGain, 3 * stdev)) : null,
    suggestedPerViewTolerance: usable ? r6(Math.max(DEFAULT_POLICY.perViewRegressionTolerance, 3 * stdev)) : null,
    usable,
  };
}

// ---------------------------------------------------------------- 候选比较

/**
 * 比较基线模型与候选模型的一次评估结果。
 *
 * @param {{objective:string, baseline:object, candidate:object, policy?:object}} input
 * @returns {{decision:'accepted'|'rejected'|'inconclusive', codes:string[], reasons:string[],
 *   deltas:{overall:number|null, perView:Array<{id:any, before:number|null, after:number|null, delta:number|null}>}}}
 */
export function compareCandidate({ objective, baseline, candidate, policy } = {}) {
  const base = normalizeSide(baseline);
  const cand = normalizeSide(candidate);
  const pol = resolvePolicy(policy);
  const codes = [];
  const reasons = [];
  const deltas = buildDeltas(base, cand);
  const done = (decision) => ({ decision, codes, reasons, deltas });

  // ---- 第 1 档：证据不足 → inconclusive（不通过，也不当作低分）
  if (base.error || cand.error) {
    codes.push('evaluation-error');
    reasons.push(`评估异常：基线${base.error ? `「${base.error}」` : '正常'}、候选${cand.error ? `「${cand.error}」` : '正常'}；异常结果既不能采纳也不能当作低分。`);
  }
  if (cand.source !== 'render') {
    codes.push('cpu-only-not-formal');
    reasons.push(`候选评估来源为 ${cand.source ?? '缺失'}，只有 render（浏览器渲染）结果才能正式采纳；cpu-approx 仅用于预筛。`);
  }
  if (base.overall === null || cand.overall === null) {
    codes.push('score-missing');
    reasons.push(`总分不可用：基线 overall=${fmt(base.overall)}，候选 overall=${fmt(cand.overall)}。`);
  }
  const degradedViews = cand.perView.filter((v) => v.degraded);
  if (degradedViews.length) {
    codes.push('evidence-degraded');
    reasons.push(`候选有 ${degradedViews.length} 个视角被标记 degraded（${degradedViews.map((v) => v.id ?? '?').join('、')}）：降级证据不能作为采纳依据。`);
  }
  if (!OBJECTIVES.includes(objective)) {
    codes.push('unknown-objective');
    reasons.push(`未知优化目标 ${JSON.stringify(objective ?? null)}，可选值：${OBJECTIVES.join(' / ')}。`);
  }
  const structureMissing = [];
  if (cand.structureErrors === null) structureMissing.push('候选 structure.errors');
  if (cand.structuralTotal === null) structureMissing.push('候选 structure.structuralTotal');
  if (base.structuralTotal === null) structureMissing.push('基线 structure.structuralTotal');
  if (structureMissing.length) {
    codes.push('structure-evidence-missing');
    reasons.push(`结构证据不足：缺少 ${structureMissing.join('、')}，无法证明结构未退化。`);
  }
  if (codes.length) return done('inconclusive');

  // ---- 第 2 档：结构硬约束 → rejected（PRD：正常基线要求结构 error 全为零）
  if (cand.structureErrors > 0) {
    codes.push('structural-errors');
    reasons.push(`候选仍有 ${cand.structureErrors} 条结构 error（PRD 要求正常基线全部为零）。`);
  }
  const increasedCodes = Object.keys(cand.structureCodes)
    .filter((code) => (num(cand.structureCodes[code]) ?? 0) > (num(base.structureCodes[code]) ?? 0))
    .sort();
  if (cand.structuralTotal > base.structuralTotal || increasedCodes.length) {
    codes.push('structural-regression');
    const parts = [];
    if (cand.structuralTotal > base.structuralTotal) {
      parts.push(`structuralTotal ${base.structuralTotal} → ${cand.structuralTotal}`);
    }
    if (increasedCodes.length) {
      parts.push(`结构 code 增加：${increasedCodes.map((code) => `${code} ${num(base.structureCodes[code]) ?? 0}→${num(cand.structureCodes[code]) ?? 0}`).join('、')}`);
    }
    reasons.push(`结构退化：${parts.join('；')}。`);
  }
  if (codes.length) return done('rejected');

  // ---- 第 3 档：逐视角门禁 → rejected
  const gateFails = cand.perView.filter((v) => v.structuralGatePassed === false);
  if (gateFails.length) {
    codes.push('per-view-gate-failed');
    reasons.push(`视角结构门禁未通过（单视角一票否决）：${gateFails.map((v) => `${v.id ?? '?'}${v.failedReasons.length ? `（${v.failedReasons.join('；')}）` : ''}`).join('、')}。`);
  }
  const tol = pol.perViewRegressionTolerance;
  const baseById = new Map(base.perView.map((v) => [String(v.id ?? ''), v]));
  const candById = new Map(cand.perView.map((v) => [String(v.id ?? ''), v]));
  const regressions = [];
  const missingViews = [];
  for (const [key, before] of baseById) {
    const after = candById.get(key);
    // 视角缺失或分数不可用都属于「这一视角没有可比证据」，不能算通过
    if (!after || before.score === null || after.score === null) {
      missingViews.push(before.id ?? key);
      continue;
    }
    const delta = after.score - before.score;
    if (delta < -tol) regressions.push({ id: before.id ?? key, before: before.score, after: after.score, delta });
  }
  if (regressions.length) {
    regressions.sort((a, b) => a.delta - b.delta);
    const worst = regressions.slice(0, 2)
      .map((r) => `${r.id} ${fmt(r.before)}→${fmt(r.after)}（${fmt(r.delta)}）`)
      .join('、');
    codes.push('per-view-regression');
    reasons.push(`逐视角退化超过容差 ${fmt(tol)}：最差 ${worst}${regressions.length > 2 ? `，共 ${regressions.length} 个视角` : ''}。`);
  }
  if (missingViews.length) {
    codes.push('per-view-missing');
    reasons.push(`基线有但候选缺失（或分数不可用）的视角：${missingViews.join('、')}。`);
  }
  if (codes.length) return done('rejected');

  // ---- 第 4 档：objective 判定
  if (objective === 'appearance') {
    const gain = cand.overall - base.overall;
    if (gain >= pol.minScoreGain) {
      codes.push('score-gain');
      reasons.push(`总分提升 ${fmt(gain)} ≥ minScoreGain=${fmt(pol.minScoreGain)}（${fmt(base.overall)} → ${fmt(cand.overall)}）。`);
      return done('accepted');
    }
    codes.push('insufficient-gain');
    reasons.push(`总分提升只有 ${fmt(gain)} < minScoreGain=${fmt(pol.minScoreGain)}，不值得写回模型。`);
    return done('rejected');
  }

  if (objective === 'structure-repair') {
    if (base.targetDefects === null || cand.targetDefects === null) {
      codes.push('defect-evidence-missing');
      reasons.push(`目标缺陷计数缺失：基线 targetDefects=${fmt(base.targetDefects)}，候选 targetDefects=${fmt(cand.targetDefects)}。`);
      return done('inconclusive');
    }
    if (cand.targetDefects >= base.targetDefects) {
      codes.push('no-defect-reduction');
      reasons.push(`目标缺陷未减少：${base.targetDefects} → ${cand.targetDefects}（要求严格减少）。`);
      return done('rejected');
    }
    const floor = base.overall - Math.max(tol, 0);
    if (cand.overall < floor) {
      codes.push('appearance-outside-noise');
      reasons.push(`缺陷已减少（${base.targetDefects} → ${cand.targetDefects}），但总分跌出噪声容差：${fmt(cand.overall)} < ${fmt(floor)}（容差 ${fmt(tol)}）。`);
      return done('rejected');
    }
    codes.push('defect-reduced');
    reasons.push(`目标缺陷减少 ${base.targetDefects} → ${cand.targetDefects}，总分 ${fmt(base.overall)} → ${fmt(cand.overall)} 仍在噪声容差 ${fmt(tol)} 内。`);
    return done('accepted');
  }

  if (objective === 'bom') {
    if (base.bomMismatch === null || cand.bomMismatch === null) {
      codes.push('bom-evidence-missing');
      reasons.push(`BOM 误差证据缺失：基线 partMismatch=${fmt(base.bomMismatch)}，候选 partMismatch=${fmt(cand.bomMismatch)}。`);
      return done('inconclusive');
    }
    if (cand.bomMismatch < base.bomMismatch) {
      codes.push('bom-error-reduced');
      reasons.push(`BOM 误差减少：${base.bomMismatch} → ${cand.bomMismatch}。`);
      return done('accepted');
    }
    codes.push('bom-error-not-reduced');
    reasons.push(`BOM 误差未减少：${base.bomMismatch} → ${cand.bomMismatch}。`);
    return done('rejected');
  }

  // 目标枚举已在第 1 档拦下，这里只是兜底（不可达）
  codes.push('unknown-objective');
  reasons.push(`未知优化目标 ${JSON.stringify(objective ?? null)}，未做任何判定。`);
  return done('inconclusive');
}

/** 比较用的差值表：overall 差 + 逐视角 before/after/delta（视角并集，基线在前） */
function buildDeltas(base, cand) {
  const ids = [];
  for (const v of [...base.perView, ...cand.perView]) {
    const key = String(v.id ?? '');
    if (!ids.some((seen) => seen.key === key)) ids.push({ key, id: v.id ?? null });
  }
  const beforeById = new Map(base.perView.map((v) => [String(v.id ?? ''), v.score]));
  const afterById = new Map(cand.perView.map((v) => [String(v.id ?? ''), v.score]));
  const perView = ids.map(({ key, id }) => {
    const before = beforeById.get(key) ?? null;
    const after = afterById.get(key) ?? null;
    return { id, before, after, delta: before === null || after === null ? null : after - before };
  });
  return {
    overall: base.overall === null || cand.overall === null ? null : cand.overall - base.overall,
    perView,
  };
}

// ---------------------------------------------------------------- 停止判定

/**
 * 优化循环是否应当停止。首个命中的判定即返回（顺序固定，见模块头）。
 *
 * @param {object} state 见 PRD §5 的循环状态
 * @returns {{stop:boolean, reason:string|null, detail:string|null}}
 */
export function decideStop(state) {
  const s = state && typeof state === 'object' ? state : {};
  const rounds = num(s.rounds) ?? 0;
  const maxRounds = num(s.maxRounds) ?? DEFAULT_POLICY.maxRounds;
  const consecutiveRejections = num(s.consecutiveRejections) ?? 0;
  const patience = num(s.patience) ?? DEFAULT_POLICY.patience;
  const elapsedMs = num(s.elapsedMs);
  const maxElapsedMs = num(s.maxElapsedMs);
  const finalRenderCalls = num(s.finalRenderCalls);
  const maxFinalRenderCalls = num(s.maxFinalRenderCalls);

  const stop = (reason, detail) => ({ stop: true, reason, detail });
  const go = () => ({ stop: false, reason: null, detail: null });

  if (s.cancelled === true) return stop('cancelled', '调用方已取消（cancelled=true），不再生成或评估候选。');
  if (s.interrupted === true) return stop('interrupted', '收到中断信号（interrupted=true），中止优化循环。');
  if (s.failed === true) return stop('failed', '上一轮优化失败（failed=true），停止循环，交由上层决定是否重试。');
  if (s.missingEvidence === true) return stop('missing-evidence', '证据不足（缺绑定或快照已失效），继续优化只会放大错误，停止。');
  if (s.unsupportedStructure === true) return stop('unsupported-structure', '模型含当前优化器不支持的机构（SNOT/机关/子组件），停止优化。');

  const budgetHits = [];
  if (rounds >= maxRounds) budgetHits.push(`已跑 ${rounds} 轮，达到 maxRounds=${maxRounds}`);
  if (elapsedMs !== null && maxElapsedMs !== null && elapsedMs >= maxElapsedMs) {
    budgetHits.push(`已耗时 ${elapsedMs}ms，达到 maxElapsedMs=${maxElapsedMs}`);
  }
  if (finalRenderCalls !== null && maxFinalRenderCalls !== null && finalRenderCalls >= maxFinalRenderCalls) {
    budgetHits.push(`正式渲染 ${finalRenderCalls} 次，达到 maxFinalRenderCalls=${maxFinalRenderCalls}`);
  }
  if (budgetHits.length) return stop('budget-exhausted', `${budgetHits.join('；')}。`);

  // 去重只在「本轮没有任何新候选」时算停止理由：A→B→A 的循环不该被当成新进展
  if (s.duplicateOnly === true) {
    return stop('duplicate-candidate', '本轮候选全部因 hash 去重被跳过（疑似 A→B→A 循环），没有新候选可评估。');
  }

  if (s.candidateAvailable !== true) {
    if (consecutiveRejections >= patience) {
      return stop('converged', `本轮没有可评估候选，且已连续 ${consecutiveRejections} 次拒绝，达到 patience=${patience}。`);
    }
    return stop('no-improving-candidate', `本轮没有生成候选（candidateAvailable=${fmt(s.candidateAvailable)}），连续拒绝 ${consecutiveRejections} 次 < patience=${patience}。`);
  }

  if (s.pendingImprovement === true) return go();
  if (consecutiveRejections >= patience) {
    return stop('converged', `已连续 ${consecutiveRejections} 次拒绝，达到 patience=${patience}，继续跑只会重复同一批候选。`);
  }
  return go();
}
