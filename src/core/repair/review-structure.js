// Phase 45 C：本地只读结构复核编排。
// 只复用生产路径：新鲜现场由 suggest-corrections.js#loadFreshCorrectionContext 提供，
// 结构证据/求解/排名由 A、B 模块动态导入。任何缺模块、畸形结果、截断或上游错误都不产生唯一建议。
// 不写回模型、照片或锁；不确认零件身份；不把候选当验收。

import { loadFreshCorrectionContext, loadModules } from './suggest-corrections.js';

export const REVIEW_STRUCTURE_FORMAT = 'brickkit-review-structure/1';

const HEX64 = /^[0-9a-fA-F]{64}$/;
const SAFE_ID = /^[\w-]+$/;
const MODES = new Set(['auto', 'add', 'remove', 'rebuild']);
const KINDS = new Set(['add', 'remove', 'rebuild']);
const DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'keep']);
const ABS_PATH = /[A-Za-z]:[\\/][^\s"'<>，。；：、]+|(?<![\w.])\/[^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/g;
const LIMITS = Object.freeze({
  issues: 24, reasons: 32, hints: 64, hypotheses: 100, ranked: 100,
  depth: 12, text: 240, nodes: 200000, partNumbers: 64, statsKeys: 32,
});
const SUMMARY_FIELDS = 16;
// 仅这些 API 参数属于本命令；其余出现即拒绝，不能静默丢弃。
const SUPPORTED_OPTIONS = new Set(['dir', 'modelSha256', 'maxTrials', 'mode', 'partNumbers', 'extended']);
const UNSUPPORTED_OPTION_CODES = Object.freeze({
  fieldConstraints: 'field-constraints-unsupported',
  observations: 'observations-unsupported',
  regions: 'regions-unsupported',
  maskDir: 'mask-dir-unsupported',
  partIds: 'part-ids-unsupported',
  alternatives: 'alternatives-unsupported',
  autoTargets: 'auto-targets-unsupported',
  adaptive: 'adaptive-unsupported',
  fineGeometry: 'fine-geometry-unsupported',
  disambiguate: 'disambiguate-unsupported',
});
// 原始帧、临时渲染、路径、缓冲、时间戳与快照不得进入报告。
const DROP_KEYS = new Set([
  'owners', 'ids', 'rgba', 'mask', 'masks', 'image', 'images', 'pixel', 'pixels',
  'file', 'files', 'path', 'paths', 'dir', 'maskDir', 'photoFile', 'photoSha256',
  'buffer', 'buffers', 'raw', 'bytes', 'model', 'patch', 'edits', 'snapshot',
  'context', 'contexts', 'frame', 'frames', 'registration', 'tmp', 'temp',
  'timestamp', 'time', 'date', 'startedAt', 'finishedAt', 'durationMs', '_conflictKeys',
]);
const LIMITATIONS = Object.freeze([
  '本命令只生成供人工复核的结构候选草稿，不确认零件身份，也不自动修改模型、零件状态、锁或照片清单。',
  '候选只说明可回放的删除/追加方案；回放成功、排名靠前或结构提示都不等于实物或模型验收。',
  '只有完整通过本地原图路径、SHA-256、掩膜与视角登记校验的新鲜现场才参与证据；任何阶段错误都失败关闭。',
  '预算为零、没有结构证据、搜索截断、多解不可区分或任一阶段畸形时如实弃权，不给出唯一建议。',
  '不上传照片或模型，不写回任何文件；报告不含原始帧、绝对路径或二进制缓冲。',
  '当前不接受字段锁、观测、区域或写出参数；A 模块未提供可核验的字段锁接口时显式拒绝，不静默丢弃。',
]);
// Phase 46 E：extended:true 才追加的披露文案；默认路径既不出现这些字段也不改变旧输出字节。
const EXTENDED_LIMITATIONS = Object.freeze([
  '扩展模式（extended:true）只在显式启用时运行：复用同一次新鲜现场加载与原始结构证据，并把 contexts 与 extended:true 传给扩展求解器；默认路径保持旧行为。',
  'camera 与 colorEvidence 是独立诊断提示：不重配准、不替换原票、不修改结构候选或排名票数，也不能把结构结论升级为唯一；诊断截断或协议失败只会保守取消唯一建议。',
  '诊断按模块承载范围确定性取样（相机候选上限 64、颜色候选上限 24，顺序为排名序后输入序）并披露覆盖/省略；展示性 coverageLimited 与证据性 truncated 分开披露，互不冒充。',
  '照片颜色、取景与补拍结论只来自已登记的新鲜现场与固定基线投影，不是实拍、标定或身份确认；补拍建议只是待人工验证的提示。',
]);
// 扩展诊断动态导入：默认路径不加载这些模块，缺模块/缺导出只在 extended:true 时失败关闭。
const DIAGNOSTIC_MODULES = Object.freeze([
  ['camera', '../photos/structure-camera.js', 'diagnoseStructureCamera', 'STRUCTURE_CAMERA_LIMITS'],
  ['color', '../photos/structure-color.js', 'estimateStructureColors', 'STRUCTURE_COLOR_LIMITS'],
]);
const DROP = Symbol('review-structure-drop');
const UNIQUE_REASON = 'unique-review-candidate';

// 展示摘要中的 {keys:[键名…], values:{原语…}} 只把 key 名作为元数据披露；
// 键名列表非空不等于真实省略，values 内的正数/布尔仍须如实计入截断。
const isKeyNameList = (value) => Array.isArray(value) && value.every((row) => typeof row === 'string');

// 降级后不得再保留唯一建议原因，避免 decision/bestId/reasons 互相矛盾。
function clearUniqueReason(reasons) {
  if (!Array.isArray(reasons)) return;
  for (let i = reasons.length - 1; i >= 0; i -= 1) {
    if (reasons[i] === UNIQUE_REASON) reasons.splice(i, 1);
  }
}

function addAbstainReason(reasons, code) {
  if (!Array.isArray(reasons)) return;
  clearUniqueReason(reasons);
  if (!reasons.includes(code)) reasons.push(code);
}

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v : '');
// 诊断模块已由 validateStageEnvelope 验证为纯 JSON 阶段输出；这里只做脱离引用的 JSON 克隆，
// 避免复用 sanitize（它会把合法文案里的中文斜杠误当路径，也会丢掉数值型 contexts 计数）。
const cloneJson = (value) => {
  try {
    const encoded = JSON.stringify(value);
    return typeof encoded === 'string' ? JSON.parse(encoded) : null;
  } catch {
    return null;
  }
};
const finiteOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const scrub = (v) => text(v).slice(0, LIMITS.text).replace(ABS_PATH, '<path>');
const hasOwn = (obj, key) => isRecord(obj) && Object.prototype.hasOwnProperty.call(obj, key);

function compactIssue(row, stage) {
  const out = {
    code: scrub(row?.code) || 'issue',
    msg: scrub(row?.msg) || scrub(row?.error) || '阶段报告错误',
  };
  if (stage) out.stage = stage;
  for (const key of ['partId', 'photoId', 'trialId', 'hypothesisId']) {
    const value = text(row?.[key]);
    if (value) out[key] = scrub(value);
  }
  return out;
}

function issueKey(row) {
  return JSON.stringify([row.code, row.msg, row.partId || '', row.photoId || '', row.trialId || '', row.hypothesisId || '', row.stage || '']);
}

function addIssues(target, seen, rows, stage) {
  let repeated = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const normalized = compactIssue(row, stage);
    const key = issueKey(normalized);
    if (seen.has(key)) { repeated += 1; continue; }
    seen.add(key);
    if (target.length < LIMITS.issues) target.push(normalized);
    else repeated += 1;
  }
  return repeated;
}

function protocolError(errors, seen, stage, code, msg) {
  addIssues(errors, seen, [{ code, msg }], stage);
}

// 阶段 issue 必须是带 code/msg 的普通对象；字符串或缺字段的项一律视为协议畸形。
function validIssueRow(row) {
  return isRecord(row) && typeof row.code === 'string' && row.code.trim() !== ''
    && typeof row.msg === 'string' && row.msg.trim() !== '';
}

function validateIssueList(rows, stage, errors, seen, label) {
  if (!Array.isArray(rows)) {
    protocolError(errors, seen, stage, `protocol-${label}-invalid`, `阶段 ${label} 必须是数组`);
    return false;
  }
  let ok = true;
  for (const row of rows) {
    if (!validIssueRow(row)) {
      protocolError(errors, seen, stage, 'protocol-issue-invalid', `阶段 ${label} 含非法 issue 项`);
      ok = false;
    }
  }
  return ok;
}

function sanitize(value, depth = 0, budget = { nodes: 0, truncated: 0 }) {
  if (value === undefined || depth > LIMITS.depth) return DROP;
  budget.nodes += 1;
  if (budget.nodes > LIMITS.nodes) { budget.truncated += 1; return DROP; }
  if (value === null) return null;
  if (typeof value === 'string') return scrub(value);
  if (typeof value === 'number') return finiteOrNull(value) ?? DROP;
  if (typeof value === 'boolean') return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return DROP;
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const clean = sanitize(item, depth + 1, budget);
      if (clean !== DROP) out.push(clean);
    }
    return out;
  }
  if (isRecord(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (DROP_KEYS.has(key) || key.startsWith('_')) continue;
      const clean = sanitize(item, depth + 1, budget);
      if (clean !== DROP) out[key] = clean;
    }
    return out;
  }
  return DROP;
}

const cleaned = (value, budget) => {
  const out = sanitize(value, 0, budget);
  return out === DROP ? null : out;
};

// 阶段输出若声称已确认身份、已写回、截断类型矛盾、含缓冲或临时帧，显式拒绝汇总。
function rejectContradictions(value, stageName, errors, seen, depth = 0, budget = { nodes: 0 }) {
  if (value === null || value === undefined || depth > LIMITS.depth) return;
  budget.nodes += 1;
  if (budget.nodes > LIMITS.nodes) {
    protocolError(errors, seen, stageName, 'protocol-inspection-truncated', '阶段输出过大，无法完成协议核验');
    return;
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    protocolError(errors, seen, stageName, 'protocol-buffer-rejected', '阶段输出含二进制缓冲，拒绝汇总');
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) rejectContradictions(item, stageName, errors, seen, depth + 1, budget);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'identityAccepted' && item === true) {
      protocolError(errors, seen, stageName, 'protocol-identity-accepted', '阶段输出声称 identityAccepted=true，拒绝汇总');
    } else if (key === 'applied' && item !== 0) {
      protocolError(errors, seen, stageName, 'protocol-applied-nonzero', '阶段输出声称 applied 非 0，拒绝汇总');
    } else if (key === 'truncated' && typeof item !== 'boolean') {
      protocolError(errors, seen, stageName, 'protocol-truncated-invalid', '阶段输出的 truncated 必须是布尔值');
    } else if (DROP_KEYS.has(key) && (isRecord(item) || Array.isArray(item) || ArrayBuffer.isView(item) || typeof item === 'string')) {
      protocolError(errors, seen, stageName, 'protocol-sensitive-field-rejected', `阶段输出含不应出现的 ${key} 字段，拒绝汇总`);
    }
    rejectContradictions(item, stageName, errors, seen, depth + 1, budget);
  }
}

/**
 * 阶段通用字段校验（可独立测试）。ok:false、非法 issue 或任何协议畸形一律阻断。
 * errors/warnings 使用各自独立的去重集合，避免警告先出现后掩盖错误。
 */
export function validateStageEnvelope(value, stage, sinks = {}) {
  const errors = sinks.errors || [];
  const warnings = sinks.warnings || [];
  const errorSeen = sinks.errorSeen || new Set();
  const warningSeen = sinks.warningSeen || new Set();
  const before = errors.length;
  if (!isRecord(value)) {
    protocolError(errors, errorSeen, stage, 'stage-invalid', '阶段未返回普通对象');
    return { ok: false, protocolOk: false, truncated: false, stats: null };
  }
  let protocolOk = true;
  if (typeof value.ok !== 'boolean') {
    protocolError(errors, errorSeen, stage, 'protocol-ok-invalid', '阶段 ok 必须是布尔值');
    protocolOk = false;
  } else if (value.ok !== true) {
    protocolError(errors, errorSeen, stage, 'stage-failed', '阶段返回 ok:false，已阻断流程');
  }
  if (!validateIssueList(value.errors, stage, errors, errorSeen, 'errors')) protocolOk = false;
  if (!validateIssueList(value.warnings, stage, errors, errorSeen, 'warnings')) protocolOk = false;
  if (!isRecord(value.stats)) {
    protocolError(errors, errorSeen, stage, 'protocol-common-invalid', '阶段缺少 stats 对象');
    protocolOk = false;
  } else if (typeof value.stats.truncated !== 'boolean') {
    protocolError(errors, errorSeen, stage, 'protocol-truncated-missing', '阶段 stats.truncated 必须是布尔值');
    protocolOk = false;
  }
  if (value.applied !== 0 || value.identityAccepted !== false) {
    protocolError(errors, errorSeen, stage, 'protocol-safety-invalid', '阶段必须返回 applied=0 与 identityAccepted=false');
    protocolOk = false;
  }
  rejectContradictions(value, stage, errors, errorSeen);
  if (Array.isArray(value.errors)) addIssues(errors, errorSeen, value.errors, stage);
  if (Array.isArray(value.warnings)) addIssues(warnings, warningSeen, value.warnings, stage);
  const ok = protocolOk && value.ok === true && errors.length === before
    && (!Array.isArray(value.errors) || value.errors.length === 0);
  return {
    ok,
    protocolOk,
    truncated: isRecord(value.stats) && scanTruncated(value.stats),
    stats: isRecord(value.stats) ? value.stats : null,
  };
}

// 结构化截断/有界/省略识别，不依赖警告文案匹配。
function isPositiveTruncationValue(value, depth = 0) {
  if (depth > LIMITS.depth) return false;
  if (value === true) return true;
  if (typeof value === 'number') return value > 0;
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return value.length > 0;
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, item]) => {
    // 键名清单是展示元数据，不是省略数量；其余字段（尤其 values 中的真实计数）仍按正数判定。
    if (key === 'keys' && isKeyNameList(item)) return false;
    return isPositiveTruncationValue(item, depth + 1) || (Number.isFinite(item) && item > 0);
  });
}

export function scanTruncated(value, depth = 0, seen = new Set()) {
  if (value === null || value === undefined || depth > LIMITS.depth || seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => scanTruncated(item, depth + 1, seen));
  if (!isRecord(value)) return false;
  let found = false;
  for (const [key, item] of Object.entries(value)) {
    const lower = key.toLowerCase();
    if (lower === 'truncated' && item === true) found = true;
    else if (lower === 'truncatedcollections' && isRecord(item)) {
      for (const row of Object.values(item)) {
        if (Number.isFinite(row?.kept) && Number.isFinite(row?.total) && row.kept < row.total) found = true;
      }
    } else if (/omitted|bounded|nonexhaustive|non-exhaustive|partial|incomplete|truncated/i.test(lower)
      && isPositiveTruncationValue(item)) found = true;
    if (scanTruncated(item, depth + 1, seen)) found = true;
  }
  return found;
}

function hasTruncationIssue(rows) {
  return (Array.isArray(rows) ? rows : []).some((row) => {
    const code = text(isRecord(row) ? row.code : row);
    const msg = text(isRecord(row) ? row.msg : '');
    return /truncat|omitted|bounded|non-exhaustive|nonexhaustive/i.test(`${code} ${msg}`);
  });
}

// 只保留安全原语与计数；domain/counts 等对象只披露键名与原语值，绝不透传原始结构。
export function safeStatsSummary(stats) {
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(isRecord(stats) ? stats : {})) {
    if (count >= LIMITS.statsKeys || DROP_KEYS.has(key) || key.startsWith('_')) continue;
    count += 1;
    if (typeof value === 'boolean' || Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'string') out[key] = scrub(value);
    else if (Array.isArray(value)) out[key] = { count: value.length };
    else if (isRecord(value)) {
      const primitive = {};
      for (const [subKey, subValue] of Object.entries(value).slice(0, SUMMARY_FIELDS)) {
        if (typeof subValue === 'boolean' || Number.isFinite(subValue)) primitive[subKey] = subValue;
        else if (typeof subValue === 'string') primitive[subKey] = scrub(subValue);
      }
      out[key] = { keys: Object.keys(value).slice(0, SUMMARY_FIELDS), values: primitive };
    }
  }
  return out;
}

// 展示摘要确实丢键（顶层 32 键、嵌套 16 字段上限）时与“键名元数据非空”区分：
// 这是实际丢失，必须参与最终截断判定；未丢键的普通非空摘要不算省略。
function summaryDisplayLoss(stats) {
  const visible = Object.entries(isRecord(stats) ? stats : {})
    .filter(([key]) => !DROP_KEYS.has(key) && !key.startsWith('_'));
  let lost = Math.max(0, visible.length - LIMITS.statsKeys);
  for (const [, value] of visible) {
    if (isRecord(value)) lost += Math.max(0, Object.keys(value).length - SUMMARY_FIELDS);
  }
  return lost;
}

function summarizeDomain(domain) {
  if (!isRecord(domain)) return null;
  return {
    source: typeof domain.source === 'string' ? scrub(domain.source) : null,
    family: typeof domain.family === 'string' ? scrub(domain.family) : null,
    count: Number.isInteger(domain.count) && domain.count >= 0 ? domain.count : null,
    partNumberCount: Array.isArray(domain.partNumbers) ? domain.partNumbers.length : null,
    catalogPartCount: Number.isInteger(domain.catalogPartCount) && domain.catalogPartCount >= 0 ? domain.catalogPartCount : null,
    requested: Number.isInteger(domain.requested) && domain.requested >= 0 ? domain.requested : null,
    omittedByScope: Number.isInteger(domain.omittedByScope) && domain.omittedByScope >= 0 ? domain.omittedByScope : null,
    omittedByCap: Number.isInteger(domain.omittedByCap) && domain.omittedByCap >= 0 ? domain.omittedByCap : null,
    unknownCount: Array.isArray(domain.unknown) ? domain.unknown.length : null,
    unsupportedCount: Array.isArray(domain.unsupported) ? domain.unsupported.length : null,
    used: typeof domain.used === 'boolean' ? domain.used : null,
    exhaustive: typeof domain.exhaustive === 'boolean' ? domain.exhaustive : null,
  };
}

/**
 * A 的真实统计摘要与预算核验（可独立测试）。只读 stats 的安全字段，不透传原始对象。
 * 正式计数以 stats.trials.evaluated 为准，同时核对 stats.evaluated 别名、候选数、枚举 kept 与域统计。
 */
export function summarizeSolverStats(stats, { maxTrials = Infinity, hypothesisCount = null } = {}) {
  const errors = [];
  const seen = new Set();
  const blank = {
    budget: null, evaluated: 0, feasible: null, rejected: null, remaining: null,
    truncated: false, reasons: [], rejectedByCode: {}, domain: null, counts: {},
  };
  const fail = (code, msg) => {
    protocolError(errors, seen, 'solver', code, msg);
    return { ok: false, summary: blank, errors };
  };
  if (!isRecord(stats)) return fail('solver-stats-invalid', 'solver 未返回 stats 对象');
  const trials = isRecord(stats.trials) ? stats.trials : null;
  if (!trials) return fail('trial-stats-invalid', 'solver 缺少 stats.trials 正式计数');
  const int = (value) => (Number.isInteger(value) && value >= 0 ? value : null);
  const budget = int(trials.budget);
  const evaluated = int(trials.evaluated);
  const feasible = int(trials.feasible);
  const rejected = int(trials.rejected);
  const remaining = int(trials.remaining);
  if (budget === null || evaluated === null || feasible === null || rejected === null || remaining === null) {
    return fail('trial-stats-malformed', 'stats.trials 的 budget/evaluated/feasible/rejected/remaining 必须是非负整数');
  }
  if (Number.isFinite(maxTrials) && budget !== maxTrials) return fail('trial-budget-mismatch', 'stats.trials.budget 与请求 maxTrials 不一致');
  if (Number.isFinite(maxTrials) && evaluated > maxTrials) return fail('budget-exceeded', '正式试算次数超过请求预算');
  if (stats.evaluated !== undefined && stats.evaluated !== evaluated) return fail('trial-count-alias-mismatch', 'stats.evaluated 别名与 stats.trials.evaluated 不一致');
  if (!Number.isInteger(hypothesisCount) || feasible !== hypothesisCount) return fail('trial-hypothesis-mismatch', 'stats.trials.feasible 与候选数不一致');
  if (evaluated !== feasible + rejected) return fail('trial-count-mismatch', 'evaluated 必须等于 feasible + rejected');
  if (typeof trials.truncated !== 'boolean' || trials.truncated !== (remaining > 0)) {
    return fail('trial-truncation-mismatch', 'stats.trials.truncated 必须如实反映 remaining>0');
  }
  const enumeration = isRecord(stats.enumeration) ? stats.enumeration : null;
  if (enumeration) {
    const kept = int(enumeration.kept);
    if (kept === null || kept < evaluated) return fail('enumeration-count-mismatch', 'stats.enumeration.kept 必须覆盖已试算候选数');
    if (remaining !== Math.max(0, kept - evaluated)) return fail('enumeration-remaining-mismatch', 'stats.trials.remaining 与枚举 kept/evaluated 不一致');
  }
  const domain = isRecord(stats.domain) ? stats.domain : null;
  if (domain) {
    const count = int(domain.count);
    const scope = int(domain.omittedByScope);
    const cap = int(domain.omittedByCap);
    if (count === null || scope === null || cap === null || typeof domain.exhaustive !== 'boolean') {
      return fail('domain-stats-malformed', 'stats.domain 的计数/有界标记非法');
    }
    if (Array.isArray(domain.partNumbers) && domain.partNumbers.length !== count) {
      return fail('domain-count-mismatch', 'stats.domain.count 与件号域长度不一致');
    }
  }
  const rejectedByCode = {};
  for (const [key, value] of Object.entries(isRecord(trials.rejectedByCode) ? trials.rejectedByCode : {}).slice(0, 16)) {
    const n = int(value);
    if (n !== null && /^[\w-]+$/.test(key)) rejectedByCode[key] = n;
  }
  const reasons = (Array.isArray(stats.reasons) ? stats.reasons : [])
    .filter((row) => typeof row === 'string' && row.trim())
    .slice(0, LIMITS.reasons).map((row) => scrub(row));
  const domainSummary = summarizeDomain(domain);
  const domainOmitted = domainSummary
    ? (domainSummary.omittedByScope || 0) + (domainSummary.omittedByCap || 0) : 0;
  // A 明确声明 used:false 且没有实际省略时，exhaustive:false 只表示自动设计域未被本次调用使用，
  // 不能当作搜索截断；used 未声明、真实使用但非穷尽、或任何实际省略仍保守视为截断。
  const domainTruncated = domainSummary
    ? (domainSummary.used === false
      ? domainOmitted > 0
      : (domainSummary.used !== true || domainSummary.exhaustive !== true || domainOmitted > 0))
    : false;
  return {
    ok: true,
    errors,
    summary: {
      budget,
      evaluated,
      feasible,
      rejected,
      remaining,
      truncated: Boolean(stats.truncated === true || trials.truncated || domainTruncated),
      reasons,
      rejectedByCode,
      domain: domainSummary,
      counts: safeStatsSummary(enumeration),
    },
  };
}

/** 可直接测试的 API 参数校验：未支持参数显式拒绝，不允许静默丢弃。 */
export function checkOptions(model, photoSet, catalog, options) {
  const errors = [];
  const opts = isRecord(options) ? options : {};
  for (const key of Object.keys(opts)) {
    if (SUPPORTED_OPTIONS.has(key)) continue;
    const code = UNSUPPORTED_OPTION_CODES[key] || 'options-unsupported';
    const msg = key === 'fieldConstraints'
      ? '当前不支持字段锁：A 模块未提供可核验的字段锁接口，本命令显式拒绝而不静默丢弃'
      : `review-structure 不支持参数 ${key}`;
    errors.push({ code, msg });
  }
  if (!isRecord(model) || !Array.isArray(model.parts)) errors.push({ code: 'model-invalid', msg: 'model 必须是含 parts 数组的对象' });
  if (!isRecord(photoSet) || !Array.isArray(photoSet.photos)) errors.push({ code: 'photos-invalid', msg: 'photoSet 必须是含 photos 数组的对象' });
  if (!isRecord(catalog) || !isRecord(catalog.parts)) errors.push({ code: 'catalog-invalid', msg: 'catalog 必须含 parts 表' });
  if (typeof opts.dir !== 'string' || !opts.dir.trim()) errors.push({ code: 'dir-missing', msg: '必须提供照片根目录' });
  if (!HEX64.test(text(opts.modelSha256))) errors.push({ code: 'model-sha-invalid', msg: 'modelSha256 必须是模型文件字节的 SHA-256' });

  const maxTrials = opts.maxTrials === undefined ? 24 : opts.maxTrials;
  if (!Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > 100) {
    errors.push({ code: 'max-trials-invalid', msg: 'maxTrials 必须是 0..100 的整数' });
  }
  const mode = opts.mode === undefined ? 'auto' : opts.mode;
  if (typeof mode !== 'string' || !MODES.has(mode)) {
    errors.push({ code: 'mode-invalid', msg: 'mode 必须是 auto|add|remove|rebuild' });
  }
  const extendedRaw = opts.extended === undefined ? false : opts.extended;
  if (typeof extendedRaw !== 'boolean') {
    errors.push({ code: 'extended-invalid', msg: 'extended 必须是布尔值（true 启用扩展结构搜索与相机/颜色诊断）' });
  }
  let partNumbers = null;
  if (opts.partNumbers !== undefined && opts.partNumbers !== null) {
    if (!Array.isArray(opts.partNumbers) || opts.partNumbers.length < 1 || opts.partNumbers.length > LIMITS.partNumbers
      || opts.partNumbers.some((v) => typeof v !== 'string' || !SAFE_ID.test(v))) {
      errors.push({ code: 'part-numbers-invalid', msg: 'partNumbers 必须是 1..64 个合法件号字符串' });
    } else {
      partNumbers = [...new Set(opts.partNumbers)];
      for (const design of partNumbers) {
        if (!hasOwn(catalog?.parts, design)) {
          errors.push({ code: 'part-numbers-unknown', msg: '限定的新增件号不在目录中', partId: design });
        }
      }
    }
  }
  if (errors.length) return { errors, opts: null };
  return { errors, opts: { ...opts, maxTrials, mode, partNumbers, extended: extendedRaw === true } };
}

export function validateHints(hints, modelIds, errors, seen) {
  if (!isRecord(hints)) {
    protocolError(errors, seen, 'evidence', 'hints-invalid', '结构证据未返回 hints 对象');
    return null;
  }
  const ids = new Set(modelIds);
  let truncated = false;
  const anchors = Array.isArray(hints.anchors) ? hints.anchors : null;
  const removeIds = Array.isArray(hints.removeIds) ? hints.removeIds : null;
  const groups = Array.isArray(hints.groups) ? hints.groups : null;
  if (!anchors || !removeIds || !groups) {
    protocolError(errors, seen, 'evidence', 'hints-shape-invalid', 'hints 缺少 anchors/removeIds/groups 数组');
    return null;
  }
  const validAnchors = [];
  for (const anchor of anchors) {
    if (!isRecord(anchor) || typeof anchor.parentId !== 'string' || !ids.has(anchor.parentId)
      || !Number.isInteger(anchor.stud) || anchor.stud < 0
      || !Number.isInteger(anchor.support) || anchor.support < 0) {
      protocolError(errors, seen, 'evidence', 'anchor-malformed', 'hints.anchors 行必须含真实父件、凸点索引与支持数');
      return null;
    }
    if (validAnchors.length < LIMITS.hints) validAnchors.push({ parentId: anchor.parentId, stud: anchor.stud, support: anchor.support });
    else truncated = true;
  }
  const validRemoveIds = [];
  for (const id of removeIds) {
    if (typeof id !== 'string' || !ids.has(id)) {
      protocolError(errors, seen, 'evidence', 'remove-id-malformed', 'hints.removeIds 必须是模型中的实例编号');
      return null;
    }
    if (validRemoveIds.length < LIMITS.hints) validRemoveIds.push(id);
    else truncated = true;
  }
  const validGroups = [];
  for (const group of groups) {
    if (!Array.isArray(group) || group.length < 1 || group.length > 2
      || group.some((id) => typeof id !== 'string' || !ids.has(id))) {
      protocolError(errors, seen, 'evidence', 'group-malformed', 'hints.groups 必须是 1..2 个模型实例编号的数组');
      return null;
    }
    if (validGroups.length < LIMITS.hints) validGroups.push([...group]);
    else truncated = true;
  }
  return { hints: { anchors: validAnchors, removeIds: validRemoveIds, groups: validGroups }, truncated };
}

function isCompletePart(part, catalog, partNumbers) {
  if (!isRecord(part) || typeof part.id !== 'string' || !SAFE_ID.test(part.id)
    || typeof part.part !== 'string' || !hasOwn(catalog?.parts, part.part)
    || part.color === undefined || part.color === null
    || !['string', 'number'].includes(typeof part.color)) return false;
  if (partNumbers && !partNumbers.includes(part.part)) return false;
  const explicit = Array.isArray(part.at) && part.at.length === 3 && part.at.every((v) => Number.isFinite(v));
  const snapped = typeof part.on === 'string' && Number.isInteger(part.stud) && part.stud >= 0;
  return explicit || snapped;
}

/** 可独立测试的候选协议校验：kind/数量/ID/mode/partNumbers/预算全部严格核验。 */
export function validateHypotheses(list, {
  modelIds = [], catalog = { parts: {} }, mode = 'auto', partNumbers = null,
  maxTrials = Infinity, errors = [], seen = new Set(),
} = {}) {
  if (!Array.isArray(list)) {
    protocolError(errors, seen, 'solver', 'hypotheses-invalid', 'solver 未返回 hypotheses 数组');
    return { hypotheses: [], truncated: false };
  }
  if (list.length > maxTrials || list.length > LIMITS.hypotheses) {
    protocolError(errors, seen, 'solver', 'hypothesis-budget-exceeded', '候选数量超过请求预算或协议上限');
    return { hypotheses: [], truncated: false };
  }
  const ids = new Set(modelIds);
  const seenIds = new Set();
  const kept = [];
  for (const row of list) {
    if (!isRecord(row) || typeof row.id !== 'string' || !SAFE_ID.test(row.id)
      || !KINDS.has(row.kind) || !Array.isArray(row.removeIds) || !Array.isArray(row.addParts)
      || row.removeIds.some((id) => typeof id !== 'string' || !ids.has(id))) {
      protocolError(errors, seen, 'solver', 'hypothesis-malformed', '候选缺少合法 id/kind/removeIds/addParts');
      return { hypotheses: [], truncated: false };
    }
    if (seenIds.has(row.id)) {
      protocolError(errors, seen, 'solver', 'hypothesis-duplicate', '候选 id 重复');
      return { hypotheses: [], truncated: false };
    }
    seenIds.add(row.id);
    if (row.removeIds.length !== new Set(row.removeIds).size) {
      protocolError(errors, seen, 'solver', 'remove-id-duplicate', '候选 removeIds 不得重复');
      return { hypotheses: [], truncated: false };
    }
    if ((row.kind === 'add' && (row.removeIds.length !== 0 || row.addParts.length === 0))
      || (row.kind === 'remove' && (row.addParts.length !== 0 || row.removeIds.length === 0))
      || (row.kind === 'rebuild' && (row.addParts.length === 0 || row.removeIds.length === 0))) {
      protocolError(errors, seen, 'solver', 'hypothesis-kind-mismatch', '候选 kind 与增删数量不符');
      return { hypotheses: [], truncated: false };
    }
    if (mode !== 'auto' && row.kind !== mode) {
      protocolError(errors, seen, 'solver', 'hypothesis-mode-mismatch', '候选 kind 超出请求的 mode 范围');
      return { hypotheses: [], truncated: false };
    }
    const remainingIds = new Set([...ids].filter((id) => !row.removeIds.includes(id)));
    const partIds = new Set();
    for (const part of row.addParts) {
      if (!isCompletePart(part, catalog, partNumbers) || remainingIds.has(part.id) || partIds.has(part.id)) {
        protocolError(errors, seen, 'solver', 'hypothesis-part-malformed', '候选新增件必须完整、件号唯一且符合限定域');
        return { hypotheses: [], truncated: false };
      }
      partIds.add(part.id);
      rejectContradictions(part, 'solver', errors, seen);
    }
    if (errors.some((issue) => issue.stage === 'solver')) return { hypotheses: [], truncated: false };
    kept.push(row);
  }
  return { hypotheses: kept, truncated: false };
}

/** 可独立测试的排名协议校验：全覆盖、榜首一致、非负整数票与唯一建议门槛。 */
export function validateRanking(ranked, decision, bestId, reasons, hypotheses, {
  errors = [], seen = new Set(), truncated = false,
} = {}) {
  const ids = new Set((Array.isArray(hypotheses) ? hypotheses : []).map((row) => row?.id));
  if (!Array.isArray(ranked) || !DECISIONS.has(decision) || !Array.isArray(reasons)
    || (bestId !== null && (typeof bestId !== 'string' || !ids.has(bestId)))) {
    protocolError(errors, seen, 'ranking', 'ranking-invalid', '排名结果缺少合法 ranked/decision/bestId/reasons');
    return null;
  }
  const rankedIds = Array.isArray(ranked) ? ranked.map((row) => (isRecord(row) ? row.id : null)) : [];
  if (rankedIds.some((id) => typeof id !== 'string' || !ids.has(id))
    || new Set(rankedIds).size !== rankedIds.length || rankedIds.length > ids.size) {
    protocolError(errors, seen, 'ranking', 'ranking-coverage-missing', '排名含未知候选、重复 id 或超出候选域');
    return null;
  }
  const partial = rankedIds.length < ids.size;
  if (partial && !truncated) {
    protocolError(errors, seen, 'ranking', 'ranking-coverage-missing', '非截断情况下排名必须覆盖全部候选');
    return null;
  }
  if (decision === 'review-candidate') {
    if (partial || truncated) {
      protocolError(errors, seen, 'ranking', 'ranking-truncated-unique', '截断或部分排名不得给出唯一建议');
      return null;
    }
    if (!bestId || bestId !== rankedIds[0]) {
      protocolError(errors, seen, 'ranking', 'ranking-best-mismatch', '唯一建议必须等于排名榜首');
      return null;
    }
  } else if (bestId !== null) {
    protocolError(errors, seen, 'ranking', 'ranking-best-forbidden', '非 review-candidate 不得给出唯一建议');
    return null;
  }
  const kept = [];
  for (const row of ranked) {
    if (!isRecord(row) || !Number.isInteger(row.support) || row.support < 0
      || !Number.isInteger(row.regress) || row.regress < 0 || finiteOrNull(row.netPixels) === null) {
      protocolError(errors, seen, 'ranking', 'ranked-row-malformed', '排名票必须是非负整数且 netPixels 为有限数');
      return null;
    }
    kept.push(row);
  }
  if (decision === 'review-candidate') {
    const best = kept.find((row) => row.id === bestId);
    if (!best || best.support < 2 || best.regress !== 0 || !(best.netPixels > 0)) {
      protocolError(errors, seen, 'ranking', 'ranking-unique-threshold-unmet', '唯一建议须至少 2 支持、0 回退且正收益');
      return null;
    }
  }
  let reasonsTruncated = false;
  const cleanReasons = [];
  for (const row of reasons) {
    if (typeof row !== 'string' || !row.trim()) {
      protocolError(errors, seen, 'ranking', 'ranking-reason-malformed', '排名原因必须是非空字符串');
      return null;
    }
    if (cleanReasons.length < LIMITS.reasons) cleanReasons.push(scrub(row));
    else reasonsTruncated = true;
  }
  return {
    ranked: kept,
    decision,
    bestId,
    reasons: cleanReasons,
    truncated: reasonsTruncated || partial,
    partial,
  };
}

/**
 * 确定性诊断取样（可独立测试的协议辅助）。
 * 顺序固定为“排名序 → 输入序”：先按 rankStructure 的 ranked 顺序取已校验候选，再接未入排名者。
 * - camera：模块 maxHypotheses 超限会直接报错，因此必须在编排层先取样到上限以内；
 *   同时把排名行过滤为与诊断候选一致的 id，并在真实省略或原排名已截断时标 truncated。
 * - color：模块自身会按 maxHypotheses 截断，本层把排名靠前的候选排到前面并如实披露应省略数。
 * 任一上限非法（非正整数）时返回 null，调用方按协议错误失败关闭。
 */
export function planDiagnosticInputs(hypotheses, ranking, { cameraLimit, colorLimit } = {}) {
  const camLimit = Number.isInteger(cameraLimit) && cameraLimit > 0 ? cameraLimit : null;
  const colLimit = Number.isInteger(colorLimit) && colorLimit > 0 ? colorLimit : null;
  if (camLimit === null || colLimit === null) return null;
  const list = Array.isArray(hypotheses) ? hypotheses : [];
  const byId = new Map();
  for (const row of list) {
    if (isRecord(row) && typeof row.id === 'string' && !byId.has(row.id)) byId.set(row.id, row);
  }
  const rankedRows = isRecord(ranking) && Array.isArray(ranking.ranked) ? ranking.ranked : [];
  const ordered = [];
  const seen = new Set();
  for (const row of rankedRows) {
    const id = isRecord(row) ? row.id : null;
    if (typeof id !== 'string' || seen.has(id) || !byId.has(id)) continue;
    seen.add(id);
    ordered.push(byId.get(id));
  }
  for (const row of list) {
    if (!isRecord(row) || typeof row.id !== 'string' || seen.has(row.id)) continue;
    seen.add(row.id);
    ordered.push(row);
  }
  const total = ordered.length;
  const cameraHypotheses = ordered.slice(0, camLimit);
  const cameraOmitted = total - cameraHypotheses.length;
  const sampleIds = new Set(cameraHypotheses.map((row) => row.id));
  let cameraRanking = null;
  if (isRecord(ranking)) {
    const rawTruncated = ranking.truncated === true || (isRecord(ranking.stats) && ranking.stats.truncated === true);
    const truncated = rawTruncated || cameraOmitted > 0;
    cameraRanking = {
      ranked: rankedRows.filter((row) => isRecord(row) && sampleIds.has(row.id)),
      ...(typeof ranking.decision === 'string' ? { decision: ranking.decision } : {}),
      bestId: typeof ranking.bestId === 'string' && sampleIds.has(ranking.bestId) ? ranking.bestId : null,
      truncated,
      stats: { truncated },
    };
  }
  return {
    total,
    ordered,
    limits: { camera: camLimit, color: colLimit },
    camera: {
      hypotheses: cameraHypotheses,
      ranking: cameraRanking,
      received: cameraHypotheses.length,
      omitted: cameraOmitted,
    },
    color: {
      hypotheses: ordered,
      ranking: isRecord(ranking) ? ranking : null,
      received: total,
      omittedByCap: Math.max(0, total - colLimit),
    },
  };
}

/**
 * 诊断阶段的紧凑安全摘要（可独立测试）。
 * truncated 只反映真实证据截断（模块 stats 的结构化截断标记或编排层真实省略），
 * coverageLimited 只作展示覆盖披露，不被当作截断；不把展示键名清单当省略。
 */
export function summarizeDiagnosticStage(stage, result, { omitted = 0 } = {}) {
  const stats = isRecord(result?.stats) ? result.stats : {};
  const count = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
  const rows = (v) => (Array.isArray(v) ? v.length : 0);
  const positive = (v) => Number.isFinite(v) && v > 0;
  const safeOmitted = Number.isInteger(omitted) && omitted > 0 ? omitted : 0;
  // 只采信模块的正式 truncated 布尔与显式省略/截断计数；不做全键名模糊匹配：
  // 例如颜色模块的 ranking.truncatedKnown=true 只表示排名已披露截断状态（不是截断）。
  const realTruncated = stage === 'camera'
    ? Boolean(stats.truncated === true || safeOmitted > 0
      || positive(stats.hypothesisCounts?.skippedAtCap)
      || stats.hypothesisCounts?.candidateProjectionLimited === true
      || positive(stats.viewCounts?.robustnessSkippedAtCap)
      || stats.rankingInfo?.truncated === true || stats.rankingInfo?.partial === true)
    : (stage === 'color'
      ? Boolean(stats.truncated === true || safeOmitted > 0
        || positive(stats.omittedByBudget) || positive(stats.budgetFailures)
        || stats.ranking?.truncated === true)
      : safeOmitted > 0);
  if (stage === 'camera') {
    return {
      ok: result?.ok === true,
      errors: rows(result?.errors),
      warnings: rows(result?.warnings),
      truncated: realTruncated,
      coverageLimited: stats.coverageLimited === true,
      engine: typeof stats.engine === 'string' ? scrub(stats.engine) : null,
      views: rows(result?.views),
      retakes: rows(result?.retakes),
      hypothesesReceived: count(stats.hypothesisCounts?.received),
      hypothesesValidated: count(stats.hypothesisCounts?.validated),
      candidatesAttempted: count(stats.hypothesisCounts?.attemptedForViews),
      candidatesSkippedAtCap: count(stats.hypothesisCounts?.skippedAtCap),
      samplingOmitted: safeOmitted,
      rankingTruncated: stats.rankingInfo?.truncated === true,
    };
  }
  if (stage === 'color') {
    return {
      ok: result?.ok === true,
      errors: rows(result?.errors),
      warnings: rows(result?.warnings),
      truncated: realTruncated,
      estimates: rows(result?.estimates),
      estimatesReported: count(stats.estimatesReported),
      estimatesAbstained: count(stats.estimatesAbstained),
      hypothesesReceived: count(stats.hypothesesReceived),
      hypothesesEvaluated: count(stats.hypothesesEvaluated),
      partsEvaluated: count(stats.partsEvaluated),
      omittedByBudget: count(stats.omittedByBudget),
      budgetFailures: count(stats.budgetFailures),
      rankingGatedCandidates: count(stats.rankingGatedCandidates),
      rankingTruncated: stats.ranking?.truncated === true,
      viewsEvaluated: count(stats.viewsEvaluated),
    };
  }
  return null;
}

/**
 * 只读结构复核编排。新鲜现场只加载一次；缺模块、协议畸形或上游错误立即失败关闭。
 * @param {object} model 模型（只读）
 * @param {object} photoSet 照片清单（只读）
 * @param {object} catalog CLI 合并后的零件目录（只读）
 * @param {object} options dir/modelSha256/maxTrials/mode/partNumbers/extended（其余参数显式拒绝）
 */
export async function reviewStructure(model, photoSet, catalog, options = {}) {
  const checked = checkOptions(model, photoSet, catalog, options);
  const errors = [];
  const warnings = [];
  const errorSeen = new Set();
  const warningSeen = new Set();
  const freshSeen = new Set();
  const sanitizeBudget = { nodes: 0, truncated: 0 };
  const opts = checked.opts || {};
  const extended = opts.extended === true;
  const sha = HEX64.test(text(opts.modelSha256)) ? text(opts.modelSha256).toLowerCase() : null;
  let truncatedFlag = false;
  const modelIds = (Array.isArray(model?.parts) ? model.parts : [])
    .filter((part) => isRecord(part) && typeof part.id === 'string' && part.id.trim())
    .map((part) => part.id);

  const report = {
    format: REVIEW_STRUCTURE_FORMAT,
    ok: false,
    modelSha256: sha,
    errors,
    warnings,
    stats: {
      reviewBudget: 0,
      trialBudget: Number.isInteger(opts.maxTrials) ? opts.maxTrials : null,
      budgetNote: '新鲜复核固定 maxTrials=0 只取候选与锁定；本命令的试换预算由 maxTrials 控制。',
      inputs: {
        mode: typeof opts.mode === 'string' ? opts.mode : 'auto',
        partNumbers: Array.isArray(opts.partNumbers)
          ? { provided: true, values: [...opts.partNumbers], disclosedScope: 'explicit-part-numbers' }
          : { provided: false, values: null, disclosedScope: 'automatic-catalog-domain' },
      },
      contexts: 0,
      stages: {},
      repeatedIssues: 0,
      truncated: false,
    },
    hints: { anchors: [], removeIds: [], groups: [] },
    hypotheses: [],
    ranking: { ranked: [], decision: 'insufficient', bestId: null, reasons: [] },
    limitations: [...LIMITATIONS],
    applied: 0,
    identityAccepted: false,
  };
  // Phase 46 E：默认路径不新增任何字段（保持旧字节）；extended:true 才追加诊断字段与披露。
  if (extended) {
    report.camera = null;
    report.colorEvidence = null;
    report.stats.inputs.extended = true;
    report.limitations = [...LIMITATIONS, ...EXTENDED_LIMITATIONS];
  }

  const markTruncated = (value) => {
    if (scanTruncated(value)) truncatedFlag = true;
  };
  const finalize = (ok) => {
    report.stats.truncated = Boolean(
      truncatedFlag || scanTruncated(report.stats) || hasTruncationIssue(report.warnings) || sanitizeBudget.truncated > 0,
    );
    report.errors = errors.slice(0, LIMITS.issues);
    report.warnings = warnings.slice(0, LIMITS.issues);
    report.ok = ok === true && report.errors.length === 0;
    if (report.errors.length || report.stats.truncated) {
      report.ranking.bestId = null;
      if (report.errors.length) {
        report.ranking.decision = 'insufficient';
        clearUniqueReason(report.ranking.reasons);
      } else {
        if (report.ranking.decision === 'review-candidate') report.ranking.decision = 'ambiguous';
        if (report.stats.truncated) addAbstainReason(report.ranking.reasons, 'truncated-evidence');
        else clearUniqueReason(report.ranking.reasons);
      }
    }
    report.applied = 0;
    report.identityAccepted = false;
    return report;
  };
  const stop = () => finalize(false);

  // Phase 46 E：扩展诊断（相机/颜色）只做提示；模块只在这里按需动态导入，默认路径不依赖它们。
  let diagnosticModules;
  const loadDiagnosticModules = async () => {
    if (diagnosticModules !== undefined) return diagnosticModules;
    const loaded = {};
    for (const [name, file, exportName, limitsName] of DIAGNOSTIC_MODULES) {
      let ns;
      try {
        ns = await import(new URL(file, import.meta.url).href);
      } catch {
        protocolError(errors, errorSeen, 'modules', 'module-unavailable', `${name} 组件不可用：${file}`);
        diagnosticModules = null;
        return null;
      }
      if (typeof ns?.[exportName] !== 'function') {
        protocolError(errors, errorSeen, 'modules', 'module-missing-export', `${file} 未导出 ${exportName}`);
        diagnosticModules = null;
        return null;
      }
      const cap = Number.isInteger(ns?.[limitsName]?.maxHypotheses) && ns[limitsName].maxHypotheses > 0
        ? ns[limitsName].maxHypotheses : null;
      if (cap === null) {
        protocolError(errors, errorSeen, 'modules', 'module-limits-invalid', `${name} 组件未导出合法 ${limitsName}.maxHypotheses`);
        diagnosticModules = null;
        return null;
      }
      loaded[name] = { fn: ns[exportName], cap };
    }
    diagnosticModules = loaded;
    return diagnosticModules;
  };

  // 运行相机/颜色诊断：复用同一次新鲜现场；无候选时如实传 [] 与 ranking=null。
  // 诊断协议失败 -> errors（失败关闭，但仍保留已算出的结构结果与完整排名）；诊断截断 -> truncatedFlag。
  const attachDiagnostics = async (reason, rawHypotheses, rawRanking) => {
    const mods = await loadDiagnosticModules();
    if (!mods) return false;
    const plan = planDiagnosticInputs(rawHypotheses, rawRanking, {
      cameraLimit: mods.camera.cap,
      colorLimit: mods.color.cap,
    });
    if (!plan) {
      protocolError(errors, errorSeen, 'modules', 'diagnostic-limits-invalid', '诊断上限不可用，无法按模块承载范围取样');
      return false;
    }
    let cameraResult = null;
    try {
      cameraResult = mods.camera.fn(model, catalog, fresh.contexts, plan.camera.hypotheses, plan.camera.ranking);
    } catch {
      protocolError(errors, errorSeen, 'camera', 'camera-stage-failed', '相机诊断阶段执行失败（内部错误已阻止继续）');
    }
    const cameraCheck = cameraResult !== null
      ? validateStageEnvelope(cameraResult, 'camera', { errors, warnings, errorSeen, warningSeen }) : null;
    let colorResult = null;
    try {
      colorResult = mods.color.fn(model, catalog, fresh.contexts, plan.color.hypotheses, plan.color.ranking);
    } catch {
      protocolError(errors, errorSeen, 'color', 'color-stage-failed', '颜色诊断阶段执行失败（内部错误已阻止继续）');
    }
    const colorCheck = colorResult !== null
      ? validateStageEnvelope(colorResult, 'color', { errors, warnings, errorSeen, warningSeen }) : null;
    const cameraSummary = cameraCheck ? summarizeDiagnosticStage('camera', cameraResult, { omitted: plan.camera.omitted }) : null;
    const colorSummary = colorCheck ? summarizeDiagnosticStage('color', colorResult) : null;
    if (cameraCheck?.ok) {
      report.camera = cloneJson(cameraResult);
      if (report.camera === null) protocolError(errors, errorSeen, 'camera', 'diagnostic-serialization-failed', '相机诊断输出无法序列化为纯 JSON');
    }
    if (colorCheck?.ok) {
      report.colorEvidence = cloneJson(colorResult);
      if (report.colorEvidence === null) protocolError(errors, errorSeen, 'color', 'diagnostic-serialization-failed', '颜色诊断输出无法序列化为纯 JSON');
    }
    if (cameraSummary) report.stats.stages.camera = cameraSummary;
    if (colorSummary) report.stats.stages.color = colorSummary;
    const diagnosticTruncated = Boolean(
      (cameraSummary && cameraSummary.truncated) || (colorSummary && colorSummary.truncated)
      || plan.camera.omitted > 0 || plan.color.omittedByCap > 0,
    );
    report.stats.diagnostics = {
      enabled: true,
      reason,
      candidateOrder: 'ranked-then-input',
      hypothesesTotal: plan.total,
      cameraLimit: plan.limits.camera,
      colorLimit: plan.limits.color,
      cameraReceived: plan.camera.received,
      cameraOmitted: plan.camera.omitted,
      colorReceived: plan.color.received,
      colorOmittedByCap: plan.color.omittedByCap,
      truncated: diagnosticTruncated,
      coverageLimited: cameraSummary?.coverageLimited === true,
    };
    if (diagnosticTruncated) truncatedFlag = true;
    return errors.length === 0;
  };

  for (const issue of checked.errors) addIssues(errors, errorSeen, [issue], 'options');
  if (checked.errors.length) return stop();

  let fresh;
  try {
    fresh = await loadFreshCorrectionContext(model, photoSet, catalog, {
      dir: opts.dir,
      modelSha256: sha,
    }, { errors, warnings, seen: freshSeen, stats: report.stats, views: [] });
  } catch {
    protocolError(errors, errorSeen, 'context', 'fresh-context-failed', '新鲜现场加载阶段执行失败（内部错误已阻止继续）');
    return stop();
  }
  if (!fresh || errors.length) return stop();
  report.modelSha256 = HEX64.test(text(fresh.sha)) ? text(fresh.sha).toLowerCase() : sha;
  report.stats.contexts = Array.isArray(fresh.contexts) ? fresh.contexts.length : 0;
  report.stats.stages.context = {
    ok: true,
    contexts: report.stats.contexts,
    views: Array.isArray(fresh.views) ? fresh.views.length : 0,
    reviewOk: fresh.review?.ok === true,
    locationsOk: fresh.locations?.ok === true,
  };
  markTruncated(fresh.review?.stats);
  markTruncated(fresh.locations?.stats);
  if (hasTruncationIssue(fresh.review?.warnings) || hasTruncationIssue(fresh.locations?.warnings)) truncatedFlag = true;
  if (!report.stats.contexts) {
    protocolError(errors, errorSeen, 'context', 'contexts-empty', '没有可用于结构比对的已登记视角');
    return stop();
  }
  if (opts.maxTrials === 0) {
    report.stats.stages.solver = { skipped: true, reason: 'zero-budget', hypotheses: 0, evaluated: 0, truncated: false };
    report.ranking.reasons = ['zero-budget'];
    if (extended && !(await attachDiagnostics('zero-budget', [], null))) return stop();
    report.stats.truncated = truncatedFlag;
    return finalize(true);
  }

  const modules = await loadModules([
    ['evidence', '../photos/structure-evidence.js', 'locateStructure'],
    ['ranking', '../photos/structure-evidence.js', 'rankStructure'],
    ['solver', './structure-search.js', 'solveStructure'],
  ], errors, errorSeen);
  if (!modules) return stop();

  let located;
  try {
    located = modules.evidence(model, catalog, fresh.contexts, {});
  } catch {
    protocolError(errors, errorSeen, 'evidence', 'evidence-stage-failed', '结构证据阶段执行失败');
    return stop();
  }
  const evidenceCheck = validateStageEnvelope(located, 'evidence', { errors, warnings, errorSeen, warningSeen });
  if (!evidenceCheck.ok) return stop();
  const evidenceDisplayLoss = summaryDisplayLoss(evidenceCheck.stats) > 0;
  if (evidenceCheck.truncated || evidenceDisplayLoss) truncatedFlag = true;
  report.stats.stages.evidence = {
    ...safeStatsSummary(evidenceCheck.stats),
    truncated: evidenceCheck.truncated || evidenceDisplayLoss,
    anchors: Array.isArray(located.hints?.anchors) ? located.hints.anchors.length : 0,
    removeIds: Array.isArray(located.hints?.removeIds) ? located.hints.removeIds.length : 0,
    groups: Array.isArray(located.hints?.groups) ? located.hints.groups.length : 0,
  };
  const checkedHints = validateHints(located.hints, modelIds, errors, errorSeen);
  if (!checkedHints) return stop();
  if (checkedHints.truncated) truncatedFlag = true;
  report.hints = cleaned(checkedHints.hints, sanitizeBudget);
  const hasEvidence = report.hints.anchors.length > 0 || report.hints.removeIds.length > 0 || report.hints.groups.length > 0;
  if (!hasEvidence) {
    report.stats.stages.solver = { skipped: true, reason: 'no-structure-evidence', hypotheses: 0, evaluated: 0, truncated: false };
    report.ranking.reasons = ['no-structure-evidence'];
    if (extended && !(await attachDiagnostics('no-structure-evidence', [], null))) return stop();
    return finalize(true);
  }

  let solved;
  try {
    solved = modules.solver(model, catalog, {
      review: fresh.review,
      hints: checkedHints.hints,
      maxTrials: opts.maxTrials,
      mode: opts.mode,
      modelSha256: sha,
      ...(opts.partNumbers ? { partNumbers: opts.partNumbers } : {}),
      ...(extended ? { extended: true, contexts: fresh.contexts } : {}),
    });
  } catch {
    protocolError(errors, errorSeen, 'solver', 'solver-stage-failed', '结构候选求解阶段执行失败');
    return stop();
  }
  const solverCheck = validateStageEnvelope(solved, 'solver', { errors, warnings, errorSeen, warningSeen });
  if (!solverCheck.ok) return stop();
  const solverDisplayLoss = summaryDisplayLoss(solved.stats) > 0;
  if (solverCheck.truncated || solverDisplayLoss) truncatedFlag = true;
  const solverSummary = summarizeSolverStats(solved.stats, {
    maxTrials: opts.maxTrials,
    hypothesisCount: Array.isArray(solved.hypotheses) ? solved.hypotheses.length : 0,
  });
  for (const issue of solverSummary.errors) addIssues(errors, errorSeen, [issue], 'solver');
  if (!solverSummary.ok) return stop();
  if (solverSummary.summary.truncated) truncatedFlag = true;
  report.stats.stages.solver = {
    ...safeStatsSummary(solved.stats),
    ...solverSummary.summary,
    truncated: solverSummary.summary.truncated || solverDisplayLoss,
    hypotheses: Array.isArray(solved.hypotheses) ? solved.hypotheses.length : 0,
  };
  const checkedHypotheses = validateHypotheses(solved.hypotheses, {
    modelIds, catalog, mode: opts.mode, partNumbers: opts.partNumbers,
    maxTrials: opts.maxTrials, errors, seen: errorSeen,
  });
  if (errors.length) return stop();
  report.hypotheses = cleaned(checkedHypotheses.hypotheses, sanitizeBudget);
  if (!checkedHypotheses.hypotheses.length) {
    report.ranking = {
      ranked: [],
      decision: 'insufficient',
      bestId: null,
      reasons: truncatedFlag ? ['no-hypotheses', 'truncated-evidence'] : ['no-hypotheses'],
    };
    report.stats.stages.ranking = { skipped: true, reason: 'no-hypotheses', ranked: 0, truncated: truncatedFlag };
    if (extended && !(await attachDiagnostics('no-hypotheses', [], null))) return stop();
    return finalize(true);
  }

  let ranked;
  try {
    ranked = modules.ranking(model, catalog, fresh.contexts, checkedHypotheses.hypotheses, { truncated: truncatedFlag });
  } catch {
    protocolError(errors, errorSeen, 'ranking', 'ranking-stage-failed', '结构排名阶段执行失败');
    return stop();
  }
  const rankingCheck = validateStageEnvelope(ranked, 'ranking', { errors, warnings, errorSeen, warningSeen });
  if (!rankingCheck.ok) return stop();
  const rankingDisplayLoss = summaryDisplayLoss(rankingCheck.stats) > 0;
  if (rankingCheck.truncated || rankingDisplayLoss) truncatedFlag = true;
  report.stats.stages.ranking = {
    ...safeStatsSummary(rankingCheck.stats),
    truncated: rankingCheck.truncated || rankingDisplayLoss,
    ranked: Array.isArray(ranked.ranked) ? ranked.ranked.length : 0,
    total: checkedHypotheses.hypotheses.length,
    decision: typeof ranked.decision === 'string' ? ranked.decision : null,
  };
  const rankingTruncated = truncatedFlag || rankingCheck.truncated;
  const checkedRanking = validateRanking(ranked.ranked, ranked.decision, ranked.bestId, ranked.reasons, checkedHypotheses.hypotheses, {
    errors, seen: errorSeen, truncated: rankingTruncated,
  });
  if (!checkedRanking) return stop();
  if (checkedRanking.truncated) truncatedFlag = true;
  report.ranking = {
    ranked: cleaned(checkedRanking.ranked, sanitizeBudget),
    decision: checkedRanking.decision,
    bestId: checkedRanking.bestId,
    reasons: cleaned(checkedRanking.reasons, sanitizeBudget),
  };
  if (checkedRanking.partial) {
    report.ranking.decision = 'ambiguous';
    report.ranking.bestId = null;
    addAbstainReason(report.ranking.reasons, 'ranking-partial');
  }
  if (extended && !(await attachDiagnostics('evaluated', checkedHypotheses.hypotheses, ranked))) return stop();
  if (truncatedFlag) {
    report.ranking.bestId = null;
    if (report.ranking.decision === 'review-candidate') report.ranking.decision = 'ambiguous';
    addAbstainReason(report.ranking.reasons, 'truncated-evidence');
  }
  return finalize(true);
}

export default reviewStructure;
