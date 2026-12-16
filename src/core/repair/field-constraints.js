/**
 * @fileoverview Phase 39 B: user field declarations and provenance audit.
 *
 * Pure, synchronous, import-free helpers. No model metadata is edited and no
 * permission is inferred from photos, colors, ranks or algorithms.
 */

const AUDIT_FORMAT = 'brickkit-field-audit/1';
const DECLARATION_FORMAT = 'brickkit-field-constraints/1';
const FIELDS = Object.freeze(['identity', 'color', 'position', 'orientation', 'connection', 'mechanism']);
const FIELD_INDEX = new Map(FIELDS.map((field, index) => [field, index]));
const SEARCH_FIELDS = new Set(['identity', 'position', 'orientation', 'connection']);
const HEX64 = /^[0-9a-f]{64}$/;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype']);

const LOCK_CODE = Object.freeze({
  explicit: 'lock-explicit',
  confirmed: 'lock-confirmed',
  lockedFacts: 'lock-facts',
  groupExplicit: 'lock-explicit-group',
  groupFacts: 'lock-facts-group',
  mechanism: 'mechanism',
  support: 'lock-support',
  unsupported: 'unsupported',
  dependency: 'lock-dependency',
});

const LOCK_MSG = Object.freeze({
  modelList: '模型显式锁定清单',
  partFlag: '零件显式锁定标记',
  lockNote: '零件锁定说明',
  rootOffset: '固定根偏移',
  reviewLock: '复核显式人工锁',
  standaloneInputLock: 'locations 输入 inputLocked（独立输入锁）',
  derivedInputLock: 'locations 输入 inputLocked（confirmed 派生）',
  userFact: 'user-confirmed 真值锁',
  groupExplicit: '模型显式组锁约束成员',
  groupFact: 'user-confirmed 组真值锁约束成员',
  moduleDeclaration: '模块声明显式锁约束成员',
  subassemblyDeclaration: '子组件声明显式锁约束成员',
  statusConfirmed: 'status:confirmed',
  confirmedBy: 'confirmedBy 输入确认',
  reviewConfirmed: '复核确认',
  mechanism: '机构/斜装运动保护',
  support: '显式支撑/装配/非法连接约束',
  unsupported: '未核实挂接/斜装保护',
  snapDependency: 'snap.on 父件依赖（既有结构保护，非人工锁）',
  mountDependency: 'mount 父件依赖（既有结构保护，非人工锁）',
  anchorDependency: 'subassemblyAnchor 依赖（既有结构保护，非人工锁）',
});

const RANK_SOURCES = new Set([
  'inventory-overlap', 'visual-linked', 'overlay-catalog', 'same-size-hidden',
  'explicit-alternative', 'adjacent-size-catalog', 'scan', 'appearance',
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function safeId(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text || text.length > 128 || FORBIDDEN_IDS.has(text)) return null;
  return SAFE_ID.test(text) ? text : null;
}

function safeSha(value) {
  return typeof value === 'string' && HEX64.test(value) ? value : null;
}

function safeColor(value) {
  return typeof value === 'string' && HEX_COLOR.test(value) ? value.toUpperCase() : null;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function nonNegativeInt(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) return 0;
  return value;
}

function compareText(a, b) {
  return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
}

function compareField(a, b) {
  return (FIELD_INDEX.get(a) ?? 99) - (FIELD_INDEX.get(b) ?? 99) || compareText(a, b);
}

function sortUnique(values, compare = compareText) {
  return [...new Set(values)].sort(compare);
}

function makeIssue(code, msg, partId) {
  const issue = { code, msg };
  if (partId) issue.partId = partId;
  return issue;
}

function issueKey(issue) {
  return `${issue.code}\u0000${issue.msg}\u0000${issue.partId || ''}`;
}

function finalizeIssues(issues) {
  const seen = new Set();
  const out = [];
  for (const issue of issues) {
    if (!isRecord(issue) || typeof issue.code !== 'string' || typeof issue.msg !== 'string') continue;
    const clean = makeIssue(issue.code, issue.msg, safeId(issue.partId) || undefined);
    const key = issueKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  out.sort((a, b) => compareText(a.code, b.code) || compareText(a.msg, b.msg) || compareText(a.partId || '', b.partId || ''));
  return out;
}

function hasExactKeys(value, expected) {
  if (!isRecord(value)) return false;
  if (Object.getOwnPropertySymbols(value).length > 0) return false;
  const keys = Object.keys(value).sort(compareText);
  const wanted = [...expected].sort(compareText);
  return keys.length === wanted.length && keys.every((key, index) => key === wanted[index]);
}

function idList(value) {
  const out = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const id = safeId(item);
      if (id) out.push(id);
    }
    return out;
  }
  const id = safeId(value);
  return id ? [id] : [];
}

function modelPartsOf(model, errors) {
  const rows = [];
  const byId = new Map();
  if (!isRecord(model)) {
    errors.push(makeIssue('model-invalid', 'model 必须是对象'));
    return { rows, byId };
  }
  if (!Array.isArray(model.parts)) {
    errors.push(makeIssue('model-parts-invalid', 'model.parts 必须是数组'));
    return { rows, byId };
  }
  for (const raw of model.parts) {
    if (!isRecord(raw)) continue;
    const partId = safeId(raw.id);
    if (!partId) continue;
    if (byId.has(partId)) {
      errors.push(makeIssue('model-part-id-duplicate', 'model.parts 存在重复实例 id', partId));
      continue;
    }
    const row = { partId, raw };
    rows.push(row);
    byId.set(partId, row);
  }
  rows.sort((a, b) => compareText(a.partId, b.partId));
  return { rows, byId };
}

function issueForPart(code, msg, partId, byId) {
  return makeIssue(code, msg, partId && byId.has(partId) ? partId : undefined);
}

function normalizeDeclaredFields(value, allowed, isSearch, partId, byId, errors) {
  if (!Array.isArray(value)) {
    errors.push(issueForPart('field-array-invalid', '字段数组必须是数组', partId, byId));
    return [];
  }
  const seen = new Set();
  const out = [];
  for (const field of value) {
    if (typeof field !== 'string' || !FIELD_INDEX.has(field)) {
      errors.push(issueForPart('field-value-invalid', '字段值仅支持已登记的六个维度', partId, byId));
      continue;
    }
    if (isSearch && !SEARCH_FIELDS.has(field)) {
      errors.push(issueForPart('search-field-unsupported', 'search 只支持 identity/position/orientation/connection', partId, byId));
      continue;
    }
    if (seen.has(field)) {
      errors.push(issueForPart('field-duplicate', '同一字段数组中不得重复', partId, byId));
      continue;
    }
    seen.add(field);
    out.push(field);
  }
  return out.sort(compareField);
}

/**
 * Strictly validate a raw sidecar and bind it to the supplied model instance ids.
 * The caller supplies the digest of the exact model bytes; this helper never
 * hashes or mutates the model.
 */
export function parseFieldConstraints(model, fieldConstraints, modelSha256) {
  const errors = [];
  const warnings = [];
  const { byId } = modelPartsOf(model, errors);

  const suppliedDigest = safeSha(modelSha256);
  if (!suppliedDigest) {
    errors.push(makeIssue('model-digest-invalid', 'modelSha256 必须是 64 位小写十六进制'));
  }
  if (!isRecord(fieldConstraints)) {
    errors.push(makeIssue('field-constraints-invalid', 'fieldConstraints 必须是对象'));
    return { ok: false, errors: finalizeIssues(errors), warnings: [], entries: [] };
  }
  if (!hasExactKeys(fieldConstraints, ['format', 'modelSha256', 'entries'])) {
    errors.push(makeIssue('sidecar-keys-invalid', '声明文件只接受 format/modelSha256/entries 三个键'));
    return { ok: false, errors: finalizeIssues(errors), warnings: [], entries: [] };
  }
  if (fieldConstraints.format !== DECLARATION_FORMAT) {
    errors.push(makeIssue('format-invalid', 'format 必须是 brickkit-field-constraints/1'));
  }
  const declaredDigest = safeSha(fieldConstraints.modelSha256);
  if (!declaredDigest) {
    errors.push(makeIssue('digest-format-invalid', '声明中的 modelSha256 必须是 64 位小写十六进制'));
  } else if (suppliedDigest && declaredDigest !== suppliedDigest) {
    errors.push(makeIssue('digest-mismatch', '声明与输入模型字节摘要不一致'));
  }
  if (!Array.isArray(fieldConstraints.entries)) {
    errors.push(makeIssue('entries-invalid', 'entries 必须是数组'));
  }
  if (errors.length > 0) {
    return { ok: false, errors: finalizeIssues(errors), warnings: [], entries: [] };
  }

  const entries = [];
  const seenParts = new Set();
  for (const rawEntry of fieldConstraints.entries) {
    if (!hasExactKeys(rawEntry, ['partId', 'authority', 'confirmed', 'search'])) {
      errors.push(makeIssue('entry-keys-invalid', '声明项只接受 partId/authority/confirmed/search 四个键'));
      continue;
    }
    const candidateId = safeId(rawEntry.partId);
    const partId = candidateId && byId.has(candidateId) ? candidateId : null;
    if (!candidateId || !partId) {
      errors.push(makeIssue('part-id-invalid', '声明项 partId 必须是模型中已登记的安全实例 id'));
    } else if (seenParts.has(partId)) {
      errors.push(makeIssue('part-id-duplicate', '同一实例不得有多条声明', partId));
    } else {
      seenParts.add(partId);
    }
    if (rawEntry.authority !== 'user-confirmed') {
      errors.push(issueForPart('authority-invalid', 'authority 只能是 user-confirmed', partId, byId));
    }
    const confirmed = normalizeDeclaredFields(rawEntry.confirmed, new Set(FIELDS), false, partId, byId, errors);
    const search = normalizeDeclaredFields(rawEntry.search, SEARCH_FIELDS, true, partId, byId, errors);
    const overlap = search.filter((field) => confirmed.includes(field));
    if (overlap.length > 0) {
      errors.push(issueForPart('field-overlap', 'confirmed 与 search 不得重叠', partId, byId));
    }
    if (!partId || errors.some((issue) => issue.partId === undefined && issue.code.startsWith('part-id-') && !candidateId)) continue;
    entries.push({ partId, authority: 'user-confirmed', confirmed, search });
  }

  if (errors.length > 0) {
    return { ok: false, errors: finalizeIssues(errors), warnings: [], entries: [] };
  }
  entries.sort((a, b) => compareText(a.partId, b.partId));
  if (entries.length > 0) {
    warnings.push(makeIssue(
      'provenance-notice',
      '用户声明仅标记输入来源，不是加密身份认证；照片与算法均不授予搜索或应用权限。',
    ));
  }
  return { ok: true, errors: [], warnings: finalizeIssues(warnings), entries };
}

function rowsByPart(input) {
  const map = new Map();
  const list = Array.isArray(input) ? input : (isRecord(input) && Array.isArray(input.parts) ? input.parts : []);
  for (const row of list) {
    if (!isRecord(row)) continue;
    const partId = safeId(row.partId ?? row.id);
    if (partId && !map.has(partId)) map.set(partId, row);
  }
  return map;
}

function subassemblyHasMotion(value) {
  if (!isRecord(value)) return false;
  for (const key of ['axis', 'pivot', 'restAngle', 'range', 'offset', 'groups', 'groupAxes', 'travel']) {
    if (value[key] !== undefined && value[key] !== null) return true;
  }
  return typeof value.type === 'string' && ['hinge', 'slide', 'removable'].includes(value.type);
}

function containerLockReason(value) {
  if (!isRecord(value)) return null;
  if (value.protected === true) return 'protected';
  if (value.locked === true) return 'locked';
  if (value.manualLock === true) return 'manual';
  if (value.userLocked === true) return 'manual';
  if (value.lock === true) return 'locked';
  if (value.frozen === true) return 'locked';
  if (value.userConfirmed === true) return 'locked';
  if (value.status === 'confirmed') return 'confirmed';
  if (safeId(value.confirmedBy)) return 'confirmed';
  if (safeId(value.lockedBy) || safeId(value.lockReason)) return 'locked';
  return null;
}

function groupMemberships(model, rows, byId) {
  const members = new Map();
  const families = new Map();
  const add = (key, partId) => {
    const id = safeId(key);
    const pid = safeId(partId);
    if (!id || !pid || !byId.has(pid)) return;
    if (!members.has(id)) members.set(id, new Set());
    members.get(id).add(pid);
  };
  const addFamily = (id, type) => {
    const safe = safeId(id);
    if (!safe) return;
    if (!families.has(safe)) families.set(safe, new Set());
    families.get(safe).add(type);
  };
  const addGroup = (type, id, partId) => {
    const safe = safeId(id);
    if (!safe) return;
    if (type === 'branch') {
      add(`branch:${safe}`, partId);
      return;
    }
    add(`${type}:${safe}`, partId);
    if ((families.get(safe) || new Set()).size === 1) add(safe, partId);
  };

  const moduleRows = new Map();
  for (const raw of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isRecord(raw)) continue;
    const id = safeId(raw.id);
    if (!id) continue;
    addFamily(id, 'module');
    if (raw.subassembly === true) addFamily(id, 'subassembly');
    let row = moduleRows.get(id);
    if (!row) {
      row = { id, parts: new Set(), subassembly: raw.subassembly === true, parent: safeId(raw.parent) };
      moduleRows.set(id, row);
    }
    for (const pid of idList(raw.parts)) row.parts.add(pid);
  }
  for (const { partId, raw } of rows) {
    for (const ref of [raw.module, raw.group]) {
      const id = safeId(ref);
      if (!id) continue;
      addFamily(id, 'module');
      if (!moduleRows.has(id)) {
        moduleRows.set(id, { id, parts: new Set(), subassembly: false, parent: safeId(raw.parent) });
      }
      moduleRows.get(id).parts.add(partId);
    }
  }
  const subassemblyRows = [];
  for (const raw of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!isRecord(raw)) continue;
    const id = safeId(raw.id);
    if (!id) continue;
    addFamily(id, 'subassembly');
    subassemblyRows.push({ id, parts: idList(raw.parts) });
  }
  for (const { raw } of rows) {
    const id = safeId(raw.subassembly);
    if (id) addFamily(id, 'subassembly');
  }

  const children = new Map();
  for (const row of moduleRows.values()) {
    if (!row.parent || row.parent === row.id || !moduleRows.has(row.parent)) continue;
    if (!children.has(row.parent)) children.set(row.parent, new Set());
    children.get(row.parent).add(row.id);
  }
  const resolve = (id, stack) => {
    const known = new Set();
    if (stack.has(id) || !moduleRows.has(id)) return known;
    stack.add(id);
    const row = moduleRows.get(id);
    for (const pid of row.parts) if (byId.has(pid)) known.add(pid);
    for (const child of children.get(id) || []) {
      for (const pid of resolve(child, stack)) known.add(pid);
    }
    stack.delete(id);
    return known;
  };
  for (const id of [...moduleRows.keys()].sort(compareText)) {
    const row = moduleRows.get(id);
    for (const pid of resolve(id, new Set())) {
      addGroup('module', id, pid);
      if (row.subassembly) addGroup('subassembly', id, pid);
    }
  }
  for (const row of subassemblyRows) {
    for (const pid of row.parts) addGroup('subassembly', row.id, pid);
  }
  for (const { partId, raw } of rows) {
    const id = safeId(raw.subassembly);
    if (id) addGroup('subassembly', id, partId);
  }

  const snapParent = new Map();
  for (const { partId, raw } of rows) {
    const parent = safeId(raw?.snap?.on);
    if (parent) snapParent.set(partId, parent);
  }
  for (const start of rows.map((row) => row.partId)) {
    const chain = [];
    const seen = new Set();
    let current = start;
    while (current && !seen.has(current) && byId.has(current)) {
      seen.add(current);
      chain.push(current);
      current = snapParent.get(current);
    }
    for (const node of chain) addGroup('branch', node, start);
  }
  return members;
}

function collectStructure(model, rows, byId, reviewBy, locationBy, observations, groupMembers) {
  const locks = new Map();
  const kinds = new Map();
  const addLock = (pid, kind, msg) => {
    const id = safeId(pid);
    if (!id || !byId.has(id)) return;
    const code = LOCK_CODE[kind] || kind;
    if (!locks.has(id)) locks.set(id, new Set());
    if (!kinds.has(id)) kinds.set(id, new Set());
    locks.get(id).add(`${code}\u0000${msg}`);
    kinds.get(id).add(kind);
  };

  const snapParents = new Map();
  const snapChildren = new Map();
  const mountParents = new Map();
  const anchorParents = new Map();
  const mechanismIds = new Map();
  const supportSources = new Map();
  const moduleIds = new Map();
  const subassemblyIds = new Map();
  const userFactCounts = new Map();
  const groupFactGroupIds = new Set();
  const groupFactPartCounts = new Map();
  const addList = (map, key, value) => {
    const id = safeId(key);
    const item = safeId(value);
    if (!id || !item || !byId.has(id)) return;
    if (!map.has(id)) map.set(id, new Set());
    map.get(id).add(item);
  };
  const addCount = (map, pid, source) => {
    const id = safeId(pid);
    const label = safeId(source);
    if (!id || !label || !byId.has(id)) return;
    if (!map.has(id)) map.set(id, new Set());
    map.get(id).add(label);
  };

  for (const field of ['protectedPartIds', 'protected', 'lockedPartIds', 'lockedIds', 'locked', 'manualLocks']) {
    for (const source of [model?.[field], model?.meta?.[field]]) {
      for (const pid of idList(source)) addLock(pid, 'explicit', LOCK_MSG.modelList);
    }
  }

  for (const raw of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    if (!isRecord(raw)) continue;
    const id = safeId(raw.id);
    for (const pid of [...idList(raw.parts), ...(Array.isArray(raw.groups) ? raw.groups.flatMap(idList) : [])]) {
      addLock(pid, 'mechanism', LOCK_MSG.mechanism);
      addList(mechanismIds, pid, id || 'mechanism');
    }
  }
  for (const raw of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!isRecord(raw) || !subassemblyHasMotion(raw)) continue;
    const anchor = safeId(raw.anchor);
    addLock(anchor, 'mechanism', LOCK_MSG.mechanism);
    for (const pid of idList(raw.parts)) addLock(pid, 'mechanism', LOCK_MSG.mechanism);
  }

  for (const name of ['restSupports', 'groundSupports', 'assemblyAccess']) {
    for (const item of Array.isArray(model?.[name]) ? model[name] : []) {
      if (!isRecord(item)) continue;
      const refs = [
        ...idList(item.part),
        ...idList(item.parts),
        ...idList(item.on),
        ...(isRecord(item.lift) ? idList(item.lift.parts) : []),
        ...(Array.isArray(item.insertions) ? item.insertions.flatMap((row) => (isRecord(row) ? idList(row.part) : [])) : []),
      ];
      for (const pid of refs) {
        addLock(pid, 'support', LOCK_MSG.support);
        addCount(supportSources, pid, name);
      }
    }
  }
  for (const raw of Array.isArray(model?.illegalLinks) ? model.illegalLinks : []) {
    if (!isRecord(raw)) continue;
    for (const pid of [raw.a, raw.b]) {
      addLock(pid, 'support', LOCK_MSG.support);
      addCount(supportSources, pid, 'illegalLinks');
    }
  }
  for (const raw of Array.isArray(model?.mounts) ? model.mounts : []) {
    if (!isRecord(raw)) continue;
    const id = safeId(raw.id);
    for (const { partId, raw: part } of rows) {
      if (!id || safeId(part.subassembly) !== id) continue;
      addLock(partId, 'unsupported', LOCK_MSG.unsupported);
      addCount(supportSources, partId, 'mounts');
    }
  }

  for (const { partId, raw } of rows) {
    const snapOn = safeId(raw?.snap?.on);
    const mount = safeId(raw.mount);
    const anchor = safeId(raw.subassemblyAnchor);
    if (snapOn) {
      addList(snapParents, partId, snapOn);
      addList(snapChildren, snapOn, partId);
      addLock(snapOn, 'dependency', LOCK_MSG.snapDependency);
    }
    if (mount) {
      addList(mountParents, partId, mount);
      addLock(mount, 'dependency', LOCK_MSG.mountDependency);
      if (mount !== snapOn) addLock(partId, 'unsupported', LOCK_MSG.unsupported);
    }
    if (raw.subassembly !== undefined && raw.subassembly !== null && raw.subassembly !== '') {
      addList(subassemblyIds, partId, raw.subassembly);
      addLock(partId, 'unsupported', LOCK_MSG.unsupported);
    }
    if (anchor) {
      addList(anchorParents, partId, anchor);
      addLock(partId, 'unsupported', LOCK_MSG.unsupported);
      addLock(anchor, 'dependency', LOCK_MSG.anchorDependency);
    }
    for (const [field, label] of [
      ['locked', LOCK_MSG.partFlag],
      ['manualLock', LOCK_MSG.partFlag],
      ['userLocked', LOCK_MSG.partFlag],
      ['lock', LOCK_MSG.partFlag],
      ['frozen', LOCK_MSG.partFlag],
      ['protected', LOCK_MSG.partFlag],
      ['userConfirmed', LOCK_MSG.partFlag],
    ]) {
      if (raw[field] === true) addLock(partId, 'explicit', label);
    }
    if (safeId(raw.lockedBy) || safeId(raw.lockReason)) addLock(partId, 'explicit', LOCK_MSG.lockNote);
    if (safeId(raw.confirmedBy)) addLock(partId, 'confirmed', LOCK_MSG.confirmedBy);
    if (raw.status === 'confirmed') addLock(partId, 'confirmed', LOCK_MSG.statusConfirmed);
    if (Array.isArray(raw.rootAt) && Array.isArray(raw.at)
      && raw.rootAt.some((value, index) => value !== raw.at[index])) {
      addLock(partId, 'explicit', LOCK_MSG.rootOffset);
    }
    for (const ref of [raw.module, raw.group]) addList(moduleIds, partId, ref);
  }

  for (const [pid, row] of reviewBy) {
    if (row.locked === true) addLock(pid, 'explicit', LOCK_MSG.reviewLock);
    if (row.confirmed === true) addLock(pid, 'confirmed', LOCK_MSG.reviewConfirmed);
  }

  for (const factSource of [
    { label: 'observations', facts: observations?.lockedFacts },
    { label: 'model', facts: model?.meta?.lockedFacts },
  ]) {
    const facts = Array.isArray(factSource.facts) ? factSource.facts : [];
    for (const fact of facts) {
      if (!isRecord(fact) || fact.authority !== 'user-confirmed') continue;
      for (const pid of new Set(idList(fact.partIds))) {
        addLock(pid, 'lockedFacts', LOCK_MSG.userFact);
        const key = `${pid}\u0000${factSource.label}`;
        const prior = userFactCounts.get(pid) || { observations: 0, model: 0 };
        prior[factSource.label] += 1;
        userFactCounts.set(pid, prior);
      }
      const factGroupIds = new Set([...idList(fact.groupIds), ...idList(fact.groupId)]);
      const affectedGroupMembers = new Set();
      for (const gid of factGroupIds) {
        groupFactGroupIds.add(gid);
        for (const pid of groupMembers.get(gid) || []) affectedGroupMembers.add(pid);
      }
      for (const pid of affectedGroupMembers) {
        const key = `${pid}\u0000${factSource.label}`;
        groupFactPartCounts.set(key, (groupFactPartCounts.get(key) || 0) + 1);
      }
    }
  }

  for (const [pid, row] of locationBy) {
    if (row.inputLocked !== true) continue;
    const current = kinds.get(pid) || new Set();
    const kind = current.has('explicit')
      ? 'explicit'
      : (row.inputStatus === 'confirmed' || current.has('confirmed') ? 'confirmed' : 'explicit');
    addLock(
      pid,
      kind,
      kind === 'confirmed' ? LOCK_MSG.derivedInputLock : LOCK_MSG.standaloneInputLock,
    );
  }

  const groupLocks = [];
  const seenGroupLocks = new Set();
  const pushGroupLock = (gid, kind, msg) => {
    const id = safeId(gid);
    if (!id) return;
    const key = `${id}\u0000${kind}\u0000${msg}`;
    if (seenGroupLocks.has(key)) return;
    seenGroupLocks.add(key);
    groupLocks.push({ gid: id, kind, msg });
  };
  for (const field of ['lockedGroupIds', 'protectedGroupIds']) {
    for (const source of [model?.[field], model?.meta?.[field]]) {
      for (const gid of idList(source)) pushGroupLock(gid, 'groupExplicit', LOCK_MSG.groupExplicit);
    }
  }
  for (const raw of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isRecord(raw)) continue;
    const id = safeId(raw.id);
    if (id && containerLockReason(raw)) {
      pushGroupLock(`module:${id}`, 'groupExplicit', LOCK_MSG.moduleDeclaration);
    }
  }
  for (const raw of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!isRecord(raw)) continue;
    const id = safeId(raw.id);
    if (id && containerLockReason(raw)) {
      pushGroupLock(`subassembly:${id}`, 'groupExplicit', LOCK_MSG.subassemblyDeclaration);
    }
  }
  for (const gid of [...groupFactGroupIds].sort(compareText)) {
    pushGroupLock(gid, 'groupFacts', LOCK_MSG.groupFact);
  }
  for (const { gid, kind, msg } of groupLocks) {
    for (const pid of groupMembers.get(gid) || []) addLock(pid, kind, msg);
  }

  return {
    locks,
    kinds,
    snapParents,
    snapChildren,
    mountParents,
    anchorParents,
    mechanismIds,
    supportSources,
    moduleIds,
    subassemblyIds,
    userFactCounts,
    groupFactCounts: groupFactPartCounts,
  };
}

function sortedIdMap(map) {
  const out = new Map();
  for (const [key, value] of map) {
    if (value instanceof Set) out.set(key, sortUnique([...value]));
    else out.set(key, value);
  }
  return out;
}

function verdictOf(value) {
  return ['consistent', 'mismatch', 'conflict', 'unknown'].includes(value) ? value : 'unknown';
}

function evidenceStatus(value) {
  return ['multi-view', 'single-view', 'unobserved', 'unverified-only', 'none'].includes(value) ? value : 'unknown';
}

function colorEvidence(loc, review) {
  const sources = [];
  const observedHex = [];
  let sampleCount = 0;
  let deltaECount = 0;
  const groups = { consistent: 0, mismatch: 0, conflict: 0, unknown: 0 };
  const observations = Array.isArray(loc?.observations) ? loc.observations : [];
  for (const row of observations) {
    if (!isRecord(row)) continue;
    const hex = safeColor(row.observedHex);
    if (hex) observedHex.push(hex);
    if (row.sampleRectNorm !== undefined && row.sampleRectNorm !== null) sampleCount += 1;
    if (finiteNumber(row.deltaE) !== null) deltaECount += 1;
  }
  const rawEvidence = isRecord(loc?.evidence) ? loc.evidence : {};
  for (const key of Object.keys(groups)) groups[key] = nonNegativeInt(rawEvidence[`${key}Groups`]);
  const independent = Array.isArray(review?.independentEvidence) ? review.independentEvidence : [];
  let reviewColorCandidates = 0;
  for (const row of independent) {
    if (!isRecord(row)) continue;
    if (Array.isArray(row.colorCandidates) && row.colorCandidates.length > 0) reviewColorCandidates += 1;
  }
  if (observations.length > 0) sources.push('locations.observations');
  if (reviewColorCandidates > 0) sources.push('review.independentEvidence.color');
  return {
    verdict: verdictOf(loc?.colorVerdict),
    groups,
    observedHex: sortUnique(observedHex),
    sampleCount,
    deltaECount,
    reviewColorViews: reviewColorCandidates,
    sources,
  };
}

function photoEvidence(loc, review) {
  const sources = [];
  const observations = Array.isArray(loc?.observations) ? loc.observations : [];
  const observationPhotoIds = [];
  const usableObservationPhotoIds = [];
  const blockedObservationPhotoIds = [];
  const sha256 = [];
  let usableObservations = 0;
  for (const row of observations) {
    if (!isRecord(row)) continue;
    const pid = safeId(row.photoId);
    if (pid) observationPhotoIds.push(pid);
    if (row.usable === true) {
      usableObservations += 1;
      if (pid) usableObservationPhotoIds.push(pid);
    } else if (pid) {
      blockedObservationPhotoIds.push(pid);
    }
    const hash = safeSha(row.sha256);
    if (hash) sha256.push(hash);
  }
  const locVisible = isRecord(loc?.visibleEvidence) ? loc.visibleEvidence : {};
  const reviewVisible = isRecord(review?.visibleEvidence) ? review.visibleEvidence : {};
  const locVisibleIds = idList(locVisible.photoIds);
  const reviewLinkedIds = idList(review?.linkedPhotoIds);
  const reviewVisibleIds = idList(reviewVisible.photoIds);
  const independentRows = Array.isArray(review?.independentEvidence) ? review.independentEvidence : [];
  const independentPhotoIds = [];
  const usableIndependentPhotoIds = [];
  let comparisonOnlyEvidenceCount = 0;
  for (const row of independentRows) {
    if (!isRecord(row)) continue;
    const pid = safeId(row.photoId);
    if (pid) independentPhotoIds.push(pid);
    if (pid && row.usableForIdentity === true) usableIndependentPhotoIds.push(pid);
    if (Array.isArray(row.comparisonOnlyParts) && row.comparisonOnlyParts.length > 0) {
      comparisonOnlyEvidenceCount += 1;
    }
    const hash = safeSha(row.sha256);
    if (hash) sha256.push(hash);
  }
  const visibleEvidencePhotoIds = sortUnique([...locVisibleIds, ...reviewVisibleIds]);
  if (observationPhotoIds.length > 0) sources.push('locations.observations');
  if (locVisibleIds.length > 0) sources.push('locations.visibleEvidence');
  if (reviewLinkedIds.length > 0) sources.push('review.linkedPhotoIds');
  if (reviewVisibleIds.length > 0) sources.push('review.visibleEvidence');
  if (usableIndependentPhotoIds.length > 0) sources.push('review.independentEvidence.usable');
  else if (independentPhotoIds.length > 0) sources.push('review.independentEvidence.reference');
  const status = evidenceStatus(loc?.status ?? reviewVisible.status);
  return {
    status,
    observations: observations.length,
    usableObservations,
    blockedObservations: Math.max(0, observations.length - usableObservations),
    independentViews: nonNegativeInt(loc?.independentViews ?? reviewVisible.independentViewCount),
    usableViewCount: nonNegativeInt(reviewVisible.usableViewCount),
    observationPhotoIds: sortUnique(observationPhotoIds),
    usableObservationPhotoIds: sortUnique(usableObservationPhotoIds),
    blockedObservationPhotoIds: sortUnique(blockedObservationPhotoIds),
    linkedPhotoIds: sortUnique(reviewLinkedIds),
    visibleEvidencePhotoIds,
    independentEvidencePhotoIds: sortUnique(independentPhotoIds),
    usableIndependentEvidencePhotoIds: sortUnique(usableIndependentPhotoIds),
    comparisonOnlyEvidenceCount,
    photoIds: sortUnique([
      ...observationPhotoIds,
      ...locVisibleIds,
      ...reviewLinkedIds,
      ...reviewVisibleIds,
      ...independentPhotoIds,
    ]),
    sha256: sortUnique(sha256),
    sources: sortUnique(sources),
  };
}

function rankEvidence(review) {
  const sources = [];
  const candidateParts = [];
  let candidateCount = 0;
  let scoredCount = 0;
  let comparisonOnlyEvidenceCount = 0;
  for (const row of Array.isArray(review?.independentEvidence) ? review.independentEvidence : []) {
    if (isRecord(row) && Array.isArray(row.comparisonOnlyParts) && row.comparisonOnlyParts.length > 0) {
      comparisonOnlyEvidenceCount += 1;
    }
  }
  for (const row of Array.isArray(review?.candidates) ? review.candidates : []) {
    if (!isRecord(row)) continue;
    candidateCount += 1;
    const part = safeId(row.part);
    if (part) candidateParts.push(part);
    if (finiteNumber(row.score) !== null || finiteNumber(row.rank) !== null) scoredCount += 1;
    const provenance = Array.isArray(row.provenance) ? row.provenance : [];
    let source = null;
    for (const item of provenance) {
      if (!isRecord(item)) continue;
      const raw = typeof item.source === 'string' ? item.source : '';
      if (RANK_SOURCES.has(raw)) source = raw;
      else if (raw.startsWith('scan:')) source = 'scan';
      else if (raw.startsWith('appearance:')) source = 'appearance';
      break;
    }
    sources.push(source || 'other');
  }
  return {
    candidateCount,
    candidateParts: sortUnique(candidateParts),
    sources: sortUnique(sources),
    scoredCount,
    comparisonOnlyEvidenceCount,
  };
}

function structureEvidence(pid, structure) {
  const kinds = structure.kinds.get(pid) || new Set();
  const groupIds = new Set();
  for (const [gid, members] of structure.groupMembers) {
    if (members.has(pid)) groupIds.add(gid);
  }
  const snapParents = structure.snapParents.get(pid) || [];
  const snapChildren = structure.snapChildren.get(pid) || [];
  const mounts = structure.mountParents.get(pid) || [];
  const anchors = structure.anchorParents.get(pid) || [];
  const mechanisms = structure.mechanismIds.get(pid) || [];
  const supports = structure.supportSources.get(pid) || [];
  const modules = structure.moduleIds.get(pid) || [];
  const subassemblies = structure.subassemblyIds.get(pid) || [];
  return {
    snapParents,
    snapChildren,
    mounts,
    subassemblyAnchors: anchors,
    modules,
    subassemblies,
    groups: sortUnique([...groupIds]),
    mechanisms,
    supportSources: supports,
    origin: {
      snapDependency: snapParents.length > 0,
      mountDependency: mounts.length > 0,
      anchorDependency: anchors.length > 0,
      supportDeclaration: supports.length > 0,
      mechanismProtection: mechanisms.length > 0,
      groupLock: kinds.has('groupExplicit') || kinds.has('groupFacts'),
      manualLock: kinds.has('explicit'),
      confirmedLock: kinds.has('confirmed'),
      userFactLock: kinds.has('lockedFacts'),
    },
  };
}

function evidenceNotes(evidence) {
  const notes = [];
  const { photo, color, rank, structure } = evidence;
  if (photo.observations > 0 || photo.photoIds.length > 0 || color.verdict !== 'unknown' || color.observedHex.length > 0) {
    notes.push('照片与颜色只是投影和外观假设，不证明身份或运动，也不授予修改权限。');
  }
  if (photo.linkedPhotoIds.length > 0 || photo.independentEvidencePhotoIds.length > 0) {
    notes.push('照片链接和独立细节记录只表示来源关联，不构成可用投影观测。');
  }
  if (rank.candidateCount > 0) notes.push('目录候选只是排名假设，不授予身份确认或修改权限。');
  if (rank.comparisonOnlyEvidenceCount > 0) notes.push('comparisonOnly 候选只作对照，不升级为排名证据。');
  if (structure.snapParents.length > 0 || structure.mounts.length > 0 || structure.subassemblyAnchors.length > 0) {
    notes.push('snap/mount/锚装依赖记录结构来源，不等同人工锁；既有结构约束仍由试算引擎独立执行。');
  }
  if (evidence.userFacts.modelParts > 0 || evidence.userFacts.observationParts > 0
    || evidence.userFacts.modelGroups > 0 || evidence.userFacts.observationGroups > 0) {
    notes.push('user-confirmed 仅表示输入来源，不是加密身份认证。');
  }
  return notes;
}

/**
 * Build a full-coverage, read-only provenance audit. Evidence is taken only
 * from freshly supplied contexts; declarations never authorize application.
 */
export function buildFieldAudit(model, parsed, options = {}) {
  const ignored = [];
  const { rows, byId } = modelPartsOf(model, ignored);
  const declarations = new Map();
  if (isRecord(parsed) && parsed.ok === true && Array.isArray(parsed.entries)) {
    for (const entry of parsed.entries) {
      if (!isRecord(entry)) continue;
      const partId = safeId(entry.partId);
      if (!partId || !byId.has(partId) || declarations.has(partId)) continue;
      const confirmed = Array.isArray(entry.confirmed)
        ? sortUnique(entry.confirmed.filter((field) => FIELD_INDEX.has(field)), compareField)
        : [];
      const search = Array.isArray(entry.search)
        ? sortUnique(entry.search.filter((field) => SEARCH_FIELDS.has(field)), compareField)
        : [];
      declarations.set(partId, { confirmed, search });
    }
  }

  const context = isRecord(options) ? options : {};
  const observations = isRecord(context.observations) ? context.observations : {};
  const reviewBy = rowsByPart(context.review);
  const locationBy = rowsByPart(context.locations);
  const groupMembers = groupMemberships(model, rows, byId);
  const rawStructure = collectStructure(model, rows, byId, reviewBy, locationBy, observations, groupMembers);
  const structure = {
    ...rawStructure,
    snapParents: sortedIdMap(rawStructure.snapParents),
    snapChildren: sortedIdMap(rawStructure.snapChildren),
    mountParents: sortedIdMap(rawStructure.mountParents),
    anchorParents: sortedIdMap(rawStructure.anchorParents),
    mechanismIds: sortedIdMap(rawStructure.mechanismIds),
    supportSources: sortedIdMap(rawStructure.supportSources),
    moduleIds: sortedIdMap(rawStructure.moduleIds),
    subassemblyIds: sortedIdMap(rawStructure.subassemblyIds),
    groupMembers,
  };

  const parts = [];
  const stats = {
    listed: declarations.size,
    parts: rows.length,
    legacyLocked: 0,
    legacyLockIssues: 0,
    manualLocked: 0,
    confirmedLocked: 0,
    userFactLocked: 0,
    groupLocked: 0,
    mechanismProtected: 0,
    partsWithPhoto: 0,
    partsWithUsableObservations: 0,
    partsWithLinkedPhotoIds: 0,
    partsWithIndependentDetail: 0,
    partsWithComparisonOnly: 0,
    partsWithColor: 0,
    partsWithRank: 0,
    partsWithStructure: 0,
  };

  for (const { partId } of rows) {
    const declaration = declarations.get(partId) || null;
    const confirmed = declaration ? declaration.confirmed : [];
    const search = declaration ? declaration.search : [];
    const held = declaration ? sortUnique(FIELDS.filter((field) => !confirmed.includes(field) && !search.includes(field)), compareField) : [];

    const issueSet = structure.locks.get(partId) || new Set();
    const legacyLocks = finalizeIssues([...issueSet].map((key) => {
      const [code, msg] = key.split('\u0000');
      return makeIssue(code, msg, partId);
    }));
    const kinds = structure.kinds.get(partId) || new Set();
    if (legacyLocks.length > 0) stats.legacyLocked += 1;
    stats.legacyLockIssues += legacyLocks.length;
    if (kinds.has('explicit')) stats.manualLocked += 1;
    if (kinds.has('confirmed')) stats.confirmedLocked += 1;
    if (kinds.has('lockedFacts')) stats.userFactLocked += 1;
    if (kinds.has('groupExplicit') || kinds.has('groupFacts')) stats.groupLocked += 1;
    if (kinds.has('mechanism')) stats.mechanismProtected += 1;

    const photo = photoEvidence(locationBy.get(partId), reviewBy.get(partId));
    const color = colorEvidence(locationBy.get(partId), reviewBy.get(partId));
    const rank = rankEvidence(reviewBy.get(partId));
    const structurePart = structureEvidence(partId, structure);
    const factCounts = structure.userFactCounts.get(partId) || { observations: 0, model: 0 };
    const evidence = {
      photo,
      color,
      rank,
      structure: structurePart,
      userFacts: {
        modelParts: factCounts.model,
        observationParts: factCounts.observations,
        modelGroups: 0,
        observationGroups: 0,
      },
      notes: [],
    };
    for (const [key, value] of structure.groupFactCounts) {
      if (key.startsWith(`${partId}\u0000`)) {
        if (key.endsWith('\u0000model')) evidence.userFacts.modelGroups += value;
        else evidence.userFacts.observationGroups += value;
      }
    }
    evidence.notes = evidenceNotes(evidence);
    if (photo.observations > 0 || photo.photoIds.length > 0) stats.partsWithPhoto += 1;
    if (photo.usableObservations > 0 || photo.usableObservationPhotoIds.length > 0) {
      stats.partsWithUsableObservations += 1;
    }
    if (photo.linkedPhotoIds.length > 0) stats.partsWithLinkedPhotoIds += 1;
    if (photo.usableIndependentEvidencePhotoIds.length > 0) stats.partsWithIndependentDetail += 1;
    if (photo.comparisonOnlyEvidenceCount > 0 || rank.comparisonOnlyEvidenceCount > 0) {
      stats.partsWithComparisonOnly += 1;
    }
    if (color.verdict !== 'unknown' || color.observedHex.length > 0) stats.partsWithColor += 1;
    if (rank.candidateCount > 0) stats.partsWithRank += 1;
    if (structurePart.snapParents.length > 0 || structurePart.snapChildren.length > 0
      || structurePart.mounts.length > 0 || structurePart.subassemblyAnchors.length > 0
      || structurePart.mechanisms.length > 0 || structurePart.supportSources.length > 0
      || structurePart.groups.length > 0) {
      stats.partsWithStructure += 1;
    }

    parts.push({
      partId,
      confirmed,
      search,
      held,
      listed: declaration !== null,
      legacyLocks,
      evidence,
    });
  }

  return {
    format: AUDIT_FORMAT,
    parts,
    stats,
  };
}
