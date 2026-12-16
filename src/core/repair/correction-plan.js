/**
 * @fileoverview Phase 36 C：逐零件可疑校正目标诊断、证据感知候选规划与保守最终排名（只读）。
 *
 * `planCorrections(model, catalog, { review, locations, contexts, partId, alternatives })`
 *   - 消费新鲜的 Phase 34 `review`（buildPartReview / runPartReview 报告形态）与 Phase 35
 *     `locations`（localizeParts 报告形态），以及 `contexts = [{ frame, registration }]`（仅登记视角）；
 *   - 用原始已登记、按 SHA256 去重的 owner 像素计算“模型投影落在照片前景掩膜之外”的局部轮廓残差，
 *     并对半径内可可靠归属的缺失前景像素计数（与颜色无关，颜色一致也能报出位置/尺寸问题）；
 *   - 输出每个模型零件实例一条 `targets`（含锁定/受保护/不可见），以及按类型多样性排序的 `requests`；
 *   - 结构锁与 A（correction-trials）的排除口径对齐：子组件模块（subassembly:true）成员及其 p.module 成员、
 *     subassemblies[].parts/anchor、mount 父子件、subassembly / subassemblyAnchor、illegalLinks、
 *     restSupports/groundSupports/assemblyAccess、机构/显式模块成员与显式锁定标志；普通模块的 p.module
 *     成员关系本身不是锁；
 *   - 相邻尺寸目录候选仅限：同族（kind+category）、同连接器结构画像（接口类别 + 满格凸点/受体覆盖一致）、
 *     目录已核实定义（checked，或模型专用/桩定义）、经 A 同款 isTrialGeometrySupported 门槛，且尺寸差 ≤ 2 格、
 *     占地比 0.5..2、高度差 ≤ 3 片；其余异形/自动扩展填充件不进入候选。
 *
 * `rankCorrections(plan, physical, visual)`
 *   - 在完整的 plan / 物理试换（Phase 36 A）/ 视觉比对（Phase 36 B）三阶段上，按 (trialId, partId)
 *     精确连接；只把“唯一无歧义的物理可行 + 多独立视角改善”的试换列为 review-candidate：该试换必须未被
 *     同投影/同证据重复阻塞，且严格支配该实例全部其它 improved 试换（含被阻塞的重复项）；最高名次是并列/
 *     同投影重复组时返回 ambiguous（trialId=null，competingTrialIds=最高名次组），绝不退而推荐更弱的候选；
 *   - 视觉聚合按 B 的 independenceGroup 语义校验（同组内 regression 优先于 support；supportViews/regressViews
 *     是独立组数而不是原始行数；带 independenceGroup 的视图走分组校验，旧的无分组桩回退到原始计数）；
 *     improved 额外拒绝：raw 回归、clipped 视角、跨组重复 SHA256、3D 方向夹角 ≤ 20° 的近重复方向、
 *     禁止的 reasons 标记，以及任何自相矛盾的聚合字段；
 *   - 支持照片列表按独立支持组各取一张代表照片（确定性最小 photoId）；同投影/证据重复仍按逐视图指标键（含
 *     independenceGroup）检测。
 *
 * 只读、确定性、不修改任何输入；永不确认身份（identityAccepted 恒为 false）；不访问网络/文件。
 * 所有阈值见 CORRECTION_PLAN_THRESHOLDS / CORRECTION_RANK_THRESHOLDS；不输出概率或置信度。
 */
import { partConnectors } from '../connectors/matching.js';
import { isTrialGeometrySupported } from '../convert/trial-substitutions.js';

export const CORRECTION_PLAN_THRESHOLDS = Object.freeze({
  maxCandidatesPerRequest: 8,
  maxViewsPerTarget: 32,
  maxObservationsPerTarget: 8,
  maxReviewCandidatesPerTarget: 12,
  maxProvenancePerCandidate: 4,
  maxPhotoIdsPerProvenance: 6,
  minOwnerPixelsPerView: 4,
  minExcessPixels: 4,
  minExcessRatio: 0.15,
  minMissingPixels: 4,
  minMissingRatio: 0.15,
  maxMissingRadiusPx: 2,
  lowCoverageThreshold: 0.5,
  directionSeparationDeg: 20,
  clearSizeErrorExcessRatio: 0.35,
  clearSizeErrorMinPixels: 8,
  adjacentMaxCandidates: 3,
  adjacentCandidatePool: 128,
  adjacentFootprintRatioMin: 0.5,
  adjacentFootprintRatioMax: 2,
  adjacentMaxDimDeltaStuds: 2,
  adjacentMaxHeightDeltaPlates: 3,
});

export const CORRECTION_RANK_THRESHOLDS = Object.freeze({
  minSupportViews: 2,
  minDistinctSupportSha: 2,
  directionSeparationDeg: 20,
  maxRequestCandidates: 8,
});

const T = CORRECTION_PLAN_THRESHOLDS;
const RT = CORRECTION_RANK_THRESHOLDS;
const HEX64 = /^[0-9a-f]{64}$/i;
const TRIAL_KINDS = new Set(['move', 'rotate', 'replace', 'combined']);
const TRIAL_STATUSES = new Set(['feasible', 'rejected', 'unverified']);
const COMPARISON_VERDICTS = new Set(['improved', 'regressed', 'inconclusive']);
const VIEW_VERDICTS = new Set(['support', 'regression', 'neutral', 'unusable']);
const ORDINARY_CONNECTORS = new Set(['top', 'antistud']);
const AXIAL_CONNECTORS = new Set(['pin', 'axle', 'hole', 'bar', 'clip', 'tyre']);
const CANDIDATE_CLASS_RANK = Object.freeze({
  'visual-linked': 0,
  'inventory-overlap': 1,
  'overlay-catalog': 2,
  'geometric-only': 3,
});
const SELECTION_TYPES = Object.freeze([
  'silhouette',
  'conflict',
  'silhouette-missing',
  'color-mismatch',
  'candidate',
  'uncertain',
  'explicit',
]);
const KIND_LABELS = Object.freeze({
  move: '移动/换位',
  rotate: '旋转',
  replace: '替换件号',
  combined: '组合变更',
});
const LIMITATIONS = Object.freeze([
  '只读：不修改模型、零件状态或任何输入；不写回、不确认、不改变 diff/validate 门槛。',
  '轮廓残差来自已登记视角的投影 owner 像素与照片前景掩膜之差，是几何投影假设，不是零件身份确认；identityAccepted 恒为 false。',
  '颜色只作一致性观察：颜色一致不能排除位置/尺寸错误，颜色异常也不能单独证明几何错误。',
  'review 候选件号（含同尺寸几何候选）与相邻尺寸目录候选都只是假设（hypothesis=true, observed=false），不是观测证据。',
  '整机视角的固有局限（遮挡、并列深度 -2、裁剪/低覆盖）会降低证据可用性；缺证不是确认也不是反证。',
  '排名只接受物理可行且多独立视角改善、无回归、无并列/同投影重复的试换；并列或歧义时保守弃权。',
]);

// ───────────────────────────── 通用工具

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function byString(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function round4(n) {
  return Math.round(n * 10000) / 10000;
}

function cleanText(value, max = 240) {
  if (typeof value !== 'string') return null;
  const s = value.trim().replace(/\s+/g, ' ');
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function cleanId(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > 128) return null;
  if (s === '__proto__' || s === 'constructor' || s === 'prototype') return null;
  if (/[\u0000-\u001f\u007f]/.test(s)) return null;
  return s;
}

function intOrZero(value) {
  return Number.isInteger(value) && value >= 0 ? value : 0;
}

function finiteOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function idList(value) {
  if (typeof value === 'string') {
    const id = cleanId(value);
    return id ? [id] : [];
  }
  if (!Array.isArray(value)) return [];
  return value.map(cleanId).filter(Boolean);
}

function uniqueSorted(list) {
  return [...new Set(list)].sort(byString);
}

function addIssue(list, code, msg, extra = {}) {
  const item = { code, msg };
  if (extra.partId) item.partId = extra.partId;
  if (extra.photoId) item.photoId = extra.photoId;
  if (extra.trialId) item.trialId = extra.trialId;
  list.push(item);
}

function issueKey(issue) {
  return [issue.code, issue.partId || '', issue.photoId || '', issue.trialId || '', issue.msg].join('\u0000');
}

function finalizeIssues(list) {
  const seen = new Set();
  const out = [];
  for (const issue of list) {
    const key = issueKey(issue);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  out.sort((a, b) => byString(a.code, b.code)
    || byString(a.partId || '', b.partId || '')
    || byString(a.photoId || '', b.photoId || '')
    || byString(a.trialId || '', b.trialId || '')
    || byString(a.msg, b.msg));
  return out;
}

function isTypedOrArray(value) {
  return ArrayBuffer.isView(value) || Array.isArray(value);
}

function isBinaryMask(mask, len) {
  if (!isTypedOrArray(mask) || mask.length !== len) return false;
  for (let i = 0; i < len; i += 1) {
    const v = mask[i];
    if (v !== 0 && v !== 1) return false;
  }
  return true;
}

function isOwnerGrid(owners, len) {
  if (!isTypedOrArray(owners) || owners.length !== len) return false;
  if (ArrayBuffer.isView(owners)
    && !(owners instanceof Int32Array || owners instanceof Int16Array || owners instanceof Int8Array || owners instanceof Uint8Array || owners instanceof Uint16Array)) {
    return false;
  }
  for (let i = 0; i < len; i += 1) {
    if (!Number.isInteger(owners[i])) return false;
  }
  return true;
}

// ───────────────────────────── 输入归一化

function normalizeModel(model, errors) {
  const map = new Map();
  if (!isRecord(model) || !Array.isArray(model.parts)) {
    addIssue(errors, 'model-invalid', 'model 必须是含 parts 数组的对象');
    return map;
  }
  for (const raw of model.parts) {
    if (!isRecord(raw)) {
      addIssue(errors, 'model-part-invalid', 'model.parts 中存在非对象的零件行');
      continue;
    }
    const partId = cleanId(raw.id);
    if (!partId) {
      addIssue(errors, 'model-part-invalid', '零件实例缺少有效的 id');
      continue;
    }
    if (map.has(partId)) {
      addIssue(errors, 'model-part-duplicate', `零件实例 id 重复：${partId}`, { partId });
      continue;
    }
    const design = cleanId(raw.part);
    if (!design) {
      addIssue(errors, 'model-part-design-invalid', `零件实例 ${partId} 缺少有效的件号 (part)`, { partId });
      continue;
    }
    const status = typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : 'missing';
    map.set(partId, { partId, part: design, status, raw });
  }
  return map;
}

function normalizeSize(value) {
  if (!Array.isArray(value) || value.length < 2) return null;
  const a = finiteOrNull(value[0]);
  const b = finiteOrNull(value[1]);
  if (a === null || b === null || a <= 0 || b <= 0) return null;
  return [a, b];
}

function normalizeHeight(value) {
  const h = finiteOrNull(value);
  return h !== null && h > 0 ? h : null;
}

function normalizeKind(def) {
  for (const field of [def.kind, def.category, def.type]) {
    if (typeof field === 'string' && field.trim()) return field.trim();
  }
  return null;
}

function normalizeCatalog(catalog) {
  const byId = new Map();
  if (!catalog) return byId;
  let entries = [];
  if (Array.isArray(catalog)) {
    entries = catalog.map((def) => [null, def]);
  } else if (isRecord(catalog)) {
    const inner = catalog.parts ?? catalog.definitions ?? catalog.catalog;
    if (Array.isArray(inner)) entries = inner.map((def) => [null, def]);
    else if (isRecord(inner)) entries = Object.entries(inner);
    else entries = Object.entries(catalog);
  }
  for (const [key, def] of entries) {
    if (!isRecord(def)) continue;
    const id = cleanId(def.partId ?? def.id ?? def.part ?? key);
    if (!id || byId.has(id)) continue;
    const size = normalizeSize(def.size ?? def.sizeStud ?? def.geometry?.sizeStud ?? def.dimensions?.studs ?? def.bbox);
    const height = normalizeHeight(def.h ?? def.heightPlate ?? def.geometry?.heightPlate ?? def.height);
    const category = typeof def.category === 'string' && def.category.trim() ? def.category.trim() : null;
    byId.set(id, {
      id,
      kind: normalizeKind(def),
      category,
      size,
      height,
      name: cleanText(def.name, 200),
      zh: cleanText(def.zh ?? def.nameZh, 200),
      raw: def,
    });
  }
  return byId;
}

function collectModelLocks(model, modelParts) {
  const locks = new Map();
  const add = (id, reason) => {
    const pid = cleanId(id);
    if (!pid) return;
    if (!locks.has(pid)) locks.set(pid, new Set());
    locks.get(pid).add(reason);
  };
  for (const field of ['protectedPartIds', 'protected', 'lockedPartIds', 'lockedIds', 'locked', 'manualLocks']) {
    for (const source of [model?.[field], model?.meta?.[field]]) {
      for (const id of idList(source)) add(id, `模型显式 ${field}`);
    }
  }
  // 与 A（correction-trials）的排除口径对齐：显式模块成员、子组件模块成员（p.module 指向子组件模块）、
  // 机构/子组件/挂接件等结构保护件不参与自动试算；普通模块的 p.module 成员关系本身不是锁。
  const subModuleIds = new Set();
  for (const module of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isRecord(module)) continue;
    const label = cleanId(module.id) || '?';
    if (module.subassembly === true && label !== '?') subModuleIds.add(label);
    const isSub = module.subassembly === true;
    for (const id of idList(module.parts)) {
      add(id, isSub ? `子组件模块 ${label} 的成员清单` : `模块 ${label} 的成员清单`);
    }
  }
  for (const mechanism of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    if (!isRecord(mechanism)) continue;
    const label = cleanId(mechanism.id) || '?';
    for (const id of idList(mechanism.parts)) add(id, `机构 ${label} 的运动件`);
  }
  for (const sub of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!isRecord(sub)) continue;
    const label = cleanId(sub.id) || '?';
    add(sub.anchor, `子组件 ${label} 锚点`);
    for (const id of idList(sub.parts)) add(id, `子组件 ${label} 的成员`);
  }
  for (const name of ['restSupports', 'groundSupports', 'assemblyAccess']) {
    for (const item of Array.isArray(model?.[name]) ? model[name] : []) {
      if (!isRecord(item)) continue;
      for (const id of [
        ...idList(item.part),
        ...idList(item.parts),
        ...idList(item.on),
        ...idList(item.lift?.parts),
      ]) add(id, `${name} 依赖`);
      for (const insertion of Array.isArray(item.insertions) ? item.insertions : []) {
        if (isRecord(insertion)) add(insertion.part, `${name} 插入件`);
      }
    }
  }
  for (const link of Array.isArray(model?.illegalLinks) ? model.illegalLinks : []) {
    if (!isRecord(link)) continue;
    add(link.a, 'illegalLinks 声明件');
    add(link.b, 'illegalLinks 声明件');
  }
  for (const part of modelParts.values()) {
    const raw = part.raw || {};
    add(raw.snap?.on, `被 ${part.partId} 作为 snap.on 父件依赖`);
    const mount = cleanId(raw.mount);
    if (mount) {
      add(part.partId, `挂接件 mount=${mount}（结构固定，不自动试算）`);
      add(mount, `被 ${part.partId} 作为 mount 父件依赖`);
    }
    if (raw.subassembly !== undefined && raw.subassembly !== null && raw.subassembly !== '') {
      add(part.partId, `子组件成员 subassembly=${cleanText(String(raw.subassembly), 60) || '?'}`);
    }
    const moduleId = cleanId(raw.module);
    if (moduleId && subModuleIds.has(moduleId)) {
      add(part.partId, `子组件模块 ${moduleId}（p.module 成员）`);
    }
    const subAnchor = cleanId(raw.subassemblyAnchor);
    if (subAnchor) {
      add(part.partId, '声明了 subassemblyAnchor');
      add(subAnchor, `被 ${part.partId} 指定为 subassemblyAnchor`);
    }
    for (const [field, label] of [
      ['locked', 'locked:true'],
      ['manualLock', 'manualLock:true'],
      ['userLocked', 'userLocked:true'],
      ['lock', 'lock:true'],
      ['frozen', 'frozen:true'],
      ['protected', 'protected:true'],
      ['userConfirmed', 'userConfirmed:true'],
    ]) {
      if (raw[field] === true) add(part.partId, `显式 ${label}`);
    }
    if (cleanId(raw.lockedBy) || cleanId(raw.lockReason)) {
      add(part.partId, `锁定说明：${cleanId(raw.lockReason) || cleanId(raw.lockedBy)}`);
    }
    if (cleanId(raw.confirmedBy)) add(part.partId, `confirmedBy:${cleanId(raw.confirmedBy)}`);
    if (part.status === 'confirmed') add(part.partId, 'status:confirmed');
    if (Array.isArray(raw.rootAt) && Array.isArray(raw.at)
      && raw.rootAt.some((value, index) => value !== raw.at[index])) {
      add(part.partId, 'rootAt 与 at 不一致（固定根偏移）');
    }
  }
  return locks;
}

function extractPhotoRisk(review) {
  const risk = new Map();
  const rows = Array.isArray(review?.photos) ? review.photos : [];
  for (const row of rows) {
    if (!isRecord(row)) continue;
    const photoId = cleanId(row.photoId ?? row.id);
    if (!photoId) continue;
    const comparisonOnly = new Set();
    const visible = isRecord(row.visibleEvidence) ? row.visibleEvidence : {};
    for (const part of Array.isArray(visible.comparisonOnlyParts) ? visible.comparisonOnlyParts : []) {
      const id = cleanId(part);
      if (id) comparisonOnly.add(id);
    }
    for (const cand of [
      ...(Array.isArray(visible.candidateDetails) ? visible.candidateDetails : []),
      ...(Array.isArray(row.scan?.candidateDetails) ? row.scan.candidateDetails : []),
      ...(Array.isArray(row.scan?.candidates) ? row.scan.candidates : []),
    ]) {
      if (isRecord(cand) && cand.comparisonOnly === true && cleanId(cand.part)) comparisonOnly.add(cleanId(cand.part));
    }
    risk.set(photoId, { overbroad: row.overbroad?.flagged === true, comparisonOnly });
  }
  return risk;
}

function normalizeReview(review, modelParts, errors) {
  if (!isRecord(review)) {
    addIssue(errors, 'review-invalid', 'review 必须是对象');
    return new Map();
  }
  if (review.ok === false) addIssue(errors, 'review-not-ok', 'review.ok=false，拒绝在其上规划校正');
  if (Array.isArray(review.errors) && review.errors.length > 0) {
    addIssue(errors, 'review-has-errors', `review.errors 非空（${review.errors.length} 条），拒绝在其上规划校正`);
  }
  if (!Array.isArray(review.parts)) {
    addIssue(errors, 'review-invalid', 'review.parts 必须是数组');
    return new Map();
  }
  const rows = new Map();
  for (const row of review.parts) {
    if (!isRecord(row)) {
      addIssue(errors, 'review-row-invalid', 'review.parts 中存在非对象行');
      continue;
    }
    const partId = cleanId(row.partId);
    if (!partId) {
      addIssue(errors, 'review-row-invalid', 'review.parts 行缺少有效 partId');
      continue;
    }
    if (rows.has(partId)) {
      addIssue(errors, 'review-row-duplicate', `review.parts 中 partId 重复：${partId}`, { partId });
      continue;
    }
    if (!modelParts.has(partId)) {
      addIssue(errors, 'review-row-unknown', `review.parts 引用了模型中不存在的实例：${partId}`, { partId });
      continue;
    }
    rows.set(partId, row);
  }
  for (const partId of [...modelParts.keys()].sort(byString)) {
    if (!rows.has(partId)) addIssue(errors, 'review-row-missing', `review.parts 缺少实例 ${partId} 的复核行`, { partId });
  }
  return rows;
}

function normalizeLocations(locations, modelParts, errors) {
  if (!isRecord(locations)) {
    addIssue(errors, 'locations-invalid', 'locations 必须是对象');
    return new Map();
  }
  if (locations.ok === false) addIssue(errors, 'locations-not-ok', 'locations.ok=false，拒绝在其上规划校正');
  if (Array.isArray(locations.errors) && locations.errors.length > 0) {
    addIssue(errors, 'locations-has-errors', `locations.errors 非空（${locations.errors.length} 条），拒绝在其上规划校正`);
  }
  if (!Array.isArray(locations.parts)) {
    addIssue(errors, 'locations-invalid', 'locations.parts 必须是数组');
    return new Map();
  }
  const rows = new Map();
  for (const row of locations.parts) {
    if (!isRecord(row)) {
      addIssue(errors, 'location-row-invalid', 'locations.parts 中存在非对象行');
      continue;
    }
    const partId = cleanId(row.partId);
    if (!partId) {
      addIssue(errors, 'location-row-invalid', 'locations.parts 行缺少有效 partId');
      continue;
    }
    if (rows.has(partId)) {
      addIssue(errors, 'location-row-duplicate', `locations.parts 中 partId 重复：${partId}`, { partId });
      continue;
    }
    if (!modelParts.has(partId)) {
      addIssue(errors, 'location-row-unknown', `locations.parts 引用了模型中不存在的实例：${partId}`, { partId });
      continue;
    }
    const observations = Array.isArray(row.observations) ? row.observations : [];
    if (!Array.isArray(row.observations)) {
      addIssue(errors, 'location-row-invalid', `locations.parts ${partId} 的 observations 不是数组`, { partId });
      continue;
    }
    let badObs = false;
    for (const obs of observations) {
      if (!isRecord(obs)) {
        addIssue(errors, 'location-observation-invalid', `locations ${partId} 含非对象 observation`, { partId });
        badObs = true;
        break;
      }
      if (cleanId(obs.partId) !== partId) {
        addIssue(errors, 'location-observation-mismatch', `observation.partId=${obs.partId ?? 'null'} 与所属行 ${partId} 不一致`, { partId, photoId: cleanId(obs.photoId) || undefined });
        badObs = true;
        break;
      }
      if (typeof obs.usable !== 'boolean' || !Number.isInteger(obs.ownerPixels) || obs.ownerPixels < 0
        || (obs.coverage !== undefined && !(typeof obs.coverage === 'number' && Number.isFinite(obs.coverage) && obs.coverage >= 0 && obs.coverage <= 1))) {
        addIssue(errors, 'location-observation-invalid', `locations ${partId} 的 observation 字段非法`, { partId, photoId: cleanId(obs.photoId) || undefined });
        badObs = true;
        break;
      }
    }
    if (badObs) continue;
    rows.set(partId, row);
  }
  for (const partId of [...modelParts.keys()].sort(byString)) {
    if (!rows.has(partId)) addIssue(errors, 'location-row-missing', `locations.parts 缺少实例 ${partId} 的定位行`, { partId });
  }
  return rows;
}

function normalizeViewPose(pose, frame) {
  const az = finiteOrNull(pose?.az ?? frame?.az);
  const el = finiteOrNull(pose?.el ?? frame?.el);
  if (az === null || el === null) return null;
  return { az: round4(az), el: round4(el) };
}

function normalizeContexts(contexts, errors, warnings) {
  const meta = { provided: 0, registered: 0, unique: 0, duplicateSha: 0, skippedNonRegistered: 0 };
  if (contexts === undefined || contexts === null) {
    addIssue(warnings, 'contexts-absent', '未提供 contexts；仅使用 review/locations 证据，不计算局部轮廓残差');
    return { contexts: [], meta };
  }
  if (!Array.isArray(contexts)) {
    addIssue(errors, 'contexts-invalid', 'contexts 必须是数组');
    return { contexts: [], meta };
  }
  meta.provided = contexts.length;
  const valid = [];
  for (const item of contexts) {
    if (!isRecord(item) || !isRecord(item.frame) || !isRecord(item.registration)) {
      addIssue(errors, 'context-invalid', 'contexts 条目必须是含 frame 与 registration 的对象');
      continue;
    }
    const { frame, registration } = item;
    if (registration.status !== 'registered') {
      meta.skippedNonRegistered += 1;
      continue;
    }
    const photoId = cleanId(frame.photoId);
    if (!photoId) {
      addIssue(errors, 'context-frame-invalid', 'context frame 缺少有效 photoId');
      continue;
    }
    const sha = typeof frame.sha256 === 'string' && HEX64.test(frame.sha256) ? frame.sha256.toLowerCase() : null;
    if (!sha) {
      addIssue(errors, 'context-sha-invalid', `context frame ${photoId} 缺少合法 sha256`, { photoId });
      continue;
    }
    const w = frame.w;
    const h = frame.h;
    if (!(Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0)) {
      addIssue(errors, 'context-frame-invalid', `context frame ${photoId} 的 w/h 必须为正整数`, { photoId });
      continue;
    }
    if (!isBinaryMask(frame.mask, w * h)) {
      addIssue(errors, 'context-mask-invalid', `context frame ${photoId} 的 mask 必须是长度 w*h 的 0/1 缓冲`, { photoId });
      continue;
    }
    if (cleanId(registration.photoId) !== photoId) {
      addIssue(errors, 'context-mismatch', `context frame/registration 的 photoId 不一致：${photoId}`, { photoId });
      continue;
    }
    const regSha = typeof registration.sha256 === 'string' ? registration.sha256.toLowerCase() : null;
    if (regSha !== sha) {
      addIssue(errors, 'context-mismatch', `context frame/registration 的 sha256 不一致：${photoId}`, { photoId });
      continue;
    }
    if ((registration.w !== undefined && registration.w !== w) || (registration.h !== undefined && registration.h !== h)) {
      addIssue(errors, 'context-dimension-mismatch', `context frame/registration 的 w/h 不一致：${photoId}`, { photoId });
      continue;
    }
    if (!isOwnerGrid(registration.owners, w * h)) {
      addIssue(errors, 'context-owners-invalid', `context registration ${photoId} 的 owners 必须是长度 w*h 的整数归属网格`, { photoId });
      continue;
    }
    if (!Array.isArray(registration.ids) || registration.ids.some((id) => typeof id !== 'string')) {
      addIssue(errors, 'context-owners-invalid', `context registration ${photoId} 的 ids 必须是字符串数组`, { photoId });
      continue;
    }
    const kind = typeof frame.kind === 'string' && frame.kind.trim()
      ? frame.kind.trim()
      : (typeof registration.kind === 'string' && registration.kind.trim() ? registration.kind.trim() : 'unknown');
    const pose = normalizeViewPose(registration.pose, frame);
    valid.push({
      photoId,
      sha,
      kind,
      w,
      h,
      mask: frame.mask,
      owners: registration.owners,
      ids: registration.ids,
      pose,
    });
    meta.registered += 1;
  }
  valid.sort((a, b) => byString(a.sha, b.sha) || byString(a.photoId, b.photoId));
  const unique = [];
  let lastSha = null;
  for (const ctx of valid) {
    if (ctx.sha === lastSha) {
      meta.duplicateSha += 1;
      continue;
    }
    lastSha = ctx.sha;
    unique.push(ctx);
  }
  unique.sort((a, b) => byString(a.photoId, b.photoId) || byString(a.sha, b.sha));
  meta.unique = unique.length;
  return { contexts: unique, meta };
}

// ───────────────────────────── 局部轮廓残差（owner 像素 vs 前景掩膜）

function dirVector(az, el) {
  const a = (az * Math.PI) / 180;
  const e = (el * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}

function angleBetween(u, v) {
  const dot = Math.max(-1, Math.min(1, u[0] * v[0] + u[1] * v[1] + u[2] * v[2]));
  return (Math.acos(dot) * 180) / Math.PI;
}

function countIndependentDirections(views) {
  const kept = [];
  for (const view of views) {
    if (!view.direction) continue;
    const vec = dirVector(view.direction.az, view.direction.el);
    if (kept.every((other) => angleBetween(other, vec) >= T.directionSeparationDeg)) kept.push(vec);
  }
  return kept.length;
}

function makeEmptySilhouette() {
  return {
    views: [],
    ownerPixels: 0,
    insidePixels: 0,
    excessPixels: 0,
    missingPixels: 0,
    excessViewCount: 0,
    missingViewCount: 0,
    excessDirections: 0,
    missingDirections: 0,
    maxExcessRatio: 0,
    maxMissingRatio: 0,
    clearSizeError: false,
  };
}

function computeSilhouette(contexts, modelParts) {
  const perPart = new Map();
  let viewsWithOwners = 0;
  for (const ctx of contexts) {
    const { photoId, sha, kind, w, h, mask, owners, ids, pose } = ctx;
    const idByIndex = new Array(ids.length);
    for (let k = 0; k < ids.length; k += 1) {
      const pid = cleanId(ids[k]);
      idByIndex[k] = pid && modelParts.has(pid) ? pid : null;
    }
    const counts = new Map();
    let owned = 0;
    const total = w * h;
    for (let i = 0; i < total; i += 1) {
      const oi = owners[i];
      if (oi < 0 || oi >= idByIndex.length) continue;
      const pid = idByIndex[oi];
      if (!pid) continue;
      let c = counts.get(pid);
      if (!c) {
        c = { ownerPixels: 0, insidePixels: 0, excessPixels: 0, missingPixels: 0 };
        counts.set(pid, c);
      }
      c.ownerPixels += 1;
      owned += 1;
      if (mask[i] === 1) c.insidePixels += 1;
      else c.excessPixels += 1;
    }
    if (owned === 0) continue;
    viewsWithOwners += 1;
    // 邻近缺失掩膜：前景像素（mask=1）无归属（owners=-1），
    // 仅当半径 R 邻域内只出现一个实例的 owner 像素时才可靠归属；-2 并列深度不归属任何实例。
    const R = T.maxMissingRadiusPx;
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = y * w + x;
        if (mask[idx] !== 1 || owners[idx] !== -1) continue;
        let pid = null;
        let multi = false;
        for (let dy = -R; dy <= R && !multi; dy += 1) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -R; dx <= R; dx += 1) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const oi = owners[yy * w + xx];
            if (oi < 0 || oi >= idByIndex.length) continue;
            const nb = idByIndex[oi];
            if (!nb) continue;
            if (pid === null) pid = nb;
            else if (pid !== nb) {
              multi = true;
              break;
            }
          }
        }
        if (multi || pid === null) continue;
        const c = counts.get(pid);
        if (c) c.missingPixels += 1;
      }
    }
    for (const [pid, c] of counts) {
      const ratioExcess = c.ownerPixels > 0 ? c.excessPixels / c.ownerPixels : 0;
      const baseMissing = c.ownerPixels + c.missingPixels;
      const ratioMissing = baseMissing > 0 ? c.missingPixels / baseMissing : 0;
      const excessFlag = c.ownerPixels >= T.minOwnerPixelsPerView
        && c.excessPixels >= T.minExcessPixels
        && ratioExcess >= T.minExcessRatio;
      const missingFlag = c.ownerPixels >= T.minOwnerPixelsPerView
        && c.missingPixels >= T.minMissingPixels
        && ratioMissing >= T.minMissingRatio;
      let sil = perPart.get(pid);
      if (!sil) {
        sil = makeEmptySilhouette();
        perPart.set(pid, sil);
      }
      sil.views.push({
        photoId,
        sha256: sha,
        kind,
        direction: pose ? { az: pose.az, el: pose.el } : null,
        ownerPixels: c.ownerPixels,
        insidePixels: c.insidePixels,
        excessPixels: c.excessPixels,
        missingPixels: c.missingPixels,
        excessRatio: round4(ratioExcess),
        missingRatio: round4(ratioMissing),
        excessFlag,
        missingFlag,
      });
      sil.ownerPixels += c.ownerPixels;
      sil.insidePixels += c.insidePixels;
      sil.excessPixels += c.excessPixels;
      sil.missingPixels += c.missingPixels;
      if (ratioExcess > sil.maxExcessRatio) sil.maxExcessRatio = ratioExcess;
      if (ratioMissing > sil.maxMissingRatio) sil.maxMissingRatio = ratioMissing;
    }
  }
  for (const sil of perPart.values()) {
    const flaggedExcess = sil.views.filter((view) => view.excessFlag);
    const flaggedMissing = sil.views.filter((view) => view.missingFlag);
    sil.excessViewCount = flaggedExcess.length;
    sil.missingViewCount = flaggedMissing.length;
    sil.excessDirections = countIndependentDirections(flaggedExcess);
    sil.missingDirections = countIndependentDirections(flaggedMissing);
    sil.maxExcessRatio = round4(sil.maxExcessRatio);
    sil.maxMissingRatio = round4(sil.maxMissingRatio);
    sil.clearSizeError = flaggedExcess.some((view) => view.excessPixels >= T.clearSizeErrorMinPixels
      && view.excessRatio >= T.clearSizeErrorExcessRatio);
    if (sil.views.length > T.maxViewsPerTarget) sil.views = sil.views.slice(0, T.maxViewsPerTarget);
  }
  return { perPart, viewsWithOwners };
}

// ───────────────────────────── 候选（假设，非观测）

function candidateClassRank(cls) {
  return Object.prototype.hasOwnProperty.call(CANDIDATE_CLASS_RANK, cls) ? CANDIDATE_CLASS_RANK[cls] : 9;
}

function betterClass(a, b) {
  return candidateClassRank(b) < candidateClassRank(a) ? b : a;
}

function collectReviewCandidates(row, catalog, photoRisk, warnings, partId) {
  const current = cleanId(row?.part);
  const out = new Map();
  const list = Array.isArray(row?.candidates) ? row.candidates : [];
  for (const cand of list) {
    if (!isRecord(cand)) continue;
    const design = cleanId(cand.part);
    if (!design) continue;
    if (design === current) continue;
    if (!catalog.has(design)) {
      addIssue(warnings, 'candidate-unknown-design', `review 候选件号 ${design} 不在目录中，已忽略`, { partId });
      continue;
    }
    const prov = [];
    for (const item of Array.isArray(cand.provenance) ? cand.provenance : []) {
      if (!isRecord(item)) continue;
      if (item.comparisonOnly === true) continue;
      const source = cleanId(item.source) || cleanId(cand.class) || 'unknown';
      const photoIds = uniqueSorted((Array.isArray(item.photoIds) ? item.photoIds : []).map(cleanId).filter(Boolean));
      if (photoRisk.size > 0 && photoIds.length > 0) {
        const mapped = photoIds.map((id) => photoRisk.get(id)).filter(Boolean);
        if (mapped.length === photoIds.length && mapped.every((r) => r.overbroad)) continue;
        if (mapped.length > 0 && mapped.every((r) => r.comparisonOnly.has(design))) continue;
      }
      const viewGroupIds = uniqueSorted((Array.isArray(item.viewGroupIds) ? item.viewGroupIds : []).map(cleanId).filter(Boolean));
      prov.push({
        source,
        reason: cleanText(item.reason, 240),
        photoIds: photoIds.slice(0, T.maxPhotoIdsPerProvenance),
        viewGroupIds: viewGroupIds.slice(0, T.maxPhotoIdsPerProvenance),
        connectorScore: Number.isFinite(item.connectorScore) ? item.connectorScore : null,
        sameFamily: item.sameFamily === true,
        sizeKey: cleanText(item.sizeKey, 40),
        detail: cleanText(item.detail, 60),
      });
    }
    if (prov.length === 0) continue;
    const sources = uniqueSorted(prov.map((p) => p.source));
    const cls = cleanId(cand.class) || sources[0] || 'unknown';
    const entry = out.get(design) || { part: design, class: cls, sources: [], provenance: [] };
    entry.class = betterClass(entry.class, cls);
    for (const source of sources) if (!entry.sources.includes(source)) entry.sources.push(source);
    for (const p of prov) {
      if (entry.provenance.length >= T.maxProvenancePerCandidate) break;
      if (!entry.provenance.some((existing) => JSON.stringify(existing) === JSON.stringify(p))) entry.provenance.push(p);
    }
    out.set(design, entry);
  }
  return [...out.values()]
    .map((entry) => ({
      part: entry.part,
      class: entry.class,
      hypothesis: true,
      observed: false,
      sources: entry.sources,
      provenance: entry.provenance.slice(0, T.maxProvenancePerCandidate),
    }))
    .sort((a, b) => candidateClassRank(a.class) - candidateClassRank(b.class) || byString(a.part, b.part));
}

function connectorCacheKey(entry) {
  return `${entry.id}|${entry.size?.join('x') || ''}|${entry.height ?? ''}|${entry.kind || ''}`;
}

const CONNECTOR_PROFILE_CACHE = new Map();

/**
 * 连接器结构画像：接口类别 + 顶面凸点覆盖模式 + 底面受体覆盖模式。
 * 仅用于同族相邻候选的“同连接器”判定：满格凸点与缺凸点/特殊异形件（带齿、球头、双筒等）不可互换。
 */
function connectorProfileOf(entry) {
  if (!entry || !Array.isArray(entry.size) || !(entry.height > 0)) return null;
  const key = connectorCacheKey(entry);
  if (CONNECTOR_PROFILE_CACHE.has(key)) return CONNECTOR_PROFILE_CACHE.get(key);
  let profile = null;
  try {
    const def = { ...(isRecord(entry.raw) ? entry.raw : {}), size: entry.size, h: entry.height };
    const conns = partConnectors({ id: '__probe__', part: '__probe__', at: [0, 0, 0], rot: 0, up: '+y' }, def);
    const studs = Array.isArray(conns?.studs) ? conns.studs : [];
    const receptors = Array.isArray(conns?.receptors) ? conns.receptors : [];
    const kinds = new Set([...studs.map((c) => c?.kind), ...receptors.map((c) => c?.kind)].filter((k) => typeof k === 'string'));
    const ordinary = kinds.size > 0 && [...kinds].every((k) => ORDINARY_CONNECTORS.has(k));
    const hasAxial = [...kinds].some((k) => AXIAL_CONNECTORS.has(k));
    const hasTop = studs.some((c) => c?.kind === 'top');
    const hasReceiver = receptors.some((c) => c?.kind === 'antistud');
    let interfaceClass;
    if (!kinds.size) interfaceClass = 'none';
    else if (ordinary && hasTop && hasReceiver) interfaceClass = 'studded';
    else if (ordinary && hasReceiver && !hasTop) interfaceClass = 'plain-receiver';
    else if (ordinary && hasTop && !hasReceiver) interfaceClass = 'stud-only';
    else if (hasAxial && !hasTop && !hasReceiver) interfaceClass = 'axial-only';
    else interfaceClass = 'special';
    const area = entry.size[0] * entry.size[1];
    const studMode = studs.length === 0 ? 'none' : (studs.length >= area ? 'full' : 'partial');
    const receiverMode = receptors.length === 0 ? 'none' : (receptors.length >= area ? 'full' : 'partial');
    profile = { interfaceClass, studMode, receiverMode };
  } catch {
    profile = null;
  }
  if (CONNECTOR_PROFILE_CACHE.size >= 2048) CONNECTOR_PROFILE_CACHE.clear();
  CONNECTOR_PROFILE_CACHE.set(key, profile);
  return profile;
}

function comparableConnectorProfile(profile) {
  return Boolean(profile)
    && profile.interfaceClass !== 'special'
    && profile.interfaceClass !== 'none'
    && profile.studMode !== 'partial'
    && profile.receiverMode !== 'partial';
}

/**
 * 目录定义可信性：精选目录条目带 checked=true；LDraw 自动扩展条目只带 auto/grid 标记且未经人工核对，
 * 属于容易混入异形填充件（带齿、球头、花瓣、圆角、无中凸点变体等）的来源，不能作为“可信相邻替换”。
 * 模型专用 parts-pack 条目与测试桩既无 checked 也无 auto/grid，按原样接受以保持离线/桩行为。
 */
function isCredibleCatalogDefinition(def) {
  if (!isRecord(def)) return false;
  if (def.checked === true) return true;
  if (def.auto === true || def.grid === true) return false;
  return true;
}

function sameConnectorStructure(a, b) {
  return comparableConnectorProfile(a) && comparableConnectorProfile(b)
    && a.interfaceClass === b.interfaceClass
    && a.studMode === b.studMode
    && a.receiverMode === b.receiverMode;
}

/**
 * 明显尺寸残差时的有界相邻目录候选：同族（kind）+ 同连接器结构（接口类别、满格凸点/受体覆盖一致）
 * + 目录已核实物理尺寸（size/h），尺寸/高度差值有界、占地比在 [0.5, 2] 内，
 * 且必须通过与 A 相同的 isTrialGeometrySupported 门槛（排除特殊/未核实几何与异形填充件）。
 * 仅为假设（source=adjacent-size-catalog），不是观测证据。
 */
function adjacentCatalogAlternatives(currentPart, currentEntry, catalog, exclude, instanceRaw) {
  if (!currentEntry || !Array.isArray(currentEntry.size) || !(currentEntry.height > 0) || !currentEntry.kind) return [];
  const family = currentEntry.category ? `${currentEntry.kind}/${currentEntry.category}` : currentEntry.kind;
  const curProfile = connectorProfileOf(currentEntry);
  if (!comparableConnectorProfile(curProfile)) return [];
  const [ca, cb] = currentEntry.size;
  const ch = currentEntry.height;
  const curFoot = ca * cb;
  const pool = [];
  for (const entry of catalog.values()) {
    if (entry.id === currentPart || exclude.has(entry.id)) continue;
    if (!Array.isArray(entry.size) || !(entry.height > 0) || !entry.kind) continue;
    if (entry.kind !== currentEntry.kind || (entry.category || null) !== (currentEntry.category || null)) continue;
    const [a, b] = entry.size;
    const h = entry.height;
    if (a === ca && b === cb && h === ch) continue;
    const foot = a * b;
    const ratio = foot / curFoot;
    if (!(ratio >= T.adjacentFootprintRatioMin && ratio <= T.adjacentFootprintRatioMax)) continue;
    if (Math.max(Math.abs(a - ca), Math.abs(b - cb)) > T.adjacentMaxDimDeltaStuds) continue;
    if (Math.abs(h - ch) > T.adjacentMaxHeightDeltaPlates) continue;
    pool.push({ entry, delta: Math.abs(foot - curFoot) * 10 + Math.abs(h - ch), a, b, h });
  }
  pool.sort((x, y) => x.delta - y.delta
    || Math.abs(x.h - ch) - Math.abs(y.h - ch)
    || byString(x.entry.id, y.entry.id));
  const out = [];
  for (const item of pool.slice(0, T.adjacentCandidatePool)) {
    if (out.length >= T.adjacentMaxCandidates) break;
    if (!sameConnectorStructure(curProfile, connectorProfileOf(item.entry))) continue;
    const rawDef = isRecord(item.entry.raw) ? item.entry.raw : {};
    if (rawDef.occupies === false || rawDef.offGrid === true) continue;
    if (!isCredibleCatalogDefinition(rawDef)) continue;
    const probe = { ...(isRecord(instanceRaw) ? instanceRaw : {}), part: item.entry.id };
    if (!isTrialGeometrySupported(probe, rawDef)) continue;
    out.push({
      part: item.entry.id,
      class: 'adjacent-size-catalog',
      hypothesis: true,
      observed: false,
      sources: ['adjacent-size-catalog'],
      provenance: [{
        source: 'adjacent-size-catalog',
        reason: `明显尺寸残差下的同族(${family})同连接器结构(${curProfile.interfaceClass}/${curProfile.studMode}/${curProfile.receiverMode})相邻目录候选：${ca}x${cb}x${ch} → ${item.a}x${item.b}x${item.h}；已通过目录可信性与 A 的试换几何门槛，仍是假设，不是证据`,
        photoIds: [],
        viewGroupIds: [],
        connectorScore: null,
        sameFamily: true,
        sizeKey: `${item.a}x${item.b}h${item.h}`,
        detail: null,
      }],
    });
  }
  return out;
}
function mergeCandidateEntries(groups) {
  const order = [];
  const byPart = new Map();
  for (const group of groups) {
    for (const entry of group) {
      if (!isRecord(entry) || typeof entry.part !== 'string') continue;
      let cur = byPart.get(entry.part);
      if (!cur) {
        cur = {
          part: entry.part,
          class: entry.class,
          hypothesis: true,
          observed: false,
          sources: [],
          provenance: [],
        };
        byPart.set(entry.part, cur);
        order.push(cur);
      }
      cur.class = betterClass(cur.class, entry.class);
      for (const source of Array.isArray(entry.sources) ? entry.sources : []) {
        if (!cur.sources.includes(source)) cur.sources.push(source);
      }
      for (const prov of Array.isArray(entry.provenance) ? entry.provenance : []) {
        if (cur.provenance.length >= T.maxProvenancePerCandidate) break;
        if (!cur.provenance.some((existing) => JSON.stringify(existing) === JSON.stringify(prov))) cur.provenance.push(prov);
      }
    }
  }
  return order;
}

// ───────────────────────────── planCorrections

/**
 * @param {object} model
 * @param {object|Array} catalog
 * @param {{review:object, locations:object, contexts?:Array, partId?:string, alternatives?:string[]}} options
 */
export function planCorrections(model, catalog, options = {}) {
  const errors = [];
  const warnings = [];
  const opts = isRecord(options) ? options : {};
  if (!isRecord(options)) addIssue(errors, 'options-invalid', 'options 必须是对象');
  const modelParts = normalizeModel(model, errors);
  if (!isRecord(catalog) && !Array.isArray(catalog)) addIssue(errors, 'catalog-invalid', 'catalog 必须是对象或数组');
  const catalogInfo = normalizeCatalog(catalog);
  if (isRecord(catalog) || Array.isArray(catalog)) {
    if (catalogInfo.size === 0) addIssue(errors, 'catalog-empty', '目录里没有可识别的零件号');
  }

  const explicitPartId = opts.partId === undefined || opts.partId === null ? null : cleanId(opts.partId);
  if (opts.partId !== undefined && opts.partId !== null && !explicitPartId) {
    addIssue(errors, 'part-id-invalid', 'partId 必须是非空字符串');
  }
  const rawAlternatives = opts.alternatives === undefined ? [] : opts.alternatives;
  if (!Array.isArray(rawAlternatives)) addIssue(errors, 'alternatives-invalid', 'alternatives 必须是字符串数组');
  const alternatives = [];
  for (const alt of Array.isArray(rawAlternatives) ? rawAlternatives : []) {
    const id = cleanId(alt);
    if (!id) {
      addIssue(errors, 'alternatives-invalid', 'alternatives 含空或非法件号');
      continue;
    }
    if (!alternatives.includes(id)) alternatives.push(id);
  }
  if (alternatives.length > 0 && !explicitPartId) {
    addIssue(errors, 'alternatives-require-part-id', 'alternatives 需要同时显式指定 partId');
  }
  if (explicitPartId && modelParts.size > 0 && !modelParts.has(explicitPartId)) {
    addIssue(errors, 'part-id-unknown', `partId 不是模型中的零件实例：${explicitPartId}`, { partId: explicitPartId });
  }
  for (const alt of alternatives) {
    if (!catalogInfo.has(alt)) addIssue(errors, 'alternative-unknown', `alternatives 含目录中不存在的件号：${alt}`);
  }

  const reviewByPart = normalizeReview(opts.review, modelParts, errors);
  const photoRisk = extractPhotoRisk(opts.review);
  const locationsByPart = normalizeLocations(opts.locations, modelParts, errors);
  const { contexts: uniqueContexts, meta: contextMeta } = normalizeContexts(opts.contexts, errors, warnings);

  const emptyResult = (allErrors, allWarnings) => ({
    ok: allErrors.length === 0,
    errors: allErrors,
    warnings: allWarnings,
    stats: {
      parts: modelParts.size,
      targets: 0,
      selected: 0,
      excluded: { locked: 0, unobserved: 0, untrusted: 0, noSignal: 0 },
      requests: 0,
      candidatesRequested: 0,
      candidatesTruncated: 0,
      selectionTypes: {},
      explicit: { partId: explicitPartId, alternatives: alternatives.length },
      contexts: { ...contextMeta },
      silhouette: { views: contextMeta.unique, viewsWithOwners: 0, partsWithOwners: 0, partsWithExcess: 0, partsWithMissing: 0 },
      thresholds: { ...T },
      identityAccepted: false,
    },
    targets: [],
    requests: [],
    limitations: [...LIMITATIONS],
    identityAccepted: false,
  });

  if (errors.length > 0) {
    return emptyResult(finalizeIssues(errors), finalizeIssues(warnings));
  }

  const { perPart: silhouetteByPart, viewsWithOwners } = computeSilhouette(uniqueContexts, modelParts);
  const modelLocks = collectModelLocks(model, modelParts);

  let truncatedCandidates = 0;
  const truncatedParts = new Set();

  const buildEntry = (partId) => {
    let localTruncated = 0;
    const modelPart = modelParts.get(partId);
    const reviewRow = reviewByPart.get(partId) || {};
    const locRow = locationsByPart.get(partId) || {};
    const sil = silhouetteByPart.get(partId) || makeEmptySilhouette();
    const reviewStatus = typeof reviewRow.status === 'string' && reviewRow.status.trim() ? reviewRow.status.trim() : null;
    const effectiveStatus = modelPart.status !== 'missing' ? modelPart.status : (reviewStatus || modelPart.status);

    const lockReasons = new Set();
    for (const reason of modelLocks.get(partId) || []) lockReasons.add(reason);
    const reviewLocked = reviewRow.effectiveLocked === true || reviewRow.locked === true
      || reviewRow.protected === true || reviewRow.confirmedLock === true;
    if (reviewLocked) lockReasons.add(cleanText(reviewRow.lockReason, 160) || 'review 标记 effectiveLocked/受保护');
    if (locRow.inputLocked === true) lockReasons.add('locations 输入 inputLocked');
    const lockList = [...lockReasons].sort(byString);
    const locked = lockList.length > 0;

    const observations = Array.isArray(locRow.observations) ? locRow.observations : [];
    const usableObs = observations.filter((obs) => obs.usable === true && Number.isInteger(obs.ownerPixels) && obs.ownerPixels > 0);
    const blockedObs = observations.length - usableObs.length;
    const lowCoverageObs = usableObs.filter((obs) => typeof obs.coverage === 'number' && obs.coverage < T.lowCoverageThreshold);
    const ev = isRecord(locRow.evidence) ? locRow.evidence : {};
    const colorVerdict = typeof locRow.colorVerdict === 'string' ? locRow.colorVerdict : 'unknown';
    const locIndependentViews = intOrZero(locRow.independentViews);
    const colorMismatch = colorVerdict === 'mismatch';
    const colorConflict = colorVerdict === 'conflict' || intOrZero(ev.conflictGroups) > 0;
    const singleViewColorMismatch = colorVerdict === 'unknown'
      && intOrZero(ev.mismatchGroups) === 1 && intOrZero(ev.consistentGroups) === 0;

    const conflictReasons = Array.isArray(reviewRow.conflictReasons) ? reviewRow.conflictReasons.filter(isRecord) : [];
    const conflictCodes = uniqueSorted(conflictReasons.map((reason) => cleanId(reason.code)).filter(Boolean));
    const regionConflictCount = conflictReasons.filter((reason) => reason.kind === 'explicit-region' || reason.code === 'region-contradiction').length;
    const regionConflict = regionConflictCount > 0;
    const unknownRegion = conflictCodes.includes('unknown-region');

    const reviewUsable = intOrZero(reviewRow.visibleEvidence?.usableViewCount);
    const reviewIndependent = intOrZero(reviewRow.visibleEvidence?.independentViewCount);
    const linkedPhotoCount = Array.isArray(reviewRow.linkedPhotoIds) ? reviewRow.linkedPhotoIds.length : 0;
    const observed = reviewUsable > 0 || usableObs.length > 0 || sil.ownerPixels > 0;
    const anyEvidence = observed || linkedPhotoCount > 0 || observations.length > 0 || conflictReasons.length > 0
      || reviewIndependent > 0 || intOrZero(ev.observations) > 0 || intOrZero(locRow.independentViews) > 0;
    const untrusted = !observed && anyEvidence;
    const unobserved = !observed && !anyEvidence;

    const flaggedExcessViews = sil.views.filter((view) => view.excessFlag === true);
    const flaggedMissingViews = sil.views.filter((view) => view.missingFlag === true);
    const hasExcess = flaggedExcessViews.length > 0;
    const hasMissing = flaggedMissingViews.length > 0;
    const statusUncertain = effectiveStatus === 'uncertain' || reviewStatus === 'uncertain';

    // ── 候选收集（显式 alternatives → review 候选 → 相邻目录候选）
    const excludeCandidates = new Set();
    for (const entry of reviewRow.candidates && Array.isArray(reviewRow.candidates) ? reviewRow.candidates : []) {
      if (isRecord(entry) && cleanId(entry.part)) excludeCandidates.add(cleanId(entry.part));
    }
    const explicitAlts = [];
    if (explicitPartId === partId) {
      for (const alt of alternatives.slice(0, T.maxCandidatesPerRequest)) {
        if (alt === modelPart.part) {
          addIssue(warnings, 'alternative-equals-current', `alternatives 指定了当前件号 ${alt}，已忽略`, { partId });
          continue;
        }
        explicitAlts.push({
          part: alt,
          class: 'explicit-alternative',
          hypothesis: true,
          observed: false,
          sources: ['explicit-alternative'],
          provenance: [{
            source: 'explicit-alternative',
            reason: '用户显式指定的候选件号：只作物理测试候选，不是证据，也不代表已确认',
            photoIds: [],
            viewGroupIds: [],
            connectorScore: null,
            sameFamily: null,
            sizeKey: null,
            detail: null,
          }],
        });
      }
      const overflow = Math.max(0, alternatives.length - T.maxCandidatesPerRequest);
      if (overflow > 0) {
        truncatedCandidates += overflow;
        localTruncated += overflow;
        truncatedParts.add(partId);
      }
    }
    const reviewCandidates = collectReviewCandidates(reviewRow, catalogInfo, photoRisk, warnings, partId);
    const adjacentCandidates = sil.clearSizeError
      ? adjacentCatalogAlternatives(modelPart.part, catalogInfo.get(modelPart.part), catalogInfo, excludeCandidates, modelPart.raw)
      : [];
    const candidates = mergeCandidateEntries([explicitAlts, reviewCandidates, adjacentCandidates]);

    const signals = [];
    const pushSignal = (code, msg) => signals.push({ code, msg });
    if (locked) pushSignal('locked', `已锁定/受保护：${lockList.join('；')}`);
    if (unobserved) pushSignal('unobserved', '未观察到该零件：没有可用的 owner 像素、定位观察或独立视角');
    if (untrusted) pushSignal('untrusted-evidence', '仅有不可用/context/ambiguous/overbroad 证据，不可信');
    if (hasExcess) {
      pushSignal('silhouette-excess', `局部轮廓残差：${flaggedExcessViews.length} 个已登记唯一视角中，模型投影 owner 像素落在照片前景掩膜之外（最大占比 ${round4(sil.maxExcessRatio * 100)}%，合计 ${sil.excessPixels} 像素）——与颜色是否一致无关`);
    }
    if (hasMissing) {
      pushSignal('silhouette-missing', `邻近缺失掩膜：${flaggedMissingViews.length} 个视角中半径 ≤ ${T.maxMissingRadiusPx}px 可归属本件的前景像素未被模型覆盖（合计 ${sil.missingPixels} 像素）`);
    }
    if (regionConflict) pushSignal('region-conflict', `review 存在局部显式区域矛盾（explicit-region × ${regionConflictCount}）`);
    if (unknownRegion) pushSignal('unknown-region', 'review 局部 appearance 主动弃权（unknown-region），不能据此推断身份');
    if (colorMismatch) pushSignal('color-mismatch', `定位阶段跨视角颜色不一致（colorVerdict=mismatch，独立视角 ${locIndependentViews}）`);
    if (singleViewColorMismatch) pushSignal('single-view-color-mismatch', '仅 1 个独立视角颜色不匹配，尚未形成跨视角印证');
    if (colorConflict) pushSignal('color-conflict', `定位阶段颜色证据互相冲突（colorVerdict=${colorVerdict}，conflictGroups=${intOrZero(ev.conflictGroups)}）；不等于几何错误`);
    if (lowCoverageObs.length > 0) {
      pushSignal('low-coverage', `低覆盖：${lowCoverageObs.length} 个可用观察 coverage < ${T.lowCoverageThreshold}（可能被遮挡），与颜色冲突不同`);
    }
    if (reviewCandidates.length > 0) pushSignal('alternate-design', `review 给出 ${reviewCandidates.length} 个候选件号（假设，非观测）：${reviewCandidates.slice(0, 6).map((c) => c.part).join('、')}`);
    if (adjacentCandidates.length > 0) pushSignal('adjacent-size-catalog', `明显尺寸残差，补充 ${adjacentCandidates.length} 个相邻目录候选（假设，非观测）`);
    if (statusUncertain) pushSignal('status-uncertain', '模型 status=uncertain');

    const hasCredibleCandidate = reviewCandidates.some((cand) => cand.class !== 'geometric-only');
    let selectionType = null;
    if (!locked && observed) {
      if (explicitPartId === partId) selectionType = 'explicit';
      else if (hasExcess) selectionType = 'silhouette';
      else if (regionConflict) selectionType = 'conflict';
      else if (hasMissing) selectionType = 'silhouette-missing';
      else if (colorMismatch) selectionType = 'color-mismatch';
      else if (hasCredibleCandidate) selectionType = 'candidate';
      else if (colorConflict || unknownRegion || statusUncertain) selectionType = 'uncertain';
    }

    let excluded = null;
    if (!selectionType) {
      if (locked) excluded = { code: 'locked', msg: '已锁定/受保护，不请求试换' };
      else if (unobserved) excluded = { code: 'unobserved', msg: '不可见/无可用证据，不请求试换' };
      else if (untrusted) excluded = { code: 'untrusted-evidence', msg: '仅有不可信证据（context/ambiguous/overbroad/unusable），不请求试换' };
      else excluded = { code: 'no-signal', msg: '未发现局部轮廓残差、冲突或可信候选信号，不请求试换' };
    }

    const reasons = [];
    if (locked) reasons.push(`锁定/受保护（不请求试换，即使显式指定）原因：${lockList.join('；')}`);
    for (const signal of signals) {
      if (['locked', 'unobserved', 'untrusted-evidence'].includes(signal.code)) continue;
      reasons.push(signal.msg);
    }
    if (selectionType === 'explicit') reasons.push('显式 partId 指定：在可见且未锁定时允许测试该目标（健康与否均可）');
    if (selectionType === 'silhouette' && candidates.length === 0) reasons.push('无替代件号候选：仅对原设计尝试姿态/位置变体');
    if (candidates.length > 0) reasons.push(`候选件号（假设，非观测）：${candidates.slice(0, T.maxReviewCandidatesPerTarget).map((c) => `${c.part}[${c.class}]`).join('、')}`);
    if (excluded) reasons.push(`未选中：${excluded.msg}`);

    const target = {
      partId,
      part: modelPart.part,
      status: effectiveStatus,
      locked,
      lockReasons: lockList,
      selected: false,
      selectionType: null,
      reasons,
      guidance: '',
      signals,
      silhouette: {
        views: sil.views,
        ownerPixels: sil.ownerPixels,
        insidePixels: sil.insidePixels,
        excessPixels: sil.excessPixels,
        missingPixels: sil.missingPixels,
        excessViewCount: sil.excessViewCount,
        missingViewCount: sil.missingViewCount,
        excessDirections: sil.excessDirections,
        missingDirections: sil.missingDirections,
        maxExcessRatio: sil.maxExcessRatio,
        maxMissingRatio: sil.maxMissingRatio,
        clearSizeError: sil.clearSizeError,
      },
      location: {
        found: locationsByPart.has(partId),
        status: typeof locRow.status === 'string' ? locRow.status : null,
        colorVerdict,
        independentViews: locIndependentViews,
        inputLocked: locRow.inputLocked === true,
        usableObservations: usableObs.length,
        blockedObservations: blockedObs,
        mismatchGroups: intOrZero(ev.mismatchGroups),
        consistentGroups: intOrZero(ev.consistentGroups),
        conflictGroups: intOrZero(ev.conflictGroups),
        unknownGroups: intOrZero(ev.unknownGroups),
        colorMismatch,
        colorConflict,
        singleViewColorMismatch,
        lowCoverageObservations: lowCoverageObs.length,
        observations: observations
          .slice()
          .sort((a, b) => byString(String(a.photoId || ''), String(b.photoId || '')))
          .slice(0, T.maxObservationsPerTarget)
          .map((obs) => ({
            photoId: cleanId(obs.photoId),
            sha256: typeof obs.sha256 === 'string' && HEX64.test(obs.sha256) ? obs.sha256.toLowerCase() : null,
            usable: obs.usable === true,
            ownerPixels: intOrZero(obs.ownerPixels),
            coverage: finiteOrNull(obs.coverage),
            colorVerdict: typeof obs.colorVerdict === 'string' ? obs.colorVerdict : 'unknown',
            blockers: (Array.isArray(obs.blockers) ? obs.blockers : []).map(cleanId).filter(Boolean).slice(0, 4),
          })),
      },
      review: {
        status: typeof reviewRow.status === 'string' ? reviewRow.status : null,
        usableViewCount: reviewUsable,
        independentViewCount: reviewIndependent,
        visibleStatus: typeof reviewRow.visibleEvidence?.status === 'string' ? reviewRow.visibleEvidence.status : null,
        evidenceKind: typeof reviewRow.visibleEvidence?.evidenceKind === 'string' ? reviewRow.visibleEvidence.evidenceKind : null,
        conflictCodes,
        regionConflictCount,
        linkedPhotoCount,
        photoIds: uniqueSorted((Array.isArray(reviewRow.visibleEvidence?.photoIds) ? reviewRow.visibleEvidence.photoIds : []).map(cleanId).filter(Boolean)).slice(0, 8),
      },
      candidatesCount: candidates.length,
      candidatesTruncated: Math.max(0, candidates.length - T.maxReviewCandidatesPerTarget) + localTruncated,
      candidates: candidates.slice(0, T.maxReviewCandidatesPerTarget),
      excluded,
    };

    const meta = {
      flaggedExcess: hasExcess,
      flaggedMissing: hasMissing,
      colorIssue: colorMismatch || colorConflict || singleViewColorMismatch,
      lowCoverage: lowCoverageObs.length > 0,
      candidateOnly: selectionType === 'candidate',
      regionConflictCount,
      uncertainRank: (colorConflict ? 2 : 0) + (unknownRegion ? 2 : 0) + (statusUncertain ? 1 : 0),
    };

    return { target, meta, candidates, selectionType };
  };

  const allIds = [...modelParts.keys()].sort(byString);
  const scopedIds = explicitPartId ? (modelParts.has(explicitPartId) ? [explicitPartId] : []) : allIds;
  const entries = scopedIds.map((partId) => {
    const entry = buildEntry(partId);
    entry.partId = partId;
    return entry;
  });

  const comparators = {
    silhouette: (a, b) => (b.target.silhouette.excessDirections - a.target.silhouette.excessDirections)
      || (b.target.silhouette.excessPixels - a.target.silhouette.excessPixels)
      || (b.target.silhouette.maxExcessRatio - a.target.silhouette.maxExcessRatio)
      || byString(a.partId, b.partId),
    conflict: (a, b) => (b.meta.regionConflictCount - a.meta.regionConflictCount) || byString(a.partId, b.partId),
    'silhouette-missing': (a, b) => (b.target.silhouette.missingDirections - a.target.silhouette.missingDirections)
      || (b.target.silhouette.missingPixels - a.target.silhouette.missingPixels)
      || byString(a.partId, b.partId),
    'color-mismatch': (a, b) => (b.target.location.independentViews - a.target.location.independentViews) || byString(a.partId, b.partId),
    candidate: (a, b) => (b.candidates.length - a.candidates.length) || byString(a.partId, b.partId),
    uncertain: (a, b) => (b.meta.uncertainRank - a.meta.uncertainRank) || byString(a.partId, b.partId),
    explicit: (a, b) => byString(a.partId, b.partId),
  };

  const queues = new Map(SELECTION_TYPES.map((type) => [type, []]));
  for (const entry of entries) {
    if (entry.selectionType) queues.get(entry.selectionType).push(entry);
  }
  for (const type of SELECTION_TYPES) queues.get(type).sort(comparators[type]);

  const ordered = [];
  if (explicitPartId) {
    const queue = queues.get('explicit');
    if (queue.length) ordered.push(queue.shift());
  } else {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const type of SELECTION_TYPES) {
        const queue = queues.get(type);
        if (queue.length) {
          ordered.push(queue.shift());
          progressed = true;
        }
      }
    }
  }

  const requests = [];
  for (const entry of ordered) {
    const target = entry.target;
    target.selected = true;
    target.selectionType = entry.selectionType;
    target.excluded = null;
    const orderedCandidates = entry.candidates.map((cand) => cand.part);
    const dropped = Math.max(0, orderedCandidates.length - T.maxCandidatesPerRequest);
    if (dropped > 0) {
      truncatedCandidates += dropped;
      truncatedParts.add(entry.partId);
      target.candidatesTruncated += dropped;
      target.reasons.push(`请求候选超过上限 ${T.maxCandidatesPerRequest}，截断 ${dropped} 个（按优先级保留）`);
    }
    requests.push({ partId: entry.partId, candidates: orderedCandidates.slice(0, T.maxCandidatesPerRequest) });
  }
  if (truncatedParts.size > 0) {
    addIssue(warnings, 'candidates-truncated', `部分目标的候选件号超过每请求上限 ${T.maxCandidatesPerRequest}，共截断 ${truncatedCandidates} 个（保留高优先级候选，未按质量排序）`);
  }

  const guidanceFor = (entry) => {
    const { target, meta } = entry;
    if (target.locked) return '已锁定/受保护：保持现状；如需测试先由人工显式解锁。';
    if (target.excluded?.code === 'unobserved') return '缺证：先补拍只含该件的 isolated 近景并显式链接，或补拍整模独立视角。';
    if (target.excluded?.code === 'untrusted-evidence') return '现有链接不可用（context/ambiguous/overbroad/stale）：改拍 isolated 单件近景或独立整模视角。';
    if (target.excluded?.code === 'no-signal') return '未见局部轮廓/冲突/候选信号：无需补拍，保持现状。';
    const tips = [];
    if (meta.flaggedExcess) tips.push('从与现有视角夹角 ≥ 20° 的另外两个方向补拍独立整模照片，确认轮廓与位置/尺寸');
    if (meta.flaggedMissing) tips.push('补拍能显示该件被遮挡一侧的独立视角，确认缺失轮廓');
    if (meta.colorIssue) tips.push('颜色异常不等于几何错误：先核对光照/白平衡与实物颜色，再按候选件号比对');
    if (meta.lowCoverage) tips.push('当前观察覆盖偏低，补拍无遮挡视角后再判断');
    if (meta.candidateOnly) tips.push('按候选件号逐项人工比对接口与尺寸，勿把假设当观测');
    if (target.selectionType === 'explicit') tips.push('显式指定目标：优先按候选件号与原设计姿态做物理比对，结果交人工复核');
    if (tips.length === 0) tips.push('人工复核相关原图后再决定是否继续');
    return `${tips.join('；')}。`;
  };

  for (const entry of entries) {
    entry.target.guidance = guidanceFor(entry);
  }

  const targets = entries.map((entry) => entry.target).sort((a, b) => byString(a.partId, b.partId));

  const excludedCounts = { locked: 0, unobserved: 0, untrusted: 0, noSignal: 0 };
  for (const target of targets) {
    if (target.selected) continue;
    const code = target.excluded?.code;
    if (code === 'locked') excludedCounts.locked += 1;
    else if (code === 'unobserved') excludedCounts.unobserved += 1;
    else if (code === 'untrusted-evidence') excludedCounts.untrusted += 1;
    else excludedCounts.noSignal += 1;
  }
  const selectionTypes = {};
  for (const type of SELECTION_TYPES) {
    const count = entries.filter((entry) => entry.target.selected && entry.target.selectionType === type).length;
    if (count > 0) selectionTypes[type] = count;
  }
  const silValues = [...silhouetteByPart.values()];
  const stats = {
    parts: modelParts.size,
    targets: targets.length,
    selected: requests.length,
    excluded: excludedCounts,
    requests: requests.length,
    candidatesRequested: requests.reduce((sum, req) => sum + req.candidates.length, 0),
    candidatesTruncated: truncatedCandidates,
    selectionTypes,
    explicit: { partId: explicitPartId, alternatives: alternatives.length },
    contexts: { ...contextMeta },
    silhouette: {
      views: contextMeta.unique,
      viewsWithOwners,
      partsWithOwners: silValues.length,
      partsWithExcess: silValues.filter((sil) => sil.excessViewCount > 0).length,
      partsWithMissing: silValues.filter((sil) => sil.missingViewCount > 0).length,
    },
    thresholds: { ...T },
    identityAccepted: false,
  };

  const allErrors = finalizeIssues(errors);
  const allWarnings = finalizeIssues(warnings);
  return {
    ok: allErrors.length === 0,
    errors: allErrors,
    warnings: allWarnings,
    stats,
    targets,
    requests,
    limitations: [...LIMITATIONS],
    identityAccepted: false,
  };
}

// ───────────────────────────── rankCorrections

function validatePlan(plan, errors) {
  if (!isRecord(plan)) {
    addIssue(errors, 'plan-invalid', 'plan 必须是对象');
    return null;
  }
  if (plan.ok !== true) addIssue(errors, 'plan-not-ok', 'plan.ok 不是 true，拒绝在其上排名');
  if (Array.isArray(plan.errors) && plan.errors.length > 0) {
    addIssue(errors, 'plan-has-errors', `plan.errors 非空（${plan.errors.length} 条），拒绝在其上排名`);
  }
  if (!Array.isArray(plan.targets)) {
    addIssue(errors, 'plan-invalid', 'plan.targets 必须是数组');
    return null;
  }
  const targets = new Map();
  for (const target of plan.targets) {
    if (!isRecord(target)) {
      addIssue(errors, 'plan-target-invalid', 'plan.targets 含非对象行');
      continue;
    }
    const partId = cleanId(target.partId);
    if (!partId) {
      addIssue(errors, 'plan-target-invalid', 'plan.targets 行缺少有效 partId');
      continue;
    }
    if (targets.has(partId)) {
      addIssue(errors, 'plan-target-duplicate', `plan.targets 中 partId 重复：${partId}`, { partId });
      continue;
    }
    if (typeof target.locked !== 'boolean' || typeof target.selected !== 'boolean') {
      addIssue(errors, 'plan-target-invalid', `plan target ${partId} 缺少布尔 locked/selected`, { partId });
      continue;
    }
    targets.set(partId, target);
  }
  if (!Array.isArray(plan.requests)) {
    addIssue(errors, 'plan-invalid', 'plan.requests 必须是数组');
    return { targets: null, requests: new Map() };
  }
  const requests = new Map();
  for (const request of plan.requests) {
    if (!isRecord(request)) {
      addIssue(errors, 'plan-request-invalid', 'plan.requests 含非对象行');
      continue;
    }
    const partId = cleanId(request.partId);
    if (!partId) {
      addIssue(errors, 'plan-request-invalid', 'plan.requests 行缺少有效 partId');
      continue;
    }
    if (requests.has(partId)) {
      addIssue(errors, 'plan-request-duplicate', `plan.requests 中 partId 重复：${partId}`, { partId });
      continue;
    }
    if (!Array.isArray(request.candidates) || request.candidates.some((c) => !cleanId(c))) {
      addIssue(errors, 'plan-request-invalid', `plan request ${partId} 的 candidates 必须是件号字符串数组`, { partId });
      continue;
    }
    const seen = new Set();
    for (const raw of request.candidates) {
      const design = cleanId(raw);
      if (seen.has(design)) {
        addIssue(errors, 'plan-request-candidate-duplicate', `plan request ${partId} 的 candidates 重复：${design}`, { partId });
        break;
      }
      seen.add(design);
      const target = targets.get(partId);
      if (target && cleanId(target.part) && cleanId(target.part) === design) {
        addIssue(errors, 'plan-request-candidate-current', `plan request ${partId} 的 candidates 含当前件号 ${design}`, { partId });
        break;
      }
    }
    if (request.candidates.length > RT.maxRequestCandidates) {
      addIssue(errors, 'plan-request-candidates-overflow', `plan request ${partId} 的 candidates 超过上限 ${RT.maxRequestCandidates}`, { partId });
    }
    requests.set(partId, { partId, candidates: request.candidates.map(cleanId) });
  }
  for (const [partId, target] of targets) {
    const request = requests.get(partId);
    if (target.locked && target.selected) {
      addIssue(errors, 'plan-target-invalid', `已锁定目标 ${partId} 不能 selected=true`, { partId });
    }
    if (target.selected && !request) {
      addIssue(errors, 'plan-request-missing', `已选目标 ${partId} 缺少对应的 plan request`, { partId });
    }
    if (!target.selected && request) {
      addIssue(errors, 'plan-request-unselected', `未选目标 ${partId} 却有 plan request`, { partId });
    }
  }
  for (const partId of requests.keys()) {
    if (!targets.has(partId)) addIssue(errors, 'plan-request-unknown', `plan request 引用了不存在的目标 ${partId}`, { partId });
  }
  return { targets, requests };
}

function validatePhysical(physical, planInfo, errors, warnings) {
  if (!isRecord(physical)) {
    addIssue(errors, 'physical-invalid', 'physical 必须是对象');
    return null;
  }
  if (physical.ok !== true) addIssue(errors, 'physical-not-ok', 'physical.ok 不是 true，拒绝排名');
  if (Array.isArray(physical.errors) && physical.errors.length > 0) {
    addIssue(errors, 'physical-has-errors', `physical.errors 非空（${physical.errors.length} 条），拒绝排名`);
  }
  if (!Array.isArray(physical.trials)) {
    addIssue(errors, 'physical-invalid', 'physical.trials 必须是数组');
    return null;
  }
  const trials = new Map();
  for (const trial of physical.trials) {
    if (!isRecord(trial)) {
      addIssue(errors, 'trial-invalid', 'physical.trials 含非对象行');
      continue;
    }
    const trialId = cleanId(trial.trialId);
    const partId = cleanId(trial.partId);
    if (!trialId) {
      addIssue(errors, 'trial-invalid', 'trial 缺少有效 trialId');
      continue;
    }
    if (!partId) {
      addIssue(errors, 'trial-invalid', `trial ${trialId} 缺少有效 partId`, { trialId });
      continue;
    }
    if (trials.has(trialId)) {
      addIssue(errors, 'trial-duplicate-id', `physical.trials 中 trialId 重复：${trialId}`, { trialId, partId });
      continue;
    }
    if (!TRIAL_KINDS.has(trial.kind)) {
      addIssue(errors, 'trial-kind-invalid', `trial ${trialId} 的 kind 非法：${String(trial.kind)}`, { trialId, partId });
      continue;
    }
    if (!TRIAL_STATUSES.has(trial.status)) {
      addIssue(errors, 'trial-status-invalid', `trial ${trialId} 的 status 非法：${String(trial.status)}`, { trialId, partId });
      continue;
    }
    if (!planInfo?.targets || !planInfo.targets.has(partId)) {
      addIssue(errors, 'trial-part-unknown', `trial ${trialId} 引用了 plan 中不存在的 partId：${partId}`, { partId, trialId });
      continue;
    }
    if (!planInfo.targets.get(partId).selected) {
      addIssue(errors, 'trial-unrequested', `trial ${trialId} 针对未请求（未选中）的实例 ${partId}`, { partId, trialId });
      continue;
    }
    if (trial.identityAccepted === true) {
      addIssue(warnings, 'identity-claim-ignored', `trial ${trialId} 声称 identityAccepted=true，已忽略；身份从不自动确认`, { partId, trialId });
    }
    trials.set(trialId, trial);
  }
  // A 的 stats.evaluated 表示实际执行了完整试算的唯一试换数；未执行/弃权的 unverified 行可能出现在
  // trials 里但不计入 evaluated（与既有 trial-substitutions 口径一致）。
  let evaluated = trials.size;
  let truncated = false;
  if (physical.stats !== undefined && !isRecord(physical.stats)) {
    addIssue(errors, 'physical-stats-invalid', 'physical.stats 必须是对象');
  } else if (isRecord(physical.stats)) {
    if (physical.stats.evaluated !== undefined) {
      if (!(Number.isInteger(physical.stats.evaluated) && physical.stats.evaluated >= 0)) {
        addIssue(errors, 'physical-stats-invalid', 'physical.stats.evaluated 必须是非负整数');
      } else {
        evaluated = physical.stats.evaluated;
        if (evaluated > trials.size) {
          addIssue(errors, 'physical-count-mismatch', `physical.stats.evaluated=${evaluated} 大于 trials 行数 ${trials.size}`);
        }
        if (evaluated === 0 && [...trials.values()].some((trial) => trial.status === 'feasible')) {
          addIssue(errors, 'physical-count-mismatch', 'physical.stats.evaluated=0（零预算）却存在 feasible 试换；不得从零预算得出通过结论');
        }
      }
    }
    truncated = Number.isInteger(physical.stats.truncated) ? physical.stats.truncated > 0 : physical.stats.truncated === true;
  }
  const zeroBudget = evaluated === 0 || trials.size === 0;
  return { trials, evaluated, truncated, zeroBudget };
}

function validateComparisonViews(views, trialId, partId, errors) {
  if (!Array.isArray(views)) {
    addIssue(errors, 'comparison-views-invalid', `comparison ${trialId} 的 views 必须是数组`, { trialId, partId });
    return null;
  }
  const out = [];
  let grouped = false;
  for (const view of views) {
    if (!isRecord(view)) {
      addIssue(errors, 'comparison-view-invalid', `comparison ${trialId} 的 views 含非对象行`, { trialId, partId });
      return null;
    }
    const photoId = cleanId(view.photoId);
    const sha256 = typeof view.sha256 === 'string' && HEX64.test(view.sha256) ? view.sha256.toLowerCase() : null;
    if (!photoId || !sha256 || !VIEW_VERDICTS.has(view.verdict)
      || !(Number.isInteger(view.beforeError) && view.beforeError >= 0)
      || !(Number.isInteger(view.afterError) && view.afterError >= 0)
      || !(Number.isInteger(view.gainedPixels) && view.gainedPixels >= 0)
      || !(Number.isInteger(view.lostPixels) && view.lostPixels >= 0)) {
      addIssue(errors, 'comparison-view-invalid', `comparison ${trialId} 的 view 字段非法`, { trialId, partId, photoId: photoId || undefined });
      return null;
    }
    // Phase 36 B 的 cleanViews 始终带 independenceGroup（可用行是整数组号，不可用行为 null）；
    // 旧的无分组桩不含该字段，此时走原始计数回退校验。
    let independenceGroup = null;
    if (Object.prototype.hasOwnProperty.call(view, 'independenceGroup')) {
      grouped = true;
      const raw = view.independenceGroup;
      if (raw !== null && raw !== undefined) {
        if (!(Number.isInteger(raw) && raw >= 0)) {
          addIssue(errors, 'comparison-view-invalid', `comparison ${trialId} 的 independenceGroup 非法`, { trialId, partId, photoId });
          return null;
        }
        independenceGroup = raw;
      }
    }
    let pose = null;
    if (view.pose !== undefined && view.pose !== null) {
      if (!isRecord(view.pose) || !Number.isFinite(view.pose.az) || !Number.isFinite(view.pose.el)) {
        addIssue(errors, 'comparison-view-invalid', `comparison ${trialId} 的 view pose 非法`, { trialId, partId, photoId });
        return null;
      }
      pose = { az: view.pose.az, el: view.pose.el };
    }
    out.push({
      photoId,
      sha256,
      verdict: view.verdict,
      beforeError: view.beforeError,
      afterError: view.afterError,
      gainedPixels: view.gainedPixels,
      lostPixels: view.lostPixels,
      independenceGroup,
      clipped: view.clipped === true,
      pose,
    });
  }
  return { views: out, grouped };
}

/**
 * 与 Phase 36 B（correction-evidence）完全一致的独立组聚合：
 * 每组只要含 regression 即计 1 个回归组（回归优先，不被同组 support 掩盖）；否则若含 support 计 1 个支持组。
 * independenceGroup=null 的行不进入任何组（B 的 unusable 行）。
 */
function groupComparisonViews(views) {
  const groups = new Map();
  let usable = 0;
  for (const view of views) {
    if (view.independenceGroup === null) continue;
    usable += 1;
    if (!groups.has(view.independenceGroup)) groups.set(view.independenceGroup, []);
    groups.get(view.independenceGroup).push(view);
  }
  let supportGroups = 0;
  let regressGroups = 0;
  for (const members of groups.values()) {
    if (members.some((m) => m.verdict === 'regression')) regressGroups += 1;
    else if (members.some((m) => m.verdict === 'support')) supportGroups += 1;
  }
  return { groups, usable, supportGroups, regressGroups };
}

/**
 * 'improved' 声明的逐项反证检查（与 B 的门槛一致，只拒绝自相矛盾的声明）：
 * 少支持组、任何回归（含同组内回归）、clip/degenerate/unattributed 标记、
 * 跨组重复 SHA256、近重复方向（3D 单位球面夹角 ≤ 20°，含纬度极点塌缩与 0/360 环绕）。
 */
function improvedContradictions(comp, views, grouped, info) {
  const out = [];
  if (comp.supportViews < RT.minSupportViews) out.push(`improved 但 supportViews=${comp.supportViews} < ${RT.minSupportViews}`);
  if (comp.regressViews !== 0) out.push(`improved 但 regressViews=${comp.regressViews}`);
  if (!(comp.netPixels > 0)) out.push(`improved 但 netPixels=${comp.netPixels} 不为正`);
  const rawRegress = views.filter((view) => view.verdict === 'regression').length;
  if (rawRegress > 0) out.push(`improved 但存在 ${rawRegress} 个 regression 视角（不得有相反回退）`);
  if (views.some((view) => view.clipped === true)) out.push('improved 但存在 clipped 视角');
  if (Number.isInteger(comp.clippedViews) && comp.clippedViews > 0) out.push(`improved 但 clippedViews=${comp.clippedViews} > 0`);
  const forbidden = ['view-regression', 'clipped-evidence', 'degenerate-evidence', 'unattributed-silhouette-change'];
  const compReasons = Array.isArray(comp.reasons) ? comp.reasons.filter((r) => typeof r === 'string') : [];
  const bad = compReasons.filter((r) => forbidden.includes(r));
  if (bad.length) out.push(`improved 但 reasons 含 ${bad.join('、')}`);
  const supportShas = new Set(views.filter((view) => view.verdict === 'support').map((view) => view.sha256));
  if (supportShas.size < RT.minDistinctSupportSha) out.push(`improved 但独立 SHA 支持视角仅 ${supportShas.size} 个`);
  if (grouped && info) {
    const supportGroups = [];
    for (const [gid, members] of [...info.groups.entries()].sort((a, b) => a[0] - b[0])) {
      if (members.some((m) => m.verdict === 'regression')) continue;
      if (!members.some((m) => m.verdict === 'support')) continue;
      supportGroups.push({ gid, members });
    }
    const shaOwner = new Map();
    for (const group of supportGroups) {
      for (const sha of new Set(group.members.filter((m) => m.verdict === 'support').map((m) => m.sha256))) {
        if (shaOwner.has(sha) && shaOwner.get(sha) !== group.gid) {
          out.push('improved 但不同支持组共享 SHA256（同一视图被拆成多组刷票）');
        }
        shaOwner.set(sha, group.gid);
      }
    }
    const dirs = [];
    for (const group of supportGroups) {
      const withPose = group.members.find((m) => m.verdict === 'support' && m.pose);
      if (withPose) dirs.push({ gid: group.gid, vec: dirVector(withPose.pose.az, withPose.pose.el) });
    }
    for (let i = 0; i < dirs.length; i += 1) {
      for (let j = i + 1; j < dirs.length; j += 1) {
        if (angleBetween(dirs[i].vec, dirs[j].vec) <= RT.directionSeparationDeg) {
          out.push(`improved 但支持组 ${dirs[i].gid} 与 ${dirs[j].gid} 方向夹角 ≤ ${RT.directionSeparationDeg}°（近重复方向）`);
        }
      }
    }
  } else if (!grouped) {
    const dirs = views.filter((view) => view.verdict === 'support' && view.pose)
      .map((view) => ({ photoId: view.photoId, vec: dirVector(view.pose.az, view.pose.el) }));
    for (let i = 0; i < dirs.length; i += 1) {
      for (let j = i + 1; j < dirs.length; j += 1) {
        if (angleBetween(dirs[i].vec, dirs[j].vec) <= RT.directionSeparationDeg) {
          out.push(`improved 但支持视角 ${dirs[i].photoId} 与 ${dirs[j].photoId} 方向夹角 ≤ ${RT.directionSeparationDeg}°（近重复方向）`);
        }
      }
    }
  }
  return out;
}

/**
 * 视觉聚合字段与逐视图行的一致性反证（与 rankCorrections 共用，Phase 36 B 口径）：
 * supportViews/regressViews 按 independenceGroup 归并（组内回归优先）或原始计数，
 * raw/independent/usable/unusable/clipped 计数必须与 views 行一致。返回矛盾描述数组（空 = 一致）。
 */
export function comparisonAggregateContradictions(comp, views, grouped, info) {
  const rawSupport = views.filter((view) => view.verdict === 'support').length;
  const rawRegress = views.filter((view) => view.verdict === 'regression').length;
  const expectedSupport = grouped ? info.supportGroups : rawSupport;
  const expectedRegress = grouped ? info.regressGroups : rawRegress;
  const contradictory = [];
  if (comp.supportViews !== expectedSupport) {
    contradictory.push(grouped
      ? `supportViews=${comp.supportViews} 与按 independenceGroup 归并的支持组数 ${expectedSupport} 不一致（raw support=${rawSupport}）`
      : `supportViews=${comp.supportViews} 与 views 中 support 数 ${rawSupport} 不一致`);
  }
  if (comp.regressViews !== expectedRegress) {
    contradictory.push(grouped
      ? `regressViews=${comp.regressViews} 与按 independenceGroup 归并的回归组数 ${expectedRegress} 不一致（raw regression=${rawRegress}）`
      : `regressViews=${comp.regressViews} 与 views 中 regression 数 ${rawRegress} 不一致`);
  }
  if (Number.isInteger(comp.rawSupportViews) && comp.rawSupportViews !== rawSupport) {
    contradictory.push(`rawSupportViews=${comp.rawSupportViews} 与原始 support 行数 ${rawSupport} 不一致`);
  }
  if (Number.isInteger(comp.rawRegressViews) && comp.rawRegressViews !== rawRegress) {
    contradictory.push(`rawRegressViews=${comp.rawRegressViews} 与原始 regression 行数 ${rawRegress} 不一致`);
  }
  if (grouped) {
    if (Number.isInteger(comp.independentViews) && comp.independentViews !== info.groups.size) {
      contradictory.push(`independentViews=${comp.independentViews} 与 independenceGroup 组数 ${info.groups.size} 不一致`);
    }
    if (Number.isInteger(comp.usableViews) && comp.usableViews !== info.usable) {
      contradictory.push(`usableViews=${comp.usableViews} 与带 independenceGroup 的行数 ${info.usable} 不一致`);
    }
    if (Number.isInteger(comp.unusableViews) && comp.unusableViews !== views.length - info.usable) {
      contradictory.push(`unusableViews=${comp.unusableViews} 与无 independenceGroup 的行数 ${views.length - info.usable} 不一致`);
    }
  }
  const clippedRows = views.filter((view) => view.clipped === true).length;
  if (Number.isInteger(comp.clippedViews) && comp.clippedViews !== clippedRows) {
    contradictory.push(`clippedViews=${comp.clippedViews} 与 views 中 clipped 行数 ${clippedRows} 不一致`);
  }
  return contradictory;
}

function validateVisual(visual, physInfo, errors) {
  if (!isRecord(visual)) {
    addIssue(errors, 'visual-invalid', 'visual 必须是对象');
    return null;
  }
  if (visual.ok !== true) addIssue(errors, 'visual-not-ok', 'visual.ok 不是 true，拒绝排名');
  if (Array.isArray(visual.errors) && visual.errors.length > 0) {
    addIssue(errors, 'visual-has-errors', `visual.errors 非空（${visual.errors.length} 条），拒绝排名`);
  }
  if (!Array.isArray(visual.comparisons)) {
    addIssue(errors, 'visual-invalid', 'visual.comparisons 必须是数组');
    return null;
  }
  const comparisons = new Map();
  for (const comp of visual.comparisons) {
    if (!isRecord(comp)) {
      addIssue(errors, 'comparison-invalid', 'visual.comparisons 含非对象行');
      continue;
    }
    const trialId = cleanId(comp.trialId);
    const partId = cleanId(comp.partId);
    if (!trialId) {
      addIssue(errors, 'comparison-invalid', 'comparison 缺少有效 trialId');
      continue;
    }
    if (comparisons.has(trialId)) {
      addIssue(errors, 'comparison-duplicate', `同一 trialId 出现多条 comparison：${trialId}`, { trialId, partId: partId || undefined });
      continue;
    }
    const trial = physInfo?.trials ? physInfo.trials.get(trialId) : null;
    if (!trial) {
      addIssue(errors, 'comparison-orphan', `comparison 引用了 physical 中不存在的 trialId：${trialId}`, { trialId, partId: partId || undefined });
      continue;
    }
    const trialPart = cleanId(trial.partId);
    if (partId !== trialPart) {
      addIssue(errors, 'comparison-part-mismatch', `comparison.partId=${partId || 'null'} 与 trial.partId=${trialPart} 不一致`, { trialId, partId: trialPart || undefined });
      continue;
    }
    if (trial.status !== 'feasible') {
      addIssue(errors, 'comparison-non-feasible', `comparison 只能对应 feasible 试换；${trialId} status=${trial.status}`, { trialId, partId: trialPart || undefined });
      continue;
    }
    if (!COMPARISON_VERDICTS.has(comp.verdict)) {
      addIssue(errors, 'comparison-invalid', `comparison ${trialId} 的 verdict 非法：${String(comp.verdict)}`, { trialId, partId: trialPart || undefined });
      continue;
    }
    if (!(Number.isInteger(comp.supportViews) && comp.supportViews >= 0)
      || !(Number.isInteger(comp.regressViews) && comp.regressViews >= 0)
      || !(typeof comp.netPixels === 'number' && Number.isFinite(comp.netPixels))) {
      addIssue(errors, 'comparison-invalid', `comparison ${trialId} 的 supportViews/regressViews/netPixels 非法`, { trialId, partId: trialPart || undefined });
      continue;
    }
    const viewsInfo = validateComparisonViews(comp.views, trialId, trialPart, errors);
    if (!viewsInfo) continue;
    const views = viewsInfo.views;
    const grouped = viewsInfo.grouped;
    const info = grouped ? groupComparisonViews(views) : null;
    const contradictory = comparisonAggregateContradictions(comp, views, grouped, info);
    if (comp.verdict === 'improved') {
      contradictory.push(...improvedContradictions(comp, views, grouped, info));
    }
    if (contradictory.length > 0) {
      addIssue(errors, 'comparison-contradictory', `comparison ${trialId} 自相矛盾：${contradictory.join('；')}`, { trialId, partId: trialPart || undefined });
      continue;
    }
    comparisons.set(trialId, {
      trialId,
      partId: trialPart,
      verdict: comp.verdict,
      supportViews: comp.supportViews,
      regressViews: comp.regressViews,
      netPixels: comp.netPixels,
      views,
    });
  }
  if (physInfo?.trials) {
    for (const [trialId, trial] of physInfo.trials) {
      if (trial.status === 'feasible' && !comparisons.has(trialId)) {
        addIssue(errors, 'comparison-missing', `feasible 试换 ${trialId} 缺少 comparison（阶段不完整）`, { trialId, partId: cleanId(trial.partId) || undefined });
      }
    }
  }
  return { comparisons };
}
function canonicalAfterKey(trial) {
  const after = isRecord(trial?.after) ? trial.after : null;
  if (!after) return null;
  const at = Array.isArray(after.at) ? after.at.map((v) => (Number.isFinite(v) ? round4(v) : null)) : null;
  let snap = null;
  if (isRecord(after.snap)) {
    snap = Object.keys(after.snap).sort(byString).map((key) => [key, after.snap[key]]);
  }
  return JSON.stringify([
    typeof after.part === 'string' ? after.part : null,
    at,
    Number.isFinite(after.rot) ? after.rot : null,
    typeof after.up === 'string' ? after.up : null,
    Number.isFinite(after.snot) ? after.snot : null,
    snap,
  ]);
}

function comparisonEvidenceKey(comp) {
  const views = comp.views
    .map((view) => [
      view.photoId,
      view.sha256,
      view.independenceGroup === undefined ? null : view.independenceGroup,
      view.clipped === true,
      view.beforeError,
      view.afterError,
      view.gainedPixels,
      view.lostPixels,
      view.verdict,
    ])
    .map((row) => JSON.stringify(row))
    .sort(byString);
  return JSON.stringify([comp.verdict, comp.supportViews, comp.regressViews, comp.netPixels, views]);
}

function projectionKeys(trial, comp) {
  const keys = [comparisonEvidenceKey(comp)];
  const afterKey = canonicalAfterKey(trial);
  if (afterKey) keys.push(afterKey);
  return keys;
}

function metricsOf(comp) {
  return { supportViews: comp.supportViews, regressViews: comp.regressViews, netPixels: comp.netPixels };
}

function dominates(a, b) {
  const ma = metricsOf(a);
  const mb = metricsOf(b);
  const ge = ma.supportViews >= mb.supportViews && ma.netPixels >= mb.netPixels && ma.regressViews <= mb.regressViews;
  const strict = ma.supportViews > mb.supportViews || ma.netPixels > mb.netPixels || ma.regressViews < mb.regressViews;
  return ge && strict;
}

function supportPhotoIds(comp) {
  // 分组比较时每个独立支持组只取一张代表照片（确定性最小 photoId），避免近重复支持刷屏；
  // 未分组回退保持原始 support 行照片列表。
  const grouped = comp.views.some((view) => view.independenceGroup !== null && view.independenceGroup !== undefined);
  if (!grouped) {
    return uniqueSorted(comp.views.filter((view) => view.verdict === 'support').map((view) => view.photoId)).slice(0, 6);
  }
  const groups = groupComparisonViews(comp.views).groups;
  const photos = [];
  const gids = [...groups.keys()].sort((a, b) => a - b);
  for (const gid of gids) {
    const members = groups.get(gid);
    if (members.some((view) => view.verdict === 'regression')) continue;
    const support = members.filter((view) => view.verdict === 'support').map((view) => view.photoId).filter(Boolean).sort(byString);
    if (support.length) photos.push(support[0]);
  }
  return uniqueSorted(photos).slice(0, 6);
}

function retakePhotoIdsFromTarget(target) {
  const ids = [];
  for (const view of target.silhouette?.views || []) {
    if (view.excessFlag || view.missingFlag) ids.push(view.photoId);
  }
  if (ids.length === 0) {
    for (const obs of target.location?.observations || []) {
      if (obs.usable && (obs.coverage === null || obs.coverage < T.lowCoverageThreshold || obs.colorVerdict !== 'consistent')) ids.push(obs.photoId);
    }
  }
  return uniqueSorted(ids.filter(Boolean)).slice(0, 6);
}

/**
 * @param {object} plan planCorrections 的完整输出
 * @param {object} physical Phase 36 A 的完整输出（含 trials/stats）
 * @param {object} visual Phase 36 B 的完整输出（含 comparisons）
 */
export function rankCorrections(plan, physical, visual) {
  const errors = [];
  const warnings = [];
  const planInfo = validatePlan(plan, errors);
  const physInfo = validatePhysical(physical, planInfo, errors, warnings);
  const visInfo = validateVisual(visual, physInfo, errors);

  const baseStats = {
    targets: 0,
    decisionsByStatus: {},
    requested: 0,
    zeroBudget: physInfo?.zeroBudget === true,
    truncated: physInfo?.truncated === true,
    trials: { total: 0, feasible: 0, rejected: 0, unverified: 0, kinds: {} },
    comparisons: { total: 0, improved: 0, regressed: 0, inconclusive: 0 },
    duplicateProjectionTrials: 0,
    thresholds: { ...RT },
    identityAccepted: false,
  };

  if (errors.length > 0) {
    return {
      ok: false,
      errors: finalizeIssues(errors),
      warnings: finalizeIssues(warnings),
      stats: baseStats,
      decisions: [],
      actions: [],
      limitations: [...LIMITATIONS],
      identityAccepted: false,
    };
  }

  const allTrials = [...physInfo.trials.values()].sort((a, b) => byString(cleanId(a.trialId), cleanId(b.trialId)));
  const trialKindCounts = {};
  for (const trial of allTrials) trialKindCounts[trial.kind] = (trialKindCounts[trial.kind] || 0) + 1;
  const compValues = [...visInfo.comparisons.values()];
  const compVerdictCounts = { improved: 0, regressed: 0, inconclusive: 0 };
  for (const comp of compValues) compVerdictCounts[comp.verdict] += 1;

  // 每实例的可行试换及其 comparison
  const feasibleByPart = new Map();
  for (const trial of allTrials) {
    if (trial.status !== 'feasible') continue;
    const partId = cleanId(trial.partId);
    if (!feasibleByPart.has(partId)) feasibleByPart.set(partId, []);
    feasibleByPart.get(partId).push({ trial, comp: visInfo.comparisons.get(trial.trialId) });
  }

  // 同投影/同证据重复检测（按实例分组，避免跨实例误判）
  const duplicateKeysByPart = new Map();
  let duplicateTrialCount = 0;
  for (const [partId, list] of feasibleByPart) {
    const keyCount = new Map();
    for (const item of list) {
      for (const key of projectionKeys(item.trial, item.comp)) {
        keyCount.set(key, (keyCount.get(key) || 0) + 1);
      }
    }
    const duplicates = new Set();
    for (const item of list) {
      if (projectionKeys(item.trial, item.comp).some((key) => keyCount.get(key) > 1)) duplicates.add(item.trial.trialId);
    }
    duplicateKeysByPart.set(partId, duplicates);
    duplicateTrialCount += duplicates.size;
  }

  const decisionSummaries = [];
  const zeroBudget = physInfo.zeroBudget;

  const partIds = [...planInfo.targets.keys()].sort(byString);
  for (const partId of partIds) {
    const target = planInfo.targets.get(partId);
    const lockReasons = Array.isArray(target.lockReasons) ? target.lockReasons.filter((r) => typeof r === 'string') : [];
    const lockText = lockReasons.length ? lockReasons.join('；') : (cleanText(target.reasons?.[0], 160) || '已锁定/受保护');

    if (target.locked) {
      const decision = {
        partId,
        status: 'locked',
        trialId: null,
        reasons: [`零件 ${partId} 已锁定/受保护（${lockText}），不参与校正排名，保持现状`, '锁定/受保护目标即使被显式指定也不会收到请求或成为候选'],
        identityAccepted: false,
        guidance: '保持现状；如需实物测试，先由人工显式解锁并留下说明。',
      };
      decisionsPush(decisionSummaries, decision);
      continue;
    }

    const request = planInfo.requests.get(partId);
    if (!request) {
      const why = isRecord(target.excluded) ? (cleanText(target.excluded.msg, 160) || cleanText(target.excluded.code, 80) || '未选中') : '未选中';
      const decision = {
        partId,
        status: 'insufficient',
        trialId: null,
        reasons: [`未发出校正请求：${why}`, '没有请求就没有试换证据，不能据此得出任何校正成功结论'],
        identityAccepted: false,
        guidance: cleanText(target.guidance, 200) || '保持现状；如需进一步判断请补拍独立视角或人工复核原图。',
      };
      decisionsPush(decisionSummaries, decision);
      continue;
    }

    const partTrials = allTrials.filter((trial) => cleanId(trial.partId) === partId);
    const feasible = partTrials.filter((trial) => trial.status === 'feasible');
    const rejectedCount = partTrials.filter((trial) => trial.status === 'rejected').length;
    const unverifiedCount = partTrials.filter((trial) => trial.status === 'unverified').length;

    if (partTrials.length === 0 || zeroBudget) {
      const decision = {
        partId,
        status: 'insufficient',
        trialId: null,
        reasons: [
          zeroBudget
            ? '物理阶段零预算/零试换（evaluated=0 或 trials 为空），不能产生任何校正成功结论'
            : `该实例已请求 ${request.candidates.length} 个候选件号，但物理阶段没有产生任何试换${physInfo.truncated ? '（预算已截断）' : '（可能候选全部被预检排除）'}`,
          '保持现状；这不是排除候选的证据',
        ],
        identityAccepted: false,
        guidance: cleanText(target.guidance, 200) || '保持现状；补拍独立视角后再复核。',
      };
      decisionsPush(decisionSummaries, decision);
      continue;
    }

    if (feasible.length === 0) {
      const decision = {
        partId,
        status: 'insufficient',
        trialId: null,
        reasons: [
          `物理阶段没有可行试换（rejected=${rejectedCount}, unverified=${unverifiedCount}, feasible=0）；缺少可复算的可行校正`,
          '没有 feasible 就不做视觉排名，保持现状',
        ],
        identityAccepted: false,
        guidance: cleanText(target.guidance, 200) || '保持现状；人工核对连接与姿态约束。',
      };
      decisionsPush(decisionSummaries, decision);
      continue;
    }

    const enriched = feasible
      .map((trial) => ({ trial, comp: visInfo.comparisons.get(trial.trialId) }))
      .sort((a, b) => byString(cleanId(a.trial.trialId), cleanId(b.trial.trialId)));
    const improved = enriched.filter((item) => item.comp.verdict === 'improved');
    const regressedCount = enriched.filter((item) => item.comp.verdict === 'regressed').length;
    const inconclusiveCount = enriched.filter((item) => item.comp.verdict === 'inconclusive').length;

    if (improved.length === 0) {
      const summaries = enriched
        .slice(0, 6)
        .map((item) => `${item.trial.trialId}(kind=${item.trial.kind}, support=${item.comp.supportViews}, regress=${item.comp.regressViews}, net=${item.comp.netPixels})`);
      const decision = {
        partId,
        status: 'keep',
        trialId: null,
        reasons: [
          `物理可行试换进行轮廓比对：improved=0, regressed=${regressedCount}, inconclusive=${inconclusiveCount}；未见跨独立视角的一致改善`,
          ...summaries,
          '保持现状（保留原设计/姿态），没有可推荐的校正',
        ],
        identityAccepted: false,
        guidance: '保持现状；如需进一步确认可补拍更多独立视角后复核。',
      };
      decisionsPush(decisionSummaries, decision);
      continue;
    }

    // 改善候选：检查同投影/同证据重复（同投影重复不能取胜）
    const duplicateIds = duplicateKeysByPart.get(partId) || new Set();
    const improvedIds = new Set(improved.map((item) => item.trial.trialId));
    const sharedKeysSet = new Set();
    for (const item of improved) {
      const keys = projectionKeys(item.trial, item.comp);
      if (keys.some((key) => {
        return enriched.some((other) => other.trial.trialId !== item.trial.trialId
          && projectionKeys(other.trial, other.comp).includes(key));
      })) sharedKeysSet.add(item.trial.trialId);
    }
    const blockedImprovedIds = new Set([...sharedKeysSet, ...[...improvedIds].filter((id) => duplicateIds.has(id))]);
    const candidatesImp = improved.filter((item) => !blockedImprovedIds.has(item.trial.trialId));

    if (candidatesImp.length === 0) {
      const listed = improved.slice(0, 6).map((item) => `${item.trial.trialId}(kind=${item.trial.kind}, support=${item.comp.supportViews}, net=${item.comp.netPixels})`)
        .concat(improved.length > 6 ? [`…共 ${improved.length} 个`] : []);
      const decision = {
        partId,
        status: 'ambiguous',
        trialId: null,
        reasons: [
          `改善试换共享同一投影/证据（同投影重复：${[...blockedImprovedIds].sort(byString).join('、')}），B 必须按 SHA/方向去重后仍无法唯一确定`,
          `候选改善：${listed.join('；')}`,
          '不按顺序决胜，保守弃权并保持原状，等待人工复核或补拍',
        ],
        identityAccepted: false,
        competingTrialIds: [...blockedImprovedIds].sort(byString).slice(0, 12),
        guidance: '保持现状；补拍更多独立方向视角后人工复核，不接受同投影重复证据。',
      };
      decisionsPush(decisionSummaries, decision);
      continue;
    }

    // 唯一胜者的必要条件：该试换未被同投影/同证据重复阻塞，且严格支配该实例全部其它 improved 试换
    // ——包括被阻塞的同投影重复项。若最高名次本身是并列/同投影重复组（例如正/背视无法区分的等价投影），
    // 绝不能因为“唯一未阻塞”就退而推荐更弱的候选，必须弃权为 ambiguous。
    const dominators = candidatesImp.filter((item) => improved.every((other) => other === item || dominates(item.comp, other.comp)));
    const winner = dominators.length === 1 ? dominators[0] : null;

    if (!winner) {
      // 最高名次（未被任何其它 improved 严格支配者）才是“有意义的最佳竞争编号”；
      // 较弱且被严格支配的候选（如 E02 的 1612 替换）不进入该列表。
      const topItems = improved.filter((item) => !improved.some((other) => other !== item && dominates(other.comp, item.comp)));
      const top = topItems.length ? topItems : improved;
      const topIds = top.map((item) => item.trial.trialId).sort(byString).slice(0, 12);
      const listed = improved.slice(0, 8).map((item) => `${item.trial.trialId}(kind=${item.trial.kind}, support=${item.comp.supportViews}, regress=${item.comp.regressViews}, net=${item.comp.netPixels}${blockedImprovedIds.has(item.trial.trialId) ? ', 同投影重复' : ''})`)
        .concat(improved.length > 8 ? [`…共 ${improved.length} 个`] : []);
      const topAllBlocked = top.every((item) => blockedImprovedIds.has(item.trial.trialId));
      const head = top.length > 1
        ? (topAllBlocked
          ? `排名最高的 ${top.length} 个改善试换互为同投影/同证据重复（最高名次并列且无法区分），没有唯一严格胜者；不得退而推荐更弱的未阻塞候选`
          : `有 ${top.length} 个改善试换在支持度/净改善像素上并列或不可比较，无法严格分出唯一胜者`)
        : '最高名次的改善试换仍与同投影/同证据的其它试换绑定，或与其它 improved 试换不可比较，没有唯一严格胜者';
      const decision = {
        partId,
        status: 'ambiguous',
        trialId: null,
        reasons: [
          head,
          `最佳竞争试换：${topIds.join('、') || '无'}`,
          `全部改善试换：${listed.join('；')}`,
          '不按输入顺序、trialId 或件号决胜；保守弃权并保持原状，不推荐更弱候选',
        ],
        identityAccepted: false,
        competingTrialIds: topIds,
        guidance: '保持现状；人工复核最佳并列候选并补拍独立视角后再决定。',
      };
      decisionsPush(decisionSummaries, decision);
      continue;
    }

    const comp = winner.comp;
    const photos = supportPhotoIds(comp);
    const supportRows = comp.views.filter((v) => v.verdict === 'support').length;
    const distinctShas = new Set(comp.views.filter((v) => v.verdict === 'support').map((v) => v.sha256)).size;
    const groupedComp = comp.views.some((view) => view.independenceGroup !== null && view.independenceGroup !== undefined);
    const decision = {
      partId,
      status: 'review-candidate',
      trialId: winner.trial.trialId,
      trialKind: winner.trial.kind,
      supportViews: comp.supportViews,
      regressViews: comp.regressViews,
      netPixels: comp.netPixels,
      photoIds: photos,
      reasons: [
        `唯一改善候选：trial ${winner.trial.trialId}（kind=${winner.trial.kind}, status=feasible）在 ${comp.supportViews} 个独立方向视角获得支持（${groupedComp ? `按 independenceGroup 归并，原始 support 行 ${supportRows} 个，` : ''}独立 SHA ${distinctShas} 个），regressViews=${comp.regressViews}，净改善 ${comp.netPixels} 像素`,
        `支撑照片：${photos.join('、') || '无'}`,
        `仅列为人工复核候选：identityAccepted=false，不自动修改模型、不自动确认、不改变 diff/validate 门槛`,
      ],
      identityAccepted: false,
      guidance: '人工复核该候选：对照支撑视角原图确认轮廓改善后，再由人工决定是否手工修改。',
    };
    decisionsPush(decisionSummaries, decision);
  }

  const decisions = decisionSummaries.sort((a, b) => byString(a.partId, b.partId));
  const actions = buildRankActions(decisions, planInfo.targets);
  const decisionsByStatus = {};
  for (const decision of decisions) decisionsByStatus[decision.status] = (decisionsByStatus[decision.status] || 0) + 1;

  const stats = {
    targets: decisions.length,
    decisionsByStatus,
    requested: planInfo.requests.size,
    zeroBudget,
    truncated: physInfo.truncated === true,
    trials: {
      total: allTrials.length,
      feasible: allTrials.filter((trial) => trial.status === 'feasible').length,
      rejected: allTrials.filter((trial) => trial.status === 'rejected').length,
      unverified: allTrials.filter((trial) => trial.status === 'unverified').length,
      kinds: trialKindCounts,
    },
    comparisons: {
      total: compValues.length,
      improved: compVerdictCounts.improved,
      regressed: compVerdictCounts.regressed,
      inconclusive: compVerdictCounts.inconclusive,
    },
    duplicateProjectionTrials: duplicateTrialCount,
    thresholds: { ...RT },
    identityAccepted: false,
  };

  const allErrors = finalizeIssues(errors);
  const allWarnings = finalizeIssues(warnings);
  return {
    ok: allErrors.length === 0,
    errors: allErrors,
    warnings: allWarnings,
    stats,
    decisions,
    actions,
    limitations: [...LIMITATIONS],
    identityAccepted: false,
  };
}

function decisionsPush(list, decision) {
  list.push(decision);
}

function buildRankActions(decisions, targets) {
  const actions = [];
  for (const decision of decisions) {
    const target = targets.get(decision.partId);
    if (decision.status === 'review-candidate') {
      const kindLabel = KIND_LABELS[decision.trialKind] || decision.trialKind;
      actions.push({
        code: 'correction-review-candidate',
        msg: `建议人工复核：零件 ${decision.partId} 的试换 ${decision.trialId}（${kindLabel}）在 ${decision.supportViews} 个独立视角获得一致的轮廓改善，无回归视角，净改善 ${decision.netPixels} 像素；仅列为候选，不自动改模型，也不确认身份。`,
        partId: decision.partId,
        trialId: decision.trialId,
        ...(Array.isArray(decision.photoIds) && decision.photoIds.length ? { photoIds: decision.photoIds } : {}),
      });
    } else if (decision.status === 'ambiguous') {
      const competing = Array.isArray(decision.competingTrialIds) ? decision.competingTrialIds.join('、') : '';
      actions.push({
        code: 'correction-ambiguous-review',
        msg: `零件 ${decision.partId} 存在并列或同投影重复的改善证据${competing ? `（${competing}）` : ''}，不能按顺序决胜；建议保持原状并补拍独立视角后人工复核。`,
        partId: decision.partId,
      });
    } else if (decision.status === 'insufficient') {
      const photos = target ? retakePhotoIdsFromTarget(target) : [];
      actions.push({
        code: 'correction-insufficient-retake',
        msg: `零件 ${decision.partId} 缺少可判定的校正证据：${decision.guidance}`,
        partId: decision.partId,
        ...(photos.length ? { photoIds: photos } : {}),
      });
    } else if (decision.status === 'locked') {
      actions.push({
        code: 'correction-locked-skip',
        msg: `零件 ${decision.partId} 已锁定或受保护，跳过校正请求与排名；保持现状，如需测试先由人工显式解锁。`,
        partId: decision.partId,
      });
    }
  }
  actions.sort((a, b) => byString(a.partId, b.partId) || byString(a.code, b.code) || byString(a.trialId || '', b.trialId || ''));
  return actions;
}

// ───────────────────────────── Phase 37 C 复用的纯私有助手（仅供 group-plan.js 复用；不改本模块公开行为）
export {
  isRecord,
  byString,
  round4,
  cleanText,
  cleanId,
  intOrZero,
  finiteOrNull,
  idList,
  uniqueSorted,
  addIssue,
  finalizeIssues,
  normalizeModel,
  normalizeCatalog,
  normalizeContexts,
  extractPhotoRisk,
  dirVector,
  angleBetween,
  validateComparisonViews,
  groupComparisonViews,
  improvedContradictions,
  dominates,
  supportPhotoIds,
  comparisonEvidenceKey,
  canonicalAfterKey,
};
