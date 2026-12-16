/**
 * 只读整机零件组纠错建议编排。
 *
 * 输入永远是新鲜运行：复核（零预算）→ 定位（原始帧只登记一次）→ 组诊断 → 组试换 →
 * 组轮廓证据 → 排名。任何阶段缺失、报错或结果形状不合法都立即失败关闭，不拼接旧报告，
 * 不承认任何身份，不写盘、不改模型。
 */
import { loadFreshCorrectionContext, loadModules } from './suggest-corrections.js';
import {
  hasFieldOption, loadFieldModules, parseFieldScope, physicalFieldOptions,
  verifyPhysicalFieldGuard, buildScopedFieldAudit, fieldAbstentionWarnings, FIELD_LIMITATION,
} from './field-report.js';

const FORMAT = 'brickkit-group-corrections/1';
export const HEX64 = /^[0-9a-fA-F]{64}$/;
const ABS_PATH = /[A-Za-z]:[\\/][^\s"'<>，。；：、]+|(?<![\w.])\/[^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/g;
export const LIMITS = Object.freeze({
  issues: 32, text: 240, actionText: 2048, depth: 14, nodes: 200000,
});
const DROP_KEYS = new Set([
  'owners', 'ids', 'rgba', 'mask', 'maskSource', 'file', 'path', 'dir', 'maskDir', 'photoFile',
  'buffer', 'raw', 'bytes', 'model', 'patch', 'edits', 'snapshot', 'contexts',
  'frames', 'registration', 'timestamp', 'time', 'date', 'startedAt', 'finishedAt',
  'durationMs', '_conflictKeys',
]);
const BAD_KEY = /(?:^|_)(?:path|dir|file|buffer|raw|bytes|timestamp|time|date|snapshot|image|mask)(?:$|_)/i;
const POSE_KEYS = new Set(['part', 'at', 'rot', 'up', 'snot', 'rootAt', 'snap']);
const SNAP_KEYS = new Set(['on', 'stud', 'receptor', 'under', 'rot', 'up', 'along']);
const UP = new Set(['+x', '-x', '+y', '-y', '+z', '-z']);
const ROTATIONS = new Set([0, 90, 180, 270]);
export const GROUPS = new Set(['module', 'subassembly', 'branch']);
export const GROUP_PREFIX = { module: 'module:', subassembly: 'subassembly:', branch: 'branch:' };
export const TRIAL_KINDS = new Set(['move', 'rotate', 'combined']);
export const TRIAL_STATUSES = new Set(['feasible', 'rejected', 'unverified']);
export const DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'locked', 'keep']);
export const VERDICTS = new Set(['improved', 'regressed', 'inconclusive']);
export const VIEW_VERDICTS = new Set(['support', 'regression', 'neutral', 'unusable']);
const LIMITATIONS = Object.freeze([
  '本命令只生成供人工复核的整机零件组建议，不会自动改模、不确认零件身份，也不改变已有校验结论。',
  '所有复核、定位、试换和轮廓证据都本次重新计算；不接受预先导出的中间报告。',
  '只有至少两个独立朝向的已登记视角支持、且没有任何视角明显退化时，才可能出现复核候选。',
  '轮廓证据是几何投影假设，颜色一致不构成证据；零件身份始终未确认。',
  '试换预算是上限，实际执行次数以统计中的 evaluated 为准；预算为零时如实返回空建议。',
  '跳过或无法登记的视角只计数、不参与比对；受用户锁定或结构保护的组不会被推荐。',
]);

export const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const text = (v) => (typeof v === 'string' ? v : '');
export const finiteOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const intOrNull = (v) => (Number.isInteger(v) ? v : null);
export const scrubText = (v, max) => text(v).slice(0, max).replace(ABS_PATH, '<path>');
export const scrub = (v) => scrubText(v, LIMITS.text);
export const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
export const sameSet = (a, b) => a.length === b.length && a.every((v) => b.includes(v));

export function cleanId(value) {
  const s = text(value).trim();
  return s && s.length <= 160 && !/[\u0000-\u001f\u007f]/.test(s) ? s : null;
}

function modelParts(model) {
  return (Array.isArray(model?.parts) ? model.parts : []).filter(isRecord);
}

function modelIds(model) {
  return modelParts(model).map((p) => cleanId(p.id)).filter(Boolean);
}

function textList(value) {
  return (Array.isArray(value) ? value : []).map((v) => scrub(v)).filter(Boolean);
}

export function compactIssue(row, stage, extraKeys = []) {
  const out = {
    code: scrub(row?.code) || 'issue',
    msg: scrub(row?.msg) || scrub(row?.error) || '阶段诊断',
  };
  if (stage) out.stage = stage;
  for (const key of ['groupId', 'partId', 'trialId', 'photoId', ...extraKeys]) {
    const value = cleanId(row?.[key]);
    if (value) out[key] = scrub(value);
  }
  return out;
}

function issueKey(row, extraKeys = []) {
  const fields = [row.code, row.msg, row.groupId || '', row.partId || '', row.trialId || '', row.photoId || '', row.stage || ''];
  if (extraKeys.length) fields.push(...extraKeys.map((k) => row[k] || ''));
  return JSON.stringify(fields);
}

class Stop extends Error {}

export { Stop };

export function makeSink(stats, errors, warnings, seen, views, extraIssueKeys = []) {
  const truncatedIssues = { count: 0 };
  const add = (target, rows, stage) => {
    let repeated = 0;
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!isRecord(row) && typeof row !== 'string') { repeated += 1; continue; }
      const clean = compactIssue(isRecord(row) ? row : { msg: row }, stage, extraIssueKeys);
      const key = issueKey(clean, extraIssueKeys);
      if (seen.has(key)) { repeated += 1; continue; }
      seen.add(key);
      if (target.length < LIMITS.issues) target.push(clean);
      else { repeated += 1; truncatedIssues.count += 1; }
    }
    return repeated;
  };
  const repeat = (rows, stage) => {
    stats.repeatedIssues += add(warnings, rows, stage);
  };
  const fail = (code, msg, stage, extra = {}) => {
    add(errors, [{ code, msg, ...extra }], stage);
    throw new Stop();
  };
  const checkStage = (row, code, stage) => {
    if (!isRecord(row) || !Array.isArray(row.errors)) {
      fail(code, `${stage} 阶段未返回合法结果`, stage);
    }
    add(errors, row.errors, stage);
    repeat(row.warnings, stage);
    if (row.ok !== true || row.errors.length) {
      const first = isRecord(row.errors[0]) ? row.errors[0] : null;
      fail(cleanId(first?.code) || code, scrub(first?.msg) || `${stage} 阶段未通过`, stage);
    }
  };
  return { add, repeat, fail, checkStage, truncatedIssues, errors, warnings, seen, stats, views };
}

// 输出净化：剔除缓冲、路径、时间戳与模型副本；节点/缓冲超限直接失败，不静默截断。
export function sanitize(value, depth, budget) {
  if (depth > LIMITS.depth || value === null || value === undefined) return null;
  budget.nodes += 1;
  if (budget.nodes > LIMITS.nodes) { budget.truncated += 1; return null; }
  if (typeof value === 'string') return scrub(value);
  if (typeof value === 'number') return finiteOrNull(value);
  if (typeof value === 'boolean') return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) { budget.buffers += 1; return null; }
  if (Array.isArray(value)) return value.map((item) => sanitize(item, depth + 1, budget));
  if (isRecord(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (DROP_KEYS.has(key) || key.startsWith('_') || BAD_KEY.test(key)) { budget.droppedKeys += 1; continue; }
      out[key] = sanitize(item, depth + 1, budget);
    }
    return out;
  }
  return null;
}

export function forceIdentity(value) {
  if (Array.isArray(value)) { for (const item of value) forceIdentity(item); return; }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'identityAccepted') value[key] = false;
    else forceIdentity(item);
  }
}

export function cleanAll(rows, budget, label) {
  return rows.map((row) => {
    const clean = sanitize(row, 0, budget);
    // 动作说明可以包含完整的可操作指引与照片编号；保持有界且不静默截断。
    if (label === 'actions' && isRecord(row) && isRecord(clean) && typeof row.msg === 'string') {
      clean.msg = scrubText(row.msg, LIMITS.actionText);
    }
    return clean;
  });
}

export function optionsCheck(model, photoSet, catalog, options) {
  const errors = [];
  const opts = isRecord(options) ? options : {};
  if (!isRecord(model) || !Array.isArray(model.parts)) errors.push({ code: 'model-invalid', msg: 'model 必须是含 parts 数组的对象' });
  if (!isRecord(photoSet) || !Array.isArray(photoSet.photos)) errors.push({ code: 'photos-invalid', msg: 'photoSet 必须是含 photos 数组的对象' });
  if (!isRecord(catalog) || !isRecord(catalog.parts)) errors.push({ code: 'catalog-invalid', msg: 'catalog 必须含 parts 表' });
  if (typeof opts.dir !== 'string' || !opts.dir.trim()) errors.push({ code: 'dir-missing', msg: '必须提供照片根目录' });
  if (opts.maskDir !== undefined && (typeof opts.maskDir !== 'string' || !opts.maskDir.trim())) errors.push({ code: 'mask-dir-invalid', msg: '掩膜根目录必须是非空路径' });
  if (!HEX64.test(text(opts.modelSha256))) errors.push({ code: 'model-sha-invalid', msg: 'modelSha256 必须是模型文件字节的 SHA-256' });
  if (opts.observations !== undefined && opts.observations !== null && !isRecord(opts.observations)) {
    errors.push({ code: 'observations-invalid', msg: '观察清单必须是 JSON 对象' });
  }
  if (opts.regions !== undefined && opts.regions !== null && !Array.isArray(opts.regions)) {
    errors.push({ code: 'regions-invalid', msg: '局部色块必须是 JSON 数组' });
  }
  if (opts.groupId !== undefined && !cleanId(opts.groupId)) errors.push({ code: 'group-id-invalid', msg: '组编号必须是非空标识' });
  const maxTrials = opts.maxTrials === undefined ? 24 : opts.maxTrials;
  if (!Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > 100) {
    errors.push({ code: 'max-trials-invalid', msg: 'maxTrials 必须是 0..100 的整数' });
  }
  return { errors, opts: { ...opts, maxTrials }, maxTrials };
}

export function poseValue(part, value, field, sink, stage) {
  if (!isRecord(value)) sink.fail('pose-invalid', `${field} 必须是完整几何姿态`, stage);
  if (value.part !== part.part) sink.fail('pose-part-mismatch', `${field} 零件号与模型实例不一致`, stage);
  if (!Array.isArray(value.at) || value.at.length !== 3 || value.at.some((n) => finiteOrNull(n) === null)) {
    sink.fail('pose-at-invalid', `${field} 位置必须是三个有限数值`, stage);
  }
  if (!ROTATIONS.has(value.rot) || !UP.has(value.up)) sink.fail('pose-orientation-invalid', `${field} 朝向或转向不合法`, stage);
  if (value.snot !== undefined && finiteOrNull(value.snot) === null) sink.fail('pose-snot-invalid', `${field} snot 必须是有限数值`, stage);
  if (value.rootAt !== undefined && (!Array.isArray(value.rootAt) || value.rootAt.length !== 3 || value.rootAt.some((n) => finiteOrNull(n) === null))) {
    sink.fail('pose-root-invalid', `${field} rootAt 必须是三个有限数值`, stage);
  }
  if (value.snap !== undefined) {
    const s = value.snap;
    if (!isRecord(s) || !cleanId(s.on)) sink.fail('pose-snap-invalid', `${field} 扣合声明不合法`, stage);
    for (const key of Object.keys(s)) {
      if (!SNAP_KEYS.has(key)) sink.fail('pose-snap-extra-field', `${field} 扣合声明含非几何字段 ${key}`, stage);
    }
    const hasStud = Object.prototype.hasOwnProperty.call(s, 'stud');
    const hasReceptor = Object.prototype.hasOwnProperty.call(s, 'receptor');
    if (hasStud !== hasReceptor) sink.fail('pose-snap-partial-indices', `${field} 扣合索引不得只给一半`, stage);
    if (hasStud) {
      if (!Number.isInteger(s.stud) || s.stud < 0 || !Number.isInteger(s.receptor) || s.receptor < 0) {
        sink.fail('pose-snap-index-invalid', `${field} 扣合索引必须是非负整数`, stage);
      }
    } else {
      // A 只在原始 before 上允许沿用隐式扣合；after 必须给出经真实求解得到的完整索引。
      const originalImplicit = field === 'before' && isRecord(part.snap)
        && !Object.prototype.hasOwnProperty.call(part.snap, 'stud')
        && !Object.prototype.hasOwnProperty.call(part.snap, 'receptor');
      if (!originalImplicit) sink.fail('pose-snap-index-missing', `${field} 扣合缺少 stud/receptor 索引`, stage);
    }
    if (s.under !== undefined && typeof s.under !== 'boolean') sink.fail('pose-snap-under-invalid', `${field} 扣合 under 必须是布尔值`, stage);
    if (s.rot !== undefined && !ROTATIONS.has(s.rot)) sink.fail('pose-snap-rot-invalid', `${field} 扣合 rot 必须是四分之一转`, stage);
    if (s.up !== undefined && !UP.has(s.up)) sink.fail('pose-snap-up-invalid', `${field} 扣合朝向不合法`, stage);
    if (s.along !== undefined && (!Number.isInteger(s.along) || s.along < 0)) sink.fail('pose-snap-along-invalid', `${field} 扣合 along 必须是非负整数`, stage);
  }
  for (const key of Object.keys(value)) {
    if (!POSE_KEYS.has(key) && !(key in part && JSON.stringify(value[key]) === JSON.stringify(part[key]))) {
      sink.fail('pose-extra-field', `${field} 含非几何字段 ${key}`, stage);
    }
  }
  return {
    part: value.part,
    at: value.at.slice(),
    rot: value.rot,
    up: value.up,
    ...(value.snot === undefined ? {} : { snot: value.snot }),
    ...(value.rootAt === undefined ? {} : { rootAt: value.rootAt.slice() }),
    ...(value.snap === undefined ? {} : { snap: { ...value.snap } }),
  };
}

export function poseKey(pose) {
  return JSON.stringify([
    pose.part, pose.at, pose.rot, pose.up, pose.snot ?? null, pose.rootAt ?? null,
    pose.snap ? [
      pose.snap.on, pose.snap.stud ?? null, pose.snap.receptor ?? null, pose.snap.under ?? null,
      pose.snap.rot ?? null, pose.snap.up ?? null, pose.snap.along ?? null,
    ] : null,
  ]);
}

export function originalPose(part) {
  return {
    part: part.part,
    at: Array.isArray(part.at) ? part.at.slice() : [],
    rot: part.rot ?? 0,
    up: part.up || '+y',
    ...(part.snot === undefined ? {} : { snot: part.snot }),
    ...(part.rootAt === undefined ? {} : { rootAt: part.rootAt.slice() }),
    ...(part.snap === undefined ? {} : { snap: { ...part.snap } }),
  };
}

export function validateGroup(row, modelIdSet, sink, stage) {
  if (!isRecord(row)) sink.fail('group-malformed', '组报告行不是对象', stage);
  const groupId = cleanId(row.groupId);
  if (!groupId || !GROUPS.has(row.source) || !groupId.startsWith(GROUP_PREFIX[row.source])) {
    sink.fail('group-id-invalid', '组编号或来源不合法', stage, { groupId });
  }
  if (typeof row.locked !== 'boolean' || typeof row.selected !== 'boolean' || !Array.isArray(row.reasons)) {
    sink.fail('group-flags-invalid', '组缺少锁定/选择标记或原因数组', stage, { groupId });
  }
  if (!Array.isArray(row.memberIds) || row.memberIds.length < 2
    || row.memberIds.some((id) => !cleanId(id) || !modelIdSet.has(id))
    || new Set(row.memberIds).size !== row.memberIds.length
    || [...row.memberIds].sort(byString).some((id, i) => id !== row.memberIds[i])) {
    sink.fail('group-members-invalid', '组成员必须是已排序且唯一的模型实例，至少两个', stage, { groupId });
  }
  return row;
}

export function validateGroups(plan, modelIdSet, groupId, sink, stats) {
  sink.checkStage(plan, 'plan-invalid', 'plan');
  const seen = new Set();
  for (const row of plan.groups) {
    validateGroup(row, modelIdSet, sink, 'plan');
    if (seen.has(row.groupId)) sink.fail('group-duplicate', '组编号重复', 'plan', { groupId: row.groupId });
    seen.add(row.groupId);
  }
  if (groupId && !seen.has(groupId)) sink.fail('group-id-unknown', '指定的组不存在', 'plan', { groupId });
  const groups = groupId ? plan.groups.filter((row) => row.groupId === groupId) : plan.groups;
  stats.groups.discovered = plan.groups.length;
  stats.groups.reported = groups.length;
  stats.groups.omittedByScope = plan.groups.length - groups.length;
  stats.groups.selected = groups.filter((row) => row.selected === true).length;
  const discovered = intOrNull(plan.stats?.discovered) ?? intOrNull(plan.stats?.discoveredGroups);
  if (discovered !== null && discovered > plan.groups.length) {
    const omitted = intOrNull(plan.stats?.omittedGroups) ?? intOrNull(plan.stats?.omitted);
    if (omitted === null || omitted < discovered - plan.groups.length) {
      sink.fail('groups-truncated', '组发现存在未声明的省略', 'plan');
    }
    stats.groups.omitted = omitted;
  }
  const requests = [];
  const requestIds = new Set();
  for (const row of plan.requests) {
    const source = groups.find((g) => g.groupId === row?.groupId);
    if (!source || !source.selected || source.locked || requestIds.has(row.groupId)
      || !sameSet([...source.memberIds].sort(byString), [...(Array.isArray(row.memberIds) ? row.memberIds : [])].sort(byString))) {
      sink.fail('request-invalid', '试换请求只能来自已选、未锁定且成员一致的组', 'plan', { groupId: text(row?.groupId) });
    }
    requestIds.add(row.groupId);
    requests.push(source);
  }
  stats.groups.requested = requests.length;
  const reportStats = isRecord(plan.stats?.groups) ? plan.stats.groups : {};
  stats.groups.discoveredBeforeDedup = intOrNull(reportStats.raw) ?? stats.groups.discovered;
  stats.groups.emitted = intOrNull(reportStats.emitted) ?? groups.length;
  stats.groups.aliases = intOrNull(reportStats.aliases) ?? 0;
  stats.groups.omitted = intOrNull(reportStats.omitted);
  stats.groups.limitOmitted = intOrNull(reportStats.limitOmitted) ?? 0;
  stats.groups.requestBudgetTruncated = intOrNull(reportStats.requestBudgetTruncated) ?? 0;
  stats.groups.excludedByCode = isRecord(reportStats.excludedByCode)
    ? Object.fromEntries(Object.entries(reportStats.excludedByCode).filter(([k]) => /^[\w-]+$/.test(k))
      .map(([k, v]) => [k, intOrNull(v) ?? 0])) : {};
  return { groups, requests };
}

export function validateTrials(physical, requests, model, maxTrials, sink, stats) {
  sink.checkStage(physical, 'physical-invalid', 'physical');
  const evaluated = intOrNull(physical.stats?.evaluated);
  const reportedBudget = intOrNull(physical.stats?.budget);
  const truncated = intOrNull(physical.stats?.truncated) ?? 0;
  if (evaluated === null || evaluated < 0 || evaluated > maxTrials || truncated < 0
    || (reportedBudget !== null && reportedBudget !== maxTrials)
    || !Array.isArray(physical.trials)) {
    sink.fail('physical-budget-invalid', '试换统计与实际预算不一致', 'physical');
  }
  if (maxTrials === 0 && (evaluated !== 0 || physical.trials.length !== 0)) {
    sink.fail('physical-zero-budget', '零预算不得产生试换行', 'physical');
  }
  const requested = new Map(requests.map((row) => [row.groupId, row]));
  const originals = new Map(modelParts(model).map((p) => [p.id, p]));
  const trialIds = new Set();
  const feasible = [];
  for (const trial of physical.trials) {
    if (!isRecord(trial) || !cleanId(trial.trialId) || trialIds.has(trial.trialId)) {
      sink.fail('trial-id-invalid', '试换行缺少唯一编号', 'physical');
    }
    trialIds.add(trial.trialId);
    const request = requested.get(trial.groupId);
    if (!request || !TRIAL_KINDS.has(trial.kind) || !TRIAL_STATUSES.has(trial.status)
      || !Array.isArray(trial.changes) || !Array.isArray(trial.reasons) || trial.identityAccepted === true
      || !isRecord(trial.anchor) || !ROTATIONS.has(trial.rotation)
      || !sameSet([...request.memberIds].sort(byString), [...(Array.isArray(trial.memberIds) ? trial.memberIds : [])].sort(byString))) {
      sink.fail('trial-shape-invalid', '试换行与请求组不是一对一关系', 'physical', { trialId: trial.trialId });
    }
    if (!cleanId(trial.anchor.parentId) || !cleanId(trial.anchor.partId)
      || !originals.has(trial.anchor.parentId) || !request.memberIds.includes(trial.anchor.partId)
      || !Number.isInteger(trial.anchor.stud) || trial.anchor.stud < 0
      || !Number.isInteger(trial.anchor.receptor) || trial.anchor.receptor < 0
      || (trial.anchor.under !== undefined && typeof trial.anchor.under !== 'boolean')) {
      sink.fail('trial-anchor-invalid', '试换锚点不合法', 'physical', { trialId: trial.trialId });
    }
    if (trial.changes.length !== request.memberIds.length) {
      sink.fail('trial-changes-incomplete', '必须为每个组成员给出一个姿态变化', 'physical', { trialId: trial.trialId });
    }
    const changed = new Set();
    for (const change of trial.changes) {
      if (!isRecord(change) || !request.memberIds.includes(change.partId) || changed.has(change.partId)) {
        sink.fail('trial-member-change-invalid', '姿态变化必须与组成员一一对应', 'physical', { trialId: trial.trialId });
      }
      changed.add(change.partId);
      const part = originals.get(change.partId);
      const before = poseValue(part, change.before, 'before', sink, 'physical');
      const after = poseValue(part, change.after, 'after', sink, 'physical');
      if (poseKey(before) !== poseKey(originalPose(part))) {
        sink.fail('trial-stale-before', '基线姿态与原始模型不一致', 'physical', { trialId: trial.trialId, partId: change.partId });
      }
      const rotationDelta = ((after.rot - before.rot) % 360 + 360) % 360;
      if (before.up === after.up && rotationDelta !== trial.rotation) {
        sink.fail('trial-rotation-mismatch', '成员旋转与声明的组旋转不一致', 'physical', { trialId: trial.trialId, partId: change.partId });
      }
      const beforeOn = before.snap?.on ?? null;
      const afterOn = after.snap?.on ?? null;
      if (beforeOn && request.memberIds.includes(beforeOn) && afterOn !== beforeOn) {
        sink.fail('trial-internal-snap-broken', '组内部扣合关系必须保持', 'physical', { trialId: trial.trialId, partId: change.partId });
      }
      if ((beforeOn === null) !== (afterOn === null)) {
        sink.fail('trial-attachment-changed', '不得新增或删除外部附着点', 'physical', { trialId: trial.trialId, partId: change.partId });
      }
      if (beforeOn && !request.memberIds.includes(beforeOn) && afterOn !== beforeOn) {
        sink.fail('trial-support-changed', '外部支撑对象不得改变', 'physical', { trialId: trial.trialId, partId: change.partId });
      }
    }
    if (trial.status === 'feasible') {
      if (trial.changes.every((c) => poseKey(c.before) === poseKey(c.after))) {
        sink.fail('trial-noop-feasible', '没有几何变化不得标记为可行', 'physical', { trialId: trial.trialId });
      }
      feasible.push(trial);
    }
  }
  if (feasible.length > evaluated || physical.trials.length - evaluated < 0) {
    sink.fail('trial-count-inconsistent', '可行试换数超过实际执行数', 'physical');
  }
  const exclusions = Array.isArray(physical.exclusions) ? physical.exclusions : [];
  const excludedGroups = requestedIdsFromExclusions(exclusions, requests);
  stats.stages.physical = {
    ok: true,
    trials: physical.trials.length,
    feasible: feasible.length,
    evaluated,
    budget: maxTrials,
    reportedBudget,
    truncated,
    preflight: physical.trials.length - evaluated,
    exclusions: exclusions.map((row) => compactIssue(row, 'physical')),
    excludedGroups,
  };
  return feasible;
}

function requestedIdsFromExclusions(exclusions, requests) {
  const ids = new Set(requests.map((r) => r.groupId));
  const out = [];
  for (const row of exclusions) {
    const groupId = cleanId(row?.groupId);
    if (groupId && ids.has(groupId) && !out.includes(groupId)) out.push(groupId);
  }
  return out;
}

export function validateComparisons(visual, feasible, sink, stats) {
  sink.checkStage(visual, 'visual-invalid', 'visual');
  const byId = new Map(feasible.map((trial) => [trial.trialId, trial]));
  const seen = new Set();
  if (!Array.isArray(visual.comparisons) || visual.comparisons.length !== byId.size) {
    sink.fail('comparison-incomplete', '每个可行试换必须且只能有一条视觉比对', 'visual');
  }
  for (const row of visual.comparisons) {
    if (!isRecord(row) || !byId.has(row.trialId) || seen.has(row.trialId)
      || !VERDICTS.has(row.verdict) || !Array.isArray(row.views) || !Array.isArray(row.reasons)
      || row.groupId !== byId.get(row.trialId)?.groupId || row.identityAccepted === true
      || intOrNull(row.supportViews) === null || row.supportViews < 0
      || intOrNull(row.regressViews) === null || row.regressViews < 0
      || finiteOrNull(row.netPixels) === null) {
      sink.fail('comparison-malformed', '视觉比对与可行试换不是一对一关系', 'visual', { trialId: text(row?.trialId) });
    }
    seen.add(row.trialId);
    for (const view of row.views) {
      if (!isRecord(view) || !cleanId(view.photoId) || !HEX64.test(text(view.sha256))
        || !VIEW_VERDICTS.has(view.verdict) || !isRecord(view.pose)
        || finiteOrNull(view.beforeError) === null || finiteOrNull(view.afterError) === null
        || finiteOrNull(view.gainedPixels) === null || finiteOrNull(view.lostPixels) === null
        || (view.independenceGroup !== undefined && view.independenceGroup !== null
          && typeof view.independenceGroup !== 'string' && typeof view.independenceGroup !== 'number')) {
        sink.fail('comparison-view-invalid', '逐视角证据缺少合法字段', 'visual', { trialId: row.trialId });
      }
    }
  }
  stats.stages.visual = { ok: true, comparisons: visual.comparisons.length, feasible: feasible.length };
  return visual.comparisons;
}

export function validateRanked(ranked, groups, requested, comparisons, feasible, sink, stats) {
  sink.checkStage(ranked, 'rank-invalid', 'rank');
  const byGroup = new Map(groups.map((row) => [row.groupId, row]));
  const requestedIds = new Set(requested.map((row) => row.groupId));
  const feasibleIds = new Set(feasible.map((row) => row.trialId));
  const improved = new Map(comparisons.filter((row) => row.verdict === 'improved').map((row) => [row.trialId, row]));
  const seen = new Set();
  if (!Array.isArray(ranked.decisions) || ranked.decisions.length !== groups.length
    || !Array.isArray(ranked.actions)) {
    sink.fail('rank-shape-invalid', '决策必须与组一一对应', 'rank');
  }
  for (const decision of ranked.decisions) {
    if (!isRecord(decision) || !byGroup.has(decision.groupId) || seen.has(decision.groupId)
      || !DECISIONS.has(decision.status) || !Array.isArray(decision.reasons)
      || !(decision.trialId === null || typeof decision.trialId === 'string')
      || decision.identityAccepted === true) {
      sink.fail('rank-decision-invalid', '决策行不合法或组编号重复', 'rank', { groupId: text(decision?.groupId) });
    }
    seen.add(decision.groupId);
    const group = byGroup.get(decision.groupId);
    if (decision.status === 'review-candidate') {
      if (!requestedIds.has(decision.groupId) || group.locked
        || !feasibleIds.has(decision.trialId) || !improved.has(decision.trialId)
        || improved.get(decision.trialId).groupId !== decision.groupId) {
        sink.fail('rank-unsupported-candidate', '复核候选缺少未锁定组的多视角改进证据', 'rank', { groupId: decision.groupId });
      }
    }
    if (group.locked && decision.status !== 'locked') {
      sink.fail('rank-locked-group', '锁定组不得被推荐或给出改进结论', 'rank', { groupId: decision.groupId });
    }
    if (!requestedIds.has(decision.groupId) && decision.status === 'review-candidate') {
      sink.fail('rank-unrequested-group', '未请求的组不得成为候选', 'rank', { groupId: decision.groupId });
    }
  }
  for (const action of ranked.actions) {
    if (isRecord(action) && typeof action.msg === 'string' && action.msg.length > LIMITS.actionText) {
      sink.fail('rank-action-msg-too-long', `动作说明超过 ${LIMITS.actionText} 字符上限`, 'rank', { groupId: text(action.groupId) });
    }
    const actionableMsg = isRecord(action) && typeof action.msg === 'string'
      && action.msg.trim().length > 0 && action.msg.length <= LIMITS.actionText;
    if (!isRecord(action) || !cleanId(action.code) || !actionableMsg || !byGroup.has(action.groupId)
      || /apply/i.test(text(action.code)) || (action.trialId !== undefined && !feasibleIds.has(action.trialId))
      || (action.photoIds !== undefined && (!Array.isArray(action.photoIds) || action.photoIds.some((id) => !cleanId(id))))) {
      sink.fail('rank-action-invalid', '动作只能引用已请求的组与真实试换/视角', 'rank', { groupId: text(action?.groupId) });
    }
  }
  stats.stages.rank = { ok: true, decisions: ranked.decisions.length, actions: ranked.actions.length };
  return ranked;
}

/**
 * 整机零件组只读纠错建议。所有阶段都是新鲜运行；失败即停，不产生伪成功。
 */
export async function suggestGroupCorrections(model, photoSet, catalog, options = {}) {
  const checked = optionsCheck(model, photoSet, catalog, options);
  const errors = [];
  const warnings = [];
  const seen = new Set();
  const views = [];
  const stats = {
    reviewBudget: 0,
    trialBudget: checked.maxTrials,
    budgetNote: '零件复核固定不消耗试换预算；这里的上限是 --max-trials，实际执行次数见 stats.stages.physical.evaluated。',
    stages: {},
    skipped: {},
    groups: { discovered: 0, reported: 0, selected: 0, requested: 0, omittedByScope: 0 },
    repeatedIssues: 0,
  };
  const sink = makeSink(stats, errors, warnings, seen, views);
  const budget = { nodes: 0, truncated: 0, buffers: 0, droppedKeys: 0 };
  const sha = HEX64.test(text(options?.modelSha256)) ? text(options.modelSha256).toLowerCase() : null;
  let parsedFields = null;
  let fieldModules = null;
  let fieldAudit = null;
  const report = { groups: [], trials: [], comparisons: [], decisions: [], actions: [] };
  const finalize = (ok) => {
    const clean = {
      views: cleanAll(views, budget),
      groups: cleanAll(report.groups, budget),
      trials: cleanAll(report.trials, budget),
      comparisons: cleanAll(report.comparisons, budget),
      decisions: cleanAll(report.decisions, budget),
      actions: cleanAll(report.actions, budget, 'actions'),
    };
    if (budget.truncated || budget.buffers) {
      sink.add(errors, [{ code: 'report-unsafe', msg: '报告含缓冲或超出可报告规模' }], 'report');
    }
    return {
      format: FORMAT,
      ok: ok === true && errors.length === 0 && budget.truncated === 0 && budget.buffers === 0,
      modelSha256: sha,
      errors: errors.slice(),
      warnings: warnings.slice(),
      stats: {
        ...stats,
        truncatedIssues: sink.truncatedIssues.count,
        sanitizedKeysDropped: budget.droppedKeys,
        sanitizedNodesTruncated: budget.truncated,
        sanitizedBuffersDropped: budget.buffers,
      },
      ...clean,
      ...(fieldAudit ? { fieldAudit } : {}),
      limitations: fieldAudit ? [...LIMITATIONS, FIELD_LIMITATION] : [...LIMITATIONS],
      applied: 0,
      identityAccepted: false,
    };
  };

  try {
    for (const issue of checked.errors) sink.add(errors, [issue], 'options');
    if (checked.errors.length) throw new Stop();
    const opts = checked.opts;
    if (hasFieldOption(options)) {
      fieldModules = await loadFieldModules(loadModules, errors, seen);
      if (!fieldModules) throw new Stop();
      parsedFields = parseFieldScope(model, options, sha, fieldModules);
      if (!parsedFields) {
        sink.add(errors, [{ code: 'field-constraints-unavailable', msg: '字段声明校验组件没有返回合法结果' }], 'field-constraints');
        throw new Stop();
      }
      stats.fieldConstraints = { entries: Array.isArray(parsedFields.entries) ? parsedFields.entries.length : 0 };
      sink.add(errors, parsedFields.errors, 'field-constraints');
      sink.repeat(parsedFields.warnings, 'field-constraints');
      if (!parsedFields.ok || parsedFields.errors.length) throw new Stop();
    }
    const modelIdSet = new Set(modelIds(model));
    if (modelIdSet.size !== modelParts(model).length) sink.fail('model-id-invalid', '模型实例编号缺失或重复', 'options');

    const fresh = await loadFreshCorrectionContext(model, photoSet, catalog, {
      dir: opts.dir,
      ...(opts.maskDir ? { maskDir: opts.maskDir } : {}),
      observations: opts.observations ?? null,
      regions: opts.regions ?? null,
      modelSha256: sha,
    }, { errors, warnings, seen, stats, views });
    if (!fresh) throw new Stop();
    const { review, locations, contexts } = fresh;

    const stage = await loadModules([
      ['plan', './group-plan.js', 'planGroupCorrections'],
      ['rank', './group-plan.js', 'rankGroupCorrections'],
      ['trials', './group-trials.js', 'trialGroupCorrections'],
      ['visual', './group-evidence.js', 'compareGroupEvidence'],
    ], errors, seen);
    if (!stage) throw new Stop();

    let plan;
    try {
      plan = stage.plan(model, catalog, {
        review, locations, contexts, observations: opts.observations ?? null,
        ...(opts.groupId ? { groupId: opts.groupId } : {}),
      });
    } catch {
      sink.fail('plan-stage-failed', '组诊断阶段执行失败', 'plan');
    }
    const scoped = validateGroups(plan, modelIdSet, opts.groupId || null, sink, stats);
    report.groups = scoped.groups;
    stats.stages.plan = {
      ok: true,
      groups: scoped.groups.length,
      requests: scoped.requests.length,
      omittedByScope: stats.groups.omittedByScope,
    };

    let physical;
    try {
      physical = stage.trials(model, catalog, scoped.requests, {
        maxTrials: opts.maxTrials,
        observations: opts.observations ?? null,
        ...physicalFieldOptions(options, sha, opts.observations ?? null),
      });
    } catch {
      sink.fail('physical-stage-failed', '组试换阶段执行失败', 'physical');
    }
    const feasible = validateTrials(physical, scoped.requests, model, opts.maxTrials, sink, stats);
    if (parsedFields) {
      const guarded = verifyPhysicalFieldGuard(physical, physical.trials, model);
      sink.add(errors, guarded.errors, 'physical');
      if (!guarded.ok) throw new Stop();
      const audit = buildScopedFieldAudit(fieldModules.fieldAudit, model, parsedFields, {
        observations: opts.observations ?? null, review, locations,
      }, guarded.checks);
      sink.add(errors, audit.errors, 'field-audit');
      if (!audit.ok) throw new Stop();
      fieldAudit = audit.audit;
      stats.stages.physical.fieldChecks = guarded.checks;
      sink.repeat(fieldAbstentionWarnings(guarded.checks, feasible.length), 'field-constraints');
    }
    report.trials = physical.trials;

    let visual;
    if (contexts.length && feasible.length) {
      try {
        visual = stage.visual(model, catalog, contexts, feasible);
      } catch {
        sink.fail('visual-stage-failed', '组轮廓证据阶段执行失败', 'visual');
      }
      report.comparisons = validateComparisons(visual, feasible, sink, stats);
    } else {
      visual = { ok: true, errors: [], warnings: [], comparisons: [] };
      stats.stages.visual = { ok: true, comparisons: 0, feasible: 0 };
      if (feasible.length) sink.fail('contexts-missing', '有可行试换但没有已登记视角', 'visual');
    }

    let ranked;
    try {
      ranked = stage.rank(plan, physical, visual);
    } catch {
      sink.fail('rank-stage-failed', '组结果排名阶段执行失败', 'rank');
    }
    const rankedOk = validateRanked(ranked, report.groups, scoped.requests, report.comparisons, feasible, sink, stats);
    report.decisions = rankedOk.decisions;
    report.actions = rankedOk.actions;
    forceIdentity([report.groups, report.trials, report.comparisons, report.decisions, report.actions]);
    stats.repeatedIssues = Math.min(stats.repeatedIssues, 999);
    return finalize(true);
  } catch (e) {
    if (!(e instanceof Stop)) sink.add(errors, [{ code: 'internal-error', msg: '组纠错流程执行失败' }], 'internal');
    return finalize(false);
  }
}

export default suggestGroupCorrections;
