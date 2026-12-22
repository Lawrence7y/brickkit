/**
 * Phase 53B：实物复拼记录 schema（只读 / append-only 语义）。
 *
 * 本模块只做纯函数：校验、汇总、生成空白记录；不读写任何文件、不联网、
 * 不生成预测、不接触 holdout / 采集包 / 真值。记录的不可变（append-only）
 * 语义由 CLI 保证：CLI 只有 init（新建目录、写入空白记录）、validate 与
 * summarize（两者只读），不提供任何改写/覆盖已存在记录的入口。
 *
 * 记录刻意不包含：真实姓名（只保留脱敏别名）、原图（不引用任何照片文件）、
 * BOM（不记录件号/颜色/数量明细）、绝对路径（所有标识均为安全 token）。
 * 通过（passed）必须同时具备：人工逐步勾选、真实起止时间、版本摘要、签名别名。
 *
 * 状态：planned | in-progress | passed | failed | blocked。
 * 统一门禁口径：identityAccepted 恒为 false，applied 恒为 0。
 */

export const PHYSICAL_REASSEMBLY_SCHEMA = 'brickkit-physical-reassembly/1';
export const VALIDATION_SCHEMA = 'brickkit-physical-reassembly-validation/1';
export const SUMMARY_SCHEMA = 'brickkit-physical-reassembly-summary/1';

export const REASSEMBLY_RESULTS = Object.freeze(['planned', 'in-progress', 'passed', 'failed', 'blocked']);

/** 记录内允许出现的顶层字段白名单（出现白名单之外的字段一律拒绝，防止夹带真值/原图/BOM）。 */
const ALLOWED_FIELDS = new Set([
  'schema', 'id', 'objectId', 'familyId', 'modelDigest', 'bookletDigest',
  'reassemblerAlias', 'startedAt', 'finishedAt', 'result', 'steps',
  'observations', 'createdAt', 'identityAccepted', 'applied',
]);

/** 显式禁止的字段名（即便白名单放宽也不得夹带这些语义）。 */
const FORBIDDEN_FIELD_RE = /^(?:truth|modelPath|photos|photo|bom|parts|realName|name|fullName|originalImage|sourceImage|imagePath|filePath)$/i;

/** 安全 token：仅 ASCII 字母数字/点/下划线/连字符，且不含路径遍历。 */
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** 别名：更短、更严格的 pseudonym token（不含空格、不含中文，杜绝真实姓名写法）。 */
const SAFE_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const ISO_TS = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/;

/** 自由文本中的禁止模式：字节序 BOM、路径、原图引用、BOM 内容、显式真实姓名声明。 */
const FORBIDDEN_TEXT = [
  { code: 'byte-order-mark', re: /\uFEFF/, msg: '自由文本不得包含字节序标记（BOM 字符）' },
  { code: 'path-like', re: /(?:[A-Za-z]:[\\/]|\\\\|(?<![\w.])\.{1,2}[\\/]|\/(?:home|Users|tmp|mnt|var|etc|opt|root|srv|Media|Windows|Program%20Files)(?:\/|$)|[~][\\/])/i, msg: '自由文本不得包含文件路径或目录遍历' },
  { code: 'original-image-ref', re: /\.(?:png|jpe?g|webp|gif|bmp)\b|原图|原始照片|源图|照片文件/i, msg: '自由文本不得引用原图或照片文件' },
  { code: 'bom-content', re: /\bBOM\b|\bpartNo\b|零件清单|物料清单|truth\.parts|件号[:：]/i, msg: '自由文本不得夹带 BOM（件号/颜色/数量明细）' },
  { code: 'real-name-declaration', re: /(?:姓名|签名|记录人|复核人|拼搭人|清点人)[\s:：]*[\u4e00-\u9fa5]{2,4}/, msg: '自由文本不得声明真实姓名（只允许脱敏别名）' },
];

const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const issue = (code, msg, extra = {}) => ({ code, msg, ...extra });
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** 解析严格 ISO-8601 时间戳，返回 epoch 毫秒；非真实日期/非法格式返回 null。 */
function parseIsoTimestamp(value) {
  if (typeof value !== 'string') return null;
  const m = ISO_TS.exec(value);
  if (!m) return null;
  const [, ys, mos, ds, hs, mis, ss, frac, tz] = m;
  const y = Number(ys); const mo = Number(mos); const d = Number(ds);
  const h = Number(hs); const mi = Number(mis); const s = Number(ss);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || s > 59) return null;
  // 真实日历日核对（含闰年），用 setUTCFullYear 以支持四位年份 0000-0099。
  const probe = new Date(0);
  probe.setUTCFullYear(y, mo - 1, d);
  probe.setUTCHours(h, mi, s, 0);
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null;
  let offsetMs = 0;
  if (tz !== 'Z') {
    const sign = tz[0] === '-' ? -1 : 1;
    const oh = Number(tz.slice(1, 3)); const om = Number(tz.slice(4, 6));
    if (oh > 23 || om > 59) return null;
    offsetMs = sign * (oh * 60 + om) * 60_000;
  }
  const ms = frac === undefined ? 0 : Number(frac.padEnd(3, '0'));
  const time = probe.getTime() + ms - offsetMs;
  return Number.isFinite(time) ? time : null;
}

/** 统一的“当前时间”注入口：允许 number(ms) 或 ISO 字符串，便于确定性测试。 */
function resolveNow(options) {
  const raw = options && Object.prototype.hasOwnProperty.call(options, 'now') ? options.now : Date.now();
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const t = parseIsoTimestamp(raw);
    if (t !== null) return t;
  }
  return Date.now();
}

/** 安全 token 校验（objectId / familyId / id）。 */
function safeToken(value) {
  return typeof value === 'string' && SAFE_TOKEN.test(value) && !value.includes('..');
}

/** 自由文本扫描：返回禁止模式错误码数组（去重）。 */
function scanText(value) {
  if (typeof value !== 'string') return [];
  const codes = [];
  for (const rule of FORBIDDEN_TEXT) {
    if (rule.re.test(value)) codes.push(issue(rule.code, rule.msg));
  }
  return codes;
}

/** 扫描对象中所有字符串值（用于发现夹带的字段值，如 steps 里的原图路径）。 */
function scanValues(node, out, seen = new Set()) {
  if (typeof node === 'string') {
    for (const bad of scanText(node)) {
      if (!seen.has(bad.code)) { seen.add(bad.code); out.push(bad); }
    }
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) scanValues(item, out, seen);
    return;
  }
  if (isRecord(node)) {
    for (const [k, v] of Object.entries(node)) {
      if (FORBIDDEN_FIELD_RE.test(k)) {
        if (!seen.has('forbidden-field')) { seen.add('forbidden-field'); out.push(issue('forbidden-field', '记录不得包含真值/原图/BOM/真实姓名相关字段')); }
      }
      scanValues(v, out, seen);
    }
  }
}

function uniqueIssues(list) {
  const seen = new Set();
  const out = [];
  for (const e of list) {
    if (!e || typeof e.code !== 'string') continue;
    if (seen.has(e.code)) continue;
    seen.add(e.code);
    out.push(e);
  }
  return out.sort((a, b) => byString(a.code, b.code));
}

/**
 * 生成一份空白复拼记录（result = planned）。
 *
 * 参数均为可选；objectId / familyId 留空时记录尚未完整，validate 会如实报错，
 * 不会把空白模板伪装成已通过。传入的 objectId / familyId 必须满足安全 token。
 */
export function createBlankReassemblyRecord({ objectId = '', familyId = '', id, now } = {}) {
  if (objectId !== '' && !safeToken(objectId)) throw new TypeError('objectId 必须是安全 token');
  if (familyId !== '' && !safeToken(familyId)) throw new TypeError('familyId 必须是安全 token');
  const nowMs = resolveNow({ now });
  const stamp = new Date(nowMs).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const recordId = id === undefined ? `reassembly-${objectId || 'blank'}-${stamp}` : id;
  if (typeof recordId !== 'string' || !safeToken(recordId)) throw new TypeError('id 必须是安全 token');
  return {
    schema: PHYSICAL_REASSEMBLY_SCHEMA,
    id: recordId,
    objectId,
    familyId,
    modelDigest: null,
    bookletDigest: null,
    reassemblerAlias: '',
    startedAt: null,
    finishedAt: null,
    result: 'planned',
    steps: [],
    observations: '',
    createdAt: new Date(nowMs).toISOString(),
    identityAccepted: false,
    applied: 0,
  };
}

/**
 * 严格校验一份复拼记录。
 *
 * 返回 { schema, ok, errors, warnings, result, objectId, familyId, stepCount, note }。
 * 不回显记录原文（避免把可能夹带的禁止内容再次输出）。
 */
export function validateReassemblyRecord(record, options = {}) {
  const errors = [];
  const now = resolveNow(options);
  const wrap = (r) => ({
    schema: VALIDATION_SCHEMA,
    ok: errors.length === 0,
    errors: uniqueIssues(errors),
    warnings: [],
    result: isRecord(r) && typeof r.result === 'string' ? r.result : null,
    objectId: isRecord(r) && safeToken(r.objectId) ? r.objectId : null,
    familyId: isRecord(r) && safeToken(r.familyId) ? r.familyId : null,
    stepCount: isRecord(r) && Array.isArray(r.steps) ? r.steps.length : 0,
    note: '仅证明记录结构/时序自洽；不证明实物真的拼搭成功，不升级 truth.level。',
  });

  if (!isRecord(record)) {
    errors.push(issue('record-not-object', '复拼记录必须是 JSON 对象'));
    return wrap(null);
  }

  // 1) 字段白名单 / 禁字段（防止夹带真值、原图、BOM、真实姓名）。
  for (const key of Object.keys(record)) {
    if (!ALLOWED_FIELDS.has(key)) {
      errors.push(issue('unknown-field', `记录出现约定之外的字段（不回显字段名）`));
    }
  }
  scanValues(record, errors);

  // 2) 基础字段。
  if (record.schema !== PHYSICAL_REASSEMBLY_SCHEMA) {
    errors.push(issue('schema-invalid', 'schema 必须是 brickkit-physical-reassembly/1'));
  }
  if (!safeToken(record.id)) errors.push(issue('id-invalid', 'id 必须是非空安全 token'));
  if (!safeToken(record.objectId)) errors.push(issue('object-id-invalid', 'objectId 必须是非空安全 token（不含路径/遍历）'));
  if (!safeToken(record.familyId)) errors.push(issue('family-id-invalid', 'familyId 必须是非空安全 token（不含路径/遍历）'));
  if (!REASSEMBLY_RESULTS.includes(record.result)) {
    errors.push(issue('result-invalid', 'result 必须是 planned|in-progress|passed|failed|blocked'));
  }
  if (record.identityAccepted !== false) errors.push(issue('identity-accepted-must-be-false', 'identityAccepted 必须严格为 false'));
  if (record.applied !== 0) errors.push(issue('applied-must-be-zero', 'applied 必须严格为 0'));

  // 3) 摘要：允许 null（未填），填了必须是 64 位小写 sha256。
  const digestOk = (v) => v === null || (typeof v === 'string' && HEX64.test(v));
  if (!digestOk(record.modelDigest)) errors.push(issue('model-digest-invalid', 'modelDigest 必须是 64 位小写 sha256 或 null'));
  if (!digestOk(record.bookletDigest)) errors.push(issue('booklet-digest-invalid', 'bookletDigest 必须是 64 位小写 sha256 或 null'));

  // 4) 别名：允许空串（未填），填了必须是 pseudonym token。
  if (typeof record.reassemblerAlias !== 'string') {
    errors.push(issue('alias-invalid', 'reassemblerAlias 必须是字符串'));
  } else if (record.reassemblerAlias !== '' && !SAFE_ALIAS.test(record.reassemblerAlias)) {
    errors.push(issue('alias-invalid', 'reassemblerAlias 必须是脱敏别名 token（不含空格/中文/真实姓名）'));
  }

  // 5) 时间：允许 null（未填），填了必须是真实 ISO 时间戳且不晚于 now。
  const startedOk = record.startedAt === null || parseIsoTimestamp(record.startedAt) !== null;
  const finishedOk = record.finishedAt === null || parseIsoTimestamp(record.finishedAt) !== null;
  if (!startedOk) errors.push(issue('started-at-invalid', 'startedAt 必须是真实 ISO-8601 时间戳或 null'));
  if (!finishedOk) errors.push(issue('finished-at-invalid', 'finishedAt 必须是真实 ISO-8601 时间戳或 null'));
  const startedMs = startedOk && record.startedAt !== null ? parseIsoTimestamp(record.startedAt) : null;
  const finishedMs = finishedOk && record.finishedAt !== null ? parseIsoTimestamp(record.finishedAt) : null;
  if (startedMs !== null && startedMs > now) errors.push(issue('started-at-future', 'startedAt 不得晚于当前时间'));
  if (finishedMs !== null && finishedMs > now) errors.push(issue('finished-at-future', 'finishedAt 不得晚于当前时间'));
  if (startedMs !== null && finishedMs !== null && finishedMs < startedMs) {
    errors.push(issue('time-order-invalid', 'finishedAt 不得早于 startedAt'));
  }
  if (record.createdAt !== undefined) {
    const createdMs = parseIsoTimestamp(record.createdAt);
    if (createdMs === null) errors.push(issue('created-at-invalid', 'createdAt 必须是真实 ISO-8601 时间戳'));
    else if (createdMs > now) errors.push(issue('created-at-future', 'createdAt 不得晚于当前时间'));
  }

  // 6) steps：必须是数组；逐项校验形状（passed 额外要求逐步勾选）。
  if (!Array.isArray(record.steps)) {
    errors.push(issue('steps-invalid', 'steps 必须是数组'));
  } else {
    const seenStep = new Set();
    for (let i = 0; i < record.steps.length; i += 1) {
      const s = record.steps[i];
      if (!isRecord(s)) { errors.push(issue('step-not-object', 'steps[] 必须是对象', { index: i })); continue; }
      if (!Number.isInteger(s.step) || s.step < 1) errors.push(issue('step-number-invalid', 'steps[].step 必须是正整数', { index: i }));
      if (seenStep.has(s.step)) errors.push(issue('step-number-duplicate', 'steps[].step 不得重复', { index: i }));
      seenStep.add(s.step);
      if (!nonEmpty(s.label)) errors.push(issue('step-label-invalid', 'steps[].label 必须是非空文本', { index: i }));
      if (typeof s.checked !== 'boolean') errors.push(issue('step-checked-invalid', 'steps[].checked 必须是严格布尔值', { index: i }));
      if (s.note !== undefined && typeof s.note !== 'string') errors.push(issue('step-note-invalid', 'steps[].note 必须是文本', { index: i }));
      if (s.checkedAt !== undefined && s.checkedAt !== null) {
        const t = parseIsoTimestamp(s.checkedAt);
        if (t === null) errors.push(issue('step-checked-at-invalid', 'steps[].checkedAt 必须是真实 ISO-8601 时间戳', { index: i }));
        else if (t > now) errors.push(issue('step-checked-at-future', 'steps[].checkedAt 不得晚于当前时间', { index: i }));
      }
    }
  }

  // 7) observations：必须是字符串。
  if (typeof record.observations !== 'string') errors.push(issue('observations-invalid', 'observations 必须是字符串'));

  // 8) 状态相关的“通过”硬门槛。
  const result = record.result;
  if (result === 'passed') {
    if (!(typeof record.modelDigest === 'string' && HEX64.test(record.modelDigest))) {
      errors.push(issue('passed-model-digest-required', 'passed 必须有有效 modelDigest（版本摘要）'));
    }
    if (!(typeof record.bookletDigest === 'string' && HEX64.test(record.bookletDigest))) {
      errors.push(issue('passed-booklet-digest-required', 'passed 必须有有效 bookletDigest（版本摘要）'));
    }
    if (!(typeof record.reassemblerAlias === 'string' && SAFE_ALIAS.test(record.reassemblerAlias))) {
      errors.push(issue('passed-alias-required', 'passed 必须有人工签名别名'));
    }
    if (!(startedOk && record.startedAt !== null)) errors.push(issue('passed-start-required', 'passed 必须有真实开始时间'));
    if (!(finishedOk && record.finishedAt !== null)) errors.push(issue('passed-finish-required', 'passed 必须有真实结束时间'));
    if (!Array.isArray(record.steps) || record.steps.length === 0) {
      errors.push(issue('passed-steps-required', 'passed 必须有人工逐步记录'));
    } else {
      // 每一步都必须实际勾选，且序号从 1 连续。
      const nums = record.steps.map((s) => (isRecord(s) ? s.step : NaN)).sort((a, b) => a - b);
      for (let i = 0; i < nums.length; i += 1) {
        if (nums[i] !== i + 1) { errors.push(issue('passed-steps-not-sequential', 'passed 的 steps 序号必须从 1 连续')); break; }
      }
      for (let i = 0; i < record.steps.length; i += 1) {
        const s = record.steps[i];
        if (isRecord(s) && s.checked !== true) {
          errors.push(issue('passed-step-not-checked', 'passed 的每一步都必须人工勾选（checked === true）', { index: i }));
        }
      }
    }
  } else if (result === 'in-progress') {
    if (!(startedOk && record.startedAt !== null)) errors.push(issue('in-progress-start-required', 'in-progress 必须有真实开始时间'));
    if (record.finishedAt !== null) errors.push(issue('in-progress-finish-must-be-null', 'in-progress 结束时间必须为空'));
  } else if (result === 'failed') {
    if (!(startedOk && record.startedAt !== null)) errors.push(issue('failed-start-required', 'failed 必须有真实开始时间'));
    if (!(finishedOk && record.finishedAt !== null)) errors.push(issue('failed-finish-required', 'failed 必须有真实结束时间'));
    if (!nonEmpty(record.observations)) errors.push(issue('failed-observations-required', 'failed 必须写明失败原因（observations）'));
  } else if (result === 'blocked') {
    if (!nonEmpty(record.observations)) errors.push(issue('blocked-observations-required', 'blocked 必须写明阻断原因（observations）'));
  } else if (result === 'planned') {
    // 空白/计划态：允许摘要、别名、时间、步骤均为空；objectId/familyId 仍须合法。
    if (record.startedAt !== null || record.finishedAt !== null) {
      errors.push(issue('planned-time-must-be-empty', 'planned 状态不得填写起止时间'));
    }
  }

  return wrap(record);
}

const STATUS_PRECEDENCE = Object.freeze({
  failed: 4,
  blocked: 3,
  'in-progress': 2,
  planned: 1,
  passed: 0,
});

/**
 * 只读汇总：对若干记录逐条校验，输出脱敏汇总与真实的 physical-build 就绪状态。
 * 当前仓库没有任何 passed 记录时，readiness.state = 'not-collected'，
 * 绝不把空白/计划态当作“已复拼通过”，也不宣称 physical-build。
 *
 * P54-16 语义加固：
 *   - 重复记录 id 一律 fail closed（ok=false、readiness.state='invalid'、duplicateIds 非空）；
 *   - 冲突状态按阻断优先级收敛（failed > blocked > in-progress > planned > passed）：
 *     同一对象出现 passed 与任意非 passed 记录时，passed 不得覆盖阻断/失败/进行中/计划证据；
 *   - 集合内只要存在 failed / blocked / in-progress / planned 记录，总体 readiness 不得为 passed。
 */
export function summarizeReassembly({ records = [], now } = {}) {
  const nowMs = resolveNow({ now });
  const list = Array.isArray(records) ? records : [];
  const byResult = { planned: 0, 'in-progress': 0, passed: 0, failed: 0, blocked: 0 };
  const rows = [];
  const seenIds = new Set();
  const duplicateIds = new Set();
  const byObjectStatuses = new Map();
  let invalidCount = 0;
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    const check = validateReassemblyRecord(raw, { now: nowMs });
    const safeId = isRecord(raw) && typeof raw.id === 'string' && safeToken(raw.id.trim()) ? raw.id.trim() : null;
    if (safeId !== null) {
      if (seenIds.has(safeId)) duplicateIds.add(safeId);
      else seenIds.add(safeId);
    }
    if (!check.ok) invalidCount += 1;
    if (Object.hasOwn(byResult, check.result)) byResult[check.result] += 1;
    if (check.objectId && Object.hasOwn(STATUS_PRECEDENCE, check.result)) {
      let entry = byObjectStatuses.get(check.objectId);
      if (!entry) {
        entry = { statuses: new Set(), familyIds: new Set() };
        byObjectStatuses.set(check.objectId, entry);
      }
      entry.statuses.add(check.result);
      if (check.familyId) entry.familyIds.add(check.familyId);
    }
    rows.push({
      index: i,
      ...(safeId !== null ? { id: safeId } : {}),
      ok: check.ok,
      result: check.result,
      objectId: check.objectId,
      familyId: check.familyId,
      stepCount: check.stepCount,
      errorCodes: check.errors.map((e) => e.code),
    });
  }
  const statusConflicts = [];
  for (const [objectId, entry] of [...byObjectStatuses.entries()].sort((a, b) => byString(a[0], b[0]))) {
    const statuses = [...entry.statuses].sort((a, b) => STATUS_PRECEDENCE[b] - STATUS_PRECEDENCE[a]);
    if (statuses.length > 1 && entry.statuses.has('passed')) {
      const familyIds = [...entry.familyIds].sort(byString);
      statusConflicts.push({
        objectId,
        familyId: familyIds.length === 1 ? familyIds[0] : null,
        familyIds,
        statuses,
        effectiveResult: statuses[0],
      });
    }
  }
  const duplicateIdList = [...duplicateIds].sort(byString);
  const passedCount = byResult.passed;
  const hasBlocking = byResult.failed > 0 || byResult.blocked > 0;
  const hasPending = byResult['in-progress'] > 0 || byResult.planned > 0;
  let state = 'not-collected';
  let reason = 'physical-reassembly-not-collected';
  if (invalidCount > 0 || duplicateIdList.length > 0) {
    state = 'invalid';
    reason = duplicateIdList.length > 0 && invalidCount === 0
      ? 'physical-reassembly-duplicate-id'
      : 'physical-reassembly-invalid-records';
  } else if (byResult.failed > 0) {
    state = 'failed';
    reason = 'physical-reassembly-has-failed-records';
  } else if (byResult.blocked > 0) {
    state = 'blocked';
    reason = 'physical-reassembly-has-blocked-records';
  } else if (statusConflicts.length > 0) {
    state = 'in-progress';
    reason = 'physical-reassembly-status-conflict';
  } else if (passedCount > 0 && !hasBlocking && !hasPending) {
    state = 'passed';
    reason = null;
  } else if (list.length > 0) {
    state = 'in-progress';
    reason = 'physical-reassembly-not-passed';
  }
  return {
    schema: SUMMARY_SCHEMA,
    ok: invalidCount === 0 && duplicateIdList.length === 0,
    generatedAt: new Date(nowMs).toISOString(),
    recordCount: list.length,
    invalidCount,
    duplicateIds: duplicateIdList,
    statusConflicts,
    byResult,
    passedCount,
    physicalBuildClaimed: false,
    identityAccepted: false,
    applied: 0,
    readiness: {
      state,
      passed: state === 'passed',
      passedCount,
      reason,
      note: '本汇总只证明记录形态；不读取真值、不修改采集包/holdout、不伪造 physical-build。',
    },
    records: rows,
  };
}
