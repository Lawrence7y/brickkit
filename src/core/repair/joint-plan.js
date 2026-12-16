/**
 * @fileoverview Phase 38 C：跨组件依赖闭包联合纠错规划（只读、确定性、同步）。
 *
 * `planJointCorrections(model, catalog, { contexts, locations, review, observations, groupId })`
 *   - 先调用真实的 Phase 37 发现 `planGroupCorrections`（自动/显式作用域），得到全部自然唯一种子；
 *   - 对每个种子调用 B 的 `resolveJointClosure(model, seed.groupId)` 求跨组件刚体闭包；
 *   - 以“完整闭包成员并集”为唯一联合行（等成员集确定性合并：扩展种子优先于已完整重复），
 *     用 group-plan.js 的共享内部口径在整个联合上重新评估：成员/别名/组编号级硬锁与保护、
 *     snap 依赖一致性、声明结构单元边界（不拆分/缺子成员）、真实刚性连通与外部刚性接口、
 *     整组并集轮廓残差（owner 并集 vs 前景掩膜）与安全门槛；
 *   - 只有“至少一个合并种子真实扩展 + 跨声明结构单元的真实联合刚体结构 + 无任何受影响锁/阻断 +
 *     按 Phase 37 规则可见且有整组残差（自动）或已登记可见（显式）”的联合才进入 `requests`；
 *   - 所有种子（含未扩展、锁定、闭包未完成/失败）都保留在 `seeds[]` 并给出结构化原因，不静默过滤。
 *
 * 不产生任何几何/模型改动；不确认身份（identityAccepted 恒为 false）；不访问网络/文件。
 * 显式 `groupId` 使用实际请求编号（不替换为规范别名），未知编号直接报错。
 */
import { resolveJointClosure } from './joint-closure.js';
import {
  planGroupCorrections,
  prepareGroupAnalysis,
  discoverGroupStructure,
  analyzeGroupRow,
  prepareResidualViews,
  accumulateResiduals,
  emptyResidual,
  compareGroupPriority,
  GROUP_PLAN_THRESHOLDS,
} from './group-plan.js';
import {
  isRecord,
  byString,
  round4,
  cleanText,
  cleanId,
  uniqueSorted,
} from './correction-plan.js';

const G = GROUP_PLAN_THRESHOLDS;

export const JOINT_PLAN_THRESHOLDS = Object.freeze({
  maxRequests: G.maxRequests,
  maxUnions: G.maxDiscoveredGroups,
  maxLockReasons: G.maxLockReasons,
  maxListedReasons: G.maxListedReasons,
  maxInterfaces: G.maxInterfaces,
  maxDependentLines: G.maxDependentLines,
  maxResidualViews: G.maxResidualViews,
  minOwnerPixelsPerView: G.minOwnerPixelsPerView,
  minExcessPixels: G.minExcessPixels,
  minExcessRatio: G.minExcessRatio,
  minMissingPixels: G.minMissingPixels,
  minMissingRatio: G.minMissingRatio,
  maxMissingRadiusPx: G.maxMissingRadiusPx,
  directionSeparationDeg: G.directionSeparationDeg,
});

// 结构化锁/保护来源顺序（也是排除代码的优先级）：人工/显式 → 已确认 → 真值锁 → 机构 → 支撑 → 未核实挂装
const LOCK_KIND_ORDER = Object.freeze(['explicit', 'confirmed', 'lockedFacts', 'mechanism', 'support', 'unsupported']);
const LOCK_KIND_CODE = Object.freeze({
  explicit: 'lock-explicit',
  confirmed: 'lock-confirmed',
  lockedFacts: 'lock-facts',
  mechanism: 'mechanism',
  support: 'lock-support',
  unsupported: 'unsupported',
});
const LOCK_KIND_LABEL = Object.freeze({
  explicit: '显式/保护性锁定',
  confirmed: '已确认锁定',
  lockedFacts: 'user-confirmed 真值锁',
  mechanism: '机构运动保护',
  support: '装配/支撑约束锁定',
  unsupported: '未核实的挂接或斜装保护',
});
const UNIT_LABEL = Object.freeze({ module: '模块', subassembly: '声明子组件', mechanism: '机构' });

// B 拓扑阻断码 → C 归类（仅用于无更高优先级结构/锁排除时给出主排除代码；原始阻断仍完整保留在 blockers）
const TOPOLOGY_BLOCKER_MAP = Object.freeze({
  'mechanism-intersection': { code: 'mechanism', rank: 0 },
  'motion-subassembly': { code: 'mechanism', rank: 0 },
  'motion-subassembly-anchor': { code: 'mechanism', rank: 0 },
  'angled-subassembly': { code: 'unsupported', rank: 1 },
  'explicit-mount-dependency': { code: 'unsupported', rank: 1 },
  'dangling-mount-reference': { code: 'unsupported', rank: 1 },
  'subassembly-anchor-dependency': { code: 'unsupported', rank: 1 },
  'dangling-subassembly-anchor': { code: 'unsupported', rank: 1 },
  'explicit-assembly-mount': { code: 'unsupported', rank: 1 },
  'broken-snap-reference': { code: 'stale-snap', rank: 2 },
  'snap-cycle': { code: 'stale-snap', rank: 2 },
  'external-mount-dependent': { code: 'incomplete-closure', rank: 3 },
  'external-subassembly-anchor-dependent': { code: 'incomplete-closure', rank: 3 },
  'unknown-member-reference': { code: 'membership-invalid', rank: 4 },
  'module-cycle': { code: 'membership-invalid', rank: 4 },
  'module-depth-exceeded': { code: 'membership-invalid', rank: 4 },
  'unknown-module-parent': { code: 'membership-invalid', rank: 4 },
});

const LIMITATIONS = Object.freeze([
  '只读：不修改模型、零件状态、组声明或任何输入；不写回、不确认零件身份（identityAccepted 恒为 false）。',
  '自然种子与成员关系全部来自真实模型声明（Phase 37 发现 + B 跨组件闭包），不创造人工模块、不按调用方成员列表建组；等闭包成员集确定性合并并保留全部原始锁与追溯。',
  '联合试换只接受“真实跨组件扩展”：拒绝无扩展的自然组、仅单一声明结构单元内扩展、整模型集合、任何受影响锁/保护、拆分或缺少子成员的声明分组、未解决阻断与残差不足的联合。',
  '锁定/保护按来源区分：显式锁定、已确认锁定、user-confirmed 真值锁与机构运动/支撑/未核实挂装保护独立生效，不因别名、合并或其他别名上的组锁而失效；依赖型 effectiveLocked 不算人工锁。',
  '整组轮廓残差来自已登记唯一视角的联合 owner 像素并集与照片前景掩膜之差（excess / 缺失），只是几何投影假设，不是身份确认；不使用颜色或链接作为选择依据。',
  '显式 groupId 只收窄报告范围并使用实际请求编号，不绕过任何闭包、锁定或结构校验；未知或非法编号直接报错。',
]);

// ───────────────────────────── 通用 issue 工具

function pushBlocker(list, code, msg, extra = {}) {
  const item = { code, msg: cleanText(msg, 300) || String(msg) };
  const groupId = cleanId(extra.groupId);
  const partId = cleanId(extra.partId);
  const mechanismId = cleanId(extra.mechanismId);
  if (groupId) item.groupId = groupId;
  if (partId) item.partId = partId;
  if (mechanismId) item.mechanismId = mechanismId;
  list.push(item);
}

function issueKey(issue) {
  return [issue.code, issue.groupId || '', issue.partId || '', issue.mechanismId || '', issue.msg].join('\u0000');
}

function dedupeSortIssues(list) {
  const seen = new Set();
  const out = [];
  for (const issue of Array.isArray(list) ? list : []) {
    if (!isRecord(issue) || typeof issue.code !== 'string' || typeof issue.msg !== 'string') continue;
    const key = issueKey(issue);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  out.sort((a, b) => byString(a.code, b.code)
    || byString(a.groupId || '', b.groupId || '')
    || byString(a.partId || '', b.partId || '')
    || byString(a.mechanismId || '', b.mechanismId || '')
    || byString(a.msg, b.msg));
  return out;
}

function sanitizeBlocker(row) {
  if (!isRecord(row)) return null;
  const code = cleanId(row.code);
  const msg = typeof row.msg === 'string' ? cleanText(row.msg, 300) : null;
  if (!code || !msg) return null;
  const out = { code, msg };
  const groupId = cleanId(row.groupId);
  const partId = cleanId(row.partId);
  const mechanismId = cleanId(row.mechanismId);
  if (groupId) out.groupId = groupId;
  if (partId) out.partId = partId;
  if (mechanismId) out.mechanismId = mechanismId;
  return out;
}

/** B 拓扑阻断按 code 聚合成有界且结构化的 Issue（保留首个示例的引用与同类计数，不静默丢弃）。 */
function summarizeTopologyBlockers(rawList) {
  const byCode = new Map();
  for (const b of Array.isArray(rawList) ? rawList : []) {
    if (!byCode.has(b.code)) byCode.set(b.code, []);
    byCode.get(b.code).push(b);
  }
  const out = [];
  for (const code of [...byCode.keys()].sort(byString)) {
    const list = byCode.get(code);
    const first = list[0];
    let msg = first.msg;
    if (list.length > 1) {
      const others = uniqueSorted(list.slice(1).map((b) => b.partId || b.mechanismId || b.groupId || '').filter(Boolean));
      const sample = others.slice(0, 4).join('、');
      msg = `${first.msg}（同类共 ${list.length} 条${sample ? `；另涉及 ${sample}${others.length > 4 ? ' 等' : ''}` : ''}）`;
    }
    out.push({
      code,
      msg: cleanText(msg, 300) || first.msg,
      ...(first.groupId ? { groupId: first.groupId } : {}),
      ...(first.partId ? { partId: first.partId } : {}),
      ...(first.mechanismId ? { mechanismId: first.mechanismId } : {}),
    });
  }
  return out;
}

// ───────────────────────────── 闭包结果校验（绝不伪造成员或追溯）

function normalizeClosure(seedRow, raw, modelParts) {
  const seedMemberIds = seedRow.memberIds.slice().sort(byString);
  const seedSet = new Set(seedMemberIds);
  const result = {
    ok: false,
    seedMemberIds,
    memberIds: [],
    addedMemberIds: [],
    componentIds: [],
    steps: [],
    expanded: false,
    blockers: [],
    topologyBlockers: [],
  };
  const blockers = [];
  const rawBlockers = [];
  if (isRecord(raw) && Array.isArray(raw.blockers)) {
    for (const item of raw.blockers) {
      const clean = sanitizeBlocker(item);
      if (clean) rawBlockers.push(clean);
      else pushBlocker(blockers, 'closure-blocker-malformed', `种子 ${seedRow.groupId} 的闭包阻断项格式非法（缺少合法 code/msg 或编号字段）`, { groupId: seedRow.groupId });
    }
  }
  if (!isRecord(raw)) {
    pushBlocker(blockers, 'closure-failed', `种子 ${seedRow.groupId} 的闭包解析未返回对象`, { groupId: seedRow.groupId });
    result.blockers = dedupeSortIssues(blockers);
    result.topologyBlockers = dedupeSortIssues(rawBlockers);
    return result;
  }
  if (raw.ok !== true) {
    const errs = Array.isArray(raw.errors) ? raw.errors : [];
    for (const item of errs) {
      const clean = sanitizeBlocker(item);
      if (clean) blockers.push(clean);
    }
    if (blockers.length === 0) {
      pushBlocker(blockers, 'closure-failed', `种子 ${seedRow.groupId} 的闭包解析失败（未给出原因）`, { groupId: seedRow.groupId });
    }
    result.blockers = dedupeSortIssues(blockers);
    result.topologyBlockers = dedupeSortIssues(rawBlockers);
    return result;
  }

  const invalid = [];
  const rawMembers = raw.memberIds;
  let memberIds = [];
  if (!Array.isArray(rawMembers) || rawMembers.length === 0 || rawMembers.some((id) => !cleanId(id))) {
    invalid.push(['closure-members-invalid', `种子 ${seedRow.groupId} 的闭包 memberIds 缺失或含非法实例编号`]);
  } else {
    memberIds = uniqueSorted(rawMembers.map(cleanId));
    if (memberIds.length < 2) invalid.push(['closure-members-invalid', `种子 ${seedRow.groupId} 的闭包只有 ${memberIds.length} 个成员（不足 2 个）`]);
    const unknown = memberIds.filter((id) => !modelParts.has(id));
    if (unknown.length > 0) invalid.push(['closure-members-unknown', `种子 ${seedRow.groupId} 的闭包含模型中不存在的成员：${unknown.slice(0, 6).join('、')}`]);
  }
  let added = [];
  if (invalid.length === 0) {
    added = memberIds.filter((id) => !seedSet.has(id));
    const missingSeed = seedMemberIds.filter((id) => !memberIds.includes(id));
    if (missingSeed.length > 0) {
      invalid.push(['closure-seed-mismatch', `种子 ${seedRow.groupId} 的闭包没有包含其全部自然成员：${missingSeed.slice(0, 6).join('、')}`]);
    }
    const rawSeed = Array.isArray(raw.seedMemberIds) ? raw.seedMemberIds : null;
    if (rawSeed && (rawSeed.length !== seedMemberIds.length || rawSeed.some((id, i) => cleanId(id) !== seedMemberIds[i]))) {
      invalid.push(['closure-seed-mismatch', `种子 ${seedRow.groupId} 的闭包 seedMemberIds 与 Phase37 自然成员不一致`]);
    }
    const rawAdded = Array.isArray(raw.addedMemberIds) ? raw.addedMemberIds : null;
    const rawAddedClean = rawAdded && rawAdded.every((id) => cleanId(id)) ? uniqueSorted(rawAdded.map(cleanId)) : null;
    if (!rawAdded || !rawAddedClean || rawAddedClean.length !== added.length || rawAddedClean.some((id, i) => id !== added[i])) {
      invalid.push(['closure-added-mismatch', `种子 ${seedRow.groupId} 的闭包 addedMemberIds 不等于“并集 − 自然成员”`]);
    }
  }
  let steps = [];
  if (invalid.length === 0) {
    const rawSteps = raw.steps;
    if (!Array.isArray(rawSteps)) {
      invalid.push(['closure-steps-invalid', `种子 ${seedRow.groupId} 的闭包缺少步骤追溯数组`]);
    } else {
      const seen = new Set();
      for (const s of rawSteps) {
        if (!isRecord(s)) { invalid.push(['closure-steps-invalid', `种子 ${seedRow.groupId} 的闭包步骤含非对象行`]); break; }
        const kind = cleanId(s.kind);
        const partId = cleanId(s.partId);
        if (!kind || !partId) { invalid.push(['closure-steps-invalid', `种子 ${seedRow.groupId} 的闭包步骤缺少合法 kind/partId`]); break; }
        if (s.fromId !== undefined && !cleanId(s.fromId)) { invalid.push(['closure-steps-invalid', `种子 ${seedRow.groupId} 的闭包步骤 fromId 非法`]); break; }
        if (s.componentId !== undefined && !cleanId(s.componentId)) { invalid.push(['closure-steps-invalid', `种子 ${seedRow.groupId} 的闭包步骤 componentId 非法`]); break; }
        if (seen.has(partId)) { invalid.push(['closure-steps-invalid', `种子 ${seedRow.groupId} 的闭包步骤对成员 ${partId} 重复`]); break; }
        seen.add(partId);
        const step = { kind, partId };
        if (s.fromId !== undefined) step.fromId = cleanId(s.fromId);
        if (s.componentId !== undefined) step.componentId = cleanId(s.componentId);
        steps.push(step);
      }
      if (invalid.length === 0) {
        const missingSteps = added.filter((id) => !seen.has(id));
        const extraSteps = steps.filter((s) => !added.includes(s.partId));
        if (steps.length !== added.length || missingSteps.length > 0 || extraSteps.length > 0) {
          invalid.push(['closure-steps-invalid', `种子 ${seedRow.groupId} 的闭包步骤与新增成员不能一一对应（步骤 ${steps.length}，新增 ${added.length}）`]);
        }
      }
    }
  }
  if (invalid.length > 0) {
    for (const [code, msg] of invalid) pushBlocker(blockers, code, msg, { groupId: seedRow.groupId });
    result.blockers = dedupeSortIssues(blockers);
    result.topologyBlockers = dedupeSortIssues(rawBlockers);
    return result;
  }
  let componentIds = [];
  if (Array.isArray(raw.componentIds) && raw.componentIds.length > 0 && raw.componentIds.every((id) => cleanId(id))) {
    componentIds = uniqueSorted(raw.componentIds.map(cleanId));
  }
  result.ok = true;
  result.memberIds = memberIds;
  result.addedMemberIds = added;
  result.componentIds = componentIds;
  result.steps = steps;
  result.expanded = added.length > 0;
  result.blockers = dedupeSortIssues(blockers);
  result.topologyBlockers = dedupeSortIssues(rawBlockers);
  return result;
}

function safeResolve(model, groupId) {
  try {
    return resolveJointClosure(model, groupId);
  } catch (e) {
    const detail = cleanText(String(e && e.message ? e.message : e), 120) || '未知错误';
    return {
      ok: false,
      errors: [{ code: 'closure-failed', msg: `闭包解析抛出异常：${detail}`, groupId: cleanId(groupId) || undefined }],
      blockers: [],
    };
  }
}

// ───────────────────────────── 声明结构单元边界与跨分量结构

function findUnionStructuralConflict(memberIds, memberSet, structuralUnits) {
  for (const unit of structuralUnits) {
    let inside = 0;
    for (const m of unit.members) if (memberSet.has(m)) inside += 1;
    if (inside === 0) continue;
    if (inside === unit.members.size) continue; // 整个声明单元都在联合内
    const label = `${UNIT_LABEL[unit.kind] || unit.kind} ${unit.kind}:${unit.id}`;
    if (inside === memberIds.length) {
      return {
        code: 'incomplete-children',
        msg: `联合成员集是${label} 的真子集（${inside}/${unit.members.size}），缺少其余子成员；拒绝拆分声明分组或只移动其中一部分`,
      };
    }
    return {
      code: 'split',
      msg: `联合成员集与${label} 部分重叠（${inside}/${unit.members.size}），拒绝拆开声明分组`,
    };
  }
  return null;
}

function computeUnionComponents(memberIds, memberSet, structuralUnits, geometry) {
  const parent = new Map();
  for (const id of memberIds) parent.set(id, id);
  const find = (x) => {
    let r = x;
    while (parent.get(r) !== r) r = parent.get(r);
    let c = x;
    while (parent.get(c) !== r) {
      const next = parent.get(c);
      parent.set(c, r);
      c = next;
    }
    return r;
  };
  const link = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (byString(ra, rb) <= 0) parent.set(rb, ra);
    else parent.set(ra, rb);
  };
  const coveredUnits = [];
  for (const unit of structuralUnits) {
    const inside = [];
    for (const m of unit.members) if (memberSet.has(m)) inside.push(m);
    inside.sort(byString);
    if (inside.length === 0) continue;
    for (let i = 1; i < inside.length; i += 1) link(inside[0], inside[i]);
    if (inside.length === unit.members.size) {
      coveredUnits.push({ label: `${unit.kind}:${unit.id}`, members: inside, size: inside.length });
    }
  }
  const byRoot = new Map();
  for (const id of memberIds) {
    const r = find(id);
    if (!byRoot.has(r)) byRoot.set(r, []);
    byRoot.get(r).push(id);
  }
  const comps = [...byRoot.values()].sort((a, b) => byString(a[0], b[0]));
  const labels = comps.map((members) => {
    const cover = coveredUnits
      .filter((u) => u.members.every((m) => members.includes(m)))
      .sort((a, b) => (b.size - a.size) || byString(a.label, b.label));
    return cover.length ? cover[0].label : `part:${members[0]}`;
  });
  let crossRigidEdges = 0;
  for (const pid of memberIds) {
    const row = geometry.neighbors.get(pid);
    if (!row) continue;
    for (const [oid, info] of row) {
      if (!info.rigid || !memberSet.has(oid) || byString(pid, oid) >= 0) continue;
      if (find(pid) !== find(oid)) crossRigidEdges += 1;
    }
  }
  return {
    count: comps.length,
    sizes: comps.map((c) => c.length),
    labels: uniqueSorted(labels),
    crossRigidEdges,
  };
}

function mappedTopologyBlocker(topologyRaw) {
  const candidates = [];
  let order = 0;
  for (const b of topologyRaw) {
    order += 1;
    const map = TOPOLOGY_BLOCKER_MAP[b.code];
    if (map) candidates.push({ code: map.code, rank: map.rank, order, blocker: b });
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => (a.rank - b.rank) || (a.order - b.order));
  const best = candidates[0];
  const blocker = best.blocker;
  return {
    code: best.code,
    msg: `拓扑阻断 ${blocker.code}：${blocker.msg}`,
    ...(blocker.partId ? { partId: blocker.partId } : {}),
    ...(blocker.groupId ? { groupId: blocker.groupId } : {}),
    ...(blocker.mechanismId ? { mechanismId: blocker.mechanismId } : {}),
  };
}

// ───────────────────────────── 联合代表与结构评估

const SOURCE_RANK = Object.freeze({ module: 0, subassembly: 1, branch: 2 });

function compareRepresentative(a, b) {
  const ea = a.closure.addedMemberIds.length > 0 ? 0 : 1;
  const eb = b.closure.addedMemberIds.length > 0 ? 0 : 1;
  if (ea !== eb) return ea - eb; // 扩展种子优先于“已完整”的重复种子
  const sa = SOURCE_RANK[a.row.source] ?? 9;
  const sb = SOURCE_RANK[b.row.source] ?? 9;
  if (sa !== sb) return sa - sb; // 与 Phase 37 去重优先级一致：module → subassembly → branch
  const pr = compareGroupPriority(a.row, b.row);
  if (pr !== 0) return pr;
  return byString(a.row.groupId, b.row.groupId);
}

function affectedLockGroupIds(memberSet, lockedGroupMembers) {
  if (!(lockedGroupMembers instanceof Map)) return [];
  const ids = [];
  for (const [gid, memberIds] of lockedGroupMembers) {
    if (Array.isArray(memberIds) && memberIds.some((id) => memberSet.has(id))) ids.push(gid);
  }
  return ids.sort(byString);
}

function evaluateUnionStructure(union, env) {
  const { ctx, structuralUnits, geometry, mountIds } = env;
  const items = union.items.slice().sort(compareRepresentative);
  const rep = items[0];
  const memberIds = union.memberIds.slice();
  const memberSet = new Set(memberIds);
  const seedMemberIds = rep.row.memberIds.slice().sort(byString);
  const addedMemberIds = rep.closure.addedMemberIds.slice();
  const steps = rep.closure.steps.map((step) => ({ ...step }));
  const seedGroupIds = uniqueSorted([...new Set(items.map((it) => it.row.groupId)), rep.row.groupId]);
  const naturalAliases = uniqueSorted(items.flatMap((it) => (Array.isArray(it.row.aliases) ? it.row.aliases : [])));
  const canonicalIds = items.map((it) => cleanId(it.row.canonicalGroupId)).filter(Boolean);
  const allGroupIds = uniqueSorted([...seedGroupIds, ...naturalAliases, ...canonicalIds]);

  const blockers = [];
  const topologyRaw = [];
  for (const it of items) {
    for (const b of it.closure.blockers) blockers.push({ ...b });
    for (const b of it.closure.topologyBlockers) topologyRaw.push(b);
  }
  blockers.push(...summarizeTopologyBlockers(topologyRaw));

  // 合并种子/别名组编号上的显式 mounts 保护（与 Phase 37 发现口径一致）
  const extraLockReasons = [];
  for (const gid of allGroupIds) {
    const m = /^(module|subassembly):(.+)$/.exec(gid);
    if (m && mountIds.has(m[2])) extraLockReasons.push(`显式 mounts 挂装 ${m[2]}（3D 变换未被四分之一转+凸点换位证明）`);
  }
  const raw = {
    groupId: rep.row.groupId,
    source: rep.row.source,
    id: rep.row.groupId.slice(rep.row.source.length + 1),
    label: null,
    memberIds: memberIds.slice(),
    unknown: [],
    cyclic: false,
    extraLockReasons: uniqueSorted(extraLockReasons),
    aliases: uniqueSorted([
      ...allGroupIds.filter((id) => id !== rep.row.groupId),
      ...affectedLockGroupIds(memberSet, env.lockedGroupMembers).filter((id) => id !== rep.row.groupId),
    ]),
    provenance: {},
  };
  const analysis = analyzeGroupRow(raw, ctx);
  const lockItems = Array.isArray(analysis.lockItems) ? analysis.lockItems : [];
  const lockKinds = [];
  const lockBlockers = [];
  for (const kind of LOCK_KIND_ORDER) {
    const kindItems = lockItems.filter((it) => (it.kind || 'explicit') === kind);
    if (kindItems.length === 0) continue;
    lockKinds.push(kind);
    const lines = kindItems.slice(0, G.maxLockReasons).map((it) => (it.pid ? `成员 ${it.pid}：${it.reason}` : it.reason));
    const more = kindItems.length > G.maxLockReasons ? `；…另有 ${kindItems.length - G.maxLockReasons} 条` : '';
    const extra = {};
    const withPid = kindItems.find((it) => it.pid);
    if (withPid) extra.partId = withPid.pid;
    const withGroup = kindItems.find((it) => it.lockGroupId);
    if (withGroup) extra.groupId = withGroup.lockGroupId;
    lockBlockers.push({
      code: LOCK_KIND_CODE[kind],
      msg: `${LOCK_KIND_LABEL[kind]}（${kindItems.length} 项）：${lines.join('；')}${more}`,
      ...extra,
    });
  }

  let primary = null;
  const claim = (code, msg, extra = {}) => {
    pushBlocker(blockers, code, msg, extra);
    if (primary === null) primary = { code, msg };
  };

  // 1) 锁定/保护（显式/已确认/真值锁 vs 机构/支撑/未核实挂装）——最高优先级
  if (lockBlockers.length > 0) {
    for (const b of lockBlockers) blockers.push(b);
    primary = { code: lockBlockers[0].code, msg: lockBlockers[0].msg };
  }

  const ex = analysis.exclusion;
  // 2) 成员/声明无效
  if (primary === null && ex?.code === 'membership-invalid') claim('membership-invalid', ex.msg);
  // 3) 整模型集合
  if (primary === null && ex?.code === 'model-sized') claim('model-sized', ex.msg);
  // 4) snap 依赖断裂/成环
  if (primary === null && ex?.code === 'stale-snap') claim('stale-snap', ex.msg);
  // 5) 声明结构单元拆分 / 缺子成员
  const splitInfo = findUnionStructuralConflict(memberIds, memberSet, structuralUnits);
  if (primary === null && splitInfo) claim(splitInfo.code, splitInfo.msg);
  else if (primary === null && ex?.code === 'declared-partial') claim('split', ex.msg);
  // 6) 未核实特殊几何
  if (primary === null && ex?.code === 'unsupported-geometry') claim('unsupported-geometry', ex.msg);
  // 7) 内部非刚性
  if (primary === null && ex?.code === 'nonrigid') claim('nonrigid', ex.msg);
  // 8) 闭包未完成（组外依赖）
  if (primary === null && ex?.code === 'external-dependent') claim('incomplete-closure', `闭包未完成：${ex.msg}`);
  // 9) 不安全的外部接口
  if (primary === null && ex && ['nonrigid-interface', 'ground-only', 'isolated'].includes(ex.code)) claim(ex.code, ex.msg);
  // 10) 未映射的 Phase37 排除（防御性）
  if (primary === null && ex) claim(ex.code, ex.msg);
  // 11) B 拓扑阻断兜底（如静态斜装子组件、机构锚/枢轴等未被硬锁覆盖的情况）
  if (primary === null) {
    const mapped = mappedTopologyBlocker(topologyRaw);
    if (mapped) {
      claim(mapped.code, mapped.msg, {
        ...(mapped.partId ? { partId: mapped.partId } : {}),
        ...(mapped.groupId ? { groupId: mapped.groupId } : {}),
        ...(mapped.mechanismId ? { mechanismId: mapped.mechanismId } : {}),
      });
    }
  }

  const componentInfo = computeUnionComponents(memberIds, memberSet, structuralUnits, geometry);  // 跨组件判定：若整个联合仍被单一已声明结构单元（模块/子组件）包住，则只是“单模块内补全”，不构成跨组件依赖
  const unitCoversUnion = structuralUnits.some((unit) => memberIds.every((id) => unit.members.has(id)));
  const fromB = uniqueSorted(items.flatMap((it) => it.closure.componentIds));
  const componentIds = fromB.length > 0 ? fromB : componentInfo.labels;
  const anyExpanded = items.some((it) => it.closure.addedMemberIds.length > 0);

  return {
    key: union.key,
    union,
    items,
    rep,
    groupId: rep.row.groupId,
    memberIds,
    memberSet,
    seedMemberIds,
    addedMemberIds,
    steps,
    seedGroupIds,
    naturalAliases,
    allGroupIds,
    componentIds,
    componentInfo,
    unitCoversUnion,
    analysis,
    lockKinds,
    blockers,
    structuralExclusion: primary,
    anyExpanded,
    selected: false,
    selectionType: null,
    row: null,
  };
}

// ───────────────────────────── 联合选择与行组装

function finalizeUnionSelection(rec, residualMap, env) {
  const { explicitGroupId } = env;
  const rep = rec.rep;
  const row = {
    groupId: rec.groupId,
    source: rep.row.source,
    memberIds: rec.memberIds.slice(),
    seedMemberIds: rec.seedMemberIds.slice(),
    seedGroupIds: rec.seedGroupIds.slice(),
    componentIds: rec.componentIds.slice(),
    addedMemberIds: rec.addedMemberIds.slice(),
    steps: rec.steps.map((step) => ({ ...step })),
    blockers: [],
    locked: rec.analysis.locked === true,
    selected: false,
    selectionType: null,
    excluded: null,
    reasons: [],
    aliases: Array.isArray(rep.row.aliases) ? rep.row.aliases.slice() : [],
    provenance: {
      kind: 'joint',
      representativeGroupId: rep.row.groupId,
      representativeSource: rep.row.source,
      seedGroupIds: rec.seedGroupIds.slice(),
      expandedSeeds: uniqueSorted(rec.items.filter((it) => it.closure.addedMemberIds.length > 0).map((it) => it.row.groupId)),
      unionMemberCount: rec.memberIds.length,
      seedMemberCount: rec.seedMemberIds.length,
      addedMemberCount: rec.addedMemberIds.length,
    },
    constraints: {
      ...rec.analysis.constraints,
      supportIds: Array.isArray(rec.analysis.constraints?.supportIds) ? rec.analysis.constraints.supportIds.slice() : [],
      componentCount: rec.componentInfo.count,
      crossComponentRigidEdges: rec.componentInfo.crossRigidEdges,
    },
    interfaces: (rec.analysis.interfaces || []).map((item) => ({ ...item })),
    residual: null,
    guidance: '',
    identityAccepted: false,
  };
  const canonical = cleanId(rep.row.canonicalGroupId);
  if (canonical) row.canonicalGroupId = canonical;

  let exclusion = rec.structuralExclusion ? { ...rec.structuralExclusion } : null;
  if (rec.lockKinds.length > 0 && exclusion && exclusion.code === LOCK_KIND_CODE[rec.lockKinds[0]]) {
    exclusion.kinds = rec.lockKinds.slice();
  }
  let residual = null;

  if (!rec.structuralExclusion) {
    residual = residualMap.get(rec.key) || emptyResidual();
    if (!rec.anyExpanded) {
      exclusion = {
        code: 'unchanged',
        msg: '所有闭包成员集合都与自然种子相同（没有新增成员）；联合试换只针对真实跨组件扩展，不重复 Phase 37 自然组试换',
      };
      pushBlocker(rec.blockers, exclusion.code, exclusion.msg, { groupId: rec.groupId });
    } else if (rec.unitCoversUnion) {
      exclusion = {
        code: 'no-joint-structure',
        msg: '扩展后的联合仍被单一已声明结构单元（模块/子组件）完全包含，只是单模块内补全、未跨组件；拒绝仅单模块内扩展的联合试换',
      };
      pushBlocker(rec.blockers, exclusion.code, exclusion.msg, { groupId: rec.groupId });
    } else if (residual.ownerPixels <= 0) {
      exclusion = {
        code: 'residual-insufficient',
        detail: 'unobserved',
        msg: '已登记唯一视角中没有该联合的 owner 像素（缺可见支撑）；显式 groupId 也不强行请求',
      };
      pushBlocker(rec.blockers, exclusion.code, exclusion.msg, { groupId: rec.groupId });
    } else if (explicitGroupId === null && residual.excessViewCount === 0 && residual.missingViewCount === 0) {
      exclusion = {
        code: 'residual-insufficient',
        detail: 'no-signal',
        msg: '已登记视角中联合整体轮廓无残差（无 excess/missing 前景），不请求联合试换',
      };
      pushBlocker(rec.blockers, exclusion.code, exclusion.msg, { groupId: rec.groupId });
    } else {
      row.selected = true;
      row.selectionType = explicitGroupId !== null ? 'explicit' : (residual.excessViewCount > 0 ? 'silhouette' : 'silhouette-missing');
    }
  }

  row.excluded = exclusion;
  row.residual = residual;
  row.blockers = dedupeSortIssues(rec.blockers);
  row.reasons = buildReasons(rec, residual, exclusion, row, env);
  row.guidance = guidanceForGroup(rec, exclusion, row);
  rec.row = row;
  rec.selected = row.selected;
  rec.selectionType = row.selectionType;
  return rec;
}

function buildReasons(rec, residual, exclusion, row, env) {
  const reasons = [];
  const rep = rec.rep;
  reasons.push(`联合来源：自然种子 ${rep.row.groupId}（${rep.row.source}）的完整闭包并集 ${rec.memberIds.length} 个成员（自然种子 ${rec.seedMemberIds.length} + 扩展 ${rec.addedMemberIds.length}）；规范编号保留 ${rep.row.groupId}`);
  if (rec.seedGroupIds.length > 1) {
    reasons.push(`相同闭包成员集合并的种子：${rec.seedGroupIds.join('、')}（代表按“扩展优先→Phase 37 优先级”确定性选出；保留全部原始锁与追溯）`);
  }
  if (rec.anyExpanded) {
    const kinds = {};
    for (const step of rec.steps) kinds[step.kind] = (kinds[step.kind] || 0) + 1;
    const kindText = Object.keys(kinds).sort(byString).map((k) => `${k}×${kinds[k]}`).join('、');
    reasons.push(`闭包扩展追溯：${rec.steps.length} 条步骤（${kindText || '无'}）逐一对应新增成员；声明单元编号 ${rec.componentIds.join('、') || '（无）'}`);
  } else {
    reasons.push('闭包没有新增成员：与 Phase 37 自然种子成员集合相同（不变更，不进入联合试换）');
  }
  const baselines = uniqueSorted(rec.items.map((it) => it.row.excluded?.code).filter(Boolean));
  if (baselines.length > 0) {
    reasons.push(`原始 Phase 37 基线原因：${baselines.join('、')}；只有可证明完整的闭包（无组外依赖、无拆分、无未解决阻断）才可能清除 external-dependent / declared-partial 等基线原因`);
  }
  if (rec.lockKinds.length > 0) {
    reasons.push(`锁定/保护（不请求联合试换）：${rec.lockKinds.map((k) => `${LOCK_KIND_LABEL[k]}(${LOCK_KIND_CODE[k]})`).join('、')}；包括全部合并种子与其自然别名上的组编号锁：${rec.analysis.lockText.slice(0, G.maxLockReasons).join('；')}`);
  } else if (rec.componentInfo.count > 0) {
    reasons.push(`跨组件结构：${rec.componentInfo.count} 个声明结构单元分量（${rec.componentIds.join('、') || '（单件）'}），${rec.componentInfo.crossRigidEdges} 条跨分量刚性凸点↔底孔连接；内部刚性连通（${rec.analysis.constraints?.rigidEdges ?? 0} 对）`);
  }
  const c = rec.analysis.constraints;
  if (c && c.externalRigidPairs > 0) {
    reasons.push(`外部刚性接口：${c.externalRigidPairs} 对凸点↔底孔，支撑件 ${(c.supportIds || []).join('、') || '（外部）'}${c.externalOtherPairs > 0 ? `（另有 ${c.externalOtherPairs} 处非刚性外部连接）` : ''}`);
  }
  if (residual) {
    if (residual.excessViewCount > 0) {
      reasons.push(`联合整体轮廓残差：${residual.excessViewCount} 个已登记唯一视角中，联合并集 owner 像素落在照片前景掩膜之外（最大占比 ${round4(residual.maxExcessRatio * 100)}%，合计 ${residual.excessPixels} 像素）`);
    }
    if (residual.missingViewCount > 0) {
      reasons.push(`联合整体邻近缺失掩膜：${residual.missingViewCount} 个视角中半径 ≤ ${G.maxMissingRadiusPx}px 可归属联合的前景像素未被联合覆盖（合计 ${residual.missingPixels} 像素）`);
    }
  }
  if (row.selected && env.explicitGroupId !== null) {
    reasons.push('显式 groupId 指定：使用实际请求编号（不替换为规范别名），在可见联合上允许联合试换，但不绕过任何闭包、锁定或结构校验');
  }
  if (exclusion) {
    reasons.push(`未选中（${exclusion.code}）：${exclusion.msg}`);
  } else {
    const extra = rec.blockers.length === 0 ? '无任何阻断' : `仍有 ${rec.blockers.length} 条阻断`;
    reasons.push(`已选中（${row.selectionType}）：${extra}；只作为联合试换请求输入，不代表物理可行或身份确认`);
  }
  if (reasons.length > G.maxListedReasons + 4) return reasons.slice(0, G.maxListedReasons + 4);
  return reasons;
}

function guidanceForGroup(rec, exclusion, row) {
  const locked = rec.analysis.locked === true;
  if (!exclusion) {
    return '按联合请求进入物理试换与整组轮廓比对；结果仍只供人工复核，不自动改模、不确认身份。';
  }
  switch (exclusion.code) {
    case 'residual-insufficient':
      return exclusion.detail === 'no-signal'
        ? '扩展后的联合未见整体轮廓残差：无需补拍，保持现状。'
        : '缺证：补拍能完整显示该联合的已登记整机独立视角（至少两个明显不同方向），再复核。';
    case 'unchanged':
      return '该联合成员集合与自然种子相同（无跨组件扩展），不属于联合试换范围；保持现状。';
    case 'no-joint-structure':
      return '扩展只落在单一声明结构单元内或缺少跨分量刚性桥，不构成跨组件联合；保持现状，勿拆分声明分组。';
    case 'request-budget':
      return '超出请求配额：先处理更高优先级的联合，或提高上限后重跑；保持现状。';
    case 'lock-explicit':
    case 'lock-confirmed':
    case 'lock-facts':
    case 'lock-support':
    case 'lock-group':
      return '已锁定/受保护：保持现状；如需试验先由人工显式解锁并留下说明，不拆分、不强制解锁。';
    case 'mechanism':
      return '联合与受保护机构/运动子组件相交：保持现状，不得把机构折叠为刚体或自动移动枢轴。';
    case 'unsupported':
    case 'unsupported-geometry':
      return '存在未核实的挂接/斜装或目录几何不支持：保持现状，人工核对声明与目录后再定。';
    case 'incomplete-closure':
      return '闭包仍有组外依赖或未解决阻断：保持现状，人工核对声明结构、挂接与锚点后再决定。';
    case 'split':
    case 'incomplete-children':
      return '联合拆分或缺少声明结构单元的子成员：保持现状，不得只移动声明分组的一部分。';
    default:
      if (locked) return '已锁定/受保护：保持现状；如需试验先由人工显式解锁并留下说明，不拆分、不强制解锁。';
      return '保持现状；人工核对联合声明、接口与锁定记录后再决定是否继续。';
  }
}

// ───────────────────────────── 统计

function emptyStats(prep, explicitGroupId, phase37) {
  return {
    modelParts: prep?.modelParts?.size ?? 0,
    seeds: {
      reported: 0,
      expanded: 0,
      unexpanded: 0,
      allowed: 0,
      blocked: 0,
      closureUnusable: 0,
      mergedInMultiSeedUnion: 0,
      byBaselineCode: {},
      bySource: { module: 0, subassembly: 0, branch: 0 },
    },
    groups: {
      raw: 0,
      seedsReported: 0,
      uniqueUnions: 0,
      emitted: 0,
      omitted: 0,
      aliases: 0,
      bySource: { module: 0, subassembly: 0, branch: 0 },
      locked: 0,
      selected: 0,
      requested: 0,
      expanded: 0,
      unexpanded: 0,
      limitOmitted: 0,
      smallOmitted: 0,
      unionLimitOmitted: 0,
      requestBudgetTruncated: 0,
      excludedByCode: {},
      selectionTypes: {},
    },
    explicit: { groupId: explicitGroupId ?? null },
    contexts: { ...(prep?.contextMeta || {}), overbroadSkipped: 0 },
    residual: { views: 0, usableViews: 0, viewsWithOwners: 0, unionsWithOwners: 0, unionsWithExcess: 0, unionsWithMissing: 0 },
    thresholds: { ...JOINT_PLAN_THRESHOLDS },
    phase37: { ok: false, seeds: 0, requested: 0 },
    identityAccepted: false,
  };
}

// ───────────────────────────── planJointCorrections

/**
 * @param {object} model
 * @param {object|Array} catalog
 * @param {{contexts?:Array, locations?:object, review?:object, observations?:object, groupId?:string}} options
 */
export function planJointCorrections(model, catalog, options = {}) {
  const errors = [];
  const warnings = [];
  if (!isRecord(options)) pushBlocker(errors, 'options-invalid', 'options 必须是对象');

  const phase37 = planGroupCorrections(model, catalog, options);
  const prep = prepareGroupAnalysis(model, catalog, options);
  const modelParts = prep.modelParts;
  const explicitGroupId = prep.explicitGroupId;

  const failResult = (errs, warns) => ({
    ok: false,
    errors: dedupeSortIssues(errs),
    warnings: dedupeSortIssues(warns),
    stats: emptyStats(prep, explicitGroupId, phase37),
    groups: [],
    requests: [],
    seeds: [],
    limitations: [...LIMITATIONS],
    identityAccepted: false,
  });

  if (!isRecord(phase37) || phase37.ok !== true || (Array.isArray(phase37.errors) && phase37.errors.length > 0)) {
    const errs = (isRecord(phase37) && Array.isArray(phase37.errors) && phase37.errors.length > 0)
      ? phase37.errors
      : [{ code: 'phase37-plan-failed', msg: 'Phase 37 分组发现失败' }];
    return failResult(errs, (isRecord(phase37) && Array.isArray(phase37.warnings)) ? phase37.warnings : []);
  }
  if (!prep.ok) return failResult(prep.errors, prep.warnings);
  if (errors.length > 0) return failResult(errors, warnings);

  const overbroad = prep.overbroad;
  const uniqueContexts = prep.uniqueContexts;
  const discovery = discoverGroupStructure(model, modelParts, prep.mountIds, prep.snapParent, prep.cyclicSnap);
  const { declaredGroups, subInfo } = discovery;
  // 声明结构单元（module/subassembly；不含 mechanism 声明）——用于拆分/缺子成员与跨分量结构判定
  const structuralUnits = declaredGroups
    .filter((d) => (d.kind === 'module' || d.kind === 'subassembly') && d.members.size > 0)
    .map((d) => ({ kind: d.kind, id: d.id, members: d.members }))
    .sort((a, b) => byString(`${a.kind}:${a.id}`, `${b.kind}:${b.id}`));
  const ctx = {
    explicitGroupId,
    modelParts,
    geometry: prep.geometry,
    hardLocks: prep.hardLocks,
    hardLockKinds: prep.hardLockKinds,
    groupLocks: prep.groupLocks,
    groupLockKinds: prep.groupLockKinds,
    declaredGroups,
    snapParent: prep.snapParent,
    snapBroken: prep.snapBroken,
    motionRows: subInfo.motionRows,
    mountDeps: prep.mountDeps,
  };
  const env = {
    explicitGroupId,
    modelParts,
    geometry: prep.geometry,
    ctx,
    structuralUnits,
    mountIds: prep.mountIds,
  };

  // 受影响组编号锁：把模型/观察清单声明的组锁映射到其自然成员集（自动模式用全量发现行；
  // 显式模式额外做一次无作用域发现，避免“只报告一个组”时漏掉同名/相交的组锁）。
  const lockedGroupMembers = new Map();
  const recordLockedRows = (rows) => {
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!isRecord(row) || !Array.isArray(row.memberIds)) continue;
      for (const id of [row.groupId, ...(Array.isArray(row.aliases) ? row.aliases : [])]) {
        const gid = cleanId(id);
        if (gid && prep.groupLocks.has(gid) && !lockedGroupMembers.has(gid)) lockedGroupMembers.set(gid, row.memberIds.slice());
      }
    }
  };
  recordLockedRows(phase37.groups);
  if (explicitGroupId !== null && prep.groupLocks.size > 0) {
    const unscoped = { ...options };
    delete unscoped.groupId;
    const fullPlan = planGroupCorrections(model, catalog, unscoped);
    if (isRecord(fullPlan) && fullPlan.ok === true) recordLockedRows(fullPlan.groups);
  }
  env.lockedGroupMembers = lockedGroupMembers;

  // ── 种子与闭包（不静默过滤：每个 Phase 37 自然种子都有一行）
  const seedItems = [];
  for (const row of phase37.groups) {
    const closure = normalizeClosure(row, safeResolve(model, row.groupId), modelParts);
    seedItems.push({ row, closure });
  }

  // ── 等闭包成员集确定性合并
  const unionMap = new Map();
  for (const item of seedItems) {
    if (!item.closure.ok) continue;
    const key = item.closure.memberIds.join('\u0000');
    let union = unionMap.get(key);
    if (!union) {
      union = { key, memberIds: item.closure.memberIds.slice(), items: [] };
      unionMap.set(key, union);
    }
    union.items.push(item);
  }
  const allUnions = [...unionMap.values()].sort((a, b) => byString(a.memberIds[0] || '', b.memberIds[0] || '') || byString(a.key, b.key));
  const keptUnions = allUnions.slice(0, JOINT_PLAN_THRESHOLDS.maxUnions);
  const omittedUnions = allUnions.length - keptUnions.length;
  const omittedSeedIds = new Set();
  for (const union of allUnions.slice(JOINT_PLAN_THRESHOLDS.maxUnions)) {
    for (const item of union.items) omittedSeedIds.add(item.row.groupId);
  }

  // ── 残差视图（整组并集残差在同一已登记唯一视角口径下计算）
  let residualViews = [];
  let overbroadSkipped = 0;
  if (uniqueContexts.length > 0) {
    for (const c of uniqueContexts) if (overbroad.has(c.photoId)) overbroadSkipped += 1;
    residualViews = prepareResidualViews(uniqueContexts, modelParts, overbroad);
  }

  // ── 结构/锁评估（整联合）
  const records = keptUnions.map((union) => evaluateUnionStructure(union, env));
  const residualCandidates = residualViews.length > 0
    ? records.filter((rec) => rec.structuralExclusion === null)
    : [];
  const residualMap = residualCandidates.length > 0
    ? accumulateResiduals(residualViews, residualCandidates.map((rec) => ({
      key: rec.key,
      memberIds: rec.memberIds,
      set: rec.memberSet,
    })))
    : new Map();

  for (const rec of records) finalizeUnionSelection(rec, residualMap, env);

  // ── 请求配额（确定性优先级；显式模式只有 1 个联合，不截断）
  let budgetTruncated = 0;
  if (explicitGroupId === null) {
    const selectedRecords = records.filter((rec) => rec.selected).sort((a, b) => compareGroupPriority(a.row, b.row));
    if (selectedRecords.length > JOINT_PLAN_THRESHOLDS.maxRequests) {
      for (const rec of selectedRecords.slice(JOINT_PLAN_THRESHOLDS.maxRequests)) {
        const msg = `请求上限 ${JOINT_PLAN_THRESHOLDS.maxRequests}：该联合有可见整组残差但超出本轮请求配额，未发出联合试换请求（不表示无残差）`;
        rec.row.selected = false;
        rec.row.excluded = { code: 'request-budget', msg };
        rec.blockers.push({ code: 'request-budget', msg, groupId: rec.groupId });
        rec.row.blockers = dedupeSortIssues(rec.blockers);
        rec.row.reasons = [...rec.row.reasons, `未选中（request-budget）：${msg}`];
        rec.row.guidance = guidanceForGroup(rec, rec.row.excluded, rec.row);
        rec.selected = false;
        budgetTruncated += 1;
      }
      pushBlocker(warnings, 'joint-request-budget-truncated', `选中的联合超过请求上限 ${JOINT_PLAN_THRESHOLDS.maxRequests}，按残差优先级截断 ${budgetTruncated} 个（明确标记为 request-budget，未静默丢弃）`);
    }
  }
  if (omittedUnions > 0) {
    pushBlocker(warnings, 'joint-union-limit', `唯一联合数量（${allUnions.length}）超过上限 ${JOINT_PLAN_THRESHOLDS.maxUnions}，明确省略 ${omittedUnions} 个联合（不代表被排除）`);
  }

  const groups = records.map((rec) => rec.row).sort((a, b) => byString(a.groupId, b.groupId));
  const requests = groups.filter((row) => row.selected).sort(compareGroupPriority);

  // ── seeds[]：全部 Phase 37 自然种子，含闭包引用/扩展/结构化阻断
  const recBySeedId = new Map();
  for (const rec of records) {
    for (const item of rec.union.items) recBySeedId.set(item.row.groupId, rec);
  }
  const seeds = seedItems.map(({ row, closure }) => {
    const rec = closure.ok ? recBySeedId.get(row.groupId) : null;
    let blockers;
    let closureGroupId = null;
    if (closure.ok && rec) {
      closureGroupId = rec.groupId;
      blockers = dedupeSortIssues(rec.blockers);
    } else if (closure.ok && omittedSeedIds.has(row.groupId)) {
      blockers = dedupeSortIssues([
        ...closure.blockers,
        ...summarizeTopologyBlockers(closure.topologyBlockers),
        {
          code: 'union-limit-omitted',
          msg: `唯一联合数量超过上限 ${JOINT_PLAN_THRESHOLDS.maxUnions}，该闭包未纳入本轮报告（明确省略，不代表被排除）`,
        },
      ]);
    } else {
      blockers = dedupeSortIssues([...closure.blockers, ...summarizeTopologyBlockers(closure.topologyBlockers)]);
    }
    return {
      groupId: row.groupId,
      source: row.source,
      memberIds: row.memberIds.slice(),
      aliases: Array.isArray(row.aliases) ? row.aliases.slice() : [],
      baselineCode: row.excluded?.code ?? null,
      closureGroupId,
      expanded: closure.ok ? closure.addedMemberIds.length > 0 : false,
      addedMemberIds: closure.ok ? closure.addedMemberIds.slice() : [],
      blockers,
    };
  });

  // ── 警告（保留 Phase 37 诊断，但去掉与联合请求无关的两条请求/配额告警）
  for (const w of Array.isArray(phase37.warnings) ? phase37.warnings : []) {
    if (!isRecord(w)) continue;
    if (w.code === 'no-group-requests' || w.code === 'request-budget-truncated') continue;
    warnings.push(w);
  }
  if (explicitGroupId === null && requests.length === 0) {
    const counts = {};
    for (const row of groups) {
      const code = row.excluded?.code || 'none';
      counts[code] = (counts[code] || 0) + 1;
    }
    const summary = Object.keys(counts).sort(byString).map((code) => `${code}×${counts[code]}`).join('、');
    pushBlocker(warnings, 'no-joint-requests', `未选出任何联合纠错请求：共评估 ${seeds.length} 个自然种子 → ${groups.length} 个唯一联合（${summary || '无联合'}）；锁定/保护、结构阻断、未扩展、单结构单元扩展、闭包未完成或整组残差不足时不请求联合试换`);
  }

  // ── 统计
  const byBaselineCode = {};
  for (const seed of seeds) {
    const key = seed.baselineCode === null ? 'null' : seed.baselineCode;
    byBaselineCode[key] = (byBaselineCode[key] || 0) + 1;
  }
  const seedBySource = { module: 0, subassembly: 0, branch: 0 };
  for (const seed of seeds) seedBySource[seed.source] = (seedBySource[seed.source] || 0) + 1;
  const groupBySource = { module: 0, subassembly: 0, branch: 0 };
  for (const row of groups) groupBySource[row.source] = (groupBySource[row.source] || 0) + 1;
  const excludedByCode = {};
  for (const row of groups) {
    if (row.excluded?.code) excludedByCode[row.excluded.code] = (excludedByCode[row.excluded.code] || 0) + 1;
  }
  const selectionTypes = {};
  for (const row of groups) {
    if (row.selected && row.selectionType) selectionTypes[row.selectionType] = (selectionTypes[row.selectionType] || 0) + 1;
  }
  const mergedInMultiSeedUnion = seeds.filter((seed) => {
    const rec = seed.closureGroupId ? recBySeedId.get(seed.groupId) : null;
    return Boolean(rec && rec.items.length > 1);
  }).length;
  let viewsWithOwners = 0;
  for (const view of residualViews) if (view.counts.size > 0) viewsWithOwners += 1;
  const withResidual = groups.filter((row) => row.residual);
  const stats = {
    modelParts: modelParts.size,
    seeds: {
      reported: seeds.length,
      expanded: seeds.filter((seed) => seed.expanded).length,
      unexpanded: seeds.filter((seed) => !seed.expanded).length,
      allowed: seeds.filter((seed) => seed.blockers.length === 0).length,
      blocked: seeds.filter((seed) => seed.blockers.length > 0).length,
      closureUnusable: seeds.filter((seed) => seed.closureGroupId === null).length,
      mergedInMultiSeedUnion,
      byBaselineCode,
      bySource: seedBySource,
    },
    groups: {
      raw: phase37.stats?.groups?.raw ?? 0,
      seedsReported: phase37.groups.length,
      uniqueUnions: groups.length,
      emitted: groups.length,
      omitted: (phase37.stats?.groups?.omitted ?? 0) + omittedUnions,
      aliases: phase37.stats?.groups?.aliases ?? 0,
      bySource: groupBySource,
      locked: groups.filter((row) => row.locked).length,
      selected: groups.filter((row) => row.selected).length,
      requested: requests.length,
      expanded: groups.filter((row) => row.addedMemberIds.length > 0).length,
      unexpanded: groups.filter((row) => row.addedMemberIds.length === 0).length,
      limitOmitted: phase37.stats?.groups?.limitOmitted ?? 0,
      smallOmitted: phase37.stats?.groups?.smallOmitted ?? 0,
      unionLimitOmitted: omittedUnions,
      requestBudgetTruncated: budgetTruncated,
      excludedByCode,
      selectionTypes,
    },
    explicit: { groupId: explicitGroupId },
    contexts: { ...prep.contextMeta, overbroadSkipped },
    residual: {
      views: uniqueContexts.length,
      usableViews: residualViews.length,
      viewsWithOwners,
      unionsWithOwners: withResidual.filter((row) => row.residual.ownerPixels > 0).length,
      unionsWithExcess: withResidual.filter((row) => row.residual.excessViewCount > 0).length,
      unionsWithMissing: withResidual.filter((row) => row.residual.missingViewCount > 0).length,
    },
    thresholds: { ...JOINT_PLAN_THRESHOLDS },
    phase37: {
      ok: true,
      seeds: phase37.groups.length,
      selected: phase37.stats?.groups?.selected ?? 0,
      requested: phase37.stats?.groups?.requested ?? 0,
    },
    identityAccepted: false,
  };

  return {
    ok: true,
    errors: [],
    warnings: dedupeSortIssues(warnings),
    stats,
    groups,
    requests,
    seeds,
    limitations: [...LIMITATIONS],
    identityAccepted: false,
  };
}

export default planJointCorrections;
