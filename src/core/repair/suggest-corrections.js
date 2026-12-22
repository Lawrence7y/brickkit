// Phase 36 D：把真实 Phase34 复核与 Phase35 定位接入建议流程，然后顺序执行 C/A/B/C。
// 本模块只编排与汇总，不重算评分、不写盘、不修改输入。
// 新鲜输入加载：复核（零预算）→ 定位 → 一次登记帧捕获 → 已登记上下文。
// 只编排与汇总，不改变任何上游模块语义；sink 可为 {errors,warnings,seen,stats,views}。
import {
  hasFieldOption, loadFieldModules, parseFieldScope, physicalFieldOptions,
  verifyPhysicalFieldGuard, buildScopedFieldAudit, fieldAbstentionWarnings, FIELD_LIMITATION,
} from './field-report.js';
import {
  RETAKE_GUARD_CODES, planRetakeIsolation, validateIsolationCompleteness, buildIsolationSummary,
} from './retake-registration-guard.js';

export async function loadFreshCorrectionContext(model, photoSet, catalog, options, sink) {
  const { errors, warnings, seen, stats } = sink;
  const opts = options || {};
  const sha = HEX64.test(text(opts.modelSha256)) ? text(opts.modelSha256).toLowerCase() : null;
  const repeat = (rows, stage) => {
    stats.repeatedIssues += addIssues(warnings, seen, rows, stage);
  };
  const stop = () => null;

  // Phase 47 H：补拍登记隔离只在 guided:true 且显式提供 retakeIds 时启用。
  // 未传 retakeIds（含可选字段显式 undefined）表示 guided 仅用于照片引导搜索/二轮，
  // 走正常一次 fresh、不返回 retakeIsolation；显式 []/null/错误类型仍进入校验并失败关闭。
  // 其他模式（默认、仅 extended）不改任何结果；E 负责在 CLI/API 层校验并显式传入。
  let isolationPlan = null;
  if (opts.guided === true && opts.retakeIds !== undefined) {
    const plan = planRetakeIsolation(photoSet, opts.retakeIds);
    if (!plan.ok) {
      addIssues(errors, seen, [{ code: plan.code, msg: plan.msg, ...(plan.photoId ? { photoId: plan.photoId } : {}) }], 'retake-isolation');
      return stop();
    }
    isolationPlan = plan;
  }
  // 传给 localize 的是"原片优先"的新副本；传入清单对象本身绝不修改。
  const localizedPhotoSet = isolationPlan ? isolationPlan.orderedPhotoSet : photoSet;

  const base = await loadModules([
    ['review', '../photos/review-runner.js', 'runPartReview'],
    ['localize', '../photos/localize-parts.js', 'localizeParts'],
    ['register', '../photos/register-views.js', 'registerViews'],
  ], errors, seen);
  if (!base) return stop();

  // 阶段一：零件复核（零预算只取 parts[].candidates 与锁定标记）。
  let review;
  try {
    review = await base.review(model, photoSet, {
      catalog, dir: opts.dir, observations: opts.observations ?? null,
      regions: opts.regions ?? null, maxTrials: 0,
    });
  } catch {
    addIssues(errors, seen, [{ code: 'review-stage-failed', msg: '零件复核阶段执行失败' }], 'review');
    return stop();
  }
  stats.stages.review = {
    ok: review?.ok === true, parts: Array.isArray(review?.parts) ? review.parts.length : 0,
    requests: Array.isArray(review?.requests) ? review.requests.length : 0,
    maxTrials: intOrNull(review?.stats?.review?.maxTrials),
  };
  if (!isRecord(review) || review.ok !== true || !Array.isArray(review.parts)
    || !Array.isArray(review.errors) || !Array.isArray(review.requests)) {
    addIssues(errors, seen, [{ code: 'review-invalid', msg: '零件复核阶段未返回合法结果' }], 'review');
    addIssues(errors, seen, review?.errors, 'review');
    return stop();
  }
  stats.repeatedIssues += addIssues(errors, seen, review.errors, 'review');
  repeat(review.warnings, 'review');
  if (review.errors.length) return stop();
  const reviewIds = new Set();
  for (const row of review.parts) {
    if (!isRecord(row) || typeof row.partId !== 'string' || typeof row.part !== 'string' || !Array.isArray(row.candidates)) {
      addIssues(errors, seen, [{ code: 'review-part-malformed', msg: '零件复核行缺少实例编号、零件号或候选数组' }], 'review');
      return stop();
    }
    if (reviewIds.has(row.partId)) {
      addIssues(errors, seen, [{ code: 'review-part-duplicate', msg: '零件复核行实例编号重复', partId: row.partId }], 'review');
      return stop();
    }
    reviewIds.add(row.partId);
  }
  for (const id of modelIds(model)) {
    if (!reviewIds.has(id)) {
      addIssues(errors, seen, [{ code: 'review-part-missing', msg: '零件复核缺少模型实例，不能跳过其锁定标记', partId: id }], 'review');
      return stop();
    }
  }

  // 阶段二：整机定位；只注入 registerViews 包装以捕获原始帧与登记行。
  const captured = { calls: 0, frames: null, registration: null };
  const wrappedRegisterViews = (m, c, frames) => {
    captured.calls += 1;
    const result = base.register(m, c, frames, isolationPlan
      ? { retakeIsolation: { retakeIds: isolationPlan.retakeIds } }
      : undefined);
    if (captured.calls === 1) captured.frames = frames;
    if (captured.calls === 1) captured.registration = result;
    return result;
  };
  let locations;
  try {
    locations = await base.localize(model, localizedPhotoSet, catalog, {
      dir: opts.dir,
      ...(opts.maskDir ? { maskDir: opts.maskDir } : {}),
      modelSha256: sha,
      pipeline: { registerViews: wrappedRegisterViews },
    });
  } catch {
    addIssues(errors, seen, [{ code: 'location-stage-failed', msg: '零件定位阶段执行失败' }], 'locations');
    return stop();
  }
  stats.stages.locations = {
    ok: locations?.ok === true,
    frames: intOrNull(locations?.stats?.framesPrepared),
    registered: intOrNull(locations?.stats?.registered),
    uncertain: intOrNull(locations?.stats?.uncertain),
    views: Array.isArray(locations?.views) ? locations.views.length : 0,
  };
  if (!isRecord(locations) || locations.ok !== true || !Array.isArray(locations.views)
    || !Array.isArray(locations.parts) || !Array.isArray(locations.errors)
    || !Array.isArray(locations.skipped) || !isRecord(locations.stats)) {
    addIssues(errors, seen, [{ code: 'location-invalid', msg: '零件定位阶段未返回合法结果' }], 'locations');
    addIssues(errors, seen, locations?.errors, 'locations');
    return stop();
  }
  stats.repeatedIssues += addIssues(errors, seen, locations.errors, 'locations');
  repeat(locations.warnings, 'locations');
  if (locations.errors.length) return stop();
  for (const row of locations.skipped) {
    const code = scrub(isRecord(row) ? row.code : row) || 'skipped';
    stats.skipped[code] = (stats.skipped[code] || 0) + 1;
  }
  const views = compactViews(locations.views);
  if (Array.isArray(sink.views)) {
    sink.views.length = 0;
    sink.views.push(...views);
  }

  if (captured.calls !== 1 || !Array.isArray(captured.frames) || !isRecord(captured.registration)
    || !Array.isArray(captured.registration.views) || captured.registration.views.length !== captured.frames.length) {
    addIssues(errors, seen, [{ code: 'registration-not-captured', msg: '未能取得一次且仅一次的新鲜视角登记结果' }], 'locations');
    return stop();
  }
  // Phase 47 H：在登记失败判定之前先暴露稳定的偏航隔离码，避免只留下 registration-stage-failed。
  if (isolationPlan) {
    const check = captured.registration?.retakeYawCheck;
    if (!check || check.ok !== true) {
      const code = check?.code || RETAKE_GUARD_CODES.yawUnconfirmed;
      const msg = check?.msg || '无法确认原片偏航未被补拍改变';
      addIssues(errors, seen, [{ code, msg }], 'retake-isolation');
      return stop();
    }
  }
  if (captured.registration.ok !== true) {
    addIssues(errors, seen, [{ code: 'registration-stage-failed', msg: '视角登记未通过' }], 'locations');
    return stop();
  }
  stats.repeatedIssues += addIssues(errors, seen, captured.registration.errors, 'locations');
  repeat(captured.registration.warnings, 'locations');
  if (Array.isArray(captured.registration.errors) && captured.registration.errors.length) return stop();

  const framesByKey = new Map();
  for (const frame of captured.frames) {
    const key = `${text(frame?.photoId)}\u0000${text(frame?.sha256).toLowerCase()}`;
    if (!frame?.photoId || !HEX64.test(text(frame?.sha256)) || framesByKey.has(key)) {
      addIssues(errors, seen, [{ code: 'context-frame-invalid', msg: '登记帧缺少合法编号/SHA 或重复' }], 'locations');
      return stop();
    }
    framesByKey.set(key, frame);
  }
  const contexts = [];
  for (const row of captured.registration.views) {
    const key = `${text(row?.photoId)}\u0000${text(row?.sha256).toLowerCase()}`;
    const frame = framesByKey.get(key);
    if (!frame || (row.status !== 'registered' && row.status !== 'uncertain')) {
      addIssues(errors, seen, [{ code: 'context-registration-mismatch', msg: '登记行与新鲜帧不一致或状态非法' }], 'locations');
      return stop();
    }
    if (row.status === 'registered') contexts.push({ frame, registration: row });
  }
  if (!contexts.length) {
    addIssues(errors, seen, [{ code: 'contexts-empty', msg: '没有可用于几何比对的已登记视角' }], 'locations');
    return stop();
  }
  stats.contexts = contexts.length;

  // Phase 47 H：整机原片/补拍逐项完整登记核对 + 脱敏摘要。失败走既有 sink 与 null。
  let retakeIsolation = null;
  if (isolationPlan) {
    const complete = validateIsolationCompleteness(isolationPlan, contexts);
    if (!complete.ok) {
      addIssues(errors, seen, [{ code: complete.code, msg: complete.msg, ...(complete.photoId ? { photoId: complete.photoId } : {}) }], 'retake-isolation');
      return stop();
    }
    retakeIsolation = buildIsolationSummary({
      yaw: captured.registration.retakeYawCheck,
      originalViews: complete.originalViews,
      retakeViews: complete.retakeViews,
    });
    if (!retakeIsolation.ok) {
      addIssues(errors, seen, [{ code: RETAKE_GUARD_CODES.yawUnconfirmed, msg: '无法生成补拍隔离摘要' }], 'retake-isolation');
      return stop();
    }
  }
  return { review, locations, contexts, views, sha, base, ...(retakeIsolation ? { retakeIsolation } : {}) };
}

const FORMAT = 'brickkit-corrections/1';
const HEX64 = /^[0-9a-fA-F]{64}$/;
const WHOLE_KINDS = new Set(['exterior', 'top', 'bottom']);
const TRIAL_STATUSES = new Set(['feasible', 'rejected', 'unverified']);
const VERDICTS = new Set(['improved', 'regressed', 'inconclusive']);
const LIMITS = Object.freeze({
  issues: 24, reasons: 12, views: 256, targets: 512, trials: 512,
  comparisons: 512, decisions: 512, actions: 256, depth: 10, text: 240, nodes: 200000,
});
const DROP_KEYS = new Set([
  'owners', 'ids', 'rgba', 'mask', 'file', 'path', 'dir', 'maskDir', 'photoFile',
  'buffer', 'raw', 'bytes', 'model', 'patch', 'edits', 'snapshot', 'contexts',
  'frames', 'registration', 'timestamp', 'time', 'date', 'startedAt', 'finishedAt',
  'durationMs', '_conflictKeys',
]);
const LIMITATIONS = Object.freeze([
  '本命令只生成供人工复核的建议，不会自动修改模型、零件状态或照片清单。',
  '只接受通过路径、哈希与掩膜校验的整机视角；不确定视角仅作摘要，不参与几何比对。',
  '物理试换可行不等于零件身份确认，颜色一致不作为几何改进的证据。',
  '只有至少两个独立朝向的已登记视角支持且没有任何视角明显退化时，才给出复核候选。',
  '预算为零、没有候选或证据不足时如实返回空建议，不代表模型已经通过验证。',
]);

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const finiteOrNull = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const intOrNull = (v) => (Number.isInteger(v) ? v : null);
const text = (v) => (typeof v === 'string' ? v : '');
const ABS_PATH = /[A-Za-z]:[\\/][^\s"'<>，。；：、]+|(?<![\w.])\/[^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/g;
const scrub = (v) => text(v).slice(0, LIMITS.text).replace(ABS_PATH, '<path>');

function textList(value, limit = LIMITS.reasons) {
  return (Array.isArray(value) ? value : []).slice(0, limit).map((v) => scrub(typeof v === 'string' ? v : '')).filter(Boolean);
}

function compactIssue(row, stage) {
  const out = {
    code: scrub(row?.code) || 'issue',
    msg: scrub(row?.msg) || scrub(row?.error) || '阶段报告错误',
  };
  if (stage) out.stage = stage;
  for (const key of ['partId', 'photoId', 'trialId']) {
    const value = text(row?.[key]);
    if (value) out[key] = scrub(value);
  }
  return out;
}

function issueKey(row) {
  return JSON.stringify([row.code, row.msg, row.partId || '', row.photoId || '', row.trialId || '', row.stage || '']);
}

function addIssues(target, seen, rows, stage) {
  let repeated = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isRecord(row) && typeof row !== 'string') { repeated += 1; continue; }
    const normalized = compactIssue(isRecord(row) ? row : { msg: row }, stage);
    const key = issueKey(normalized);
    if (seen.has(key)) { repeated += 1; continue; }
    seen.add(key);
    if (target.length < LIMITS.issues) target.push(normalized);
    else repeated += 1;
  }
  return repeated;
}

// 保留兄弟模块给出的紧凑字段，同时剔除缓冲、路径、时间戳与过长重复内容。
// 保留完整报告字段：只限制总节点数与字符串长度，不按固定 12 项截断实例/证据数组。
function sanitize(value, depth = 0, budget = { nodes: 0, truncated: 0 }) {
  if (depth > LIMITS.depth || value === null || value === undefined) return null;
  budget.nodes += 1;
  if (budget.nodes > LIMITS.nodes) {
    budget.truncated += 1;
    return null;
  }
  if (typeof value === 'string') return scrub(value);
  if (typeof value === 'number') return finiteOrNull(value);
  if (typeof value === 'boolean') return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return null;
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const clean = sanitize(item, depth + 1, budget);
      if (clean !== null) out.push(clean);
    }
    return out;
  }
  if (isRecord(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (DROP_KEYS.has(key) || key.startsWith('_')) continue;
      out[key] = sanitize(item, depth + 1, budget);
      if (out[key] === null && !isRecord(item) && !Array.isArray(item)) delete out[key];
    }
    return out;
  }
  return null;
}

function capped(list, limit, name, stats) {
  const rows = Array.isArray(list) ? list : [];
  if (rows.length <= limit) return rows;
  stats.truncatedCollections = stats.truncatedCollections || {};
  stats.truncatedCollections[name] = { kept: limit, total: rows.length };
  return rows.slice(0, limit);
}

function compactViews(rows) {
  return (Array.isArray(rows) ? rows : []).slice(0, LIMITS.views).map((row) => {
    const pose = isRecord(row?.pose) ? row.pose : {};
    const transform = isRecord(row?.transform) ? row.transform : null;
    return {
      photoId: scrub(row?.photoId) || null,
      sha256: HEX64.test(text(row?.sha256)) ? text(row.sha256).toLowerCase() : null,
      kind: WHOLE_KINDS.has(row?.kind) ? row.kind : null,
      w: intOrNull(row?.w), h: intOrNull(row?.h),
      status: row?.status === 'registered' ? 'registered' : 'uncertain',
      reasons: textList(row?.reasons),
      iou: finiteOrNull(row?.iou), initialIoU: finiteOrNull(row?.initialIoU),
      pose: { az: finiteOrNull(pose.az), el: finiteOrNull(pose.el), roll: finiteOrNull(pose.roll) ?? 0 },
      transform: transform ? {
        scale: finiteOrNull(transform.scale), dx: finiteOrNull(transform.dx),
        dy: finiteOrNull(transform.dy), roll: finiteOrNull(transform.roll),
      } : null,
      observationCount: intOrNull(row?.observationCount) ?? 0,
    };
  });
}

function forceIdentity(value) {
  if (Array.isArray(value)) { for (const item of value) forceIdentity(item); return; }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'identityAccepted') value[key] = false;
    else forceIdentity(item);
  }
}

export async function loadModules(specs, errors, seen) {
  const loaded = {};
  for (const [name, file, exportName] of specs) {
    let mod;
    try {
      mod = await import(new URL(file, import.meta.url).href);
    } catch {
      addIssues(errors, seen, [{ code: 'module-unavailable', msg: `${name} 组件不可用：${file}` }], 'modules');
      return null;
    }
    if (typeof mod?.[exportName] !== 'function') {
      addIssues(errors, seen, [{ code: 'module-missing-export', msg: `${file} 未导出 ${exportName}` }], 'modules');
      return null;
    }
    loaded[name] = mod[exportName];
  }
  return loaded;
}

function modelIds(model) {
  const ids = [];
  for (const part of Array.isArray(model?.parts) ? model.parts : []) {
    if (isRecord(part) && typeof part.id === 'string' && part.id.trim()) ids.push(part.id);
  }
  return ids;
}

function checkOptions(model, photoSet, catalog, options) {
  const errors = [];
  const opts = isRecord(options) ? options : {};
  if (!isRecord(model) || !Array.isArray(model.parts)) errors.push({ code: 'model-invalid', msg: 'model 必须是含 parts 数组的对象' });
  if (!isRecord(photoSet) || !Array.isArray(photoSet.photos)) errors.push({ code: 'photos-invalid', msg: 'photoSet 必须是含 photos 数组的对象' });
  if (!isRecord(catalog) || !isRecord(catalog.parts)) errors.push({ code: 'catalog-invalid', msg: 'catalog 必须含 parts 表' });
  if (typeof opts.dir !== 'string' || !opts.dir.trim()) errors.push({ code: 'dir-missing', msg: '必须提供照片根目录' });
  if (opts.maskDir !== undefined && (typeof opts.maskDir !== 'string' || !opts.maskDir.trim())) errors.push({ code: 'mask-dir-invalid', msg: '--mask-dir 必须是非空路径' });
  if (!HEX64.test(text(opts.modelSha256))) errors.push({ code: 'model-sha-invalid', msg: 'modelSha256 必须是模型文件字节的 SHA-256' });
  if (!Number.isInteger(opts.maxTrials) || opts.maxTrials < 0 || opts.maxTrials > 100) {
    errors.push({ code: 'max-trials-invalid', msg: 'maxTrials 必须是 0..100 的整数' });
  }
  if (opts.partId !== undefined && (typeof opts.partId !== 'string' || !opts.partId.trim())) {
    errors.push({ code: 'part-id-invalid', msg: '--part-id 必须是非空实例编号' });
  }
  const alternatives = opts.alternatives === undefined ? [] : opts.alternatives;
  if (!Array.isArray(alternatives) || alternatives.some((v) => typeof v !== 'string' || !v.trim())) {
    errors.push({ code: 'alternatives-invalid', msg: '--alternatives 必须是逗号分隔的零件号列表' });
  }
  if (alternatives.length && (opts.partId === undefined || opts.partId === null)) {
    errors.push({ code: 'alternatives-require-part-id', msg: '--alternatives 必须与 --part-id 同时使用' });
  }
  if (errors.length) return { errors, opts: null };
  const ids = new Set(modelIds(model));
  if (opts.partId !== undefined && !ids.has(opts.partId)) {
    errors.push({ code: 'part-id-unknown', msg: '指定的实例编号不在模型中' });
  }
  for (const design of alternatives) {
    if (!Object.prototype.hasOwnProperty.call(catalog.parts, design)) {
      errors.push({ code: 'alternative-unknown', msg: '指定的替代零件号不在目录中' });
    }
  }
  return { errors, opts: { ...opts, alternatives: [...new Set(alternatives)] } };
}

/**
 * 只读纠错建议编排。所有阶段都使用新鲜运行结果，任何失败或畸形输出都立即失败关闭。
 */
export async function suggestCorrections(model, photoSet, catalog, options = {}) {
  const checked = checkOptions(model, photoSet, catalog, options);
  const errors = [];
  const warnings = [];
  const seen = new Set();
  const sanitizeBudget = { nodes: 0, truncated: 0 };
  const sha = HEX64.test(text(options?.modelSha256)) ? text(options.modelSha256).toLowerCase() : null;
  const opts = checked.opts || {};
  const stats = {
    reviewBudget: 0,
    trialBudget: Number.isInteger(opts.maxTrials) ? opts.maxTrials : null,
    budgetNote: 'Phase34 复核固定以 maxTrials=0 只取候选与锁定，不消耗本命令的试换预算；本命令预算由 --max-trials 控制。',
    stages: {},
    skipped: {},
    repeatedIssues: 0,
  };
  const report = {
    views: [], targets: [], trials: [], comparisons: [], decisions: [], actions: [],
  };
  const repeat = (rows, stage) => {
    stats.repeatedIssues += addIssues(warnings, seen, rows, stage);
  };
  let fieldAudit = null;
  const finalize = (ok) => ({
    format: FORMAT,
    ok: ok === true && errors.length === 0,
    modelSha256: sha,
    errors: errors.slice(0, LIMITS.issues),
    warnings: warnings.slice(0, LIMITS.issues),
    stats: { ...stats, sanitizedNodesTruncated: sanitizeBudget.truncated },
    views: report.views,
    targets: report.targets,
    trials: report.trials,
    comparisons: report.comparisons,
    decisions: report.decisions,
    actions: report.actions,
    ...(fieldAudit ? { fieldAudit } : {}),
    limitations: fieldAudit ? [...LIMITATIONS, FIELD_LIMITATION] : [...LIMITATIONS],
    applied: 0,
    identityAccepted: false,
  });
  const stop = () => finalize(false);

  for (const issue of checked.errors) addIssues(errors, seen, [issue], 'options');
  if (checked.errors.length) return stop();

  let parsedFields = null;
  let fieldModules = null;
  if (hasFieldOption(options)) {
    fieldModules = await loadFieldModules(loadModules, errors, seen);
    if (!fieldModules) return stop();
    parsedFields = parseFieldScope(model, options, sha, fieldModules);
    if (!parsedFields) {
      addIssues(errors, seen, [{ code: 'field-constraints-unavailable', msg: '字段声明校验组件没有返回合法结果' }], 'field-constraints');
      return stop();
    }
    stats.fieldConstraints = { entries: Array.isArray(parsedFields.entries) ? parsedFields.entries.length : 0 };
    for (const issue of parsedFields.errors) addIssues(errors, seen, [issue], 'field-constraints');
    for (const issue of parsedFields.warnings) repeat([issue], 'field-constraints');
    if (!parsedFields.ok || parsedFields.errors.length) return stop();
  }

  const fresh = await loadFreshCorrectionContext(model, photoSet, catalog, opts, {
    errors, warnings, seen, stats, views: report.views,
  });
  if (!fresh) return stop();
  const { review, locations, contexts } = fresh;

  const stage = await loadModules([
    ['plan', './correction-plan.js', 'planCorrections'],
    ['rank', './correction-plan.js', 'rankCorrections'],
    ['trials', './correction-trials.js', 'trialCorrections'],
    ['visual', './correction-evidence.js', 'compareCorrectionEvidence'],
  ], errors, seen);
  if (!stage) return stop();

  // 阶段三：C 诊断并生成请求。
  let plan;
  try {
    plan = stage.plan(model, catalog, { review, locations, contexts, partId: opts.partId, alternatives: opts.alternatives });
  } catch {
    addIssues(errors, seen, [{ code: 'plan-stage-failed', msg: '纠错诊断阶段执行失败' }], 'plan');
    return stop();
  }
  stats.stages.plan = {
    ok: plan?.ok === true, targets: Array.isArray(plan?.targets) ? plan.targets.length : 0,
    requests: Array.isArray(plan?.requests) ? plan.requests.length : 0,
  };
  if (!isRecord(plan) || plan.ok !== true || !Array.isArray(plan.targets)
    || !Array.isArray(plan.requests) || !Array.isArray(plan.errors)) {
    addIssues(errors, seen, [{ code: 'plan-invalid', msg: '纠错诊断未返回合法结果' }], 'plan');
    addIssues(errors, seen, plan?.errors, 'plan');
    return stop();
  }
  stats.repeatedIssues += addIssues(errors, seen, plan.errors, 'plan');
  repeat(plan.warnings, 'plan');
  if (plan.errors.length) return stop();
  const targetsById = new Map();
  for (const target of plan.targets) {
    if (!isRecord(target) || typeof target.partId !== 'string' || targetsById.has(target.partId)
      || typeof target.locked !== 'boolean' || typeof target.selected !== 'boolean' || !Array.isArray(target.reasons)) {
      addIssues(errors, seen, [{ code: 'plan-target-malformed', msg: '诊断目标缺少实例编号、锁定/选择标记或原因数组' }], 'plan');
      return stop();
    }
    targetsById.set(target.partId, target);
  }
  if (opts.partId === undefined) {
    for (const id of modelIds(model)) {
      if (!targetsById.has(id)) {
        addIssues(errors, seen, [{ code: 'plan-target-missing', msg: '诊断目标未覆盖模型实例', partId: id }], 'plan');
        return stop();
      }
    }
  } else if (targetsById.size !== 1 || !targetsById.has(opts.partId)) {
    addIssues(errors, seen, [{ code: 'plan-target-scope-invalid', msg: '显式实例没有对应唯一的诊断目标', partId: opts.partId }], 'plan');
    return stop();
  }
  for (const request of plan.requests) {
    const target = isRecord(request) ? targetsById.get(request.partId) : null;
    if (!target || !target.selected || target.locked || !Array.isArray(request.candidates)) {
      addIssues(errors, seen, [{ code: 'plan-request-invalid', msg: '请求只能来自未锁定的已选目标', partId: text(request?.partId) }], 'plan');
      return stop();
    }
  }
  report.targets = capped(sanitize(plan.targets, 0, sanitizeBudget), LIMITS.targets, 'targets', stats);

  // 阶段四：A 真实试换（预算只对 A 生效）。
  let physical;
  try {
    physical = stage.trials(model, catalog, plan.requests, {
      maxTrials: opts.maxTrials,
      ...physicalFieldOptions(options, sha, opts.observations ?? null),
    });
  } catch {
    addIssues(errors, seen, [{ code: 'physical-stage-failed', msg: '物理试换阶段执行失败' }], 'physical');
    return stop();
  }
  stats.stages.physical = {
    ok: physical?.ok === true, trials: Array.isArray(physical?.trials) ? physical.trials.length : 0,
    evaluated: intOrNull(physical?.stats?.evaluated), budget: opts.maxTrials,
  };
  if (!isRecord(physical) || physical.ok !== true || !Array.isArray(physical.trials)
    || !Array.isArray(physical.errors) || !isRecord(physical.stats)) {
    addIssues(errors, seen, [{ code: 'physical-invalid', msg: '物理试换未返回合法结果' }], 'physical');
    addIssues(errors, seen, physical?.errors, 'physical');
    return stop();
  }
  stats.repeatedIssues += addIssues(errors, seen, physical.errors, 'physical');
  repeat(physical.warnings, 'physical');
  if (physical.errors.length) return stop();
  const trialIds = new Set();
  const feasibleTrials = [];
  for (const trial of physical.trials) {
    if (!isRecord(trial) || typeof trial.trialId !== 'string' || typeof trial.partId !== 'string'
      || !TRIAL_STATUSES.has(trial.status) || !isRecord(trial.after) || typeof trial.after.part !== 'string'
      || trialIds.has(trial.trialId) || trial.identityAccepted === true) {
      addIssues(errors, seen, [{ code: 'physical-trial-malformed', msg: '试换行缺少合法编号、实例、状态或目标姿态' }], 'physical');
      return stop();
    }
    trialIds.add(trial.trialId);
    if (trial.status === 'feasible') feasibleTrials.push(trial);
  }
  const evaluated = physical.stats.evaluated;
  const feasibleCount = feasibleTrials.length;
  if (!Number.isInteger(evaluated) || evaluated < 0 || evaluated > opts.maxTrials
    || evaluated > physical.trials.length || feasibleCount > evaluated
    || (opts.maxTrials === 0 && (evaluated !== 0 || feasibleCount !== 0))) {
    addIssues(errors, seen, [{ code: 'trial-budget-violation', msg: '实际试换计数与预算或试换行不一致' }], 'physical');
    return stop();
  }
  let fieldChecks = null;
  if (parsedFields) {
    const guarded = verifyPhysicalFieldGuard(physical, physical.trials, model);
    for (const issue of guarded.errors) addIssues(errors, seen, [issue], 'physical');
    if (!guarded.ok) return stop();
    fieldChecks = guarded.checks;
    const audit = buildScopedFieldAudit(fieldModules.fieldAudit, model, parsedFields, {
      observations: opts.observations ?? null, review, locations,
    }, fieldChecks);
    for (const issue of audit.errors) addIssues(errors, seen, [issue], 'field-audit');
    if (!audit.ok) return stop();
    fieldAudit = audit.audit;
    for (const issue of fieldAbstentionWarnings(fieldChecks, feasibleCount)) repeat([issue], 'field-constraints');
  }
  const exclusionRows = Array.isArray(physical.exclusions) ? physical.exclusions : [];
  stats.stages.physical.exclusions = capped(sanitize(exclusionRows, 0, sanitizeBudget), LIMITS.trials, 'physicalExclusions', stats);
  stats.stages.physical.excludedTargets = intOrNull(physical.stats.excludedTargets) ?? exclusionRows.length;
  if (fieldChecks) stats.stages.physical.fieldChecks = fieldChecks;
  const exclusionByPart = new Map();
  for (const row of exclusionRows) {
    if (isRecord(row) && typeof row.partId === 'string') exclusionByPart.set(row.partId, row);
  }
  const requestedIds = [...new Set((Array.isArray(plan.requests) ? plan.requests : [])
    .map((row) => (isRecord(row) ? row.partId : null)).filter((id) => typeof id === 'string'))];
  stats.stages.physical.excludedRequests = capped(requestedIds
    .filter((id) => exclusionByPart.has(id))
    .map((id) => ({
      partId: id,
      code: scrub(exclusionByPart.get(id).code) || 'excluded',
      msg: scrub(exclusionByPart.get(id).msg) || '物理试换未执行',
    })), LIMITS.targets, 'excludedRequests', stats);
  report.trials = capped(sanitize(physical.trials, 0, sanitizeBudget), LIMITS.trials, 'trials', stats);

  // 阶段五：B 只对可行试换做同帧同相机比对。
  let visual;
  try {
    visual = stage.visual(model, catalog, contexts, feasibleTrials);
  } catch {
    addIssues(errors, seen, [{ code: 'visual-stage-failed', msg: '视觉证据阶段执行失败' }], 'visual');
    return stop();
  }
  stats.stages.visual = {
    ok: visual?.ok === true, comparisons: Array.isArray(visual?.comparisons) ? visual.comparisons.length : 0,
    feasible: feasibleTrials.length,
  };
  if (!isRecord(visual) || visual.ok !== true || !Array.isArray(visual.comparisons)
    || !Array.isArray(visual.errors)) {
    addIssues(errors, seen, [{ code: 'visual-invalid', msg: '视觉证据未返回合法结果' }], 'visual');
    addIssues(errors, seen, visual?.errors, 'visual');
    return stop();
  }
  stats.repeatedIssues += addIssues(errors, seen, visual.errors, 'visual');
  repeat(visual.warnings, 'visual');
  if (visual.errors.length) return stop();
  const byTrialId = new Map(feasibleTrials.map((trial) => [trial.trialId, trial]));
  const comparisonIds = new Set();
  for (const row of visual.comparisons) {
    const trial = isRecord(row) ? byTrialId.get(row.trialId) : null;
    if (!trial || comparisonIds.has(row.trialId) || !VERDICTS.has(row.verdict)
      || row.partId !== trial.partId || !Array.isArray(row.views)) {
      addIssues(errors, seen, [{ code: 'visual-comparison-malformed', msg: '视觉比对与可行试换不是一对一关系' }], 'visual');
      return stop();
    }
    comparisonIds.add(row.trialId);
  }
  if (comparisonIds.size !== byTrialId.size) {
    addIssues(errors, seen, [{ code: 'visual-comparison-incomplete', msg: '存在没有视觉比对的可行试换' }], 'visual');
    return stop();
  }
  report.comparisons = capped(sanitize(visual.comparisons, 0, sanitizeBudget), LIMITS.comparisons, 'comparisons', stats);

  // 阶段六：C 排名，只使用完整的三段结果。
  let ranked;
  try {
    ranked = stage.rank(plan, physical, visual);
  } catch {
    addIssues(errors, seen, [{ code: 'rank-stage-failed', msg: '结果排名阶段执行失败' }], 'rank');
    return stop();
  }
  stats.stages.rank = {
    ok: ranked?.ok === true, decisions: Array.isArray(ranked?.decisions) ? ranked.decisions.length : 0,
    actions: Array.isArray(ranked?.actions) ? ranked.actions.length : 0,
  };
  if (!isRecord(ranked) || ranked.ok !== true || !Array.isArray(ranked.decisions)
    || !Array.isArray(ranked.actions) || !Array.isArray(ranked.errors)) {
    addIssues(errors, seen, [{ code: 'rank-invalid', msg: '结果排名未返回合法结果' }], 'rank');
    addIssues(errors, seen, ranked?.errors, 'rank');
    return stop();
  }
  stats.repeatedIssues += addIssues(errors, seen, ranked.errors, 'rank');
  repeat(ranked.warnings, 'rank');
  if (ranked.errors.length) return stop();
  const decisionIds = new Set();
  const improvedIds = new Set(visual.comparisons.filter((row) => row.verdict === 'improved').map((row) => row.trialId));
  for (const decision of ranked.decisions) {
    if (!isRecord(decision) || typeof decision.partId !== 'string' || !targetsById.has(decision.partId)
      || decisionIds.has(decision.partId) || !Array.isArray(decision.reasons)) {
      addIssues(errors, seen, [{ code: 'rank-decision-malformed', msg: '决策行缺少合法实例、原因或重复出现' }], 'rank');
      return stop();
    }
    decisionIds.add(decision.partId);
    if (decision.status === 'review-candidate' && (!improvedIds.has(decision.trialId)
      || byTrialId.get(decision.trialId)?.partId !== decision.partId)) {
      addIssues(errors, seen, [{ code: 'rank-unsupported-candidate', msg: '复核候选缺少同实例的多视角改进证据', partId: decision.partId }], 'rank');
      return stop();
    }
  }
  if (decisionIds.size !== targetsById.size) {
    addIssues(errors, seen, [{ code: 'rank-decision-incomplete', msg: '决策未覆盖全部诊断目标' }], 'rank');
    return stop();
  }
  report.decisions = capped(sanitize(ranked.decisions, 0, sanitizeBudget), LIMITS.decisions, 'decisions', stats);
  report.actions = capped(sanitize(ranked.actions, 0, sanitizeBudget), LIMITS.actions, 'actions', stats);
  forceIdentity([report.targets, report.trials, report.comparisons, report.decisions, report.actions]);
  stats.repeatedIssues = Math.min(stats.repeatedIssues, 999);
  return finalize(true);
}

export default suggestCorrections;
