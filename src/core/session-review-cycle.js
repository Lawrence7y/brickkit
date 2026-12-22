// Phase 52A：只读「人工复核循环」状态机。
//
// 设计边界（.tmp/orca52/contract.md）：
//   · 纯同步、无 I/O、无网络、无子进程、不读时钟：同样的 (state, event) 永远得到同样的结果，
//     时间戳只作为 metadata 原样回显，**不参与**任何状态/转移/候选有效性决策。
//   · 状态唯一来源是「此前已接受的事件」；所有输入都按 JSON-only 重新归一化（不保留引用），
//     输出与输入永不共享可变对象；输入被深冻结也能正常工作。
//   · 单向推进：状态只能沿 EVIDENCE_READY → … → confirmed/rejected 向前；
//     confirmed/rejected 是终态（只能被 VERSION_CHANGED / RESET 作废）；失败/中断/stale 不自动重试，
//     只能由显式新事件（RESET 或 VERSION_CHANGED 后的新证据）恢复。
//   · eventId 幂等：重复 eventId 直接原样返回当前状态并标 duplicate，不重复计数。
//   · 版本键 = { modelSha, photoHash }；确认/拒绝必须绑定「当前」版本与用户事件 + 理由，
//     跨版本（旧候选、旧确认）一律拒绝。
//   · 所有报告恒为 { identityAccepted:false, applied:0 }：循环只生成审核草稿/任务状态，
//     不确认身份、不改模型、不改变物理/照片/发布门槛。输出不含路径、原始帧、缓冲或真值字段。
import { sha256Text } from './session-store.js';
//   · 脱敏：输出递归裁剪自由文本与任意额外字段，只保留白名单结构 + 有界文本；
//     任何形似路径/绝对路径/二进制缓冲的值都不会被保留到对外摘要里。


/** 循环展示状态（与合同一致）。 */
export const REVIEW_CYCLE_SCHEMA = 'brickkit-session-review-cycle/1';

export const CYCLE_STATES = Object.freeze([
  'idle', 'evidence-ready', 'needs-retake', 'retake-queued', 'retake-registered',
  'recompute-queued', 'recomputed', 'needs-confirmation', 'confirmed', 'rejected',
  'stale', 'interrupted', 'failed',
]);

/** 事件白名单（严格）：任何不在此集合的事件都被拒绝。 */
export const REVIEW_CYCLE_EVENTS = Object.freeze([
  'EVIDENCE_READY', 'RETAKE_REQUESTED', 'RETAKE_TASK_QUEUED', 'RETAKE_REGISTERED',
  'REVIEW_TASK_QUEUED', 'REVIEW_COMPLETED', 'GLOBAL_TASK_QUEUED', 'GLOBAL_COMPLETED',
  'USER_CONFIRMED', 'USER_REJECTED', 'VERSION_CHANGED', 'TASK_INTERRUPTED',
  'TASK_FAILED', 'RESET',
]);

/** 任务种类 → 可接受的任务事件组（未知任务种类只用于失败/中断标注，不推进正向状态）。 */
export const CYCLE_TASK_KINDS = Object.freeze({
  retake: 'retake',
  review: 'review',
  global: 'global',
});

export const CYCLE_INVARIANTS = Object.freeze({ identityAccepted: false, applied: 0 });

const MAX_EVENTS = 500;
const MAX_TEXT = 240;
const MAX_CANDIDATES = 64;
const MAX_CANDIDATE_ROWS = 48;
const MAX_FIELD_TEXT = 160;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const HASH_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);

// ---------------------------------------------------------------- 归一化 / 脱敏

/**
 * 文本脱敏：去掉控制字符、折叠空白、**剔除路径/URL 样式词**并截断到 max 字符。含路径分隔符 / 盘符 / URI
 * 前缀的词会被丢弃（不保留任何路径片段），因此摘要字段不可能携带文件路径、原始帧路径或临时目录。
 */
function cleanText(value, max = MAX_TEXT) {
  if (typeof value !== 'string') return null;
  let s = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // 路径/URI 片段：`/`、`\`、盘符、file:// 等。逐个 token 剔除；整串只有在「**不含任何**路径分隔符」时才保留，
  // 否则退化为剔除后的安全片段（避免拼接出部分路径信息）。
  const pathLike = /(?:[a-zA-Z]:[\\/]|[\\/]|file:\/\/|https?:\/\/|\\\\)/;
  const raw = s.split(' ').filter((w) => w && !pathLike.test(w));
  s = raw.join(' ').trim();
  if (!s) return null;
  if (s.length > max) s = `${s.slice(0, max - 1)}…`;
  return s;
}

function cleanId(value) {
  return typeof value === 'string' && ID_RE.test(value) ? value : null;
}

function cleanHash(value) {
  return typeof value === 'string' && HASH_RE.test(value) && !/[\\/]/.test(value) ? value : null;
}

function cleanSha(value, max = 128) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > max || /[^A-Za-z0-9._:-]/.test(s)) return null;
  return s;
}

/** 版本键：只接受 { modelSha, photoHash }；其余字段（n/version/时间等）一律不参与。 */
function normalizeVersionKey(raw) {
  if (!isRecord(raw)) return null;
  const modelSha = cleanSha(raw.modelSha);
  const photoHash = cleanSha(raw.photoHash);
  if (!modelSha || !photoHash) return null;
  return { modelSha, photoHash };
}

function currentVersionOf(state) {
  return state?.version ? { modelSha: state.version.modelSha, photoHash: state.version.photoHash } : null;
}

function sameVersion(a, b) {
  return Boolean(a && b && a.modelSha === b.modelSha && a.photoHash === b.photoHash);
}

function versionKeyString(v) {
  return v ? `${v.modelSha}|${v.photoHash}` : 'null';
}

function cycleDigest(version, kind, seq) {
  return sha256Text(`${REVIEW_CYCLE_SCHEMA}|${versionKeyString(version)}|${kind}|${seq}`);
}

// ---------------------------------------------------------------- 候选归一化

const DROP_KEYS = new Set(['truth', 'rawframe', 'rawframes', 'frame', 'frames', 'buffer', 'bytes', 'path', 'file', 'files', 'filepath', 'dir', 'directory', 'source', 'sources', 'image', 'images', 'raw', 'rawbytes', 'pixels', 'mask']);

function cleanValue(v, depth = 0) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') return cleanText(v, MAX_FIELD_TEXT);
  if (depth >= 2) return null;
  if (Array.isArray(v)) return v.slice(0, 16).map((x) => cleanValue(x, depth + 1));
  if (Buffer.isBuffer(v) || ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return null;
  if (isRecord(v)) {
    const out = {};
    for (const key of Object.keys(v).sort().slice(0, 16)) {
      if (DROP_KEYS.has(String(key).toLowerCase())) continue;
      const k = cleanId(key) || cleanText(key, 48);
      if (!k) continue;
      out[k] = cleanValue(v[key], depth + 1);
    }
    return out;
  }
  return null; // 函数 / symbol / bigint / 其它非 JSON 值一律丢弃
}

/**
 * 候选归一化：只保留中性标识、摘要文本与白名单字段；绝不含路径、原始帧、缓冲、真值字段。
 * 返回 `{ candidateKey, summary, ... }` 或 null（无有效 key 直接丢弃）。
 */
function normalizeCandidate(raw) {
  if (!isRecord(raw)) return null;
  const key = cleanId(raw.candidateId ?? raw.id ?? '');
  if (!key) return null;
  const rows = [];
  for (const row of list(raw.rows ?? raw.changes).slice(0, MAX_CANDIDATE_ROWS)) {
    if (!isRecord(row)) continue;
    const clean = cleanValue(row);
    if (isRecord(clean) && Object.keys(clean).length) rows.push(clean);
  }
  const out = {
    candidateId: key,
    summary: cleanText(raw.summary ?? raw.label ?? '', MAX_TEXT),
    count: Number.isInteger(raw.count) && raw.count >= 0 ? raw.count : rows.length,
    rows,
    version: normalizeVersionKey(raw.version ?? raw.versionKey ?? raw.binding ?? null),
  };
  // 候选若声明了版本键则必须与当前状态版本一致；未声明版本的候选视为草稿，
  // 确认时只能用事件/状态的当前版本绑定（不能把未绑定候选声称成旧版本结论）。
  return out;
}

function normalizeCandidates(raw) {
  const seen = new Set();
  const out = [];
  for (const item of list(raw).slice(0, MAX_CANDIDATES)) {
    const c = normalizeCandidate(item);
    if (!c || seen.has(c.candidateId)) continue;
    seen.add(c.candidateId);
    out.push(c);
  }
  return out;
}

function candidatesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
  }
  return true;
}

// ---------------------------------------------------------------- 状态归一化

function emptyState(version) {
  return {
    schema: REVIEW_CYCLE_SCHEMA,
    status: 'idle',
    version: version ? { ...version } : null,
    eventCount: 0,
    acceptedEventIds: [],
    appliedEventIds: [],
    lastEventId: null,
    transitionSeq: 0,
    history: [],
    candidates: null,
    // 当前轮次（被该版本固定的）里程碑
    flags: {
      evidenceReady: false,
      retakeRequested: false,
      retakeQueued: false,
      retakeRegistered: false,
      reviewQueued: false,
      reviewCompleted: false,
      globalQueued: false,
      globalCompleted: false,
    },
    activeTask: null,        // { kind, taskId? } 仅记录最近一次排队任务
    userDecision: null,      // { decision:'confirmed'|'rejected', reason, decidedAt?, candidateIds, version }
    failure: null,           // { code, message, kind?, taskId? } 脱敏
    invalidation: null,      // { reason, fromVersion, toVersion, mode } 最近一次版本变化
    invalidationCount: 0,
    identityAccepted: false,
    applied: 0,
  };
}

/** 只接受本模块生成的状态结构；非法输入抛 `Error`（code: invalid-state）。 */
function normalizeState(raw) {
  if (!isRecord(raw)) {
    const err = new Error('reduceReviewCycle 需要状态对象');
    err.code = 'invalid-state';
    throw err;
  }
  if (raw.schema !== undefined && raw.schema !== REVIEW_CYCLE_SCHEMA) {
    const err = new Error(`未知的循环状态 schema：${String(raw.schema)}`);
    err.code = 'invalid-state';
    throw err;
  }
  const version = raw.version === null || raw.version === undefined ? null : normalizeVersionKey(raw.version);
  if (raw.version != null && !version) {
    const err = new Error('state.version 必须是 { modelSha, photoHash }');
    err.code = 'invalid-version';
    throw err;
  }
  const status = CYCLE_STATES.includes(raw.status) ? raw.status : 'idle';
  const flagsRaw = isRecord(raw.flags) ? raw.flags : {};
  const flags = {};
  for (const k of ['evidenceReady', 'retakeRequested', 'retakeQueued', 'retakeRegistered',
    'reviewQueued', 'reviewCompleted', 'globalQueued', 'globalCompleted']) {
    flags[k] = flagsRaw[k] === true;
  }
  const acceptedEventIds = list(raw.acceptedEventIds).filter((id) => typeof id === 'string' && ID_RE.test(id));
  const appliedEventIds = list(raw.appliedEventIds).filter((id) => typeof id === 'string' && ID_RE.test(id));
  const history = [];
  for (const h of list(raw.history).slice(-MAX_EVENTS)) {
    if (!isRecord(h) || typeof h.type !== 'string') continue;
    history.push({
      seq: Number.isInteger(h.seq) ? h.seq : 0,
      eventId: typeof h.eventId === 'string' ? h.eventId : null,
      type: h.type,
      at: typeof h.at === 'string' ? (cleanText(h.at, 48) || null) : null,
      version: normalizeVersionKey(h.version),
      status: CYCLE_STATES.includes(h.status) ? h.status : null,
    });
  }
  const state = {
    schema: REVIEW_CYCLE_SCHEMA,
    status,
    version,
    eventCount: Number.isInteger(raw.eventCount) && raw.eventCount >= 0 ? raw.eventCount : 0,
    acceptedEventIds: [...new Set(acceptedEventIds)],
    appliedEventIds: [...new Set(appliedEventIds)],
    lastEventId: typeof raw.lastEventId === 'string' ? raw.lastEventId : null,
    transitionSeq: Number.isInteger(raw.transitionSeq) && raw.transitionSeq >= 0 ? raw.transitionSeq : 0,
    history,
    candidates: Array.isArray(raw.candidates) ? normalizeCandidates(raw.candidates) : null,
    flags,
    activeTask: isRecord(raw.activeTask) ? {
      kind: cleanId(raw.activeTask.kind) || null,
      taskId: cleanId(raw.activeTask.taskId),
      version: normalizeVersionKey(raw.activeTask.version),
    } : null,
    userDecision: isRecord(raw.userDecision) ? {
      decision: raw.userDecision.decision === 'rejected' ? 'rejected' : 'confirmed',
      reason: cleanText(raw.userDecision.reason, MAX_TEXT),
      candidateIds: list(raw.userDecision.candidateIds).filter((x) => typeof x === 'string'),
      version: normalizeVersionKey(raw.userDecision.version),
      decidedAt: typeof raw.userDecision.decidedAt === 'string' ? raw.userDecision.decidedAt : null,
    } : null,
    failure: isRecord(raw.failure) ? {
      code: cleanText(raw.failure.code, 64),
      message: cleanText(raw.failure.message, MAX_TEXT),
      kind: cleanId(raw.failure.kind),
      taskId: cleanId(raw.failure.taskId),
    } : null,
    invalidation: isRecord(raw.invalidation) ? {
      reason: cleanText(raw.invalidation.reason, 64),
      fromVersion: normalizeVersionKey(raw.invalidation.fromVersion),
      toVersion: normalizeVersionKey(raw.invalidation.toVersion),
    } : null,
    invalidationCount: Number.isInteger(raw.invalidationCount) && raw.invalidationCount >= 0 ? raw.invalidationCount : 0,
    identityAccepted: false,
    applied: 0,
  };
  return state;
}

// ---------------------------------------------------------------- 冻结辅助

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Object.isFrozen(value)) return value; // 已冻结的输入无需重复遍历
  if (Array.isArray(value)) {
    for (const item of value) deepFreeze(item);
    Object.freeze(value);
    return value;
  }
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

/** 只拷 JSON 值：把输入从调用方引用中剥离（Buffer/TypedArray 转 null）。 */
function jsonClone(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => jsonClone(v));
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return null;
  if (!isRecord(value)) return null;
  const out = {};
  for (const key of Object.keys(value)) out[key] = jsonClone(value[key]);
  return out;
}

// ---------------------------------------------------------------- 状态推导

/** 由里程碑推导「未失败」情况下的展示状态（纯函数，时间/外部输入不参与）。 */
function deriveStatus(flags, userDecision, candidates) {
  if (userDecision) return userDecision.decision === 'confirmed' ? 'confirmed' : 'rejected';
  if (flags.globalCompleted) {
    return candidates && candidates.length ? 'needs-confirmation' : 'recomputed';
  }
  if (flags.globalQueued) return 'recompute-queued';
  if (flags.reviewQueued) {
    return flags.reviewCompleted ? 'recomputed' : 'recompute-queued';
  }
  if (flags.retakeRegistered) return 'retake-registered';
  if (flags.retakeQueued) return 'retake-queued';
  if (flags.retakeRequested) return 'needs-retake';
  if (flags.evidenceReady) return 'evidence-ready';
  return 'idle';
}

function isTerminalDecision(status) {
  return status === 'confirmed' || status === 'rejected';
}

function isFailureState(status) {
  return status === 'failed' || status === 'interrupted' || status === 'stale';
}

// ---------------------------------------------------------------- createReviewCycle

/**
 * 创建循环初始状态。只接受 JSON 输入；`version` 为初始版本键 `{ modelSha, photoHash }`（可缺省）。
 * 输出深度冻结、深拷贝、恒为 `identityAccepted:false, applied:0`。
 */
export function createReviewCycle(input = {}) {
  if (input !== undefined && input !== null && !isRecord(input)) {
    const err = new Error('createReviewCycle 输入必须是普通 JSON 对象');
    err.code = 'invalid-input';
    throw err;
  }
  const source = jsonClone(isRecord(input) ? input : {});
  let version = null;
  if (source.version !== undefined && source.version !== null) {
    version = normalizeVersionKey(source.version);
    if (!version) {
      const err = new Error('version 必须是 { modelSha, photoHash }');
      err.code = 'invalid-version';
      throw err;
    }
  }
  const state = emptyState(version);
  state.history = [];
  return deepFreeze(state);
}

// ---------------------------------------------------------------- 事件校验

function isEventId(value) {
  return typeof value === 'string' && ID_RE.test(value);
}

/** 提取事件绑定版本（event.version 或 event.expect）。 */
function eventVersion(ev) {
  const raw = ev.version !== undefined ? ev.version : ev.expect;
  if (raw === undefined || raw === null) return { present: false, value: null, bad: false };
  const v = normalizeVersionKey(raw);
  return { present: true, value: v, bad: !v };
}

/** 用户确认/拒绝：必须有用户事件标记 + 非空理由；候选 id 必须全部存在于当前候选集。 */
function validateUserDecision(ev, state) {
  if (ev.by !== 'user' && ev.actor !== 'user') {
    return { ok: false, code: 'user-event-required', message: '确认/拒绝必须来自用户事件（by:"user"）' };
  }
  const reason = cleanText(ev.reason, MAX_TEXT);
  if (!reason) return { ok: false, code: 'reason-required', message: '确认/拒绝必须给出理由' };
  if (!state.candidates || state.candidates.length === 0) {
    return { ok: false, code: 'no-candidates', message: '当前没有待确认候选，不能确认/拒绝' };
  }
  let ids = list(ev.candidateIds).filter((x) => typeof x === 'string');
  if (ids.length === 0 && typeof ev.candidateId === 'string') ids = [ev.candidateId];
  if (ids.length === 0) return { ok: false, code: 'candidate-required', message: '确认/拒绝必须指明候选 id' };
  const known = new Set(state.candidates.map((c) => c.candidateId));
  for (const id of ids) {
    if (!known.has(id)) return { ok: false, code: 'unknown-candidate', message: `候选 ${id} 不在当前待确认列表中（旧候选不能被确认/拒绝）` };
  }
  // 候选若自带版本键，必须与事件/当前版本一致
  for (const id of ids) {
    const cand = state.candidates.find((c) => c.candidateId === id);
    if (cand?.version && state.version && !sameVersion(cand.version, state.version)) {
      return { ok: false, code: 'cross-version-candidate', message: `候选 ${id} 绑定的版本不是当前版本` };
    }
  }
  return { ok: true, reason, ids };
}

/**
 * 评估一条事件 → 返回 `{ ok, code, message, apply(state) }`；apply 只在新状态副本上修改。
 */
function evaluateEvent(state, ev) {
  const type = ev.type;
  const flags = state.flags;
  const current = currentVersionOf(state);
  const bound = eventVersion(ev);
  const fail = (code, message) => ({ ok: false, code, message });
  const ok = (apply) => ({ ok: true, apply });

  if (bound.bad) return fail('invalid-version', '事件 version/expect 必须是 { modelSha, photoHash }');

  // 事件绑定版本必须等于当前状态版本；没有当前版本时也只接受「把状态置为某版本」的 VERSION_CHANGED。
  const requireCurrentVersion = () => {
    if (!bound.present) return null;
    if (!sameVersion(bound.value, current)) {
      return fail('version-conflict', '事件声明的版本与状态当前版本不一致（跨版本/旧候选事件被拒绝）');
    }
    return null;
  };

  const kindOf = () => cleanId(typeof ev.kind === 'string' ? ev.kind : '');

  switch (type) {
    case 'EVIDENCE_READY': {
      if (isTerminalDecision(state.status)) return fail('terminal-state', '已确认/已拒绝的循环需要新版本或重置后才能重新进入循环');
      if (isFailureState(state.status)) return fail('recovery-required', '失败/中断/过期后不自动重试；请先 RESET 或 VERSION_CHANGED');
      if (flags.evidenceReady) return fail('invalid-transition', 'EVIDENCE_READY 只能作为循环起点（当前已有证据就绪）');
      const vc = requireCurrentVersion();
      if (vc) return vc;
      if (!current) return fail('version-required', 'EVIDENCE_READY 需要当前状态已有版本键（或事件给出 version）');
      return ok((s) => { s.flags.evidenceReady = true; s.status = deriveStatus(s.flags, s.userDecision, s.candidates); });
    }
    case 'RETAKE_REQUESTED': {
      if (state.status !== 'evidence-ready') return fail('invalid-transition', `只有 evidence-ready 可以请求补拍（当前 ${state.status}）`);
      const vc = requireCurrentVersion();
      if (vc) return vc;
      return ok((s) => { s.flags.retakeRequested = true; s.status = deriveStatus(s.flags, s.userDecision, s.candidates); });
    }
    case 'RETAKE_TASK_QUEUED': {
      if (state.status !== 'needs-retake') return fail('invalid-transition', `只有 needs-retake 可以补拍入队（当前 ${state.status}）`);
      if (flags.retakeQueued) return fail('invalid-transition', '补拍任务已经入队');
      const vc = requireCurrentVersion();
      if (vc) return vc;
      const taskId = cleanId(ev.taskId ?? '') || null;
      return ok((s) => {
        s.flags.retakeQueued = true;
        s.activeTask = { kind: 'retake', taskId, version: current };
        s.status = deriveStatus(s.flags, s.userDecision, s.candidates);
      });
    }
    case 'RETAKE_REGISTERED': {
      if (state.status !== 'retake-queued') return fail('invalid-transition', `只有 retake-queued 可以标记补拍已登记（当前 ${state.status}）`);
      const vc = requireCurrentVersion();
      if (vc) return vc;
      return ok((s) => {
        s.flags.retakeRegistered = true;
        s.activeTask = null;
        s.status = deriveStatus(s.flags, s.userDecision, s.candidates);
      });
    }
    case 'REVIEW_TASK_QUEUED': {
      if (state.status !== 'retake-registered' && state.status !== 'evidence-ready') {
        return fail('invalid-transition', `只有 retake-registered / evidence-ready 可以复核入队（当前 ${state.status}）`);
      }
      if (flags.reviewQueued) return fail('invalid-transition', '复核任务已经入队');
      const vc = requireCurrentVersion();
      if (vc) return vc;
      return ok((s) => {
        s.flags.reviewQueued = true;
        s.activeTask = { kind: 'review', taskId: cleanId(ev.taskId ?? '') || null, version: current };
        s.status = deriveStatus(s.flags, s.userDecision, s.candidates);
      });
    }
    case 'REVIEW_COMPLETED': {
      if (state.status !== 'recompute-queued') return fail('invalid-transition', `只有 recompute-queued 可以完成复核（当前 ${state.status}）`);
      if (state.activeTask && state.activeTask.kind !== 'review' && !flags.reviewQueued) {
        return fail('invalid-transition', '当前没有排队中的复核任务');
      }
      const vc = requireCurrentVersion();
      if (vc) return vc;
      return ok((s) => {
        s.flags.reviewCompleted = true;
        s.activeTask = null;
        // 复核完成只说明「重算阶段已结束」——进入 recomputed；有候选同样进入
        // needs-confirmation（等待全局重算/人工确认），不能停在 recompute-queued。
        s.status = deriveStatus(s.flags, s.userDecision, s.candidates);
      });
    }
    case 'GLOBAL_TASK_QUEUED': {
      if (state.status !== 'recomputed' && state.status !== 'needs-confirmation') {
        return fail('invalid-transition', `只有 recomputed / needs-confirmation 可以全局重算入队（当前 ${state.status}）`);
      }
      if (!flags.reviewCompleted) return fail('invalid-transition', '复核尚未完成，不能进入全局重算');
      if (flags.globalQueued) return fail('invalid-transition', '全局重算任务已经入队');
      const vc = requireCurrentVersion();
      if (vc) return vc;
      return ok((s) => {
        s.flags.globalQueued = true;
        s.activeTask = { kind: 'global', taskId: cleanId(ev.taskId ?? '') || null, version: current };
        s.status = 'recompute-queued';
      });
    }
    case 'GLOBAL_COMPLETED': {
      if (state.status !== 'recompute-queued' || !flags.globalQueued) {
        return fail('invalid-transition', `只有已排队的全局重算可以完成（当前 ${state.status}）`);
      }
      const vc = requireCurrentVersion();
      if (vc) return vc;
      return ok((s) => {
        s.flags.globalCompleted = true;
        s.activeTask = null;
        if (ev.candidates !== undefined) {
          s.candidates = normalizeCandidates(ev.candidates);
        }
        s.status = s.candidates && s.candidates.length ? 'needs-confirmation' : 'recomputed';
      });
    }
    case 'USER_CONFIRMED':
    case 'USER_REJECTED': {
      if (!flags.evidenceReady && !flags.reviewCompleted && !flags.globalCompleted) {
        return fail('invalid-transition', '没有可确认的候选：必须已完成复核/重算');
      }
      if (flags.globalQueued && !flags.globalCompleted) return fail('invalid-transition', '全局重算尚未完成，不能确认/拒绝');
      if (state.candidates === null) return fail('invalid-transition', '当前没有待确认候选');
      if (isTerminalDecision(state.status)) {
        // 同一用户决定重复提交在 eventId 维度已幂等；不同 eventId 的二次确认视为冲突。
        return fail('already-decided', `循环已经${state.userDecision?.decision === 'rejected' ? '拒绝' : '确认'}，不能重复决策`);
      }
      const vc = requireCurrentVersion();
      if (vc) return vc;
      if (!current) return fail('version-required', '确认/拒绝必须绑定当前版本键');
      const decision = validateUserDecision(ev, state);
      if (!decision.ok) return fail(decision.code, decision.message);
  // 只有「等待确认」状态（needs-confirmation）可以接受用户确认/拒绝；
  // recomputed / recompute-queued 等拒绝（无候选时本就不能确认）。
      if (state.status !== 'needs-confirmation') {
        return fail('invalid-transition', `当前状态 ${state.status} 不接受用户确认/拒绝（需 needs-confirmation）`);
      }
      return ok((s) => {
        s.userDecision = {
          decision: type === 'USER_CONFIRMED' ? 'confirmed' : 'rejected',
          reason: decision.reason,
          candidateIds: [...decision.ids],
          version: current,
          decidedAt: typeof ev.at === 'string' ? (cleanText(ev.at, 48) || null) : null,
        };
        s.status = type === 'USER_CONFIRMED' ? 'confirmed' : 'rejected';
      });
    }
    case 'VERSION_CHANGED': {
      if (!bound.present || !bound.value) return fail('version-required', 'VERSION_CHANGED 必须给出新的 { modelSha, photoHash }');
      const next = bound.value;
      if (sameVersion(next, current)) return fail('version-unchanged', '版本键未变化，VERSION_CHANGED 被拒绝');
      const from = current;
      return ok((s) => {
        const hadWork = s.status !== 'idle';
        const hadDecision = Boolean(s.userDecision);
        const wasConfirmedOrRejected = isTerminalDecision(s.status);
        s.invalidation = {
          reason: cleanText(ev.reason ?? 'version-changed', 64) || 'version-changed',
          fromVersion: from,
          toVersion: next,
          mode: wasConfirmedOrRejected ? 'decision-invalidated' : (isFailureState(state.status) ? 'failure-cleared' : (hadWork ? 'candidates-invalidated' : 'baseline')),
        };
        if (hadWork) s.invalidationCount += 1;
        // 版本变化使旧候选、旧确认、旧里程碑全部作废；回到 idle（无确认/拒绝），等待新证据。
        s.version = { ...next };
        s.flags = {
          evidenceReady: false, retakeRequested: false, retakeQueued: false, retakeRegistered: false,
          reviewQueued: false, reviewCompleted: false, globalQueued: false, globalCompleted: false,
        };
        s.activeTask = null;
        s.candidates = null;
        s.userDecision = null;
        s.failure = null;
        if (hadDecision) s.decisionInvalidated = true;
        s.status = 'idle';
      });
    }
    case 'TASK_INTERRUPTED':
    case 'TASK_FAILED': {
      // 失败/中断只能发生在有在途任务或等待中的状态；不能自动重试，只能显式恢复。
      if (isTerminalDecision(state.status)) return fail('invalid-transition', '已确认/已拒绝的循环不会被失败/中断改写');
      if (state.status === 'idle' || state.status === 'stale') {
        return fail('invalid-transition', `当前状态 ${state.status} 没有可失败/中断的任务`);
      }
      if (isFailureState(state.status)) return fail('invalid-transition', `当前已处于 ${state.status}，不能再次标注`);
      const vc = requireCurrentVersion();
      if (vc) return vc;
      const kind = kindOf();
      if (state.activeTask && kind && state.activeTask.kind !== kind) {
        return fail('task-kind-mismatch', `当前活动任务属于 ${state.activeTask.kind}，不是 ${kind}`);
      }
      return ok((s) => {
        s.failure = {
          code: type === 'TASK_INTERRUPTED' ? 'interrupted' : (cleanText(ev.code, 64) || 'task-failed'),
          message: cleanText(ev.message ?? ev.error ?? '', MAX_TEXT),
          kind: kind || (s.activeTask ? s.activeTask.kind : null),
          taskId: cleanId(ev.taskId ?? '') || null,
        };
        s.activeTask = null;
        s.status = type === 'TASK_INTERRUPTED' ? 'interrupted' : 'failed';
      });
    }
    case 'RESET': {
      // 显式重置：允许从任意状态回到 idle（不自动重新排队）；版本保持或由事件显式给出。
      const nextVersion = bound.present ? bound.value : current;
      if (bound.present && !nextVersion) return fail('invalid-version', 'RESET 的 version 必须是 { modelSha, photoHash }');
      return ok((s) => {
        const wasDecided = isTerminalDecision(s.status);
        const failState = isFailureState(s.status);
        s.flags = {
          evidenceReady: false, retakeRequested: false, retakeQueued: false, retakeRegistered: false,
          reviewQueued: false, reviewCompleted: false, globalQueued: false, globalCompleted: false,
        };
        s.activeTask = null;
        s.candidates = null;
        s.userDecision = null;
        s.failure = null;
        if (nextVersion && !sameVersion(nextVersion, current)) {
          s.invalidation = {
            reason: cleanText(ev.reason ?? 'reset', 64) || 'reset',
            fromVersion: current,
            toVersion: nextVersion,
            mode: wasDecided ? 'decision-invalidated' : (failState ? 'failure-cleared' : 'reset'),
          };
          if (s.status !== 'idle') s.invalidationCount += 1;
        }
        s.version = nextVersion ? { ...nextVersion } : null;
        s.status = 'idle';
      });
    }
    default:
      return fail('unknown-event', `事件类型不在白名单：${String(type)}`);
  }
}

// ---------------------------------------------------------------- reduceReviewCycle

/**
 * 纯 reducer：`reduceReviewCycle(state, event)` → 新状态（深度冻结）。
 *
 * 返回值始终是 `{ ok, duplicate, applied, state }` 形态的状态对象本身带 `lastResult`：
 * 为便于串联，返回值就是新状态；拒绝原因通过 `result` 字段存取：
 *   · 通过：新状态含 `lastResult:{ ok:true, code:null, eventId, duplicate:false }`
 *   · 幂等重复：原样状态（深拷贝冻结），`lastResult:{ ok:true, duplicate:true, code:'duplicate-event' }`
 *   · 拒绝：**状态不变**（深拷贝冻结），`lastResult:{ ok:false, code, message }`。
 * 调用方可用 `isAccepted(result)` 判断；被拒绝事件不会进入 acceptedEventIds。
 */
export function reduceReviewCycle(state, event) {
  const base = normalizeState(state);
  const reject = (code, message) => deepFreeze({
    ...base,
    lastResult: { ok: false, code, message, eventId: null, duplicate: false },
  });
  if (!isRecord(event)) return reject('invalid-event', '事件必须是 JSON 对象');
  const ev = jsonClone(event);
  const type = ev.type;
  if (typeof type !== 'string' || !REVIEW_CYCLE_EVENTS.includes(type)) {
    return reject('unknown-event', `事件类型不在白名单：${String(type)}`);
  }
  if (!isEventId(ev.eventId)) {
    return reject('invalid-event-id', '事件必须带合法 eventId（[A-Za-z0-9._:-]{1,96}）');
  }
  const eventId = ev.eventId;

  // eventId 幂等：同一 eventId 无论内容是否相同都不重复应用。
  if (base.acceptedEventIds.includes(eventId)) {
    return deepFreeze({
      ...base,
      lastResult: { ok: true, duplicate: true, code: 'duplicate-event', eventId },
    });
  }

  const verdict = evaluateEvent(base, ev);
  if (!verdict.ok) {
    return deepFreeze({
      ...base,
      lastResult: { ok: false, code: verdict.code, message: verdict.message, eventId, duplicate: false },
    });
  }

  const next = normalizeState(base);
  next.acceptedEventIds = [...base.acceptedEventIds, eventId];
  if (next.acceptedEventIds.length > MAX_EVENTS) next.acceptedEventIds.splice(0, next.acceptedEventIds.length - MAX_EVENTS);
  next.eventCount = base.eventCount + 1;
  next.transitionSeq = base.transitionSeq + 1;
  next.lastEventId = eventId;
  next.history = [...base.history, {
    seq: next.transitionSeq,
    eventId,
    type,
    at: typeof ev.at === 'string' ? (cleanText(ev.at, 48) || null) : null,
    version: currentVersionOf(base) ? { ...currentVersionOf(base) } : null,
    status: null,
  }].slice(-MAX_EVENTS);
  verdict.apply(next);
  next.history[next.history.length - 1].status = next.status;
  next.identityAccepted = false;
  next.applied = 0;
  // lastResult 不属于状态实体，单独挂出（深拷贝后冻结）。
  const out = { ...next, lastResult: { ok: true, duplicate: false, code: null, eventId } };
  return deepFreeze(out);
}

/** 判断一次 reduce 是否被接受（含幂等重复）。 */
export function isAccepted(result) {
  return Boolean(isRecord(result) && isRecord(result.lastResult) && result.lastResult.ok === true);
}

/** 判断状态是否可用作「当前结论」（未被确认/拒绝 + 版本匹配）。 */
export function isCurrentDecision(state, version) {
  const st = normalizeState(state);
  if (!isTerminalDecision(st.status)) return false;
  if (!st.userDecision || !st.version) return false;
  if (!sameVersion(st.userDecision.version, st.version)) return false;
  if (version !== undefined) {
    const v = normalizeVersionKey(version);
    if (!v || !sameVersion(v, st.version)) return false;
  }
  return true;
}

// ---------------------------------------------------------------- buildRecomputePlan

/**
 * 给定循环状态，生成确定性的重算/下一步计划（JSON-only，不执行任何动作、不自动重试）。
 * `options.version` 可选：当前实时版本键；若与状态版本不同，计划只输出 `version-changed` 步骤。
 * 返回计划里的顺序固定为道具 → 复核 → 全局重算；缺证据时 firstStep 为 null 且 blockers 说明原因。
 */
export function buildRecomputePlan(state, options = {}) {
  const st = normalizeState(state);
  const opts = isRecord(options) ? options : {};
  const liveVersion = opts.version !== undefined && opts.version !== null ? normalizeVersionKey(opts.version) : undefined;
  const stateVersion = currentVersionOf(st);
  const blockers = [];
  const steps = [];
  const base = { schema: REVIEW_CYCLE_SCHEMA, identityAccepted: false, applied: 0 };

  if (opts.version !== undefined && opts.version !== null && !liveVersion) {
    blockers.push({ code: 'invalid-version', message: 'options.version 必须是 { modelSha, photoHash }' });
  }
  const versionMismatch = Boolean(liveVersion && stateVersion && !sameVersion(liveVersion, stateVersion))
    || Boolean(liveVersion && !stateVersion);
  if (versionMismatch) {
    return deepFreeze({
      ...base,
      ok: false,
      status: st.status,
      stateVersion: stateVersion ? { ...stateVersion } : null,
      version: { ...liveVersion },
      versionMismatch: true,
      needsVersionChange: true,
      blockers: [{ code: 'version-changed', message: '实时版本与循环状态版本不一致：旧候选/旧确认已失效，必须先发 VERSION_CHANGED' }],
      steps: [],
      firstStep: null,
      autoRetry: false,
    });
  }
  if (!stateVersion) blockers.push({ code: 'no-version', message: '循环状态尚未绑定版本键' });
  if (blockers.length) {
    return deepFreeze({ ...base, ok: false, status: st.status, stateVersion: stateVersion ? { ...stateVersion } : null, version: liveVersion ?? null, versionMismatch: false, needsVersionChange: false, blockers, steps: [], firstStep: null, autoRetry: false });
  }

  // 版本键含 64 位十六进制 sha，直接用会把 idempotencyKey 撑爆到超过任务层 128 字符上限。
  // 因此键用 sha256(稳定版本键 + 步骤 + 状态轮次) 的 32 位摘要；同输入同输出（确定性）。
  const pending = (kind, taskId) => ({
    kind,
    idempotencyKey: `cycle-${kind}-${cycleDigest(stateVersion, kind, st.transitionSeq).slice(0, 32)}`,
    expect: { ...stateVersion },
    taskId: taskId ?? null,
  });
  const pushStep = (step) => { steps.push({ order: steps.length + 1, ...step, autoRetry: false }); };

  switch (st.status) {
    case 'idle':
      blockers.push({ code: 'evidence-not-ready', message: '还没有 EVIDENCE_READY 证据，先提交证据再计划重算' });
      break;
    case 'evidence-ready':
      pushStep({ action: 'enqueue', task: 'photo-part-review', reason: '首轮复核：已就绪证据先走零件复核，不自动确认', ...pending('review') });
      break;
    case 'needs-retake':
      pushStep({ action: 'enqueue', task: 'photo-register-retake', reason: '已请求补拍：入队补拍登记（仍需人工实测）', ...pending('retake'), reasonCode: 'retake-requested' });
      break;
    case 'retake-queued':
      blockers.push({ code: 'retake-in-flight', message: '补拍登记任务在排队/运行中；等待其 ok 后再刷新版本并继续（不自动重试）' });
      break;
    case 'retake-registered':
      pushStep({ action: 'enqueue', task: 'photo-part-review', reason: '补拍已登记：重新读取当前版本后复核', ...pending('review') });
      break;
    case 'recompute-queued':
      blockers.push({ code: 'recompute-in-flight', message: '复核/全局重算任务在排队/运行中；等待完成或显式失败恢复' });
      break;
    case 'recomputed':
    case 'needs-confirmation':
      pushStep({ action: 'enqueue', task: 'review-global-assembly', reason: '复核已重算：进入全局装配重算（只产草稿，需人工确认）', ...pending('global') });
      break;
    case 'confirmed':
    case 'rejected':
      blockers.push({ code: 'decision-made', message: `本版本已由用户${st.status === 'confirmed' ? '确认' : '拒绝'}；新结论只能来自新版本或 RESET 后的新证据` });
      break;
    case 'failed':
    case 'interrupted':
      pushStep({ action: 'requires-explicit-reset', task: null, reason: '任务失败/中断不自动重试；需用户显式 RESET 或 VERSION_CHANGED 后重新入队', kind: st.failure?.kind ?? null });
      blockers.push({ code: st.failure?.code || st.status, message: '失败/中断后不自动重试（autoRetry:false）' });
      break;
    case 'stale':
      blockers.push({ code: 'stale', message: '版本过期：必须由 VERSION_CHANGED 绑定新版本后重新收集证据' });
      break;
    default:
      blockers.push({ code: 'unknown-status', message: `未知状态：${st.status}` });
  }

  const ok = steps.length > 0 && !blockers.some((b) => b.code === 'decision-made' || b.code === 'evidence-not-ready' || b.code === 'stale' || b.code === 'failed' || b.code === 'interrupted');
  // 失败/中断的 blocker code 是具体的执行器错误码（不是字面量 failed），因此额外以状态判定。
  const isFailurePlan = st.status === 'failed' || st.status === 'interrupted' || isFailureState(st.status);
  return deepFreeze({
    ...base,
    ok: ok && !isFailurePlan,
    status: st.status,
    stateVersion: { ...stateVersion },
    version: liveVersion ? { ...liveVersion } : { ...stateVersion },
    versionMismatch: false,
    needsVersionChange: false,
    blockers,
    steps,
    firstStep: steps.length ? { ...steps[0] } : null,
    autoRetry: false,
  });
}

// ---------------------------------------------------------------- summarizeInterventions

/** 只读人工干预摘要：事件计数来自 accepted 历史（不含重复 eventId），全部 JSON-only。 */
export function summarizeInterventions(state) {
  const st = normalizeState(state);
  const counts = {};
  for (const type of REVIEW_CYCLE_EVENTS) counts[type] = 0;
  for (const h of st.history) {
    if (h && typeof h.type === 'string' && counts[h.type] !== undefined) counts[h.type] += 1;
  }
  const status = st.status;
  const currentVersion = currentVersionOf(st);
  const decisionCurrent = isTerminalDecision(status) && Boolean(st.userDecision)
    && sameVersion(st.userDecision.version, currentVersion);
  return deepFreeze({
    schema: REVIEW_CYCLE_SCHEMA,
    identityAccepted: false,
    applied: 0,
    status,
    version: currentVersion ? { ...currentVersion } : null,
    events: { accepted: st.eventCount, uniqueEventIds: st.acceptedEventIds.length },
    counts,
    interventions: {
      retakeRequests: counts.RETAKE_REQUESTED,
      retakeRegistrations: counts.RETAKE_REGISTERED,
      reviews: counts.REVIEW_COMPLETED,
      globals: counts.GLOBAL_COMPLETED,
      confirmations: counts.USER_CONFIRMED,
      rejections: counts.USER_REJECTED,
      versionInvalidations: st.invalidationCount,
      taskFailures: counts.TASK_FAILED,
      taskInterruptions: counts.TASK_INTERRUPTED,
      resets: counts.RESET,
    },
    pendingConfirmation: status === 'needs-confirmation' ? (st.candidates ? st.candidates.length : 0) : 0,
    decision: st.userDecision ? {
      decision: st.userDecision.decision,
      reason: st.userDecision.reason,
      candidateIds: [...st.userDecision.candidateIds],
      version: st.userDecision.version ? { ...st.userDecision.version } : null,
      current: decisionCurrent,
    } : null,
    decisionCurrent,
    failure: st.failure ? { ...st.failure } : null,
    invalidation: st.invalidation ? {
      reason: st.invalidation.reason,
      fromVersion: st.invalidation.fromVersion ? { ...st.invalidation.fromVersion } : null,
      toVersion: st.invalidation.toVersion ? { ...st.invalidation.toVersion } : null,
      mode: st.invalidation.mode ?? null,
    } : null,
    lastEventId: st.lastEventId,
  });
}

/** 供 UI/测试只读的固定不变量。 */
export const REVIEW_CYCLE_INVARIANTS = CYCLE_INVARIANTS;
