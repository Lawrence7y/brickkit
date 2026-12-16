/**
 * @fileoverview Phase 36 (A): 单实例零件编号、90° 步进朝向与局部扣合位置的合法试算与物理门禁。
 *
 * 只读纯函数模块（无文件 I/O、无时间戳、不改写输入模型/目录/请求）：
 *   · 仅基于真实直连邻居（directNeighbors）与真实连接器解算器（snapPart）生成候选；
 *   · 严禁手算或猜测偏置坐标，严禁对特殊/悬空/仅地面接触/机构/子组件/受保护或确认零件放行；
 *   · 基线若已存在损坏的 snap 索引或 strict validate 错误，fail closed 拒绝任何通过；
 *   · 每个 feasible 试算均通过 `{ ...original, ...trial.after }` 覆盖回放，并通过严格全量校验
 *     （seamAudit + motionAudit + assemblyAudit + strictAssembly + submodel）且零新增 error/warning。
 */
import { validate } from '../core.js';
import { recompute } from '../assembly/mounts.js';
import { partBoxes, quarterInteger } from '../collision/boxes.js';
import { partConnectors, partsConnected, connectorPairMatches, snapPart } from '../connectors/matching.js';
import { partsCollide } from '../collision/sweep.js';
import { PLATE, ROTS, UPS, r6, partCenter } from '../geom/transforms.js';
import {
  STRICT_OPTS,
  extras,
  declaredCollisionPairs,
  finiteDefinition,
  isTrialGeometrySupported,
  directNeighbors,
  snapIndexCheck,
} from '../convert/trial-substitutions.js';
import {
  createFieldGuard,
  createFieldBlockCounter,
  noteFieldBlock,
  describeFieldBlock,
} from './field-guard.js';

export const CORRECTION_TRIALS_FORMAT = 'brickkit-correction-trials/1';

const DEFAULT_MAX_TRIALS = 24;
const MAX_TRIALS_LIMIT = 100;
const MAX_SHIFT_STUDS = 2.5;
const MAX_ANCHORS_PER_PARENT = 16;
const MAX_CANDIDATES_PER_DESIGN = 16;
const MAX_EXCLUSIONS = 64;
const MAX_REASONS = 12;
const KIND_ORDER = Object.freeze(['replace', 'rotate', 'move', 'combined']);

const clone = (value) => JSON.parse(JSON.stringify(value));
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const r4 = (v) => Math.round(v * 1e4) / 1e4 || 0;
const sample = (arr, n = 6) => arr.slice(0, n).join(', ') + (arr.length > n ? ` …(+${arr.length - n})` : '');

function issue(code, msg, extra = {}) {
  const out = { code, msg };
  if (typeof extra.partId === 'string' && extra.partId) out.partId = extra.partId;
  if (typeof extra.photoId === 'string' && extra.photoId) out.photoId = extra.photoId;
  if (typeof extra.trialId === 'string' && extra.trialId) out.trialId = extra.trialId;
  return out;
}

function getDef(catalog, partNo) {
  if (typeof partNo !== 'string' || !partNo || !isObj(catalog?.parts)) return null;
  return Object.hasOwn(catalog.parts, partNo) ? catalog.parts[partNo] : null;
}

function normalizeSnapRecord(snap) {
  if (!isObj(snap) || typeof snap.on !== 'string' || !snap.on) return undefined;
  const out = { on: snap.on };
  if (Object.hasOwn(snap, 'stud')) out.stud = snap.stud;
  if (Object.hasOwn(snap, 'receptor')) out.receptor = snap.receptor;
  if (snap.under === true) out.under = true;
  if (Object.hasOwn(snap, 'rot') && ROTS.includes(snap.rot)) out.rot = snap.rot;
  if (Object.hasOwn(snap, 'up') && UPS.includes(snap.up)) out.up = snap.up;
  if (Object.hasOwn(snap, 'along') && finite(snap.along)) out.along = snap.along;
  return out;
}

function snapDependsOn(startId, targetId, byId) {
  const seen = new Set();
  let cur = startId;
  while (typeof cur === 'string' && cur && !seen.has(cur)) {
    if (cur === targetId) return true;
    seen.add(cur);
    cur = byId.get(cur)?.snap?.on;
  }
  return false;
}

function resolveBaselineImplicitSnap(target, baseDef, baseBoxesSig, parent, pDef) {
  const pConn = partConnectors(parent, pDef);
  const cConn = partConnectors(target, baseDef);
  const baseRot = target.rot ?? 0;
  const baseUp = target.up || '+y';
  const under = target.snap?.under === true;
  const hasAlong = isObj(target.snap) && Object.hasOwn(target.snap, 'along');
  const alongOpt = hasAlong ? { along: target.snap.along } : {};
  const parentList = under ? (pConn.receptors || []) : (pConn.studs || []);
  const childList = under ? (cConn.studs || []) : (cConn.receptors || []);
  const matches = [];

  for (const pAnchor of parentList) {
    for (const cAnchor of childList) {
      const ok = under ? connectorPairMatches(cAnchor, pAnchor) : connectorPairMatches(pAnchor, cAnchor);
      if (!ok) continue;
      let snapped;
      try {
        snapped = snapPart(
          parent,
          pDef,
          pAnchor.index,
          {
            part: target.part,
            rot: baseRot,
            up: baseUp,
            ...(target.connectorFrame ? { connectorFrame: target.connectorFrame } : {}),
          },
          baseDef,
          cAnchor.index,
          { under, ...alongOpt }
        );
      } catch {
        continue;
      }
      if (Number.isInteger(target.snot) && target.snot !== 0) {
        snapped = applySnotDepth(snapped, target.snot, baseUp);
      }
      let snappedBoxesSig;
      try {
        snappedBoxesSig = boxesSignature(partBoxes({ ...target, ...snapped }, baseDef));
      } catch {
        continue;
      }
      if (snappedBoxesSig !== baseBoxesSig) continue;
      const isCenterTube = (!under && cAnchor.kind === 'antistud' && cAnchor.i === -1 && cAnchor.k === -1)
        || (under && pAnchor.kind === 'antistud' && pAnchor.i === -1 && pAnchor.k === -1);
      matches.push({
        stud: pAnchor.index,
        receptor: cAnchor.index,
        under,
        isCenterTube,
      });
    }
  }

  matches.sort((a, b) => Number(a.isCenterTube) - Number(b.isCenterTube)
    || a.stud - b.stud
    || a.receptor - b.receptor);
  return matches;
}

function poseOf(part, override = null) {
  const src = override || part;
  const pose = {
    part: String(src.part),
    at: Array.isArray(src.at) ? src.at.map(Number) : [0, 0, 0],
    rot: src.rot ?? 0,
    up: src.up || '+y',
  };
  if (src.snot !== undefined) pose.snot = src.snot;
  const snap = normalizeSnapRecord(src.snap);
  if (snap !== undefined) pose.snap = snap;
  if (Array.isArray(part.rootAt)) {
    pose.rootAt = override ? [...pose.at] : [...part.rootAt];
  }
  return pose;
}

function distStuds(a, b) {
  return Math.hypot(a[0] - b[0], (a[1] - b[1]) * PLATE, a[2] - b[2]);
}

function boxesSignature(boxes) {
  return JSON.stringify(
    (boxes || [])
      .map((b) => [r4(b.x0), r4(b.x1), r4(b.y0), r4(b.y1), r4(b.z0), r4(b.z1)])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4] || a[5] - b[5])
  );
}

function collectModelBoxSignatures(parts, catalog) {
  const byId = new Map();
  const failures = new Map();
  for (const p of Array.isArray(parts) ? parts : []) {
    if (!isObj(p) || typeof p.id !== 'string' || !p.id) continue;
    const def = getDef(catalog, p.part);
    if (!def) {
      failures.set(p.id, `missing-def:${String(p.part)}`);
      continue;
    }
    try {
      byId.set(p.id, boxesSignature(partBoxes(p, def)));
    } catch (e) {
      failures.set(p.id, e?.message || String(e));
    }
  }
  return { byId, failures };
}

function connectorsSignature(conn) {
  const normList = (list) => (list || [])
    .map((c) => [
      c.kind || '',
      c.dir || '',
      c.axis || '',
      r4(c.pos?.[0] ?? 0),
      r4(c.pos?.[1] ?? 0),
      r4(c.pos?.[2] ?? 0),
    ])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)
      || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
      || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0)
      || a[3] - b[3] || a[4] - b[4] || a[5] - b[5]);
  return JSON.stringify([normList(conn?.studs), normList(conn?.receptors)]);
}

function placementPairOk(stud, rec) {
  if (!stud || !rec) return false;
  if ((stud.kind === 'top' || stud.kind === 'side') && rec.kind === 'antistud') return stud.dir === rec.dir;
  if (stud.kind === 'ball' && rec.kind === 'socket') return true;
  if (stud.kind === 'bar' && rec.kind === 'clip') return true;
  if (stud.kind === 'pin' && (rec.kind === 'hole' || rec.kind === 'axle')) return true;
  if (stud.kind === 'minifig' && rec.kind === 'minifig') return stud.role === 'peg' && rec.role === 'socket';
  if (stud.kind === 'top' && rec.kind === 'minifig') return rec.role === 'socket' && stud.dir === rec.dir;
  return false;
}

function applySnotDepth(snapped, targetSnot, up) {
  if (!Number.isInteger(targetSnot) || targetSnot === 0) return snapped;
  const out = { ...snapped, at: [...snapped.at], snot: targetSnot };
  if (up === '+y') out.at[1] = r6(out.at[1] - targetSnot);
  else if (up === '-y') out.at[1] = r6(out.at[1] + targetSnot);
  else if (up === '+z') out.at[2] = r6(out.at[2] - targetSnot * PLATE);
  else if (up === '-z') out.at[2] = r6(out.at[2] + targetSnot * PLATE);
  else if (up === '+x') out.at[0] = r6(out.at[0] - targetSnot * PLATE);
  else if (up === '-x') out.at[0] = r6(out.at[0] + targetSnot * PLATE);
  return out;
}

function validSnappedCoords(part) {
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(finite)) return false;
  const up = part.up || '+y';
  if (up === '+y' || up === '-y') {
    return Number.isInteger(part.at[0]) && Number.isInteger(part.at[2]) && quarterInteger(part.at[1]);
  }
  return true;
}

function buildModelIndices(model) {
  const protectedMap = new Map();
  const mechOrSubMap = new Map();
  const snapChildrenMap = new Map();

  const addProt = (id, reason) => {
    if (typeof id === 'string' && id && !protectedMap.has(id)) protectedMap.set(id, reason);
  };
  const addMechSub = (id, reason) => {
    if (typeof id === 'string' && id && !mechOrSubMap.has(id)) mechOrSubMap.set(id, reason);
  };

  for (const field of ['protectedPartIds', 'protected', 'lockedPartIds', 'lockedIds', 'locked', 'manualLocks']) {
    for (const source of [model?.[field], model?.meta?.[field]]) {
      for (const id of Array.isArray(source) ? source : []) addProt(id, `模型级锁定字段 ${field}`);
    }
  }
  const subModuleIds = new Set();
  for (const mod of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isObj(mod)) continue;
    const label = typeof mod.id === 'string' ? mod.id : '?';
    if (mod.subassembly === true && typeof mod.id === 'string') subModuleIds.add(mod.id);
    for (const id of Array.isArray(mod.parts) ? mod.parts : []) {
      if (mod.subassembly === true) addMechSub(id, `子组件模块 ${label}`);
      else addProt(id, `显式模块 ${label} 成员`);
    }
  }
  for (const m of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    if (!isObj(m)) continue;
    const label = typeof m.id === 'string' ? m.id : '?';
    for (const id of Array.isArray(m.parts) ? m.parts : []) addMechSub(id, `可开合机构 ${label}`);
  }
  for (const sub of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!isObj(sub)) continue;
    const label = typeof sub.id === 'string' ? sub.id : '?';
    addMechSub(sub.anchor, `子组件 ${label} 锚点`);
    for (const id of Array.isArray(sub.parts) ? sub.parts : []) addMechSub(id, `子组件 ${label}`);
  }
  for (const listName of ['restSupports', 'groundSupports', 'assemblyAccess']) {
    for (const item of Array.isArray(model?.[listName]) ? model[listName] : []) {
      if (!isObj(item)) continue;
      for (const id of Array.isArray(item.parts) ? item.parts : []) addProt(id, `${listName} 声明成员`);
      for (const id of Array.isArray(item.lift?.parts) ? item.lift.parts : []) addProt(id, `${listName} 声明成员`);
      for (const ins of Array.isArray(item.insertions) ? item.insertions : []) addProt(ins?.part, `${listName} 插入件`);
      addProt(item.part, `${listName} 声明成员`);
      addProt(item.on, `${listName} 支撑件`);
    }
  }
  for (const link of Array.isArray(model?.illegalLinks) ? model.illegalLinks : []) {
    if (!isObj(link)) continue;
    addProt(link.a, 'illegalLinks 声明件');
    addProt(link.b, 'illegalLinks 声明件');
  }
  for (const p of model.parts || []) {
    if (!isObj(p) || typeof p.id !== 'string' || !p.id) continue;
    if (p.subassembly !== undefined && p.subassembly !== null && p.subassembly !== '') {
      addMechSub(p.id, `子组件成员 ${String(p.subassembly)}`);
    }
    if (typeof p.module === 'string' && subModuleIds.has(p.module)) {
      addMechSub(p.id, `子组件模块 ${p.module}`);
    }
    if (typeof p.subassemblyAnchor === 'string' && p.subassemblyAnchor) {
      addMechSub(p.id, '声明了 subassemblyAnchor');
      addMechSub(p.subassemblyAnchor, `被 ${p.id} 指定为 subassemblyAnchor`);
    }
    if (typeof p.mount === 'string' && p.mount) {
      addMechSub(p.id, `带 mount=${p.mount}`);
      addMechSub(p.mount, `被 ${p.id} 作为 mount 父件依赖`);
    }
    if (isObj(p.snap) && typeof p.snap.on === 'string' && p.snap.on) {
      let arr = snapChildrenMap.get(p.snap.on);
      if (!arr) { arr = []; snapChildrenMap.set(p.snap.on, arr); }
      arr.push(p.id);
    }
  }

  return { protectedMap, mechOrSubMap, snapChildrenMap };
}

function getProtectionReason(target, indices) {
  if (target.protected === true) return 'protected:true';
  if (target.locked === true) return 'locked:true';
  if (target.manualLock === true) return 'manualLock:true';
  if (target.userLocked === true) return 'userLocked:true';
  if (target.lock === true) return 'lock:true';
  if (target.frozen === true) return 'frozen:true';
  if (target.userConfirmed === true) return 'userConfirmed:true';
  if (target.status === 'confirmed') return 'status:confirmed';
  if (target.confirmedBy) return `confirmedBy:${String(target.confirmedBy)}`;
  if (target.lockedBy) return `lockedBy:${String(target.lockedBy)}`;
  if (target.lockReason) return `lockReason:${String(target.lockReason)}`;
  if (Array.isArray(target.rootAt) && Array.isArray(target.at)
    && target.rootAt.some((v, idx) => v !== target.at[idx])) {
    return 'rootAt 与 at 不一致（已固定根偏移）';
  }
  if (indices.protectedMap.has(target.id)) return indices.protectedMap.get(target.id);
  return null;
}

function normalizeRequests(requests, errors, stats) {
  const merged = new Map();
  const ordered = [];
  for (let i = 0; i < requests.length; i++) {
    const req = requests[i];
    if (!isObj(req) || typeof req.partId !== 'string' || !req.partId.trim()
      || (req.candidates !== undefined && !Array.isArray(req.candidates))) {
      errors.push(issue('invalid-request', `requests[${i}] 必须是 { partId: string, candidates?: string[] }`));
      continue;
    }
    const partId = req.partId;
    const rawCands = req.candidates ?? [];
    let entry = merged.get(partId);
    if (!entry) {
      entry = { partId, candidates: [], invalidCandidates: [], seenCandidates: new Set() };
      merged.set(partId, entry);
      ordered.push(entry);
    }
    for (const cand of rawCands) {
      stats.requestedCandidates += 1;
      if (typeof cand !== 'string' || !cand.trim()) {
        entry.invalidCandidates.push(cand);
        continue;
      }
      if (entry.seenCandidates.has(cand)) {
        stats.duplicates += 1;
        continue;
      }
      entry.seenCandidates.add(cand);
      entry.candidates.push(cand);
    }
  }
  stats.requestedTargets = ordered.length;
  return ordered;
}

function evaluateCandidatePhysics({
  model,
  catalog,
  target,
  targetIndex,
  baseDef,
  baseBoxesSig,
  baseNeighbors,
  baseline,
  baselineRecompError,
  baselineBoxesById,
  baselineBoxFailures,
  baselineRecompBoxesById,
  baselineRecompBoxFailures,
  pairDeclared,
  snapChildren,
  candSpec,
}) {
  const { part: candPart, after, candDef, boxesSig, connSig } = candSpec;
  let candModel;
  let cand;
  let candConn;
  let candBoxes;
  try {
    candModel = clone(model);
    cand = { ...clone(target), ...clone(after) };
    candModel.parts[targetIndex] = cand;
    candConn = partConnectors(cand, candDef);
    candBoxes = partBoxes(cand, candDef);
  } catch (e) {
    return { status: 'rejected', reasons: [`candidate-geometry-failed:${e?.message || String(e)}`] };
  }

  // 1. 3D collision check across all other parts; disallow unsafe allowCollision exceptions when geometry/pose changed.
  const boxesChanged = boxesSig !== baseBoxesSig;
  for (const other of model.parts) {
    if (!other || other.id === target.id) continue;
    const oDef = getDef(catalog, other.part);
    if (!oDef) {
      return { status: 'rejected', reasons: [`unknown-neighbor-def:${other.id}`] };
    }
    let hit;
    try {
      const oConn = partConnectors(other, oDef);
      const oBoxes = partBoxes(other, oDef);
      hit = partsCollide(cand, candDef, candBoxes, other, oDef, oBoxes, { connA: candConn, connB: oConn });
    } catch (e) {
      return { status: 'rejected', reasons: [`geometry-failed:${other.id}:${e?.message || String(e)}`] };
    }
    if (hit) {
      if (!pairDeclared(target.id, other.id)) {
        return { status: 'rejected', reasons: [`overlap:与 ${other.id} 在 [${hit.join(',')}] 发生实体穿模`] };
      }
      if (boxesChanged) {
        return {
          status: 'rejected',
          reasons: [`unsafe-collision-exclusion:姿态/尺寸变化后与 allowCollision 声明对 ${other.id} 发生实体穿模，禁止沿用基线豁免`],
        };
      }
    }
  }

  // 2. Snap index integrity for target and dependent children.
  const snapBroken = snapIndexCheck(candModel, catalog, cand, candDef, candConn);
  if (snapBroken.length) {
    return { status: 'rejected', reasons: [`snap-index-broken:${sample(snapBroken)}`] };
  }
  if (snapChildren.length) {
    const childAnchorError = verifyDependentChildAnchors(target, baseDef, cand, candDef, candConn, snapChildren);
    if (childAnchorError) {
      return { status: 'rejected', reasons: [childAnchorError] };
    }
  }

  // 3. Preserve all baseline direct physical connections.
  const candNeighbors = directNeighbors(candModel, catalog, target.id);
  const lost = baseNeighbors.ids.filter((id) => !candNeighbors.ids.includes(id));
  if (lost.length) {
    return {
      status: 'rejected',
      reasons: [`lost-direct-connection:原直接邻居 ${sample(lost)} 不再扣合`],
      extra: { lostNeighbors: lost, candidateNeighbors: candNeighbors.ids },
    };
  }

  // 4. Full strict validate with zero new errors and zero new warnings.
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
  const uncertain = newInfo.filter((x) => /unverified|uncertain|undecided/i.test(x.code));
  if (uncertain.length) {
    return {
      status: 'unverified',
      reasons: [`motion-or-geometry-unverified:${sample(uncertain.map((x) => x.code))}`],
    };
  }

  // 5. Real assembly solver replay (recompute): no candidate can be feasible if full assembly
  // replay throws, fails box verification, or drifts any part relative to baseline.
  let candRecomp;
  try {
    candRecomp = recompute(clone(candModel), catalog);
  } catch (e) {
    const touchesTarget = Array.isArray(e?.parts) && e.parts.includes(target.id);
    if (!baselineRecompError || touchesTarget) {
      return {
        status: 'rejected',
        reasons: [`recompute-failed:${e?.code || e?.message || String(e)}`],
      };
    }
    return {
      status: 'unverified',
      reasons: [`baseline-recompute-failed:基线存在预存重算失败（${e?.code ? `${e.code}: ` : ''}${e?.message || String(e)}），无法验证完整装配重放`],
    };
  }
  const recompTarget = (candRecomp.parts || []).find((p) => p?.id === target.id);
  if (!recompTarget) {
    return { status: 'rejected', reasons: ['recompute-missing-target'] };
  }
  let recompBoxesSig;
  let recompConnSig;
  try {
    recompBoxesSig = boxesSignature(partBoxes(recompTarget, candDef));
    recompConnSig = connectorsSignature(partConnectors(recompTarget, candDef));
  } catch (e) {
    return { status: 'rejected', reasons: [`recompute-geometry-failed:${e?.message || String(e)}`] };
  }
  if (recompBoxesSig !== boxesSig
    || recompConnSig !== connSig
    || (recompTarget.rot ?? 0) !== (cand.rot ?? 0)
    || (recompTarget.up || '+y') !== (cand.up || '+y')) {
    return {
      status: 'rejected',
      reasons: ['recompute-geometry-drift:经 recompute 重算后几何或朝向与 trial.after 不一致'],
    };
  }
  for (const other of candRecomp.parts || []) {
    if (!other || other.id === target.id) continue;
    const oDef = getDef(catalog, other.part);
    if (!oDef) {
      return {
        status: 'unverified',
        reasons: [`baseline-geometry-unverified:非目标零件 ${other.id} 缺少目录定义 ${String(other.part)}`],
      };
    }
    const baseFailure = baselineBoxFailures.get(other.id) || baselineRecompBoxFailures?.get(other.id);
    if (baseFailure) {
      return {
        status: 'unverified',
        reasons: [`baseline-geometry-unverified:非目标零件 ${other.id} 基线几何无效（${baseFailure}），无法对照重算稳定性`],
      };
    }
    const expectedSig = baselineRecompBoxesById
      ? baselineRecompBoxesById.get(other.id)
      : baselineBoxesById.get(other.id);
    if (expectedSig === undefined) {
      return {
        status: 'unverified',
        reasons: [`baseline-geometry-unverified:非目标零件 ${other.id} 缺失基线几何签名`],
      };
    }
    let otherSig;
    try {
      otherSig = boxesSignature(partBoxes(other, oDef));
    } catch (e) {
      return { status: 'rejected', reasons: [`recompute-non-target-failed:${other.id}:${e?.message || String(e)}`] };
    }
    if (otherSig !== expectedSig) {
      return {
        status: 'rejected',
        reasons: [`recompute-non-target-drift:重算后非目标零件 ${other.id} 几何偏移`],
      };
    }
  }

  const reasons = ['no-new-structural-issues', 'direct-neighbors-preserved', 'snap-indices-valid'];
  if (candPart !== target.part && boxesSig === baseBoxesSig) {
    reasons.push('same-geometry-replacement-needs-visual-check');
  }
  if (candSpec.anchorChanged) {
    reasons.push(`anchor-changed:${candSpec.anchorChangeSummary}`);
  }
  return {
    status: 'feasible',
    reasons,
    extra: { directNeighbors: candNeighbors.ids },
  };
}

function verifyDependentChildAnchors(basePart, baseDef, candPart, candDef, candConn, snapChildren) {
  const baseConn = partConnectors(basePart, baseDef);
  for (const child of snapChildren) {
    if (!isObj(child.snap)) return `child-anchor-invalid:${child.id}`;
    const hasStud = Object.hasOwn(child.snap, 'stud');
    const hasRec = Object.hasOwn(child.snap, 'receptor');
    if (!hasStud && !hasRec) continue; // implicit snap.on is verified by snapIndexCheck via partsConnected
    const under = child.snap.under === true;
    const idx = child.snap.stud;
    if (!Number.isInteger(idx) || idx < 0) return `child-anchor-invalid:${child.id}`;
    const bAnchor = under ? baseConn.receptors[idx] : baseConn.studs[idx];
    const cAnchor = under ? candConn.receptors[idx] : candConn.studs[idx];
    if (!bAnchor || !cAnchor) return `child-anchor-missing:${child.id}#${idx}`;
    if (bAnchor.kind !== cAnchor.kind || bAnchor.dir !== cAnchor.dir) {
      return `child-anchor-changed:${child.id}#${idx}`;
    }
    if (distStuds(bAnchor.pos, cAnchor.pos) > 1e-4) {
      return `child-anchor-moved:${child.id}#${idx}`;
    }
  }
  return null;
}

function quickCollisionOrNeighborHint({
  model,
  catalog,
  target,
  baseBoxesSig,
  baseNeighbors,
  pairDeclared,
  cand,
  candDef,
  candConn,
  candBoxes,
  boxesSig,
}) {
  const boxesChanged = boxesSig !== baseBoxesSig;
  for (const other of model.parts) {
    if (!other || other.id === target.id) continue;
    const oDef = getDef(catalog, other.part);
    if (!oDef) return 1;
    try {
      const oConn = partConnectors(other, oDef);
      const oBoxes = partBoxes(other, oDef);
      const hit = partsCollide(cand, candDef, candBoxes, other, oDef, oBoxes, { connA: candConn, connB: oConn });
      if (hit && (!pairDeclared(target.id, other.id) || boxesChanged)) return 1;
    } catch {
      return 1;
    }
  }
  for (const nid of baseNeighbors.ids) {
    const other = model.parts.find((p) => p?.id === nid);
    const oDef = other && getDef(catalog, other.part);
    if (!other || !oDef) return 1;
    try {
      const oConn = partConnectors(other, oDef);
      const ok = partsConnected(cand, candDef, other, oDef, candConn, oConn)
        || partsConnected(other, oDef, cand, candDef, oConn, candConn);
      if (!ok) return 1;
    } catch {
      return 1;
    }
  }
  return 0;
}

function buildCandidatesForTarget({
  model,
  catalog,
  byId,
  target,
  baseDef,
  baseConn,
  baseBoxesSig,
  baseConnSig,
  baseNeighbors,
  snapChildren,
  resolvedBaselineSnap,
  pairDeclared,
  candList,
  stats,
  staticTrials,
  fieldGuard = null,
  fieldBlocked = null,
}) {
  const basePose = poseOf(target);
  const baseCenter = partCenter(target, baseDef);
  const baseRot = target.rot ?? 0;
  const baseUp = target.up || '+y';
  const targetSnot = Number.isInteger(target.snot) ? target.snot : 0;
  const hasChildDep = snapChildren.length > 0;
  const isInitiallySnapped = Boolean(isObj(target.snap) && typeof target.snap.on === 'string' && target.snap.on);
  const hasExplicitIdx = isInitiallySnapped && Object.hasOwn(target.snap, 'stud') && Object.hasOwn(target.snap, 'receptor');
  const effectiveSnap = hasExplicitIdx
    ? {
      on: target.snap.on,
      stud: target.snap.stud,
      receptor: target.snap.receptor,
      under: target.snap.under === true,
    }
    : (resolvedBaselineSnap ? { on: target.snap.on, ...resolvedBaselineSnap } : null);
  const hasBaselineAlong = isInitiallySnapped && Object.hasOwn(target.snap, 'along');
  const baselineAlong = hasBaselineAlong ? target.snap.along : undefined;
  const canChangeAnchor = !hasChildDep
    && (!isInitiallySnapped || !hasExplicitIdx || target.status === 'inferred' || target.status === 'uncertain');

  const allowedParents = [];
  if (isInitiallySnapped) {
    const parent = byId.get(target.snap.on);
    const pDef = parent && getDef(catalog, parent.part);
    if (parent && pDef && !snapDependsOn(parent.id, target.id, byId)) {
      const under = effectiveSnap ? effectiveSnap.under : (target.snap.under === true);
      allowedParents.push({
        parent,
        pDef,
        pConn: partConnectors(parent, pDef),
        allowUnderFalse: !under,
        allowUnderTrue: under,
      });
    }
  } else {
    for (const nid of [...baseNeighbors.ids].sort()) {
      const parent = byId.get(nid);
      const pDef = parent && getDef(catalog, parent.part);
      if (!parent || !pDef) continue;
      if (snapDependsOn(parent.id, target.id, byId)) continue;
      const pConn = partConnectors(parent, pDef);
      const underFalseConnected = pConn.studs.some((s) => baseConn.receptors.some((r) => connectorPairMatches(s, r)));
      const underTrueConnected = baseConn.studs.some((s) => pConn.receptors.some((r) => connectorPairMatches(s, r)));
      if (!underFalseConnected && !underTrueConnected) continue;
      allowedParents.push({
        parent,
        pDef,
        pConn,
        allowUnderFalse: underFalseConnected,
        allowUnderTrue: underTrueConnected,
      });
    }
  }

  const probeCache = new Map();
  const probeConnectors = (candPart, candDef, rot, up) => {
    const key = `${candPart}\u0000${rot}\u0000${up}`;
    if (!probeCache.has(key)) {
      probeCache.set(key, partConnectors({ id: '_probe', part: candPart, at: [0, 0, 0], rot, up, snot: 0 }, candDef));
    }
    return probeCache.get(key);
  };

  const seenGeomKeys = new Set();
  const buckets = { replace: [], rotate: [], move: [], combined: [] };
  const designs = [
    { part: target.part, candidateIndex: -1 },
    ...candList.map((part, idx) => ({ part, candidateIndex: idx })),
  ];

  for (const { part: candPart, candidateIndex } of designs) {
    if (fieldGuard?.bailed) break;
    const isReplacement = candPart !== target.part;
    const candDef = getDef(catalog, candPart);
    if (isReplacement) {
      if (!candDef) {
        staticTrials.push({
          partId: target.id,
          kind: 'replace',
          before: basePose,
          after: { ...basePose, part: candPart },
          status: 'rejected',
          reasons: [`unknown-candidate:目录里没有零件 ${candPart}`],
        });
        continue;
      }
      const candProbe = { ...target, part: candPart };
      if (!finiteDefinition(candProbe, candDef)) {
        staticTrials.push({
          partId: target.id,
          kind: 'replace',
          before: basePose,
          after: { ...basePose, part: candPart },
          status: 'rejected',
          reasons: [`invalid-definition:候选 ${candPart} 的目录定义不是有限/已知值`],
        });
        continue;
      }
      if (!isTrialGeometrySupported(candProbe, candDef) || candDef.occupies === false || candDef.offGrid === true) {
        stats.skippedUnsupported += 1;
        staticTrials.push({
          partId: target.id,
          kind: 'replace',
          before: basePose,
          after: { ...basePose, part: candPart },
          status: 'unverified',
          reasons: [`specialized-geometry-abstain:候选 ${candPart} 属于特殊/未核实几何，自动试算弃权`],
        });
        continue;
      }
    }

    const designCandidates = [];
    const rots = hasChildDep
      ? [baseRot]
      : [baseRot, ...ROTS.filter((r) => r !== baseRot)];

    const maxShift = MAX_SHIFT_STUDS
      + 0.5 * Math.max(Math.abs(candDef.size[0] - baseDef.size[0]), Math.abs(candDef.size[1] - baseDef.size[1]));
    const maxAnchorRadius = maxShift + 0.5 * Math.max(candDef.size[0], candDef.size[1]) + 1.0;

    const considerPlacement = (snapped, meta) => {
      if (fieldGuard?.bailed) return;
      if (!validSnappedCoords(snapped)) return;
      const candObj = { ...clone(target), ...snapped };
      let candBoxes;
      let candConn;
      try {
        candBoxes = partBoxes(candObj, candDef);
        candConn = partConnectors(candObj, candDef);
      } catch {
        return;
      }
      const boxesSig = boxesSignature(candBoxes);
      const connSig = connectorsSignature(candConn);
      if (!isReplacement && boxesSig === baseBoxesSig && connSig === baseConnSig) {
        stats.noOps += 1;
        return;
      }

      // 字段级预检必须在去重与上限截断之前执行：未授权字段的候选不占用候选名额，
      // 也不消耗真实试算预算；范围外姿态从不成为候选，不计入字段检查。
      let fieldPrecheck = null;
      if (fieldGuard && fieldGuard.active) {
        const preCenter = partCenter(candObj, candDef);
        if (distStuds(preCenter, baseCenter) > maxShift + 1e-6) return;
        const preAfterPose = poseOf(target, snapped);
        const verdict = fieldGuard.checkCandidate(
          [{ partId: target.id, after: preAfterPose }],
          { targetId: target.id }
        );
        if (verdict.status === 'blocked') {
          noteFieldBlock(fieldBlocked, verdict.violations);
          return;
        }
        if (verdict.status !== 'ok') return;
        fieldPrecheck = { afterPose: preAfterPose, deltas: verdict.deltas };
      }

      const geomKey = JSON.stringify([target.id, candPart, boxesSig, connSig]);
      if (seenGeomKeys.has(geomKey)) {
        stats.duplicates += 1;
        return;
      }
      seenGeomKeys.add(geomKey);

      const candCenter = partCenter(candObj, candDef);
      const shift = distStuds(candCenter, baseCenter);
      if (shift > maxShift + 1e-6) return;

      const afterPose = fieldPrecheck ? fieldPrecheck.afterPose : poseOf(target, snapped);
      const orientChanged = afterPose.rot !== basePose.rot || afterPose.up !== basePose.up;
      const posChanged = afterPose.at[0] !== basePose.at[0]
        || afterPose.at[1] !== basePose.at[1]
        || afterPose.at[2] !== basePose.at[2]
        || (afterPose.snot ?? 0) !== (basePose.snot ?? 0);

      let kind;
      if (isReplacement) {
        kind = (!orientChanged && !posChanged) ? 'replace' : 'combined';
      } else if (orientChanged) {
        kind = (!meta.anchorChanged || shift <= 0.75) ? 'rotate' : 'combined';
      } else {
        kind = 'move';
      }

      const isOneStud = !isReplacement && !orientChanged && Math.abs(shift - 1) <= 0.15;
      const cheapHint = quickCollisionOrNeighborHint({
        model, catalog, target, baseBoxesSig, baseNeighbors, pairDeclared,
        cand: candObj, candDef, candConn, candBoxes, boxesSig,
      });

      designCandidates.push({
        part: candPart,
        candDef,
        after: afterPose,
        before: basePose,
        kind,
        boxesSig,
        connSig,
        shift: r6(shift),
        isOneStud,
        orientChanged,
        posChanged,
        anchorChanged: meta.anchorChanged,
        anchorChangeSummary: meta.anchorChangeSummary || null,
        candidateIndex,
        cheapHint,
        ...(fieldPrecheck ? { fieldDeltas: fieldPrecheck.deltas } : {}),
        afterKey: JSON.stringify([afterPose.part, afterPose.at, afterPose.rot, afterPose.up, afterPose.snot ?? 0, afterPose.snap ?? null]),
      });
    };

    const buildDerivedSnapRecord = (parentId, studIdx, recIdx, under, snappedRot, snappedUp, { anchorChanged, sameBaselineAnchor }) => {
      const rec = {
        on: parentId,
        stud: studIdx,
        receptor: recIdx,
        ...(under ? { under: true } : {}),
      };
      const isNewOrChanged = !isInitiallySnapped || !hasExplicitIdx || anchorChanged;
      if (isNewOrChanged || (isInitiallySnapped && Object.hasOwn(target.snap, 'rot')) || snappedRot !== baseRot) {
        rec.rot = snappedRot;
      }
      if (isNewOrChanged || (isInitiallySnapped && Object.hasOwn(target.snap, 'up')) || snappedUp !== baseUp) {
        rec.up = snappedUp;
      }
      if (sameBaselineAnchor && hasBaselineAlong) {
        rec.along = baselineAlong;
      }
      return rec;
    };

    if (hasChildDep) {
      // Child dependencies prohibit changing pose or position; only same-pose replacement is allowed.
      if (isReplacement) {
        let resolvedSnap = target.snap ? normalizeSnapRecord(target.snap) : undefined;
        if (isInitiallySnapped && !hasExplicitIdx && effectiveSnap) {
          resolvedSnap = buildDerivedSnapRecord(
            target.snap.on, effectiveSnap.stud, effectiveSnap.receptor, effectiveSnap.under, baseRot, baseUp,
            { anchorChanged: false, sameBaselineAnchor: true }
          );
        }
        considerPlacement({
          part: candPart,
          at: [...target.at],
          rot: baseRot,
          up: baseUp,
          ...(target.snot !== undefined ? { snot: target.snot } : {}),
          ...(resolvedSnap !== undefined ? { snap: resolvedSnap } : {}),
        }, { anchorChanged: false });
      }
    } else {
      // Same-pose in-place replacement when NOT implicitly snapped (implicit snaps must go through snapPart
      // below so they emit an explicit matching stud/receptor pair instead of bare { on }!).
      if (isReplacement && (!isInitiallySnapped || hasExplicitIdx)) {
        const preservedSnap = target.snap ? normalizeSnapRecord(target.snap) : undefined;
        considerPlacement({
          part: candPart,
          at: [...target.at],
          rot: baseRot,
          up: baseUp,
          ...(target.snot !== undefined ? { snot: target.snot } : {}),
          ...(preservedSnap !== undefined ? { snap: preservedSnap } : {}),
        }, { anchorChanged: false });
      }

      for (const { parent, pDef, pConn, allowUnderFalse, allowUnderTrue } of allowedParents) {
        const modes = [];
        if (allowUnderFalse) modes.push({ under: false, anchors: pConn.studs || [] });
        if (allowUnderTrue) modes.push({ under: true, anchors: pConn.receptors || [] });

        for (const { under, anchors } of modes) {
          let filteredAnchors;
          if (isInitiallySnapped && hasExplicitIdx && !canChangeAnchor) {
            const explicitAnchor = anchors[target.snap.stud];
            filteredAnchors = explicitAnchor ? [explicitAnchor] : [];
          } else {
            filteredAnchors = anchors
              .filter((a) => {
                if (under && a.kind === 'antistud' && a.i === -1 && a.k === -1) {
                  return effectiveSnap && effectiveSnap.stud === a.index;
                }
                if (!UPS.includes(a.dir)) return false;
                if (a.dir !== baseUp && !isSnotDirection(baseUp)) return false;
                return distStuds(a.pos, baseCenter) <= maxAnchorRadius;
              })
              .sort((a, b) => {
                const aSameDir = a.dir === baseUp ? 0 : 1;
                const bSameDir = b.dir === baseUp ? 0 : 1;
                if (aSameDir !== bSameDir) return aSameDir - bSameDir;
                const aExact = effectiveSnap && effectiveSnap.stud === a.index ? 0 : 1;
                const bExact = effectiveSnap && effectiveSnap.stud === b.index ? 0 : 1;
                if (aExact !== bExact) return aExact - bExact;
                return distStuds(a.pos, baseCenter) - distStuds(b.pos, baseCenter) || a.index - b.index;
              })
              .slice(0, MAX_ANCHORS_PER_PARENT);
          }

          for (const pAnchor of filteredAnchors) {
            const targetUp = UPS.includes(pAnchor.dir) ? pAnchor.dir : baseUp;
            for (const rot of rots) {
              const probeConn = probeConnectors(candPart, candDef, rot, targetUp);
              const childAnchors = under ? (probeConn.studs || []) : (probeConn.receptors || []);
              const recList = (isInitiallySnapped && hasExplicitIdx && !canChangeAnchor)
                ? (childAnchors[target.snap.receptor] ? [childAnchors[target.snap.receptor]] : [])
                : childAnchors;

              for (const cAnchor of recList) {
                if (!under && cAnchor.kind === 'antistud' && cAnchor.i === -1 && cAnchor.k === -1) {
                  if (!(effectiveSnap && effectiveSnap.receptor === cAnchor.index)) continue;
                }
                const pairOk = under ? placementPairOk(cAnchor, pAnchor) : placementPairOk(pAnchor, cAnchor);
                if (!pairOk) continue;

                const sameBaselineAnchor = Boolean(
                  effectiveSnap
                  && pAnchor.index === effectiveSnap.stud
                  && cAnchor.index === effectiveSnap.receptor
                  && effectiveSnap.under === under
                );
                const anchorChanged = isInitiallySnapped && hasExplicitIdx ? !sameBaselineAnchor : false;
                if (isInitiallySnapped && anchorChanged && !canChangeAnchor) continue;

                let snapped;
                try {
                  snapped = snapPart(
                    parent,
                    pDef,
                    pAnchor.index,
                    {
                      part: candPart,
                      rot,
                      up: targetUp,
                      ...(target.connectorFrame ? { connectorFrame: target.connectorFrame } : {}),
                    },
                    candDef,
                    cAnchor.index,
                    {
                      under,
                      ...(sameBaselineAnchor && hasBaselineAlong ? { along: baselineAlong } : {}),
                    }
                  );
                } catch {
                  continue;
                }

                if (targetSnot !== 0 && targetUp === baseUp) {
                  snapped = applySnotDepth(snapped, targetSnot, targetUp);
                } else if (target.snot === undefined) {
                  delete snapped.snot;
                }

                snapped.snap = buildDerivedSnapRecord(
                  parent.id, pAnchor.index, cAnchor.index, under, snapped.rot, snapped.up,
                  { anchorChanged, sameBaselineAnchor }
                );

                considerPlacement(snapped, {
                  anchorChanged,
                  anchorChangeSummary: anchorChanged
                    ? `${effectiveSnap.stud}/${effectiveSnap.receptor}->${pAnchor.index}/${cAnchor.index}`
                    : null,
                });
              }
            }
          }
        }
      }
    }

    const byKind = { replace: [], rotate: [], move: [], combined: [] };
    for (const item of designCandidates) byKind[item.kind].push(item);

    for (const kind of KIND_ORDER) {
      const list = byKind[kind];
      list.sort((a, b) => a.cheapHint - b.cheapHint
        || Number(a.anchorChanged) - Number(b.anchorChanged)
        || Number(b.isOneStud) - Number(a.isOneStud)
        || a.shift - b.shift
        || Number(a.orientChanged) - Number(b.orientChanged)
        || a.afterKey.localeCompare(b.afterKey));
      const limit = kind === 'replace' ? list.length : MAX_CANDIDATES_PER_DESIGN;
      const kept = list.slice(0, limit);
      stats.combinatoricsTruncated += Math.max(0, list.length - kept.length);
      buckets[kind].push(...kept);
    }
  }

  for (const kind of KIND_ORDER) {
    buckets[kind].sort((a, b) => a.cheapHint - b.cheapHint
      || a.candidateIndex - b.candidateIndex
      || Number(a.anchorChanged) - Number(b.anchorChanged)
      || Number(b.isOneStud) - Number(a.isOneStud)
      || a.shift - b.shift
      || a.afterKey.localeCompare(b.afterKey));
  }
  return buckets;
}

function isSnotDirection(up) {
  return up === '+x' || up === '-x' || up === '+z' || up === '-z';
}

/**
 * Phase 36 (A): 单实例零件替换、旋转与扣合微调物理试算。
 *
 * @param {object} model 只读模型对象
 * @param {object} catalog 只读合并目录 `{ parts, colors }`
 * @param {Array<{partId: string, candidates?: string[]}>} requests 目标实例及可选替换件号
 * @param {{maxTrials?: number}} [options]
 * @returns {object}
 */
export function trialCorrections(model, catalog, requests, options = {}) {
  const errors = [];
  const warnings = [];
  const trials = [];
  const exclusions = [];
  const stats = {
    format: CORRECTION_TRIALS_FORMAT,
    baseline: null,
    requestedTargets: 0,
    requestedCandidates: 0,
    eligibleTargets: 0,
    excludedTargets: 0,
    protectedExcluded: 0,
    evaluated: 0,
    truncated: 0,
    combinatoricsTruncated: 0,
    duplicates: 0,
    noOps: 0,
    skippedUnsupported: 0,
    budget: DEFAULT_MAX_TRIALS,
    byStatus: { feasible: 0, rejected: 0, unverified: 0 },
    byKind: { move: 0, rotate: 0, replace: 0, combined: 0 },
    changedModelParts: 0,
  };

  const pushExclusion = (partId, code, msg) => {
    stats.excludedTargets += 1;
    if (exclusions.length < MAX_EXCLUSIONS) {
      exclusions.push({ partId, code, msg });
    }
  };

  let fieldGuard = { active: false };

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

  if (!isObj(model) || !Array.isArray(model.parts)) {
    errors.push(issue('invalid-model', 'model 必须是含 parts 数组的对象'));
    return finish();
  }
  if (!isObj(catalog) || !isObj(catalog.parts)) {
    errors.push(issue('invalid-catalog', 'catalog 必须是含合并后 parts 表的对象'));
    return finish();
  }
  if (!Array.isArray(requests)) {
    errors.push(issue('invalid-requests', 'requests 必须是 [{ partId, candidates? }, ...] 数组'));
    return finish();
  }
  if (options !== undefined && !isObj(options)) {
    errors.push(issue('invalid-options', 'options 必须是对象或省略'));
    return finish();
  }
  if (isObj(options)) {
    fieldGuard = createFieldGuard(model, catalog, options);
    if (fieldGuard.active) {
      for (const w of fieldGuard.warnings) warnings.push(w);
    }
    if (fieldGuard.active && !fieldGuard.ok) {
      for (const e of fieldGuard.errors) errors.push(e);
      return finish();
    }
  }
  const maxTrialsRaw = options.maxTrials !== undefined ? options.maxTrials : DEFAULT_MAX_TRIALS;
  let maxTrials = DEFAULT_MAX_TRIALS;
  if (Number.isInteger(maxTrialsRaw) && maxTrialsRaw >= 0 && maxTrialsRaw <= MAX_TRIALS_LIMIT) {
    maxTrials = maxTrialsRaw;
    if (maxTrials === 0) {
      warnings.push(issue('trial-budget-zero', 'maxTrials=0：基线仍会校验，但不生成或执行任何修正试算'));
    }
  } else {
    errors.push(issue('invalid-max-trials', `maxTrials 必须是 0..${MAX_TRIALS_LIMIT} 的整数，收到 ${JSON.stringify(maxTrialsRaw)}；拒绝试算（fail closed）`));
    maxTrials = 0;
  }
  stats.budget = maxTrials;

  const normalizedRequests = normalizeRequests(requests, errors, stats);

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
  warnings.push(issue('evidence-not-geometry', '照片/置信度等可见证据字段不参与物理几何通过判定'));

  if (errors.length > 0 && !baselineOk) {
    return finish();
  }
  if (!baseline || !baselineOk) {
    return finish();
  }
  if (stats.budget === 0 && normalizedRequests.length === 0) {
    return finish();
  }

  const byId = new Map();
  const indexById = new Map();
  for (let i = 0; i < model.parts.length; i++) {
    const p = model.parts[i];
    if (isObj(p) && typeof p.id === 'string' && p.id && !byId.has(p.id)) {
      byId.set(p.id, p);
      indexById.set(p.id, i);
    }
  }
  const declared = declaredCollisionPairs(model);
  const pairDeclared = (a, b) => declared.has([a, b].sort().join('|'));
  const indices = buildModelIndices(model);
  const groundY = model.parts.length
    ? model.parts.reduce((mn, p) => (isObj(p) && Array.isArray(p.at) && finite(p.at[1]) && p.at[1] < mn ? p.at[1] : mn), Infinity)
    : 0;

  const baselineBoxCollection = collectModelBoxSignatures(model.parts, catalog);
  const baselineBoxesById = baselineBoxCollection.byId;
  const baselineBoxFailures = baselineBoxCollection.failures;
  if (baselineBoxFailures.size) {
    const firstFailures = [...baselineBoxFailures.entries()].slice(0, 4).map(([id, msg]) => `${id}:${msg}`);
    warnings.push(issue('baseline-box-signature-failed', `基线部分零件包围盒生成失败（${sample(firstFailures)}），受影响重算无法通过`));
  }
  let baselineRecomp = null;
  let baselineRecompError = null;
  try {
    baselineRecomp = recompute(clone(model), catalog);
  } catch (e) {
    baselineRecompError = e;
    warnings.push(issue('baseline-recompute-failed', `基线装配重算存在预存失败（${e?.code ? `${e.code}: ` : ''}${e?.message || String(e)}）：完整重放校验将对受影响试算保持 unverified`));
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

  const targetQueues = [];
  const staticTrials = [];

  for (const req of normalizedRequests) {
    const target = byId.get(req.partId);
    if (!target) {
      errors.push(issue('unknown-part-id', `request 指向模型里不存在的零件 id ${req.partId}`, { partId: req.partId }));
      pushExclusion(req.partId, 'unknown-part-id', '模型里不存在该零件 id');
      continue;
    }

    for (const badCand of req.invalidCandidates) {
      staticTrials.push({
        partId: target.id,
        kind: 'replace',
        before: poseOf(target),
        after: poseOf(target),
        status: 'rejected',
        reasons: [`invalid-candidate:候选件号必须是非空字符串（收到 ${JSON.stringify(badCand)}）`],
      });
    }

    const protReason = getProtectionReason(target, indices);
    if (protReason) {
      stats.protectedExcluded += 1;
      pushExclusion(target.id, 'protected-part', `受保护/已确认/锁定零件不参与自动试算（${protReason}）`);
      continue;
    }

    // scoped 模式下补齐单件引擎原本未读取的 user-confirmed lockedFacts / 显式组锁 / 容器锁保护。
    if (fieldGuard.active) {
      const guardLock = fieldGuard.lockedReason(target.id);
      if (guardLock) {
        stats.protectedExcluded += 1;
        pushExclusion(target.id, 'protected-part', `受保护/已确认/锁定零件不参与自动试算（${guardLock}）`);
        continue;
      }
    }

    if (indices.mechOrSubMap.has(target.id)) {
      pushExclusion(target.id, 'mechanism-or-subassembly-excluded', `机构/子组件/挂接件不参与自动试算（${indices.mechOrSubMap.get(target.id)}）`);
      continue;
    }

    const baseDef = getDef(catalog, target.part);
    if (!baseDef || !finiteDefinition(target, baseDef)) {
      pushExclusion(target.id, 'invalid-baseline-definition', `原件 ${target.part} 缺失有效目录定义`);
      continue;
    }

    if (!isTrialGeometrySupported(target, baseDef) || baseDef.occupies === false || baseDef.offGrid === true || target.allowFloat === true) {
      pushExclusion(target.id, 'specialized-geometry-abstain', `原件 ${target.part} 属于特殊/未核实/浮空豁免几何，自动试算弃权`);
      continue;
    }

    if (target.snap !== undefined) {
      if (!isObj(target.snap) || typeof target.snap.on !== 'string' || !target.snap.on) {
        pushExclusion(target.id, 'baseline-snap-index-broken', '基线 snap 声明结构残缺，拒绝在损坏锚点上继续试算');
        continue;
      }
      if (Object.hasOwn(target.snap, 'rot') && !ROTS.includes(target.snap.rot)) {
        pushExclusion(target.id, 'baseline-snap-index-broken', `基线 snap.rot=${JSON.stringify(target.snap.rot)} 非法`);
        continue;
      }
      if (Object.hasOwn(target.snap, 'up') && !UPS.includes(target.snap.up)) {
        pushExclusion(target.id, 'baseline-snap-index-broken', `基线 snap.up=${JSON.stringify(target.snap.up)} 非法`);
        continue;
      }
      if (Object.hasOwn(target.snap, 'along') && !finite(target.snap.along)) {
        pushExclusion(target.id, 'baseline-snap-index-broken', `基线 snap.along=${JSON.stringify(target.snap.along)} 非法`);
        continue;
      }
      if (Object.hasOwn(target.snap, 'rot') && target.snap.rot !== (target.rot ?? 0)) {
        pushExclusion(target.id, 'baseline-snap-index-broken', `基线 snap.rot (${target.snap.rot}) 与实例 rot (${target.rot ?? 0}) 不一致`);
        continue;
      }
      if (Object.hasOwn(target.snap, 'up') && target.snap.up !== (target.up || '+y')) {
        pushExclusion(target.id, 'baseline-snap-index-broken', `基线 snap.up (${target.snap.up}) 与实例 up (${target.up || '+y'}) 不一致`);
        continue;
      }
    }

    let baseConn;
    let baseBoxes;
    try {
      baseConn = partConnectors(target, baseDef);
      baseBoxes = partBoxes(target, baseDef);
    } catch (e) {
      pushExclusion(target.id, 'target-geometry-failed', `基线零件几何构造失败：${e?.message || String(e)}`);
      continue;
    }

    const snapBroken = snapIndexCheck(model, catalog, target, baseDef, baseConn);
    if (snapBroken.length) {
      pushExclusion(target.id, 'baseline-snap-index-broken', `基线 snap 接口索引损坏：${sample(snapBroken)}`);
      continue;
    }

    const baseBoxesSig = boxesSignature(baseBoxes);
    let resolvedBaselineSnap = null;
    if (isObj(target.snap) && typeof target.snap.on === 'string' && target.snap.on) {
      const parent = byId.get(target.snap.on);
      const pDef = parent && getDef(catalog, parent.part);
      if (!parent || !pDef) {
        pushExclusion(target.id, 'baseline-snap-index-broken', `基线 snap.on 父件 ${target.snap.on} 缺失`);
        continue;
      }
      const hasExplicit = Object.hasOwn(target.snap, 'stud') && Object.hasOwn(target.snap, 'receptor');
      if (!hasExplicit) {
        const implicitMatches = resolveBaselineImplicitSnap(target, baseDef, baseBoxesSig, parent, pDef);
        if (!implicitMatches.length) {
          pushExclusion(target.id, 'implicit-snap-unresolvable', `隐式 snap.on="${target.snap.on}" 在当前偏置位姿下无法匹配唯一一致的连接器对，拒绝回退 stud 0`);
          continue;
        }
        resolvedBaselineSnap = implicitMatches[0];
      } else if (Object.hasOwn(target.snap, 'along')) {
        // Explicit snap with along: verify along is supported and reproduces baseline boxes.
        let alongBoxesSig = null;
        try {
          const snapped = snapPart(
            parent,
            pDef,
            target.snap.stud,
            {
              part: target.part,
              rot: target.rot ?? 0,
              up: target.up || '+y',
              ...(target.connectorFrame ? { connectorFrame: target.connectorFrame } : {}),
            },
            baseDef,
            target.snap.receptor,
            { under: target.snap.under === true, along: target.snap.along }
          );
          if (Number.isInteger(target.snot) && target.snot !== 0) {
            const snotAdjusted = applySnotDepth(snapped, target.snot, target.up || '+y');
            alongBoxesSig = boxesSignature(partBoxes({ ...target, ...snotAdjusted }, baseDef));
          } else {
            alongBoxesSig = boxesSignature(partBoxes({ ...target, ...snapped }, baseDef));
          }
        } catch {
          alongBoxesSig = null;
        }
        if (alongBoxesSig !== baseBoxesSig) {
          pushExclusion(target.id, 'baseline-snap-index-broken', `基线 snap.along=${target.snap.along} 与实际几何不一致或不受支持`);
          continue;
        }
      }
    }

    const baseNeighbors = directNeighbors(model, catalog, target.id);
    const snapChildren = (indices.snapChildrenMap.get(target.id) || []).map((id) => byId.get(id)).filter(Boolean);
    const hasSnapTie = Boolean(target.snap?.on) || snapChildren.length > 0;
    if (!baseNeighbors.ids.length && !hasSnapTie) {
      const atGround = Array.isArray(target.at) && target.at[1] === groundY;
      pushExclusion(
        target.id,
        atGround ? 'ground-only-no-connector-evidence' : 'no-connector-evidence',
        atGround
          ? '零件仅停留在地面层且无任何直接物理连接器邻居，缺少约束证据，不能自动放行'
          : '零件在基线中无直接物理邻居或 snap 连接，缺少连接证据'
      );
      continue;
    }

    if (snapChildren.length && req.candidates.length === 0) {
      pushExclusion(
        target.id,
        'child-dependency-no-move',
        `零件被 ${sample(snapChildren.map((c) => c.id))} 作为 snap.on 父件依赖，禁止移动或旋转，且未指定替换候选`
      );
      continue;
    }

    stats.eligibleTargets += 1;
    const baseConnSig = connectorsSignature(baseConn);
    const fieldBlocked = createFieldBlockCounter();
    const buckets = buildCandidatesForTarget({
      model,
      catalog,
      byId,
      target,
      baseDef,
      baseBoxesSig,
      baseConnSig,
      baseConn,
      baseNeighbors,
      snapChildren,
      resolvedBaselineSnap,
      pairDeclared,
      candList: req.candidates,
      stats,
      staticTrials,
      fieldGuard: fieldGuard.active ? fieldGuard : null,
      fieldBlocked,
    });
    if (fieldGuard.active && fieldGuard.bailed) break;

    const totalForTarget = KIND_ORDER.reduce((sum, k) => sum + buckets[k].length, 0);
    if (totalForTarget === 0) {
      if (fieldGuard.active && fieldBlocked.candidates > 0) {
        pushExclusion(
          target.id,
          'field-constraints-blocked',
          `字段约束阻止了全部 ${fieldBlocked.candidates} 个候选（禁止字段：${describeFieldBlock(fieldBlocked)}）`
        );
      } else {
        pushExclusion(
          target.id,
          snapChildren.length ? 'child-dependency-no-feasible-candidates' : 'no-plausible-variations',
          snapChildren.length
            ? '受子件 snap 依赖约束，无合法非空替换候选可试算'
            : '未生成与基线有差异的合法局部扣合/旋转/替换候选'
        );
      }
      continue;
    }

    targetQueues.push({
      target,
      targetIndex: indexById.get(target.id),
      baseDef,
      baseBoxesSig,
      baseNeighbors,
      snapChildren,
      buckets,
      kindCursor: 0,
    });
  }

  if (fieldGuard.active && fieldGuard.bailed) {
    for (const e of fieldGuard.bailIssues) errors.push(e);
    return finish();
  }

  if (maxTrials === 0) {
    // 契约规定 maxTrials=0 不生成任何试算条目，但需披露被预算截断的候选数。
    const queuedCount = targetQueues.reduce(
      (sum, q) => sum + KIND_ORDER.reduce((s, k) => s + q.buckets[k].length, 0),
      0
    );
    stats.truncated = queuedCount;
    if (queuedCount > 0) {
      warnings.push(issue('trials-truncated', `maxTrials=0，共有 ${queuedCount} 个候选变体因零预算未执行试算`));
    }
    if (stats.protectedExcluded > 0) {
      warnings.push(issue('protected-excluded', `已排除 ${stats.protectedExcluded} 个受保护/确认/锁定目标`));
    }
    return finish();
  }

  const rawTrials = [...staticTrials];
  let progress = true;
  while (stats.evaluated < maxTrials && progress) {
    progress = false;
    for (const q of targetQueues) {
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

      const verdict = evaluateCandidatePhysics({
        model,
        catalog,
        target: q.target,
        targetIndex: q.targetIndex,
        baseDef: q.baseDef,
        baseBoxesSig: q.baseBoxesSig,
        baseNeighbors: q.baseNeighbors,
        baseline,
        baselineRecompError,
        baselineBoxesById,
        baselineBoxFailures,
        baselineRecompBoxesById,
        baselineRecompBoxFailures,
        pairDeclared,
        snapChildren: q.snapChildren,
        candSpec: picked,
      });

      const record = {
        partId: q.target.id,
        kind: picked.kind,
        before: picked.before,
        after: picked.after,
        status: verdict.status,
        reasons: verdict.reasons.slice(0, MAX_REASONS),
        identityAccepted: false,
      };
      if (fieldGuard.active && verdict.status === 'feasible' && Array.isArray(picked.fieldDeltas)) {
        record.fieldDeltas = picked.fieldDeltas.map((d) => ({ partId: d.partId, fields: [...d.fields] }));
      }
      if (picked.anchorChanged) {
        record.anchorChanged = true;
        record.anchorChange = picked.anchorChangeSummary;
      }
      if (verdict.extra) Object.assign(record, verdict.extra);
      rawTrials.push(record);
    }
  }

  const remainingQueued = targetQueues.reduce(
    (sum, q) => sum + KIND_ORDER.reduce((s, k) => s + q.buckets[k].length, 0),
    0
  );
  stats.truncated = remainingQueued;
  if (remainingQueued > 0) {
    warnings.push(issue('trials-truncated', `试算预算 maxTrials=${maxTrials} 已用尽，另有 ${remainingQueued} 个候选未执行物理校验`));
  }
  if (stats.protectedExcluded > 0) {
    warnings.push(issue('protected-excluded', `已排除 ${stats.protectedExcluded} 个受保护/确认/锁定目标，未对它们生成物理改动`));
  }

  for (let i = 0; i < rawTrials.length; i++) {
    const t = rawTrials[i];
    trials.push({
      trialId: `trial-${String(i + 1).padStart(3, '0')}`,
      ...t,
      identityAccepted: false,
    });
  }

  return finish();
}
