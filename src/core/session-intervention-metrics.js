// Phase 52B：会话人工干预指标（纯函数、只读、保守）。
//
// 语义边界（与 .tmp/orca52/contract.md 一致）：
//   · 只从调用方显式传入的 cycle events / tasks / session state 计算；不读文件、不读时钟、
//     不根据「现在」补造任何时间戳。任何缺失/倒序的时间都返回 null 并写入 gaps。
//   · 事件白名单沿用 review cycle 的 14 类；未知类型只披露，不猜测含义。
//   · 版本键 {modelSha, photoHash} 不一致的确认/拒绝/登记事件视为旧版本证据，不计入当前
//     计数，只写入 excluded/gaps；旧候选不能显示为当前结论。
//   · 重复 eventId（或同内容的匿名事件）只计一次，重复次数进入 gaps。
//   · 所有输出字段都是白名单标量：不含绝对路径、原图、SHA 原文以外的 payload、真值或模型。
//   · 本模块不把合成基准分数当实物准确率：只输出干预次数与任务耗时，不输出任何评分。
//
// 输入（全部可缺省；缺省即「无证据」，对应计数为 null 而不是 0）：
//   { events: Array|null, tasks: Array|null, state: Object|null }
//
// 输出 schemaVersion 固定，便于 CLI 与后续 benchmark 校验。

export const METRICS_SCHEMA_VERSION = 'brickkit-session-intervention-metrics/1';
export const CYCLE_EVENT_FILE = 'cycle-events.ndjson';
export const CYCLE_STATE_FILE = 'cycle.json';
export const TASKS_FILE = 'tasks.json';
export const STATE_FILE = 'state.json';

/** 显式 cycle 事件白名单（与 Phase 52A 状态机保持一致）。 */
export const CYCLE_EVENT_TYPES = new Set([
  'EVIDENCE_READY',
  'RETAKE_REQUESTED',
  'RETAKE_TASK_QUEUED',
  'RETAKE_REGISTERED',
  'REVIEW_TASK_QUEUED',
  'REVIEW_COMPLETED',
  'GLOBAL_TASK_QUEUED',
  'GLOBAL_COMPLETED',
  'USER_CONFIRMED',
  'USER_REJECTED',
  'VERSION_CHANGED',
  'TASK_INTERRUPTED',
  'TASK_FAILED',
  'RESET',
]);

/** 固定白名单任务 kind（与 Phase 52C 的编排顺序一致）。 */
export const TASK_KINDS = Object.freeze({
  retake: 'photo-register-retake',
  review: 'photo-part-review',
  global: 'review-global-assembly',
});
export const TASK_STATUSES = new Set([
  'queued', 'running', 'ok', 'failed', 'cancelled', 'interrupted', 'stale',
]);

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const SHA_RE = /^[A-Za-z0-9:._-]{1,160}$/;
const TASK_ID_RE = /^task-[a-z0-9][a-z0-9._-]{0,95}$/i;
const KIND_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;

function isObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function safeRef(value, fallback = 'redacted') {
  return typeof value === 'string' && ID_RE.test(value) ? value : fallback;
}

function safeTaskId(value) {
  return typeof value === 'string' && TASK_ID_RE.test(value) ? value : 'redacted';
}

function safeKind(value) {
  return typeof value === 'string' && KIND_RE.test(value) ? value : 'redacted';
}

function safeStatus(value) {
  return typeof value === 'string' && TASK_STATUSES.has(value) ? value : 'unknown';
}

/** 版本键只保留两个 SHA 标量；任何其它字段（含路径/原图信息）都丢弃。 */
function versionKey(value) {
  if (!isObject(value)) return null;
  const modelSha = typeof value.modelSha === 'string' && SHA_RE.test(value.modelSha) ? value.modelSha : null;
  const photoHash = typeof value.photoHash === 'string' && SHA_RE.test(value.photoHash) ? value.photoHash : null;
  if (!modelSha && !photoHash) return null;
  return { modelSha, photoHash };
}

/**
 * 从不同形态的对象里抽版本键。状态优先当前版本，事件优先自身/入队版本。
 * 整数版本号（version: 7 / photoVersion: 3）不是内容哈希，不作为版本键。
 */
function extractVersion(obj) {
  if (!isObject(obj)) return null;
  if (isObject(obj.version)) {
    const v = versionKey(obj.version);
    if (v) return v;
  }
  if (typeof obj.modelSha === 'string' || typeof obj.photoHash === 'string') {
    const v = versionKey(obj);
    if (v) return v;
  }
  // Phase 52A 的事件用 expect 绑定版本；当前状态用 version 表示当前版本。
  if (isObject(obj.expect)) {
    const v = versionKey(obj.expect);
    if (v) return v;
  }
  if (isObject(obj.modelVersion) || isObject(obj.photoVersion)) {
    const v = versionKey({
      modelSha: obj.modelVersion && obj.modelVersion.sha,
      photoHash: obj.photoVersion && obj.photoVersion.hash,
    });
    if (v) return v;
  }
  if (isObject(obj.model) || isObject(obj.photos)) {
    const v = versionKey({
      modelSha: obj.model && obj.model.sha,
      photoHash: obj.photos && obj.photos.hash,
    });
    if (v) return v;
  }
  if (isObject(obj.inputVersion)) {
    const v = versionKey(obj.inputVersion);
    if (v) return v;
  }
  if (isObject(obj.current)) {
    const v = versionKey(obj.current);
    if (v) return v;
  }
  return null;
}

/** 显式时间戳 → 毫秒整数；不传 now、不补造、不把非法值当 0。 */
function parseTime(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) ? ms : null;
}

function sameVersion(a, b) {
  if (!a || !b) return null; // 缺少任一侧版本 → 无法判定，返回 null 而不是「相同」
  return a.modelSha === b.modelSha && a.photoHash === b.photoHash;
}

/**
 * 从显式输入计算干预指标。
 * @param {{events?:Array|null, tasks?:Array|null, state?:Object|null}} input
 * @returns {object} 白名单 JSON（无路径、无原图、无真值、无当前时间）
 */
export function computeInterventionMetrics(input = {}) {
  if (!isObject(input)) {
    throw new TypeError('computeInterventionMetrics 需要普通对象输入');
  }
  const rawEvents = Array.isArray(input.events) ? input.events : null;
  const rawTasks = Array.isArray(input.tasks) ? input.tasks : null;
  const state = isObject(input.state) ? input.state : null;
  const currentVersion = extractVersion(state);

  const gaps = [];
  const gapKeys = new Set();
  const addGap = (code, source, ref = null, field = null) => {
    const gap = { code, source };
    if (ref) gap.ref = safeRef(ref);
    if (field) gap.field = field;
    const key = JSON.stringify(gap);
    if (gapKeys.has(key)) return;
    gapKeys.add(key);
    gaps.push(gap);
  };

  const counts = {
    retakeCount: null,
    reviewCount: null,
    globalRecomputeCount: null,
    confirmationCount: null,
    rejectionCount: null,
    versionInvalidations: null,
    interventionCount: null,
  };
  const excluded = { crossVersion: 0, duplicate: 0, unknownType: 0, missingTime: 0 };
  const byType = {};
  for (const type of CYCLE_EVENT_TYPES) byType[type] = 0;

  if (!rawEvents && !rawTasks) {
    addGap('missing-source', 'input');
  }
  if (!currentVersion) {
    addGap('missing-session-version', 'state');
  }

  // ---- 事件：先去重、再校验版本与时间顺序，最后才计入 ----
  const seen = new Set();
  let lastEventTime = null;
  if (rawEvents) {
    counts.retakeCount = 0;
    counts.reviewCount = 0;
    counts.globalRecomputeCount = 0;
    counts.confirmationCount = 0;
    counts.rejectionCount = 0;
    counts.versionInvalidations = 0;
    for (const raw of rawEvents) {
      if (!isObject(raw)) {
        addGap('invalid-event', 'events');
        continue;
      }
      const type = typeof raw.type === 'string' ? raw.type : null;
      if (!type || !CYCLE_EVENT_TYPES.has(type)) {
        excluded.unknownType += 1;
        addGap('unknown-event-type', 'events', raw.eventId ?? null);
        continue;
      }
      const eventId = typeof raw.eventId === 'string' && ID_RE.test(raw.eventId) ? raw.eventId : null;
      const at = parseTime(raw.at);
      if (at === null) {
        excluded.missingTime += 1;
        addGap('missing-event-time', 'events', eventId ?? type, 'at');
      } else if (lastEventTime !== null && at < lastEventTime) {
        addGap('reverse-time', 'events', eventId ?? type, 'at');
      }
      if (at !== null) lastEventTime = at;

      const fingerprint = eventId
        ? `id:${eventId}`
        : `${type}|${at}|${JSON.stringify(extractVersion(raw))}`;
      if (seen.has(fingerprint)) {
        excluded.duplicate += 1;
        addGap('duplicate-event', 'events', eventId ?? type);
        continue;
      }
      seen.add(fingerprint);

      const eventVersion = extractVersion(raw);
      const match = sameVersion(eventVersion, currentVersion);
      if (match === false) {
        addGap('cross-version-event', 'events', eventId ?? type);
        // VERSION_CHANGED 本身就是版本失效证据，旧版本键也要计入；其余事件是旧结论，排除。
        if (type !== 'VERSION_CHANGED') {
          excluded.crossVersion += 1;
          continue;
        }
      } else if (match === null && currentVersion) {
        addGap('missing-event-version', 'events', eventId ?? type);
      }

      byType[type] += 1;
      switch (type) {
        case 'RETAKE_REGISTERED': counts.retakeCount += 1; break;
        case 'REVIEW_COMPLETED': counts.reviewCount += 1; break;
        case 'GLOBAL_COMPLETED': counts.globalRecomputeCount += 1; break;
        case 'USER_CONFIRMED': counts.confirmationCount += 1; break;
        case 'USER_REJECTED': counts.rejectionCount += 1; break;
        case 'VERSION_CHANGED': counts.versionInvalidations += 1; break;
        default: break; // 请求/排队/失败/中断/重置只披露，不伪装成已完成干预
      }
    }
  } else if (rawTasks) {
    // 没有显式事件时，只允许从任务终态推断任务型干预；确认/拒绝没有证据 → null。
    addGap('missing-events', 'input');
    counts.retakeCount = rawTasks.filter((t) => t && t.kind === TASK_KINDS.retake && t.status === 'ok').length;
    counts.reviewCount = rawTasks.filter((t) => t && t.kind === TASK_KINDS.review && t.status === 'ok').length;
    counts.globalRecomputeCount = rawTasks.filter((t) => t && t.kind === TASK_KINDS.global && t.status === 'ok').length;
    counts.versionInvalidations = rawTasks.filter((t) => t && t.status === 'stale').length;
    for (const type of ['RETAKE_REQUESTED', 'RETAKE_TASK_QUEUED', 'REVIEW_TASK_QUEUED', 'GLOBAL_TASK_QUEUED', 'TASK_INTERRUPTED', 'TASK_FAILED', 'RESET']) {
      byType[type] = null;
    }
  }

  // ---- 任务：只用显式时间戳，缺失/倒序一律 null + gap ----
  const durations = { queueMs: null, runMs: null, totalMs: null, tasks: [] };
  const sum = { queueMs: 0, runMs: 0, totalMs: 0 };
  const samples = { queueMs: 0, runMs: 0, totalMs: 0 };
  const byKind = {};
  for (const kind of Object.values(TASK_KINDS)) byKind[kind] = 0;

  const span = (start, end, ref, field, source = 'tasks') => {
    if (start === null || end === null) return null;
    if (end < start) {
      addGap('reverse-time', source, ref, field);
      return null;
    }
    return end - start;
  };

  if (rawTasks) {
    for (const task of rawTasks) {
      if (!isObject(task)) {
        addGap('invalid-task', 'tasks');
        continue;
      }
      const ref = safeTaskId(task.id);
      const kind = safeKind(task.kind);
      const status = safeStatus(task.status);
      if (Object.prototype.hasOwnProperty.call(byKind, kind) && status === 'ok') byKind[kind] += 1;

      const created = parseTime(task.createdAt);
      const started = parseTime(task.startedAt);
      const ended = parseTime(task.endedAt);
      if (created === null) addGap('missing-time', 'tasks', ref, 'createdAt');
      if (started === null) addGap(status === 'queued' ? 'not-started' : 'missing-time', 'tasks', ref, 'startedAt');
      if (ended === null) addGap(status === 'queued' || status === 'running' ? 'not-finished' : 'missing-time', 'tasks', ref, 'endedAt');
      if (status === 'interrupted') addGap('interrupted-task', 'tasks', ref);
      else if (status === 'failed') addGap('failed-task', 'tasks', ref);
      else if (status === 'stale') addGap('stale-task', 'tasks', ref);
      else if (status === 'cancelled') addGap('cancelled-task', 'tasks', ref);

      const taskVersion = extractVersion(task.inputVersion) || extractVersion(task);
      const versionMatch = sameVersion(taskVersion, currentVersion);
      if (versionMatch === false) addGap('cross-version-task', 'tasks', ref);

      const row = {
        taskId: ref,
        kind,
        status,
        versionCurrent: versionMatch,
        queueMs: span(created, started, ref, 'queueMs'),
        runMs: span(started, ended, ref, 'runMs'),
        totalMs: span(created, ended, ref, 'totalMs'),
      };
      for (const key of ['queueMs', 'runMs', 'totalMs']) {
        if (row[key] !== null) {
          sum[key] += row[key];
          samples[key] += 1;
        }
      }
      durations.tasks.push(row);
    }
  }
  for (const key of ['queueMs', 'runMs', 'totalMs']) {
    durations[key] = samples[key] > 0 ? sum[key] : null;
  }

  const interventionParts = [
    counts.retakeCount, counts.reviewCount, counts.globalRecomputeCount,
    counts.confirmationCount, counts.rejectionCount,
  ];
  counts.interventionCount = interventionParts.every((n) => typeof n === 'number')
    ? interventionParts.reduce((a, b) => a + b, 0)
    : null;
  if (counts.interventionCount === null) addGap('partial-intervention-count', 'input');

  return {
    schemaVersion: METRICS_SCHEMA_VERSION,
    safe: { identityAccepted: false, applied: 0 },
    counts,
    durations,
    gaps,
    excluded,
    sources: {
      events: rawEvents ? { available: true, total: rawEvents.length, byType } : { available: false, total: null, byType: null },
      tasks: rawTasks ? { available: true, total: rawTasks.length, byKind } : { available: false, total: null, byKind: null },
      state: { available: !!state, version: currentVersion },
    },
  };
}

/**
 * 只读合并会话目录里的显式输入；不写任何文件、不取时钟、不跟随越界符号链接。
 * 具体文件由 CLI 层传入的 reader 决定，核心模块保持纯函数。
 */
export function mergeSessionInput({ events = null, cycleDoc = null, tasksDoc = null, storeState = null } = {}) {
  const mergedEvents = [];
  if (Array.isArray(events)) mergedEvents.push(...events);
  if (cycleDoc && isObject(cycleDoc) && Array.isArray(cycleDoc.events)) mergedEvents.push(...cycleDoc.events);
  if (cycleDoc && isObject(cycleDoc) && Array.isArray(cycleDoc.cycleEvents)) mergedEvents.push(...cycleDoc.cycleEvents);
  // Phase 52A 的 cycle state 用 history 保存已接受事件。
  if (cycleDoc && isObject(cycleDoc) && Array.isArray(cycleDoc.history)) mergedEvents.push(...cycleDoc.history);

  const state = {};
  if (isObject(storeState)) Object.assign(state, storeState);
  if (isObject(cycleDoc)) {
    const cycleState = isObject(cycleDoc.state) ? cycleDoc.state : cycleDoc;
    Object.assign(state, cycleState);
  }
  const tasks = Array.isArray(tasksDoc)
    ? tasksDoc
    : (tasksDoc && Array.isArray(tasksDoc.tasks) ? tasksDoc.tasks : null);

  return {
    events: mergedEvents.length ? mergedEvents : null,
    tasks,
    state: Object.keys(state).length ? state : null,
  };
}
