/**
 * @fileoverview Phase 37 Task B: Geometric multi-view photo-residual comparison for
 * rigid group correction trials under immutable Phase 35 baseline cameras.
 *
 * Pure synchronous CPU algorithm: zero I/O, zero timestamps, zero randomness, zero
 * input mutation, bounded work, and no dense buffers in returned reports.
 *
 * Reuses Phase 36's immutable baseline camera registration (`prepareContexts`),
 * single-projection per-view rasterization (`evaluateTargetOnView`), and view-
 * independence voting (`summarizeComparison`), extended to rigid member sets:
 * - Union of member ownership in ONE projection per view (no per-member sums,
 *   no double-counting, no credit for swapping owners on unchanged silhouettes).
 * - Group tie & anti-hiding guards: internal group-only seams/ties resolve as
 *   group-owned while bystander ties (`-2` with any non-member) remain excluded;
 *   whole-group hidden/sliver-only projections (`candUniqueFgPixels < minCandidateVisiblePixels`)
 *   and hiding any removed member behind bystanders or other parts (`candidate-member-hidden`)
 *   are conservatively blocked from voting `'support'`.
 * - Full trial provenance & metric stud-space (`PLATE = 0.4`) rigid-body
 *   verification via `rotateLocalVec` and `partCenter` + `partBoxes`.
 */

import { partBoxes } from '../core.js';
import { PLATE, partCenter, rotateLocalVec } from '../geom/transforms.js';
import { isAngledRestSpec } from '../geom/angled-subassembly.js';
import { REGISTER_PAD, buildWarpTransformStep } from '../photos/register-views.js';
import {
  createBaselineProjectionFrame,
  projectVisibleOwnersWithFrame,
} from './visibility.js';
import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  VALID_ROTS,
  VALID_UPS,
  createIssueSink,
  evaluateTargetOnView,
  isFiniteNum,
  isPlainObject,
  makeFailedComparison,
  prepareContexts,
  resolveCatalogPartsMap,
  summarizeComparison,
  validateModel,
} from './correction-evidence.js';

export const GROUP_EVIDENCE_FORMAT = 'brickkit-group-evidence/1';
export const GROUP_EVIDENCE_VERSION = '1.0';

export const GROUP_EVIDENCE_THRESHOLDS = Object.freeze({
  ...CORRECTION_EVIDENCE_THRESHOLDS,
  maxGroupMembers: 512,
  /** Minimum visible non-group baseline pixels required to audit registration support alignment. */
  minCameraConsistencyNonGroupPixels: 16,
  /** Registered non-group foreground excess outside photo mask before comparing against declared witness (2.0%). */
  minRegNonGroupExcessRatio: 0.02,
  /** Maximum registered whole-silhouette bounding-box IoU for witness ambiguity triggers. */
  maxRegBBoxIoUForWitnessAmbiguity: 0.96,
  /** Maximum non-group excess ratio permitted for a clean declared-view alignment witness (1.5%). */
  maxDeclaredWitnessExcessRatio: 0.015,
  /** Declared-view non-group excess must cut registered excess by at least half. */
  declaredWitnessRatioFactor: 0.5,
  /** Minimum whole-silhouette bounding-box IoU gain for declared-view witness over registered pose. */
  minDeclaredBBoxIoUGain: 0.03,
  /** Large yaw drift (deg) combined with broken non-group support & bbox bounds flags underconstrained bias. */
  minSevereYawOffsetDeg: 15,
  minSevereNonGroupExcessRatio: 0.04,
  maxSevereRegBBoxIoU: 0.92,
});

export const GROUP_EVIDENCE_LIMITATIONS = Object.freeze([
  '固定正交相机残差：所有整组候选均在基准模型的固定正交取景框与 Phase 35 配准变换下一次投影对比，不重搜机位、不重拟合缩放。',
  '刚体组联合归属：组内成员在单次投影中按逐像素并集归属计算（内部共面/接缝并列归组、涉旁观者 -2 并列剔除），严禁累加独立成员得分或奖励同轮廓互换归属。',
  '隐藏与极细缝隙守卫（hidden / sliver-only guard）：整组在照片前景中唯一可见像素不足 4 像素（被遮挡、仅并列或仅露极细缝隙），或任意贡献消隐收益的成员在候选中完全不可见时，拒绝判为支持。',
  '裁切与单视角一票否决：任一成员越界裁切即按全框保守计损；任一独立或同向视角出现显著轮廓退化即一票否决（regress），SHA-256 重复与 ≤20° 近向视角合并计票。',
  '机位与组位移欠约束歧义：当 Phase 35 全模型配准偏置（偏航或平移）在固定相机下致使非目标静止支撑轮廓越界且整体包围盒贴合度劣于原始声明机位（或大偏航后仍明显失配）时，无法仅凭单次配准区分相机偏移与组位移，相关视角保守标为 unusable 并附带补拍建议；非目标支撑一致的真实相机偏移与可靠回归一票否决均予保留。',
  '纯几何非身份确认：仅校验刚体几何残差变化，严禁改色、换件、改元数据或非刚体变形；identityAccepted 恒为 false。',
]);

const ALLOWED_GROUP_TRIAL_KINDS = new Set(['move', 'rotate', 'combined']);
const ALLOWED_POSE_KEYS = new Set(['part', 'at', 'rot', 'up', 'snot', 'rootAt', 'snap']);
const FORBIDDEN_TRIAL_INJECTED_KEYS = [
  'transform', 'matrix', 'warp', 'camera', 'frame', 'owners', 'mask', 'parts', 'model', 'patch', 'edits',
];
const METRIC_TOL = 1e-4;
const ROT_TOL = 1e-6;

/* ───────────────────────── Rigid transform & geometry helpers ───────────────────────── */

function orientationMatrix(rot, up) {
  const ex = rotateLocalVec(1, 0, 0, rot, up);
  const ey = rotateLocalVec(0, 1, 0, rot, up);
  const ez = rotateLocalVec(0, 0, 1, rot, up);
  return [
    [ex[0], ey[0], ez[0]],
    [ex[1], ey[1], ez[1]],
    [ex[2], ey[2], ez[2]],
  ];
}

function matMul3(a, b) {
  const out = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      out[r][c] = a[r][0] * b[0][c] + a[r][1] * b[1][c] + a[r][2] * b[2][c];
    }
  }
  return out;
}

function matTranspose3(m) {
  return [
    [m[0][0], m[1][0], m[2][0]],
    [m[0][1], m[1][1], m[2][1]],
    [m[0][2], m[1][2], m[2][2]],
  ];
}

function matVecMul3(m, v) {
  return [
    m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
    m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
    m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
  ];
}

function matDet3(m) {
  return (
    m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
    - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
    + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0])
  );
}

function isProperOrthogonal3(m) {
  if (Math.abs(matDet3(m) - 1) > ROT_TOL) return false;
  const prod = matMul3(matTranspose3(m), m);
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const expected = r === c ? 1 : 0;
      if (Math.abs(prod[r][c] - expected) > ROT_TOL) return false;
    }
  }
  return true;
}

function matEqual3(a, b, tol = ROT_TOL) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      if (Math.abs(a[r][c] - b[r][c]) > tol) return false;
    }
  }
  return true;
}

function vecEqual3(a, b, tol = METRIC_TOL) {
  return Math.abs(a[0] - b[0]) <= tol
    && Math.abs(a[1] - b[1]) <= tol
    && Math.abs(a[2] - b[2]) <= tol;
}

function vec3Finite(v) {
  return Array.isArray(v) && v.length === 3 && v.every(isFiniteNum);
}

function collectConstrainedPartIds(model) {
  const constrained = new Set();
  for (const m of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    if (!isPlainObject(m) || !Array.isArray(m.parts)) continue;
    for (const id of m.parts) {
      if (typeof id === 'string' && id) constrained.add(id);
    }
  }
  for (const s of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!isPlainObject(s) || !Array.isArray(s.parts)) continue;
    const angledOrPivoted = isAngledRestSpec(s)
      || (isFiniteNum(s.restAngle) && Math.abs(s.restAngle) > 1e-4)
      || s.pivot !== undefined
      || s.axis !== undefined;
    if (angledOrPivoted) {
      for (const id of s.parts) {
        if (typeof id === 'string' && id) constrained.add(id);
      }
    }
  }
  return constrained;
}

/* ───────────────────────── Group trial validation & rigid replay ───────────────────────── */

function checkPoseKeys(pose, partId, original, roleLabel, trialId, groupId, sink) {
  if (Object.prototype.hasOwnProperty.call(pose, 'id') && pose.id !== partId) {
    sink.error('trial-mutates-id', `trial ${trialId} 的 ${roleLabel} 试图修改零件 ${partId} 的 id`, {
      trialId, groupId, partId,
    });
    return 'trial-mutates-id';
  }
  if (Object.prototype.hasOwnProperty.call(pose, 'color') && pose.color !== original.color) {
    sink.error('trial-recolor-forbidden', `trial ${trialId} 的 ${roleLabel} 试图修改零件 ${partId} 的颜色（禁止改色）`, {
      trialId, groupId, partId,
    });
    return 'trial-recolor-forbidden';
  }
  if (Object.prototype.hasOwnProperty.call(pose, 'part') && pose.part !== original.part) {
    sink.error('trial-replacement-forbidden', `trial ${trialId} 的 ${roleLabel} 试图替换零件 ${partId} 的件号（组试算禁止换件）`, {
      trialId, groupId, partId,
    });
    return 'trial-replacement-forbidden';
  }
  if (Object.prototype.hasOwnProperty.call(pose, 'transform') || Object.prototype.hasOwnProperty.call(pose, 'matrix')) {
    sink.error('injected-transform-forbidden', `trial ${trialId} 的 ${roleLabel} 含注入变换字段（${partId}）`, {
      trialId, groupId, partId,
    });
    return 'injected-transform-forbidden';
  }
  for (const key of Object.keys(pose)) {
    if (!ALLOWED_POSE_KEYS.has(key)) {
      sink.error('trial-metadata-edit-forbidden', `trial ${trialId} 的 ${roleLabel} 含非法非几何字段 ${key}（${partId}）`, {
        trialId, groupId, partId,
      });
      return 'trial-metadata-edit-forbidden';
    }
  }
  return null;
}

function validateAndBuildGroupCandidate(trial, tIdx, model, modelInfo, catalogMap, constrainedPartIds, seenTrialIds, th, sink) {
  const fail = (trialId, groupId, memberIds, code) => ({ valid: false, trialId, groupId, memberIds, errorCode: code });

  if (!isPlainObject(trial)) {
    sink.error('malformed-trial', `trials[${tIdx}] 必须是对象`);
    return fail(`trial#${tIdx + 1}`, '', [], 'malformed-trial');
  }

  const trialId = typeof trial.trialId === 'string' && trial.trialId.trim() ? trial.trialId.trim() : null;
  const groupId = typeof trial.groupId === 'string' && trial.groupId.trim() ? trial.groupId.trim() : null;
  const rawMemberIds = Array.isArray(trial.memberIds)
    ? trial.memberIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim())
    : [];

  if (!trialId) {
    sink.error('invalid-trial-id', `trials[${tIdx}] 缺少非空字符串 trialId`, { groupId: groupId ?? undefined });
    return fail(`trial#${tIdx + 1}`, groupId ?? '', rawMemberIds, 'invalid-trial-id');
  }
  if (seenTrialIds.has(trialId)) {
    sink.error('duplicate-trial-id', `存在重复的 trialId: ${trialId}`, { trialId, groupId: groupId ?? undefined });
    return fail(trialId, groupId ?? '', rawMemberIds, 'duplicate-trial-id');
  }
  seenTrialIds.add(trialId);

  if (!groupId) {
    sink.error('invalid-group-id', `trial ${trialId} 缺少非空字符串 groupId`, { trialId });
    return fail(trialId, '', rawMemberIds, 'invalid-group-id');
  }

  for (const fk of FORBIDDEN_TRIAL_INJECTED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(trial, fk) && trial[fk] !== undefined) {
      sink.error('injected-transform-forbidden', `trial ${trialId} 含禁止的注入字段 ${fk}`, { trialId, groupId });
      return fail(trialId, groupId, rawMemberIds, 'injected-transform-forbidden');
    }
  }

  if (trial.status !== 'feasible') {
    sink.error('non-feasible-trial', `trial ${trialId} 的 status 为 ${JSON.stringify(trial.status)}，仅允许评估 feasible 候选`, {
      trialId, groupId,
    });
    return fail(trialId, groupId, rawMemberIds, 'non-feasible-trial');
  }

  if (trial.kind === 'replace') {
    sink.error('trial-replacement-forbidden', `trial ${trialId} 的 kind 为 'replace'（刚体组试算禁止换件）`, {
      trialId, groupId,
    });
    return fail(trialId, groupId, rawMemberIds, 'trial-replacement-forbidden');
  }
  if (!ALLOWED_GROUP_TRIAL_KINDS.has(trial.kind)) {
    sink.error('invalid-trial-kind', `trial ${trialId} 的 kind 非法: ${JSON.stringify(trial.kind)}`, {
      trialId, groupId,
    });
    return fail(trialId, groupId, rawMemberIds, 'invalid-trial-kind');
  }

  if (trial.rotation !== undefined && !VALID_ROTS.has(trial.rotation)) {
    sink.error('invalid-trial-rotation', `trial ${trialId} 的 rotation 非法（要求 0/90/180/270）`, {
      trialId, groupId,
    });
    return fail(trialId, groupId, rawMemberIds, 'invalid-trial-rotation');
  }

  if (!Array.isArray(trial.memberIds)) {
    sink.error('invalid-member-ids', `trial ${trialId} 的 memberIds 必须是数组`, { trialId, groupId });
    return fail(trialId, groupId, [], 'invalid-member-ids');
  }
  if (trial.memberIds.length < 2) {
    sink.error('group-too-small', `trial ${trialId} 的 memberIds 至少需要 2 个成员`, { trialId, groupId });
    return fail(trialId, groupId, rawMemberIds, 'group-too-small');
  }
  if (trial.memberIds.length > th.maxGroupMembers) {
    sink.error('group-size-exceeded', `trial ${trialId} 的 memberIds 数量超出上限 ${th.maxGroupMembers}`, { trialId, groupId });
    return fail(trialId, groupId, rawMemberIds, 'group-size-exceeded');
  }

  const memberIds = [];
  const memberIdSet = new Set();
  for (let i = 0; i < trial.memberIds.length; i++) {
    const rawId = trial.memberIds[i];
    if (typeof rawId !== 'string' || !rawId.trim()) {
      sink.error('invalid-member-ids', `trial ${trialId} 的 memberIds[${i}] 必须是非空字符串`, { trialId, groupId });
      return fail(trialId, groupId, rawMemberIds, 'invalid-member-ids');
    }
    const id = rawId.trim();
    if (memberIdSet.has(id)) {
      sink.error('duplicate-member-id', `trial ${trialId} 的 memberIds 含重复成员 ${id}`, { trialId, groupId, partId: id });
      return fail(trialId, groupId, rawMemberIds, 'duplicate-member-id');
    }
    if (!modelInfo.partsById.has(id)) {
      sink.error('unknown-trial-member', `trial ${trialId} 引用了模型中不存在的成员 ${id}`, { trialId, groupId, partId: id });
      return fail(trialId, groupId, rawMemberIds, 'unknown-trial-member');
    }
    if (constrainedPartIds.has(id)) {
      sink.error('unsupported-rigid-constraint', `trial ${trialId} 的成员 ${id} 属于机关或斜装子组件，不支持刚体组假设`, {
        trialId, groupId, partId: id,
      });
      return fail(trialId, groupId, rawMemberIds, 'unsupported-rigid-constraint');
    }
    memberIdSet.add(id);
    memberIds.push(id);
  }

  if (trial.anchor !== undefined && trial.anchor !== null) {
    const a = trial.anchor;
    const anchorOk = isPlainObject(a)
      && typeof a.parentId === 'string' && a.parentId.trim() !== ''
      && modelInfo.partsById.has(a.parentId) && !memberIdSet.has(a.parentId)
      && typeof a.partId === 'string' && memberIdSet.has(a.partId)
      && Number.isInteger(a.stud) && a.stud >= 0
      && Number.isInteger(a.receptor) && a.receptor >= 0
      && (a.under === undefined || typeof a.under === 'boolean');
    if (!anchorOk) {
      sink.error('invalid-trial-anchor', `trial ${trialId} 的 anchor 声明非法`, { trialId, groupId });
      return fail(trialId, groupId, memberIds, 'invalid-trial-anchor');
    }
  }

  if (!Array.isArray(trial.changes)) {
    sink.error('invalid-trial-changes', `trial ${trialId} 缺少 changes 数组`, { trialId, groupId });
    return fail(trialId, groupId, memberIds, 'invalid-trial-changes');
  }

  const changeByPartId = new Map();
  for (let i = 0; i < trial.changes.length; i++) {
    const ch = trial.changes[i];
    if (!isPlainObject(ch) || typeof ch.partId !== 'string' || !ch.partId.trim()) {
      sink.error('invalid-trial-change', `trial ${trialId} 的 changes[${i}] 必须包含有效 partId`, { trialId, groupId });
      return fail(trialId, groupId, memberIds, 'invalid-trial-change');
    }
    const pid = ch.partId.trim();
    if (!modelInfo.partsById.has(pid) || !memberIdSet.has(pid)) {
      sink.error('trial-nonmember-change', `trial ${trialId} 的 changes[${i}] 包含非成员零件 ${pid}`, {
        trialId, groupId, partId: pid,
      });
      return fail(trialId, groupId, memberIds, 'trial-nonmember-change');
    }
    if (changeByPartId.has(pid)) {
      sink.error('duplicate-member-change', `trial ${trialId} 的 changes 中成员 ${pid} 重复`, {
        trialId, groupId, partId: pid,
      });
      return fail(trialId, groupId, memberIds, 'duplicate-member-change');
    }
    changeByPartId.set(pid, ch);
  }

  for (const id of memberIds) {
    if (!changeByPartId.has(id)) {
      sink.error('omitted-member-change', `trial ${trialId} 的 changes 遗漏了成员 ${id}`, {
        trialId, groupId, partId: id,
      });
      return fail(trialId, groupId, memberIds, 'omitted-member-change');
    }
  }

  // Validate every member's before/after poses and verify a single rigid metric transform (PLATE=0.4)
  let sharedR = null;
  let sharedT = null;
  const candByIndex = new Map();

  for (const pid of memberIds) {
    const ch = changeByPartId.get(pid);
    const original = modelInfo.partsById.get(pid);
    const def = catalogMap.get(original.part);

    // Original model pose sanity check
    const origRot = original.rot ?? 0;
    const origUp = original.up ?? '+y';
    if (
      (original.pose !== undefined && original.pose !== 'standing')
      || !vec3Finite(original.at)
      || !VALID_ROTS.has(origRot)
      || !VALID_UPS.has(origUp)
      || (original.snot !== undefined && (!isFiniteNum(original.snot) || original.snot < 0))
    ) {
      sink.error('unknown-pose', `trial ${trialId} 的基准成员 ${pid} 姿态未知或非法`, { trialId, groupId, partId: pid });
      return fail(trialId, groupId, memberIds, 'unknown-pose');
    }

    if (!isPlainObject(ch.before)) {
      sink.error('invalid-trial-before', `trial ${trialId} 的成员 ${pid} 缺少 before 姿态对象`, { trialId, groupId, partId: pid });
      return fail(trialId, groupId, memberIds, 'invalid-trial-before');
    }
    const beforeKeyErr = checkPoseKeys(ch.before, pid, original, 'before', trialId, groupId, sink);
    if (beforeKeyErr) return fail(trialId, groupId, memberIds, beforeKeyErr);

    const b = ch.before;
    if (
      typeof b.part !== 'string'
      || !vec3Finite(b.at)
      || !VALID_ROTS.has(b.rot)
      || !VALID_UPS.has(b.up)
      || (b.snot !== undefined && (!isFiniteNum(b.snot) || b.snot < 0))
    ) {
      sink.error('unknown-pose', `trial ${trialId} 的成员 ${pid} before 姿态不完整或非法`, { trialId, groupId, partId: pid });
      return fail(trialId, groupId, memberIds, 'unknown-pose');
    }
    if (
      b.part !== original.part
      || !vecEqual3(b.at, original.at, 1e-6)
      || b.rot !== origRot
      || b.up !== origUp
      || (b.snot !== undefined && (b.snot !== (original.snot ?? 0) && b.snot !== original.snot))
      || (b.rootAt !== undefined && (!vec3Finite(b.rootAt) || (original.rootAt !== undefined && !vecEqual3(b.rootAt, original.rootAt, 1e-6))))
    ) {
      sink.error('trial-before-mismatch', `trial ${trialId} 中成员 ${pid} 的 before 姿态与基准模型不一致`, {
        trialId, groupId, partId: pid,
      });
      return fail(trialId, groupId, memberIds, 'trial-before-mismatch');
    }
    if (b.snap !== undefined && b.snap !== null) {
      if (!isPlainObject(b.snap)) {
        sink.error('trial-before-mismatch', `trial ${trialId} 中成员 ${pid} 的 before.snap 非法`, { trialId, groupId, partId: pid });
        return fail(trialId, groupId, memberIds, 'trial-before-mismatch');
      }
      if (original.snap?.on && b.snap.on !== original.snap.on) {
        sink.error('trial-before-mismatch', `trial ${trialId} 中成员 ${pid} 的 before.snap.on 与基准不一致`, { trialId, groupId, partId: pid });
        return fail(trialId, groupId, memberIds, 'trial-before-mismatch');
      }
    }

    if (!isPlainObject(ch.after)) {
      sink.error('invalid-trial-after', `trial ${trialId} 的成员 ${pid} 缺少 after 姿态对象`, { trialId, groupId, partId: pid });
      return fail(trialId, groupId, memberIds, 'invalid-trial-after');
    }
    const afterKeyErr = checkPoseKeys(ch.after, pid, original, 'after', trialId, groupId, sink);
    if (afterKeyErr) return fail(trialId, groupId, memberIds, afterKeyErr);

    const a = ch.after;
    if (!vec3Finite(a.at)) {
      sink.error('invalid-candidate-at', `trial ${trialId} 中成员 ${pid} 的 after.at 非法`, { trialId, groupId, partId: pid });
      return fail(trialId, groupId, memberIds, 'invalid-candidate-at');
    }
    if (!VALID_ROTS.has(a.rot)) {
      sink.error('invalid-candidate-rot', `trial ${trialId} 中成员 ${pid} 的 after.rot 非法（要求 0/90/180/270）`, {
        trialId, groupId, partId: pid,
      });
      return fail(trialId, groupId, memberIds, 'invalid-candidate-rot');
    }
    if (!VALID_UPS.has(a.up)) {
      sink.error('invalid-candidate-up', `trial ${trialId} 中成员 ${pid} 的 after.up 非法`, { trialId, groupId, partId: pid });
      return fail(trialId, groupId, memberIds, 'invalid-candidate-up');
    }
    if (a.snot !== undefined && (!isFiniteNum(a.snot) || a.snot < 0)) {
      sink.error('invalid-candidate-snot', `trial ${trialId} 中成员 ${pid} 的 after.snot 非法`, { trialId, groupId, partId: pid });
      return fail(trialId, groupId, memberIds, 'invalid-candidate-snot');
    }
    if (a.rootAt !== undefined && !vec3Finite(a.rootAt)) {
      sink.error('unknown-pose', `trial ${trialId} 中成员 ${pid} 的 after.rootAt 非法`, { trialId, groupId, partId: pid });
      return fail(trialId, groupId, memberIds, 'unknown-pose');
    }
    if (a.snap !== undefined && a.snap !== null) {
      if (!isPlainObject(a.snap)) {
        sink.error('unknown-pose', `trial ${trialId} 中成员 ${pid} 的 after.snap 必须是对象`, { trialId, groupId, partId: pid });
        return fail(trialId, groupId, memberIds, 'unknown-pose');
      }
      if (a.snap.rot !== undefined && !VALID_ROTS.has(a.snap.rot)) {
        sink.error('unknown-pose', `trial ${trialId} 中成员 ${pid} 的 after.snap.rot 非法`, { trialId, groupId, partId: pid });
        return fail(trialId, groupId, memberIds, 'unknown-pose');
      }
      if (a.snap.up !== undefined && !VALID_UPS.has(a.snap.up)) {
        sink.error('unknown-pose', `trial ${trialId} 中成员 ${pid} 的 after.snap.up 非法`, { trialId, groupId, partId: pid });
        return fail(trialId, groupId, memberIds, 'unknown-pose');
      }
      if (a.snap.on !== undefined) {
        if (typeof a.snap.on !== 'string' || !modelInfo.partsById.has(a.snap.on)) {
          sink.error('unsupported-rigid-constraint', `trial ${trialId} 中成员 ${pid} 的 after.snap.on 引用不存在的父件`, {
            trialId, groupId, partId: pid,
          });
          return fail(trialId, groupId, memberIds, 'unsupported-rigid-constraint');
        }
        if (original.snap?.on && a.snap.on !== original.snap.on) {
          sink.error('unsupported-rigid-constraint', `trial ${trialId} 中成员 ${pid} 试图更换父件依赖（${original.snap.on} -> ${a.snap.on}）`, {
            trialId, groupId, partId: pid,
          });
          return fail(trialId, groupId, memberIds, 'unsupported-rigid-constraint');
        }
        if (!original.snap?.on) {
          const allowedAnchorAttach = trial.anchor && trial.anchor.partId === pid && a.snap.on === trial.anchor.parentId;
          if (!allowedAnchorAttach) {
            sink.error('unsupported-rigid-constraint', `trial ${trialId} 中成员 ${pid} 试图新增无关外部父件连接 ${a.snap.on}`, {
              trialId, groupId, partId: pid,
            });
            return fail(trialId, groupId, memberIds, 'unsupported-rigid-constraint');
          }
        }
      }
    }

    if (def.occupies === false) {
      sink.error('invalid-candidate-geometry', `trial ${trialId} 中成员 ${pid}（${original.part}）不占实体空间`, {
        trialId, groupId, partId: pid,
      });
      return fail(trialId, groupId, memberIds, 'invalid-candidate-geometry');
    }

    // Build replay candidates strictly by spreading Pose onto original without mutating inputs
    const beforePosePart = { ...original, ...b, at: [b.at[0], b.at[1], b.at[2]], id: original.id, color: original.color };
    const candPart = { ...original, ...a, at: [a.at[0], a.at[1], a.at[2]], id: original.id, color: original.color };

    let beforeBoxes;
    let afterBoxes;
    try {
      beforeBoxes = partBoxes(beforePosePart, def);
      afterBoxes = partBoxes(candPart, def);
    } catch (err) {
      sink.error('invalid-candidate-geometry', `trial ${trialId} 中成员 ${pid} 无法生成实体盒: ${err?.message ?? 'schema error'}`, {
        trialId, groupId, partId: pid,
      });
      return fail(trialId, groupId, memberIds, 'invalid-candidate-geometry');
    }
    if (!Array.isArray(beforeBoxes) || !beforeBoxes.length || !Array.isArray(afterBoxes) || !afterBoxes.length || beforeBoxes.length !== afterBoxes.length) {
      sink.error('invalid-candidate-geometry', `trial ${trialId} 中成员 ${pid} 实体盒缺失或数量不一致`, {
        trialId, groupId, partId: pid,
      });
      return fail(trialId, groupId, memberIds, 'invalid-candidate-geometry');
    }

    // Verify orthogonal orientation rotation via rotateLocalVec and rigid center translation via partCenter (PLATE=0.4)
    const mBefore = orientationMatrix(b.rot, b.up);
    const mAfter = orientationMatrix(a.rot, a.up);
    const rMember = matMul3(mAfter, matTranspose3(mBefore));
    if (!isProperOrthogonal3(rMember)) {
      sink.error('non-rigid-orientation-mismatch', `trial ${trialId} 中成员 ${pid} 姿态旋转非合法三维正交刚体旋转`, {
        trialId, groupId, partId: pid,
      });
      return fail(trialId, groupId, memberIds, 'non-rigid-orientation-mismatch');
    }
    if (!sharedR) {
      sharedR = rMember;
    } else if (!matEqual3(rMember, sharedR, ROT_TOL)) {
      sink.error('non-rigid-orientation-mismatch', `trial ${trialId} 中成员 ${pid} 的朝向旋转与组内其他成员不一致（非刚体）`, {
        trialId, groupId, partId: pid,
      });
      return fail(trialId, groupId, memberIds, 'non-rigid-orientation-mismatch');
    }

    const cb = partCenter(beforePosePart, def);
    const ca = partCenter(candPart, def);
    const pb = [cb[0], cb[1] * PLATE, cb[2]];
    const pa = [ca[0], ca[1] * PLATE, ca[2]];
    const rpb = matVecMul3(sharedR, pb);
    const tMember = [pa[0] - rpb[0], pa[1] - rpb[1], pa[2] - rpb[2]];

    if (!sharedT) {
      sharedT = tMember;
    } else if (!vecEqual3(tMember, sharedT, METRIC_TOL)) {
      sink.error('non-rigid-position-mismatch', `trial ${trialId} 中成员 ${pid} 的空间位移与组内其他成员不一致（非刚体/拉伸/错切）`, {
        trialId, groupId, partId: pid,
      });
      return fail(trialId, groupId, memberIds, 'non-rigid-position-mismatch');
    }

    // Verify full before -> after metric boxes under (sharedR, sharedT)
    for (let bi = 0; bi < beforeBoxes.length; bi++) {
      const bb = beforeBoxes[bi];
      const ab = afterBoxes[bi];
      const p0 = matVecMul3(sharedR, [bb.x0, bb.y0 * PLATE, bb.z0]);
      const p1 = matVecMul3(sharedR, [bb.x1, bb.y1 * PLATE, bb.z1]);
      const tx0 = Math.min(p0[0] + sharedT[0], p1[0] + sharedT[0]);
      const tx1 = Math.max(p0[0] + sharedT[0], p1[0] + sharedT[0]);
      const ty0 = Math.min(p0[1] + sharedT[1], p1[1] + sharedT[1]);
      const ty1 = Math.max(p0[1] + sharedT[1], p1[1] + sharedT[1]);
      const tz0 = Math.min(p0[2] + sharedT[2], p1[2] + sharedT[2]);
      const tz1 = Math.max(p0[2] + sharedT[2], p1[2] + sharedT[2]);
      if (
        Math.abs(tx0 - ab.x0) > METRIC_TOL
        || Math.abs(tx1 - ab.x1) > METRIC_TOL
        || Math.abs(ty0 - ab.y0 * PLATE) > METRIC_TOL
        || Math.abs(ty1 - ab.y1 * PLATE) > METRIC_TOL
        || Math.abs(tz0 - ab.z0) > METRIC_TOL
        || Math.abs(tz1 - ab.z1) > METRIC_TOL
      ) {
        sink.error('non-rigid-geometry-mismatch', `trial ${trialId} 中成员 ${pid} 的实体盒变换不满足同一刚体变换`, {
          trialId, groupId, partId: pid,
        });
        return fail(trialId, groupId, memberIds, 'non-rigid-geometry-mismatch');
      }
    }

    candByIndex.set(modelInfo.indexById.get(pid), candPart);
  }

  // Verify trial.kind & trial.rotation consistency against sharedR
  const trace = sharedR[0][0] + sharedR[1][1] + sharedR[2][2];
  if (trial.kind === 'move' && Math.abs(trace - 3) > ROT_TOL) {
    sink.error('invalid-trial-rotation', `trial ${trialId} 声明 kind='move' 但成员发生了旋转`, { trialId, groupId });
    return fail(trialId, groupId, memberIds, 'invalid-trial-rotation');
  }
  if (trial.rotation !== undefined) {
    const expectedTrace = trial.rotation === 0 ? 3 : (trial.rotation === 180 ? -1 : 1);
    if (Math.abs(trace - expectedTrace) > ROT_TOL) {
      sink.error('invalid-trial-rotation', `trial ${trialId} 声明 rotation=${trial.rotation}° 与实际刚体旋转矩阵不匹配`, {
        trialId, groupId,
      });
      return fail(trialId, groupId, memberIds, 'invalid-trial-rotation');
    }
  }

  const candModel = {
    ...model,
    parts: model.parts.map((p, idx) => (candByIndex.has(idx) ? candByIndex.get(idx) : p)),
  };

  return {
    valid: true,
    trialId,
    groupId,
    memberIds,
    candModel,
  };
}

/* ───────────────────────── Fixed-camera consistency diagnostic ───────────────────────── */

const round4 = (v) => {
  const r = Math.round(v * 1e4) / 1e4;
  return Object.is(r, -0) ? 0 : r;
};

function angleDeltaDeg(a, b) {
  let d = (((a - b) % 360) + 540) % 360 - 180;
  if (d <= -180) d += 360;
  return Object.is(d, -0) ? 0 : d;
}

function computeMaskBBox(buf, w, h, offX = 0, offY = 0) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (!buf[row + x]) continue;
      count += 1;
      const gx = x + offX;
      const gy = y + offY;
      if (gx < minX) minX = gx;
      if (gx > maxX) maxX = gx;
      if (gy < minY) minY = gy;
      if (gy > maxY) maxY = gy;
    }
  }
  if (!count) return null;
  return {
    minX,
    maxX,
    minY,
    maxY,
    w: maxX - minX + 1,
    h: maxY - minY + 1,
    cx: (minX + maxX) / 2,
    cy: (minY + maxY) / 2,
    count,
  };
}

function computeBBoxIoU(a, b) {
  if (!a || !b) return 0;
  const x0 = Math.max(a.minX, b.minX);
  const x1 = Math.min(a.maxX, b.maxX);
  const y0 = Math.max(a.minY, b.minY);
  const y1 = Math.min(a.maxY, b.maxY);
  const inter = x1 >= x0 && y1 >= y0 ? (x1 - x0 + 1) * (y1 - y0 + 1) : 0;
  const unionArea = a.w * a.h + b.w * b.h - inter;
  return unionArea > 0 ? inter / unionArea : 0;
}

function getDeclaredRaster(model, catalog, az, el, w, h, declaredCache) {
  const cleanAz = ((((az % 360) + 360) % 360));
  const cleanEl = Object.is(el, -0) ? 0 : el;
  const key = `${cleanAz}|${cleanEl}|${w}|${h}`;
  if (declaredCache.has(key)) return declaredCache.get(key);
  let entry = null;
  try {
    const frame = createBaselineProjectionFrame(model, catalog, {
      az: cleanAz,
      el: cleanEl,
      w,
      h,
      pad: REGISTER_PAD,
    });
    const raster = projectVisibleOwnersWithFrame(model, catalog, frame, { allowExpand: false });
    const dBox = computeMaskBBox(raster.mask, raster.rw, raster.rh, raster.offX, raster.offY);
    entry = { raster, dBox };
  } catch {
    entry = null;
  }
  declaredCache.set(key, entry);
  return entry;
}

/**
 * Evaluate baseline non-group support & whole-silhouette bounds at the photo's declared
 * orientation `(frame.az, frame.el, frameRoll)` under canonical 2D bbox framing seeds
 * (preserving locked roll and identity unshifted crop while accommodating pure 2D zoom/pan).
 */
function evaluateDeclaredViewWitness(declaredEntry, photoMask, photoBBox, memberIds, frameRoll, regTransform, w, h) {
  if (!declaredEntry || !declaredEntry.dBox || !photoBBox) return null;
  const { raster: dr, dBox } = declaredEntry;
  const decGroupSet = new Set();
  for (const id of memberIds) {
    const idx = dr.ids.indexOf(id);
    if (idx >= 0) decGroupSet.add(idx);
  }

  let rotMinX = dBox.minX;
  let rotMaxX = dBox.maxX + 1;
  let rotMinY = dBox.minY;
  let rotMaxY = dBox.maxY + 1;
  if (Math.abs(frameRoll) > 1e-4) {
    const idStep = buildWarpTransformStep(w, h, { scale: 1, dx: 0, dy: 0, roll: frameRoll });
    rotMinX = w;
    rotMaxX = -1;
    rotMinY = h;
    rotMaxY = -1;
    for (let y = 0; y < h; y++) {
      let sxF = idStep.sxBase + y * idStep.vx;
      let syF = idStep.syBase + y * idStep.vy;
      for (let x = 0; x < w; x++) {
        const lx = Math.floor(sxF) - dr.offX;
        const ly = Math.floor(syF) - dr.offY;
        if (lx >= 0 && lx < dr.rw && ly >= 0 && ly < dr.rh && dr.mask[ly * dr.rw + lx]) {
          if (x < rotMinX) rotMinX = x;
          if (x + 1 > rotMaxX) rotMaxX = x + 1;
          if (y < rotMinY) rotMinY = y;
          if (y + 1 > rotMaxY) rotMaxY = y + 1;
        }
        sxF += idStep.ux;
        syF += idStep.uy;
      }
    }
    if (rotMaxX <= rotMinX || rotMaxY <= rotMinY) return null;
  }

  const rotW = Math.max(1, rotMaxX - rotMinX);
  const rotH = Math.max(1, rotMaxY - rotMinY);
  const rotCx = (rotMinX + rotMaxX) / 2;
  const rotCy = (rotMinY + rotMaxY) / 2;

  const scaleSet = new Set();
  for (const rawScale of [1.0, regTransform.scale, photoBBox.h / rotH, photoBBox.w / rotW]) {
    if (isFiniteNum(rawScale) && rawScale >= 0.35 && rawScale <= 2.5) {
      scaleSet.add(round4(rawScale));
    }
  }

  let best = null;
  const seenPairs = new Set();
  for (const s of scaleSet) {
    const xs = [
      photoBBox.cx + 0.5 - rotCx * s,
      photoBBox.minX - rotMinX * s,
      photoBBox.maxX + 1 - rotMaxX * s,
    ];
    const ys = [
      photoBBox.cy + 0.5 - rotCy * s,
      photoBBox.minY - rotMinY * s,
      photoBBox.maxY + 1 - rotMaxY * s,
    ];
    const candidates = [];
    if (Math.abs(s - 1) < 1e-4) candidates.push([0, 0]);
    candidates.push([regTransform.dx, regTransform.dy]);
    for (const dx of xs) {
      for (const dy of ys) candidates.push([dx, dy]);
    }

    for (const [dx, dy] of candidates) {
      const pKey = `${s}|${dx.toFixed(2)}|${dy.toFixed(2)}`;
      if (seenPairs.has(pKey)) continue;
      seenPairs.add(pKey);

      const step = buildWarpTransformStep(w, h, { scale: s, dx, dy, roll: frameRoll });
      let ngFg = 0;
      let ngOut = 0;
      let minX = w;
      let maxX = -1;
      let minY = h;
      let maxY = -1;
      for (let y = 0; y < h; y++) {
        let sxF = step.sxBase + y * step.vx;
        let syF = step.syBase + y * step.vy;
        const row = y * w;
        for (let x = 0; x < w; x++) {
          const lx = Math.floor(sxF) - dr.offX;
          const ly = Math.floor(syF) - dr.offY;
          let bm = 0;
          let bo = -1;
          if (lx >= 0 && lx < dr.rw && ly >= 0 && ly < dr.rh) {
            const ri = ly * dr.rw + lx;
            bm = dr.mask[ri];
            bo = dr.owners[ri];
          }
          const pm = photoMask[row + x];
          if (bm) {
            if (x < minX) minX = x;
            if (x > maxX) maxX = x;
            if (y < minY) minY = y;
            if (y > maxY) maxY = y;
          }
          if (bo >= 0 && !decGroupSet.has(bo)) {
            ngFg += 1;
            if (!pm) ngOut += 1;
          }
          sxF += step.ux;
          syF += step.uy;
        }
      }
      if (ngFg === 0 || maxX < minX) continue;
      const decBBox = { minX, maxX, minY, maxY, w: maxX - minX + 1, h: maxY - minY + 1 };
      const bIoU = computeBBoxIoU(decBBox, photoBBox);
      const ratio = ngOut / ngFg;
      if (
        !best
        || ratio < best.nonGroupExcessRatio - 1e-4
        || (Math.abs(ratio - best.nonGroupExcessRatio) <= 1e-4 && bIoU > best.bBoxIoU)
      ) {
        best = {
          nonGroupPixels: ngFg,
          nonGroupExcessPixels: ngOut,
          nonGroupExcessRatio: ratio,
          bBoxIoU: bIoU,
          scale: s,
        };
      }
    }
  }
  return best;
}

function assessViewCameraConsistencyForGroup(model, catalog, ctx, rawCtx, memberIds, th, declaredCache) {
  if (!ctx.usable || !rawCtx?.frame || !rawCtx?.registration) {
    return { checked: false, ambiguous: false, reasonCode: null };
  }
  const { w, h, photoMask, baseOwners, baseMask, baseIds, pose } = ctx;
  const frame = rawCtx.frame;
  const regTransform = rawCtx.registration.transform;
  const targetIdxSet = new Set();
  for (const id of memberIds) {
    const idx = baseIds.indexOf(id);
    if (idx >= 0) targetIdxSet.add(idx);
  }

  let regNgFg = 0;
  let regNgOut = 0;
  for (let p = 0; p < w * h; p++) {
    const bo = baseOwners[p];
    if (bo >= 0 && !targetIdxSet.has(bo)) {
      regNgFg += 1;
      if (!photoMask[p]) regNgOut += 1;
    }
  }
  if (regNgFg < th.minCameraConsistencyNonGroupPixels) {
    return {
      checked: true,
      ambiguous: false,
      reasonCode: 'insufficient-non-group-support',
      azDeltaDeg: round4(Math.abs(angleDeltaDeg(pose.az, frame.az))),
      regNonGroupPixels: regNgFg,
      regNonGroupExcessRatio: 0,
      regBBoxIoU: 1,
    };
  }

  const regNgOutRatio = regNgOut / regNgFg;
  const photoBBox = computeMaskBBox(photoMask, w, h);
  const regBBox = computeMaskBBox(baseMask, w, h);
  const regBBoxIoU = computeBBoxIoU(regBBox, photoBBox);
  const azDeltaDeg = Math.abs(angleDeltaDeg(pose.az, frame.az));
  const frameRoll = isFiniteNum(frame.roll) ? frame.roll : 0;

  let ambiguous = false;
  let trigger = null;
  let decWitness = null;

  if (regNgOutRatio >= th.minRegNonGroupExcessRatio && regBBoxIoU < th.maxRegBBoxIoUForWitnessAmbiguity) {
    const declaredEntry = getDeclaredRaster(model, catalog, frame.az, frame.el, w, h, declaredCache);
    decWitness = evaluateDeclaredViewWitness(
      declaredEntry,
      photoMask,
      photoBBox,
      memberIds,
      frameRoll,
      regTransform,
      w,
      h,
    );

    const witnessBeatsReg = decWitness !== null
      && decWitness.nonGroupExcessRatio <= th.maxDeclaredWitnessExcessRatio
      && decWitness.nonGroupExcessRatio <= regNgOutRatio * th.declaredWitnessRatioFactor
      && decWitness.bBoxIoU >= regBBoxIoU + th.minDeclaredBBoxIoUGain;

    const severeShiftedYawMismatch = azDeltaDeg >= th.minSevereYawOffsetDeg
      && regNgOutRatio >= th.minSevereNonGroupExcessRatio
      && regBBoxIoU <= th.maxSevereRegBBoxIoU;

    if (witnessBeatsReg) {
      ambiguous = true;
      trigger = 'declared-view-witness-mismatch';
    } else if (severeShiftedYawMismatch) {
      ambiguous = true;
      trigger = 'severe-yaw-non-group-mismatch';
    }
  }

  return {
    checked: true,
    ambiguous,
    reasonCode: ambiguous ? 'camera-vs-movement-ambiguity' : null,
    trigger,
    azDeltaDeg: round4(azDeltaDeg),
    regNonGroupPixels: regNgFg,
    regNonGroupExcessPixels: regNgOut,
    regNonGroupExcessRatio: round4(regNgOutRatio),
    regBBoxIoU: round4(regBBoxIoU),
    decNonGroupExcessRatio: decWitness ? round4(decWitness.nonGroupExcessRatio) : null,
    decBBoxIoU: decWitness ? round4(decWitness.bBoxIoU) : null,
  };
}

function toAmbiguousUnusableViewRow(rawEvalRow) {
  return {
    ...rawEvalRow,
    independenceGroup: null,
    clipped: false,
    degenerate: false,
    unattributed: false,
    verdict: 'unusable',
    reasons: ['camera-vs-movement-ambiguity'],
  };
}

function compactViewConsistencyMeta(diag) {
  if (!diag || !diag.checked) {
    return { consistent: true, checked: false, reasonCode: null };
  }
  return {
    consistent: !diag.ambiguous,
    checked: true,
    reasonCode: diag.reasonCode,
    ...(diag.trigger ? { trigger: diag.trigger } : {}),
    azDeltaDeg: diag.azDeltaDeg,
    regNonGroupExcessRatio: diag.regNonGroupExcessRatio,
    regBBoxIoU: diag.regBBoxIoU,
    ...(diag.decNonGroupExcessRatio !== undefined ? { decNonGroupExcessRatio: diag.decNonGroupExcessRatio } : {}),
    ...(diag.decBBoxIoU !== undefined ? { decBBoxIoU: diag.decBBoxIoU } : {}),
  };
}

function buildCameraRetakeGuidance(ambiguousEntries) {
  const ids = ambiguousEntries.slice(0, 3).map((e) => e.photoId).join('、');
  const core = '疑似机位与组位移歧义，请补拍顶视或斜45°含完整底座视角。';
  if (ids && ids.length <= 24) {
    return `${ids} ${core}`;
  }
  return core;
}

/* ───────────────────────── Public entry point ───────────────────────── */

/**
 * Compare feasible rigid-group correction trials against the original baseline
 * model across registered photo views under identical immutable baseline cameras.
 *
 * @param {object} model baseline `.brick.json` model (read-only)
 * @param {object} catalog parts catalog `{ parts }` or raw parts map (read-only)
 * @param {Array<{ frame: object, registration: object }>} contexts Phase 35 raw registered view contexts (read-only)
 * @param {Array<object>} trials feasible GroupTrial entries from Stage A (read-only)
 * @param {object} [opts] optional threshold overrides (read-only)
 * @returns {{ ok:boolean, format:string, version:string, errors:Array, warnings:Array, stats:object, comparisons:Array, limitations:string[] }}
 */
export function compareGroupEvidence(model, catalog, contexts, trials, opts = {}) {
  const sink = createIssueSink();

  if (opts !== undefined && opts !== null && !isPlainObject(opts)) {
    sink.error('invalid-options', 'opts 必须是对象');
  }
  const th = {
    ...GROUP_EVIDENCE_THRESHOLDS,
    ...(isPlainObject(opts?.thresholds) ? opts.thresholds : {}),
  };

  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) {
    sink.error('invalid-catalog', 'catalog 缺少可用的 parts 表');
  }
  const modelInfo = validateModel(model, catalogMap, sink);

  if (!Array.isArray(trials)) {
    sink.error('invalid-trials', 'trials 必须是数组');
  } else if (trials.length > th.maxTrials) {
    sink.error('trial-budget-exceeded', `trials 数量超出上限 ${th.maxTrials}（收到 ${trials.length}）`);
  }

  const baseStats = (extra = {}) => ({
    contexts: Array.isArray(contexts) ? contexts.length : 0,
    usableViews: 0,
    unusableViews: 0,
    independentViewGroups: 0,
    duplicateShaViews: 0,
    cameraAmbiguousGroupViews: 0,
    trialsEvaluated: 0,
    improved: 0,
    regressed: 0,
    inconclusive: 0,
    thresholds: { ...th },
    ...extra,
  });

  if (sink.errors.length > 0) {
    return {
      format: GROUP_EVIDENCE_FORMAT,
      version: GROUP_EVIDENCE_VERSION,
      ok: false,
      errors: sink.errors,
      warnings: sink.warnings,
      stats: baseStats(),
      comparisons: [],
      limitations: [...GROUP_EVIDENCE_LIMITATIONS],
    };
  }

  const ctxResult = prepareContexts(model, catalog, catalogMap, contexts, th, sink);
  const provenanceFailed = sink.errors.length > 0;
  const preparedContexts = ctxResult.prepared;
  const usableCount = preparedContexts.filter((c) => c.usable).length;

  if (!provenanceFailed && usableCount === 0) {
    sink.warn('no-usable-views', '没有可用于几何残差对比的已配准视角');
  } else if (!provenanceFailed && ctxResult.independentViewGroups < th.minIndependentSupportViews) {
    sink.warn('insufficient-independent-views', `独立有效视角仅 ${ctxResult.independentViewGroups} 个，不足 ${th.minIndependentSupportViews} 个，无法建立多视角组改进结论`);
  }

  const constrainedPartIds = collectConstrainedPartIds(model);
  const declaredCache = new Map();
  const groupConsistencyCache = new Map();
  const warnedGroupPhotos = new Set();
  let cameraAmbiguousGroupViews = 0;

  const comparisons = [];
  const seenTrialIds = new Set();
  let improved = 0;
  let regressed = 0;
  let inconclusive = 0;

  for (let i = 0; i < trials.length; i++) {
    const t = trials[i];
    const parsed = validateAndBuildGroupCandidate(
      t,
      i,
      model,
      modelInfo,
      catalogMap,
      constrainedPartIds,
      seenTrialIds,
      th,
      sink,
    );
    if (!parsed.valid) {
      const comp = makeFailedComparison(
        parsed.trialId,
        { groupId: parsed.groupId, memberIds: parsed.memberIds },
        parsed.errorCode,
      );
      comparisons.push(comp);
      inconclusive += 1;
      continue;
    }

    const memberKey = parsed.memberIds.slice().sort().join('\u0000');
    let viewConsistency = groupConsistencyCache.get(memberKey);
    if (!viewConsistency) {
      viewConsistency = preparedContexts.map((ctx) => assessViewCameraConsistencyForGroup(
        model,
        catalog,
        ctx,
        contexts[ctx.index],
        parsed.memberIds,
        th,
        declaredCache,
      ));
      groupConsistencyCache.set(memberKey, viewConsistency);
    }

    const ambiguousEntries = [];
    let checkedViews = 0;
    const viewRows = [];
    for (let ci = 0; ci < preparedContexts.length; ci++) {
      const ctx = preparedContexts[ci];
      const diag = viewConsistency[ci];
      if (diag.checked) checkedViews += 1;
      const evalRow = evaluateTargetOnView(ctx, parsed.candModel, catalog, { memberIds: parsed.memberIds }, th);
      if (diag.ambiguous) {
        ambiguousEntries.push({
          photoId: ctx.photoId,
          trigger: diag.trigger,
          azDeltaDeg: diag.azDeltaDeg,
          regNonGroupExcessRatio: diag.regNonGroupExcessRatio,
          regBBoxIoU: diag.regBBoxIoU,
          decNonGroupExcessRatio: diag.decNonGroupExcessRatio,
          decBBoxIoU: diag.decBBoxIoU,
        });
        const warnKey = `${parsed.groupId}\u0000${ctx.photoId}`;
        if (!warnedGroupPhotos.has(warnKey)) {
          warnedGroupPhotos.add(warnKey);
          cameraAmbiguousGroupViews += 1;
          sink.warn(
            'camera-vs-movement-ambiguity',
            `分组 ${parsed.groupId} 在视角 ${ctx.photoId} 存在相机偏移与组位移歧义（非组越界 ${(diag.regNonGroupExcessRatio * 100).toFixed(1)}%、IoU ${diag.regBBoxIoU.toFixed(3)}）；建议固定机位补拍顶视或斜45°含底座视角后复核。`,
            { groupId: parsed.groupId, photoId: ctx.photoId },
          );
        }
        viewRows.push(toAmbiguousUnusableViewRow(evalRow));
      } else {
        viewRows.push(evalRow);
      }
    }

    const comp = summarizeComparison(
      parsed.trialId,
      { groupId: parsed.groupId, memberIds: parsed.memberIds },
      viewRows,
      th,
      provenanceFailed,
    );

    for (let ci = 0; ci < comp.views.length; ci++) {
      comp.views[ci].cameraConsistency = compactViewConsistencyMeta(viewConsistency[ci]);
    }

    if (ambiguousEntries.length > 0) {
      comp.reasons = ['camera-vs-movement-ambiguity', ...comp.reasons.filter((r) => r !== 'camera-vs-movement-ambiguity')];
      comp.cameraConsistency = {
        consistent: false,
        checkedViews,
        ambiguousViews: ambiguousEntries,
        preservedUsableViews: comp.usableViews,
      };
      comp.retakeGuidance = buildCameraRetakeGuidance(ambiguousEntries);
    } else if (usableCount > 0) {
      comp.cameraConsistency = {
        consistent: true,
        checkedViews,
        ambiguousViews: [],
        preservedUsableViews: comp.usableViews,
      };
    }

    comparisons.push(comp);
    if (comp.verdict === 'improved') improved += 1;
    else if (comp.verdict === 'regressed') regressed += 1;
    else inconclusive += 1;
  }

  return {
    format: GROUP_EVIDENCE_FORMAT,
    version: GROUP_EVIDENCE_VERSION,
    ok: sink.errors.length === 0,
    errors: sink.errors,
    warnings: sink.warnings,
    stats: baseStats({
      contexts: preparedContexts.length,
      usableViews: usableCount,
      unusableViews: preparedContexts.length - usableCount,
      independentViewGroups: ctxResult.independentViewGroups ?? 0,
      duplicateShaViews: ctxResult.duplicateShaViews ?? 0,
      cameraAmbiguousGroupViews,
      trialsEvaluated: comparisons.length,
      improved,
      regressed,
      inconclusive,
    }),
    comparisons,
    limitations: [...GROUP_EVIDENCE_LIMITATIONS],
  };
}
