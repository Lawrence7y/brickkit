// S07/S09：候选隔离、CAS 原子提交、崩溃恢复、多轮优化（预算/去重/停止/取消/恢复）。
// 这些用例全部用**假的** generate/evaluate/commit，只验证控制流语义——不烧渲染预算。
// 真实渲染链的证据在 test/photo-optimize-cli.test.mjs 与验收日志里。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createCandidateWorkspace, candidateWorkspaceDigest } from '../src/core/optimize/sandbox.js';
import { checkCas, beginTransaction, commitTransaction, recoverTransactions, listTransactions, modelShaOf } from '../src/core/optimize/commit.js';
import { runOptimization, statusForStopReason, createCheckpointStore } from '../src/core/optimize/optimizer.js';
import { DEFAULT_POLICY, measureScoreNoise } from '../src/core/optimize/policy.js';

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-opt-'));

const mkBaseline = (overall = 0.80, extra = {}) => ({
  modelSha: 'sha-base',
  overall,
  perView: [{ id: 'v1', score: overall, degraded: false, structuralGatePassed: true }],
  structure: { errors: 0, structuralTotal: 0, codes: {} },
  source: 'render',
  ...extra,
});

const mkEval = (overall, extra = {}) => ({
  schema: 'brickkit-optimize-evaluation/1',
  ok: true,
  source: 'render',
  overall,
  perView: [{ id: 'v1', score: overall, degraded: false, structuralGatePassed: true }],
  structure: { errors: 0, structuralTotal: 0, codes: {} },
  gate: { passed: true },
  error: null,
  ...extra,
});

const cand = (id, sha) => ({ candidateId: id, modelSha: sha, model: { id: sha }, rule: 'R3' });

/** 造一个「只读一次就耗尽」的候选流。 */
function scriptedGenerator(rounds) {
  let i = 0;
  return async () => {
    const spec = rounds[i++];
    if (!spec) return { candidates: [], stop: { reason: 'converged', detail: '脚本候选耗尽' } };
    return spec;
  };
}

test('S07 sandbox：候选目录不得落在正式会话的证据目录里', () => {
  const root = tmpRoot();
  const sessionDir = path.join(root, 'work', 'sess');
  fs.mkdirSync(path.join(sessionDir, 'photos'), { recursive: true });
  assert.throws(
    () => createCandidateWorkspace({
      sessionDir, candidatesRoot: path.join(sessionDir, 'runs'), candidateId: 'cand-a',
      model: { parts: [] }, manifest: { photos: [] }, photosDir: path.join(sessionDir, 'photos'),
    }),
    /不得落在正式会话/,
  );
});

test('S07 sandbox：候选写模型只落在候选目录，正式模型字节不变', () => {
  const root = tmpRoot();
  const sessionDir = path.join(root, 'work', 'sess');
  const photosDir = path.join(sessionDir, 'photos');
  fs.mkdirSync(photosDir, { recursive: true });
  fs.writeFileSync(path.join(photosDir, 'v1.png'), 'PNGBYTES');
  const officialModel = path.join(sessionDir, 'model.brick.json');
  fs.writeFileSync(officialModel, '{"parts":[]}\n');
  const before = fs.readFileSync(officialModel, 'utf8');

  const ws = createCandidateWorkspace({
    sessionDir,
    candidatesRoot: path.join(sessionDir, 'candidates'),
    candidateId: 'cand-a',
    model: { parts: [{ id: 'p1' }] },
    manifest: { photos: [{ id: 'v1', file: 'v1.png' }] },
    photosDir,
  });
  assert.ok(ws.dir.startsWith(path.join(sessionDir, 'candidates')));
  assert.deepEqual(ws.copiedPhotos, ['v1.png'], '候选必须复制同一批照片字节');
  ws.writeModel({ parts: [{ id: 'p2' }] });
  assert.equal(fs.readFileSync(officialModel, 'utf8'), before, '试算不得改动正式模型');
  assert.equal(ws.readModel().parts[0].id, 'p2');
  assert.match(candidateWorkspaceDigest(ws), /^[0-9a-f]{64}$/);
});

test('S07 CAS：模型/照片/清单任一变化即冲突', () => {
  const expected = { modelSha: 'a', photoSetHash: 'p', manifestDigest: 'm' };
  assert.equal(checkCas({ expected, current: { ...expected } }).ok, true);

  const modelChanged = checkCas({ expected, current: { ...expected, modelSha: 'b' } });
  assert.equal(modelChanged.ok, false);
  assert.deepEqual(modelChanged.conflicts, ['model-changed']);
  assert.match(modelChanged.reasons.join(), /放弃旧候选/);

  assert.deepEqual(checkCas({ expected, current: { ...expected, photoSetHash: 'q' } }).conflicts, ['photos-changed']);
  assert.deepEqual(checkCas({ expected, current: { ...expected, manifestDigest: 'n' } }).conflicts, ['manifest-changed']);
});

test('S07 commit：正常提交写模型、落 committed，并保留父/候选两份内容', () => {
  const root = tmpRoot();
  const txDir = path.join(root, 'transactions');
  let current = { parts: [{ id: 'p1' }] };
  const writeModel = (m) => { current = JSON.parse(JSON.stringify(m)); };
  const readModel = () => current;
  const tx = beginTransaction({
    txDir, txId: 'tx-1', parentModel: current, candidateModel: { parts: [{ id: 'p1' }, { id: 'p2' }] },
    receipt: { candidateId: 'c1' }, expected: { modelSha: modelShaOf(current) },
  });
  const res = commitTransaction({ tx, writeModel, readModel });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.state, 'committed');
  assert.equal(current.parts.length, 2);
  assert.equal(res.committedModelSha, modelShaOf(current));
  const rows = listTransactions(txDir);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'committed');
  assert.ok(fs.existsSync(path.join(tx.dir, 'model.parent.json')));
  assert.ok(fs.existsSync(path.join(tx.dir, 'receipt.json')));
});

test('S07 commit：提交前并发改模 → CAS 拒绝且不覆盖用户版本', () => {
  const root = tmpRoot();
  const txDir = path.join(root, 'transactions');
  const parent = { parts: [{ id: 'p1' }] };
  let current = parent;
  const tx = beginTransaction({
    txDir, txId: 'tx-2', parentModel: parent, candidateModel: { parts: [{ id: 'p2' }] },
    expected: { modelSha: modelShaOf(parent) },
  });
  // 用户在这一刻改了模型
  current = { parts: [{ id: 'user-edit' }] };
  const res = commitTransaction({ tx, writeModel: (m) => { current = m; }, readModel: () => current });
  assert.equal(res.ok, false);
  assert.equal(res.state, 'aborted');
  assert.deepEqual(res.conflicts, ['model-changed']);
  assert.deepEqual(current.parts, [{ id: 'user-edit' }], '用户版本必须原样保留');
});

test('S07 commit：写模型抛异常 → 模型保持父版本、事务标 failed', () => {
  const root = tmpRoot();
  const txDir = path.join(root, 'transactions');
  const parent = { parts: [{ id: 'p1' }] };
  let current = parent;
  const tx = beginTransaction({ txDir, txId: 'tx-3', parentModel: parent, candidateModel: { parts: [{ id: 'p2' }] }, expected: { modelSha: modelShaOf(parent) } });
  const res = commitTransaction({ tx, writeModel: () => { throw new Error('disk full'); }, readModel: () => current });
  assert.equal(res.ok, false);
  assert.equal(res.state, 'failed');
  assert.match(res.error, /disk full/);
  assert.deepEqual(current, parent, '写失败时模型必须是完整的父版本（不留半成品）');
});

test('S07 恢复：pending 事务按模型实际 sha 裁决（committed / aborted / diverged）', () => {
  const root = tmpRoot();
  const txDir = path.join(root, 'transactions');
  const parent = { parts: [{ id: 'p1' }] };
  const candidate = { parts: [{ id: 'p2' }] };
  // 三个 pending 事务：一个其实已写入、一个没写入、一个被第三方改过
  const a = beginTransaction({ txDir, txId: 'tx-a', parentModel: parent, candidateModel: candidate, expected: { modelSha: modelShaOf(parent) } });
  const b = beginTransaction({ txDir, txId: 'tx-b', parentModel: parent, candidateModel: { parts: [{ id: 'p3' }] }, expected: { modelSha: modelShaOf(parent) } });

  // 当前模型 = 候选 a 的内容
  const res1 = recoverTransactions({ txDir, readModel: () => candidate });
  const byId = Object.fromEntries(res1.recovered.map((r) => [r.txId, r]));
  assert.equal(byId['tx-a'].state, 'committed', '模型已是候选内容 → 补记 committed');
  assert.equal(byId['tx-b'].state, 'diverged', '模型既非父也非候选 → 不动模型、标 diverged');
  assert.equal(listTransactions(txDir).find((t) => t.txId === 'tx-a').state, 'committed');

  assert.ok(a.txId && b.txId);
});

test('S09 优化：改善候选被接受、退步候选被淘汰，且接受后重新生成下一轮', async () => {
  const root = tmpRoot();
  const checkpoint = createCheckpointStore({ file: path.join(root, 'checkpoint.json') });
  const evaluations = {
    'c-ok': mkEval(0.86),
    'c-bad': mkEval(0.78),
  };
  const committed = [];
  const gen = scriptedGenerator([
    { candidates: [cand('c-bad', 'sha-bad')] },
    { candidates: [cand('c-ok', 'sha-ok')] },
    { candidates: [], stop: { reason: 'converged', detail: '无更多候选' } },
  ]);
  const result = await runOptimization({
    runId: 'opt-1',
    objective: 'appearance',
    policy: { ...DEFAULT_POLICY, maxRounds: 5, patience: 3 },
    snapshot: { digest: 'snap-1' },
    baseline: mkBaseline(0.80),
    checkpoint,
    generateCandidates: gen,
    evaluateCandidate: async ({ candidate }) => evaluations[candidate.candidateId],
    commitCandidate: async ({ candidate }) => {
      committed.push(candidate.candidateId);
      return { ok: true, committedModelSha: candidate.modelSha, conflicts: [], reasons: [] };
    },
  });
  assert.equal(result.status, 'converged');
  assert.equal(result.stopReason, 'converged');
  assert.deepEqual(committed, ['c-ok'], '只有改善候选被提交');
  const decisions = result.rounds.flatMap((r) => r.candidates.map((c) => [c.candidateId, c.decision]));
  assert.deepEqual(decisions, [['c-bad', 'rejected'], ['c-ok', 'accepted']]);
  assert.equal(result.best.modelSha, 'sha-ok');
  assert.equal(result.receipts.length, 1);
  assert.equal(result.receipts[0].committedModelSha, 'sha-ok');
  assert.equal(result.deliveryEligible, false, '停止优化不表示可交付');
});

test('S09 优化：重复候选（A→B→A）不再花渲染预算', async () => {
  const root = tmpRoot();
  const checkpoint = createCheckpointStore({ file: path.join(root, 'checkpoint.json') });
  const evals = [];
  let call = 0;
  const gen = async () => {
    call += 1;
    if (call === 1) return { candidates: [cand('c1', 'sha-1')] };
    // 第二轮给回**同一个**内容：必须被去重
    if (call === 2) return { candidates: [cand('c2', 'sha-1')] };
    return { candidates: [], stop: { reason: 'converged', detail: '脚本结束' } };
  };
  const result = await runOptimization({
    runId: 'opt-dup',
    objective: 'appearance',
    policy: { ...DEFAULT_POLICY, maxRounds: 6, patience: 5 },
    snapshot: { digest: 'snap-dup' },
    baseline: mkBaseline(0.80),
    checkpoint,
    generateCandidates: gen,
    evaluateCandidate: async ({ candidate }) => { evals.push(candidate.candidateId); return mkEval(0.70); },
    commitCandidate: async () => { throw new Error('不该提交退步候选'); },
  });
  assert.equal(evals.length, 1, `重复候选不得重复评估，实际评估了 ${evals.length} 次`);
  const dupEntry = result.rounds.flatMap((r) => r.candidates).find((c) => c.candidateId === 'c2');
  assert.ok(dupEntry.codes.includes('duplicate-candidate'), JSON.stringify(dupEntry));
});

test('S09 优化：预算耗尽（maxRounds）明确停止', async () => {
  const root = tmpRoot();
  const checkpoint = createCheckpointStore({ file: path.join(root, 'checkpoint.json') });
  let n = 0;
  const result = await runOptimization({
    runId: 'opt-budget',
    objective: 'appearance',
    policy: { ...DEFAULT_POLICY, maxRounds: 2, patience: 99 },
    snapshot: { digest: 'snap-b' },
    baseline: mkBaseline(0.80),
    checkpoint,
    generateCandidates: async () => { n += 1; return { candidates: [cand(`c${n}`, `sha-${n}`)] }; },
    evaluateCandidate: async () => mkEval(0.70),
    commitCandidate: async () => ({ ok: false, reasons: ['never'] }),
  });
  assert.equal(result.status, 'budget-exhausted');
  assert.equal(result.stopReason, 'budget-exhausted');
  assert.equal(result.rounds.length, 2);
});

test('S09 优化：取消后立即停止，不评估剩余候选', async () => {
  const root = tmpRoot();
  const checkpoint = createCheckpointStore({ file: path.join(root, 'checkpoint.json') });
  let cancelled = false;
  let evaluated = 0;
  const result = await runOptimization({
    runId: 'opt-cancel',
    objective: 'appearance',
    policy: { ...DEFAULT_POLICY, maxRounds: 5 },
    snapshot: { digest: 'snap-c' },
    baseline: mkBaseline(0.80),
    checkpoint,
    shouldCancel: () => cancelled,
    generateCandidates: async () => {
      cancelled = true;   // 生成完这一轮后用户取消
      return { candidates: [cand('c1', 'sha-c1'), cand('c2', 'sha-c2')] };
    },
    evaluateCandidate: async () => { evaluated += 1; return mkEval(0.90); },
    commitCandidate: async () => ({ ok: true, committedModelSha: 'x', conflicts: [], reasons: [] }),
  });
  assert.equal(result.status, 'cancelled');
  assert.equal(evaluated, 0, '取消后不得再评估');
});

test('S09 优化：检查点可续跑，且输入漂移时拒绝续跑', async () => {
  const root = tmpRoot();
  const checkpoint = createCheckpointStore({ file: path.join(root, 'checkpoint.json') });
  // 第一次：接受一个候选后因预算耗尽停止
  const first = await runOptimization({
    runId: 'opt-resume',
    objective: 'appearance',
    policy: { ...DEFAULT_POLICY, maxRounds: 1, patience: 5 },
    snapshot: { digest: 'snap-r' },
    baseline: mkBaseline(0.80),
    checkpoint,
    generateCandidates: async () => ({ candidates: [cand('c1', 'sha-r1')] }),
    evaluateCandidate: async () => mkEval(0.90),
    commitCandidate: async () => ({ ok: true, committedModelSha: 'sha-r1', conflicts: [], reasons: [] }),
    refreshBaseline: async ({ modelSha }) => ({ model: { modelSha }, evaluation: mkBaseline(0.90, { modelSha }) }),
  });
  assert.equal(first.status, 'budget-exhausted');
  assert.equal(first.used.rounds, 1);

  // 续跑：同 runId + 同快照 → 从第 2 轮继续
  let roundSeen = null;
  const second = await runOptimization({
    runId: 'opt-resume',
    objective: 'appearance',
    policy: { ...DEFAULT_POLICY, maxRounds: 2, patience: 5 },
    snapshot: { digest: 'snap-r' },
    baseline: mkBaseline(0.80),
    checkpoint,
    generateCandidates: async ({ round }) => { roundSeen = round; return { candidates: [], stop: { reason: 'converged', detail: '无候选' } }; },
    evaluateCandidate: async () => mkEval(0.9),
    commitCandidate: async () => ({ ok: true, committedModelSha: 'x', conflicts: [], reasons: [] }),
  });
  assert.equal(roundSeen, 2, '续跑必须从第 2 轮开始');
  assert.equal(second.status, 'converged');

  // 输入漂移：不同 snapshot digest → 拒绝续跑
  const third = await runOptimization({
    runId: 'opt-resume',
    objective: 'appearance',
    policy: { ...DEFAULT_POLICY, maxRounds: 3 },
    snapshot: { digest: 'snap-DRIFTED' },
    baseline: mkBaseline(0.80),
    checkpoint,
    generateCandidates: async () => ({ candidates: [] }),
    evaluateCandidate: async () => mkEval(0.9),
    commitCandidate: async () => ({ ok: true, committedModelSha: 'x', conflicts: [], reasons: [] }),
  });
  assert.equal(third.status, 'failed');
  assert.equal(third.stopReason, 'missing-evidence');
  assert.match(third.stopDetail, /必须先重建基线/);
});

test('S09 优化：生成侧报缺证据 → needs-input（不是 converged）', async () => {
  const root = tmpRoot();
  const checkpoint = createCheckpointStore({ file: path.join(root, 'checkpoint.json') });
  const result = await runOptimization({
    runId: 'opt-needs-input',
    objective: 'appearance',
    policy: { ...DEFAULT_POLICY },
    snapshot: { digest: 'snap-n' },
    baseline: mkBaseline(0.80),
    checkpoint,
    generateCandidates: async () => ({ candidates: [], stop: { reason: 'missing-evidence', detail: '没有渲染口径诊断' } }),
    evaluateCandidate: async () => mkEval(0.9),
    commitCandidate: async () => ({ ok: true, committedModelSha: 'x', conflicts: [], reasons: [] }),
  });
  assert.equal(result.status, 'needs-input');
  assert.equal(result.stopReason, 'missing-evidence');
});

test('S09 优化：评估异常 → inconclusive，不当作通过也不当作零分', async () => {
  const root = tmpRoot();
  const checkpoint = createCheckpointStore({ file: path.join(root, 'checkpoint.json') });
  let n = 0;
  const result = await runOptimization({
    runId: 'opt-inconclusive',
    objective: 'appearance',
    policy: { ...DEFAULT_POLICY, maxRounds: 1 },
    snapshot: { digest: 'snap-i' },
    baseline: mkBaseline(0.80),
    checkpoint,
    generateCandidates: async () => { n += 1; return n === 1 ? { candidates: [cand('c1', 'sha-i1')] } : { candidates: [], stop: { reason: 'converged', detail: 'end' } }; },
    evaluateCandidate: async () => mkEval(0.0, { ok: false, source: null, error: 'diff-failed: browser crashed', overall: null }),
    commitCandidate: async () => { throw new Error('不得提交 inconclusive 候选'); },
  });
  const entry = result.rounds[0].candidates[0];
  assert.equal(entry.decision, 'inconclusive');
  assert.ok(entry.codes.includes('evaluation-error'), JSON.stringify(entry));
  assert.equal(result.receipts.length, 0);
});

test('S09 优化：提交时 CAS 冲突 → 停止并要求重建基线', async () => {
  const root = tmpRoot();
  const checkpoint = createCheckpointStore({ file: path.join(root, 'checkpoint.json') });
  const result = await runOptimization({
    runId: 'opt-cas',
    objective: 'appearance',
    policy: { ...DEFAULT_POLICY, maxRounds: 5 },
    snapshot: { digest: 'snap-cas' },
    baseline: mkBaseline(0.80),
    checkpoint,
    generateCandidates: async () => ({ candidates: [cand('c1', 'sha-cas')] }),
    evaluateCandidate: async () => mkEval(0.90),
    commitCandidate: async () => ({ ok: false, committedModelSha: null, conflicts: ['model-changed'], reasons: ['模型版本在候选生成后已变'] }),
  });
  assert.equal(result.stopReason, 'missing-evidence');
  assert.match(result.stopDetail, /CAS 冲突/);
  // 回执必须保留（PRD：每条候选都要有 decision/reasons/committedModelSha），
  // 但它必须是 rejected 且 committedModelSha 为 null——不能冒充「已提交」。
  assert.equal(result.receipts.length, 1);
  assert.equal(result.receipts[0].decision, 'rejected');
  assert.equal(result.receipts[0].committedModelSha, null);
  assert.equal(result.best.modelSha, 'sha-base', 'CAS 冲突时最优版本仍是原基线');
});

test('policy：噪声标定建议值随重复渲染波动放大', () => {
  const noise = measureScoreNoise([0.9000, 0.9005, 0.8995, 0.9002]);
  assert.equal(noise.usable, true);
  assert.ok(noise.stdev > 0);
  assert.ok(noise.suggestedMinScoreGain >= DEFAULT_POLICY.minScoreGain);
  const flat = measureScoreNoise([0.9, 0.9, 0.9]);
  assert.equal(flat.stdev, 0);
  assert.equal(flat.suggestedMinScoreGain, DEFAULT_POLICY.minScoreGain);
  assert.equal(measureScoreNoise([0.9]).usable, false);
});

test('statusForStopReason：优化状态与交付语义分开', () => {
  assert.equal(statusForStopReason('converged'), 'converged');
  assert.equal(statusForStopReason('no-improving-candidate'), 'converged');
  assert.equal(statusForStopReason('budget-exhausted'), 'budget-exhausted');
  assert.equal(statusForStopReason('cancelled'), 'cancelled');
  assert.equal(statusForStopReason('interrupted'), 'interrupted');
  assert.equal(statusForStopReason('failed'), 'failed');
  assert.equal(statusForStopReason('missing-evidence'), 'needs-input');
  assert.equal(statusForStopReason('unsupported-structure'), 'needs-input');
  assert.equal(statusForStopReason('nonsense'), 'failed');
});
