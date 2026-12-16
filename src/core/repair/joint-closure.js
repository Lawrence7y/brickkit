/**
 * @fileoverview Phase 38 (B): 跨组件刚体依赖闭包解析与结构/机构保护阻断（纯同步拓扑解析，只读）。
 *
 * `resolveJointClosure(model, groupId)`:
 *   - 不导入 group-plan / group-trials / catalog，不访问文件/网络，不读取 GUI 元数据或字符串推测；
 *   - 严格按模型真实声明（modules[].parts / parent 嵌套 / p.module / p.group / subassemblies /
 *     m.subassembly:true / p.subassembly / 完整 snap.on 后代分支）解析自然种子成员；
 *   - 沿「完整相交声明结构单元（module/subassembly，含单件单元，不沿祖先 snap 分支上爬）」与
 *     「出向 snap.on 子件」做有限不动点闭包，绝不拉入静止 snap 父件或普通邻接支撑；
 *   - 保守保留并阻断成环/未知引用、非 90° 斜装、可动机构（不把机构折叠成刚体边、不移动枢轴）、
 *     外部 mount 依赖、独立 p.mount、显式 model.mounts 与 subassemblyAnchor 边界；
 *   - 每步追踪记录 `{ kind, fromId?, partId, componentId? }`，覆盖全部新增成员且各一次；
 *     所有集合、列表与阻断信息均确定性排序，与模型数组顺序无关，且不受 64 成员截断限制。
 */
import { collectAngledSubassemblies } from '../geom/angled-subassembly.js';
import { isObj, byString, cleanId } from './group-geometry.js';

const GROUP_SOURCES = new Set(['module', 'subassembly', 'branch']);
const MOTION_SUB_FIELDS = ['axis', 'pivot', 'restAngle', 'range', 'offset', 'groups', 'groupAxes', 'travel'];
const MOTION_SUB_TYPES = new Set(['hinge', 'slide', 'removable']);
const MAX_MODULE_DEPTH = 64;

function uniqueSorted(list) {
  return [...new Set(list)].sort(byString);
}

function idList(value) {
  if (typeof value === 'string') {
    const id = cleanId(value);
    return id ? [id] : [];
  }
  if (!Array.isArray(value)) return [];
  return value.map(cleanId).filter(Boolean);
}

function makeIssue(code, msg, extra = {}) {
  const out = { code, msg };
  const groupId = cleanId(extra.groupId);
  const partId = cleanId(extra.partId);
  const mechanismId = cleanId(extra.mechanismId);
  if (groupId) out.groupId = groupId;
  if (partId) out.partId = partId;
  if (mechanismId) out.mechanismId = mechanismId;
  return out;
}

function finalizeIssues(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const key = [
      item.code,
      item.groupId || '',
      item.partId || '',
      item.mechanismId || '',
      item.msg,
    ].join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  out.sort((a, b) => byString(a.code, b.code)
    || byString(a.groupId || '', b.groupId || '')
    || byString(a.partId || '', b.partId || '')
    || byString(a.mechanismId || '', b.mechanismId || '')
    || byString(a.msg, b.msg));
  return out;
}

function parseGroupId(rawGroupId) {
  if (typeof rawGroupId !== 'string') return null;
  const trimmed = rawGroupId.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  const colon = trimmed.indexOf(':');
  if (colon <= 0 || colon === trimmed.length - 1) return null;
  const source = trimmed.slice(0, colon);
  const name = cleanId(trimmed.slice(colon + 1));
  if (!GROUP_SOURCES.has(source) || !name) return null;
  return { groupId: `${source}:${name}`, source, name };
}

function subassemblyHasMotion(sub) {
  if (!isObj(sub)) return false;
  for (const key of MOTION_SUB_FIELDS) {
    if (sub[key] !== undefined && sub[key] !== null) return true;
  }
  return typeof sub.type === 'string' && MOTION_SUB_TYPES.has(sub.type);
}

function formatUnknownRef(rawId) {
  if (typeof rawId === 'string') {
    const t = rawId.trim();
    return t ? t.slice(0, 40) : JSON.stringify(rawId);
  }
  return String(rawId).slice(0, 40);
}

function normalizeModelParts(model, errors) {
  const partMap = new Map();
  if (!isObj(model) || !Array.isArray(model.parts)) {
    errors.push(makeIssue('model-invalid', 'model 必须是含 parts 数组的对象'));
    return partMap;
  }
  for (const raw of model.parts) {
    if (!isObj(raw)) {
      errors.push(makeIssue('model-part-invalid', 'model.parts 中存在非对象行'));
      continue;
    }
    const pid = cleanId(raw.id);
    if (!pid) {
      errors.push(makeIssue('model-part-invalid', '零件实例缺少有效 id'));
      continue;
    }
    if (partMap.has(pid)) {
      errors.push(makeIssue('model-part-duplicate', `零件实例 id 重复：${pid}`, { partId: pid }));
      continue;
    }
    partMap.set(pid, raw);
  }
  return partMap;
}

/**
 * 构建模型中的全部真实声明结构单元（模块层级与子组件）及 snap 有向边。
 */
function buildTopologyIndex(model, partMap) {
  const modRows = new Map();
  const ensureModule = (id) => {
    let row = modRows.get(id);
    if (!row) {
      row = {
        id,
        unitId: `module:${id}`,
        parents: new Set(),
        directMembers: new Set(),
        unknown: new Set(),
        selfCyclic: false,
        subassemblyFlag: false,
      };
      modRows.set(id, row);
    }
    return row;
  };

  for (const m of Array.isArray(model.modules) ? model.modules : []) {
    if (!isObj(m)) continue;
    const id = cleanId(m.id);
    if (!id) continue;
    const row = ensureModule(id);
    if (m.subassembly === true) row.subassemblyFlag = true;
    const parentId = cleanId(m.parent);
    if (parentId) {
      if (parentId === id) row.selfCyclic = true;
      else row.parents.add(parentId);
    }
    for (const rawId of Array.isArray(m.parts) ? m.parts : []) {
      const pid = typeof rawId === 'string' ? cleanId(rawId) : null;
      if (pid && partMap.has(pid)) row.directMembers.add(pid);
      else row.unknown.add(formatUnknownRef(rawId));
    }
  }

  for (const pid of [...partMap.keys()].sort(byString)) {
    const p = partMap.get(pid);
    const mid = cleanId(p.module) ?? cleanId(p.group);
    if (mid) ensureModule(mid).directMembers.add(pid);
  }

  const childModules = new Map();
  const danglingParents = new Map();
  for (const id of [...modRows.keys()].sort(byString)) {
    const row = modRows.get(id);
    for (const parentId of [...row.parents].sort(byString)) {
      if (!modRows.has(parentId)) {
        if (!danglingParents.has(id)) danglingParents.set(id, []);
        danglingParents.get(id).push(parentId);
        continue;
      }
      if (!childModules.has(parentId)) childModules.set(parentId, []);
      childModules.get(parentId).push(id);
    }
  }
  for (const list of childModules.values()) list.sort(byString);

  // 递归解析模块：保留完整子模块闭包与环路/超深诊断，且严格限定深度不无限递归。
  const resolveModuleTree = (rootId) => {
    if (!modRows.has(rootId)) return null;
    const members = new Set();
    const unknown = new Set();
    const traversedModules = new Set();
    const cyclicModules = new Set();
    const depthModules = new Set();
    const missingParents = new Set();
    const stack = new Set();
    const visited = new Set();

    const walk = (id, depth) => {
      if (depth > MAX_MODULE_DEPTH) {
        depthModules.add(id);
        return;
      }
      if (stack.has(id)) {
        cyclicModules.add(id);
        return;
      }
      if (visited.has(id)) return;
      const row = modRows.get(id);
      if (!row) return;
      traversedModules.add(id);
      if (row.selfCyclic) cyclicModules.add(id);
      for (const mp of danglingParents.get(id) || []) missingParents.add(`${id}->${mp}`);
      for (const pid of row.directMembers) members.add(pid);
      for (const bad of row.unknown) unknown.add(bad);

      stack.add(id);
      for (const cid of childModules.get(id) || []) {
        walk(cid, depth + 1);
      }
      stack.delete(id);
      visited.add(id);
    };

    walk(rootId, 0);

    // 任意长度（含 >64 节点）子模块环路检测：迭代 3 色 DFS，避免深度截断漏检长环。
    const color = new Map(); // 1: visiting, 2: done
    const dfsStack = [[rootId, 0]];
    color.set(rootId, 1);
    while (dfsStack.length > 0) {
      const top = dfsStack[dfsStack.length - 1];
      const [curId, edgeIdx] = top;
      const children = childModules.get(curId) || [];
      if (edgeIdx >= children.length) {
        color.set(curId, 2);
        dfsStack.pop();
        continue;
      }
      top[1] = edgeIdx + 1;
      const nextId = children[edgeIdx];
      const c = color.get(nextId);
      if (c === 1) {
        cyclicModules.add(nextId);
      } else if (!c) {
        color.set(nextId, 1);
        dfsStack.push([nextId, 0]);
      }
    }

    return {
      id: rootId,
      unitId: `module:${rootId}`,
      memberIds: [...members].sort(byString),
      unknown: [...unknown].sort(byString),
      traversedModules: [...traversedModules].sort(byString),
      cyclicModules: [...cyclicModules].sort(byString),
      depthModules: [...depthModules].sort(byString),
      missingParents: [...missingParents].sort(byString),
    };
  };

  // 子组件索引：与 Phase 37 同口径（subassemblies[] ∪ subassembly:true 模块 ∪ p.subassembly）。
  const subRows = new Map();
  const ensureSub = (id) => {
    let row = subRows.get(id);
    if (!row) {
      row = {
        id,
        unitId: `subassembly:${id}`,
        members: new Set(),
        unknown: new Set(),
        declaredRow: false,
        moduleBacked: false,
        partFieldCount: 0,
        motionSpecs: [],
      };
      subRows.set(id, row);
    }
    return row;
  };

  for (const id of [...modRows.keys()].sort(byString)) {
    const mod = modRows.get(id);
    if (!mod.subassemblyFlag) continue;
    const sub = ensureSub(id);
    sub.moduleBacked = true;
    for (const pid of mod.directMembers) sub.members.add(pid);
    for (const bad of mod.unknown) sub.unknown.add(bad);
  }

  for (const s of Array.isArray(model.subassemblies) ? model.subassemblies : []) {
    if (!isObj(s)) continue;
    const id = cleanId(s.id);
    if (!id) continue;
    const sub = ensureSub(id);
    sub.declaredRow = true;
    for (const rawId of Array.isArray(s.parts) ? s.parts : []) {
      const pid = typeof rawId === 'string' ? cleanId(rawId) : null;
      if (pid && partMap.has(pid)) sub.members.add(pid);
      else sub.unknown.add(formatUnknownRef(rawId));
    }
    if (subassemblyHasMotion(s)) {
      sub.motionSpecs.push({
        id,
        anchor: cleanId(s.anchor),
        rawAnchor: s.anchor,
        parts: idList(s.parts).filter((pid) => partMap.has(pid)),
      });
    }
  }

  for (const pid of [...partMap.keys()].sort(byString)) {
    const p = partMap.get(pid);
    if (typeof p.subassembly === 'string') {
      const sid = cleanId(p.subassembly);
      if (sid) {
        const sub = ensureSub(sid);
        sub.partFieldCount += 1;
        sub.members.add(pid);
      }
    }
  }

  // 构建闭合扩展用的相交声明单元：
  //   - 模块：以其 directMembers 作为进入条件；一旦进入则拉入其完整子模块闭包（向下传递，不向上拉父模块）。
  //   - 子组件：若仅由 m.subassembly:true 派生且无独立声明/字段且与模块同成员，则视为模块别名；否则作为独立结构单元。
  const declaredUnits = [];
  const unitsByPart = new Map();
  const registerUnitForPart = (pid, unit) => {
    if (!unitsByPart.has(pid)) unitsByPart.set(pid, []);
    unitsByPart.get(pid).push(unit);
  };

  const moduleResolvedCache = new Map();
  for (const id of [...modRows.keys()].sort(byString)) {
    const mod = modRows.get(id);
    const resolved = resolveModuleTree(id);
    moduleResolvedCache.set(id, resolved);
    if (mod.directMembers.size === 0) continue;
    const unit = {
      componentId: resolved.unitId,
      kind: 'module',
      id,
      entryMembers: [...mod.directMembers].sort(byString),
      memberIds: resolved.memberIds,
      moduleMeta: resolved,
    };
    declaredUnits.push(unit);
    for (const pid of unit.entryMembers) registerUnitForPart(pid, unit);
  }

  for (const id of [...subRows.keys()].sort(byString)) {
    const sub = subRows.get(id);
    const subMembers = [...sub.members].sort(byString);
    const matchingMod = moduleResolvedCache.get(id);
    const sameMembersAsMod = Boolean(matchingMod)
      && matchingMod.memberIds.length === subMembers.length
      && matchingMod.memberIds.every((pid, idx) => pid === subMembers[idx]);
    const aliasOnly = Boolean(matchingMod)
      && ((sub.moduleBacked && !sub.declaredRow && sub.partFieldCount === 0) || sameMembersAsMod);
    if (aliasOnly) continue;
    if (subMembers.length === 0) continue;
    const unit = {
      componentId: sub.unitId,
      kind: 'subassembly',
      id,
      entryMembers: subMembers,
      memberIds: subMembers,
      subMeta: sub,
    };
    declaredUnits.push(unit);
    for (const pid of unit.entryMembers) registerUnitForPart(pid, unit);
  }

  for (const list of unitsByPart.values()) {
    list.sort((a, b) => byString(a.componentId, b.componentId));
  }

  // 构建 snap.on 图（包括环路与断裂检测）
  const snapParent = new Map();
  const snapChildren = new Map();
  const malformedSnap = new Set();
  const missingSnapParent = new Map();
  for (const pid of [...partMap.keys()].sort(byString)) {
    const p = partMap.get(pid);
    if (p.snap === undefined) continue;
    if (!isObj(p.snap) || typeof p.snap.on !== 'string' || !cleanId(p.snap.on)) {
      malformedSnap.add(pid);
      continue;
    }
    const on = cleanId(p.snap.on);
    snapParent.set(pid, on);
    if (!partMap.has(on)) {
      missingSnapParent.set(pid, on);
      continue;
    }
    if (!snapChildren.has(on)) snapChildren.set(on, []);
    snapChildren.get(on).push(pid);
  }
  for (const list of snapChildren.values()) list.sort(byString);

  const cyclicSnap = new Set();
  for (const start of [...partMap.keys()].sort(byString)) {
    let cur = start;
    const path = [];
    const idx = new Map();
    while (cur && partMap.has(cur)) {
      if (idx.has(cur)) {
        for (let i = idx.get(cur); i < path.length; i += 1) cyclicSnap.add(path[i]);
        break;
      }
      idx.set(cur, path.length);
      path.push(cur);
      cur = snapParent.get(cur) || null;
    }
  }

  return {
    modRows,
    subRows,
    resolveModuleTree,
    moduleResolvedCache,
    declaredUnits,
    unitsByPart,
    snapParent,
    snapChildren,
    malformedSnap,
    missingSnapParent,
    cyclicSnap,
  };
}

function collectSeed(parsed, partMap, topo) {
  const { groupId, source, name } = parsed;
  if (source === 'module') {
    const resolved = topo.resolveModuleTree(name);
    if (!resolved || resolved.memberIds.length < 2) {
      return {
        error: makeIssue('group-id-unknown', `groupId 对应的模块声明不存在或已知成员不足 2：${groupId}`, { groupId }),
      };
    }
    return {
      seedMemberIds: resolved.memberIds,
      seedModuleMeta: resolved,
      seedComponentId: resolved.unitId,
    };
  }

  if (source === 'subassembly') {
    const sub = topo.subRows.get(name);
    const memberIds = sub ? [...sub.members].sort(byString) : [];
    if (!sub || memberIds.length < 2) {
      return {
        error: makeIssue('group-id-unknown', `groupId 对应的子组件声明不存在或已知成员不足 2：${groupId}`, { groupId }),
      };
    }
    return {
      seedMemberIds: memberIds,
      seedSubMeta: sub,
      seedComponentId: sub.unitId,
    };
  }

  // branch:<rootId>：完整 snap.on 后代闭包，至少 2 个成员
  if (!partMap.has(name)) {
    return {
      error: makeIssue('group-id-unknown', `branch 根实例不存在：${groupId}`, { groupId, partId: name }),
    };
  }
  const seen = new Set([name]);
  const queue = [name];
  while (queue.length > 0) {
    const cur = queue.shift();
    for (const child of topo.snapChildren.get(cur) || []) {
      if (!seen.has(child)) {
        seen.add(child);
        queue.push(child);
      }
    }
  }
  if (seen.size < 2) {
    return {
      error: makeIssue('group-id-unknown', `branch 已知 snap 后代成员不足 2：${groupId}`, { groupId, partId: name }),
    };
  }
  return {
    seedMemberIds: [...seen].sort(byString),
    seedComponentId: null,
  };
}

function primaryComponentOfPart(pid, topo) {
  const units = topo.unitsByPart.get(pid);
  if (!units || units.length === 0) return null;
  const mod = units.find((u) => u.kind === 'module');
  return (mod || units[0]).componentId;
}

/**
 * 在完整闭合集上收集结构/机构/斜装/挂接/环路/未知引用阻断。
 * 注意：仅检查拓扑与机械/挂接关系，不读取人工锁定、confirmed 状态或目录几何。
 */
function collectStructuralBlockers(model, partMap, topo, closureSet, touchedUnits, seedInfo, parsed) {
  const blockers = [];
  const closureIds = [...closureSet].sort(byString);

  // 1) 种子与相交模块/子组件的未知成员、父级成环、超深、游离父级
  const modMetas = new Map();
  if (seedInfo.seedModuleMeta) modMetas.set(seedInfo.seedModuleMeta.unitId, seedInfo.seedModuleMeta);
  for (const unit of touchedUnits.values()) {
    if (unit.kind === 'module' && unit.moduleMeta) {
      modMetas.set(unit.moduleMeta.unitId, unit.moduleMeta);
    }
  }
  for (const unitId of [...modMetas.keys()].sort(byString)) {
    const meta = modMetas.get(unitId);
    if (meta.cyclicModules.length > 0) {
      blockers.push(makeIssue(
        'module-cycle',
        `模块 ${unitId} 存在 parent 继承环路（涉及：${meta.cyclicModules.join('、')}）`,
        { groupId: unitId }
      ));
    }
    if (meta.depthModules.length > 0) {
      blockers.push(makeIssue(
        'module-depth-exceeded',
        `模块 ${unitId} 嵌套深度超过上限 ${MAX_MODULE_DEPTH}（超限节点：${meta.depthModules.join('、')}）`,
        { groupId: unitId }
      ));
    }
    if (meta.missingParents.length > 0) {
      blockers.push(makeIssue(
        'unknown-module-parent',
        `模块 ${unitId} 引用了未声明的父模块（${meta.missingParents.join('、')}）`,
        { groupId: unitId }
      ));
    }
    if (meta.unknown.length > 0) {
      blockers.push(makeIssue(
        'unknown-member-reference',
        `模块 ${unitId} 包含未知或非法成员引用（${meta.unknown.slice(0, 6).join('、')}）`,
        { groupId: unitId }
      ));
    }
  }

  const subMetas = new Map();
  if (seedInfo.seedSubMeta) subMetas.set(seedInfo.seedSubMeta.unitId, seedInfo.seedSubMeta);
  for (const unit of touchedUnits.values()) {
    if (unit.kind === 'subassembly' && unit.subMeta) {
      subMetas.set(unit.subMeta.unitId, unit.subMeta);
    }
  }
  for (const unitId of [...subMetas.keys()].sort(byString)) {
    const sub = subMetas.get(unitId);
    if (sub.unknown.length > 0) {
      blockers.push(makeIssue(
        'unknown-member-reference',
        `子组件 ${unitId} 包含未知或非法成员引用（${sub.unknown.slice(0, 6).join('、')}）`,
        { groupId: unitId }
      ));
    }
  }

  // 2) 闭合集内的 snap 断裂或成环
  for (const pid of closureIds) {
    if (topo.malformedSnap.has(pid)) {
      blockers.push(makeIssue(
        'broken-snap-reference',
        `成员 ${pid} 的 snap 声明残缺或缺少有效 snap.on`,
        { partId: pid }
      ));
    } else if (topo.missingSnapParent.has(pid)) {
      blockers.push(makeIssue(
        'broken-snap-reference',
        `成员 ${pid} 的 snap.on 指向不存在的零件 ${topo.missingSnapParent.get(pid)}`,
        { partId: pid }
      ));
    }
    if (topo.cyclicSnap.has(pid)) {
      blockers.push(makeIssue(
        'snap-cycle',
        `成员 ${pid} 处于 snap.on 依赖环路中`,
        { partId: pid }
      ));
    }
  }

  // 3) 保护可开合/滑动/可拆机构（绝不折叠为刚体边，不移动枢轴）
  for (const mech of Array.isArray(model.mechanisms) ? model.mechanisms : []) {
    if (!isObj(mech)) continue;
    const mechParts = new Set([
      ...idList(mech.parts),
      ...idList(mech.anchor),
      ...idList(mech.pivotPart),
    ]);
    for (const grp of Array.isArray(mech.groups) ? mech.groups : []) {
      for (const gid of idList(grp)) mechParts.add(gid);
    }
    const hitParts = closureIds.filter((pid) => mechParts.has(pid));
    if (hitParts.length === 0) continue;
    const mid = cleanId(mech.id);
    const label = mid || '?';
    const typeLabel = typeof mech.type === 'string' && mech.type.trim() ? mech.type.trim() : 'mechanism';
    blockers.push(makeIssue(
      'mechanism-intersection',
      `闭合与受保护机构 ${label}（${typeLabel}）相交（涉及成员：${hitParts.slice(0, 6).join('、')}${hitParts.length > 6 ? ` 等 ${hitParts.length} 件` : ''}），禁止把机构折叠为刚体或自动移动枢轴`,
      {
        ...(mid ? { mechanismId: mid } : {}),
        partId: hitParts[0],
        groupId: parsed.groupId,
      }
    ));
  }

  // 4) 非 90° 斜装静态角子组件
  for (const spec of collectAngledSubassemblies(model)) {
    const specParts = new Set(idList(spec.parts));
    const hitParts = closureIds.filter((pid) => specParts.has(pid));
    if (hitParts.length === 0) continue;
    const sid = cleanId(spec.id);
    const isHinge = spec.type === 'hinge';
    blockers.push(makeIssue(
      'angled-subassembly',
      `闭合与静态斜装单元 ${sid || '?'}（${spec.restAngle}°）相交（涉及成员：${hitParts.slice(0, 6).join('、')}）`,
      {
        partId: hitParts[0],
        ...(isHinge && sid ? { mechanismId: sid } : {}),
        ...(!isHinge && sid ? { groupId: `subassembly:${sid}` } : {}),
      }
    ));
  }

  // 5) 含运动/斜装字段的声明子组件及其锚点
  for (const s of Array.isArray(model.subassemblies) ? model.subassemblies : []) {
    if (!isObj(s) || !subassemblyHasMotion(s)) continue;
    const sid = cleanId(s.id);
    const subParts = new Set([
      ...idList(s.parts),
      ...(sid && topo.subRows.has(sid) ? topo.subRows.get(sid).members : []),
    ]);
    const hitParts = closureIds.filter((pid) => subParts.has(pid));
    const anchorId = cleanId(s.anchor);
    const subGroupId = sid ? `subassembly:${sid}` : undefined;
    if (hitParts.length > 0) {
      blockers.push(makeIssue(
        'motion-subassembly',
        `闭合与含运动/斜装字段的子组件 ${sid || '?'} 相交（涉及成员：${hitParts.slice(0, 6).join('、')}）`,
        {
          partId: hitParts[0],
          ...(subGroupId ? { groupId: subGroupId } : {}),
        }
      ));
      if (s.anchor !== undefined && s.anchor !== null && (!anchorId || !partMap.has(anchorId))) {
        blockers.push(makeIssue(
          'dangling-subassembly-anchor',
          `运动子组件 ${sid || '?'} 的锚点 ${String(s.anchor)} 不存在于模型中`,
          { ...(subGroupId ? { groupId: subGroupId } : {}) }
        ));
      }
    }
    if (anchorId && closureSet.has(anchorId)) {
      const outsideCount = [...subParts].filter((pid) => partMap.has(pid) && !closureSet.has(pid)).length;
      if (outsideCount > 0 || hitParts.length === 0) {
        blockers.push(makeIssue(
          'motion-subassembly-anchor',
          `闭合包含运动/斜装子组件 ${sid || '?'} 的受保护锚点 ${anchorId}`,
          {
            partId: anchorId,
            ...(subGroupId ? { groupId: subGroupId } : {}),
          }
        ));
      }
    }
  }

  // 6) 显式 model.mounts 3D 挂接约束
  const allPartIds = new Set(partMap.keys());
  for (const mt of Array.isArray(model.mounts) ? model.mounts : []) {
    if (!isObj(mt)) continue;
    const mtId = cleanId(mt.id);
    const label = mtId || cleanId(mt.submodel) || '?';
    const relatedParts = new Set();
    for (const ref of [mt.on, mt.anchor]) {
      const rid = cleanId(ref);
      if (rid && partMap.has(rid)) relatedParts.add(rid);
    }
    if (isObj(mt.idMap)) {
      for (const mapped of Object.values(mt.idMap)) {
        const rid = cleanId(mapped);
        if (rid && partMap.has(rid)) relatedParts.add(rid);
      }
    }
    if (mt.submodel && isObj(model.submodels?.[mt.submodel])) {
      const sub = model.submodels[mt.submodel];
      const prefix = mt.prefix ?? `${mt.id || mt.submodel}_`;
      for (const sp of Array.isArray(sub.parts) ? sub.parts : []) {
        if (!isObj(sp) || typeof sp.id !== 'string') continue;
        const pid = cleanId(mt.idMap?.[sp.id] || (allPartIds.has(sp.id) ? sp.id : `${prefix}${sp.id}`));
        if (pid && partMap.has(pid)) relatedParts.add(pid);
      }
    }
    const hitParts = closureIds.filter((pid) =>
      relatedParts.has(pid) || (mtId && cleanId(partMap.get(pid)?.subassembly) === mtId));
    if (hitParts.length > 0) {
      blockers.push(makeIssue(
        'explicit-assembly-mount',
        `闭合受显式装配挂接 model.mounts ${label} 约束（涉及成员：${hitParts.slice(0, 6).join('、')}）`,
        {
          partId: hitParts[0],
          ...(mtId ? { groupId: `subassembly:${mtId}` } : {}),
        }
      ));
    }
  }

  // 7) 内部独立 mount / subassemblyAnchor 与外部 mount / subassemblyAnchor 依赖
  for (const pid of closureIds) {
    const p = partMap.get(pid);
    const snapOn = topo.snapParent.get(pid) || null;
    if (p.mount !== undefined && p.mount !== null && p.mount !== '') {
      const mount = cleanId(p.mount);
      if (!mount || !partMap.has(mount)) {
        blockers.push(makeIssue(
          'dangling-mount-reference',
          `成员 ${pid} 的 mount 指向不存在的零件 ${String(p.mount)}`,
          { partId: pid }
        ));
      } else if (snapOn !== mount) {
        blockers.push(makeIssue(
          'explicit-mount-dependency',
          `成员 ${pid} 声明了与 snap.on 不一致的独立挂接 mount=${mount}`,
          { partId: pid }
        ));
      }
    }
    if (p.subassemblyAnchor !== undefined && p.subassemblyAnchor !== null && p.subassemblyAnchor !== '') {
      const anchor = cleanId(p.subassemblyAnchor);
      if (!anchor || !partMap.has(anchor)) {
        blockers.push(makeIssue(
          'dangling-subassembly-anchor',
          `成员 ${pid} 的 subassemblyAnchor 指向不存在的零件 ${String(p.subassemblyAnchor)}`,
          { partId: pid }
        ));
      } else if (!closureSet.has(anchor) && snapOn !== anchor) {
        blockers.push(makeIssue(
          'subassembly-anchor-dependency',
          `成员 ${pid} 声明了闭合外 3D 锚点 subassemblyAnchor=${anchor}`,
          { partId: pid }
        ));
      }
    }
  }

  for (const extId of [...partMap.keys()].sort(byString)) {
    if (closureSet.has(extId)) continue;
    const ext = partMap.get(extId);
    const extSnapOn = topo.snapParent.get(extId) || null;
    const extMount = cleanId(ext.mount);
    if (extMount && extMount !== extSnapOn && closureSet.has(extMount)) {
      blockers.push(makeIssue(
        'external-mount-dependent',
        `闭合外零件 ${extId} 通过独立 mount 依赖闭合内成员 ${extMount}`,
        { partId: extId }
      ));
    }
    const extAnchor = cleanId(ext.subassemblyAnchor);
    if (extAnchor && closureSet.has(extAnchor)) {
      blockers.push(makeIssue(
        'external-subassembly-anchor-dependent',
        `闭合外零件 ${extId} 将闭合内成员 ${extAnchor} 声明为 subassemblyAnchor`,
        { partId: extId }
      ));
    }
  }

  return finalizeIssues(blockers);
}

/**
 * 解析指定自然种子的跨组件刚体依赖闭包与结构/机构阻断（纯函数、只读、确定性）。
 *
 * @param {object} model
 * @param {string} groupId 形如 `module:<id>` / `subassembly:<id>` / `branch:<rootId>`
 * @returns {object}
 */
export function resolveJointClosure(model, groupId) {
  const errors = [];
  const warnings = [];
  const parsed = parseGroupId(groupId);
  if (!parsed) {
    errors.push(makeIssue(
      'group-id-invalid',
      `groupId 不合法，必须为 module:<id> / subassembly:<id> / branch:<rootId>：${String(groupId)}`
    ));
  }

  const partMap = normalizeModelParts(model, errors);

  const failOut = (extra = {}) => ({
    ok: false,
    errors: finalizeIssues(errors),
    warnings: finalizeIssues(warnings),
    groupId: parsed ? parsed.groupId : (typeof groupId === 'string' && groupId.trim() ? groupId.trim() : null),
    source: parsed ? parsed.source : null,
    seedMemberIds: [],
    memberIds: [],
    addedMemberIds: [],
    componentIds: [],
    expanded: false,
    steps: [],
    blockers: [],
    ...extra,
  });

  if (errors.length > 0) {
    return failOut();
  }

  const topo = buildTopologyIndex(model, partMap);
  const seedInfo = collectSeed(parsed, partMap, topo);
  if (seedInfo.error) {
    errors.push(seedInfo.error);
    return failOut();
  }

  const seedMemberIds = seedInfo.seedMemberIds;
  const seedSet = new Set(seedMemberIds);
  const closureSet = new Set(seedMemberIds);
  const steps = [];
  const touchedUnits = new Map();
  const componentIds = new Set();

  if (seedInfo.seedComponentId) {
    if (parsed.source === 'subassembly') {
      const subMeta = seedInfo.seedSubMeta;
      const modMatch = topo.moduleResolvedCache.get(parsed.name);
      const sameMembersAsMod = Boolean(modMatch)
        && modMatch.memberIds.length === seedMemberIds.length
        && modMatch.memberIds.every((pid, idx) => pid === seedMemberIds[idx]);
      const isAlias = Boolean(modMatch)
        && ((subMeta?.moduleBacked && !subMeta.declaredRow && subMeta.partFieldCount === 0) || sameMembersAsMod);
      componentIds.add(isAlias ? modMatch.unitId : seedInfo.seedComponentId);
    } else {
      componentIds.add(seedInfo.seedComponentId);
    }
  }
  if (seedInfo.seedModuleMeta) {
    for (const mid of seedInfo.seedModuleMeta.traversedModules) {
      const childRow = topo.modRows.get(mid);
      if (childRow && childRow.directMembers.size > 0) componentIds.add(childRow.unitId);
    }
  }

  // 有限确定性不动点扩展：
  //   阶段 A：对已进入闭合的每个成员，补全其全部直接相交声明结构单元（module 向下闭包子模块 / subassembly 含单件）；
  //   阶段 B：沿闭合内全部成员的出向 snap.on 子件向外扩展一层；
  //   重复直到不动点。绝不上爬静止 snap 父件或祖先 snap 分支。
  const expandedUnits = new Set();
  const expandedSnapParents = new Set();

  const completeIntersectingUnits = () => {
    let changed = true;
    while (changed) {
      changed = false;
      const snapshot = [...closureSet].sort(byString);
      for (const uid of snapshot) {
        const units = topo.unitsByPart.get(uid) || [];
        for (const unit of units) {
          componentIds.add(unit.componentId);
          touchedUnits.set(unit.componentId, unit);
          if (unit.kind === 'module' && unit.moduleMeta) {
            for (const mid of unit.moduleMeta.traversedModules) {
              const childRow = topo.modRows.get(mid);
              if (childRow && childRow.directMembers.size > 0) componentIds.add(childRow.unitId);
            }
          }
          if (expandedUnits.has(unit.componentId)) continue;
          expandedUnits.add(unit.componentId);
          for (const memberId of unit.memberIds) {
            if (closureSet.has(memberId)) continue;
            closureSet.add(memberId);
            changed = true;
            steps.push({
              kind: 'unit-member',
              fromId: uid,
              partId: memberId,
              componentId: unit.componentId,
            });
          }
        }
      }
    }
  };

  completeIntersectingUnits();
  let expandedSnap = true;
  while (expandedSnap) {
    expandedSnap = false;
    const snapshot = [...closureSet].sort(byString);
    for (const uid of snapshot) {
      if (expandedSnapParents.has(uid)) continue;
      expandedSnapParents.add(uid);
      for (const childId of topo.snapChildren.get(uid) || []) {
        if (closureSet.has(childId)) continue;
        closureSet.add(childId);
        expandedSnap = true;
        const compId = primaryComponentOfPart(childId, topo);
        steps.push({
          kind: 'snap-child',
          fromId: uid,
          partId: childId,
          ...(compId ? { componentId: compId } : {}),
        });
      }
    }
    if (expandedSnap) completeIntersectingUnits();
  }

  const memberIds = [...closureSet].sort(byString);
  const addedMemberIds = memberIds.filter((id) => !seedSet.has(id));
  const blockers = collectStructuralBlockers(model, partMap, topo, closureSet, touchedUnits, seedInfo, parsed);

  return {
    ok: true,
    errors: [],
    warnings: finalizeIssues(warnings),
    groupId: parsed.groupId,
    source: parsed.source,
    seedMemberIds,
    memberIds,
    addedMemberIds,
    componentIds: [...componentIds].sort(byString),
    expanded: addedMemberIds.length > 0,
    steps,
    blockers,
  };
}
