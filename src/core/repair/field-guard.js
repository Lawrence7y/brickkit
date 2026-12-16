/**
 * @fileoverview Phase 39 C: 共享只读字段级约束守卫。
 *
 * 仅供 correction-trials / group-trials / joint-trials 在显式提供
 * `options.fieldConstraints` 时调用（同步、无 I/O、不改写输入）：
 *   · 通过 B `parseFieldConstraints(model, raw, modelSha256)` 独立校验声明（绝不接受注入策略）；
 *   · 通过 A `createFieldDeltaInspector(model, catalog)` 对每个候选变化计算实际字段增量；
 *   · 仅当声明列出的实例的所有实际变化字段都落在其 `search` 中时允许该候选，
 *     未列出的实例保持旧有行为（不受字段约束），即空 search 的已声明实例任何变化都被拒绝；
 *   · 任何无法独立核验的候选（A 返回结构非法 / ok:false / 抛出）一律安全中止（fail closed），
 *     不允许退化为更弱候选的误导性推荐；
 *   · 同时提供 scoped 模式下的 user-confirmed lockedFacts / 显式组锁 / 容器锁覆盖查询，
 *     只用于保护被修改的组成员与单件目标，绝不把依赖/支撑关系当作人工锁去阻断合法重挂。
 *
 * 计数（`fieldChecks()`）：
 *   examined —— 经字段守卫检查过的候选变化集数量（含重复提议；不含中止后的调用）；
 *   blocked  —— 因至少一个未授权字段而被拒绝的候选数量；
 *   byField  —— 被拒绝的 (候选, 字段) 计数，键按 canonical 字段序输出；
 *   examples —— 有界（最多 MAX_EXAMPLES 条）且确定排序的诊断示例，无原始资料；
 *   omitted  —— 超出 examples 上界而未输出的违规记录数。
 */
import { parseFieldConstraints } from './field-constraints.js';
import { createFieldDeltaInspector } from './field-deltas.js';

export const FIELD_GUARD_FIELDS = Object.freeze([
  'identity', 'color', 'position', 'orientation', 'connection', 'mechanism',
]);

/** 供各试算引擎按请求（目标件/组）汇总字段阻断情况，用于“全部候选被阻断”的正常排除项。 */
export function createFieldBlockCounter() {
  return { candidates: 0, fields: new Map() };
}

export function noteFieldBlock(counter, violations) {
  if (!counter || !Array.isArray(violations)) return;
  counter.candidates += 1;
  for (const violation of violations) {
    if (!violation || typeof violation.field !== 'string') continue;
    counter.fields.set(violation.field, (counter.fields.get(violation.field) || 0) + 1);
  }
}

export function describeFieldBlock(counter) {
  if (!counter) return '';
  return [...counter.fields.keys()].sort(compareField).join(', ');
}
const FIELD_SET = new Set(FIELD_GUARD_FIELDS);
const FIELD_RANK = new Map(FIELD_GUARD_FIELDS.map((field, index) => [field, index]));
const SEARCH_FIELDS = new Set(['identity', 'position', 'orientation', 'connection']);
const MAX_EXAMPLES = 12;
const MAX_TEXT = 200;

const INACTIVE = Object.freeze({
  active: false,
  ok: true,
  errors: Object.freeze([]),
  warnings: Object.freeze([]),
  bailed: false,
  bailIssues: Object.freeze([]),
  lockedReason: () => null,
  fieldChecks: () => null,
});

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function byString(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareField(a, b) {
  return (FIELD_RANK.get(a) ?? 99) - (FIELD_RANK.get(b) ?? 99) || byString(a, b);
}

function cleanText(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text : null;
}

function idList(value) {
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const id = cleanText(item);
      if (id) out.push(id);
    }
    return out;
  }
  const id = cleanText(value);
  return id ? [id] : [];
}

function clipText(value, max = MAX_TEXT) {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function makeIssue(code, msg, partId) {
  const out = {
    code: cleanText(code) || 'field-guard-invalid',
    msg: cleanText(msg) || '字段约束守卫失败',
  };
  if (typeof partId === 'string' && partId.trim()) out.partId = partId.trim();
  return out;
}

function issueKey(issue) {
  return `${issue.code}\u0000${issue.msg}\u0000${issue.partId || ''}`;
}

function normalizeIssues(list, fallbackCode, fallbackMsg) {
  const seen = new Set();
  const out = [];
  if (Array.isArray(list)) {
    for (const row of list) {
      if (!isObj(row) || typeof row.code !== 'string' || !row.code.trim()
        || typeof row.msg !== 'string' || !row.msg.trim()) continue;
      const issue = makeIssue(row.code, row.msg, typeof row.partId === 'string' ? row.partId : undefined);
      const key = issueKey(issue);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(issue);
    }
  }
  if (!out.length && fallbackCode) out.push(makeIssue(fallbackCode, fallbackMsg || fallbackCode));
  out.sort((a, b) => byString(a.code, b.code) || byString(a.msg, b.msg) || byString(a.partId || '', b.partId || ''));
  return out;
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (isObj(value)) {
    const out = {};
    for (const key of Object.keys(value)) out[key] = cloneValue(value[key]);
    return out;
  }
  return value;
}

function stableKey(value) {
  if (value === undefined) return 'u';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'x';
  if (Array.isArray(value)) return `[${value.map(stableKey).join(',')}]`;
  return `{${Object.keys(value).sort(byString).map((key) => `${JSON.stringify(key)}:${stableKey(value[key])}`).join(',')}}`;
}

function containerLockReason(entry) {
  if (!isObj(entry)) return null;
  if (entry.protected === true) return 'protected:true';
  if (entry.locked === true) return 'locked:true';
  if (entry.manualLock === true) return 'manualLock:true';
  if (entry.userLocked === true) return 'userLocked:true';
  if (entry.lock === true) return 'lock:true';
  if (entry.frozen === true) return 'frozen:true';
  if (entry.userConfirmed === true) return 'userConfirmed:true';
  if (entry.status === 'confirmed') return 'status:confirmed';
  if (cleanText(entry.confirmedBy)) return `confirmedBy:${cleanText(entry.confirmedBy)}`;
  if (cleanText(entry.lockedBy)) return `lockedBy:${cleanText(entry.lockedBy)}`;
  if (cleanText(entry.lockReason)) return `lockReason:${cleanText(entry.lockReason)}`;
  return null;
}

/**
 * 构建组编号解析器：支持 module:/subassembly:/branch: 前缀与裸 id（模块或子组件）。
 * branch:<root> 包含 root 及其全部 snap.on 后代。与 B 审计的分组成员解析口径一致。
 */
function buildGroupResolver(model) {
  const moduleRows = new Map();
  for (const mod of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isObj(mod)) continue;
    const id = cleanText(mod.id);
    if (!id) continue;
    let row = moduleRows.get(id);
    if (!row) {
      row = { id, parent: cleanText(mod.parent), parts: new Set(), subassembly: mod.subassembly === true };
      moduleRows.set(id, row);
    }
    if (!row.parent) row.parent = cleanText(mod.parent);
    if (mod.subassembly === true) row.subassembly = true;
    for (const pid of idList(mod.parts)) row.parts.add(pid);
  }
  const fieldModules = new Map();
  const fieldSubParts = new Map();
  const snapChildren = new Map();
  const allIds = new Set();
  for (const p of Array.isArray(model?.parts) ? model.parts : []) {
    if (!isObj(p)) continue;
    const pid = cleanText(p.id);
    if (!pid) continue;
    allIds.add(pid);
    const mid = cleanText(p.module) ?? cleanText(p.group);
    if (mid) {
      if (!fieldModules.has(mid)) fieldModules.set(mid, new Set());
      fieldModules.get(mid).add(pid);
    }
    const sub = cleanText(p.subassembly);
    if (sub) {
      if (!fieldSubParts.has(sub)) fieldSubParts.set(sub, new Set());
      fieldSubParts.get(sub).add(pid);
    }
    if (isObj(p.snap) && cleanText(p.snap.on)) {
      const on = cleanText(p.snap.on);
      if (!snapChildren.has(on)) snapChildren.set(on, []);
      snapChildren.get(on).push(pid);
    }
  }
  const childModules = new Map();
  for (const row of moduleRows.values()) {
    if (!row.parent || row.parent === row.id || !moduleRows.has(row.parent)) continue;
    if (!childModules.has(row.parent)) childModules.set(row.parent, []);
    childModules.get(row.parent).push(row.id);
  }

  const resolveModule = (rootId) => {
    const out = new Set();
    const visited = new Set();
    const walk = (id) => {
      if (!id || visited.has(id)) return;
      visited.add(id);
      const row = moduleRows.get(id);
      const known = Boolean(row) || fieldModules.has(id);
      if (!known) return;
      if (row) for (const pid of row.parts) out.add(pid);
      for (const pid of fieldModules.get(id) || []) out.add(pid);
      for (const cid of childModules.get(id) || []) walk(cid);
    };
    walk(rootId);
    return [...out].sort(byString);
  };

  const resolveSubassembly = (rootId) => {
    const out = new Set();
    for (const sub of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
      if (isObj(sub) && cleanText(sub.id) === rootId) {
        for (const pid of idList(sub.parts)) out.add(pid);
      }
    }
    for (const row of moduleRows.values()) {
      if (row.subassembly && row.id === rootId) for (const pid of row.parts) out.add(pid);
    }
    for (const pid of fieldSubParts.get(rootId) || []) out.add(pid);
    for (const p of Array.isArray(model?.parts) ? model.parts : []) {
      if (!isObj(p)) continue;
      const pid = cleanText(p.id);
      const mid = cleanText(p.module);
      if (pid && mid && mid === rootId && moduleRows.get(mid)?.subassembly) out.add(pid);
    }
    return [...out].sort(byString);
  };

  const resolveBranch = (rootId) => {
    if (!rootId || !allIds.has(rootId)) return [];
    const out = new Set([rootId]);
    const stack = [rootId];
    while (stack.length) {
      const cur = stack.pop();
      for (const child of snapChildren.get(cur) || []) {
        if (!out.has(child)) {
          out.add(child);
          stack.push(child);
        }
      }
    }
    return [...out].sort(byString);
  };

  const resolveGroupMembers = (rawGroupId) => {
    const token = cleanText(rawGroupId);
    if (!token) return [];
    if (token.startsWith('module:')) return resolveModule(token.slice('module:'.length));
    if (token.startsWith('subassembly:')) return resolveSubassembly(token.slice('subassembly:'.length));
    if (token.startsWith('branch:')) return resolveBranch(token.slice('branch:'.length));
    const out = new Set();
    for (const pid of resolveModule(token)) out.add(pid);
    for (const pid of resolveSubassembly(token)) out.add(pid);
    for (const pid of resolveBranch(token)) out.add(pid);
    return [...out].sort(byString);
  };

  return { resolveGroupMembers };
}

/**
 * 仅收集硬锁/人工来源的成员级保护（显式组锁、声明容器锁、user-confirmed lockedFacts），
 * 不把 snap/mount 依赖或支撑声明当成人工锁（静止硬确认支撑仍可按旧规则作为重挂母件）。
 */
function collectLockedParts(model, observations) {
  const locked = new Map();
  const add = (partId, reason) => {
    const pid = cleanText(partId);
    if (pid && !locked.has(pid)) locked.set(pid, reason);
  };
  if (!isObj(model)) return locked;
  const { resolveGroupMembers } = buildGroupResolver(model);

  for (const field of ['lockedGroupIds', 'protectedGroupIds']) {
    for (const source of [model[field], model.meta?.[field]]) {
      for (const gid of idList(source)) {
        for (const pid of resolveGroupMembers(gid)) add(pid, `模型显式组锁 ${field} ${gid}`);
      }
    }
  }
  for (const mod of Array.isArray(model.modules) ? model.modules : []) {
    if (!isObj(mod)) continue;
    const id = cleanText(mod.id);
    const reason = containerLockReason(mod);
    if (!id || !reason) continue;
    for (const pid of resolveGroupMembers(`module:${id}`)) add(pid, `模块声明显式锁 ${id} (${reason})`);
  }
  for (const sub of Array.isArray(model.subassemblies) ? model.subassemblies : []) {
    if (!isObj(sub)) continue;
    const id = cleanText(sub.id);
    const reason = containerLockReason(sub);
    if (!id || !reason) continue;
    for (const pid of resolveGroupMembers(`subassembly:${id}`)) add(pid, `子组件声明显式锁 ${id} (${reason})`);
  }
  for (const [srcLabel, factList] of [
    ['observations', isObj(observations) ? observations.lockedFacts : null],
    ['model.meta', isObj(model.meta) ? model.meta.lockedFacts : null],
  ]) {
    if (!Array.isArray(factList)) continue;
    for (const fact of factList) {
      if (!isObj(fact) || fact.authority !== 'user-confirmed') continue;
      const keyLabel = cleanText(fact.key) || cleanText(fact.id) || '?';
      for (const pid of [...idList(fact.partIds), ...idList(fact.partId)]) {
        add(pid, `${srcLabel} user-confirmed 真值锁 ${keyLabel}`);
      }
      for (const gid of [...idList(fact.groupIds), ...idList(fact.groupId)]) {
        for (const pid of resolveGroupMembers(gid)) {
          add(pid, `${srcLabel} user-confirmed 组真值锁 ${keyLabel}`);
        }
      }
    }
  }
  return locked;
}

/**
 * 创建字段级守卫。未提供 `options.fieldConstraints`（对象自身无该键）时零开销返回 inactive。
 * 一旦提供（含 null/undefined/空对象等无效值）即视为 scoped，并严格失败关闭。
 *
 * @param {object} model 只读模型
 * @param {object} catalog 只读合并目录
 * @param {object} options 试算 options（读取 fieldConstraints / modelSha256 / observations）
 */
export function createFieldGuard(model, catalog, options) {
  if (!(isObj(options) && Object.prototype.hasOwnProperty.call(options, 'fieldConstraints'))) {
    return INACTIVE;
  }

  const entryMap = new Map();
  const partIds = new Set();
  for (const p of Array.isArray(model?.parts) ? model.parts : []) {
    if (isObj(p) && typeof p.id === 'string' && p.id) partIds.add(p.id);
  }
  const locked = collectLockedParts(model, options.observations);

  let examined = 0;
  let blocked = 0;
  let totalViolationRecords = 0;
  const byField = new Map();
  const examples = [];
  const memo = new Map();
  let inspector = null;

  const guard = {
    active: true,
    ok: false,
    errors: [],
    warnings: [],
    bailed: false,
    bailIssues: [],
    lockedReason(partId) {
      return typeof partId === 'string' ? (locked.get(partId) || null) : null;
    },
    fieldChecks() {
      const counts = {};
      for (const field of FIELD_GUARD_FIELDS) {
        if (byField.has(field) && byField.get(field) > 0) counts[field] = byField.get(field);
      }
      return {
        examined,
        blocked,
        byField: counts,
        examples: examples.map((row) => ({ ...row })),
        omitted: Math.max(0, totalViolationRecords - examples.length),
      };
    },
    checkCandidate(changes, context = {}) {
      if (guard.bailed) return { status: 'unverifiable' };
      if (!Array.isArray(changes)) {
        return raiseBail(makeIssue('field-changes-invalid', '候选字段变化必须是数组'));
      }
      const normalized = [];
      for (const change of changes) {
        if (!isObj(change) || typeof change.partId !== 'string' || !partIds.has(change.partId)
          || !isObj(change.after)) {
          return raiseBail(makeIssue(
            'field-changes-invalid',
            '候选字段变化缺少合法实例或完整姿态',
            isObj(change) && typeof change.partId === 'string' ? change.partId : undefined
          ));
        }
        normalized.push({ partId: change.partId, after: cloneValue(change.after) });
      }
      normalized.sort((a, b) => byString(a.partId, b.partId));
      const key = stableKey(normalized);
      examined += 1;

      let outcome = memo.get(key);
      if (!outcome) {
        let result;
        try {
          result = inspector.inspect(normalized);
        } catch (e) {
          return raiseBail(makeIssue(
            'field-delta-inspection-failed',
            `字段变化核验异常：${clipText(e?.message || String(e))}`,
          ));
        }
        if (!isObj(result) || typeof result.ok !== 'boolean'
          || !Array.isArray(result.errors) || !Array.isArray(result.deltas)) {
          return raiseBail(makeIssue('field-delta-inspection-invalid', '字段变化核验组件返回结构非法'));
        }
        if (result.ok !== true) {
          const issues = normalizeIssues(result.errors, 'field-delta-unverified', '字段变化核验拒绝了候选姿态');
          const first = issues[0];
          return raiseBail(makeIssue(
            'field-delta-unverified',
            `字段变化无法独立核验（${first.code}）：${clipText(first.msg)}`,
            first.partId
          ));
        }
        const deltas = [];
        const seenParts = new Set();
        for (const raw of result.deltas) {
          if (!isObj(raw) || typeof raw.partId !== 'string' || !partIds.has(raw.partId)
            || !Array.isArray(raw.fields)
            || raw.fields.some((field) => typeof field !== 'string' || !FIELD_SET.has(field))
            || seenParts.has(raw.partId)) {
            return raiseBail(makeIssue(
              'field-delta-inspection-invalid',
              '字段变化核验返回了非法或重复的实例增量',
              isObj(raw) && typeof raw.partId === 'string' ? raw.partId : undefined
            ));
          }
          seenParts.add(raw.partId);
          // 保留 A 的字段序（“from A”原样透传），仅去重；空增量不列出。
          const fields = [];
          for (const field of raw.fields) {
            if (!fields.includes(field)) fields.push(field);
          }
          if (!fields.length) continue;
          deltas.push({ partId: raw.partId, fields });
        }
        deltas.sort((a, b) => byString(a.partId, b.partId));
        const violations = [];
        for (const delta of deltas) {
          const entry = entryMap.get(delta.partId);
          if (!entry) continue; // 未列出的实例保持旧有行为
          for (const field of delta.fields) {
            if (!entry.search.has(field)) violations.push({ partId: delta.partId, field });
          }
        }
        violations.sort((a, b) => byString(a.partId, b.partId) || compareField(a.field, b.field));
        outcome = violations.length
          ? { status: 'blocked', violations, deltas }
          : { status: 'ok', deltas };
        memo.set(key, outcome);
      }

      if (outcome.status === 'blocked') {
        blocked += 1;
        const groupId = cleanText(context?.groupId) || undefined;
        const targetId = cleanText(context?.targetId) || undefined;
        for (const violation of outcome.violations) {
          byField.set(violation.field, (byField.get(violation.field) || 0) + 1);
          totalViolationRecords += 1;
          addExample({
            code: 'field-change-forbidden',
            partId: violation.partId,
            field: violation.field,
            ...(groupId ? { groupId } : {}),
            ...(targetId ? { targetId } : {}),
            msg: `字段 ${violation.field} 未在声明的 search 中被允许，禁止修改（零件 ${violation.partId}）`,
          });
        }
        return { status: 'blocked', violations: outcome.violations.map((v) => ({ ...v })) };
      }
      return { status: 'ok', deltas: outcome.deltas.map((d) => ({ partId: d.partId, fields: [...d.fields] })) };
    },
  };

  function exampleKey(row) {
    return [row.code, row.partId || '', row.field || '', row.msg || '', row.groupId || '', row.targetId || ''].join('\u0000');
  }

  function addExample(row) {
    const key = exampleKey(row);
    if (!examples.some((existing) => exampleKey(existing) === key)) {
      examples.push(row);
      examples.sort((a, b) => byString(a.code, b.code)
        || byString(a.partId || '', b.partId || '')
        || byString(a.field || '', b.field || '')
        || byString(a.msg || '', b.msg || '')
        || byString(a.groupId || '', b.groupId || '')
        || byString(a.targetId || '', b.targetId || ''));
      if (examples.length > MAX_EXAMPLES) examples.length = MAX_EXAMPLES;
    }
  }

  function raiseBail(issue) {
    if (!guard.bailed) guard.bailed = true;
    const key = issueKey(issue);
    if (!guard.bailIssues.some((row) => issueKey(row) === key)) guard.bailIssues.push(issue);
    return { status: 'unverifiable', issues: guard.bailIssues.map((row) => ({ ...row })) };
  }

  let parsed;
  try {
    parsed = parseFieldConstraints(model, options.fieldConstraints, options.modelSha256);
  } catch (e) {
    guard.errors = [makeIssue('field-constraints-parse-failed', `字段声明校验异常：${clipText(e?.message || String(e))}`)];
    return guard;
  }
  if (!isObj(parsed) || typeof parsed.ok !== 'boolean' || !Array.isArray(parsed.errors)
    || !Array.isArray(parsed.warnings) || !Array.isArray(parsed.entries)) {
    guard.errors = [makeIssue('field-constraints-parse-invalid', '字段声明校验组件返回结构非法')];
    return guard;
  }
  guard.warnings = normalizeIssues(parsed.warnings);
  if (parsed.ok !== true) {
    guard.errors = normalizeIssues(parsed.errors, 'field-constraints-invalid', '字段声明无效');
    return guard;
  }

  for (const raw of parsed.entries) {
    if (!isObj(raw) || typeof raw.partId !== 'string' || !raw.partId || entryMap.has(raw.partId)
      || raw.authority !== 'user-confirmed'
      || !Array.isArray(raw.confirmed) || !Array.isArray(raw.search)) {
      guard.errors = [makeIssue('field-constraints-parse-invalid', '字段声明条目结构非法', isObj(raw) && typeof raw.partId === 'string' ? raw.partId : undefined)];
      return guard;
    }
    if (!partIds.has(raw.partId)) {
      guard.errors = [makeIssue('field-constraints-parse-invalid', '字段声明条目指向不存在的模型实例', raw.partId)];
      return guard;
    }
    const confirmed = [];
    for (const field of raw.confirmed) {
      if (typeof field !== 'string' || !FIELD_SET.has(field) || confirmed.includes(field)) {
        guard.errors = [makeIssue('field-constraints-parse-invalid', '字段声明的 confirmed 含非法或重复字段', raw.partId)];
        return guard;
      }
      confirmed.push(field);
    }
    const search = new Set();
    for (const field of raw.search) {
      if (typeof field !== 'string' || !SEARCH_FIELDS.has(field) || search.has(field) || confirmed.includes(field)) {
        guard.errors = [makeIssue('field-constraints-parse-invalid', '字段声明的 search 含非法/重复/与 confirmed 重叠的字段', raw.partId)];
        return guard;
      }
      search.add(field);
    }
    entryMap.set(raw.partId, { confirmed: new Set(confirmed), search });
  }

  try {
    inspector = createFieldDeltaInspector(model, catalog);
  } catch (e) {
    guard.errors = [makeIssue('field-delta-inspector-failed', `字段变化核验器初始化异常：${clipText(e?.message || String(e))}`)];
    return guard;
  }
  if (!isObj(inspector) || typeof inspector.inspect !== 'function') {
    guard.errors = [makeIssue('field-delta-inspector-invalid', '字段变化核验器未提供 inspect 接口')];
    return guard;
  }

  guard.ok = true;
  return guard;
}

export default createFieldGuard;
