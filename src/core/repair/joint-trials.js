/**
 * @fileoverview Phase 38 (A): 跨组件依赖闭包联合刚体纠错物理试算与安全门禁。
 *
 * 公开同步纯函数：
 *   `trialJointCorrections(model, catalog, requests, { maxTrials, observations })`
 * 与 Phase 37 `trialGroupCorrections` 返回同构的物理试算结构，但：
 *   - 每条请求的成员必须重新由 B 的 `resolveJointClosure(model, req.groupId)` 独立推导；
 *   - 不信任请求携带的 blockers / locked / source / seed 字段作为授权依据；
 *   - 仅接受真实自然种子、完整排序去重的成员并集与真正新增的跨组件闭包成员；
 *   - 独立重新核验全部受影响层级的真值锁/人工锁与组编号锁；
 *   - 复用 group-trials 内部共享的私有严格物理模式（`strictBoundaryMode`）：
 *     对全部基线外部接触做完整刚性重配对（boundaryPairs）、内部连接器不变、
 *     非目标件零漂移完整重放、机制/斜装/非刚性/松散啮合与碰撞门禁。
 *
 * 不复制整个物理引擎，不接受任意回调注入或跳过标志，不修改任何输入对象。
 */
import { resolveJointClosure } from './joint-closure.js';
import {
  createTrialPhysicsSession,
  validateBaseGroupRequest,
  prepareRigidGroupQueueEntry,
  executeRigidTrialQueues,
  resolveDeclaredModuleMembers,
  sameSortedIds,
  buildGroupIssue,
} from './group-trials.js';
import { byString, cleanId, isObj } from './group-geometry.js';

export const JOINT_TRIALS_FORMAT = 'brickkit-joint-trials/1';

function uniqueSortedIds(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const id = cleanId(raw);
    if (!id || seen.has(id)) return null;
    seen.add(id);
    out.push(id);
  }
  out.sort(byString);
  return out;
}

/**
 * 推导本次联合试算可能影响到的全部组编号（用于独立检查组编号级锁）：
 *   - 请求的自然种子编号与其闭包组件编号；
 *   - 任何成员集合与该闭包相交的已声明模块/子组件编号；
 *   - 每个成员自身及 snap 祖先对应的 branch:<rootId> 分支组编号；
 *   - 请求附带 seedGroupIds（附加保守作用域，绝不用于放宽锁检查）。
 */
function collectAffectedGroupIds(session, model, closure, req, requestedGroupId) {
  const ids = new Set();
  const add = (raw) => {
    const id = cleanId(raw);
    if (id) ids.add(id);
  };
  add(requestedGroupId);
  add(closure.groupId);
  for (const cid of Array.isArray(closure.componentIds) ? closure.componentIds : []) add(cid);
  if (Array.isArray(req?.seedGroupIds)) {
    for (const gid of req.seedGroupIds) add(gid);
  }
  if (Array.isArray(req?.aliases)) {
    for (const gid of req.aliases) add(gid);
  }

  const memberSet = new Set(closure.memberIds);
  const { byId, moduleIndex, indices } = session;

  for (const modName of moduleIndex.rows.keys()) {
    const resolved = resolveDeclaredModuleMembers(model, modName, byId, moduleIndex);
    if (!resolved) continue;
    if (resolved.memberIds.some((pid) => memberSet.has(pid))) add(`module:${modName}`);
  }

  for (const [subId, subMembers] of indices.declaredSubassemblies) {
    for (const pid of subMembers) {
      if (memberSet.has(pid)) {
        add(`subassembly:${subId}`);
        break;
      }
    }
  }

  const snapParent = new Map();
  for (const p of Array.isArray(model?.parts) ? model.parts : []) {
    if (!isObj(p) || typeof p.id !== 'string' || !p.id) continue;
    if (isObj(p.snap) && typeof p.snap.on === 'string' && p.snap.on) {
      snapParent.set(p.id, p.snap.on);
    }
  }
  for (const pid of memberSet) {
    add(`branch:${pid}`);
    let cur = snapParent.get(pid) || null;
    const guard = new Set([pid]);
    while (cur && !guard.has(cur)) {
      guard.add(cur);
      add(`branch:${cur}`);
      cur = snapParent.get(cur) || null;
    }
  }

  return [...ids].sort(byString);
}

function validateClosureShape(closure, groupId, source) {
  if (!isObj(closure)) return 'resolveJointClosure 未返回对象';
  if (!closure.ok) return 'resolveJointClosure 返回 ok:false';
  if (closure.groupId !== groupId) return `闭包 groupId=${String(closure.groupId)} 与请求不一致`;
  if (closure.source !== source) return `闭包 source=${String(closure.source)} 与请求前缀不一致`;
  if (!Array.isArray(closure.errors) || closure.errors.length > 0) return '闭包携带未预期 errors';
  if (!Array.isArray(closure.blockers)) return '闭包 blockers 不是数组';
  if (!Array.isArray(closure.steps)) return '闭包 steps 不是数组';
  const seed = uniqueSortedIds(closure.seedMemberIds);
  const members = uniqueSortedIds(closure.memberIds);
  const added = uniqueSortedIds(closure.addedMemberIds);
  if (!seed || seed.length === 0) return '闭包 seedMemberIds 缺失或非唯一';
  if (!members || members.length === 0) return '闭包 memberIds 缺失或非唯一';
  if (!added) return '闭包 addedMemberIds 缺失或非唯一';
  const seedSet = new Set(seed);
  for (const pid of seed) if (!members.includes(pid)) return `闭包成员缺失种子成员 ${pid}`;
  const expectedAdded = members.filter((pid) => !seedSet.has(pid));
  if (!sameSortedIds(added, expectedAdded)) return '闭包 addedMemberIds 与 seedMemberIds/memberIds 差集不一致';
  if (typeof closure.expanded !== 'boolean' || closure.expanded !== (expectedAdded.length > 0)) {
    return '闭包 expanded 与新增成员不一致';
  }
  if (!Array.isArray(closure.componentIds) || closure.componentIds.some((id) => !cleanId(id))) {
    return '闭包 componentIds 非法';
  }
  return null;
}

/**
 * Phase 38 (A): 联合刚体纠错物理试算（同步、只读、确定性）。
 *
 * @param {object} model 只读模型对象
 * @param {object} catalog 只读合并目录 `{ parts, colors }`
 * @param {Array<object>} requests 联合组请求列表（至少含 `{ groupId, memberIds }`，其余字段一律不用于授权）
 * @param {{maxTrials?: number, observations?: object}} [options]
 * @returns {object} 与 Phase 37 trialGroupCorrections 同构的试算报告
 */
export function trialJointCorrections(model, catalog, requests, options = {}) {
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

  const session = createTrialPhysicsSession(model, catalog, requests, safeOptions, JOINT_TRIALS_FORMAT);
  if (!session.ready) return session.finish();

  const { errors, pushExclusion } = session;
  const groupQueues = [];

  for (let i = 0; i < requests.length; i++) {
    const req = requests[i];
    const baseReq = validateBaseGroupRequest(req, i, session);
    if (!baseReq) continue;
    const { groupId, source, memberIds, memberSet } = baseReq;

    // 1) 由 B 独立重推自然种子的完整跨组件闭包；未知/非法种子直接报错。
    let closure;
    try {
      closure = resolveJointClosure(model, groupId);
    } catch (e) {
      errors.push(buildGroupIssue('joint-closure-failed', `${groupId} 的联合闭包推导异常：${e?.message || String(e)}`, { groupId }));
      pushExclusion(groupId, 'joint-closure-failed', '联合闭包推导异常');
      continue;
    }
    if (!closure || !closure.ok) {
      const first = Array.isArray(closure?.errors) ? closure.errors[0] : null;
      const code = cleanId(first?.code) || 'joint-closure-unresolved';
      const msg = `${groupId} 无法解析为真实自然种子：${first?.msg || '匿名闭包错误'}`;
      errors.push(buildGroupIssue(code, msg, { groupId, ...(first?.partId ? { partId: first.partId } : {}) }));
      pushExclusion(groupId, code, msg, first?.partId ? { partId: first.partId } : {});
      continue;
    }
    const shapeError = validateClosureShape(closure, groupId, source);
    if (shapeError) {
      errors.push(buildGroupIssue('joint-closure-malformed', `${groupId} 的联合闭包结构非法：${shapeError}`, { groupId }));
      pushExclusion(groupId, 'joint-closure-malformed', '联合闭包结构非法');
      continue;
    }

    const closureMemberIds = closure.memberIds.slice().sort(byString);
    const closureSeedIds = closure.seedMemberIds.slice().sort(byString);

    // 2) 交叉核验原始种子：请求若携带 seedMemberIds，必须与 B 推导的种子一致（不信任其授权作用）。
    if (Object.hasOwn(req, 'seedMemberIds') && req.seedMemberIds !== undefined) {
      const claimedSeed = uniqueSortedIds(req.seedMemberIds);
      if (!claimedSeed || !sameSortedIds(claimedSeed, closureSeedIds)) {
        errors.push(buildGroupIssue(
          'forged-group-membership',
          `${groupId} 携带的 seedMemberIds 与 B 推导的原始种子不一致（实有：${closureSeedIds.join(', ')}）`,
          { groupId }
        ));
        pushExclusion(groupId, 'forged-group-membership', '伪造或不一致的原始种子成员清单');
        continue;
      }
    }

    // 3) 成员必须与完整排序去重的闭包并集严格一致：截断/掺入无关件/成员遗漏均拒绝。
    if (!sameSortedIds(memberIds, closureMemberIds)) {
      const missing = closureMemberIds.filter((id) => !memberSet.has(id));
      const extra = memberIds.filter((id) => !closureMemberIds.includes(id));
      const detail = [
        missing.length ? `缺少 ${missing.slice(0, 6).join(', ')}` : '',
        extra.length ? `多出 ${extra.slice(0, 6).join(', ')}` : '',
      ].filter(Boolean).join('；') || '排序或重复性不一致';
      errors.push(buildGroupIssue(
        'forged-group-membership',
        `${groupId} 的成员清单与完整联合闭包不一致（${detail}）`,
        { groupId, ...(missing[0] ? { partId: missing[0] } : extra[0] ? { partId: extra[0] } : {}) }
      ));
      pushExclusion(groupId, 'forged-group-membership', `成员清单不是完整排序去重的联合闭包（${detail}）`,
        missing[0] ? { partId: missing[0] } : extra[0] ? { partId: extra[0] } : {});
      continue;
    }

    // 4) 闭包结构/机构阻断：绝不试算任何 blocker。
    if (closure.blockers.length > 0) {
      const codes = [...new Set(closure.blockers.map((b) => cleanId(b?.code) || 'blocker'))].sort(byString);
      const firstPart = closure.blockers.find((b) => cleanId(b?.partId))?.partId;
      pushExclusion(
        groupId,
        'joint-closure-blocked',
        `联合闭包存在结构/机构阻断（${codes.join(', ')}），禁止刚体试算`,
        firstPart ? { partId: firstPart } : {}
      );
      continue;
    }

    // 5) 必须为真实新增扩展（不含未扩展的原始种子/完整重复）。
    if (closure.expanded !== true || closure.addedMemberIds.length === 0) {
      pushExclusion(groupId, 'joint-not-expanded', '联合闭包未产生新增跨组件成员，不属于联合刚体纠错试算范围');
      continue;
    }

    // 6) 私有严格模式物理准备：独立锁检查 + 真实刚性跨接 + 完整边界接触核验。
    const affectedLockGroupIds = collectAffectedGroupIds(session, model, closure, req, groupId);
    const entry = prepareRigidGroupQueueEntry(session, {
      groupId,
      memberIds: closureMemberIds,
      memberSet: new Set(closureMemberIds),
      req,
      extraLockGroupIds: affectedLockGroupIds,
      strictBoundaryMode: true,
      crossCutSeedSet: new Set(closureSeedIds),
    });
    if (entry) groupQueues.push(entry);
    if (session.fieldGuard?.bailed) break;
  }

  return executeRigidTrialQueues(session, groupQueues, {
    trialIdPrefix: 'joint-trial',
    strictBoundaryMode: true,
  });
}

export default trialJointCorrections;
