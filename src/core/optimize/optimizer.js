/**
 * @fileoverview 多轮优化器（S09 / FR-06）。
 *
 * 职责边界：本模块只管**轮次、预算、去重、停止、检查点与恢复**；
 * 「怎么生成候选」「怎么评估」「怎么提交」全部由调用方注入。这样：
 *   · 单元测试可以用假的 generate/evaluate/commit 验证预算与停止语义（不烧渲染）；
 *   · 产品链路上注入的是真实 revise + 真实 diff + 真 store 提交，代码路径完全一致。
 *
 * 不可动摇的语义（PRD FR-05/FR-06）：
 *   1. 接受后**必须**重新 validate → diagnose → diff，用新版本生成下一轮候选；
 *   2. 拒绝后从**同一基线**评价下一个候选，被拒动作的库存不得带入；
 *   3. 保存已见模型 hash，阻止 A→B→A；
 *   4. 停止优化 ≠ 正式交付：`status` 只描述优化，不写 `delivery.formal`。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { stableHash } from '../session-store.js';
import { compareCandidate, decideStop } from './policy.js';
import { buildCandidateReceipt } from './receipt.js';

export const OPTIMIZE_RUN_SCHEMA = 'brickkit-optimize-run/1';
export const OPTIMIZE_CHECKPOINT_SCHEMA = 'brickkit-optimize-checkpoint/1';

/** 优化状态（与会话的五值状态**分开**，避免把「停止优化」混成「正式交付完成」）。 */
export const OPTIMIZE_STATUS = Object.freeze([
  'idle', 'running', 'needs-input', 'converged', 'budget-exhausted', 'cancelled', 'interrupted', 'failed',
]);

/** 停止原因 → 优化状态。注意 `converged` 不表示原物逐件恢复。 */
export function statusForStopReason(reason) {
  switch (reason) {
    case 'cancelled': return 'cancelled';
    case 'interrupted': return 'interrupted';
    case 'failed': return 'failed';
    case 'missing-evidence': return 'needs-input';
    case 'unsupported-structure': return 'needs-input';
    case 'budget-exhausted': return 'budget-exhausted';
    case 'converged':
    case 'no-improving-candidate':
    case 'duplicate-candidate':
      return 'converged';
    default: return 'failed';
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
  return file;
}

/** 检查点存储（默认落在 `<sessionDir>/optimize/`）。写盘是原子替换，半写不可见。 */
export function createCheckpointStore({ file }) {
  const read = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return raw && typeof raw === 'object' ? raw : null;
    } catch { return null; }
  };
  return {
    file,
    read,
    write: (state) => writeJsonAtomic(file, { ...state, schema: OPTIMIZE_CHECKPOINT_SCHEMA, savedAt: new Date().toISOString() }),
    clear: () => { try { fs.rmSync(file); } catch { /* 不存在即无需清 */ } },
  };
}

const emptyRound = (round) => ({
  round, accepted: 0, rejected: 0, inconclusive: 0, candidates: [], startedAt: null, endedAt: null,
});

/**
 * 跑一次优化。
 *
 * @param {object} args
 * @param {string} args.runId
 * @param {'appearance'|'structure-repair'|'bom'} args.objective
 * @param {object} args.policy `policy.js` 的 DEFAULT_POLICY 形状（已可按噪声标定覆盖）
 * @param {object} args.snapshot 优化快照（`snapshot.js`），用于检查点与回执的输入绑定
 * @param {object} args.baseline 当前模型基线评估（归一化：{overall, perView, structure, source}）
 * @param {Function} args.generateCandidates 见下
 * @param {Function} args.evaluateCandidate 见下
 * @param {Function} args.commitCandidate 见下
 * @param {Function} [args.refreshBaseline] 接受后重诊断/重评分；不注入时退化为「用候选评估当新基线」
 * @param {object} args.checkpoint createCheckpointStore 的返回
 * @param {Function} [args.shouldCancel] 每次动作前问一次
 * @param {object} [args.resume] 是否从检查点续跑（默认 true）
 * @param {Function} [args.now]
 * @param {Function} [args.log]
 *
 * `generateCandidates({round, attempt, model, seenHashes, baseline})` →
 *   `{ candidates: [{candidateId, model, rule, actionDigest, actions, inventoryBefore, inventoryAfter, skipped}],
 *      stop: {reason, detail}|null, evidence?: {diagnose, diffReport} }`
 * `evaluateCandidate({candidate, round, baseline})` → 归一化评估（`evaluate.js` 的输出）
 * `commitCandidate({candidate, evaluation, receipt, baseline})` →
 *   `{ok, committedModelSha, conflicts, reasons}`
 */
export async function runOptimization({
  runId, objective = 'appearance', policy, snapshot = null, baseline,
  generateCandidates, evaluateCandidate, commitCandidate, refreshBaseline = null,
  checkpoint, shouldCancel = () => false, resume = true, now = () => Date.now(), log = () => {},
} = {}) {
  if (!policy || typeof policy !== 'object') throw new Error('runOptimization 需要 policy');
  if (!baseline || typeof baseline !== 'object') throw new Error('runOptimization 需要 baseline 评估');
  for (const [name, fn] of [['generateCandidates', generateCandidates], ['evaluateCandidate', evaluateCandidate], ['commitCandidate', commitCandidate]]) {
    if (typeof fn !== 'function') throw new Error(`runOptimization 需要 ${name}`);
  }
  if (!checkpoint || typeof checkpoint.read !== 'function') throw new Error('runOptimization 需要 checkpoint');

  const startedAt = now();
  const budget = {
    maxRounds: Number.isFinite(policy.maxRounds) ? policy.maxRounds : 5,
    maxCandidatesPerRound: Number.isFinite(policy.maxCandidatesPerRound) ? policy.maxCandidatesPerRound : 8,
    patience: Number.isFinite(policy.patience) ? policy.patience : 2,
    maxElapsedMs: Number.isFinite(policy.maxElapsedMs) ? policy.maxElapsedMs : null,
    maxFinalRenderCalls: Number.isFinite(policy.maxFinalRenderCalls) ? policy.maxFinalRenderCalls : null,
  };

  // —— 恢复：只有输入快照与基线都一致才续跑，否则要求重建基线（不拿旧结论套新输入）——
  const saved = resume ? checkpoint.read() : null;
  const snapshotDigest = snapshot?.digest ?? null;
  let state;
  if (saved && saved.runId === runId) {
    const sameTask = (saved.snapshotDigest ?? null) === snapshotDigest
      && (saved.objective ?? null) === objective
      && (saved.baselineModelSha ?? null) === (baseline.modelSha ?? saved.baselineModelSha ?? null);
    if (!sameTask) {
      return {
        schema: OPTIMIZE_RUN_SCHEMA, runId, status: 'failed',
        stopReason: 'missing-evidence',
        stopDetail: '检查点的输入快照/目标/基线模型与当前不一致：必须先重建基线再优化（旧检查点不得续跑）',
        objective, policy: { ...policy }, budget,
        used: { rounds: 0, candidates: 0, finalRenderCalls: 0, elapsedMs: 0 },
        baseline, best: null, rounds: [], receipts: [], seenHashes: [], recoveredFrom: saved.runId ?? null,
      };
    }
    state = {
      rounds: Array.isArray(saved.rounds) ? saved.rounds : [],
      receipts: Array.isArray(saved.receipts) ? saved.receipts : [],
      seenHashes: Array.isArray(saved.seenHashes) ? saved.seenHashes : [],
      used: { rounds: 0, candidates: 0, finalRenderCalls: 0, elapsedMs: 0, ...(saved.used || {}) },
      consecutiveRejections: Number(saved.consecutiveRejections ?? 0),
      currentBaseline: saved.baseline ?? baseline,
      best: saved.best ?? null,
      lastOutcome: saved.lastOutcome ?? null,
      resumed: true,
    };
    log(`恢复优化 ${runId}：已跑 ${state.rounds.length} 轮、${state.used.candidates} 个候选`);
  } else {
    state = {
      rounds: [], receipts: [], seenHashes: [],
      used: { rounds: 0, candidates: 0, finalRenderCalls: 0, elapsedMs: 0 },
      consecutiveRejections: 0,
      currentBaseline: baseline,
      best: { modelSha: baseline.modelSha ?? null, evaluation: baseline, at: null },
      lastOutcome: null,
      resumed: false,
    };
  }

  const persist = (extra = {}) => checkpoint.write({
    runId, objective, snapshotDigest,
    baselineModelSha: baseline.modelSha ?? null,
    baseline: state.currentBaseline,
    rounds: state.rounds,
    receipts: state.receipts,
    seenHashes: state.seenHashes,
    // 轮次以「已落盘的 round 记录数」为准，避免两个计数器各记一份而漂移。
    used: { ...state.used, rounds: state.rounds.length, elapsedMs: state.used.elapsedMs + (now() - startedAt) },
    consecutiveRejections: state.consecutiveRejections,
    best: state.best,
    lastOutcome: state.lastOutcome,
    ...extra,
  });

  const makeStop = (reason, detail) => ({
    schema: OPTIMIZE_RUN_SCHEMA,
    runId,
    status: statusForStopReason(reason),
    stopReason: reason,
    stopDetail: detail ?? null,
    objective,
    policy: { ...policy },
    budget,
    used: { ...state.used, rounds: state.rounds.length, elapsedMs: state.used.elapsedMs + (now() - startedAt) },
    baseline,
    best: state.best,
    rounds: state.rounds,
    receipts: state.receipts,
    seenHashes: state.seenHashes,
    recoveredFrom: state.resumed ? runId : null,
    // 显式声明：停止优化不等于正式交付（交付资格由导出/交付门禁另行判定）。
    deliveryEligible: false,
  });

  // 基线 hash 入去重集合：防止候选把模型改回初始版本。
  const baselineSha = baseline.modelSha ?? (snapshot?.modelSha ?? null);
  if (baselineSha && !state.seenHashes.includes(baselineSha)) state.seenHashes.push(baselineSha);

  for (;;) {
    // 轮次边界的停止判定统一走 `policy.decideStop`（纯函数、单测覆盖），
    // 避免优化器里再手写一套阈值判断而与策略模块漂移。
    const boundary = decideStop({
      rounds: state.rounds.length,
      maxRounds: budget.maxRounds,
      consecutiveRejections: state.consecutiveRejections,
      patience: budget.patience,
      elapsedMs: state.used.elapsedMs + (now() - startedAt),
      maxElapsedMs: budget.maxElapsedMs,
      finalRenderCalls: state.used.finalRenderCalls,
      maxFinalRenderCalls: budget.maxFinalRenderCalls,
      cancelled: shouldCancel(),
      // 轮次边界上「有没有候选」由下面的 generate 决定，这里先按「有」处理。
      candidateAvailable: true,
    });
    if (boundary.stop) {
      persist();
      return makeStop(boundary.reason, boundary.detail);
    }

    const roundNo = state.rounds.length + 1;
    const roundRecord = emptyRound(roundNo);
    roundRecord.startedAt = new Date().toISOString();

    // —— 生成候选（用**当前**基线模型生成；接受后会重新诊断）——
    let generated;
    try {
      generated = await generateCandidates({
        round: roundNo,
        attempt: 0,
        model: state.currentBaseline.modelObject ?? null,
        baseline: state.currentBaseline,
        seenHashes: [...state.seenHashes],
        snapshot,
      });
    } catch (err) {
      roundRecord.endedAt = new Date().toISOString();
      state.rounds.push(roundRecord);
      persist();
      return makeStop('failed', `候选生成异常：${String(err?.message || err).slice(0, 400)}`);
    }
    if (generated?.stop?.reason) {
      // 生成侧的显式停止（缺证据 / 不支持的结构）：如实上报，不伪装成「无改善」。
      roundRecord.endedAt = new Date().toISOString();
      if (roundRecord.candidates.length) state.rounds.push(roundRecord);
      persist();
      return makeStop(generated.stop.reason, generated.stop.detail ?? null);
    }
    const candidates = Array.isArray(generated?.candidates) ? generated.candidates.slice(0, budget.maxCandidatesPerRound) : [];
    if (!candidates.length) {
      roundRecord.endedAt = new Date().toISOString();
      if (roundRecord.candidates.length) state.rounds.push(roundRecord);
      persist();
      const reason = state.consecutiveRejections >= budget.patience ? 'converged' : 'no-improving-candidate';
      return makeStop(reason, `第 ${roundNo} 轮没有生成任何候选（已连续 ${state.consecutiveRejections} 轮无接受）`);
    }

    let acceptedThisRound = null;
    for (const candidate of candidates) {
      if (shouldCancel()) {
        roundRecord.endedAt = new Date().toISOString();
        state.rounds.push(roundRecord);
        persist({ cancelled: true });
        return makeStop('cancelled', `用户取消（第 ${roundNo} 轮已评估 ${roundRecord.candidates.length} 个候选）`);
      }
      if (budget.maxFinalRenderCalls != null && state.used.finalRenderCalls >= budget.maxFinalRenderCalls) break;

      const candidateSha = candidate.modelSha ?? (candidate.model ? stableHash(candidate.model) : null);
      const entry = {
        candidateId: candidate.candidateId ?? `r${roundNo}-c${roundRecord.candidates.length + 1}`,
        rule: candidate.rule ?? null,
        actionDigest: candidate.actionDigest ?? null,
        candidateModelSha: candidateSha,
        parentModelSha: baseline.modelSha ?? null,
        decision: null,
        codes: [],
        reasons: [],
        deltas: null,
        evaluation: null,
        elapsedMs: 0,
      };
      // —— 去重（A→B→A）：已见过的模型内容不再花渲染预算 ——
      if (candidateSha && state.seenHashes.includes(candidateSha)) {
        entry.decision = 'rejected';
        entry.codes = ['duplicate-candidate'];
        entry.reasons = [`候选模型内容与已评估过的版本相同（${String(candidateSha).slice(0, 8)}…）：不再重复评价`];
        roundRecord.candidates.push(entry);
        roundRecord.rejected += 1;
        continue;
      }

      const t0 = now();
      let evaluation;
      try {
        evaluation = await evaluateCandidate({ candidate, round: roundNo, baseline: state.currentBaseline });
        state.used.finalRenderCalls += evaluation?.source === 'render' ? 1 : 0;
      } catch (err) {
        evaluation = {
          schema: 'brickkit-optimize-evaluation/1', ok: false, source: null, overall: null, perView: [],
          structure: null, gate: null, error: `evaluate-threw: ${String(err?.message || err).slice(0, 300)}`,
        };
      }
      state.used.candidates += 1;
      entry.elapsedMs = now() - t0;
      entry.evaluation = summarizeEvaluation(evaluation);
      if (candidateSha) state.seenHashes.push(candidateSha);

      const verdict = compareWithPolicy({ objective, baseline: state.currentBaseline, candidate: evaluation, policy });
      entry.decision = verdict.decision;
      entry.codes = verdict.codes;
      entry.reasons = verdict.reasons;
      entry.deltas = verdict.deltas;
      roundRecord.candidates.push(entry);

      if (verdict.decision !== 'accepted') {
        if (verdict.decision === 'rejected') roundRecord.rejected += 1;
        else roundRecord.inconclusive += 1;
        state.lastOutcome = verdict.decision;
        persist({ lastOutcome: state.lastOutcome });
        continue;
      }

      // —— 接受：构造回执 → CAS 提交 ——
      const receipt = buildReceipt({
        runId, round: roundNo, objective, snapshot,
        baseline: state.currentBaseline, candidate, evaluation, verdict,
        candidateId: entry.candidateId,
      });
      let commitResult;
      try {
        commitResult = await commitCandidate({ candidate, evaluation, receipt, baseline: state.currentBaseline });
      } catch (err) {
        commitResult = { ok: false, conflicts: [], reasons: [`提交异常：${String(err?.message || err).slice(0, 300)}`], committedModelSha: null };
      }
      if (!commitResult?.ok) {
        entry.decision = 'rejected';
        entry.codes = [...new Set([...(commitResult?.conflicts ?? []), 'commit-failed'])];
        entry.reasons = commitResult?.reasons ?? ['提交失败'];
        roundRecord.rejected += 1;
        state.lastOutcome = 'commit-failed';
        persist({ lastOutcome: state.lastOutcome });
        // CAS 冲突意味着用户改了模型：旧基线已失效，必须停下重建基线，不能继续拿旧基线评价。
        if ((commitResult?.conflicts ?? []).includes('model-changed')) {
          roundRecord.endedAt = new Date().toISOString();
          state.rounds.push(roundRecord);
          state.receipts.push({ ...receipt, decision: 'rejected', committedModelSha: null, reasons: entry.reasons });
          persist();
          return makeStop('missing-evidence', `提交时检测到模型已被并发修改（CAS 冲突）：不覆盖用户修改，请重建基线后继续`);
        }
        continue;
      }

      const committedSha = commitResult.committedModelSha ?? candidateSha;
      const committedReceipt = { ...receipt, decision: 'accepted', committedModelSha: committedSha };
      state.receipts.push(committedReceipt);
      entry.committedModelSha = committedSha;
      roundRecord.accepted += 1;
      acceptedThisRound = { candidate, evaluation, receipt: committedReceipt, committedSha };
      state.lastOutcome = 'accepted';

      // —— 改后重新 validate → diagnose → diff（FR-06 的硬要求）——
      let nextBaseline;
      if (typeof refreshBaseline === 'function') {
        try {
          const refreshed = await refreshBaseline({ modelSha: committedSha, candidate, evaluation });
          state.used.finalRenderCalls += refreshed?.evaluation?.source === 'render' ? 1 : 0;
          nextBaseline = refreshed?.evaluation ?? null;
          if (!nextBaseline) throw new Error('refreshBaseline 未返回评估');
          nextBaseline = { ...nextBaseline, modelSha: committedSha, modelObject: refreshed?.model ?? candidate.model ?? null };
          if (refreshed?.structure) nextBaseline.structure = refreshed.structure;
        } catch (err) {
          roundRecord.endedAt = new Date().toISOString();
          state.rounds.push(roundRecord);
          persist();
          return makeStop('failed', `采纳后重评失败（模型已是新版本，检查点保留）：${String(err?.message || err).slice(0, 400)}`);
        }
      } else {
        // 没注入重评时，用候选评估当新基线——**但必须写明它没有重新诊断过**。
        nextBaseline = {
          ...evaluation,
          modelSha: committedSha,
          modelObject: candidate.model ?? null,
          reDiagnosed: false,
        };
      }
      state.currentBaseline = nextBaseline;
      state.best = { modelSha: committedSha, evaluation: nextBaseline, at: new Date().toISOString() };
      state.consecutiveRejections = 0;
      break;   // 本轮已接受：进入下一轮，用新版本重新生成候选
    }

    roundRecord.endedAt = new Date().toISOString();
    state.rounds.push(roundRecord);
    if (!acceptedThisRound) {
      state.consecutiveRejections += 1;
      if (state.consecutiveRejections >= budget.patience) {
        persist();
        return makeStop('converged', `连续 ${state.consecutiveRejections} 轮没有候选被接受（patience=${budget.patience}）`);
      }
      if (roundRecord.candidates.length && roundRecord.candidates.every((c) => c.codes.includes('duplicate-candidate'))) {
        persist();
        return makeStop('duplicate-candidate', `第 ${roundNo} 轮所有候选都与已见版本重复：停止以免 A→B→A 循环`);
      }
    }
    persist();
  }
}

/** 回执里只放评估摘要（完整 perView 进 round 记录，避免回执爆炸）。 */
function summarizeEvaluation(evaluation) {
  if (!evaluation) return null;
  return {
    source: evaluation.source ?? null,
    overall: evaluation.overall ?? null,
    ok: evaluation.ok === true,
    error: evaluation.error ?? null,
    structure: evaluation.structure
      ? { errors: evaluation.structure.errors ?? null, structuralTotal: evaluation.structure.structuralTotal ?? null }
      : null,
    degradedViews: evaluation.degradedViews ?? null,
    scoredViews: evaluation.scoredViews ?? null,
  };
}

/** 组合判定：把比较逻辑集中在 policy.js（纯函数，可单测），优化器只消费结论。 */
function compareWithPolicy({ objective, baseline, candidate, policy }) {
  return compareCandidate({ objective, baseline, candidate, policy });
}

/** 组装候选回执：字段与判定口径统一走 receipt.js，避免本文件另造一套而漂移。 */
function buildReceipt({ runId, round, objective, snapshot, baseline, candidate, evaluation, verdict, candidateId }) {
  return buildCandidateReceipt({
    candidateId,
    runId,
    round,
    attempt: 1,
    objective,
    parentModelSha: baseline?.modelSha ?? null,
    candidateModelSha: candidate?.modelSha ?? (candidate?.model ? stableHash(candidate.model) : null),
    inputDigest: snapshot?.digest ?? null,
    rule: candidate?.rule ?? null,
    actionDigest: candidate?.actionDigest ?? candidate?.actions ?? null,
    evidenceRefs: Array.isArray(candidate?.evidenceRefs) ? candidate.evidenceRefs : [],
    inventoryBeforeDigest: candidate?.inventoryBeforeDigest ?? baseline?.inventoryDigest ?? null,
    inventoryAfterDigest: candidate?.inventoryAfterDigest ?? null,
    structureBefore: baseline?.structure ? { errors: baseline.structure.errors, structuralTotal: baseline.structure.structuralTotal } : null,
    structureAfter: evaluation?.structure ? { errors: evaluation.structure.errors, structuralTotal: evaluation.structure.structuralTotal } : null,
    perViewBefore: Array.isArray(baseline?.perView) ? baseline.perView.map((v) => ({ id: v.id, score: v.score, degraded: v.degraded === true })) : [],
    perViewAfter: Array.isArray(evaluation?.perView) ? evaluation.perView.map((v) => ({ id: v.id, score: v.score, degraded: v.degraded === true })) : [],
    evaluationSource: evaluation?.source ?? null,
    decision: verdict.decision,
    reasons: verdict.reasons,
    codes: verdict.codes,
    committedModelSha: null,
    elapsedMs: null,
    error: evaluation?.error ?? null,
    createdAt: new Date().toISOString(),
  });
}

/** 生成一个稳定候选 id（调用方也可自带）。 */
export function candidateIdFor({ runId, round, index, rule = 'cand' }) {
  const nonce = crypto.createHash('sha256')
    .update(`${runId}|${round}|${index}|${rule}`)
    .digest('hex').slice(0, 8);
  return `c${round}-${index + 1}-${nonce}`;
}
