/**
 * `planRepair` 的展示层：把各修复族的原始改动规范成**可读动作**，并把整份计划渲染成文本。
 *
 * 分工（与 `planner.js` 的边界）：
 *   · 本文件**不做搜索、不做任何判据**，只读模型/候选对象；它给出的每个数字都来自上游，
 *     绝不重算「这一步是否合法」——合法性只由 `planner.js` 里的完整 `validate` + 家族审计判定。
 *   · 所有排序与字段顺序必须确定（同一输入 → 逐字相同的步骤文本），否则「稳定重放」验收无从谈起。
 *   · 动作文本用「件号 + 颜色 + 落位」这种照片里看得见的事实描述，不写 `cand-003` 之类黑话：
 *     计划是给人看的，不是给机器看的。
 *
 * 各修复族的 `changes` 形状差别很大（见 docs/plan-repair.md 第 4 节）：
 *   · `visible`（`repair-visible`）：`[{id, op:'edit'|'remove', from:pose, to:pose}]`
 *   · `seam`（`repair/seam`）：`{edited[], removed[], added[], replacement}`
 *   · `hinge`（`repair/hinge`）：`[{id, field:'part'|'at'|'rot'|'pivot'|'axis', from, to}]`，
 *     其中 `pivot/axis` 改的是**机关声明行**而不是零件——用 `diffParts` 比较零件集合只会看到
 *     「零件挪了」，看不到「转轴被重算」。所以这里必须额外接收 `candidate.changes` 的声明级条目。
 */
import { diffParts } from '../repair-visible.js';

/** 参与规划的修复族，顺序即报告里的展示顺序（也是预算分配顺序，必须稳定）。 */
export const PLAN_FAMILIES = Object.freeze(['visible', 'seam', 'hinge']);
/** 族的中文名（报告与文本渲染共用）。 */
export const FAMILY_LABELS = Object.freeze({
  visible: '可见件修复（悬空 / 扣合偏差 / 碰撞）',
  seam: '接缝修复（跨缝重铺）',
  hinge: '铰链修复（杆夹接口 / 转轴）',
});
/** 动作偏序：决定同一件零件多条改动时的展示顺序（也是 headline 选词优先级）。 */
export const ACTION_RANK = Object.freeze(['remove', 'add', 'replace', 'move', 'recolor', 'declare', 'edit']);
/** 动作种类的中文动词。 */
export const ACTION_VERBS = Object.freeze({
  remove: '删除', add: '新增', replace: '换件', move: '移动',
  recolor: '换色', declare: '更新声明', edit: '更新',
});

const pose = (p) => (p ? {
  part: p.part ?? null,
  color: p.color ?? null,
  at: Array.isArray(p.at) ? [...p.at] : null,
  rot: p.rot ?? 0,
  up: p.up ?? '+y',
  snot: p.snot ?? 0,
  step: p.step ?? null,
} : null);

/** 颜色号 → `4(红)`（目录缺失时退回纯数字，绝不因缺目录而抛错）。 */
export function colorLabel(catalog, color) {
  if (color === null || color === undefined) return '—';
  const entry = catalog?.colors?.[String(color)] ?? catalog?.colors?.[color];
  const zh = entry?.zh ?? entry?.name;
  return zh ? `${color}(${zh})` : String(color);
}

/**
 * 单件改动归类。注意顺序：件号 → 落位 → 颜色 → 仅声明。
 * 「仅声明」（`snap` 指向的凸点变了但落位没变）单独一类，因为它在实物上是**同一位置**，
 * 只是记录里记的是另一颗凸点——报告必须让人看出「模型没真的动」。
 */
export function partActionOf(before, after) {
  if (!before) return 'add';
  if (!after) return 'remove';
  if (String(before.part) !== String(after.part)) return 'replace';
  if (JSON.stringify(before.at ?? null) !== JSON.stringify(after.at ?? null)
    || (before.rot ?? 0) !== (after.rot ?? 0)
    || (before.up ?? '+y') !== (after.up ?? '+y')
    || (before.snot ?? 0) !== (after.snot ?? 0)) return 'move';
  if (before.color !== after.color) return 'recolor';
  if (JSON.stringify(before.snap ?? null) !== JSON.stringify(after.snap ?? null)) return 'declare';
  return 'edit';
}

const fieldsOf = (a, b) => {
  const out = [];
  if (String(a.part) !== String(b.part)) out.push('part');
  if (JSON.stringify(a.at ?? null) !== JSON.stringify(b.at ?? null)) out.push('at');
  if ((a.rot ?? 0) !== (b.rot ?? 0)) out.push('rot');
  if ((a.up ?? '+y') !== (b.up ?? '+y')) out.push('up');
  if ((a.snot ?? 0) !== (b.snot ?? 0)) out.push('snot');
  if (a.color !== b.color) out.push('color');
  if (out.length === 0) out.push('snap');
  return out;
};

const atText = (p) => (Array.isArray(p?.at) ? `[${p.at.join(',')}]` : '—');

/**
 * 把一族候选的改动规范成逐条可读记录。
 *
 * @param {object} input
 * @param {string} input.family `visible` / `seam` / `hinge`
 * @param {object} input.candidate 族模块返回的候选（只读；`model` 必须存在）
 * @param {object} input.beforeModel 上一步的模型
 * @param {object} input.afterModel 候选模型（`candidate.model`）
 * @param {object} [input.catalog] 目录（只用于颜色名）
 * @returns {{items:object[], edited:string[], added:string[], removed:string[],
 *   changedIds:string[], declarationChanges:Array}}
 */
export function normalizeChanges({ family, candidate, beforeModel, afterModel, catalog = null }) {
  const beforeById = new Map((beforeModel?.parts ?? []).map((p) => [p.id, p]));
  const afterById = new Map((afterModel?.parts ?? []).map((p) => [p.id, p]));
  const diff = diffParts(beforeModel?.parts ?? [], afterModel?.parts ?? []);
  const items = [];
  for (const id of diff.edited) {
    const a = beforeById.get(id), b = afterById.get(id);
    items.push({
      id, target: 'part', family,
      action: partActionOf(a, b),
      fields: fieldsOf(a, b),
      from: pose(a), to: pose(b),
      color: colorLabel(catalog, b?.color ?? a?.color),
    });
  }
  for (const id of diff.added) {
    items.push({ id, target: 'part', family, action: 'add', fields: [], from: null, to: pose(afterById.get(id)), color: colorLabel(catalog, afterById.get(id)?.color) });
  }
  for (const id of diff.removed) {
    items.push({ id, target: 'part', family, action: 'remove', fields: [], from: pose(beforeById.get(id)), to: null, color: colorLabel(catalog, beforeById.get(id)?.color) });
  }
  // 声明级改动：铰链候选会重算 pivot/axis，而 `diffParts` 只比零件集合，看不到这一层。
  const declarationChanges = [];
  for (const ch of Array.isArray(candidate?.changes) ? candidate.changes : []) {
    if (!ch || typeof ch.id !== 'string') continue;
    if (beforeById.has(ch.id) || afterById.has(ch.id)) continue;   // 零件级改动已由 diffParts 覆盖
    const record = {
      id: ch.id, target: 'declaration', family, action: 'declare',
      fields: typeof ch.field === 'string' ? [ch.field] : [],
      from: ch.from ?? null, to: ch.to ?? null, color: null,
    };
    declarationChanges.push(record);
    items.push(record);
  }
  items.sort((a, b) => (a.target === b.target ? 0 : a.target === 'part' ? -1 : 1)
    || String(a.id).localeCompare(String(b.id))
    || ACTION_RANK.indexOf(a.action) - ACTION_RANK.indexOf(b.action)
    || a.fields.join(',').localeCompare(b.fields.join(',')));
  return {
    items,
    edited: diff.edited,
    added: diff.added,
    removed: diff.removed,
    changedIds: diff.changedIds,
    declarationChanges,
  };
}

/** 单条改动的可读句（报告 `changes[].text` 与文本渲染共用同一份实现）。 */
export function itemText(item, catalog = null) {
  const label = (p) => (p ? `${p.part}${p.color !== null && p.color !== undefined ? `(${colorLabel(catalog, p.color)})` : ''}` : '—');
  switch (item.action) {
    case 'add': return `新增 ${label(item.to)} 于 ${atText(item.to)}（步序 ${item.to?.step ?? '—'}）`;
    case 'remove': return `删除 ${label(item.from)}（原落位 ${atText(item.from)}，步序 ${item.from?.step ?? '—'}）`;
    case 'replace': return `换件 ${label(item.from)} → ${label(item.to)}，落位 ${atText(item.to)}（rot ${item.from?.rot ?? 0}→${item.to?.rot ?? 0}）`;
    case 'move': return `移动 ${label(item.to)} ${atText(item.from)} → ${atText(item.to)}（rot ${item.from?.rot ?? 0}→${item.to?.rot ?? 0}，up ${item.from?.up ?? '+y'}→${item.to?.up ?? '+y'}${item.to?.snot ? `，snot ${item.from?.snot ?? 0}→${item.to.snot}` : ''}）`;
    case 'recolor': return `换色 ${label(item.from)} → ${colorLabel(catalog, item.to?.color)}`;
    case 'declare': return `更新声明 ${item.id} 的 ${item.fields.join('/') || '参数'}${item.to !== null && item.to !== undefined ? ` → ${JSON.stringify(item.to)}` : ''}`;
    default: return `更新 ${label(item.to)}`;
  }
}

/** 步骤主句：先给「做了几件什么动作」，再给第一条改动作为例子（细则在 changes[]）。 */
export function headlineOf(items) {
  if (!items.length) return '无改动';
  const counts = new Map();
  for (const item of items) counts.set(item.action, (counts.get(item.action) ?? 0) + 1);
  const ordered = [...counts.entries()].sort((a, b) => ACTION_RANK.indexOf(a[0]) - ACTION_RANK.indexOf(b[0]));
  const verb = ordered.map(([action, n]) => `${ACTION_VERBS[action] ?? action} ${n} 件`).join(' + ');
  return `${verb}：${items[0].id}`;
}

/**
 * 组装一步的可读记录（planner.js 只调用这一个函数，展示细节全部留在这里）。
 *
 * @param {object} input
 * @param {number} input.index 从 1 开始的步号
 * @param {string} input.family 族名
 * @param {string|null} input.reason 族模块给出的改动理由（中文）
 * @param {object} input.candidate 族候选
 * @param {object} input.beforeModel 上一步的模型
 * @param {object} input.afterModel 候选模型
 * @param {object} input.auditFrom 上一步审计 {validate:{errors,warnings},hinge:{errors,warnings}}
 * @param {object} input.auditTo 本步审计（同一形状）
 * @param {object} [input.catalog] 目录（颜色名）
 * @returns {object} 报告里 `steps[]` 的一条
 */
export function describeStep({ index, family, reason = null, candidate, beforeModel, afterModel, auditFrom, auditTo, catalog = null }) {
  const normalized = normalizeChanges({ family, candidate, beforeModel, afterModel, catalog });
  const changes = normalized.items.map((item) => ({
    id: item.id,
    target: item.target,
    action: item.action,
    fields: [...item.fields],
    part: item.to?.part ?? item.from?.part ?? null,
    color: item.to?.color ?? item.from?.color ?? null,
    atFrom: item.from?.at ?? null,
    atTo: item.to?.at ?? null,
    rotFrom: item.from?.rot ?? null,
    rotTo: item.to?.rot ?? null,
    upFrom: item.from?.up ?? null,
    upTo: item.to?.up ?? null,
    step: item.to?.step ?? item.from?.step ?? null,
    from: item.from,
    to: item.to,
    text: itemText(item, catalog),
  }));
  const counts = (audit) => ({
    errors: audit?.report?.errors?.length ?? 0,
    warnings: audit?.report?.warnings?.length ?? 0,
    hingeErrors: audit?.hingeCompatibility?.errors?.length ?? 0,
    hingeWarnings: audit?.hingeCompatibility?.warnings?.length ?? 0,
    keyErrors: audit?.totals?.errors ?? 0,
    keyWarnings: audit?.totals?.warnings ?? 0,
  });
  const from = counts(auditFrom);
  const to = counts(auditTo);
  return {
    index,
    family,
    familyLabel: FAMILY_LABELS[family] ?? family,
    action: headlineOf(normalized.items),
    reason: typeof reason === 'string' ? reason : null,
    changeCount: changes.length,
    changes,
    edited: [...normalized.edited],
    added: [...normalized.added],
    removed: [...normalized.removed],
    declarationChanges: normalized.declarationChanges.map(({ id, fields, from: f, to: t }) => ({ id, fields: [...fields], from: f, to: t })),
    audit: { errors: to.errors, warnings: to.warnings, hingeErrors: to.hingeErrors, hingeWarnings: to.hingeWarnings },
    delta: {
      errors: [from.errors, to.errors],
      warnings: [from.warnings, to.warnings],
      hingeErrors: [from.hingeErrors, to.hingeErrors],
      hingeWarnings: [from.hingeWarnings, to.hingeWarnings],
      issueKeyErrors: [from.keyErrors, to.keyErrors],
      issueKeyWarnings: [from.keyWarnings, to.keyWarnings],
    },
  };
}

const countText = (counts) => {
  const entries = Object.entries(counts ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.length ? entries.map(([code, n]) => `${code}×${n}`).join(' ') : '无';
};

function issueLines(list, limit = 10) {
  const shown = (Array.isArray(list) ? list : []).slice(0, limit).map((item) => `  - ${item?.code ?? 'unknown'}: ${String(item?.msg ?? '').trim()}`);
  if (Array.isArray(list) && list.length > limit) shown.push(`  - …（还有 ${list.length - limit} 条，见 JSON 报告）`);
  return shown;
}

/**
 * 把整份计划渲染成给人读的文本（CLI 默认输出）。
 *
 * 必含四件事（任务要求）：可读动作、变化、保留率、剩余问题与耗时。
 * @param {object} report `planRepair` 的返回值（可含 `model`；渲染时不读取）
 * @param {object} [opts] `{ catalog }`
 * @returns {string}
 */
export function renderPlanText(report, opts = {}) {
  if (!report || typeof report !== 'object') throw new TypeError('renderPlanText: 需要 planRepair 的报告对象');
  const catalog = opts.catalog ?? null;
  const lines = [];
  lines.push(`修复计划（${report.format ?? 'brickkit-repair-plan'} v${report.version ?? '?'}）`);
  const statusLabel = {
    solved: '已完成（solved）：模型通过全部结构与机构审计',
    partial: '部分完成（partial）：找到了能减问题的连续动作，但仍有剩余问题',
    'no-solution': `未解（no-solution${report.noSolution?.reason ? ` / ${report.noSolution.reason}` : ''}）：分项证据见下方「未解说明」`,
    'invalid-input': '输入无效（invalid-input）',
  }[report.status] ?? String(report.status);
  lines.push(`状态：${statusLabel}`);
  const summary = report.input?.fingerprint?.summary ?? {};
  lines.push(`输入：${report.input?.parts ?? 0} 件 · ${summary.name ?? '（无名模型）'} · ${report.input?.fingerprint?.hash?.slice(0, 12) ?? '?'}`);
  const policy = report.policy ?? {};
  lines.push(`策略：自动保护=${policy.autoProtect ? '开' : '关'} · 手工锁=${policy.locks?.manual?.length ?? policy.lockedIds?.length ?? 0} 件 · 生效锁=${policy.locks?.effective ?? policy.lockedIds?.length ?? 0} 件 · 允许删除=${policy.allowRemove ? '是（破坏性）' : '否'} · 接缝外扩=${policy.seam?.maxExternalExpansion ?? 0} · 校验=${Object.entries(policy.validate ?? {}).map(([k, v]) => `${k}=${v}`).join(',')}`);
  if (policy.locks?.manual?.length) lines.push(`手工锁：${policy.locks.manual.join(', ')}${policy.locks.manual.length > 12 ? ' …' : ''}`);
  const diagnosis = report.diagnosis ?? {};
  lines.push(`诊断：${diagnosis.errors?.length ?? 0} errors / ${diagnosis.warnings?.length ?? 0} warnings · 铰链族 ${diagnosis.hingeCompatibility?.errors?.length ?? 0} errors / ${diagnosis.hingeCompatibility?.warnings?.length ?? 0} warnings`);
  if (diagnosis.errors?.length) lines.push(`  错误码：${countText(diagnosis.codes?.errors)}`);
  if (diagnosis.warnings?.length) lines.push(`  警告码：${countText(diagnosis.codes?.warnings)}`);
  if (diagnosis.visibility) lines.push(`  可见性：visible=${diagnosis.visibility.counts?.visible ?? '?'} uncertain=${diagnosis.visibility.counts?.uncertain ?? '?'} hidden=${diagnosis.visibility.counts?.hidden ?? '?'}（自动保护据此加锁）`);
  const search = report.search ?? {};
  lines.push(`搜索：深度 ${search.depthReached ?? 0}/${search.maxDepth ?? '?'} · 宽度 ${search.beamWidth ?? '?'} · 门禁评估 ${search.evaluations ?? 0}/${search.maxEvaluations ?? '?'} · 族评估 ${search.familyEvaluations ?? 0}/${search.maxFamilyEvaluations ?? '?'} · 已访问状态 ${search.statesVisited ?? 0} · 接受 ${search.statesAccepted ?? 0} · 预算耗尽=${search.budgetExhausted ? '是' : '否'}${search.truncated ? '（truncated）' : ''}`);
  const steps = Array.isArray(report.steps) ? report.steps : [];
  if (steps.length) {
    lines.push(`步骤（${steps.length} 步）：`);
    for (const step of steps) {
      const localRepair = step.localJointRepair;
      const actionText = localRepair?.action === 'equivalent-coalescence'
        ? `局部等价合并 ${localRepair.sourceIds.join('+')} → ${localRepair.retainedId}`
        : localRepair?.action === 'two-piece-retile'
          ? `局部两件重铺 ${localRepair.sourceIds.join('+')} → ${localRepair.tiles.map((tile) => `${tile.id}:${tile.part}@${tile.at.join(',')}`).join(' + ')}`
          : localRepair?.action === 'complementary-hinge-group'
            ? `成组互补铰接口 ${localRepair.interfaces.map((item) => `${item.targetId}→${item.anchorId}(${item.clipPart})`).join(' + ')}`
            : step.action;
      lines.push(`  ${step.index}. [${step.family}] ${actionText}（改动 ${step.changeCount} 件 · 错误 ${step.delta?.errors?.[0] ?? '?'}→${step.delta?.errors?.[1] ?? '?'} · 警告 ${step.delta?.warnings?.[0] ?? '?'}→${step.delta?.warnings?.[1] ?? '?'} · 逐件问题键 ${step.delta?.issueKeyErrors?.[0] ?? '?'}→${step.delta?.issueKeyErrors?.[1] ?? '?'}/${step.delta?.issueKeyWarnings?.[0] ?? '?'}→${step.delta?.issueKeyWarnings?.[1] ?? '?'}）`);
      if (step.reason) lines.push(`     理由：${step.reason}`);
      for (const change of step.changes.slice(0, 8)) {
        if (localRepair?.action === 'equivalent-coalescence' && change.id === localRepair.removedId) {
          lines.push(`     - 重复实例 ${change.id} 由 ${step.localJointRepair.retainedId} 的相同实体包络与连接器等价表示`);
        } else lines.push(`     - ${change.text}`);
      }
      if (step.changes.length > 8) lines.push(`     - …（还有 ${step.changes.length - 8} 条改动，见 JSON 报告）`);
    }
  } else if (report.status === 'solved') lines.push('步骤：无（模型本身已通过全部审计，无需修复）');
  else lines.push('步骤：无（没有任何动作通过门禁）');
  const retention = report.retention ?? {};
  const equivalentRemoved = new Set(steps.map((step) => step.localJointRepair?.removedId).filter(Boolean));
  const removed = Array.isArray(retention.removed) ? retention.removed : [];
  const coalesced = removed.filter((id) => equivalentRemoved.has(id));
  const deleted = removed.filter((id) => !equivalentRemoved.has(id));
  const removedText = [
    ...(coalesced.length ? [`等价合并 ${coalesced.length} 个重复实例：${coalesced.slice(0, 8).join(',')}${coalesced.length > 8 ? ' …' : ''}`] : []),
    ...(deleted.length ? [`删除 ${deleted.length} 件：${deleted.slice(0, 8).join(',')}${deleted.length > 8 ? ' …' : ''}`] : []),
  ];
  lines.push(`保留率：${retention.after ?? 0}/${retention.before ?? 0} = ${retention.rate === undefined ? '?' : `${(retention.rate * 100).toFixed(1)}%`}${removedText.length ? `（${removedText.join('；')}）` : '（未移除零件）'}`);
  const remaining = report.result?.remaining ?? report.remaining ?? {};
  lines.push('剩余问题：');
  if (!remaining.errors?.length && !remaining.warnings?.length && !(remaining.hingeCompatibility?.errors?.length)) lines.push('  （无）');
  else {
    for (const line of issueLines(remaining.errors)) lines.push(line);
    for (const line of issueLines(remaining.warnings)) lines.push(line);
    for (const item of remaining.hingeCompatibility?.errors ?? []) lines.push(`  - ${item.code}: ${String(item.msg ?? '').trim()}`);
    for (const item of remaining.hingeCompatibility?.warnings ?? []) lines.push(`  - ${item.code}: ${String(item.msg ?? '').trim()}`);
  }
  if (report.noSolution?.detail) lines.push(`未解说明：${report.noSolution.detail}`);
  for (const note of Array.isArray(report.notes) ? report.notes : []) lines.push(`注：${note}`);
  lines.push(`耗时：${report.elapsedMs ?? '?'} ms`);
  return `${lines.join('\n')}\n`;
}
