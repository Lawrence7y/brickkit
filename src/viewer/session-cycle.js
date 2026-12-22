// Phase 52D viewer cycle helpers. Pure, dependency-free state and presentation logic.
export const CYCLE_STATES = Object.freeze([
  'idle', 'evidence-ready', 'needs-retake', 'retake-queued', 'retake-registered',
  'recompute-queued', 'recomputed', 'needs-confirmation', 'confirmed', 'rejected',
  'stale', 'interrupted', 'failed',
]);

const text = (v) => typeof v === 'string' ? v : '';
const record = (v) => v && typeof v === 'object' && !Array.isArray(v) ? v : {};
const versionOf = (v) => ({ modelSha: text(v?.modelSha), photoHash: text(v?.photoHash) });
export function sameCycleVersion(a, b) {
  const x = versionOf(a); const y = versionOf(b);
  return Boolean(x.modelSha && x.photoHash && x.modelSha === y.modelSha && x.photoHash === y.photoHash);
}
export function createCycleView(cycle = {}, currentVersion = {}) {
  const c = record(cycle);
  const state = CYCLE_STATES.includes(c.state) ? c.state : 'idle';
  const stale = state === 'stale' || (c.version && !sameCycleVersion(c.version, currentVersion));
  const effective = stale ? 'stale' : state;
  const labels = {
    idle: '循环未开始', 'evidence-ready': '证据已就绪', 'needs-retake': '需要补拍',
    'retake-queued': '补拍任务已排队', 'retake-registered': '补拍已登记',
    'recompute-queued': '重算任务已排队', recomputed: '重算完成，待确认',
    'needs-confirmation': '待人工确认', confirmed: '已人工确认', rejected: '已拒绝',
    stale: '当前版本已过期', interrupted: '任务已中断', failed: '任务失败',
  };
  const canConfirm = effective === 'needs-confirmation' && sameCycleVersion(c.version, currentVersion)
    && text(c.candidateId).length > 0 && !c.confirmedAt;
  const hasDecision = effective === 'confirmed' || effective === 'rejected';
  const safeMessage = hasDecision ? (effective === 'confirmed' ? '已人工确认当前候选' : '已拒绝当前候选')
    : effective === 'stale' ? '候选与当前模型/照片版本不一致，不能确认或交付。'
      : effective === 'interrupted' ? '任务已中断，未形成可用结论。'
        : effective === 'failed' ? '任务失败，未形成可用结论。' : labels[effective];
  return {
    state: effective, label: labels[effective], message: safeMessage, canConfirm,
    canReject: canConfirm, canRecompute: ['recomputed', 'needs-confirmation', 'failed', 'interrupted', 'stale', 'rejected'].includes(effective),
    candidate: c.candidate || null, candidateId: text(c.candidateId) || null,
    version: versionOf(c.version), currentVersion: versionOf(currentVersion),
    reasonRequired: true, interventions: summarizeCycleInterventions(c),
  };
}
export function validateCycleDecision(cycle, decision, reason, currentVersion) {
  const c = record(cycle); const d = decision === 'confirm' || decision === 'reject' ? decision : '';
  if (!d) return { ok: false, code: 'invalid-decision' };
  if (!text(reason).trim()) return { ok: false, code: 'reason-required' };
  if (!text(c.candidateId)) return { ok: false, code: 'candidate-required' };
  if (!sameCycleVersion(c.version, currentVersion)) return { ok: false, code: 'version-stale' };
  if (c.state !== 'needs-confirmation') return { ok: false, code: 'not-confirmable' };
  return { ok: true, decision: d, reason: text(reason).trim(), candidateId: c.candidateId, expect: versionOf(currentVersion) };
}
export function summarizeCycleInterventions(cycle = {}) {
  const c = record(cycle); const events = Array.isArray(c.events) ? c.events : [];
  const count = (name) => events.filter((e) => e?.type === name).length;
  return { total: events.length, retakes: count('RETAKE_REQUESTED') + count('RETAKE_REGISTERED'), confirmations: count('USER_CONFIRMED'), rejections: count('USER_REJECTED'), recomputes: count('REVIEW_TASK_QUEUED') + count('REVIEW_COMPLETED'), stale: count('VERSION_CHANGED') };
}
export function cycleStatusText(state) { return createCycleView({ state }).label; }
