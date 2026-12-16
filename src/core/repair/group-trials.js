/**
 * @fileoverview Phase 37 (A): 刚体组局部扣合平移与绕真实附着法向四分之一圈旋转的物理试算与门禁。
 *
 * 只读、确定性、同步纯函数模块（无文件 I/O、无时间戳、不改写输入模型/目录/请求/观察记录）：
 *   · 独立执行输入、成员声明完整性、真值锁（含 observations.lockedFacts）、内部刚性连通性、
 *     外部支撑与结构/机构/斜装/显式装配挂接（model.mounts）前置门禁，不依赖视觉规划结果；
 *   · 允许组内 snap.on、仅指向 snap.on 的普通 part.mount 以及整组移动的普通模块/非斜装子组件，
 *     同时绝不把外部受保护父件锁死为不可锚定（父件可锚定且保持原样不动）；
 *   · 仅基于已核实的外部刚性连接器接触，在同一父件的同法向连接点上枚举局部扣合平移与绕真实附着法向
 *     的 0/90/180/270° 刚体正交变换，严格保持全部内部连接器索引与米制刚体几何；
 *   · 边界多支撑一致时重新解析变化的边界 snap 索引，不一致或丢失次级支撑则拒绝；
 *   · 每个 feasible 试算均经 `{ ...original, ...after }` 仅覆写目标成员回放，并通过完整严格校验
 *     （STRICT_OPTS：seamAudit + motionAudit + assemblyAudit + strictAssembly + submodel）零新增
 *     error/warning/declared-overlap 及真实 recompute 全模型零漂移验证。
 */
import { validate } from '../core.js';
import { recompute } from '../assembly/mounts.js';
import { partBoxes } from '../collision/boxes.js';
import { partsCollide } from '../collision/sweep.js';
import {
  partConnectors,
  partsConnected,
  connectorPairMatches,
  lockingClutchStats,
  snapPart,
} from '../connectors/matching.js';
import { collectAngledSubassemblies } from '../geom/angled-subassembly.js';
import { ROTS, UPS, r6, partCenter } from '../geom/transforms.js';
import {
  STRICT_OPTS,
  extras,
  declaredCollisionPairs,
  finiteDefinition,
  isTrialGeometrySupported,
  snapIndexCheck,
} from '../convert/trial-substitutions.js';
import {
  clone,
  isObj,
  finite,
  byString,
  cleanId,
  getDef,
  toMetric3,
  distStuds,
  distMetric,
  boxesSignature,
  connectorsSignature,
  collectModelBoxSignatures,
  normalizeSnapRecord,
  poseOf,
  applySnotDepth,
  isStudKind,
  isCenterTubeReceptor,
  resolveMatchingSnapPairs,
  isRigidClutchConnected,
  collectInternalConnectorRelations,
  verifyInternalConnectorRelations,
  transformRigidGroup,
  groupMetricCentroid,
  groupVisualSignature,
  checkInternalSelfCollision,
  collectExactRigidConnectorPairs,
  findInternalNonRigidJoint,
  checkExactRigidInternalConnectivity,
  verifyBoundaryRematch,
} from './group-geometry.js';
import {
  createFieldGuard,
  createFieldBlockCounter,
  noteFieldBlock,
  describeFieldBlock,
} from './field-guard.js';

export const GROUP_TRIALS_FORMAT = 'brickkit-group-trials/1';

const DEFAULT_MAX_TRIALS = 24;
const MAX_TRIALS_LIMIT = 100;
const MAX_SHIFT_STUDS = 2.5;
const MAX_ANCHORS_PER_PARENT = 24;
const MAX_CANDIDATES_PER_KIND = 16;
const MAX_EXCLUSIONS = 64;
const MAX_REASONS = 12;
const MAX_MODULE_DEPTH = 64;
const KIND_ORDER = Object.freeze(['move', 'rotate', 'combined']);
const GROUP_SOURCES = new Set(['module', 'subassembly', 'branch']);

const sample = (arr, n = 6) => arr.slice(0, n).join(', ') + (arr.length > n ? ` …(+${arr.length - n})` : '');

export function buildGroupIssue(code, msg, extra = {}) {
  const out = { code, msg };
  if (typeof extra.groupId === 'string' && extra.groupId) out.groupId = extra.groupId;
  if (typeof extra.partId === 'string' && extra.partId) out.partId = extra.partId;
  if (typeof extra.trialId === 'string' && extra.trialId) out.trialId = extra.trialId;
  if (typeof extra.photoId === 'string' && extra.photoId) out.photoId = extra.photoId;
  return out;
}
const issue = buildGroupIssue;

function idList(value) {
  if (typeof value === 'string') {
    const id = cleanId(value);
    return id ? [id] : [];
  }
  if (!Array.isArray(value)) return [];
  return value.map(cleanId).filter(Boolean);
}

export function parseGroupId(rawGroupId) {
  const gid = cleanId(rawGroupId);
  if (!gid) return null;
  const colon = gid.indexOf(':');
  if (colon <= 0 || colon === gid.length - 1) return null;
  const source = gid.slice(0, colon);
  const name = cleanId(gid.slice(colon + 1));
  if (!GROUP_SOURCES.has(source) || !name) return null;
  return { groupId: gid, source, name };
}

export function sameSortedIds(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function getContainerLockReason(entry) {
  if (!isObj(entry)) return null;
  if (entry.protected === true) return 'protected:true';
  if (entry.locked === true) return 'locked:true';
  if (entry.manualLock === true) return 'manualLock:true';
  if (entry.userLocked === true) return 'userLocked:true';
  if (entry.lock === true) return 'lock:true';
  if (entry.frozen === true) return 'frozen:true';
  if (entry.userConfirmed === true) return 'userConfirmed:true';
  if (entry.status === 'confirmed') return 'status:confirmed';
  if (typeof entry.confirmedBy === 'string' && entry.confirmedBy.trim()) return `confirmedBy:${entry.confirmedBy.trim()}`;
  if (typeof entry.lockedBy === 'string' && entry.lockedBy.trim()) return `lockedBy:${entry.lockedBy.trim()}`;
  if (typeof entry.lockReason === 'string' && entry.lockReason.trim()) return `lockReason:${entry.lockReason.trim()}`;
  return null;
}

function subassemblyHasMotionSpec(sub) {
  if (!isObj(sub)) return false;
  if (sub.pivot !== undefined || sub.axis !== undefined || sub.range !== undefined || sub.offset !== undefined) return true;
  if (finite(sub.restAngle) && Math.abs(sub.restAngle) > 1e-4) return true;
  return false;
}

function buildGroupModelIndices(model, observations) {
  const trueLocks = new Map();
  const groupLocks = new Map();
  const mechParts = new Map();
  const angledParts = new Map();
  const supportDeclParts = new Map();
  const illegalParts = new Map();
  const assemblyMountParts = new Map();
  const assemblyMountSubs = new Map();
  const snapChildrenMap = new Map();
  const mountChildrenMap = new Map();
  const subAnchorChildrenMap = new Map();

  const addMap = (map, id, reason) => {
    const pid = cleanId(id);
    if (pid && !map.has(pid)) map.set(pid, reason);
  };
  const pushChild = (map, parentId, childId) => {
    let arr = map.get(parentId);
    if (!arr) { arr = []; map.set(parentId, arr); }
    arr.push(childId);
  };

  for (const field of ['protectedPartIds', 'protected', 'lockedPartIds', 'lockedIds', 'locked', 'manualLocks']) {
    for (const source of [model?.[field], model?.meta?.[field]]) {
      for (const id of idList(source)) addMap(trueLocks, id, `模型显式锁定字段 ${field}`);
    }
  }
  for (const field of ['lockedGroupIds', 'protectedGroupIds']) {
    for (const source of [model?.[field], model?.meta?.[field]]) {
      for (const id of idList(source)) addMap(groupLocks, id, `模型显式组锁 ${field}`);
    }
  }

  for (const [srcLabel, factList] of [
    ['observations', isObj(observations) ? observations.lockedFacts : null],
    ['model.meta', isObj(model?.meta) ? model.meta.lockedFacts : null],
  ]) {
    if (!Array.isArray(factList)) continue;
    for (const fact of factList) {
      if (!isObj(fact) || fact.authority !== 'user-confirmed') continue;
      const keyLabel = cleanId(fact.key) || cleanId(fact.id) || '?';
      for (const id of [...idList(fact.partIds), ...idList(fact.partId)]) {
        addMap(trueLocks, id, `${srcLabel} user-confirmed 真值锁 ${keyLabel}`);
      }
      for (const gid of [...idList(fact.groupIds), ...idList(fact.groupId)]) {
        addMap(groupLocks, gid, `${srcLabel} user-confirmed 组真值锁 ${keyLabel}`);
      }
    }
  }

  for (const m of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isObj(m)) continue;
    const mid = cleanId(m.id);
    if (!mid) continue;
    const lockReason = getContainerLockReason(m);
    if (lockReason) addMap(groupLocks, `module:${mid}`, `模块声明显式锁 (${lockReason})`);
  }
  for (const s of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!isObj(s)) continue;
    const sid = cleanId(s.id);
    if (sid) {
      const lockReason = getContainerLockReason(s);
      if (lockReason) addMap(groupLocks, `subassembly:${sid}`, `子组件声明显式锁 (${lockReason})`);
    }
    if (subassemblyHasMotionSpec(s)) {
      const label = sid || '?';
      for (const id of idList(s.parts)) addMap(angledParts, id, `运动/斜装子组件 ${label}`);
    }
  }

  for (const m of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    if (!isObj(m)) continue;
    const label = cleanId(m.id) || '?';
    for (const id of idList(m.parts)) addMap(mechParts, id, `可开合机构 ${label}`);
    for (const g of Array.isArray(m.groups) ? m.groups : []) {
      for (const id of idList(g)) addMap(mechParts, id, `可开合机构 ${label} 刚体组`);
    }
  }

  for (const spec of collectAngledSubassemblies(model)) {
    const label = cleanId(spec.id) || '?';
    for (const id of idList(spec.parts)) addMap(angledParts, id, `斜装静态角子组件 ${label} (${spec.restAngle}°)`);
  }

  for (const listName of ['restSupports', 'groundSupports', 'assemblyAccess']) {
    for (const item of Array.isArray(model?.[listName]) ? model[listName] : []) {
      if (!isObj(item)) continue;
      for (const id of [
        ...idList(item.part),
        ...idList(item.parts),
        ...idList(item.on),
        ...idList(item.lift?.parts),
      ]) addMap(supportDeclParts, id, `${listName} 声明成员`);
      for (const ins of Array.isArray(item.insertions) ? item.insertions : []) {
        if (isObj(ins)) addMap(supportDeclParts, ins.part, `${listName} 插入件`);
      }
    }
  }

  for (const link of Array.isArray(model?.illegalLinks) ? model.illegalLinks : []) {
    if (!isObj(link)) continue;
    addMap(illegalParts, link.a, 'illegalLinks 声明件');
    addMap(illegalParts, link.b, 'illegalLinks 声明件');
  }

  const allPartIds = new Set((model.parts || []).filter((p) => isObj(p) && typeof p.id === 'string').map((p) => p.id));
  for (const mt of Array.isArray(model?.mounts) ? model.mounts : []) {
    if (!isObj(mt)) continue;
    const label = cleanId(mt.id) || cleanId(mt.submodel) || '?';
    addMap(assemblyMountParts, mt.on, `model.mounts ${label} 父件`);
    addMap(assemblyMountParts, mt.anchor, `model.mounts ${label} 锚点`);
    if (typeof mt.id === 'string' && mt.id) addMap(assemblyMountSubs, mt.id, `model.mounts ${label}`);
    if (isObj(mt.idMap)) {
      for (const mapped of Object.values(mt.idMap)) addMap(assemblyMountParts, mapped, `model.mounts ${label} 映射件`);
    }
    if (mt.submodel && isObj(model?.submodels?.[mt.submodel])) {
      const sub = model.submodels[mt.submodel];
      const prefix = mt.prefix ?? `${mt.id || mt.submodel}_`;
      for (const sp of Array.isArray(sub.parts) ? sub.parts : []) {
        if (!isObj(sp) || typeof sp.id !== 'string') continue;
        const pid = mt.idMap?.[sp.id] || (allPartIds.has(sp.id) ? sp.id : `${prefix}${sp.id}`);
        addMap(assemblyMountParts, pid, `model.mounts ${label} 子模型成员`);
      }
    }
  }

  for (const p of model.parts || []) {
    if (!isObj(p) || typeof p.id !== 'string' || !p.id) continue;
    if (isObj(p.snap) && typeof p.snap.on === 'string' && p.snap.on) {
      pushChild(snapChildrenMap, p.snap.on, p.id);
    }
    if (typeof p.mount === 'string' && p.mount) {
      pushChild(mountChildrenMap, p.mount, p.id);
    }
    if (typeof p.subassemblyAnchor === 'string' && p.subassemblyAnchor) {
      pushChild(subAnchorChildrenMap, p.subassemblyAnchor, p.id);
    }
  }

  // 收集全部显式声明的子组件单位（禁止把完整声明的子组件拆成部分组试算）。
  const declaredSubassemblies = new Map();
  const addSubMember = (subId, pid) => {
    const sid = cleanId(subId);
    const cleanPid = cleanId(pid);
    if (!sid) return;
    if (!declaredSubassemblies.has(sid)) declaredSubassemblies.set(sid, new Set());
    if (cleanPid) declaredSubassemblies.get(sid).add(cleanPid);
  };
  for (const s of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!isObj(s) || !cleanId(s.id)) continue;
    const sid = cleanId(s.id);
    if (!declaredSubassemblies.has(sid)) declaredSubassemblies.set(sid, new Set());
    for (const id of idList(s.parts)) addSubMember(sid, id);
  }
  for (const m of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isObj(m) || m.subassembly !== true || !cleanId(m.id)) continue;
    const sid = cleanId(m.id);
    if (!declaredSubassemblies.has(sid)) declaredSubassemblies.set(sid, new Set());
    for (const id of idList(m.parts)) addSubMember(sid, id);
  }
  for (const p of model.parts || []) {
    if (!isObj(p) || !cleanId(p.id)) continue;
    if (typeof p.subassembly === 'string' && cleanId(p.subassembly)) {
      addSubMember(p.subassembly, p.id);
    }
    const pm = cleanId(p.module) ?? cleanId(p.group);
    if (pm) {
      const modEntry = (model.modules || []).find((m) => isObj(m) && cleanId(m.id) === pm && m.subassembly === true);
      if (modEntry) addSubMember(pm, p.id);
    }
  }

  return {
    trueLocks,
    groupLocks,
    mechParts,
    angledParts,
    supportDeclParts,
    illegalParts,
    assemblyMountParts,
    assemblyMountSubs,
    snapChildrenMap,
    mountChildrenMap,
    subAnchorChildrenMap,
    declaredSubassemblies,
  };
}

function getInstanceTrueLockReason(part, indices) {
  if (part.protected === true) return 'protected:true';
  if (part.locked === true) return 'locked:true';
  if (part.manualLock === true) return 'manualLock:true';
  if (part.userLocked === true) return 'userLocked:true';
  if (part.lock === true) return 'lock:true';
  if (part.frozen === true) return 'frozen:true';
  if (part.userConfirmed === true) return 'userConfirmed:true';
  if (part.status === 'confirmed') return 'status:confirmed';
  if (typeof part.confirmedBy === 'string' && part.confirmedBy.trim()) return `confirmedBy:${part.confirmedBy.trim()}`;
  if (typeof part.lockedBy === 'string' && part.lockedBy.trim()) return `lockedBy:${part.lockedBy.trim()}`;
  if (typeof part.lockReason === 'string' && part.lockReason.trim()) return `lockReason:${part.lockReason.trim()}`;
  if (Array.isArray(part.rootAt) && Array.isArray(part.at)
    && part.rootAt.some((v, idx) => v !== part.at[idx])) {
    return 'rootAt 与 at 不一致（已固定根偏移）';
  }
  if (indices.trueLocks.has(part.id)) return indices.trueLocks.get(part.id);
  return null;
}

export function buildModuleIndex(model, byId) {
  const rows = new Map();
  for (const m of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isObj(m)) continue;
    const id = cleanId(m.id);
    if (!id) continue;
    const parentId = cleanId(m.parent);
    let row = rows.get(id);
    if (!row) {
      row = { id, parent: parentId, listed: [], unknown: [], selfCyclic: false };
      rows.set(id, row);
    }
    if (parentId === id) row.selfCyclic = true;
    for (const rawId of Array.isArray(m.parts) ? m.parts : []) {
      const pid = typeof rawId === 'string' ? cleanId(rawId) : null;
      if (pid && byId.has(pid)) {
        row.listed.push(pid);
      } else {
        const label = typeof rawId === 'string'
          ? (rawId.trim() ? rawId.trim().slice(0, 40) : JSON.stringify(rawId))
          : String(rawId).slice(0, 40);
        row.unknown.push(label);
      }
    }
  }

  const fieldMembers = new Map();
  for (const p of model.parts || []) {
    if (!isObj(p)) continue;
    const pid = cleanId(p.id);
    if (!pid || !byId.has(pid)) continue;
    const mid = cleanId(p.module) ?? cleanId(p.group);
    if (!mid) continue;
    if (!fieldMembers.has(mid)) fieldMembers.set(mid, []);
    fieldMembers.get(mid).push(pid);
  }

  // 当 model.modules 缺省或未显式声明该模块时，保留 p.module / p.group 字段级解析。
  for (const mid of [...fieldMembers.keys()].sort(byString)) {
    if (!rows.has(mid)) {
      rows.set(mid, { id: mid, parent: null, listed: [], unknown: [], selfCyclic: false });
    }
  }

  const childModules = new Map();
  for (const row of rows.values()) {
    const parent = row.parent;
    if (!parent || parent === row.id || !rows.has(parent)) continue;
    if (!childModules.has(parent)) childModules.set(parent, []);
    childModules.get(parent).push(row.id);
  }
  for (const list of childModules.values()) list.sort(byString);

  return { rows, fieldMembers, childModules };
}

export function resolveDeclaredModuleMembers(model, modName, byId, moduleIndex = null) {
  const idx = moduleIndex || buildModuleIndex(model, byId);
  if (!idx.rows.has(modName)) return null;

  const members = new Set();
  const unknown = new Set();
  const stack = new Set();
  const visited = new Set();
  let cyclic = false;
  let depthExceeded = false;

  const walk = (id, depth) => {
    if (depth > MAX_MODULE_DEPTH) {
      depthExceeded = true;
      return;
    }
    if (stack.has(id)) {
      cyclic = true;
      return;
    }
    if (visited.has(id)) return;
    const row = idx.rows.get(id);
    if (!row) return;
    if (row.selfCyclic) cyclic = true;

    stack.add(id);
    for (const pid of row.listed) members.add(pid);
    for (const pid of idx.fieldMembers.get(id) || []) members.add(pid);
    for (const bad of row.unknown) unknown.add(bad);

    for (const cid of idx.childModules.get(id) || []) {
      walk(cid, depth + 1);
    }
    stack.delete(id);
    visited.add(id);
  };

  walk(modName, 0);

  return {
    memberIds: [...members].sort(byString),
    unknown: [...unknown].sort(byString),
    cyclic,
    depthExceeded,
  };
}

function resolveDeclaredSubassemblyMembers(model, subName, indices) {
  if (!indices.declaredSubassemblies.has(subName)) return null;
  return [...indices.declaredSubassemblies.get(subName)].sort(byString);
}

function collectSnapDescendants(rootId, snapChildrenMap) {
  const seen = new Set([rootId]);
  const queue = [rootId];
  while (queue.length) {
    const cur = queue.pop();
    for (const childId of snapChildrenMap.get(cur) || []) {
      if (!seen.has(childId)) {
        seen.add(childId);
        queue.push(childId);
      }
    }
  }
  return seen;
}

function buildDerivedSnapRecord(origPart, parentId, studIdx, recIdx, under, snappedRot, snappedUp, {
  isImplicit,
  anchorChanged,
  sameBaselineAnchor,
  hasBaselineAlong,
  baselineAlong,
}) {
  const rec = {
    on: parentId,
    stud: studIdx,
    receptor: recIdx,
    ...(under ? { under: true } : {}),
  };
  const baseRot = origPart.rot ?? 0;
  const baseUp = origPart.up || '+y';
  const origSnap = origPart.snap;
  const orientChanged = snappedRot !== baseRot || snappedUp !== baseUp;
  if (isImplicit || anchorChanged || orientChanged || (isObj(origSnap) && Object.hasOwn(origSnap, 'rot'))) {
    rec.rot = snappedRot;
  }
  if (isImplicit || anchorChanged || orientChanged || (isObj(origSnap) && Object.hasOwn(origSnap, 'up'))) {
    rec.up = snappedUp;
  }
  if (sameBaselineAnchor && hasBaselineAlong) {
    rec.along = baselineAlong;
  }
  return rec;
}

function quickGroupHint({
  externalParts,
  extById,
  placedMembers,
  defById,
  placedBoxesById,
  placedBoxesSigById,
  placedConnById,
  baseBoxesSigById,
  baseExternalNeighborPairs,
  baseExternalContacts,
  forbiddenNewContactIds,
  strictBoundaryMode = false,
  unresolvedBoundarySnaps,
  pairDeclared,
  extDefById,
  extBoxesById,
  extConnById,
}) {
  if (unresolvedBoundarySnaps.length > 0) return 1;
  const placedById = new Map(placedMembers.map((p) => [p.id, p]));

  if (strictBoundaryMode && Array.isArray(baseExternalContacts)) {
    const rematch = verifyBoundaryRematch({
      baseExternalContacts,
      candMemberById: placedById,
      defById,
      candBoxesSigById: placedBoxesSigById,
      candConnById: placedConnById,
      externalParts,
      extById,
      extDefById,
      extConnById,
      forbiddenNewContactIds,
    });
    if (!rematch.ok) return 1;
  } else {
    // 检查全部外部直接邻居是否仍扣合（含次级支撑）。
    for (const rel of baseExternalNeighborPairs) {
      const m = placedById.get(rel.memberId);
      const e = extById.get(rel.extId);
      if (!m || !e) return 1;
      const defM = defById.get(m.id);
      const defE = extDefById.get(e.id);
      const connM = placedConnById.get(m.id);
      const connE = extConnById.get(e.id);
      if (!defM || !defE || !connM || !connE) return 1;
      if (!partsConnected(m, defM, e, defE, connM, connE)) return 1;
      if (rel.rigid && lockingClutchStats(connM, connE).antistudPairs <= 0) return 1;
    }
  }

  // 检查组成员与全部外部件（含父件）的 3D 实体穿模。
  for (const m of placedMembers) {
    const defM = defById.get(m.id);
    const boxM = placedBoxesById.get(m.id);
    const connM = placedConnById.get(m.id);
    const mBoxesChanged = placedBoxesSigById.get(m.id) !== baseBoxesSigById.get(m.id);
    for (const e of externalParts) {
      const defE = extDefById.get(e.id);
      const boxE = extBoxesById.get(e.id);
      const connE = extConnById.get(e.id);
      if (!defE || !boxE || !connE) return 1;
      try {
        const hit = partsCollide(m, defM, boxM, e, defE, boxE, { connA: connM, connB: connE });
        if (hit && (!pairDeclared(m.id, e.id) || mBoxesChanged)) return 1;
      } catch {
        return 1;
      }
    }
  }

  return 0;
}

function compareCandidateRepresentative(a, b) {
  return (a.unresolvedBoundarySnaps.length === 0 ? 0 : 1) - (b.unresolvedBoundarySnaps.length === 0 ? 0 : 1)
    || KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind)
    || Number(a.anchorIsCenterTube) - Number(b.anchorIsCenterTube)
    || Number(b.anchorIsBoundarySnapMember) - Number(a.anchorIsBoundarySnapMember)
    || Number(a.anchorChanged) - Number(b.anchorChanged)
    || a.rotation - b.rotation
    || a.anchor.stud - b.anchor.stud
    || a.anchor.receptor - b.anchor.receptor
    || byString(a.anchor.partId, b.anchor.partId)
    || byString(a.anchor.parentId, b.anchor.parentId);
}

function buildGroupCandidates({
  model,
  catalog,
  byId,
  groupInfo,
  externalParts,
  extDefById,
  extBoxesById,
  extConnById,
  pairDeclared,
  stats,
  strictBoundaryMode = false,
  fieldGuard = null,
  fieldBlocked = null,
}) {
  const {
    memberIds,
    members,
    memberSet,
    defById,
    baseBoxesSigById,
    baseVisualSig,
    baseGroupCentroid,
    groupSpan,
    baselineInternal,
    resolvedBaselineSnaps,
    boundarySnapIds,
    baseExternalNeighborPairs,
    baseExternalContacts,
    forbiddenNewContactIds,
    rigidContacts,
  } = groupInfo;

  // 按 (parentId, partId, dir, under) 聚合驱动锚点族；边界显式 snap 优先。
  const familyMap = new Map();
  for (const contact of rigidContacts) {
    const key = `${contact.parentId}\u0000${contact.partId}\u0000${contact.dir}\u0000${contact.under ? 1 : 0}`;
    let fam = familyMap.get(key);
    if (!fam) {
      fam = {
        parentId: contact.parentId,
        partId: contact.partId,
        dir: contact.dir,
        under: contact.under,
        isBoundarySnapMember: boundarySnapIds.has(contact.partId),
        contacts: [],
      };
      familyMap.set(key, fam);
    }
    fam.contacts.push(contact);
  }
  const families = [...familyMap.values()].sort((a, b) =>
    Number(b.isBoundarySnapMember) - Number(a.isBoundarySnapMember)
    || byString(a.parentId, b.parentId)
    || byString(a.partId, b.partId)
    || byString(a.dir, b.dir)
    || Number(a.under) - Number(b.under)
  );
  // Phase 37 保留显式边界 snap 驱动约束；联合严格模式允许全部基线刚性外部支撑族参与枚举（同几何仍按 boundarySnap 优先去重）。
  const activeFamilies = (!strictBoundaryMode && families.some((f) => f.isBoundarySnapMember))
    ? families.filter((f) => f.isBoundarySnapMember)
    : families;

  const baseMemberById = new Map(members.map((m) => [m.p.id, m]));
  const maxAnchorRadius = MAX_SHIFT_STUDS + groupSpan + 1.5;
  const byVisualSig = new Map();

  for (const fam of activeFamilies) {
    if (fieldGuard?.bailed) break;
    const parent = byId.get(fam.parentId);
    const parentDef = extDefById.get(fam.parentId);
    const parentConn = extConnById.get(fam.parentId);
    const anchorEntry = baseMemberById.get(fam.partId);
    if (!parent || !parentDef || !parentConn || !anchorEntry) continue;

    const aDef = anchorEntry.def;
    const aConn = anchorEntry.conn;
    const aCenter = partCenter(anchorEntry.p, aDef);
    const baseContactKeys = new Set(fam.contacts.map((c) => `${c.stud}:${c.receptor}`));
    const baseContactStuds = new Set(fam.contacts.map((c) => c.stud));
    const baseContactRecs = new Set(fam.contacts.map((c) => c.receptor));
    const refContact = fam.contacts[0];
    const refPos = refContact.pos;

    const rawParentAnchors = fam.under ? (parentConn.receptors || []) : (parentConn.studs || []);
    const filteredParentAnchors = rawParentAnchors
      .filter((a) => {
        if (!a || a.dir !== fam.dir) return false;
        if (fam.under) {
          if (a.kind !== 'antistud') return false;
          if (isCenterTubeReceptor(a) && !baseContactStuds.has(a.index)) return false;
        } else if (!isStudKind(a)) {
          return false;
        }
        return distStuds(a.pos, aCenter) <= maxAnchorRadius;
      })
      .sort((a, b) => {
        const aExact = baseContactStuds.has(a.index) ? 0 : 1;
        const bExact = baseContactStuds.has(b.index) ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
        return distStuds(a.pos, refPos) - distStuds(b.pos, refPos) || a.index - b.index;
      })
      .slice(0, MAX_ANCHORS_PER_PARENT);

    const rawChildAnchors = fam.under ? (aConn.studs || []) : (aConn.receptors || []);
    const filteredChildAnchors = rawChildAnchors.filter((c) => {
      if (!c || c.dir !== fam.dir) return false;
      if (fam.under) return isStudKind(c);
      if (c.kind !== 'antistud') return false;
      if (isCenterTubeReceptor(c) && !baseContactRecs.has(c.index)) return false;
      return true;
    });

    for (const pAnchor of filteredParentAnchors) {
      if (fieldGuard?.bailed) break;
      for (const cAnchor of filteredChildAnchors) {
        if (fieldGuard?.bailed) break;
        const anchorShift = distStuds(pAnchor.pos, cAnchor.pos);
        if (anchorShift > MAX_SHIFT_STUDS + groupSpan + 1e-6) continue;

        for (const rotDeg of ROTS) {
          if (fieldGuard?.bailed) break;
          if (rotDeg === 0 && baseContactKeys.has(`${pAnchor.index}:${cAnchor.index}`)) {
            stats.noOps += 1;
            continue;
          }

          const placed = transformRigidGroup({
            members,
            parent,
            parentDef,
            parentConn,
            studIndex: pAnchor.index,
            anchorId: fam.partId,
            anchorReceptor: cAnchor.index,
            rotDeg,
            under: fam.under,
          });
          if (!placed) continue;

          const placedById = new Map(placed.map((p) => [p.id, p]));
          const placedBoxesById = new Map();
          const placedBoxesSigById = new Map();
          const placedConnById = new Map();
          const placedConnSigById = new Map();
          let geomOk = true;
          for (const p of placed) {
            const def = defById.get(p.id);
            try {
              const b = partBoxes(p, def);
              const c = partConnectors(p, def);
              placedBoxesById.set(p.id, b);
              placedBoxesSigById.set(p.id, boxesSignature(b));
              placedConnById.set(p.id, c);
              placedConnSigById.set(p.id, connectorsSignature(c));
            } catch {
              geomOk = false;
              break;
            }
          }
          if (!geomOk) continue;

          // 过滤零几何/视觉变化的空操作（不消耗试算预算）。
          const visualSig = groupVisualSignature(placed, placedBoxesSigById, placedConnSigById);
          if (visualSig === baseVisualSig) {
            stats.noOps += 1;
            continue;
          }

          // 局部移动范围约束：平移限制 <= MAX_SHIFT_STUDS；旋转限制锚点与质心范围合理。
          const candCentroid = groupMetricCentroid(placed, defById);
          const shift = distMetric(candCentroid, baseGroupCentroid);
          if (rotDeg === 0 && shift > MAX_SHIFT_STUDS + 1e-6) continue;
          if (rotDeg !== 0 && shift > MAX_SHIFT_STUDS + groupSpan + 1e-6) continue;
          if (rotDeg !== 0 && distStuds(pAnchor.pos, refPos) > MAX_SHIFT_STUDS + groupSpan + 1e-6) continue;

          // 校验全部内部连接器关系与内部无自碰撞。
          if (verifyInternalConnectorRelations(baselineInternal, memberIds, placedConnById)) continue;
          if (checkInternalSelfCollision(placed, defById, placedBoxesById, placedConnById, pairDeclared)) continue;

          // 为每个成员构造完整 Pose（含内部 snap 索引保真、边界 snap 实际连接重解析、rot/up/rootAt/snot）。
          const changes = [];
          const unresolvedBoundarySnaps = [];
          let internalSnapValid = true;

          for (const pid of memberIds) {
            const origEntry = baseMemberById.get(pid);
            const orig = origEntry.p;
            const def = origEntry.def;
            const cand = placedById.get(pid);
            const beforePose = poseOf(orig);
            const afterOverride = {
              part: orig.part,
              at: [...cand.at],
              rot: cand.rot ?? 0,
              up: cand.up || '+y',
              ...(orig.snot !== undefined ? { snot: cand.snot ?? 0 } : {}),
            };

            const baseSnapInfo = resolvedBaselineSnaps.get(pid);
            if (baseSnapInfo) {
              if (baseSnapInfo.isInternal) {
                const parentPlaced = placedById.get(baseSnapInfo.on);
                const parentDefInt = defById.get(baseSnapInfo.on);
                const snapRec = buildDerivedSnapRecord(
                  orig,
                  baseSnapInfo.on,
                  baseSnapInfo.stud,
                  baseSnapInfo.receptor,
                  baseSnapInfo.under,
                  afterOverride.rot,
                  afterOverride.up,
                  {
                    isImplicit: baseSnapInfo.isImplicit,
                    anchorChanged: false,
                    sameBaselineAnchor: true,
                    hasBaselineAlong: baseSnapInfo.hasAlong,
                    baselineAlong: baseSnapInfo.along,
                  }
                );
                // 预验内部 snap 在变换后的内部父件上经 snapPart 精确复现盒几何。
                try {
                  let checkSnapped = snapPart(
                    parentPlaced,
                    parentDefInt,
                    snapRec.stud,
                    {
                      id: orig.id,
                      part: orig.part,
                      rot: afterOverride.rot,
                      up: afterOverride.up,
                      ...(orig.connectorFrame ? { connectorFrame: orig.connectorFrame } : {}),
                    },
                    def,
                    snapRec.receptor,
                    { under: Boolean(snapRec.under), ...(snapRec.along !== undefined ? { along: snapRec.along } : {}) }
                  );
                  if (Number.isInteger(orig.snot) && orig.snot !== 0) {
                    checkSnapped = applySnotDepth(checkSnapped, orig.snot, afterOverride.up);
                  }
                  const checkSig = boxesSignature(partBoxes({ ...cand, ...checkSnapped }, def));
                  if (checkSig !== placedBoxesSigById.get(pid)) {
                    internalSnapValid = false;
                    break;
                  }
                } catch {
                  internalSnapValid = false;
                  break;
                }
                afterOverride.snap = snapRec;
              } else {
                // 边界 snap：在原外部父件上按真实 connectorPairMatches + snapPart 重新解析索引。
                const extParent = byId.get(baseSnapInfo.on);
                const extParentDef = extDefById.get(baseSnapInfo.on);
                const extParentConn = extConnById.get(baseSnapInfo.on);
                let matches = [];
                if (extParent && extParentDef) {
                  if (strictBoundaryMode && extParentConn) {
                    const exact = collectExactRigidConnectorPairs(
                      cand,
                      def,
                      placedBoxesSigById.get(pid),
                      placedConnById.get(pid),
                      extParent,
                      extParentDef,
                      extParentConn
                    );
                    matches = exact.rigidPairs
                      .filter((p) => p.under === baseSnapInfo.under)
                      .sort((a, b) => Number(a.isCenterTube) - Number(b.isCenterTube)
                        || a.stud - b.stud
                        || a.receptor - b.receptor);
                  } else {
                    matches = resolveMatchingSnapPairs(
                      cand,
                      def,
                      placedBoxesSigById.get(pid),
                      extParent,
                      extParentDef,
                      { under: baseSnapInfo.under }
                    );
                  }
                }
                if (!matches.length) {
                  unresolvedBoundarySnaps.push(`${pid}->${baseSnapInfo.on}`);
                  afterOverride.snap = normalizeSnapRecord(orig.snap);
                } else {
                  let chosen = null;
                  if (pid === fam.partId && baseSnapInfo.on === fam.parentId && baseSnapInfo.under === fam.under) {
                    chosen = matches.find((m) => m.stud === pAnchor.index && m.receptor === cAnchor.index) || null;
                  }
                  if (!chosen) {
                    chosen = matches.find((m) => m.stud === baseSnapInfo.stud && m.receptor === baseSnapInfo.receptor) || matches[0];
                  }
                  const sameBaselineAnchor = chosen.stud === baseSnapInfo.stud
                    && chosen.receptor === baseSnapInfo.receptor
                    && chosen.under === baseSnapInfo.under;
                  const anchorChanged = !sameBaselineAnchor;
                  afterOverride.snap = buildDerivedSnapRecord(
                    orig,
                    baseSnapInfo.on,
                    chosen.stud,
                    chosen.receptor,
                    chosen.under,
                    afterOverride.rot,
                    afterOverride.up,
                    {
                      isImplicit: baseSnapInfo.isImplicit,
                      anchorChanged,
                      sameBaselineAnchor,
                      hasBaselineAlong: baseSnapInfo.hasAlong,
                      baselineAlong: baseSnapInfo.along,
                    }
                  );
                }
              }
            }

            changes.push({
              partId: pid,
              before: beforePose,
              after: poseOf(orig, afterOverride),
            });
          }
          if (!internalSnapValid) continue;

          // 字段约束必须在入队/去重/上限与预算消耗之前过滤未授权候选，且保留合法替代。
          let fieldDeltas = null;
          if (fieldGuard && fieldGuard.active) {
            const verdict = fieldGuard.checkCandidate(
              changes.map((c) => ({ partId: c.partId, after: c.after })),
              { groupId: groupInfo.groupId }
            );
            if (verdict.status === 'blocked') {
              noteFieldBlock(fieldBlocked, verdict.violations);
              continue;
            }
            if (verdict.status !== 'ok') continue;
            fieldDeltas = verdict.deltas;
          }

          const baseAnchorSnap = resolvedBaselineSnaps.get(fam.partId);
          const sameBaselineSnapIdx = baseAnchorSnap && !baseAnchorSnap.isInternal && baseAnchorSnap.on === fam.parentId && baseAnchorSnap.under === fam.under
            ? (baseAnchorSnap.stud === pAnchor.index && baseAnchorSnap.receptor === cAnchor.index)
            : baseContactKeys.has(`${pAnchor.index}:${cAnchor.index}`);
          const sameBaselineAnchor = baseContactKeys.has(`${pAnchor.index}:${cAnchor.index}`);
          const sameAnchorPivot = distStuds(pAnchor.pos, cAnchor.pos) <= 1e-4;
          const kind = rotDeg === 0
            ? 'move'
            : ((sameBaselineAnchor || sameAnchorPivot || shift <= 0.75) ? 'rotate' : 'combined');

          const isOneStud = rotDeg === 0 && Math.abs(shift - 1) <= 0.15;
          const cheapHint = quickGroupHint({
            externalParts,
            extById: byId,
            placedMembers: placed,
            defById,
            placedBoxesById,
            placedBoxesSigById,
            placedConnById,
            baseBoxesSigById,
            baseExternalNeighborPairs,
            baseExternalContacts,
            forbiddenNewContactIds,
            strictBoundaryMode,
            unresolvedBoundarySnaps,
            pairDeclared,
            extDefById,
            extBoxesById,
            extConnById,
          });

          const anchorRecord = {
            parentId: fam.parentId,
            partId: fam.partId,
            stud: pAnchor.index,
            receptor: cAnchor.index,
            ...(fam.under ? { under: true } : {}),
          };

          const candidate = {
            kind,
            rotation: rotDeg,
            rotationAxis: fam.dir,
            anchor: anchorRecord,
            anchorChanged: !sameBaselineSnapIdx,
            anchorIsCenterTube: fam.under ? isCenterTubeReceptor(pAnchor) : isCenterTubeReceptor(cAnchor),
            anchorIsBoundarySnapMember: fam.isBoundarySnapMember,
            changes,
            placedBoxesSigById,
            placedConnSigById,
            unresolvedBoundarySnaps,
            shift: r6(shift),
            isOneStud,
            cheapHint,
            ...(fieldDeltas ? { fieldDeltas } : {}),
            visualSig,
            canonicalKey: JSON.stringify([
              kind,
              rotDeg,
              anchorRecord,
              changes.map((c) => [c.partId, c.after.at, c.after.rot, c.after.up, c.after.snot ?? 0]),
            ]),
          };

          const existing = byVisualSig.get(visualSig);
          if (existing) {
            stats.duplicates += 1;
            if (compareCandidateRepresentative(candidate, existing) < 0) {
              byVisualSig.set(visualSig, candidate);
            }
          } else {
            byVisualSig.set(visualSig, candidate);
          }
        }
      }
    }
  }

  const buckets = { move: [], rotate: [], combined: [] };
  for (const cand of byVisualSig.values()) {
    buckets[cand.kind].push(cand);
  }

  for (const kind of KIND_ORDER) {
    const list = buckets[kind];
    list.sort((a, b) => a.cheapHint - b.cheapHint
      || Number(b.isOneStud) - Number(a.isOneStud)
      || Number(a.anchorChanged) - Number(b.anchorChanged)
      || a.shift - b.shift
      || a.rotation - b.rotation
      || byString(a.canonicalKey, b.canonicalKey));
    const kept = list.slice(0, MAX_CANDIDATES_PER_KIND);
    stats.combinatoricsTruncated += Math.max(0, list.length - kept.length);
    buckets[kind] = kept;
  }

  return buckets;
}

function evaluateGroupCandidatePhysics({
  model,
  catalog,
  byId,
  groupInfo,
  externalParts,
  extDefById,
  extBoxesById,
  extConnById,
  baseline,
  baselineRecomp,
  baselineRecompError,
  baselineBoxesById,
  baselineBoxFailures,
  baselineRecompBoxesById,
  baselineRecompBoxFailures,
  pairDeclared,
  candSpec,
  strictBoundaryMode = false,
}) {
  const {
    memberIds,
    memberSet,
    defById,
    baseBoxesSigById,
    baselineInternal,
    baseExternalNeighborPairs,
    baseExternalContacts,
    forbiddenNewContactIds,
  } = groupInfo;

  if (candSpec.unresolvedBoundarySnaps.length > 0) {
    return {
      status: 'rejected',
      reasons: [`boundary-snap-unresolvable:边界 snap 在原外部父件上无法重新扣合（${sample(candSpec.unresolvedBoundarySnaps)}）`],
    };
  }

  // 0. 基线若存在影响本组成员的未决风险（unverified/uncertain/undecided），禁止通过。
  const affectedBaselineUncertain = [...(baseline.warnings || []), ...(baseline.info || [])]
    .filter((item) => /unverified|uncertain|undecided/i.test(item.code || '')
      && Array.isArray(item.parts)
      && item.parts.some((id) => memberSet.has(id)));
  if (affectedBaselineUncertain.length) {
    return {
      status: 'unverified',
      reasons: [`baseline-affected-part-unverified:${sample(affectedBaselineUncertain.map((x) => x.code))}`],
    };
  }

  // 1. 仅按 `{ ...original, ...after }` 覆写目标成员构造候选模型，不改写任何非目标件与非几何字段。
  const changeById = new Map(candSpec.changes.map((c) => [c.partId, c]));
  let candModel;
  const candMemberById = new Map();
  const candBoxesById = new Map();
  const candBoxesSigById = new Map();
  const candConnById = new Map();
  const candConnSigById = new Map();
  try {
    candModel = clone(model);
    for (let i = 0; i < candModel.parts.length; i++) {
      const orig = candModel.parts[i];
      if (!orig || !changeById.has(orig.id)) continue;
      const after = clone(changeById.get(orig.id).after);
      if (after.part !== orig.part) {
        return { status: 'rejected', reasons: [`design-change-forbidden:${orig.id}`] };
      }
      const patched = { ...orig, ...after };
      candModel.parts[i] = patched;
      candMemberById.set(orig.id, patched);
      const def = defById.get(orig.id);
      const boxes = partBoxes(patched, def);
      const conn = partConnectors(patched, def);
      candBoxesById.set(orig.id, boxes);
      candBoxesSigById.set(orig.id, boxesSignature(boxes));
      candConnById.set(orig.id, conn);
      candConnSigById.set(orig.id, connectorsSignature(conn));
    }
  } catch (e) {
    return { status: 'rejected', reasons: [`candidate-geometry-failed:${e?.message || String(e)}`] };
  }

  if (candMemberById.size !== memberIds.length) {
    return { status: 'rejected', reasons: ['candidate-member-omission'] };
  }

  // 2. 全量 3D 实体穿模校验（含父件、全外部件、组内自碰撞），严禁 allowCollision 掩盖位姿变化后的碰撞。
  for (const pid of memberIds) {
    const m = candMemberById.get(pid);
    const origM = changeById.get(pid).before;
    const defM = defById.get(pid);
    const boxM = candBoxesById.get(pid);
    const connM = candConnById.get(pid);
    const mPoseChanged = candBoxesSigById.get(pid) !== baseBoxesSigById.get(pid)
      || (m.rot ?? 0) !== (origM.rot ?? 0)
      || (m.up || '+y') !== (origM.up || '+y');

    for (const e of externalParts) {
      const defE = extDefById.get(e.id);
      if (!defE) {
        return { status: 'rejected', reasons: [`unknown-external-def:${e.id}`] };
      }
      let hit;
      try {
        hit = partsCollide(m, defM, boxM, e, defE, extBoxesById.get(e.id), { connA: connM, connB: extConnById.get(e.id) });
      } catch (err) {
        return { status: 'rejected', reasons: [`geometry-failed:${e.id}:${err?.message || String(err)}`] };
      }
      if (hit) {
        if (!pairDeclared(pid, e.id)) {
          return { status: 'rejected', reasons: [`overlap:${pid} 与外部件 ${e.id} 在 [${hit.join(',')}] 发生实体穿模`] };
        }
        if (mPoseChanged) {
          return {
            status: 'rejected',
            reasons: [`unsafe-collision-exclusion:${pid} 姿态/位置变化后与 allowCollision 声明对 ${e.id} 发生实体穿模，禁止沿用基线豁免`],
          };
        }
      }
    }
  }

  const selfHit = checkInternalSelfCollision(
    memberIds.map((id) => candMemberById.get(id)),
    defById,
    candBoxesById,
    candConnById,
    pairDeclared
  );
  if (selfHit) {
    return { status: 'rejected', reasons: [`internal-overlap:${selfHit}`] };
  }

  // 3. 组内全部原连接器配对索引、刚性连通性与成员 snap 索引完整性校核。
  const internalBroken = verifyInternalConnectorRelations(baselineInternal, memberIds, candConnById);
  if (internalBroken) {
    return { status: 'rejected', reasons: [internalBroken] };
  }
  for (const pid of memberIds) {
    const snapBroken = snapIndexCheck(candModel, catalog, candMemberById.get(pid), defById.get(pid), candConnById.get(pid));
    if (snapBroken.length) {
      return { status: 'rejected', reasons: [`snap-index-broken:${sample(snapBroken)}`] };
    }
  }

  // 4. 校验选定锚点以及全部原外部直接邻居（含多支撑/次级支撑）均保持真实物理扣合。
  const { anchor } = candSpec;
  const anchorParentConn = extConnById.get(anchor.parentId);
  const anchorMemberConn = candConnById.get(anchor.partId);
  const pEnd = anchor.under ? anchorParentConn?.receptors?.[anchor.stud] : anchorParentConn?.studs?.[anchor.stud];
  const mEnd = anchor.under ? anchorMemberConn?.studs?.[anchor.receptor] : anchorMemberConn?.receptors?.[anchor.receptor];
  const anchorMatched = Boolean(pEnd && mEnd && (anchor.under ? connectorPairMatches(mEnd, pEnd) : connectorPairMatches(pEnd, mEnd)));
  if (!anchorMatched) {
    return { status: 'rejected', reasons: [`anchor-disconnected:${anchor.partId}->${anchor.parentId}#${anchor.stud}/${anchor.receptor}`] };
  }

  let verifiedBoundaryPairs = null;
  if (strictBoundaryMode) {
    const rematch = verifyBoundaryRematch({
      baseExternalContacts: baseExternalContacts || [],
      candMemberById,
      defById,
      candBoxesSigById,
      candConnById,
      externalParts,
      extById: byId,
      extDefById,
      extConnById,
      forbiddenNewContactIds,
    });
    if (!rematch.ok) {
      return {
        status: 'rejected',
        reasons: [rematch.reason],
      };
    }
    verifiedBoundaryPairs = rematch.boundaryPairs;

    // 确认选定锚点与全部边界 snap 均落入已验证的刚性边界重配对集合。
    const pairLookup = new Map(
      verifiedBoundaryPairs.map((bp) => [`${bp.memberId}\u0000${bp.outsideId}`, bp])
    );
    const anchorBp = pairLookup.get(`${anchor.partId}\u0000${anchor.parentId}`);
    const anchorInBp = Boolean(anchorBp?.after?.some(
      (p) => p.stud === anchor.stud && p.receptor === anchor.receptor && Boolean(p.under) === Boolean(anchor.under)
    ));
    if (!anchorInBp) {
      return {
        status: 'rejected',
        reasons: [`anchor-not-in-boundary-pairs:${anchor.partId}->${anchor.parentId}#${anchor.stud}/${anchor.receptor}`],
      };
    }
    for (const pid of memberIds) {
      const m = candMemberById.get(pid);
      if (!isObj(m?.snap) || typeof m.snap.on !== 'string' || memberSet.has(m.snap.on)) continue;
      const bp = pairLookup.get(`${pid}\u0000${m.snap.on}`);
      const snapInBp = Boolean(bp?.after?.some(
        (p) => p.stud === m.snap.stud && p.receptor === m.snap.receptor && Boolean(p.under) === Boolean(m.snap.under)
      ));
      if (!snapInBp) {
        return {
          status: 'rejected',
          reasons: [`boundary-snap-not-in-rigid-rematch:${pid}->${m.snap.on}#${m.snap.stud}/${m.snap.receptor}`],
        };
      }
    }
  } else {
    const lostSupports = [];
    for (const rel of baseExternalNeighborPairs) {
      const m = candMemberById.get(rel.memberId);
      const e = byId.get(rel.extId);
      const defM = defById.get(rel.memberId);
      const defE = extDefById.get(rel.extId);
      const connM = candConnById.get(rel.memberId);
      const connE = extConnById.get(rel.extId);
      const ok = Boolean(m && e && defM && defE && connM && connE
        && partsConnected(m, defM, e, defE, connM, connE)
        && (!rel.rigid || lockingClutchStats(connM, connE).antistudPairs > 0));
      if (!ok) lostSupports.push(`${rel.memberId}<->${rel.extId}`);
    }
    if (lostSupports.length) {
      return {
        status: 'rejected',
        reasons: [`lost-external-support:原外部支撑不再扣合（${sample(lostSupports)}）`],
        extra: { lostSupports },
      };
    }
  }

  // 5. 全量严格校验（STRICT_OPTS）：零新增 error、零新增 warning、零新增 declared-overlap，未决项 fail closed。
  let report;
  try {
    report = validate(candModel, catalog, STRICT_OPTS);
  } catch (e) {
    return { status: 'rejected', reasons: [`candidate-validation-failed:${e?.message || String(e)}`] };
  }
  const newErrors = extras(report.errors, baseline.errors);
  if (!report.ok || newErrors.length) {
    const codes = newErrors.length ? newErrors.map((x) => x.code) : (report.errors || []).map((x) => x.code);
    return {
      status: 'rejected',
      reasons: [`new-structural-error:${sample(codes)}`],
      extra: { newIssues: newErrors.slice(0, 6).map((x) => ({ code: x.code, msg: x.msg })) },
    };
  }
  const newWarnings = extras(report.warnings, baseline.warnings);
  if (newWarnings.length) {
    return {
      status: 'rejected',
      reasons: [`new-structural-warning:${sample(newWarnings.map((x) => x.code))}`],
      extra: { newIssues: newWarnings.slice(0, 6).map((x) => ({ code: x.code, msg: x.msg })) },
    };
  }
  const newInfo = extras(report.info, baseline.info);
  const newDeclaredOverlap = newInfo.filter((x) => x.code === 'declared-overlap');
  if (newDeclaredOverlap.length) {
    return {
      status: 'rejected',
      reasons: [`unsafe-collision-exclusion:新增 allowCollision 豁免重叠（${sample(newDeclaredOverlap.map((x) => (x.parts || []).join('<->')))}）`],
    };
  }
  const uncertain = newInfo.filter((x) => /unverified|uncertain|undecided/i.test(x.code || ''));
  if (uncertain.length) {
    return {
      status: 'unverified',
      reasons: [`motion-or-geometry-unverified:${sample(uncertain.map((x) => x.code))}`],
    };
  }

  // 6. 真实参数化装配树重放（recompute）：校验全部目标成员与全部未改动外部件均零漂移、无缺漏。
  let candRecomp;
  try {
    candRecomp = recompute(clone(candModel), catalog);
  } catch (e) {
    const touchesGroup = Array.isArray(e?.parts) && e.parts.some((id) => memberSet.has(id));
    if (!baselineRecompError || touchesGroup) {
      return { status: 'rejected', reasons: [`recompute-failed:${e?.code || e?.message || String(e)}`] };
    }
    return {
      status: 'unverified',
      reasons: [`baseline-recompute-failed:基线存在预存重算失败（${e?.code ? `${e.code}: ` : ''}${e?.message || String(e)}），无法验证完整装配重放`],
    };
  }

  if (!Array.isArray(candRecomp.parts) || candRecomp.parts.length !== model.parts.length) {
    return { status: 'rejected', reasons: ['recompute-part-count-mismatch'] };
  }

  const recompById = new Map();
  for (let i = 0; i < candRecomp.parts.length; i++) {
    const rp = candRecomp.parts[i];
    const orig = model.parts[i];
    if (!rp || !orig || rp.id !== orig.id) {
      return { status: 'rejected', reasons: [`recompute-ordering-or-id-mismatch:${orig?.id || i}`] };
    }
    recompById.set(rp.id, rp);
  }

  for (const pid of memberIds) {
    const recompM = recompById.get(pid);
    const candM = candMemberById.get(pid);
    const defM = defById.get(pid);
    if (!recompM) {
      return { status: 'rejected', reasons: [`recompute-missing-member:${pid}`] };
    }
    let rBoxSig;
    let rConnSig;
    try {
      rBoxSig = boxesSignature(partBoxes(recompM, defM));
      rConnSig = connectorsSignature(partConnectors(recompM, defM));
    } catch (e) {
      return { status: 'rejected', reasons: [`recompute-geometry-failed:${pid}:${e?.message || String(e)}`] };
    }
    if (rBoxSig !== candBoxesSigById.get(pid)
      || rConnSig !== candConnSigById.get(pid)
      || (recompM.rot ?? 0) !== (candM.rot ?? 0)
      || (recompM.up || '+y') !== (candM.up || '+y')) {
      return {
        status: 'rejected',
        reasons: [`recompute-geometry-drift:成员 ${pid} 经 recompute 重算后几何或朝向与 after 不一致`],
      };
    }
  }

  const baseRecompById = (baselineRecomp && Array.isArray(baselineRecomp.parts))
    ? new Map(baselineRecomp.parts.filter((p) => p && p.id).map((p) => [p.id, p]))
    : null;

  for (const origE of externalParts) {
    const recompE = recompById.get(origE.id);
    if (!recompE) {
      return { status: 'rejected', reasons: [`recompute-missing-non-target:${origE.id}`] };
    }
    const defE = extDefById.get(origE.id);
    if (!defE) {
      return {
        status: 'unverified',
        reasons: [`baseline-geometry-unverified:非目标零件 ${origE.id} 缺少目录定义 ${String(origE.part)}`],
      };
    }
    const baseFailure = baselineBoxFailures.get(origE.id) || baselineRecompBoxFailures?.get(origE.id);
    if (baseFailure) {
      return {
        status: 'unverified',
        reasons: [`baseline-geometry-unverified:非目标零件 ${origE.id} 基线几何无效（${baseFailure}）`],
      };
    }
    const expectedSig = baselineRecompBoxesById
      ? baselineRecompBoxesById.get(origE.id)
      : baselineBoxesById.get(origE.id);
    if (expectedSig === undefined) {
      return {
        status: 'unverified',
        reasons: [`baseline-geometry-unverified:非目标零件 ${origE.id} 缺失基线几何签名`],
      };
    }
    let otherSig;
    try {
      otherSig = boxesSignature(partBoxes(recompE, defE));
    } catch (e) {
      return { status: 'rejected', reasons: [`recompute-non-target-failed:${origE.id}:${e?.message || String(e)}`] };
    }
    const refE = baseRecompById?.get(origE.id) || origE;
    if (otherSig !== expectedSig
      || (recompE.rot ?? 0) !== (refE.rot ?? 0)
      || (recompE.up || '+y') !== (refE.up || '+y')) {
      return {
        status: 'rejected',
        reasons: [`recompute-non-target-drift:重算后非目标零件 ${origE.id} 发生几何或朝向偏移`],
      };
    }
  }

  const reasons = [
    'no-new-structural-issues',
    'internal-rigid-preserved',
    'external-supports-preserved',
    'snap-indices-valid',
    'recompute-verified',
  ];
  if (strictBoundaryMode && verifiedBoundaryPairs) {
    reasons.push('boundary-rematch-verified');
  }
  if (candSpec.anchorChanged) {
    reasons.push(`anchor-changed:${anchor.parentId}#${anchor.stud}/${anchor.receptor}`);
  }
  const extra = {
    rotationAxis: candSpec.rotationAxis,
    shiftStuds: candSpec.shift,
    supportCount: strictBoundaryMode && verifiedBoundaryPairs
      ? verifiedBoundaryPairs.length
      : baseExternalNeighborPairs.length,
  };
  if (strictBoundaryMode && verifiedBoundaryPairs) {
    extra.boundaryPairs = verifiedBoundaryPairs;
  }
  return {
    status: 'feasible',
    reasons,
    extra,
  };
}

/**
 * @internal 初始化只读物理试算会话（基线 STRICT_OPTS 校验、recompute、索引与零件缓存）。
 * 仅供 group-trials 与 joint-trials 内部共享，不接受任意回调或跳过标志。
 */
export function createTrialPhysicsSession(model, catalog, requests, options = {}, format = GROUP_TRIALS_FORMAT) {
  const errors = [];
  const warnings = [];
  const trials = [];
  const exclusions = [];
  const stats = {
    format,
    baseline: null,
    requestedGroups: 0,
    eligibleGroups: 0,
    excludedGroups: 0,
    lockedExcluded: 0,
    evaluated: 0,
    truncated: 0,
    combinatoricsTruncated: 0,
    duplicates: 0,
    noOps: 0,
    skippedUnsupported: 0,
    budget: DEFAULT_MAX_TRIALS,
    byStatus: { feasible: 0, rejected: 0, unverified: 0 },
    byKind: { move: 0, rotate: 0, combined: 0 },
    changedModelParts: 0,
  };

  const pushExclusion = (groupId, code, msg, extra = {}) => {
    stats.excludedGroups += 1;
    if (exclusions.length < MAX_EXCLUSIONS) {
      exclusions.push(issue(code, msg, { groupId, ...extra }));
    }
  };

  const finish = () => {
    for (const t of trials) {
      if (Object.hasOwn(stats.byStatus, t.status)) stats.byStatus[t.status] += 1;
      if (Object.hasOwn(stats.byKind, t.kind)) stats.byKind[t.kind] += 1;
    }
    const result = {
      ok: errors.length === 0,
      errors,
      warnings,
      stats,
      exclusions,
      trials,
    };
    if (fieldGuard.active) result.fieldChecks = fieldGuard.fieldChecks();
    return result;
  };

  let fieldGuard = { active: false };

  const baseSession = {
    ready: false,
    model,
    catalog,
    requests,
    errors,
    warnings,
    trials,
    exclusions,
    stats,
    pushExclusion,
    finish,
  };

  if (!isObj(model) || !Array.isArray(model.parts)) {
    errors.push(issue('invalid-model', 'model 必须是含 parts 数组的对象'));
    return baseSession;
  }
  if (!isObj(catalog) || !isObj(catalog.parts)) {
    errors.push(issue('invalid-catalog', 'catalog 必须是含合并后 parts 表的对象'));
    return baseSession;
  }
  if (!Array.isArray(requests)) {
    errors.push(issue('invalid-requests', 'requests 必须是 Group 对象数组'));
    return baseSession;
  }
  if (options !== undefined && !isObj(options)) {
    errors.push(issue('invalid-options', 'options 必须是对象或省略'));
    return baseSession;
  }

  fieldGuard = createFieldGuard(model, catalog, options);
  if (fieldGuard.active) {
    for (const w of fieldGuard.warnings) warnings.push(w);
  }
  if (fieldGuard.active && !fieldGuard.ok) {
    for (const e of fieldGuard.errors) errors.push(e);
    return baseSession;
  }

  const maxTrialsRaw = options.maxTrials !== undefined ? options.maxTrials : DEFAULT_MAX_TRIALS;
  let maxTrials = DEFAULT_MAX_TRIALS;
  let budgetInvalid = false;
  if (Number.isInteger(maxTrialsRaw) && maxTrialsRaw >= 0 && maxTrialsRaw <= MAX_TRIALS_LIMIT) {
    maxTrials = maxTrialsRaw;
    if (maxTrials === 0) {
      warnings.push(issue('trial-budget-zero', 'maxTrials=0：基线与组前置仍会校验，但不执行任何物理试算'));
    }
  } else {
    errors.push(issue('invalid-max-trials', `maxTrials 必须是 0..${MAX_TRIALS_LIMIT} 的整数，收到 ${JSON.stringify(maxTrialsRaw)}；拒绝试算（fail closed）`));
    maxTrials = 0;
    budgetInvalid = true;
  }
  stats.budget = maxTrials;

  const observations = options.observations;
  if (observations !== undefined && observations !== null) {
    if (!isObj(observations) || (observations.lockedFacts !== undefined && !Array.isArray(observations.lockedFacts))) {
      errors.push(issue('invalid-observations', 'observations 必须是对象，且 lockedFacts（若存在）必须是数组'));
      return baseSession;
    }
  }

  // 基线严格校验（STRICT_OPTS）：基线无效时 fail closed，不产出任何试算。
  let baselineModel;
  let baseline;
  try {
    baselineModel = clone(model);
    baseline = validate(baselineModel, catalog, STRICT_OPTS);
  } catch (e) {
    errors.push(issue('baseline-failed', `基线校验无法完成：${e?.message || String(e)}；拒绝全部试算`));
  }
  const baselineOk = Boolean(baseline && baseline.ok && !(baseline.errors || []).length);
  if (baseline) {
    const codes = [...new Set((baseline.errors || []).map((x) => x.code))];
    stats.baseline = {
      ok: baselineOk,
      errors: (baseline.errors || []).length,
      warnings: (baseline.warnings || []).length,
      info: (baseline.info || []).length,
      errorCodes: codes,
      parts: baseline.stats?.parts ?? model.parts.length,
    };
    if (!baselineOk) {
      errors.push(issue('baseline-invalid', `基线已有 ${(baseline.errors || []).length} 个 error（${sample(codes)}）：候选不能把无效基线变成成功`));
    }
    warnings.push(issue('baseline-scope', `严格审计范围固定为 seamAudit + motionAudit + assemblyAudit + strictAssembly + submodel；基线 ${baseline.warnings.length} 条 warning 原样保留，候选不得新增任何 error 或 warning`));
  }
  warnings.push(issue('evidence-not-geometry', '照片/置信度/模块标签不构成物理刚性或通过证据；仅实测连接器、3D 几何与完整重放结果参与物理判定'));

  if (!baseline || !baselineOk || budgetInvalid) {
    return baseSession;
  }

  const byId = new Map();
  for (const p of model.parts) {
    if (isObj(p) && typeof p.id === 'string' && p.id && !byId.has(p.id)) {
      byId.set(p.id, p);
    }
  }
  const declared = declaredCollisionPairs(model);
  const pairDeclared = (a, b) => declared.has([a, b].sort().join('|'));
  const indices = buildGroupModelIndices(model, observations);
  const moduleIndex = buildModuleIndex(model, byId);
  const groundY = model.parts.length
    ? model.parts.reduce((mn, p) => (isObj(p) && Array.isArray(p.at) && finite(p.at[1]) && p.at[1] < mn ? p.at[1] : mn), Infinity)
    : 0;

  const baselineBoxCollection = collectModelBoxSignatures(model.parts, catalog);
  const baselineBoxesById = baselineBoxCollection.byId;
  const baselineBoxFailures = baselineBoxCollection.failures;
  if (baselineBoxFailures.size) {
    const firstFailures = [...baselineBoxFailures.entries()].slice(0, 4).map(([id, msg]) => `${id}:${msg}`);
    warnings.push(issue('baseline-box-signature-failed', `基线部分零件包围盒生成失败（${sample(firstFailures)}）`));
  }

  let baselineRecomp = null;
  let baselineRecompError = null;
  try {
    baselineRecomp = recompute(clone(model), catalog);
  } catch (e) {
    baselineRecompError = e;
    warnings.push(issue('baseline-recompute-failed', `基线装配重算存在预存失败（${e?.code ? `${e.code}: ` : ''}${e?.message || String(e)}）：受影响试算将保守保持 unverified`));
  }
  const baselineRecompCollection = (baselineRecomp && Array.isArray(baselineRecomp.parts))
    ? collectModelBoxSignatures(baselineRecomp.parts, catalog)
    : null;
  const baselineRecompBoxesById = baselineRecompCollection ? baselineRecompCollection.byId : null;
  const baselineRecompBoxFailures = baselineRecompCollection ? baselineRecompCollection.failures : null;
  if (baselineRecompBoxFailures && baselineRecompBoxFailures.size) {
    const firstFailures = [...baselineRecompBoxFailures.entries()].slice(0, 4).map(([id, msg]) => `${id}:${msg}`);
    warnings.push(issue('baseline-recompute-box-failed', `基线重算后部分零件包围盒无效（${sample(firstFailures)}）`));
  }

  // 预计算全部零件的连接器与包围盒（仅缓存合法零件，只读）。
  const partDefCache = new Map();
  const partBoxesCache = new Map();
  const partConnCache = new Map();
  for (const p of model.parts) {
    if (!isObj(p) || typeof p.id !== 'string' || !p.id) continue;
    const def = getDef(catalog, p.part);
    if (!def) continue;
    partDefCache.set(p.id, def);
    try {
      partBoxesCache.set(p.id, partBoxes(p, def));
      partConnCache.set(p.id, partConnectors(p, def));
    } catch { /* 缺失则在组前检/外部碰撞中显式失败 */ }
  }

  const forbiddenNewContactIds = new Set([
    ...indices.mechParts.keys(),
    ...indices.angledParts.keys(),
  ]);

  return {
    ...baseSession,
    ready: true,
    fieldGuard,
    maxTrials,
    baseline,
    baselineRecomp,
    baselineRecompError,
    baselineBoxesById,
    baselineBoxFailures,
    baselineRecompBoxesById,
    baselineRecompBoxFailures,
    byId,
    pairDeclared,
    indices,
    moduleIndex,
    groundY,
    partDefCache,
    partBoxesCache,
    partConnCache,
    forbiddenNewContactIds,
    seenGroupMembers: new Map(),
  };
}

/**
 * @internal 校验单条组请求的通用信封字段（groupId/source/locked/selected/memberIds/去重与冲突）。
 */
export function validateBaseGroupRequest(req, index, session) {
  const { byId, errors, stats, pushExclusion, seenGroupMembers } = session;
  stats.requestedGroups += 1;

  if (!isObj(req)) {
    errors.push(issue('invalid-group-request', `requests[${index}] 必须是含 groupId 与 memberIds 的对象`));
    pushExclusion(`request#${index}`, 'invalid-group-request', '组请求不是对象');
    return null;
  }

  const parsed = parseGroupId(req.groupId);
  if (!parsed) {
    const label = typeof req.groupId === 'string' && req.groupId.trim() ? req.groupId.trim() : `request#${index}`;
    errors.push(issue('invalid-group-request', `requests[${index}] 的 groupId=${JSON.stringify(req.groupId)} 不合法，必须为 module:<id> / subassembly:<id> / branch:<rootId>`, { groupId: label }));
    pushExclusion(label, 'invalid-group-request', 'groupId 缺少合法命名空间前缀');
    return null;
  }
  const { groupId, source, name } = parsed;

  if (req.source !== undefined && (typeof req.source !== 'string' || req.source !== source)) {
    errors.push(issue('invalid-group-request', `${groupId} 的 source=${JSON.stringify(req.source)} 与 groupId 前缀 ${source} 不一致`, { groupId }));
    pushExclusion(groupId, 'invalid-group-request', 'source 与 groupId 前缀不一致');
    return null;
  }
  if (req.locked !== undefined && typeof req.locked !== 'boolean') {
    errors.push(issue('invalid-group-request', `${groupId} 的 locked 必须是布尔值或省略`, { groupId }));
    pushExclusion(groupId, 'invalid-group-request', 'locked 字段类型非法');
    return null;
  }
  if (req.selected !== undefined && typeof req.selected !== 'boolean') {
    errors.push(issue('invalid-group-request', `${groupId} 的 selected 必须是布尔值或省略`, { groupId }));
    pushExclusion(groupId, 'invalid-group-request', 'selected 字段类型非法');
    return null;
  }
  if (!Array.isArray(req.memberIds)) {
    errors.push(issue('invalid-group-request', `${groupId} 的 memberIds 必须是字符串数组`, { groupId }));
    pushExclusion(groupId, 'invalid-group-request', 'memberIds 不是数组');
    return null;
  }

  const seenIds = new Set();
  let badMember = null;
  let dupMember = null;
  let unknownMember = null;
  const cleanMembers = [];
  for (const rawId of req.memberIds) {
    const mid = cleanId(rawId);
    if (!mid) { badMember = rawId; break; }
    if (seenIds.has(mid)) { dupMember = mid; break; }
    seenIds.add(mid);
    if (!byId.has(mid)) { unknownMember = mid; break; }
    cleanMembers.push(mid);
  }
  if (badMember !== null) {
    errors.push(issue('invalid-member-id', `${groupId} 包含非法成员 id：${JSON.stringify(badMember)}`, { groupId }));
    pushExclusion(groupId, 'invalid-member-id', 'memberIds 包含非法或空字符串');
    return null;
  }
  if (dupMember !== null) {
    errors.push(issue('duplicate-member-id', `${groupId} 的 memberIds 包含重复成员 ${dupMember}`, { groupId, partId: dupMember }));
    pushExclusion(groupId, 'duplicate-member-id', `memberIds 含重复成员 ${dupMember}`, { partId: dupMember });
    return null;
  }
  if (unknownMember !== null) {
    errors.push(issue('unknown-member-id', `${groupId} 引用了模型中不存在的零件实例 ${unknownMember}`, { groupId, partId: unknownMember }));
    pushExclusion(groupId, 'unknown-member-id', `零件实例 ${unknownMember} 不存在`, { partId: unknownMember });
    return null;
  }
  if (cleanMembers.length < 2) {
    errors.push(issue('invalid-group-membership', `${groupId} 成员数不足 2（收到 ${cleanMembers.length}）：刚体组至少需 2 个成员`, { groupId }));
    pushExclusion(groupId, 'invalid-group-membership', '成员数不足 2，不允许空组或单件组');
    return null;
  }

  const memberIds = cleanMembers.slice().sort(byString);
  const memberSet = new Set(memberIds);
  const memberKey = JSON.stringify(memberIds);

  if (seenGroupMembers.has(groupId)) {
    if (seenGroupMembers.get(groupId) === memberKey) {
      stats.duplicates += 1;
      return null;
    }
    errors.push(issue('conflicting-group-request', `重复的 groupId ${groupId} 携带了不一致的 memberIds`, { groupId }));
    pushExclusion(groupId, 'conflicting-group-request', '同一 groupId 的多次请求成员集合冲突');
    return null;
  }
  seenGroupMembers.set(groupId, memberKey);

  return { groupId, source, name, memberIds, memberSet };
}

/**
 * @internal 对已通过成员真实性核验的刚体组执行锁/结构/连通性/外部支撑门禁并生成候选队列项。
 */
export function prepareRigidGroupQueueEntry(session, {
  groupId,
  memberIds,
  memberSet,
  req,
  extraLockGroupIds = null,
  strictBoundaryMode = false,
  crossCutSeedSet = null,
}) {
  const {
    model,
    catalog,
    byId,
    pairDeclared,
    indices,
    moduleIndex,
    groundY,
    partDefCache,
    partBoxesCache,
    partConnCache,
    forbiddenNewContactIds,
    stats,
    pushExclusion,
  } = session;

  if (memberIds.length >= model.parts.length) {
    pushExclusion(groupId, 'model-sized-group', '组覆盖了整个模型，不允许整机级刚体试算');
    return null;
  }

  if (req.selected === false) {
    pushExclusion(groupId, 'group-not-selected', '请求标记 selected:false，跳过试算');
    return null;
  }
  if (req.locked === true) {
    stats.lockedExcluded += 1;
    pushExclusion(groupId, 'group-locked', '请求已标记 locked:true，拒绝强制试算');
    return null;
  }

  // 禁止拆分任何显式声明的子组件单位。
  let splitSub = null;
  for (const [subId, subMembers] of indices.declaredSubassemblies) {
    let overlap = 0;
    for (const sid of subMembers) {
      if (memberSet.has(sid)) overlap += 1;
    }
    if (overlap > 0 && overlap < subMembers.size) {
      splitSub = { subId, overlap, total: subMembers.size };
      break;
    }
  }
  if (splitSub) {
    pushExclusion(groupId, 'split-declared-subassembly', `禁止拆分已声明子组件 ${splitSub.subId}（仅覆盖 ${splitSub.overlap}/${splitSub.total} 件）`);
    return null;
  }

  // 联合严格模式不额外禁止「祖先模块的部分覆盖」：B 的闭包按完整相交单元向下补全，
  // 不会上拉静止父模块/父 snap 分支；成员真实性由 joint-trials 与 B 闭包逐项交叉核验。

  // 真值锁与显式锁定校验（含 observations.lockedFacts 与全部受影响组级锁，绝不混同 Phase 36 内部 snap 依赖保护）。
  const lockGroupCandidates = [groupId];
  if (extraLockGroupIds) {
    for (const gid of extraLockGroupIds) {
      if (typeof gid === 'string' && gid && !lockGroupCandidates.includes(gid)) {
        lockGroupCandidates.push(gid);
      }
    }
  }
  for (const candidateGid of lockGroupCandidates) {
    if (indices.groupLocks.has(candidateGid)) {
      stats.lockedExcluded += 1;
      const scopeLabel = candidateGid === groupId ? '' : `（受影响组 ${candidateGid}）`;
      pushExclusion(groupId, 'group-locked', `组被锁定${scopeLabel}（${indices.groupLocks.get(candidateGid)}）`);
      return null;
    }
  }

  let lockedHit = null;
  for (const pid of memberIds) {
    const reason = getInstanceTrueLockReason(byId.get(pid), indices);
    if (reason) {
      lockedHit = { pid, reason };
      break;
    }
  }
  if (lockedHit) {
    stats.lockedExcluded += 1;
    pushExclusion(groupId, 'group-locked', `成员 ${lockedHit.pid} 处于真值锁/确认/保护状态（${lockedHit.reason}），拒绝试算`, { partId: lockedHit.pid });
    return null;
  }

  // scoped 模式下补齐嵌套/别名组锁与显式容器锁（仍不把依赖/支撑当人工锁）。
  if (session.fieldGuard?.active) {
    let guardLockHit = null;
    for (const pid of memberIds) {
      const reason = session.fieldGuard.lockedReason(pid);
      if (reason) {
        guardLockHit = { pid, reason };
        break;
      }
    }
    if (guardLockHit) {
      stats.lockedExcluded += 1;
      pushExclusion(groupId, 'group-locked', `成员 ${guardLockHit.pid} 处于真值锁/显式组锁保护（${guardLockHit.reason}），拒绝试算`, { partId: guardLockHit.pid });
      return null;
    }
  }

  // 外部依赖与机构/斜装/显式装配挂接/支撑声明校验。
  let externalDep = null;
  for (const pid of memberIds) {
    const extSnapChild = (indices.snapChildrenMap.get(pid) || []).find((cid) => !memberSet.has(cid));
    if (extSnapChild) {
      externalDep = { code: 'incomplete-snap-descendants', partId: extSnapChild, msg: `组外零件 ${extSnapChild} 依赖组内件 ${pid} 作为 snap.on 父件` };
      break;
    }
    const extMountChild = (indices.mountChildrenMap.get(pid) || []).find((cid) => !memberSet.has(cid));
    if (extMountChild) {
      externalDep = { code: 'external-mount-dependent', partId: extMountChild, msg: `组外零件 ${extMountChild} 依赖组内件 ${pid} 作为 mount 父件` };
      break;
    }
    const extSubAnchorChild = (indices.subAnchorChildrenMap.get(pid) || []).find((cid) => !memberSet.has(cid));
    if (extSubAnchorChild) {
      externalDep = { code: 'external-subassembly-anchor-dependent', partId: extSubAnchorChild, msg: `组外零件 ${extSubAnchorChild} 将组内件 ${pid} 声明为 subassemblyAnchor` };
      break;
    }
  }
  if (externalDep) {
    pushExclusion(groupId, externalDep.code, externalDep.msg, { partId: externalDep.partId });
    return null;
  }

  let structBlock = null;
  for (const pid of memberIds) {
    const p = byId.get(pid);
    if (indices.mechParts.has(pid)) {
      structBlock = { code: 'mechanism-member-excluded', partId: pid, msg: `成员 ${pid} 属于可开合机构（${indices.mechParts.get(pid)}），不参与刚体组试算` };
      break;
    }
    if (indices.angledParts.has(pid)) {
      structBlock = { code: 'angled-subassembly-excluded', partId: pid, msg: `成员 ${pid} 属于非 90° 斜装静态角子组件（${indices.angledParts.get(pid)}），不参与刚体组试算` };
      break;
    }
    if (indices.supportDeclParts.has(pid)) {
      structBlock = { code: 'support-or-access-declaration-excluded', partId: pid, msg: `成员 ${pid} 参与显式支撑/可达性声明（${indices.supportDeclParts.get(pid)}），保守排除` };
      break;
    }
    if (indices.illegalParts.has(pid)) {
      structBlock = { code: 'illegal-link-member-excluded', partId: pid, msg: `成员 ${pid} 在 illegalLinks 声明中，保守排除` };
      break;
    }
    if (indices.assemblyMountParts.has(pid)) {
      structBlock = { code: 'explicit-assembly-mount-excluded', partId: pid, msg: `成员 ${pid} 受 model.mounts 显式装配挂接系统约束（${indices.assemblyMountParts.get(pid)}），不参与试算` };
      break;
    }
    if (typeof p.subassembly === 'string' && indices.assemblyMountSubs.has(p.subassembly)) {
      structBlock = { code: 'explicit-assembly-mount-excluded', partId: pid, msg: `成员 ${pid} 所属子组件 ${p.subassembly} 受 model.mounts 约束，不参与试算` };
      break;
    }
    if (typeof p.mount === 'string' && p.mount) {
      if (!isObj(p.snap) || p.snap.on !== p.mount) {
        structBlock = { code: 'explicit-mount-dependency', partId: pid, msg: `成员 ${pid} 声明了非 snap.on 的独立 mount=${p.mount}，保守排除` };
        break;
      }
    }
    if (typeof p.subassemblyAnchor === 'string' && p.subassemblyAnchor) {
      if (!memberSet.has(p.subassemblyAnchor) && (!isObj(p.snap) || p.snap.on !== p.subassemblyAnchor)) {
        structBlock = { code: 'subassembly-anchor-dependency', partId: pid, msg: `成员 ${pid} 声明了外部 subassemblyAnchor=${p.subassemblyAnchor}` };
        break;
      }
    }
  }
  if (structBlock) {
    pushExclusion(groupId, structBlock.code, structBlock.msg, { partId: structBlock.partId });
    return null;
  }

  // 目录定义、几何可试算性与基线 snap 完整性校验。
  const members = [];
  const memberById = new Map();
  const defById = new Map();
  const memberBoxesSigById = new Map();
  const memberConnById = new Map();
  const memberConnSigById = new Map();
  const resolvedBaselineSnaps = new Map();
  const boundarySnapIds = new Set();
  let memberBlock = null;

  for (const pid of memberIds) {
    const p = byId.get(pid);
    const def = getDef(catalog, p.part);
    if (!def || !finiteDefinition(p, def)) {
      memberBlock = { code: 'invalid-baseline-definition', partId: pid, msg: `成员 ${pid}（${p.part}）缺失有效有限目录定义` };
      break;
    }
    // 允许已核实的普通 p.mount===p.snap.on 与完整非斜装 p.subassembly；其余特殊/未核实几何一律弃权。
    const probeForSupport = { ...p, mount: undefined, subassembly: undefined };
    if (!isTrialGeometrySupported(probeForSupport, def) || def.occupies === false || def.offGrid === true || p.allowFloat === true) {
      stats.skippedUnsupported += 1;
      memberBlock = { code: 'specialized-geometry-abstain', partId: pid, msg: `成员 ${pid}（${p.part}）属于特殊/未核实/浮空豁免几何，刚体组试算弃权` };
      break;
    }

    if (p.snap !== undefined) {
      if (!isObj(p.snap) || typeof p.snap.on !== 'string' || !p.snap.on) {
        memberBlock = { code: 'baseline-snap-index-broken', partId: pid, msg: `成员 ${pid} 基线 snap 声明结构残缺` };
        break;
      }
      if (Object.hasOwn(p.snap, 'rot') && (!ROTS.includes(p.snap.rot) || p.snap.rot !== (p.rot ?? 0))) {
        memberBlock = { code: 'baseline-snap-index-broken', partId: pid, msg: `成员 ${pid} 基线 snap.rot 与实例 rot 不一致` };
        break;
      }
      if (Object.hasOwn(p.snap, 'up') && (!UPS.includes(p.snap.up) || p.snap.up !== (p.up || '+y'))) {
        memberBlock = { code: 'baseline-snap-index-broken', partId: pid, msg: `成员 ${pid} 基线 snap.up 与实例 up 不一致` };
        break;
      }
      if (Object.hasOwn(p.snap, 'along') && !finite(p.snap.along)) {
        memberBlock = { code: 'baseline-snap-index-broken', partId: pid, msg: `成员 ${pid} 基线 snap.along 非法` };
        break;
      }
    }

    let conn;
    let boxes;
    try {
      conn = partConnCache.get(pid) || partConnectors(p, def);
      boxes = partBoxesCache.get(pid) || partBoxes(p, def);
    } catch (e) {
      memberBlock = { code: 'member-geometry-failed', partId: pid, msg: `成员 ${pid} 基线几何构造失败：${e?.message || String(e)}` };
      break;
    }

    const snapBroken = snapIndexCheck(model, catalog, p, def, conn);
    if (snapBroken.length) {
      memberBlock = { code: 'baseline-snap-index-broken', partId: pid, msg: `成员 ${pid} 基线 snap 索引损坏：${sample(snapBroken)}` };
      break;
    }

    const bSig = boxesSignature(boxes);
    const cSig = connectorsSignature(conn);

    if (isObj(p.snap) && typeof p.snap.on === 'string' && p.snap.on) {
      const parent = byId.get(p.snap.on);
      const parentDef = parent && getDef(catalog, parent.part);
      if (!parent || !parentDef) {
        memberBlock = { code: 'baseline-snap-index-broken', partId: pid, msg: `成员 ${pid} 的 snap.on 父件 ${p.snap.on} 缺失` };
        break;
      }
      const hasExplicit = Object.hasOwn(p.snap, 'stud') && Object.hasOwn(p.snap, 'receptor');
      const under = p.snap.under === true;
      const hasAlong = Object.hasOwn(p.snap, 'along');
      const along = hasAlong ? p.snap.along : undefined;
      let studIdx;
      let recIdx;

      if (!hasExplicit) {
        const matches = resolveMatchingSnapPairs(p, def, bSig, parent, parentDef, { under, ...(hasAlong ? { along } : {}) });
        if (!matches.length) {
          memberBlock = { code: 'implicit-snap-unresolvable', partId: pid, msg: `成员 ${pid} 的隐式 snap.on="${p.snap.on}" 无法匹配唯一一致连接器对` };
          break;
        }
        studIdx = matches[0].stud;
        recIdx = matches[0].receptor;
      } else {
        studIdx = p.snap.stud;
        recIdx = p.snap.receptor;
        if (hasAlong || strictBoundaryMode) {
          let snapGeomOk = false;
          try {
            let sn = snapPart(
              parent,
              parentDef,
              studIdx,
              { id: p.id, part: p.part, rot: p.rot ?? 0, up: p.up || '+y', ...(p.connectorFrame ? { connectorFrame: p.connectorFrame } : {}) },
              def,
              recIdx,
              { under, ...(hasAlong ? { along } : {}) }
            );
            if (Number.isInteger(p.snot) && p.snot !== 0) sn = applySnotDepth(sn, p.snot, p.up || '+y');
            snapGeomOk = boxesSignature(partBoxes({ ...p, ...sn }, def)) === bSig;
          } catch {
            snapGeomOk = false;
          }
          if (!snapGeomOk) {
            memberBlock = {
              code: 'baseline-snap-index-broken',
              partId: pid,
              msg: hasAlong
                ? `成员 ${pid} 的 snap.along=${along} 与实际几何不一致`
                : `成员 ${pid} 的基线 snap 与实际几何存在漂移（未精确扣合）`,
            };
            break;
          }
        }
      }

      const isInternal = memberSet.has(p.snap.on);
      if (!isInternal) {
        const pConn = partConnCache.get(parent.id) || partConnectors(parent, parentDef);
        const pEnd = under ? pConn.receptors?.[studIdx] : pConn.studs?.[studIdx];
        const cEnd = under ? conn.studs?.[recIdx] : conn.receptors?.[recIdx];
        const isRigidBoundary = Boolean(
          pEnd && cEnd
          && (under ? (isStudKind(cEnd) && pEnd.kind === 'antistud') : (isStudKind(pEnd) && cEnd.kind === 'antistud'))
        );
        if (!isRigidBoundary) {
          memberBlock = { code: 'unsupported-boundary-snap-connector', partId: pid, msg: `边界成员 ${pid} 经非凸点底孔接口扣合到外部件 ${p.snap.on}，刚体组试算弃权` };
          break;
        }
        boundarySnapIds.add(pid);
      }

      resolvedBaselineSnaps.set(pid, {
        on: p.snap.on,
        stud: studIdx,
        receptor: recIdx,
        under,
        isInternal,
        isImplicit: !hasExplicit,
        hasAlong,
        along,
      });
    }

    memberById.set(pid, p);
    defById.set(pid, def);
    memberBoxesSigById.set(pid, bSig);
    memberConnById.set(pid, conn);
    memberConnSigById.set(pid, cSig);
    members.push({ p, def, conn, boxes });
  }
  if (memberBlock) {
    pushExclusion(groupId, memberBlock.code, memberBlock.msg, { partId: memberBlock.partId });
    return null;
  }

  // 真实内部刚性连通性校核（仅看 memberIds 诱导子图上的凸点↔底孔锁死边，绝不借外部零件连通）。
  if (!isRigidClutchConnected(memberIds, memberConnById)) {
    pushExclusion(groupId, 'group-not-rigidly-connected', '组成员之间缺少完整内部刚性凸点扣合（不可借外部零件连通），拒绝作为刚体组试算');
    return null;
  }

  if (strictBoundaryMode) {
    const internalNonRigid = findInternalNonRigidJoint(memberIds, memberById, defById, memberConnById);
    if (internalNonRigid) {
      pushExclusion(
        groupId,
        'nonrigid-internal-joint',
        `联合组内部存在非刚性连接 ${internalNonRigid.aId}<->${internalNonRigid.bId}（${internalNonRigid.kind}），禁止作为纯刚体联合试算`,
        { partId: internalNonRigid.aId }
      );
      return null;
    }
    const exactInternal = checkExactRigidInternalConnectivity(
      memberIds,
      memberById,
      defById,
      memberBoxesSigById,
      memberConnById,
      crossCutSeedSet
    );
    if (exactInternal.loosePairs.length > 0) {
      pushExclusion(
        groupId,
        'loose-internal-engagement',
        `联合组内部存在未精确扣合的松散凸点啮合（${sample(exactInternal.loosePairs)}），禁止计为刚性连接`
      );
      return null;
    }
    if (!exactInternal.connected || !exactInternal.crossCutRigid) {
      pushExclusion(
        groupId,
        'group-not-rigidly-connected',
        '联合组跨组件之间缺少精确刚性凸点↔底孔扣合，拒绝联合试算'
      );
      return null;
    }
  }

  const baselineInternal = collectInternalConnectorRelations(memberIds, memberConnById);
  const externalParts = model.parts.filter((p) => isObj(p) && typeof p.id === 'string' && !memberSet.has(p.id));
  const extDefById = new Map();
  const extBoxesById = new Map();
  const extConnById = new Map();
  for (const e of externalParts) {
    const defE = partDefCache.get(e.id);
    const boxE = partBoxesCache.get(e.id);
    const connE = partConnCache.get(e.id);
    if (defE) extDefById.set(e.id, defE);
    if (boxE) extBoxesById.set(e.id, boxE);
    if (connE) extConnById.set(e.id, connE);
  }

  // 收集全部基线外部直接物理邻居与已核实的外部刚性附着接触。
  const baseExternalNeighborPairs = [];
  const baseExternalContacts = [];
  const rigidContacts = [];

  for (const { p: m, def: defM, conn: connM } of members) {
    const mBoxSig = memberBoxesSigById.get(m.id);
    for (const e of externalParts) {
      const defE = extDefById.get(e.id);
      const connE = extConnById.get(e.id);
      if (!defE || !connE) continue;
      if (!partsConnected(m, defM, e, defE, connM, connE)) continue;

      if (strictBoundaryMode) {
        const exact = collectExactRigidConnectorPairs(m, defM, mBoxSig, connM, e, defE, connE);
        if (exact.nonRigidPairs.length > 0) {
          pushExclusion(
            groupId,
            'nonrigid-external-joint',
            `边界成员 ${m.id} 与外部件 ${e.id} 存在非刚性连接（${exact.nonRigidPairs[0].kind}），禁止联合刚体试算`,
            { partId: m.id }
          );
          return null;
        }
        if (exact.looseRigidPairs.length > 0) {
          pushExclusion(
            groupId,
            'loose-external-engagement',
            `边界成员 ${m.id} 与外部件 ${e.id} 仅存在未精确扣合的松散凸点啮合，禁止计为刚性外部支撑`,
            { partId: m.id }
          );
          return null;
        }
        if (exact.rigidPairs.length === 0) {
          pushExclusion(
            groupId,
            'no-rigid-external-anchor',
            `边界成员 ${m.id} 与外部件 ${e.id} 缺少可验证的刚性凸点↔底孔连接`,
            { partId: m.id }
          );
          return null;
        }

        baseExternalNeighborPairs.push({
          memberId: m.id,
          extId: e.id,
          rigid: true,
        });
        baseExternalContacts.push({
          memberId: m.id,
          outsideId: e.id,
          beforePairs: exact.rigidPairs,
          beforeNonCenterCount: exact.rigidPairs.filter((p) => !p.isCenterTube).length,
          beforeLockingClutches: exact.clutch.lockingClutches,
          beforeModes: new Set(exact.rigidPairs.map((p) => `${p.under ? 1 : 0}:${p.dir}`)),
        });
        for (const pair of exact.rigidPairs) {
          rigidContacts.push({
            parentId: e.id,
            partId: m.id,
            stud: pair.stud,
            receptor: pair.receptor,
            under: pair.under,
            dir: pair.dir,
            pos: pair.pos,
            isCenterTube: pair.isCenterTube,
          });
        }
      } else {
        const clutch = lockingClutchStats(connM, connE);
        baseExternalNeighborPairs.push({
          memberId: m.id,
          extId: e.id,
          rigid: clutch.antistudPairs > 0,
        });

        for (const s of connE.studs || []) {
          if (!isStudKind(s) || !UPS.includes(s.dir)) continue;
          for (const r of connM.receptors || []) {
            if (r.kind !== 'antistud' || r.dir !== s.dir) continue;
            if (!connectorPairMatches(s, r)) continue;
            rigidContacts.push({
              parentId: e.id,
              partId: m.id,
              stud: s.index,
              receptor: r.index,
              under: false,
              dir: s.dir,
              pos: s.pos,
              isCenterTube: isCenterTubeReceptor(r),
            });
          }
        }
        for (const s of connM.studs || []) {
          if (!isStudKind(s) || !UPS.includes(s.dir)) continue;
          for (const r of connE.receptors || []) {
            if (r.kind !== 'antistud' || r.dir !== s.dir) continue;
            if (!connectorPairMatches(s, r)) continue;
            rigidContacts.push({
              parentId: e.id,
              partId: m.id,
              stud: r.index,
              receptor: s.index,
              under: true,
              dir: r.dir,
              pos: r.pos,
              isCenterTube: isCenterTubeReceptor(r),
            });
          }
        }
      }
    }
  }

  if (baseExternalNeighborPairs.length === 0) {
    const touchesGround = members.some(({ p }) => Array.isArray(p.at) && p.at[1] === groundY);
    pushExclusion(
      groupId,
      touchesGround ? 'ground-only-no-external-support' : 'no-external-support',
      touchesGround
        ? '刚体组仅停留在地面层且无外部物理连接器支撑，缺少外部附着锚点'
        : '刚体组与外部模型无直接物理连接器接触，拒绝悬空试算'
    );
    return null;
  }

  if (rigidContacts.length === 0) {
    pushExclusion(groupId, 'no-rigid-external-anchor', '刚体组与外部仅通过非凸点底孔接口连接，无可验证的刚性附着锚点');
    return null;
  }

  baseExternalContacts.sort((a, b) => byString(a.memberId, b.memberId) || byString(a.outsideId, b.outsideId));

  // 计算组质心与米制半跨度（用于合理界定旋转半径）。
  const placedListBase = members.map((m) => m.p);
  const baseGroupCentroid = groupMetricCentroid(placedListBase, defById);
  let groupSpan = 0;
  for (const { p, def } of members) {
    const c = toMetric3(partCenter(p, def));
    const d = distMetric(c, baseGroupCentroid) + 0.5 * Math.max(def.size[0], def.size[1]);
    if (d > groupSpan) groupSpan = d;
  }
  const baseVisualSig = groupVisualSignature(placedListBase, memberBoxesSigById, memberConnSigById);

  const groupInfo = {
    groupId,
    memberIds,
    memberSet,
    members,
    defById,
    baseBoxesSigById: memberBoxesSigById,
    baseVisualSig,
    baseGroupCentroid,
    groupSpan,
    baselineInternal,
    resolvedBaselineSnaps,
    boundarySnapIds,
    baseExternalNeighborPairs,
    baseExternalContacts,
    forbiddenNewContactIds,
    rigidContacts,
  };

  stats.eligibleGroups += 1;

  const fieldBlocked = createFieldBlockCounter();
  const buckets = buildGroupCandidates({
    model,
    catalog,
    byId,
    groupInfo,
    externalParts,
    extDefById,
    extBoxesById,
    extConnById,
    pairDeclared,
    stats,
    strictBoundaryMode,
    fieldGuard: session.fieldGuard?.active ? session.fieldGuard : null,
    fieldBlocked,
  });
  if (session.fieldGuard?.bailed) return null;

  const totalForGroup = KIND_ORDER.reduce((sum, k) => sum + buckets[k].length, 0);
  if (totalForGroup === 0) {
    if (session.fieldGuard?.active && fieldBlocked.candidates > 0) {
      pushExclusion(
        groupId,
        'field-constraints-blocked',
        `字段约束阻止了全部 ${fieldBlocked.candidates} 个刚体组候选（禁止字段：${describeFieldBlock(fieldBlocked)}）`
      );
    } else {
      pushExclusion(groupId, 'no-plausible-variations', '在同父件局部扣合与绕真实附着法向四分之一圈范围内，未生成与基线不同的合法刚体变体');
    }
    return null;
  }

  return {
    groupInfo,
    externalParts,
    extDefById,
    extBoxesById,
    extConnById,
    buckets,
    kindCursor: 0,
  };
}

/**
 * @internal 跨组 + 跨操作类型（move / rotate / combined）确定性公平轮转执行物理试算队列。
 */
export function executeRigidTrialQueues(session, groupQueues, {
  trialIdPrefix = 'group-trial',
  strictBoundaryMode = false,
} = {}) {
  const {
    model,
    catalog,
    byId,
    pairDeclared,
    maxTrials,
    baseline,
    baselineRecomp,
    baselineRecompError,
    baselineBoxesById,
    baselineBoxFailures,
    baselineRecompBoxesById,
    baselineRecompBoxFailures,
    warnings,
    trials,
    stats,
    finish,
  } = session;

  if (session.fieldGuard?.active && session.fieldGuard.bailed) {
    for (const issue of session.fieldGuard.bailIssues) session.errors.push(issue);
    return finish();
  }

  if (maxTrials === 0) {
    const queuedCount = groupQueues.reduce(
      (sum, q) => sum + KIND_ORDER.reduce((s, k) => s + q.buckets[k].length, 0),
      0
    );
    stats.truncated = queuedCount;
    if (queuedCount > 0) {
      warnings.push(issue('trials-truncated', `maxTrials=0，共有 ${queuedCount} 个刚体组候选因零预算未执行物理试算`));
    }
    if (stats.lockedExcluded > 0) {
      warnings.push(issue('locked-groups-excluded', `已排除 ${stats.lockedExcluded} 个受锁定/确认/真值锁保护的刚体组`));
    }
    return finish();
  }

  const rawTrials = [];
  let progress = true;
  while (stats.evaluated < maxTrials && progress) {
    progress = false;
    for (const q of groupQueues) {
      if (stats.evaluated >= maxTrials) break;
      let picked = null;
      for (let offset = 0; offset < KIND_ORDER.length; offset++) {
        const k = KIND_ORDER[(q.kindCursor + offset) % KIND_ORDER.length];
        if (q.buckets[k].length > 0) {
          picked = q.buckets[k].shift();
          q.kindCursor = (q.kindCursor + offset + 1) % KIND_ORDER.length;
          break;
        }
      }
      if (!picked) continue;
      progress = true;
      stats.evaluated += 1;

      const verdict = evaluateGroupCandidatePhysics({
        model,
        catalog,
        byId,
        groupInfo: q.groupInfo,
        externalParts: q.externalParts,
        extDefById: q.extDefById,
        extBoxesById: q.extBoxesById,
        extConnById: q.extConnById,
        baseline,
        baselineRecomp,
        baselineRecompError,
        baselineBoxesById,
        baselineBoxFailures,
        baselineRecompBoxesById,
        baselineRecompBoxFailures,
        pairDeclared,
        candSpec: picked,
        strictBoundaryMode,
      });

      const record = {
        groupId: q.groupInfo.groupId,
        memberIds: [...q.groupInfo.memberIds],
        kind: picked.kind,
        changes: picked.changes,
        anchor: picked.anchor,
        rotation: picked.rotation,
        status: verdict.status,
        reasons: verdict.reasons.slice(0, MAX_REASONS),
        identityAccepted: false,
      };
      if (session.fieldGuard?.active && verdict.status === 'feasible' && Array.isArray(picked.fieldDeltas)) {
        record.fieldDeltas = picked.fieldDeltas.map((d) => ({ partId: d.partId, fields: [...d.fields] }));
      }
      if (picked.anchorChanged) record.anchorChanged = true;
      if (verdict.extra) Object.assign(record, verdict.extra);
      rawTrials.push(record);
    }
  }

  const remainingQueued = groupQueues.reduce(
    (sum, q) => sum + KIND_ORDER.reduce((s, k) => s + q.buckets[k].length, 0),
    0
  );
  stats.truncated = remainingQueued;
  if (remainingQueued > 0) {
    warnings.push(issue('trials-truncated', `试算预算 maxTrials=${maxTrials} 已用尽，另有 ${remainingQueued} 个刚体组候选未执行物理校验`));
  }
  if (stats.lockedExcluded > 0) {
    warnings.push(issue('locked-groups-excluded', `已排除 ${stats.lockedExcluded} 个受锁定/确认/真值锁保护的刚体组`));
  }

  for (let i = 0; i < rawTrials.length; i++) {
    trials.push({
      trialId: `${trialIdPrefix}-${String(i + 1).padStart(3, '0')}`,
      ...rawTrials[i],
      identityAccepted: false,
    });
  }

  return finish();
}

/**
 * Phase 37 (A): 刚体组平移与旋转的物理试算与安全门禁。
 * 公开接口严格仅接受 `{ maxTrials, observations }`，绝不接受任何跳过成员核验或模式覆写标志。
 *
 * @param {object} model 只读模型对象
 * @param {object} catalog 只读合并目录 `{ parts, colors }`
 * @param {Array<object>} requests 组请求列表（来自 C 或最小 `{ groupId, memberIds }` 列表）
 * @param {{maxTrials?: number, observations?: object}} [options]
 * @returns {object}
 */
export function trialGroupCorrections(model, catalog, requests, options = {}) {
  const safeOptions = options === undefined ? undefined : (
    isObj(options) ? {
      ...(options.maxTrials !== undefined ? { maxTrials: options.maxTrials } : {}),
      ...(options.observations !== undefined ? { observations: options.observations } : {}),
      ...(Object.prototype.hasOwnProperty.call(options, 'fieldConstraints')
        ? { fieldConstraints: options.fieldConstraints }
        : {}),
      ...(Object.prototype.hasOwnProperty.call(options, 'modelSha256')
        ? { modelSha256: options.modelSha256 }
        : {}),
    } : options
  );

  const session = createTrialPhysicsSession(model, catalog, requests, safeOptions, GROUP_TRIALS_FORMAT);
  if (!session.ready) return session.finish();

  const { byId, indices, moduleIndex, errors, pushExclusion } = session;
  const groupQueues = [];

  for (let i = 0; i < requests.length; i++) {
    const req = requests[i];
    const baseReq = validateBaseGroupRequest(req, i, session);
    if (!baseReq) continue;
    const { groupId, source, name, memberIds, memberSet } = baseReq;

    // 声明真实性核验（防伪造组/部分模块/塞入无关零件）。
    if (source === 'module') {
      const resolved = resolveDeclaredModuleMembers(model, name, byId, moduleIndex);
      if (!resolved) {
        errors.push(issue('forged-group-membership', `${groupId} 与模型声明的模块成员不一致（实有：无此模块）`, { groupId }));
        pushExclusion(groupId, 'forged-group-membership', '伪造或不完整的模块成员清单');
        continue;
      }
      if (resolved.cyclic || resolved.depthExceeded) {
        const why = resolved.cyclic
          ? '模块 parent 继承关系成环'
          : `模块 parent 嵌套深度超过上限 ${MAX_MODULE_DEPTH}`;
        errors.push(issue('invalid-group-membership', `${groupId} 的声明关系非法：${why}`, { groupId }));
        pushExclusion(groupId, 'invalid-group-membership', why);
        continue;
      }
      if (resolved.unknown.length > 0) {
        errors.push(issue('forged-group-membership', `${groupId} 声明成员包含模型中不存在或非法的实例：${sample(resolved.unknown)}`, { groupId }));
        pushExclusion(groupId, 'forged-group-membership', `模块声明含未知或非法成员：${sample(resolved.unknown)}`);
        continue;
      }
      if (!sameSortedIds(resolved.memberIds, memberIds)) {
        errors.push(issue('forged-group-membership', `${groupId} 与模型声明的模块成员不一致（实有：${sample(resolved.memberIds)}）`, { groupId }));
        pushExclusion(groupId, 'forged-group-membership', '伪造或不完整的模块成员清单');
        continue;
      }
    } else if (source === 'subassembly') {
      const realMembers = resolveDeclaredSubassemblyMembers(model, name, indices);
      if (!realMembers || !sameSortedIds(realMembers, memberIds)) {
        errors.push(issue('forged-group-membership', `${groupId} 与模型声明的子组件成员不一致（实有：${realMembers ? sample(realMembers) : '无此子组件'}）`, { groupId }));
        pushExclusion(groupId, 'forged-group-membership', '伪造或不完整的子组件成员清单');
        continue;
      }
    } else if (source === 'branch') {
      if (!byId.has(name) || !memberSet.has(name)) {
        errors.push(issue('forged-group-membership', `${groupId} 的根实例 ${name} 不存在或未包含在 memberIds 中`, { groupId, partId: name }));
        pushExclusion(groupId, 'forged-group-membership', 'branch 根实例缺失或不在成员清单中', { partId: name });
        continue;
      }
      const closure = collectSnapDescendants(name, indices.snapChildrenMap);
      const extraMembers = memberIds.filter((id) => !closure.has(id));
      if (extraMembers.length) {
        errors.push(issue('forged-group-membership', `${groupId} 包含不属于 ${name} snap 后代树的无关件：${sample(extraMembers)}`, { groupId, partId: extraMembers[0] }));
        pushExclusion(groupId, 'forged-group-membership', `branch 混入非 snap 后代成员 ${sample(extraMembers)}`, { partId: extraMembers[0] });
        continue;
      }
      const missingDescendants = [...closure].filter((id) => !memberSet.has(id)).sort(byString);
      if (missingDescendants.length) {
        pushExclusion(groupId, 'incomplete-snap-descendants', `${groupId} 遗漏 snap 后代成员：${sample(missingDescendants)}`, { partId: missingDescendants[0] });
        continue;
      }
    }

    const entry = prepareRigidGroupQueueEntry(session, {
      groupId,
      memberIds,
      memberSet,
      req,
      strictBoundaryMode: false,
    });
    if (session.fieldGuard?.bailed) break;
    if (entry) groupQueues.push(entry);
  }

  return executeRigidTrialQueues(session, groupQueues, {
    trialIdPrefix: 'group-trial',
    strictBoundaryMode: false,
  });
}
