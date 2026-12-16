/**
 * 只读跨组件依赖闭包联合纠错建议编排（Phase 38 D）。
 *
 * 与 Phase 37 组纠错共享全部新鲜输入加载、诊断净化、试换/证据/排名校验与报告出口；
 * 本文件只加入 Phase 38 独有的种子、闭包、边界扣合对与跨引用校验，不复制整条 runner。
 *
 * 输入永远是新鲜运行：复核（零预算）→ 定位（一次登记帧）→ 联合诊断 → 联合试换 →
 * 完整联合轮廓证据 → 排名。任何阶段缺失、报错或结果形状不合法都立即失败关闭，
 * 不拼接旧报告、不接受注入阶段、不承认身份、不写盘、不改模型。
 */
import { loadFreshCorrectionContext, loadModules } from './suggest-corrections.js';
import {
  HEX64, isRecord, text, intOrNull, byString, cleanId,
  Stop, makeSink, forceIdentity, cleanAll, optionsCheck,
  validateGroups, validateTrials, validateComparisons, validateRanked,
  GROUPS, GROUP_PREFIX,
} from './suggest-group-corrections.js';
import {
  hasFieldOption, loadFieldModules, parseFieldScope, physicalFieldOptions,
  verifyPhysicalFieldGuard, buildScopedFieldAudit, fieldAbstentionWarnings, FIELD_LIMITATION,
} from './field-report.js';

const FORMAT = 'brickkit-joint-corrections/1';
const EXTRA_ISSUE_KEYS = ['mechanismId'];
const INJECTED_OPTION_KEYS = new Set([
  'plan', 'physical', 'visual', 'ranked', 'report', 'reports', 'trials',
  'comparisons', 'decisions', 'actions', 'seeds', 'groups', 'views',
  'stages', 'contexts', 'review', 'locations', 'closure', 'blockers',
]);
const LIMITATIONS = Object.freeze([
  '本命令只生成供人工复核的跨组件联合纠错建议，不会自动改模、不确认零件身份，也不改变已有校验结论。',
  '自然种子先按声明的结构单元与扣合关系做依赖闭包，整个联合作为唯一刚体试换；不会单独编辑任何成员或拆开机构。',
  '所有复核、定位、依赖闭包、试换与轮廓证据都本次重新计算；不接受预先导出的中间报告或注入阶段。',
  '只有至少两个独立朝向的已登记视角支持、且没有任何视角明显退化时，才可能出现复核候选。',
  '试换预算是上限，实际执行次数以统计中的 evaluated 为准；预算为零时如实返回空建议。',
  '闭合受阻、机构保护、外部依赖或证据不足都会保留结构化原因并弃权，不会被静默过滤或强制解锁。',
]);

function jointOptionsCheck(model, photoSet, catalog, options) {
  const base = optionsCheck(model, photoSet, catalog, options);
  const opts = isRecord(options) ? options : {};
  for (const key of Object.keys(opts)) {
    if (INJECTED_OPTION_KEYS.has(key)) {
      base.errors.push({ code: 'injected-stage', msg: `不接受调用方提供的中间结果 ${key}` });
    }
  }
  return base;
}

function issueRefsValid(row) {
  for (const key of ['groupId', 'partId', 'mechanismId', 'trialId', 'photoId']) {
    if (row[key] !== undefined && row[key] !== null && !cleanId(row[key])) return false;
  }
  return true;
}

function validateIssue(row, sink, stage, groupId) {
  if (!isRecord(row) || !cleanId(row.code) || typeof row.msg !== 'string' || !row.msg.trim() || !issueRefsValid(row)) {
    sink.fail('issue-malformed', '诊断信息缺少合法编号或说明', stage, { groupId: groupId || '' });
  }
}

/** 校验所有自然种子行与引用；种子编号保持原样，不用规范编号替换。 */
function validateSeeds(plan, groups, modelIdSet, sink, stats) {
  if (!Array.isArray(plan.seeds)) sink.fail('seeds-invalid', '联合诊断必须报告全部自然种子', 'plan');
  const groupIds = new Set(groups.map((g) => g.groupId));
  const seen = new Set();
  const byBaselineCode = {};
  let expanded = 0;
  for (const row of plan.seeds) {
    if (!isRecord(row)) sink.fail('seed-malformed', '种子报告行不是对象', 'plan');
    const seedId = cleanId(row.groupId);
    const source = cleanId(row.source);
    if (!seedId || !GROUPS.has(source) || !seedId.startsWith(GROUP_PREFIX[source])) {
      sink.fail('seed-id-invalid', '种子编号或来源不合法', 'plan', { groupId: seedId || '' });
    }
    if (seen.has(seedId)) sink.fail('seed-duplicate', '种子编号重复', 'plan', { groupId: seedId });
    seen.add(seedId);
    if (!Array.isArray(row.memberIds) || row.memberIds.length < 1
      || row.memberIds.some((id) => !cleanId(id) || !modelIdSet.has(id))
      || new Set(row.memberIds).size !== row.memberIds.length
      || [...row.memberIds].sort(byString).some((id, i) => id !== row.memberIds[i])) {
      sink.fail('seed-members-invalid', '种子成员必须是已排序且唯一的模型实例', 'plan', { groupId: seedId });
    }
    if (!Array.isArray(row.aliases) || row.aliases.some((a) => typeof a !== 'string' || !cleanId(a))) {
      sink.fail('seed-aliases-invalid', '种子别名必须是编号数组', 'plan', { groupId: seedId });
    }
    if (row.baselineCode !== null && typeof row.baselineCode !== 'string') {
      sink.fail('seed-baseline-invalid', '基线原因码必须是字符串或 null', 'plan', { groupId: seedId });
    }
    const closureGroupId = row.closureGroupId === null ? null : cleanId(row.closureGroupId);
    if (row.closureGroupId !== null && closureGroupId === null) {
      sink.fail('seed-closure-invalid', '闭合组编号必须是合法编号或 null', 'plan', { groupId: seedId });
    }
    if (closureGroupId && !groupIds.has(closureGroupId)) {
      sink.fail('seed-closure-unknown', '种子引用了不存在的闭合组', 'plan', { groupId: seedId });
    }
    if (typeof row.expanded !== 'boolean') {
      sink.fail('seed-expanded-invalid', '种子必须声明是否扩展', 'plan', { groupId: seedId });
    }
    if (!Array.isArray(row.addedMemberIds) || row.addedMemberIds.some((id) => !cleanId(id) || !modelIdSet.has(id))) {
      sink.fail('seed-added-invalid', '新增成员必须是真实模型实例', 'plan', { groupId: seedId });
    }
    if (!Array.isArray(row.blockers)) {
      sink.fail('seed-blockers-invalid', '种子阻断原因必须是数组', 'plan', { groupId: seedId });
    }
    for (const blocker of row.blockers) validateIssue(blocker, sink, 'plan', seedId);
    if (row.expanded) {
      expanded += 1;
      if (!row.addedMemberIds.length) sink.fail('seed-expanded-empty', '声明扩展却没有新增成员', 'plan', { groupId: seedId });
    } else if (row.addedMemberIds.length) {
      sink.fail('seed-unexpanded-added', '未扩展种子不得有新增成员', 'plan', { groupId: seedId });
    }
    const key = row.baselineCode === null ? 'null' : row.baselineCode;
    if (!/^[\w:.+-]+$/.test(key)) sink.fail('seed-baseline-code-invalid', '基线原因码含非法字符', 'plan', { groupId: seedId });
    byBaselineCode[key] = (byBaselineCode[key] || 0) + 1;
    if (closureGroupId) {
      const group = groups.find((g) => g.groupId === closureGroupId);
      if (!group.seedGroupIds.includes(seedId) && !row.aliases.some((a) => group.seedGroupIds.includes(a))) {
        sink.fail('seed-group-reference-broken', '种子与闭合组之间缺少双向引用', 'plan', { groupId: seedId });
      }
    }
  }
  stats.seeds = { reported: seen.size, expanded, byBaselineCode };
  return plan.seeds;
}

/** 校验联合组独有的闭包字段、追溯步骤与结构化阻断。 */
function validateJointGroups(groups, sink) {
  for (const group of groups) {
    const at = { groupId: group.groupId };
    if (!Array.isArray(group.seedMemberIds)
      || group.seedMemberIds.some((id) => !cleanId(id) || !group.memberIds.includes(id))) {
      sink.fail('group-seed-members-invalid', '联合组必须保留原始种子成员', 'plan', at);
    }
    if (!Array.isArray(group.seedGroupIds) || !group.seedGroupIds.length
      || group.seedGroupIds.some((id) => !cleanId(id))) {
      sink.fail('group-seed-ids-invalid', '联合组必须列出合并的种子编号及规范编号', 'plan', at);
    }
    if (!group.seedGroupIds.includes(group.groupId)) {
      sink.fail('group-canonical-id-missing', '规范编号必须出现在合并的种子编号集合中', 'plan', at);
    }
    if (!Array.isArray(group.componentIds) || group.componentIds.some((id) => !cleanId(id))) {
      sink.fail('group-component-ids-invalid', '声明的结构单元编号必须是字符串数组', 'plan', at);
    }
    if (!Array.isArray(group.addedMemberIds)
      || group.addedMemberIds.some((id) => !cleanId(id) || !group.memberIds.includes(id))) {
      sink.fail('group-added-members-invalid', '扩展成员必须属于完整联合成员集', 'plan', at);
    }
    const union = [...new Set([...group.seedMemberIds, ...group.addedMemberIds])].sort(byString);
    if (!sameMembers(union, group.memberIds)) {
      sink.fail('group-union-incomplete', '组成员必须是种子与扩展成员的完整并集', 'plan', at);
    }
    if (!Array.isArray(group.steps) || group.steps.length < group.addedMemberIds.length) {
      sink.fail('group-steps-invalid', '每个新增成员必须各有一条可追溯步骤', 'plan', at);
    }
    const stepped = new Set();
    for (const step of group.steps) {
      if (!isRecord(step) || !cleanId(step.kind) || !cleanId(step.partId)
        || (step.fromId !== undefined && !cleanId(step.fromId))
        || (step.componentId !== undefined && !cleanId(step.componentId))) {
        sink.fail('group-step-invalid', '追溯步骤缺少合法字段', 'plan', at);
      }
      if (group.addedMemberIds.includes(step.partId)) {
        if (stepped.has(step.partId)) sink.fail('group-step-duplicate', '同一新增成员的追溯步骤重复', 'plan', at);
        stepped.add(step.partId);
      } else if (!group.seedMemberIds.includes(step.partId)) {
        sink.fail('group-step-unexpected', '追溯步骤必须对应真实成员', 'plan', at);
      }
    }
    if (group.addedMemberIds.some((id) => !stepped.has(id))) {
      sink.fail('group-step-missing', '有新增成员缺少追溯步骤', 'plan', at);
    }
    if (!Array.isArray(group.blockers)) {
      sink.fail('group-blockers-invalid', '联合组必须声明结构化阻断原因数组', 'plan', at);
    }
    for (const blocker of group.blockers) validateIssue(blocker, sink, 'plan', group.groupId);
  }
}

function sameMembers(a, b) {
  return a.length === b.length && a.every((v) => b.includes(v));
}

/** 可行联合试换必须给出完整的外部支撑边界扣合对重解。 */
function validateBoundaryPairs(physical, requests, modelIdSet, sink) {
  const requested = new Map(requests.map((row) => [row.groupId, row]));
  for (const trial of physical.trials) {
    if (trial.status !== 'feasible') continue;
    const at = { trialId: trial.trialId };
    if (!Array.isArray(trial.boundaryPairs) || !trial.boundaryPairs.length) {
      sink.fail('boundary-pairs-missing', '可行联合试换必须声明外部支撑边界扣合对', 'physical', at);
    }
    const memberIds = requested.get(trial.groupId)?.memberIds ?? trial.memberIds;
    const memberSet = new Set(memberIds);
    for (const pair of trial.boundaryPairs) {
      if (!isRecord(pair) || !cleanId(pair.memberId) || !cleanId(pair.outsideId)
        || !memberSet.has(pair.memberId) || memberSet.has(pair.outsideId)
        || !modelIdSet.has(pair.outsideId)
        || !Array.isArray(pair.before) || !Array.isArray(pair.after)
        || !pair.before.length || pair.after.length < pair.before.length) {
        sink.fail('boundary-pair-weakened', '边界扣合对不得丢失真实外部支撑接触（允许新增额外咬合）', 'physical', at);
      }
      for (const end of [pair.before, pair.after]) {
        for (const connector of end) {
          if (!isRecord(connector) || !Number.isInteger(connector.stud) || connector.stud < 0
            || !Number.isInteger(connector.receptor) || connector.receptor < 0
            || (connector.under !== undefined && typeof connector.under !== 'boolean')) {
            sink.fail('boundary-connector-invalid', '边界连接器索引必须是非负整数', 'physical', at);
          }
        }
      }
    }
  }
}

/** 出口前校验所有跨阶段编号引用；任何一个断链都立即失败关闭。 */
function validateJoins(seeds, groups, trials, comparisons, decisions, actions, sink) {
  const groupIds = new Set(groups.map((g) => g.groupId));
  const trialIds = new Set(trials.map((t) => t.trialId));
  const feasibleIds = new Set(trials.filter((t) => t.status === 'feasible').map((t) => t.trialId));
  const seedIds = new Set(seeds.map((s) => s.groupId));
  for (const seed of seeds) {
    if (seed.closureGroupId && !groupIds.has(seed.closureGroupId)) {
      sink.fail('join-seed-closure', '种子闭合引用没有对应的联合组', 'report', { groupId: seed.groupId });
    }
  }
  for (const group of groups) {
    for (const id of group.seedGroupIds) {
      if (!seedIds.has(id) && !groups.some((g) => g.groupId === id)) {
        sink.fail('join-group-seed', '联合组合并引用了未知种子', 'report', { groupId: group.groupId });
      }
    }
  }
  for (const trial of trials) {
    if (!groupIds.has(trial.groupId)) sink.fail('join-trial-group', '试换引用了未报告的组', 'report', { trialId: trial.trialId });
  }
  for (const comparison of comparisons) {
    if (!trialIds.has(comparison.trialId) || !feasibleIds.has(comparison.trialId)
      || !groupIds.has(comparison.groupId)) {
      sink.fail('join-comparison-trial', '证据比对引用了不存在或不可行的试换', 'report', { trialId: comparison.trialId });
    }
  }
  const decisionIds = new Set();
  for (const decision of decisions) {
    if (!groupIds.has(decision.groupId) || decisionIds.has(decision.groupId)) {
      sink.fail('join-decision-group', '决策必须且只能对应一个已报告的组', 'report', { groupId: decision.groupId });
    }
    decisionIds.add(decision.groupId);
    if (decision.status === 'review-candidate' && (!decision.trialId || !feasibleIds.has(decision.trialId))) {
      sink.fail('join-decision-trial', '复核候选缺少可行试换引用', 'report', { groupId: decision.groupId });
    }
  }
  for (const action of actions) {
    if (!groupIds.has(action.groupId) || (action.trialId !== undefined && !feasibleIds.has(action.trialId))) {
      sink.fail('join-action', '动作引用了未报告的组或试换', 'report', { groupId: action.groupId });
    }
  }
}

/**
 * 跨组件依赖闭包联合纠错建议：所有阶段都是新鲜运行；失败即停，不产生伪成功。
 */
export async function suggestJointCorrections(model, photoSet, catalog, options = {}) {
  const checked = jointOptionsCheck(model, photoSet, catalog, options);
  const errors = [];
  const warnings = [];
  const seen = new Set();
  const views = [];
  const stats = {
    reviewBudget: 0,
    trialBudget: checked.maxTrials,
    budgetNote: '零件复核与依赖闭包固定不消耗试换预算；这里的上限是 --max-trials，实际执行次数见 stats.stages.physical.evaluated。',
    stages: {},
    skipped: {},
    groups: { discovered: 0, reported: 0, selected: 0, requested: 0, omittedByScope: 0, uniqueUnions: 0 },
    seeds: { reported: 0, expanded: 0, byBaselineCode: {} },
    repeatedIssues: 0,
  };
  const sink = makeSink(stats, errors, warnings, seen, views, EXTRA_ISSUE_KEYS);
  const budget = { nodes: 0, truncated: 0, buffers: 0, droppedKeys: 0 };
  const sha = HEX64.test(text(options?.modelSha256)) ? text(options.modelSha256).toLowerCase() : null;
  let parsedFields = null;
  let fieldModules = null;
  let fieldAudit = null;
  const report = { seeds: [], groups: [], trials: [], comparisons: [], decisions: [], actions: [] };
  const finalize = (ok) => {
    const clean = {
      views: cleanAll(views, budget),
      seeds: cleanAll(report.seeds, budget),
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
    const modelParts = (Array.isArray(model?.parts) ? model.parts : []).filter(isRecord);
    const modelIdSet = new Set(modelParts.map((p) => cleanId(p.id)).filter(Boolean));
    if (modelIdSet.size !== modelParts.length) sink.fail('model-id-invalid', '模型实例编号缺失或重复', 'options');

    const fresh = await loadFreshCorrectionContext(model, photoSet, catalog, {
      dir: opts.dir,
      ...(opts.maskDir ? { maskDir: opts.maskDir } : {}),
      observations: opts.observations ?? null,
      regions: opts.regions ?? null,
      modelSha256: sha,
    }, { errors, warnings, seen, stats, views });
    if (!fresh) throw new Stop();
    const { review, locations, contexts } = fresh;

    // 缺失的 Phase 38 组件必须如实失败，不得用空结果冒充通过。
    const stage = await loadModules([
      ['plan', './joint-plan.js', 'planJointCorrections'],
      ['rank', './group-plan.js', 'rankGroupCorrections'],
      ['trials', './joint-trials.js', 'trialJointCorrections'],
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
      sink.fail('plan-stage-failed', '联合诊断阶段执行失败', 'plan');
    }
    // 联合诊断自身处理自然种子选择；此处不做按规范编号的二次过滤。
    const scoped = validateGroups(plan, modelIdSet, null, sink, stats);
    report.groups = scoped.groups;
    stats.groups.uniqueUnions = intOrNull(plan.stats?.groups?.uniqueUnions)
      ?? intOrNull(plan.stats?.uniqueUnions) ?? scoped.groups.length;
    if (opts.groupId && !plan.seeds?.some((s) => s?.groupId === opts.groupId || s?.aliases?.includes(opts.groupId))) {
      sink.fail('group-id-unknown', '指定的自然种子不存在', 'plan', { groupId: opts.groupId });
    }
    report.seeds = validateSeeds(plan, scoped.groups, modelIdSet, sink, stats);
    validateJointGroups(scoped.groups, sink);
    stats.stages.plan = {
      ok: true,
      groups: scoped.groups.length,
      seeds: report.seeds.length,
      requests: scoped.requests.length,
    };

    let physical;
    try {
      physical = stage.trials(model, catalog, scoped.requests, {
        maxTrials: opts.maxTrials,
        observations: opts.observations ?? null,
        ...physicalFieldOptions(options, sha, opts.observations ?? null),
      });
    } catch {
      sink.fail('physical-stage-failed', '联合试换阶段执行失败', 'physical');
    }
    const feasible = validateTrials(physical, scoped.requests, model, opts.maxTrials, sink, stats);
    validateBoundaryPairs(physical, scoped.requests, modelIdSet, sink);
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
        sink.fail('visual-stage-failed', '联合轮廓证据阶段执行失败', 'visual');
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
      sink.fail('rank-stage-failed', '联合结果排名阶段执行失败', 'rank');
    }
    const rankedOk = validateRanked(ranked, report.groups, scoped.requests, report.comparisons, feasible, sink, stats);
    report.decisions = rankedOk.decisions;
    report.actions = rankedOk.actions;
    validateJoins(report.seeds, report.groups, report.trials, report.comparisons,
      report.decisions, report.actions, sink);
    forceIdentity([report.seeds, report.groups, report.trials, report.comparisons, report.decisions, report.actions]);
    stats.repeatedIssues = Math.min(stats.repeatedIssues, 999);
    return finalize(true);
  } catch (e) {
    if (!(e instanceof Stop)) sink.add(errors, [{ code: 'internal-error', msg: '联合纠错流程执行失败' }], 'internal');
    return finalize(false);
  }
}

export default suggestJointCorrections;
