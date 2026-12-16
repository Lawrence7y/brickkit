/**
 * @fileoverview Phase 37 C：分组（模块 / 声明子组件 / 完整 snap 分支）发现、依赖/锁推理、局部诊断与保守组级排名（只读）。
 *
 * `planGroupCorrections(model, catalog, { contexts, locations, review, observations, groupId })`
 *   - 分组来源只来自真实模型结构：
 *       · `module:<module id>`：modules[].parts 声明清单 ∪ 其 p.module/p.group 字段成员 ∪ 子模块（parent 链）成员；
 *       · `subassembly:<id>`：model.subassemblies[].parts（anchor 只作外部支撑，不是成员）；
 *       · `branch:<root>`：根实例 + 全部 snap.on 传递后代（完整闭包，只有 ≥2 成员、且内部真实刚性连通时才可能成为候选）。
 *   - 普通 `module` 标签/成员关系本身既不是刚性证明，也不是锁：所有候选都必须有真实的组内刚性
 *     凸点/侧凸点↔底孔连通（partConnectors + lockingClutchStats.antistudPairs），并存在真实的组外物理刚性接口。
 *   - 锁只强制人工/确认事实与模型硬保护（显式锁定字段、status:confirmed、confirmedBy、rootAt 偏移、
 *     lockedFacts(authority=user-confirmed)、mechanisms 运动件、带运动/斜装字段的声明子组件、mounts /
 *     p.subassembly 3D 挂装、subassemblyAnchor、restSupports/groundSupports/assemblyAccess、illegalLinks、
 *     review 人工/确认标记、locations inputLocked）；**不**整体复用 review.effectiveLocked/protected：
 *     组内 snap 父子依赖、`p.mount === p.snap.on` 的普通挂接依赖、模块/子组件分组字段本身随组整体移动，不算锁。
 *     组外零件通过 snap.on/mount/subassemblyAnchor/mounts/运动子组件锚点依赖组内成员 → 整组拒绝（external-dependent）。
 *   - 拒绝：伪造/未知成员、覆盖整个模型的组、非刚性/断连、仅落地或无物理外部接口、仅可动外部接口、
 *     部分重叠/拆分声明分组、未核实特殊几何（实例 pose、目录/连接器缺失）、snap 依赖断裂或成环。
 *   - 选择只看已登记唯一视角的整组并集残差（owner 像素并集 vs 前景掩膜：excess / 邻近缺失），不看颜色或链接；
 *     overbroad 照片不参与投票；显式 `groupId` 只收窄报告范围，可在可见健康组上测试，但不绕过任何锁或结构校验。
 *   - 等成员集合去重：module 优先于 subassembly 优先于 branch；被去重的别名 id 仍可被显式 groupId 选中。
 *
 * `rankGroupCorrections(plan, physical, visual)`
 *   - 精确校验 plan（groups/requests 同一完整 Group 行）、physical（GroupTrial 成员/位姿集合、每成员一条 change、
 *     无越界或非几何字段改动）、visual（GroupComparison 一 joining feasible trial、independenceGroup 归并、
 *     回归优先、SHA/方向近重复防护、聚合字段自洽）；
 *   - 每组只有“物理可行 + 多独立方向改善 + 无回归 + 唯一未被同投影/证据阻塞、且严格支配全部 improved 试组（含并列组）”
 *     才列为 review-candidate；并列/同投影重复 → ambiguous（competingTrialIds 只列最佳并列者）；
 *     重叠成员集合的多个获胜分组不得同时推荐，一律改判 ambiguous。
 *
 * 只读、确定性、不修改任何输入；永不确认身份（identityAccepted 恒为 false）；不访问网络/文件。
 */
import { partConnectors, partsConnected, lockingClutchStats } from '../connectors/matching.js';
import { partBoxes } from '../collision/boxes.js';
import {
  isRecord,
  byString,
  round4,
  cleanText,
  cleanId,
  intOrZero,
  idList,
  uniqueSorted,
  normalizeModel,
  normalizeCatalog,
  normalizeContexts,
  extractPhotoRisk,
  dirVector,
  angleBetween,
  validateComparisonViews,
  groupComparisonViews,
  improvedContradictions,
  comparisonAggregateContradictions,
  dominates,
  supportPhotoIds,
  comparisonEvidenceKey,
  canonicalAfterKey,
  CORRECTION_PLAN_THRESHOLDS,
  CORRECTION_RANK_THRESHOLDS,
} from './correction-plan.js';

const PT = CORRECTION_PLAN_THRESHOLDS;
const RT = CORRECTION_RANK_THRESHOLDS;

export const GROUP_PLAN_THRESHOLDS = Object.freeze({
  maxDiscoveredGroups: 128,
  maxRequests: 24,
  maxResidualViews: PT.maxViewsPerTarget,
  maxInterfaces: 8,
  maxLockReasons: 6,
  maxDependentLines: 4,
  maxListedReasons: 8,
  // 组级并集残差阈值：整组投影面积远大于单件，一个凸点的整组平移只改边界薄带
  // （实测 ~0.6% excess / ~1.2% missing），逐件口径的 0.15 占比会把真实整组平移漏掉；
  // 绝对像素下限仍为 4，防止单像素噪声触发组试换。
  minOwnerPixelsPerView: PT.minOwnerPixelsPerView,
  minExcessPixels: PT.minExcessPixels,
  minExcessRatio: 0.001,
  minMissingPixels: PT.minMissingPixels,
  minMissingRatio: 0.001,
  maxMissingRadiusPx: PT.maxMissingRadiusPx,
  directionSeparationDeg: PT.directionSeparationDeg,
});

export const GROUP_RANK_THRESHOLDS = Object.freeze({
  minSupportViews: RT.minSupportViews,
  minDistinctSupportSha: RT.minDistinctSupportSha,
  directionSeparationDeg: RT.directionSeparationDeg,
  maxCompetingTrialIds: 12,
});

const G = GROUP_PLAN_THRESHOLDS;
const GR = GROUP_RANK_THRESHOLDS;

const GROUP_SOURCES = new Set(['module', 'subassembly', 'branch']);
const GROUP_TRIAL_KINDS = new Set(['move', 'rotate', 'combined']);
const GROUP_TRIAL_STATUSES = new Set(['feasible', 'rejected', 'unverified']);
const GROUP_VERDICTS = new Set(['improved', 'regressed', 'inconclusive']);
const ROTS = new Set([0, 90, 180, 270]);
const UPS = new Set(['+x', '-x', '+y', '-y', '+z', '-z']);
const POSE_KEYS = ['part', 'at', 'rot', 'up', 'snot', 'rootAt', 'snap'];
const SNAP_KEYS = ['on', 'stud', 'receptor', 'under', 'rot', 'up', 'along'];
const KIND_LABELS = Object.freeze({ move: '整体平移/换位', rotate: '整体旋转', combined: '旋转+换位' });

const LIMITATIONS = Object.freeze([
  '只读：不修改模型、零件状态、组声明或任何输入；不写回、不确认身份（identityAccepted 恒为 false）。',
  '分组只来自模型声明（modules/subassemblies）与完整 snap 依赖分支，并须经真实凸点/侧凸点↔底孔（partConnectors + lockingClutchStats.antistudPairs）组内连通与真实组外刚性接口校验；普通分组标签本身不是刚性证明，也不是锁。',
  '整组轮廓残差来自已登记唯一视角的 owner 像素并集与照片前景掩膜之差（excess / 邻近缺失），是几何投影假设，不是身份确认；不使用颜色或链接作为选择依据。',
  '组校正只考虑单一刚体变换假设（四分之一转 + 平移/换位到同一支撑的其它凸点）；组内 snap 父子依赖与 p.mount===p.snap.on 的普通依赖随组整体移动，不视为锁；组外依赖、机构/斜装/mounts/anchor 与人工确认锁定仍强制生效，无权解锁部分声明分组。',
  '未登记、重复 SHA 或整幅（overbroad）照片不参与整组残差投票；缺证或未见残差的组保持现状。',
]);

const RANK_LIMITATIONS = Object.freeze([
  '排名只接受物理可行（feasible）且多独立方向视角改善（improved）、无回归、无并列的组试换；并列、同投影重复或重叠分组获胜者之间一律保守弃权。',
  '锁定的组、未请求的组、零预算、试换成员/位姿集合与请求不一致、或视觉聚合自相矛盾，均不产生推荐。',
  '只列为人工复核候选（review-candidate），不自动改模型、不确认身份、不改变 diff/validate 门槛。',
  '决策与动作均为确定性排序；不按输入顺序、trialId 或件号决胜。',
]);

// ───────────────────────────── 通用工具（含 groupId 的 issue）

function addGroupIssue(list, code, msg, extra = {}) {
  const item = { code, msg };
  if (extra.groupId) item.groupId = extra.groupId;
  if (extra.partId) item.partId = extra.partId;
  if (extra.photoId) item.photoId = extra.photoId;
  if (extra.trialId) item.trialId = extra.trialId;
  list.push(item);
}

function groupIssueKey(issue) {
  return [issue.code, issue.groupId || '', issue.partId || '', issue.photoId || '', issue.trialId || '', issue.msg].join('\u0000');
}

function finalizeGroupIssues(list) {
  const seen = new Set();
  const out = [];
  for (const issue of list) {
    const key = groupIssueKey(issue);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(issue);
  }
  out.sort((a, b) => byString(a.code, b.code)
    || byString(a.groupId || '', b.groupId || '')
    || byString(a.partId || '', b.partId || '')
    || byString(a.photoId || '', b.photoId || '')
    || byString(a.trialId || '', b.trialId || '')
    || byString(a.msg, b.msg));
  return out;
}

function emptyResidual() {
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
    overlapRatio: 0,
  };
}

function independentDirections(views) {
  const kept = [];
  for (const view of views) {
    if (!view.direction) continue;
    const vec = dirVector(view.direction.az, view.direction.el);
    if (kept.every((other) => angleBetween(other, vec) >= G.directionSeparationDeg)) kept.push(vec);
  }
  return kept.length;
}

// ───────────────────────────── 几何：连接器、刚性邻接、外部接口

function catalogDefForConnectors(entry) {
  if (!entry || !Array.isArray(entry.size) || !(entry.height > 0)) return null;
  return {
    ...(isRecord(entry.raw) ? entry.raw : {}),
    size: entry.size,
    h: entry.height,
    ...(entry.kind ? { kind: entry.kind } : {}),
  };
}

function fallbackBoxes(raw) {
  const at = raw?.at;
  if (!Array.isArray(at) || at.length !== 3 || !at.every((v) => typeof v === 'number' && Number.isFinite(v))) return [];
  return [{ x0: at[0] - 0.5, x1: at[0] + 0.5, y0: at[1], y1: at[1] + 1, z0: at[2] - 0.5, z1: at[2] + 0.5 }];
}

function boxesBounds(boxes) {
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const b of boxes) {
    if (!b || ![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every((v) => typeof v === 'number' && Number.isFinite(v))) continue;
    if (b.x0 < x0) x0 = b.x0;
    if (b.x1 > x1) x1 = b.x1;
    if (b.y0 < y0) y0 = b.y0;
    if (b.y1 > y1) y1 = b.y1;
    if (b.z0 < z0) z0 = b.z0;
    if (b.z1 > z1) z1 = b.z1;
  }
  if (![x0, x1, y0, y1, z0, z1].every(Number.isFinite)) return null;
  return { x0, x1, y0, y1, z0, z1 };
}

function boundsOverlap(a, b, margin) {
  return a.x0 <= b.x1 + margin && a.x1 >= b.x0 - margin
    && a.y0 <= b.y1 + margin && a.y1 >= b.y0 - margin
    && a.z0 <= b.z1 + margin && a.z1 >= b.z0 - margin;
}

function buildGeometryIndex(modelParts, catalogInfo) {
  const entries = new Map();
  const unavailable = new Map();
  const unsupported = new Map();
  let globalFloor = null;
  for (const part of modelParts.values()) {
    const pid = part.partId;
    const raw = part.raw || {};
    const entry = catalogInfo.get(part.part);
    const def = entry ? catalogDefForConnectors(entry) : null;
    let conn = null;
    if (def) {
      try {
        conn = partConnectors(raw, def);
      } catch {
        conn = null;
      }
    }
    if (!def || !conn) {
      unavailable.set(pid, !entry ? `目录缺少件号 ${part.part} 的定义` : '目录定义尺寸/连接器不可用');
    }
    if (raw.pose !== undefined && raw.pose !== null) unsupported.set(pid, '实例姿态 pose 未经验证');
    let boxes = [];
    if (def) {
      try {
        boxes = partBoxes(raw, def);
      } catch {
        boxes = [];
      }
    }
    if (!Array.isArray(boxes) || boxes.length === 0) boxes = fallbackBoxes(raw);
    const bounds = boxesBounds(boxes);
    const floor = bounds ? Math.min(...boxes.filter((b) => b && Number.isFinite(b.y0)).map((b) => b.y0)) : null;
    if (floor !== null && (globalFloor === null || floor < globalFloor)) globalFloor = floor;
    entries.set(pid, { def, conn, bounds, floor });
  }
  const neighbors = new Map();
  const link = (a, b, info) => {
    if (!neighbors.has(a)) neighbors.set(a, new Map());
    if (!neighbors.has(b)) neighbors.set(b, new Map());
    neighbors.get(a).set(b, info);
    neighbors.get(b).set(a, info);
  };
  const ids = [...modelParts.keys()].sort(byString);
  const margin = 1.0;
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const a = entries.get(ids[i]);
      const b = entries.get(ids[j]);
      if (!a?.conn || !b?.conn || !a.bounds || !b.bounds) continue;
      if (!boundsOverlap(a.bounds, b.bounds, margin)) continue;
      const stats = lockingClutchStats(a.conn, b.conn);
      const rigid = stats.antistudPairs > 0;
      let connected = rigid;
      if (!connected) {
        try {
          connected = partsConnected(modelParts.get(ids[i]).raw, a.def, modelParts.get(ids[j]).raw, b.def, a.conn, b.conn);
        } catch {
          connected = false;
        }
      }
      if (rigid || connected) link(ids[i], ids[j], { rigid, connected: true });
    }
  }
  const connected = (a, b) => {
    if (!a || !b || a === b) return false;
    const row = neighbors.get(a);
    return Boolean(row && row.has(b) && row.get(b).connected);
  };
  return { entries, neighbors, unavailable, unsupported, globalFloor, connected };
}

// ───────────────────────────── 整组并集残差（已登记唯一视角）

function prepareResidualViews(contexts, modelParts, overbroad) {
  const views = [];
  for (const ctx of contexts) {
    if (overbroad.has(ctx.photoId)) continue;
    const { photoId, sha, kind, w, h, mask, owners, ids, pose } = ctx;
    const idByIndex = new Array(ids.length);
    for (let k = 0; k < ids.length; k += 1) {
      const pid = cleanId(ids[k]);
      idByIndex[k] = pid && modelParts.has(pid) ? pid : null;
    }
    const counts = new Map();
    const total = w * h;
    for (let i = 0; i < total; i += 1) {
      const oi = owners[i];
      if (oi < 0 || oi >= idByIndex.length) continue;
      const pid = idByIndex[oi];
      if (!pid) continue;
      let c = counts.get(pid);
      if (!c) {
        c = { ownerPixels: 0, insidePixels: 0, excessPixels: 0 };
        counts.set(pid, c);
      }
      c.ownerPixels += 1;
      if (mask[i] === 1) c.insidePixels += 1;
      else c.excessPixels += 1;
    }
    if (counts.size === 0) continue;
    const R = G.maxMissingRadiusPx;
    const missingMap = new Map();
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const idx = y * w + x;
        if (mask[idx] !== 1 || owners[idx] !== -1) continue;
        const set = new Set();
        for (let dy = -R; dy <= R; dy += 1) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -R; dx <= R; dx += 1) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            const oi = owners[yy * w + xx];
            if (oi < 0 || oi >= idByIndex.length) continue;
            const nb = idByIndex[oi];
            if (nb) set.add(nb);
          }
        }
        if (set.size === 0) continue;
        const arr = [...set].sort(byString);
        const key = arr.join('\u0000');
        const cur = missingMap.get(key);
        if (cur) cur.count += 1;
        else missingMap.set(key, { ids: arr, count: 1 });
      }
    }
    views.push({
      photoId,
      sha256: sha,
      kind,
      direction: pose ? { az: pose.az, el: pose.el } : null,
      counts,
      missingSets: [...missingMap.values()],
    });
  }
  return views;
}

/**
 * 整组并集残差：owner 像素按实例唯一归属求和（无重复计数）；缺失前景像素按“半径内出现的
 * 全部 owner 实例 id 集合”归属——只有当该集合完全落在组内时才计入整组缺失（组内多成员共同
 * 邻接因此不会像逐件口径那样被丢弃，也不会跨组重复计数）。
 */
function accumulateResiduals(views, candidates) {
  const aggByKey = new Map();
  const index = new Map();
  for (const cand of candidates) {
    aggByKey.set(cand.key, {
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
      overlapRatio: 0,
    });
    for (const pid of cand.memberIds) {
      if (!index.has(pid)) index.set(pid, []);
      index.get(pid).push(cand);
    }
  }
  for (const view of views) {
    const perCand = new Map();
    for (const cand of candidates) {
      let owner = 0, inside = 0, excess = 0;
      for (const pid of cand.memberIds) {
        const c = view.counts.get(pid);
        if (!c) continue;
        owner += c.ownerPixels;
        inside += c.insidePixels;
        excess += c.excessPixels;
      }
      if (owner <= 0) continue;
      perCand.set(cand, { ownerPixels: owner, insidePixels: inside, excessPixels: excess, missingPixels: 0 });
    }
    if (perCand.size === 0) continue;
    for (const set of view.missingSets) {
      const cands = index.get(set.ids[0]) || [];
      for (const cand of cands) {
        const row = perCand.get(cand);
        if (!row) continue;
        let all = true;
        for (const id of set.ids) {
          if (!cand.set.has(id)) {
            all = false;
            break;
          }
        }
        if (all) row.missingPixels += set.count;
      }
    }
    for (const [cand, row] of perCand) {
      const agg = aggByKey.get(cand.key);
      const ratioExcess = row.ownerPixels > 0 ? row.excessPixels / row.ownerPixels : 0;
      const baseMissing = row.ownerPixels + row.missingPixels;
      const ratioMissing = baseMissing > 0 ? row.missingPixels / baseMissing : 0;
      const excessFlag = row.ownerPixels >= G.minOwnerPixelsPerView
        && row.excessPixels >= G.minExcessPixels
        && ratioExcess >= G.minExcessRatio;
      const missingFlag = row.ownerPixels >= G.minOwnerPixelsPerView
        && row.missingPixels >= G.minMissingPixels
        && ratioMissing >= G.minMissingRatio;
      agg.views.push({
        photoId: view.photoId,
        sha256: view.sha256,
        kind: view.kind,
        direction: view.direction ? { az: view.direction.az, el: view.direction.el } : null,
        ownerPixels: row.ownerPixels,
        insidePixels: row.insidePixels,
        excessPixels: row.excessPixels,
        missingPixels: row.missingPixels,
        excessRatio: round4(ratioExcess),
        missingRatio: round4(ratioMissing),
        overlapRatio: round4(row.insidePixels / row.ownerPixels),
        excessFlag,
        missingFlag,
      });
      agg.ownerPixels += row.ownerPixels;
      agg.insidePixels += row.insidePixels;
      agg.excessPixels += row.excessPixels;
      agg.missingPixels += row.missingPixels;
      if (ratioExcess > agg.maxExcessRatio) agg.maxExcessRatio = ratioExcess;
      if (ratioMissing > agg.maxMissingRatio) agg.maxMissingRatio = ratioMissing;
    }
  }
  const out = new Map();
  for (const [key, agg] of aggByKey) {
    const flaggedExcess = agg.views.filter((view) => view.excessFlag);
    const flaggedMissing = agg.views.filter((view) => view.missingFlag);
    const viewsOut = agg.views.length > G.maxResidualViews ? agg.views.slice(0, G.maxResidualViews) : agg.views;
    out.set(key, {
      views: viewsOut,
      ownerPixels: agg.ownerPixels,
      insidePixels: agg.insidePixels,
      excessPixels: agg.excessPixels,
      missingPixels: agg.missingPixels,
      excessViewCount: flaggedExcess.length,
      missingViewCount: flaggedMissing.length,
      excessDirections: independentDirections(flaggedExcess),
      missingDirections: independentDirections(flaggedMissing),
      maxExcessRatio: round4(agg.maxExcessRatio),
      maxMissingRatio: round4(agg.maxMissingRatio),
      overlapRatio: agg.ownerPixels > 0 ? round4(agg.insidePixels / agg.ownerPixels) : 0,
    });
  }
  return out;
}

// ───────────────────────────── 输入旁证（review / locations，仅取可见性与人工/确认锁）

function parseReview(review, modelParts, errors, warnings) {
  const rows = new Map();
  if (review === undefined || review === null) {
    addGroupIssue(warnings, 'review-absent', '未提供 review；不读取 Phase34 可见性/人工锁旁证，只按模型、contexts 与 lockedFacts 判定分组');
    return rows;
  }
  if (!isRecord(review)) {
    addGroupIssue(errors, 'review-invalid', 'review 必须是对象');
    return rows;
  }
  if (review.ok === false) addGroupIssue(errors, 'review-not-ok', 'review.ok=false，拒绝在其上做组规划');
  if (Array.isArray(review.errors) && review.errors.length > 0) {
    addGroupIssue(errors, 'review-has-errors', `review.errors 非空（${review.errors.length} 条），拒绝在其上做组规划`);
  }
  if (!Array.isArray(review.parts)) {
    addGroupIssue(errors, 'review-invalid', 'review.parts 必须是数组');
    return rows;
  }
  for (const row of review.parts) {
    if (!isRecord(row)) {
      addGroupIssue(errors, 'review-row-invalid', 'review.parts 中存在非对象行');
      continue;
    }
    const partId = cleanId(row.partId);
    if (!partId) {
      addGroupIssue(errors, 'review-row-invalid', 'review.parts 行缺少有效 partId');
      continue;
    }
    if (rows.has(partId)) {
      addGroupIssue(errors, 'review-row-duplicate', `review.parts 中 partId 重复：${partId}`, { partId });
      continue;
    }
    if (!modelParts.has(partId)) {
      addGroupIssue(errors, 'review-row-unknown', `review.parts 引用了模型中不存在的实例：${partId}`, { partId });
      continue;
    }
    rows.set(partId, {
      locked: row.locked === true,
      confirmed: row.confirmedLock === true || row.status === 'confirmed',
      visible: intOrZero(row.visibleEvidence?.usableViewCount) > 0,
    });
  }
  return rows;
}

function parseLocations(locations, modelParts, errors, warnings) {
  const rows = new Map();
  if (locations === undefined || locations === null) {
    addGroupIssue(warnings, 'locations-absent', '未提供 locations；不读取 Phase35 可见性/lock 旁证');
    return rows;
  }
  if (!isRecord(locations)) {
    addGroupIssue(errors, 'locations-invalid', 'locations 必须是对象');
    return rows;
  }
  if (locations.ok === false) addGroupIssue(errors, 'locations-not-ok', 'locations.ok=false，拒绝在其上做组规划');
  if (Array.isArray(locations.errors) && locations.errors.length > 0) {
    addGroupIssue(errors, 'locations-has-errors', `locations.errors 非空（${locations.errors.length} 条），拒绝在其上做组规划`);
  }
  if (!Array.isArray(locations.parts)) {
    addGroupIssue(errors, 'locations-invalid', 'locations.parts 必须是数组');
    return rows;
  }
  for (const row of locations.parts) {
    if (!isRecord(row)) {
      addGroupIssue(errors, 'location-row-invalid', 'locations.parts 中存在非对象行');
      continue;
    }
    const partId = cleanId(row.partId);
    if (!partId) {
      addGroupIssue(errors, 'location-row-invalid', 'locations.parts 行缺少有效 partId');
      continue;
    }
    if (rows.has(partId)) {
      addGroupIssue(errors, 'location-row-duplicate', `locations.parts 中 partId 重复：${partId}`, { partId });
      continue;
    }
    if (!modelParts.has(partId)) {
      addGroupIssue(errors, 'location-row-unknown', `locations.parts 引用了模型中不存在的实例：${partId}`, { partId });
      continue;
    }
    const observations = row.observations === undefined ? [] : row.observations;
    if (!Array.isArray(observations)) {
      addGroupIssue(errors, 'location-row-invalid', `locations.parts ${partId} 的 observations 不是数组`, { partId });
      continue;
    }
    let bad = false;
    let usable = 0;
    for (const obs of observations) {
      if (!isRecord(obs) || cleanId(obs.partId) !== partId) {
        addGroupIssue(errors, 'location-observation-invalid', `locations ${partId} 的 observation 非法或 partId 不一致`, { partId });
        bad = true;
        break;
      }
      if (obs.usable === true && Number.isInteger(obs.ownerPixels) && obs.ownerPixels > 0) usable += 1;
    }
    if (bad) continue;
    rows.set(partId, {
      inputLocked: row.inputLocked === true,
      inputStatus: typeof row.inputStatus === 'string' ? row.inputStatus.trim() : null,
      usableObservations: usable,
    });
  }
  return rows;
}

// ───────────────────────────── 硬锁（人工/确认 + 模型硬保护）

function subassemblyHasMotion(sub) {
  if (!isRecord(sub)) return false;
  for (const key of ['axis', 'pivot', 'restAngle', 'range', 'offset', 'groups', 'groupAxes', 'travel']) {
    if (sub[key] !== undefined && sub[key] !== null) return true;
  }
  if (typeof sub.type === 'string' && ['hinge', 'slide', 'removable'].includes(sub.type)) return true;
  return false;
}

function collectGroupHardLocks(model, modelParts, reviewRows, locationRows, observations) {
  const locks = new Map();
  // 结构化锁来源（只增不减，不改变 Phase 37 的 locks/文案）：explicit / confirmed / lockedFacts / mechanism / support / unsupported
  const kinds = new Map();
  const add = (id, reason, kind = 'explicit') => {
    const pid = cleanId(id);
    if (!pid) return;
    if (!locks.has(pid)) locks.set(pid, new Set());
    locks.get(pid).add(reason);
    if (!kinds.has(pid)) kinds.set(pid, new Map());
    const row = kinds.get(pid);
    if (!row.has(reason)) row.set(reason, kind);
  };
  for (const field of ['protectedPartIds', 'protected', 'lockedPartIds', 'lockedIds', 'locked', 'manualLocks']) {
    for (const source of [model?.[field], model?.meta?.[field]]) {
      for (const id of idList(source)) add(id, `模型显式 ${field}`, 'explicit');
    }
  }
  // 普通模块/子组件模块的成员关系本身不是锁：组整体移动时可安全随组移动。
  for (const mechanism of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    if (!isRecord(mechanism)) continue;
    const label = cleanId(mechanism.id) || '?';
    for (const id of idList(mechanism.parts)) add(id, `机构 ${label} 运动件`, 'mechanism');
    for (const grp of Array.isArray(mechanism.groups) ? mechanism.groups : []) {
      for (const id of idList(grp)) add(id, `机构 ${label} 运动件`, 'mechanism');
    }
  }
  for (const sub of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!isRecord(sub)) continue;
    const label = cleanId(sub.id) || '?';
    if (subassemblyHasMotion(sub)) {
      for (const id of idList(sub.parts)) add(id, `声明子组件 ${label} 含运动/斜装字段（不自动试点）`, 'mechanism');
      add(sub.anchor, `声明子组件 ${label} 的锚点（运动/斜装）`, 'mechanism');
    }
  }
  for (const name of ['restSupports', 'groundSupports', 'assemblyAccess']) {
    for (const item of Array.isArray(model?.[name]) ? model[name] : []) {
      if (!isRecord(item)) continue;
      for (const id of [...idList(item.part), ...idList(item.parts), ...idList(item.on), ...idList(item.lift?.parts)]) {
        add(id, `${name} 依赖`, 'support');
      }
      for (const insertion of Array.isArray(item.insertions) ? item.insertions : []) {
        if (isRecord(insertion)) add(insertion.part, `${name} 插入件`, 'support');
      }
    }
  }
  for (const link of Array.isArray(model?.illegalLinks) ? model.illegalLinks : []) {
    if (!isRecord(link)) continue;
    add(link.a, 'illegalLinks 声明件', 'support');
    add(link.b, 'illegalLinks 声明件', 'support');
  }
  for (const part of modelParts.values()) {
    const raw = part.raw || {};
    const pid = part.partId;
    const snapOn = isRecord(raw.snap) ? cleanId(raw.snap.on) : null;
    const mount = cleanId(raw.mount);
    if (mount) {
      // p.mount === p.snap.on：普通挂接依赖（内部随组移动 / 外部为支撑接口），不算锁。
      if (snapOn !== mount) add(pid, `挂接 mount=${mount} 与 snap.on 不一致（未核实挂接/斜装依赖）`, 'unsupported');
    }
    if (raw.subassembly !== undefined && raw.subassembly !== null && raw.subassembly !== '') {
      const subRef = cleanId(raw.subassembly);
      const label = subRef || String(raw.subassembly).slice(0, 40);
      add(pid, `3D 子组件/mounts 成员 subassembly=${label}`, 'unsupported');
    }
    const anchor = cleanId(raw.subassemblyAnchor);
    if (anchor) {
      add(pid, '声明了 subassemblyAnchor（3D 锚装）', 'unsupported');
      add(anchor, `被 ${pid} 指定为 subassemblyAnchor（3D 锚装）`, 'unsupported');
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
      if (raw[field] === true) add(pid, `显式 ${label}`, field === 'userConfirmed' ? 'confirmed' : 'explicit');
    }
    if (cleanId(raw.lockedBy) || cleanId(raw.lockReason)) {
      add(pid, `锁定说明：${cleanId(raw.lockReason) || cleanId(raw.lockedBy)}`, 'explicit');
    }
    if (cleanId(raw.confirmedBy)) add(pid, `confirmedBy:${cleanId(raw.confirmedBy)}`, 'confirmed');
    if (part.status === 'confirmed') add(pid, 'status:confirmed', 'confirmed');
    if (Array.isArray(raw.rootAt) && Array.isArray(raw.at)
      && raw.rootAt.some((value, index) => value !== raw.at[index])) {
      add(pid, 'rootAt 与 at 不一致（固定根偏移）', 'explicit');
    }
  }
  for (const [pid, row] of reviewRows) {
    if (row.locked) add(pid, 'review 人工锁定', 'explicit');
    if (row.confirmed) add(pid, 'review 确认（status:confirmed）', 'confirmed');
  }
  // locations 的 inputLocked 是融合层聚合标志（fuse-locations：显式零件锁 ∨ 模型锁清单 ∨ inputStatus==='confirmed'），
  // 不能一概记为“显式锁定”：否则只有 confirmed 的组会被派生的 inputLocked 伪装成 lock-explicit，
  // 掩盖真实锁来源。按已有证据区分：真实显式锁同时存在时保留 explicit；仅由 confirmed 派生时记 confirmed；
  // 无任何模型/复核证据可解释的独立 inputLocked 仍按显式输入锁阻断（不降低保护强度）。
  for (const [pid, row] of locationRows) {
    if (!row.inputLocked) continue;
    const existingKinds = new Set((kinds.get(pid) || new Map()).values());
    let kind = 'explicit';
    if (existingKinds.has('explicit')) kind = 'explicit';
    else if (row.inputStatus === 'confirmed' || existingKinds.has('confirmed')) kind = 'confirmed';
    add(pid, 'locations 输入 inputLocked', kind);
  }
  for (const facts of [observations?.lockedFacts, model?.meta?.lockedFacts]) {
    for (const fact of Array.isArray(facts) ? facts : []) {
      if (!isRecord(fact) || fact.authority !== 'user-confirmed') continue;
      const key = cleanId(fact.key) || '?';
      for (const id of idList(fact.partIds)) add(id, `user-confirmed 真值锁 ${key}`, 'lockedFacts');
    }
  }
  return { locks, kinds };
}

/** 组编号级锁（与 A 同口径）：见模型/元数据 lockedGroupIds、protectedGroupIds 与观察清单 user-confirmed 的 groupIds/groupId。 */
function collectGroupIdLocks(model, observations) {
  const locks = new Map();
  const kinds = new Map();
  const add = (id, reason, kind = 'explicit') => {
    const gid = cleanId(id);
    if (!gid) return;
    if (!locks.has(gid)) locks.set(gid, new Set());
    locks.get(gid).add(reason);
    if (!kinds.has(gid)) kinds.set(gid, new Map());
    const row = kinds.get(gid);
    if (!row.has(reason)) row.set(reason, kind);
  };
  for (const field of ['lockedGroupIds', 'protectedGroupIds']) {
    for (const source of [model?.[field], model?.meta?.[field]]) {
      for (const id of idList(source)) add(id, `模型显式组锁 ${field}`, 'explicit');
    }
  }
  for (const facts of [observations?.lockedFacts, model?.meta?.lockedFacts]) {
    for (const fact of Array.isArray(facts) ? facts : []) {
      if (!isRecord(fact) || fact.authority !== 'user-confirmed') continue;
      const key = cleanId(fact.key) || '?';
      for (const id of [...idList(fact.groupIds), ...idList(fact.groupId)]) add(id, `user-confirmed 组真值锁 ${key}`, 'lockedFacts');
    }
  }
  return { locks, kinds };
}

// ───────────────────────────── 分组发现

function readMountDependencies(model, modelParts) {
  const mounts = [];
  const mountIds = new Set();
  for (const m of Array.isArray(model?.mounts) ? model.mounts : []) {
    if (!isRecord(m)) continue;
    const id = cleanId(m.id);
    if (id) mountIds.add(id);
    const label = id || cleanId(m.submodel) || '?';
    const on = cleanId(m.on) || null;
    const parts = [];
    if (id) {
      for (const part of modelParts.values()) {
        if (cleanId(part.raw?.subassembly) === id) parts.push(part.partId);
      }
    }
    mounts.push({ id: label, on, parts: uniqueSorted(parts) });
  }
  return { mounts, mountIds };
}

function computeSnapGraph(modelParts) {
  const snapParent = new Map();
  for (const part of modelParts.values()) {
    const raw = part.raw || {};
    const on = isRecord(raw.snap) ? cleanId(raw.snap.on) : null;
    if (on) snapParent.set(part.partId, on);
  }
  const broken = new Set();
  const cyclic = new Set();
  for (const start of [...modelParts.keys()].sort(byString)) {
    let cur = start;
    const path = [];
    const idx = new Map();
    while (cur) {
      if (!modelParts.has(cur)) {
        for (const id of path) broken.add(id);
        break;
      }
      if (idx.has(cur)) {
        for (const id of path) broken.add(id);
        for (let i = idx.get(cur); i < path.length; i += 1) cyclic.add(path[i]);
        break;
      }
      if (broken.has(cur)) {
        for (const id of path) broken.add(id);
        break;
      }
      idx.set(cur, path.length);
      path.push(cur);
      cur = snapParent.get(cur) || null;
    }
  }
  return { snapParent, broken, cyclic };
}

function discoverModuleCandidates(model, modelParts, mountIds) {
  const rows = new Map();
  for (const m of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isRecord(m)) continue;
    const id = cleanId(m.id);
    if (!id) continue;
    let row = rows.get(id);
    if (!row) {
      row = { id, label: cleanText(m.label, 60), row: m, subassembly: m.subassembly === true, listed: [], unknown: [], fieldOnly: false };
      rows.set(id, row);
    } else if (!row.label && m.label) {
      row.label = cleanText(m.label, 60);
    }
    for (const rawId of Array.isArray(m.parts) ? m.parts : []) {
      const pid = typeof rawId === 'string' ? cleanId(rawId) : null;
      if (pid && modelParts.has(pid)) row.listed.push(pid);
      else row.unknown.push(typeof rawId === 'string' ? rawId.slice(0, 40) : String(rawId).slice(0, 40));
    }
  }
  const fieldMembers = new Map();
  for (const part of modelParts.values()) {
    const raw = part.raw || {};
    const mid = cleanId(raw.module) ?? cleanId(raw.group);
    if (!mid) continue;
    if (!fieldMembers.has(mid)) fieldMembers.set(mid, []);
    fieldMembers.get(mid).push(part.partId);
  }
  // 仅由 p.module / p.group 引用、未在 modules 中声明的模块同样是真实成员关系（与 A 的 resolveDeclaredModuleMembers 同口径）。
  for (const mid of [...fieldMembers.keys()].sort(byString)) {
    if (rows.has(mid)) continue;
    rows.set(mid, { id: mid, label: null, row: {}, subassembly: false, listed: [], unknown: [], fieldOnly: true });
  }
  const childModules = new Map();
  for (const row of rows.values()) {
    const parent = cleanId(row.row.parent);
    if (!parent || parent === row.id || !rows.has(parent)) continue;
    if (!childModules.has(parent)) childModules.set(parent, []);
    childModules.get(parent).push(row.id);
  }
  for (const list of childModules.values()) list.sort(byString);
  const memo = new Map();
  const resolve = (id, stack) => {
    if (memo.has(id)) return memo.get(id);
    if (stack.has(id)) return { known: new Set(), unknown: [], cyclic: true };
    const row = rows.get(id);
    stack.add(id);
    const known = new Set([...row.listed, ...(fieldMembers.get(id) || [])]);
    const unknown = [...row.unknown];
    let cyclic = false;
    for (const cid of childModules.get(id) || []) {
      const sub = resolve(cid, stack);
      for (const k of sub.known) known.add(k);
      unknown.push(...sub.unknown);
      cyclic = cyclic || sub.cyclic;
    }
    stack.delete(id);
    const out = { known, unknown, cyclic };
    if (!stack.size) memo.set(id, out);
    return out;
  };
  const raws = [];
  const declared = [];
  for (const id of [...rows.keys()].sort(byString)) {
    const row = rows.get(id);
    const info = resolve(id, new Set());
    const memberIds = uniqueSorted([...info.known]);
    const extraLockReasons = [];
    if (mountIds.has(id)) extraLockReasons.push(`显式 mounts 挂装 ${id}（3D 变换未被四分之一转+凸点换位证明）`);
    const raw = {
      groupId: `module:${id}`,
      source: 'module',
      id,
      label: row.label,
      memberIds,
      unknown: uniqueSorted(info.unknown),
      cyclic: info.cyclic,
      extraLockReasons,
      provenance: {
        kind: 'module',
        id,
        label: row.label,
        listed: row.listed.length,
        fieldMembers: (fieldMembers.get(id) || []).length,
        childModules: (childModules.get(id) || []).length,
        subassembly: row.subassembly,
        declared: !row.fieldOnly,
      },
      aliases: [],
    };
    raws.push(raw);
    if (memberIds.length > 0 && !info.cyclic) declared.push({ kind: 'module', id, members: new Set(memberIds) });
  }
  return { raws, declared };
}

function discoverSubassemblyCandidates(model, modelParts, mountIds) {
  // 与 A 的 declaredSubassemblies 同口径：subassemblies[] 行 ∪ subassembly:true 模块（含 p.module 成员）∪ p.subassembly 字段成员。
  const entries = new Map();
  const ensure = (id) => {
    let entry = entries.get(id);
    if (!entry) {
      entry = {
        id,
        label: null,
        anchor: null,
        motion: false,
        declaredRow: false,
        moduleBacked: false,
        partFieldMembers: [],
        rowParts: [],
        moduleParts: [],
        unknown: [],
      };
      entries.set(id, entry);
    }
    return entry;
  };
  const addRaw = (entry, rawId, bucket) => {
    const pid = typeof rawId === 'string' ? cleanId(rawId) : null;
    if (pid && modelParts.has(pid)) bucket.push(pid);
    else entry.unknown.push(typeof rawId === 'string' ? rawId.slice(0, 40) : String(rawId).slice(0, 40));
  };
  const motionRows = [];
  const subModuleIds = new Set();
  for (const m of Array.isArray(model?.modules) ? model.modules : []) {
    if (!isRecord(m)) continue;
    const id = cleanId(m.id);
    if (!id || m.subassembly !== true) continue;
    subModuleIds.add(id);
    const entry = ensure(id);
    entry.moduleBacked = true;
    if (!entry.label && m.label) entry.label = cleanText(m.label, 60);
    for (const rawId of Array.isArray(m.parts) ? m.parts : []) addRaw(entry, rawId, entry.moduleParts);
  }
  for (const sub of Array.isArray(model?.subassemblies) ? model.subassemblies : []) {
    if (!isRecord(sub)) continue;
    const id = cleanId(sub.id);
    if (!id) continue;
    const entry = ensure(id);
    entry.declaredRow = true;
    if (!entry.label && sub.label) entry.label = cleanText(sub.label, 60);
    if (!entry.anchor) entry.anchor = cleanId(sub.anchor) || null;
    if (subassemblyHasMotion(sub)) entry.motion = true;
    const rowParts = [];
    for (const rawId of Array.isArray(sub.parts) ? sub.parts : []) addRaw(entry, rawId, entry.rowParts);
    for (const pid of entry.rowParts) rowParts.push(pid);
    if (subassemblyHasMotion(sub) && rowParts.length > 0) {
      motionRows.push({ id, parts: uniqueSorted(rowParts), anchor: cleanId(sub.anchor) || null });
    }
  }
  for (const part of modelParts.values()) {
    const raw = part.raw || {};
    if (typeof raw.subassembly === 'string') {
      const subRef = cleanId(raw.subassembly);
      if (subRef) ensure(subRef).partFieldMembers.push(part.partId);
    }
    const pm = cleanId(raw.module) ?? cleanId(raw.group);
    if (pm && subModuleIds.has(pm)) ensure(pm).partFieldMembers.push(part.partId);
  }
  const raws = [];
  const declared = [];
  for (const id of [...entries.keys()].sort(byString)) {
    const entry = entries.get(id);
    const memberIds = uniqueSorted([...entry.rowParts, ...entry.moduleParts, ...entry.partFieldMembers]);
    const extraLockReasons = [];
    if (mountIds.has(id)) extraLockReasons.push(`显式 mounts 挂装 ${id}（3D 变换未被四分之一转+凸点换位证明）`);
    raws.push({
      groupId: `subassembly:${id}`,
      source: 'subassembly',
      id,
      label: entry.label,
      memberIds,
      unknown: uniqueSorted(entry.unknown),
      cyclic: false,
      extraLockReasons,
      provenance: {
        kind: 'subassembly',
        id,
        label: entry.label,
        declaredParts: memberIds.length,
        anchor: entry.anchor,
        motion: entry.motion,
        declaredRow: entry.declaredRow,
        moduleBacked: entry.moduleBacked,
        partFieldMembers: entry.partFieldMembers.length,
      },
      aliases: [],
    });
    if (memberIds.length > 0) declared.push({ kind: 'subassembly', id, members: new Set(memberIds) });
  }
  return { raws, declared, motionRows };
}

function discoverMechanismGroups(model, modelParts) {
  const declared = [];
  for (const mech of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    if (!isRecord(mech)) continue;
    const id = cleanId(mech.id) || '?';
    const members = new Set();
    for (const pid of idList(mech.parts)) if (modelParts.has(pid)) members.add(pid);
    for (const grp of Array.isArray(mech.groups) ? mech.groups : []) {
      for (const pid of idList(grp)) if (modelParts.has(pid)) members.add(pid);
    }
    if (members.size > 0) declared.push({ kind: 'mechanism', id, members });
  }
  return declared;
}

function discoverBranchCandidates(modelParts, snapParent, cyclicSnap) {
  const children = new Map();
  for (const [pid, on] of snapParent) {
    if (!modelParts.has(on)) continue;
    if (!children.has(on)) children.set(on, []);
    children.get(on).push(pid);
  }
  for (const list of children.values()) list.sort(byString);
  const raws = [];
  for (const root of [...modelParts.keys()].sort(byString)) {
    const seen = new Set([root]);
    const queue = [root];
    while (queue.length) {
      const cur = queue.shift();
      for (const child of children.get(cur) || []) {
        if (!seen.has(child)) {
          seen.add(child);
          queue.push(child);
        }
      }
    }
    if (seen.size < 2) continue;
    const memberIds = uniqueSorted([...seen]);
    raws.push({
      groupId: `branch:${root}`,
      source: 'branch',
      id: root,
      label: null,
      memberIds,
      unknown: [],
      cyclic: memberIds.some((pid) => cyclicSnap.has(pid)),
      extraLockReasons: [],
      provenance: {
        kind: 'branch',
        id: root,
        descendants: memberIds.length - 1,
        snapParent: snapParent.get(root) || null,
      },
      aliases: [],
    });
  }
  raws.sort((a, b) => (b.memberIds.length - a.memberIds.length) || byString(a.id, b.id));
  return raws;
}

// ───────────────────────────── 分组结构分析

function findDeclaredConflict(raw, set, declaredGroups) {
  for (const d of declaredGroups) {
    if (d.members.size === 0) continue;
    let overlap = false;
    let dSubset = true;
    for (const m of d.members) {
      if (set.has(m)) overlap = true;
      else dSubset = false;
    }
    if (!overlap) continue;
    if (dSubset) continue; // 声明分组整体被包含在候选内：不拆分
    if (raw.source !== 'branch') {
      let candidateSubset = true;
      for (const m of set) {
        if (!d.members.has(m)) {
          candidateSubset = false;
          break;
        }
      }
      if (candidateSubset) continue; // 声明分组之间的嵌套（子模块 / 子组件 ⊂ 模块）是合法的
      return `成员集合与声明分组 ${d.kind}:${d.id} 部分重叠（声明分组边界冲突，拒绝自动试点）`;
    }
    return `snap 分支与声明分组 ${d.kind}:${d.id} 部分重叠（不把声明分组拆成任意分支）`;
  }
  return null;
}

function lockKindOf(kindsMap, id, reason, fallback = 'explicit') {
  const row = kindsMap?.get(id);
  const kind = row?.get(reason);
  return typeof kind === 'string' && kind ? kind : fallback;
}

function analyzeGroup(raw, ctx) {
  const { modelParts, geometry, hardLocks, hardLockKinds, declaredGroups, snapParent, snapBroken, motionRows, mountDeps, groupLocks, groupLockKinds } = ctx;
  const memberIds = raw.memberIds;
  const set = new Set(memberIds);

  // ── 硬锁
  const lockItems = [];
  for (const pid of memberIds) {
    const reasons = hardLocks.get(pid);
    if (reasons) for (const reason of reasons) lockItems.push({ pid, reason, kind: lockKindOf(hardLockKinds, pid, reason) });
  }
  for (const reason of raw.extraLockReasons || []) lockItems.push({ pid: null, reason, kind: 'unsupported' });
  // 组编号级锁：同一成员集合的别名组共用锁（显式选中别名也不强制解锁）
  const groupLockLines = [];
  const groupLockItems = [];
  for (const gid of [raw.groupId, ...(raw.aliases || [])]) {
    const reasons = groupLocks?.get(gid);
    if (reasons) for (const reason of reasons) {
      groupLockLines.push(`组编号 ${gid}：${reason}`);
      groupLockItems.push({ pid: null, reason: `组编号 ${gid}：${reason}`, kind: lockKindOf(groupLockKinds, gid, reason), lockGroupId: gid });
    }
  }
  const seenGroupLockLines = new Set();
  for (const item of groupLockItems) {
    if (seenGroupLockLines.has(item.reason)) continue;
    seenGroupLockLines.add(item.reason);
    lockItems.push(item);
  }
  lockItems.sort((a, b) => byString(a.pid || '', b.pid || '') || byString(a.reason, b.reason));
  const lockText = [];
  for (const item of lockItems.slice(0, G.maxLockReasons)) {
    lockText.push(item.pid ? `成员 ${item.pid}：${item.reason}` : item.reason);
  }
  if (lockItems.length > G.maxLockReasons) lockText.push(`…另有 ${lockItems.length - G.maxLockReasons} 条锁定原因`);
  const locked = lockItems.length > 0;

  // ── snap 依赖一致性（内部随组移动不算锁；外部或断裂/成环才是问题）
  const snapIssues = [];
  let internalSnapDeps = 0;
  let externalSnapDeps = 0;
  for (const pid of memberIds) {
    const on = snapParent.get(pid) || null;
    if (snapBroken.has(pid)) snapIssues.push(`${pid} 的 snap 依赖链断裂或成环`);
    if (!on) continue;
    if (set.has(on)) internalSnapDeps += 1;
    else externalSnapDeps += 1;
    if (!modelParts.has(on)) {
      if (!snapBroken.has(pid)) snapIssues.push(`${pid} 的 snap.on=${on} 不是模型实例`);
      continue;
    }
    if (!geometry.connected(pid, on)) snapIssues.push(`${pid} 的 snap.on=${on} 缺少真实物理连接`);
  }

  // ── 声明分组边界
  const declaredConflict = findDeclaredConflict(raw, set, declaredGroups);

  // ── 几何可用性 / 未核实特殊几何
  const geometryIssues = [];
  for (const pid of memberIds) {
    const unavailable = geometry.unavailable.get(pid);
    if (unavailable) geometryIssues.push(`成员 ${pid} ${unavailable}`);
    else if (geometry.unsupported.has(pid)) geometryIssues.push(`成员 ${pid} 的${geometry.unsupported.get(pid)}`);
  }

  // ── 组内刚性连通（真实凸点/侧凸点↔底孔）
  let rigidEdges = 0;
  const disconnected = [];
  let rigidConnected = false;
  if (memberIds.length >= 2) {
    for (const pid of memberIds) {
      const row = geometry.neighbors.get(pid);
      if (!row) continue;
      for (const [oid, info] of row) {
        if (info.rigid && set.has(oid) && byString(pid, oid) < 0) rigidEdges += 1;
      }
    }
    const seen = new Set([memberIds[0]]);
    const queue = [memberIds[0]];
    while (queue.length) {
      const cur = queue.shift();
      const row = geometry.neighbors.get(cur);
      if (!row) continue;
      for (const [oid, info] of row) {
        if (info.rigid && set.has(oid) && !seen.has(oid)) {
          seen.add(oid);
          queue.push(oid);
        }
      }
    }
    rigidConnected = seen.size === memberIds.length;
    if (!rigidConnected) {
      for (const pid of memberIds) if (!seen.has(pid)) disconnected.push(pid);
    }
  }

  // ── 组外依赖（snap 子件 / mount 子件 / subassemblyAnchor / 运动子组件锚点 / mounts 挂装）
  const dependentRows = [];
  const depSeen = new Set();
  const addDep = (memberId, outsideId, kind) => {
    const key = `${memberId}\u0000${outsideId}\u0000${kind}`;
    if (depSeen.has(key)) return;
    depSeen.add(key);
    dependentRows.push({ memberId, outsideId, kind });
  };
  for (const part of modelParts.values()) {
    const oid = part.partId;
    if (set.has(oid)) continue;
    const rawO = part.raw || {};
    const on = snapParent.get(oid) || null;
    if (on && set.has(on)) addDep(on, oid, 'snap.on');
    const mount = cleanId(rawO.mount);
    if (mount && mount !== on && set.has(mount)) addDep(mount, oid, 'mount');
    const anchor = cleanId(rawO.subassemblyAnchor);
    if (anchor && set.has(anchor)) addDep(anchor, oid, 'subassemblyAnchor');
  }
  for (const row of motionRows) {
    if (!row.anchor || !set.has(row.anchor)) continue;
    const outside = row.parts.filter((pid) => !set.has(pid));
    if (outside.length > 0) addDep(row.anchor, outside[0], `声明子组件 ${row.id} 的锚点`);
  }
  for (const mount of mountDeps) {
    if (!mount.on || !set.has(mount.on)) continue;
    const outside = mount.parts.filter((pid) => !set.has(pid));
    if (outside.length > 0) addDep(mount.on, outside[0], `mounts ${mount.id} 挂装`);
  }
  dependentRows.sort((a, b) => byString(a.outsideId, b.outsideId) || byString(a.kind, b.kind) || byString(a.memberId, b.memberId));
  const dependentTexts = dependentRows.slice(0, G.maxDependentLines)
    .map((d) => `组外零件 ${d.outsideId} 通过 ${d.kind} 依赖组内 ${d.memberId}`);
  if (dependentRows.length > G.maxDependentLines) dependentTexts.push(`…另有 ${dependentRows.length - G.maxDependentLines} 处组外依赖`);

  // ── 外部接口与物理附着
  const interfaceRows = [];
  const supportSet = new Set();
  let externalRigidPairs = 0;
  let externalOtherPairs = 0;
  for (const pid of memberIds) {
    const rawP = modelParts.get(pid)?.raw || {};
    const snapOn = snapParent.get(pid) || null;
    const mount = cleanId(rawP.mount);
    const row = geometry.neighbors.get(pid);
    if (!row) continue;
    for (const [oid, info] of row) {
      if (set.has(oid)) continue;
      const dependency = snapOn === oid ? 'snap' : (mount === oid ? 'mount' : null);
      if (info.rigid) {
        externalRigidPairs += 1;
        supportSet.add(oid);
      } else {
        externalOtherPairs += 1;
      }
      interfaceRows.push({ memberId: pid, outsideId: oid, kind: info.rigid ? 'rigid' : 'other', ...(dependency ? { dependency } : {}) });
    }
  }
  interfaceRows.sort((a, b) => byString(a.memberId, b.memberId) || byString(a.outsideId, b.outsideId) || byString(a.kind, b.kind));
  const interfaces = interfaceRows.slice(0, G.maxInterfaces);
  const supportIds = [...supportSet].sort(byString).slice(0, 6);

  let touchesGround = false;
  if (geometry.globalFloor !== null) {
    for (const pid of memberIds) {
      const floor = geometry.entries.get(pid)?.floor;
      if (typeof floor === 'number' && Math.abs(floor - geometry.globalFloor) < 1e-6) {
        touchesGround = true;
        break;
      }
    }
  }
  let attachmentExclusion = null;
  if (memberIds.length >= 2 && externalRigidPairs === 0) {
    if (externalOtherPairs > 0) {
      attachmentExclusion = {
        code: 'nonrigid-interface',
        msg: `组外仅有 ${externalOtherPairs} 处可动/非刚性连接（销/夹/铰等），缺少凸点或侧凸点↔底孔的刚性支撑接口，无法证明刚性变换`,
      };
    } else if (touchesGround) {
      attachmentExclusion = { code: 'ground-only', msg: '分组仅落地（ground-only）：组外没有任何物理连接，不能作为刚体试点' };
    } else {
      attachmentExclusion = { code: 'isolated', msg: '分组与组外没有任何物理连接（孤立组），无法证明附着接口' };
    }
  }

  // ── 排除原因（优先级固定，锁定早于结构/视觉）
  const modelSized = modelParts.size > 0 && memberIds.length === modelParts.size && raw.unknown.length === 0;
  const membershipInvalid = raw.unknown.length > 0 || raw.cyclic;
  let exclusion = null;
  if (membershipInvalid) {
    exclusion = {
      code: 'membership-invalid',
      msg: `声明成员含未知实例${raw.unknown.length ? `（${raw.unknown.slice(0, 4).join('、')}）` : ''}${raw.cyclic ? '，且声明关系成环' : ''}，拒绝伪造/未知成员关系`,
    };
  } else if (locked) {
    exclusion = { code: 'locked', msg: `已锁定/受保护：${lockText.join('；')}` };
  } else if (modelSized) {
    exclusion = { code: 'model-sized', msg: `分组覆盖整个模型（${modelParts.size} 个实例），不允许把模型大小分组作为试点` };
  } else if (snapIssues.length > 0) {
    exclusion = { code: 'stale-snap', msg: `snap 依赖不一致：${uniqueSorted(snapIssues).slice(0, 4).join('；')}` };
  } else if (declaredConflict) {
    exclusion = { code: 'declared-partial', msg: declaredConflict };
  } else if (geometryIssues.length > 0) {
    exclusion = { code: 'unsupported-geometry', msg: `几何不支持：${geometryIssues.slice(0, 4).join('；')}` };
  } else if (!rigidConnected) {
    exclusion = {
      code: 'nonrigid',
      msg: `组内没有真实刚性凸点/侧凸点↔底孔连通：${disconnected.slice(0, 6).join('、')} 与组内其余成员断开`,
    };
  } else if (dependentTexts.length > 0) {
    exclusion = { code: 'external-dependent', msg: `组外存在依赖：${dependentTexts.join('；')}` };
  } else if (attachmentExclusion) {
    exclusion = attachmentExclusion;
  }

  return {
    raw,
    locked,
    lockItems,
    lockText,
    exclusion,
    interfaces,
    constraints: {
      memberCount: memberIds.length,
      rigidConnected,
      rigidEdges,
      internalSnapDeps,
      externalSnapDeps,
      externalRigidPairs,
      externalOtherPairs,
      interfaceCount: interfaceRows.length,
      supportIds,
      touchesGround,
    },
    snapIssues: uniqueSorted(snapIssues),
    dependentTexts,
    geometryIssues,
    disconnected,
    declaredConflict,
  };
}

// ───────────────────────────── 行组装与选择

function describeProvenance(raw) {
  const p = raw.provenance || {};
  if (raw.source === 'module') {
    return `分组来源：模块 ${raw.id}${p.label ? `（${p.label}）` : ''}；成员来自声明清单 ${p.listed ?? 0} 个、p.module 字段 ${p.fieldMembers ?? 0} 个、子模块 ${p.childModules ?? 0} 个；共 ${raw.memberIds.length} 个成员${p.declared === false ? '；模块未在 modules 中声明（仅由 p.module/p.group 字段定义）' : ''}${p.subassembly ? '；模块标记 subassembly:true（整体移动时不自动视为锁）' : ''}`;
  }
  if (raw.source === 'subassembly') {
    return `分组来源：声明子组件 ${raw.id}${p.label ? `（${p.label}）` : ''}；声明成员 ${p.declaredParts ?? raw.memberIds.length} 个（subassemblies 行：${p.declaredRow ? '有' : '无'}，subassembly:true 模块：${p.moduleBacked ? '有' : '无'}，p.subassembly 字段 ${p.partFieldMembers ?? 0} 个）${p.anchor ? `；锚点（外部支撑）${p.anchor}` : ''}${p.motion ? '；含运动/斜装字段' : ''}`;
  }
  return `分组来源：snap 依赖分支 branch:${raw.id}（根 + ${p.descendants ?? raw.memberIds.length - 1} 个后代，完整闭包）${p.snapParent ? `；根的 snap.on 外部父件 ${p.snapParent}` : '；根无显式 snap.on，靠真实凸点↔底孔附着'}`;
}

function rowGuidance(row) {
  if (row.locked) return '已锁定/受保护：保持现状；如需测试先由人工显式解锁并留下说明。';
  if (row.excluded?.code === 'unobserved') return '缺证：补拍能完整显示该组的已登记整模独立视角（至少两个方向），再复核。';
  if (row.excluded?.code === 'no-signal') return '未见整组轮廓残差：无需补拍，保持现状。';
  if (row.excluded?.code === 'request-budget') return '超出请求配额：先处理更高优先级的分组，或提高上限后重跑；保持现状。';
  const tips = [];
  const residual = row.residual;
  if (residual && residual.excessViewCount > 0) tips.push('从与现有视角夹角 ≥ 20° 的另外两个方向补拍整模照片，确认整组位置/朝向');
  if (residual && residual.missingViewCount > 0) tips.push('补拍能显示该组被遮挡一侧的整模独立视角，确认整组缺失轮廓');
  if (row.selectionType === 'explicit') tips.push('显式指定分组：优先按原姿态与整组刚体变换做物理比对，结果交人工复核');
  if (tips.length === 0) tips.push('人工复核相关原图后再决定是否继续');
  return `${tips.join('；')}。`;
}

function finalizeRow(analysis, residual, ctx) {
  const raw = analysis.raw;
  const explicit = ctx.explicitGroupId !== null;
  let selected = false;
  let selectionType = null;
  let excluded = analysis.exclusion;

  if (excluded === null) {
    const registeredVisible = residual.ownerPixels > 0;
    const hasExcess = residual.excessViewCount > 0;
    const hasMissing = residual.missingViewCount > 0;
    if (explicit) {
      if (registeredVisible) {
        selected = true;
        selectionType = 'explicit';
      } else {
        excluded = { code: 'unobserved', msg: '已登记唯一视角中没有该组的 owner 像素（缺可见支撑）；显式 groupId 也不强行请求' };
      }
    } else if (!registeredVisible) {
      excluded = { code: 'unobserved', msg: '任何已登记唯一视角中都没有该组的 owner 像素（未登记/被遮挡/仅整幅照片），缺可见支撑' };
    } else if (hasExcess) {
      selected = true;
      selectionType = 'silhouette';
    } else if (hasMissing) {
      selected = true;
      selectionType = 'silhouette-missing';
    } else {
      excluded = { code: 'no-signal', msg: '已登记视角中整组轮廓无残差（无 excess/missing 前景），不请求组校正' };
    }
  }

  const aliases = Array.isArray(raw.aliases) ? raw.aliases.slice() : [];
  const reasons = [];
  reasons.push(describeProvenance(raw));
  if (aliases.length > 0) {
    reasons.push(`相同成员集合的别名分组：${aliases.join('、')}（按 module→subassembly→branch 优先级确定主行；显式 groupId 可选中任一别名）`);
  }
  if (analysis.locked) {
    reasons.push(`锁定/受保护（不请求组校正，即使显式指定）：${analysis.lockText.join('；')}`);
  }
  const c = analysis.constraints;
  if (!analysis.locked && c.rigidConnected) {
    reasons.push(`组内刚性连通：${c.rigidEdges} 对凸点/侧凸点↔底孔（lockingClutchStats.antistudPairs>0）；内部 snap 依赖 ${c.internalSnapDeps} 个随组整体移动，不视为锁`);
  }
  if (c.externalRigidPairs > 0) {
    reasons.push(`外部刚性接口：${c.externalRigidPairs} 对凸点↔底孔，支撑件 ${c.supportIds.join('、') || '（外部）'}${c.externalOtherPairs > 0 ? `（另有 ${c.externalOtherPairs} 处非刚性外部连接）` : ''}`);
  }
  if (residual.excessViewCount > 0) {
    reasons.push(`整组轮廓残差：${residual.excessViewCount} 个已登记唯一视角中，整组并集投影 owner 像素落在照片前景掩膜之外（最大占比 ${round4(residual.maxExcessRatio * 100)}%，合计 ${residual.excessPixels} 像素）——与颜色是否一致无关`);
  }
  if (residual.missingViewCount > 0) {
    reasons.push(`整组邻近缺失掩膜：${residual.missingViewCount} 个视角中半径 ≤ ${G.maxMissingRadiusPx}px 可归属该组的前景像素未被整组覆盖（合计 ${residual.missingPixels} 像素）`);
  }
  if (explicit && selected) {
    reasons.push('显式 groupId 指定：在已登记可见且未被锁定时允许测试该组（健康与否均可，不绕过任何锁定或结构校验）');
  }
  if (excluded) reasons.push(`未选中（${excluded.code}）：${excluded.msg}`);

  const row = {
    groupId: raw.groupId,
    source: raw.source,
    memberIds: raw.memberIds.slice(),
    locked: analysis.locked,
    selected,
    selectionType,
    excluded,
    reasons,
    aliases,
    provenance: { ...raw.provenance },
    constraints: { ...c, supportIds: c.supportIds.slice() },
    interfaces: analysis.interfaces.map((item) => ({ ...item })),
    residual: analysis.exclusion === null ? residual : null,
    guidance: '',
    identityAccepted: false,
  };
  if (raw.canonicalGroupId) row.canonicalGroupId = raw.canonicalGroupId;
  row.guidance = rowGuidance(row);
  return row;
}

function compareGroupPriority(a, b) {
  const rank = { explicit: 0, silhouette: 1, 'silhouette-missing': 2 };
  const ra = rank[a.selectionType] ?? 9;
  const rb = rank[b.selectionType] ?? 9;
  if (ra !== rb) return ra - rb;
  const x = a.residual || emptyResidual();
  const y = b.residual || emptyResidual();
  return (y.excessDirections - x.excessDirections)
    || (y.excessPixels - x.excessPixels)
    || (y.maxExcessRatio - x.maxExcessRatio)
    || (y.missingDirections - x.missingDirections)
    || (y.missingPixels - x.missingPixels)
    || byString(a.groupId, b.groupId);
}

// ───────────────────────────── planGroupCorrections

/**
 * Phase 38 内部复用（不属于 Phase 37 公共契约）：按与 planGroupCorrections 完全相同的口径校验输入并构建
 * 几何/锁定/依赖/声明分组/残差视图所需的共享状态。不改变 Phase 37 任何公开输出。
 */
export function prepareGroupAnalysis(model, catalog, options = {}) {
  const errors = [];
  const warnings = [];
  const opts = isRecord(options) ? options : {};
  if (!isRecord(options)) addGroupIssue(errors, 'options-invalid', 'options 必须是对象');

  const modelParts = normalizeModel(model, errors);
  if (!isRecord(catalog) && !Array.isArray(catalog)) addGroupIssue(errors, 'catalog-invalid', 'catalog 必须是对象或数组');
  const catalogInfo = normalizeCatalog(catalog);
  if ((isRecord(catalog) || Array.isArray(catalog)) && catalogInfo.size === 0) {
    addGroupIssue(errors, 'catalog-empty', '目录里没有可识别的零件号');
  }

  let explicitGroupId = null;
  if (opts.groupId !== undefined && opts.groupId !== null) {
    explicitGroupId = cleanId(opts.groupId);
    if (!explicitGroupId) addGroupIssue(errors, 'group-id-invalid', 'groupId 必须是非空字符串');
  }

  const reviewRows = parseReview(opts.review, modelParts, errors, warnings);
  const locationRows = parseLocations(opts.locations, modelParts, errors, warnings);
  const { contexts: uniqueContexts, meta: contextMeta } = normalizeContexts(opts.contexts, errors, warnings);
  const photoRisk = extractPhotoRisk(opts.review);
  const overbroad = new Set();
  for (const [photoId, risk] of photoRisk) if (risk.overbroad) overbroad.add(photoId);

  const base = {
    ok: false,
    errors,
    warnings,
    opts,
    modelParts,
    catalogInfo,
    explicitGroupId,
    reviewRows,
    locationRows,
    uniqueContexts,
    contextMeta,
    photoRisk,
    overbroad,
  };
  if (errors.length > 0) return base;

  const observations = isRecord(opts.observations) ? opts.observations : null;
  const { locks: hardLocks, kinds: hardLockKinds } = collectGroupHardLocks(model, modelParts, reviewRows, locationRows, observations);
  const { locks: groupLocks, kinds: groupLockKinds } = collectGroupIdLocks(model, observations);
  const { mounts: mountDeps, mountIds } = readMountDependencies(model, modelParts);
  const { snapParent, broken: snapBroken, cyclic: cyclicSnap } = computeSnapGraph(modelParts);
  const geometry = buildGeometryIndex(modelParts, catalogInfo);
  return {
    ...base,
    ok: true,
    observations,
    hardLocks,
    hardLockKinds,
    groupLocks,
    groupLockKinds,
    mountDeps,
    mountIds,
    snapParent,
    snapBroken,
    cyclicSnap,
    geometry,
  };
}

/** Phase 38 内部复用：按与 Phase 37 相同口径发现声明分组与候选（module / subassembly / branch / mechanism）。 */
export function discoverGroupStructure(model, modelParts, mountIds, snapParent, cyclicSnap) {
  const moduleInfo = discoverModuleCandidates(model, modelParts, mountIds);
  const subInfo = discoverSubassemblyCandidates(model, modelParts, mountIds);
  const branchRaws = discoverBranchCandidates(modelParts, snapParent, cyclicSnap);
  const declaredGroups = [...moduleInfo.declared, ...subInfo.declared, ...discoverMechanismGroups(model, modelParts)];
  return { moduleInfo, subInfo, branchRaws, declaredGroups, ordered: [...moduleInfo.raws, ...subInfo.raws, ...branchRaws] };
}

/**
 * @param {object} model
 * @param {object|Array} catalog
 * @param {{contexts?:Array, locations?:object, review?:object, observations?:object, groupId?:string}} options
 */
export function planGroupCorrections(model, catalog, options = {}) {
  const prep = prepareGroupAnalysis(model, catalog, options);
  const {
    errors, warnings, modelParts, explicitGroupId, uniqueContexts, contextMeta, overbroad,
  } = prep;

  const emptyResult = (allErrors, allWarnings) => ({
    ok: allErrors.length === 0,
    errors: allErrors,
    warnings: allWarnings,
    stats: {
      modelParts: modelParts.size,
      groups: {
        raw: 0,
        emitted: 0,
        omitted: 0,
        aliases: 0,
        bySource: { module: 0, subassembly: 0, branch: 0 },
        locked: 0,
        selected: 0,
        requested: 0,
        limitOmitted: 0,
        requestBudgetTruncated: 0,
        excludedByCode: {},
        selectionTypes: {},
      },
      explicit: { groupId: explicitGroupId },
      contexts: { ...contextMeta, overbroadSkipped: 0 },
      residual: { views: 0, usableViews: 0, viewsWithOwners: 0, groupsWithOwners: 0, groupsWithExcess: 0, groupsWithMissing: 0 },
      thresholds: { ...G },
      identityAccepted: false,
    },
    groups: [],
    requests: [],
    limitations: [...LIMITATIONS],
    identityAccepted: false,
  });

  if (errors.length > 0) {
    return emptyResult(finalizeGroupIssues(errors), finalizeGroupIssues(warnings));
  }

  const {
    observations, hardLocks, hardLockKinds, groupLocks, groupLockKinds,
    mountDeps, mountIds, snapParent, snapBroken, cyclicSnap, geometry,
  } = prep;

  // ── 发现 + 去重
  const {
    moduleInfo, subInfo, branchRaws, declaredGroups, ordered,
  } = discoverGroupStructure(model, modelParts, mountIds, snapParent, cyclicSnap);
  const bySet = new Map();
  const canonical = [];
  const lookup = new Map();
  for (const raw of ordered) {
    raw.aliases = [];
    raw.aliasOf = null;
    raw.canonicalGroupId = null;
    const validMembership = raw.unknown.length === 0 && raw.memberIds.length >= 2;
    if (validMembership) {
      const key = raw.memberIds.join('\u0000');
      if (bySet.has(key)) {
        const canon = bySet.get(key);
        canon.aliases.push(raw.groupId);
        raw.aliasOf = canon.groupId;
        raw.canonicalGroupId = canon.groupId;
        lookup.set(raw.groupId, { raw, canonical: canon });
        continue;
      }
      bySet.set(key, raw);
    }
    canonical.push(raw);
    lookup.set(raw.groupId, { raw, canonical: raw });
  }

  const bySource = { module: 0, subassembly: 0, branch: 0 };
  for (const raw of ordered) bySource[raw.source] += 1;
  let aliasCount = 0;
  for (const raw of canonical) aliasCount += raw.aliases.length;

  // ── 作用域与体积上限
  let toEvaluate = [];
  let limitOmitted = 0;
  if (explicitGroupId !== null) {
    const found = lookup.get(explicitGroupId);
    const requestedRaw = found?.raw || null;
    if (!requestedRaw) {
      addGroupIssue(errors, 'group-id-unknown', `groupId 不是已发现的合法分组（未知 id、成员不足 2 或声明无效）：${explicitGroupId}`, { groupId: explicitGroupId });
      return emptyResult(finalizeGroupIssues(errors), finalizeGroupIssues(warnings));
    }
    if (requestedRaw.memberIds.length < 2) {
      addGroupIssue(errors, 'group-id-unknown', `groupId 对应的声明不构成 ≥2 个已知成员的合法分组：${explicitGroupId}`, { groupId: explicitGroupId });
      return emptyResult(finalizeGroupIssues(errors), finalizeGroupIssues(warnings));
    }
    const canon = found.canonical;
    const rawForEval = canon === requestedRaw ? canon : {
      ...canon,
      groupId: requestedRaw.groupId,
      source: requestedRaw.source,
      id: requestedRaw.id,
      label: requestedRaw.label,
      provenance: requestedRaw.provenance,
      canonicalGroupId: canon.groupId,
      aliases: [canon.groupId, ...canon.aliases].filter((id) => id !== requestedRaw.groupId),
      extraLockReasons: uniqueSorted([...(canon.extraLockReasons || []), ...(requestedRaw.extraLockReasons || [])]),
    };
    toEvaluate = [rawForEval];
  } else {
    toEvaluate = canonical.slice(0, G.maxDiscoveredGroups);
    limitOmitted = Math.max(0, canonical.length - toEvaluate.length);
    if (limitOmitted > 0) {
      addGroupIssue(warnings, 'groups-truncated', `发现的分组候选（主行 ${canonical.length} 个）超过上限 ${G.maxDiscoveredGroups}，截断 ${limitOmitted} 个（未选取，不代表被排除）`);
    }
  }

  const ctx = { explicitGroupId, modelParts, geometry, hardLocks, hardLockKinds, groupLocks, groupLockKinds, declaredGroups, snapParent, snapBroken, motionRows: subInfo.motionRows, mountDeps };

  // ── 结构/锁分析（全部被评估候选）
  const analyses = toEvaluate
    .filter((raw) => raw.memberIds.length >= 2)
    .map((raw) => analyzeGroup(raw, ctx));
  const smallOmitted = toEvaluate.length - analyses.length;

  // ── 整组并集残差（仅结构合格候选）
  const eligible = analyses.filter((a) => a.exclusion === null);
  let residualViews = [];
  let residuals = new Map();
  let overbroadSkipped = 0;
  if (uniqueContexts.length > 0) {
    for (const c of uniqueContexts) if (overbroad.has(c.photoId)) overbroadSkipped += 1;
    residualViews = prepareResidualViews(uniqueContexts, modelParts, overbroad);
    if (eligible.length > 0 && residualViews.length > 0) {
      residuals = accumulateResiduals(residualViews, eligible.map((a) => ({
        key: a.raw.groupId,
        memberIds: a.raw.memberIds,
        set: new Set(a.raw.memberIds),
      })));
    }
  }

  const rows = analyses.map((a) => {
    const residual = a.exclusion === null ? (residuals.get(a.raw.groupId) || emptyResidual()) : emptyResidual();
    return finalizeRow(a, residual, ctx);
  });

  // ── 请求配额（显式模式只有 1 个候选，不截断）
  let budgetTruncated = 0;
  if (explicitGroupId === null) {
    const selectedRows = rows.filter((row) => row.selected).sort(compareGroupPriority);
    if (selectedRows.length > G.maxRequests) {
      for (const row of selectedRows.slice(G.maxRequests)) {
        row.selected = false;
        row.excluded = { code: 'request-budget', msg: `请求上限 ${G.maxRequests}：该组有残差但超出本轮请求配额，未发出请求（不表示无残差）` };
        row.reasons.push(`未选中（request-budget）：${row.excluded.msg}`);
        row.guidance = rowGuidance(row);
        budgetTruncated += 1;
      }
      addGroupIssue(warnings, 'request-budget-truncated', `选中的分组超过请求上限 ${G.maxRequests}，按残差优先级截断 ${budgetTruncated} 个（明确标记为 request-budget，未静默丢弃）`);
    }
  }

  const groups = rows.slice().sort((a, b) => byString(a.groupId, b.groupId));
  const requests = groups.filter((row) => row.selected).sort(compareGroupPriority);

  if (explicitGroupId === null && requests.length === 0) {
    const counts = {};
    for (const row of groups) {
      const code = row.excluded?.code || 'none';
      counts[code] = (counts[code] || 0) + 1;
    }
    const summary = Object.keys(counts).sort(byString).map((code) => `${code}×${counts[code]}`).join('、');
    addGroupIssue(warnings, 'no-group-requests', `未选出任何组校正请求：共评估 ${groups.length} 个分组候选（${summary || '无候选'}）；锁定、结构不合格、不可见或整组轮廓无残差时不请求组校正`);
  }

  // ── 统计
  const excludedByCode = {};
  for (const row of groups) {
    if (row.excluded) excludedByCode[row.excluded.code] = (excludedByCode[row.excluded.code] || 0) + 1;
  }
  const selectionTypes = {};
  for (const row of groups) {
    if (row.selected && row.selectionType) selectionTypes[row.selectionType] = (selectionTypes[row.selectionType] || 0) + 1;
  }
  const withResidual = groups.filter((row) => row.residual);
  let viewsWithOwners = 0;
  for (const view of residualViews) if (view.counts.size > 0) viewsWithOwners += 1;
  const stats = {
    modelParts: modelParts.size,
    groups: {
      raw: ordered.length,
      emitted: groups.length,
      omitted: limitOmitted + smallOmitted,
      aliases: aliasCount,
      bySource,
      locked: groups.filter((row) => row.locked).length,
      selected: groups.filter((row) => row.selected).length,
      requested: requests.length,
      limitOmitted,
      smallOmitted,
      requestBudgetTruncated: budgetTruncated,
      excludedByCode,
      selectionTypes,
    },
    explicit: { groupId: explicitGroupId },
    contexts: { ...contextMeta, overbroadSkipped },
    residual: {
      views: uniqueContexts.length,
      usableViews: residualViews.length,
      viewsWithOwners,
      groupsWithOwners: withResidual.filter((row) => row.residual.ownerPixels > 0).length,
      groupsWithExcess: withResidual.filter((row) => row.residual.excessViewCount > 0).length,
      groupsWithMissing: withResidual.filter((row) => row.residual.missingViewCount > 0).length,
    },
    thresholds: { ...G },
    identityAccepted: false,
  };

  return {
    ok: true,
    errors: [],
    warnings: finalizeGroupIssues(warnings),
    stats,
    groups,
    requests,
    limitations: [...LIMITATIONS],
    identityAccepted: false,
  };
}

// ───────────────────────────── rankGroupCorrections

function validateGroupRow(row, kind, errors, warnings) {
  if (!isRecord(row)) {
    addGroupIssue(errors, `${kind}-invalid`, `${kind} 行必须是对象`);
    return null;
  }
  const groupId = cleanId(row.groupId);
  if (!groupId) {
    addGroupIssue(errors, `${kind}-invalid`, `${kind} 行缺少有效 groupId`);
    return null;
  }
  if (!GROUP_SOURCES.has(row.source)) {
    addGroupIssue(errors, `${kind}-invalid`, `${kind} ${groupId} 的 source 非法：${String(row.source)}`, { groupId });
    return null;
  }
  if (!Array.isArray(row.memberIds) || row.memberIds.length < 2) {
    addGroupIssue(errors, `${kind}-invalid`, `${kind} ${groupId} 的 memberIds 必须是 ≥2 个实例 id 的数组`, { groupId });
    return null;
  }
  const memberIds = row.memberIds.map(cleanId);
  if (memberIds.some((id) => !id)) {
    addGroupIssue(errors, `${kind}-invalid`, `${kind} ${groupId} 的 memberIds 含非法实例 id`, { groupId });
    return null;
  }
  for (let i = 1; i < memberIds.length; i += 1) {
    if (byString(memberIds[i - 1], memberIds[i]) >= 0) {
      addGroupIssue(errors, `${kind}-invalid`, `${kind} ${groupId} 的 memberIds 必须唯一且按字典序排序`, { groupId });
      return null;
    }
  }
  if (typeof row.locked !== 'boolean' || typeof row.selected !== 'boolean') {
    addGroupIssue(errors, `${kind}-invalid`, `${kind} ${groupId} 缺少布尔 locked/selected`, { groupId });
    return null;
  }
  if (row.reasons !== undefined && (!Array.isArray(row.reasons) || row.reasons.some((item) => typeof item !== 'string'))) {
    addGroupIssue(errors, `${kind}-invalid`, `${kind} ${groupId} 的 reasons 必须是字符串数组`, { groupId });
    return null;
  }
  let excluded = null;
  if (row.excluded !== undefined && row.excluded !== null) {
    if (!isRecord(row.excluded) || typeof row.excluded.code !== 'string' || !row.excluded.code.trim()) {
      addGroupIssue(errors, `${kind}-invalid`, `${kind} ${groupId} 的 excluded 必须是 {code,msg} 对象`, { groupId });
      return null;
    }
    excluded = { code: row.excluded.code.trim(), msg: typeof row.excluded.msg === 'string' ? row.excluded.msg : '' };
  }
  if (row.identityAccepted === true) {
    addGroupIssue(warnings, 'identity-claim-ignored', `${kind} ${groupId} 声称 identityAccepted=true，已忽略；身份从不自动确认`, { groupId });
  }
  const retakeIds = [];
  const residualViews = Array.isArray(row.residual?.views) ? row.residual.views : [];
  for (const view of residualViews) {
    if (isRecord(view) && (view.excessFlag === true || view.missingFlag === true)) {
      const id = cleanId(view.photoId);
      if (id) retakeIds.push(id);
    }
  }
  return {
    groupId,
    source: row.source,
    memberIds,
    locked: row.locked,
    selected: row.selected,
    excluded,
    retakePhotoIds: uniqueSorted(retakeIds).slice(0, 6),
    guidance: typeof row.guidance === 'string' ? cleanText(row.guidance, 240) : null,
  };
}

function validateGroupPlan(plan, errors, warnings) {
  if (!isRecord(plan)) {
    addGroupIssue(errors, 'plan-invalid', 'plan 必须是对象');
    return null;
  }
  if (plan.ok !== true) addGroupIssue(errors, 'plan-not-ok', 'plan.ok 不是 true，拒绝在其上排名');
  if (Array.isArray(plan.errors) && plan.errors.length > 0) {
    addGroupIssue(errors, 'plan-has-errors', `plan.errors 非空（${plan.errors.length} 条），拒绝在其上排名`);
  }
  if (!Array.isArray(plan.groups)) {
    addGroupIssue(errors, 'plan-invalid', 'plan.groups 必须是数组');
    return null;
  }
  const groups = new Map();
  for (const row of plan.groups) {
    const info = validateGroupRow(row, 'plan-group', errors, warnings);
    if (!info) continue;
    if (groups.has(info.groupId)) {
      addGroupIssue(errors, 'plan-group-duplicate', `plan.groups 中 groupId 重复：${info.groupId}`, { groupId: info.groupId });
      continue;
    }
    groups.set(info.groupId, info);
  }
  const requests = new Map();
  if (!Array.isArray(plan.requests)) {
    addGroupIssue(errors, 'plan-invalid', 'plan.requests 必须是数组');
  } else {
    for (const row of plan.requests) {
      const info = validateGroupRow(row, 'plan-request', errors, warnings);
      if (!info) continue;
      if (requests.has(info.groupId)) {
        addGroupIssue(errors, 'plan-request-duplicate', `plan.requests 中 groupId 重复：${info.groupId}`, { groupId: info.groupId });
        continue;
      }
      const group = groups.get(info.groupId);
      if (!group) {
        addGroupIssue(errors, 'plan-request-unknown', `plan.requests 引用了 plan.groups 中不存在的分组：${info.groupId}`, { groupId: info.groupId });
        continue;
      }
      const sameRow = info.source === group.source
        && info.locked === group.locked
        && info.selected === group.selected
        && info.memberIds.length === group.memberIds.length
        && info.memberIds.every((id, index) => id === group.memberIds[index]);
      if (!sameRow) {
        addGroupIssue(errors, 'plan-request-mismatch', `plan.requests ${info.groupId} 不是 plan.groups 中同一完整 Group 行（source/memberIds/locked/selected 不一致）`, { groupId: info.groupId });
        continue;
      }
      if (info.selected !== true) {
        addGroupIssue(errors, 'plan-request-unselected', `plan.requests ${info.groupId} 的 selected 不是 true`, { groupId: info.groupId });
      }
      if (info.locked) {
        addGroupIssue(errors, 'plan-group-invalid', `已锁定分组 ${info.groupId} 不能出现在 plan.requests`, { groupId: info.groupId });
      }
      requests.set(info.groupId, info);
    }
  }
  for (const [groupId, group] of groups) {
    if (group.locked && group.selected) {
      addGroupIssue(errors, 'plan-group-invalid', `已锁定分组 ${groupId} 不能 selected=true`, { groupId });
    }
    if (group.selected && group.excluded) {
      addGroupIssue(errors, 'plan-group-invalid', `已选分组 ${groupId} 不能同时带 excluded`, { groupId });
    }
    if (group.selected && !requests.has(groupId)) {
      addGroupIssue(errors, 'plan-request-missing', `已选分组 ${groupId} 缺少对应的 plan request`, { groupId });
    }
    if (!group.selected && requests.has(groupId)) {
      addGroupIssue(errors, 'plan-request-unselected', `未选分组 ${groupId} 却出现在 plan.requests`, { groupId });
    }
  }
  return { groups, requests };
}

function poseShapeError(pose) {
  if (!isRecord(pose)) return '必须是对象';
  for (const key of Object.keys(pose)) {
    if (!POSE_KEYS.includes(key)) return `含非几何字段 ${key}`;
  }
  if (!cleanId(pose.part)) return 'part 件号非法';
  if (!Array.isArray(pose.at) || pose.at.length !== 3 || !pose.at.every((v) => typeof v === 'number' && Number.isFinite(v))) return 'at 必须是 3 个有限数字';
  if (!Number.isInteger(pose.rot) || !ROTS.has(pose.rot)) return 'rot 只能是 0/90/180/270';
  if (typeof pose.up !== 'string' || !UPS.has(pose.up)) return 'up 只能是 +x/-x/+y/-y/+z/-z';
  if (pose.snot !== undefined && !Number.isInteger(pose.snot)) return 'snot 必须是整数';
  if (pose.rootAt !== undefined && (!Array.isArray(pose.rootAt) || pose.rootAt.length !== 3 || !pose.rootAt.every((v) => typeof v === 'number' && Number.isFinite(v)))) return 'rootAt 必须是 3 个有限数字';
  if (pose.snap !== undefined) {
    const snap = pose.snap;
    if (!isRecord(snap)) return 'snap 必须是对象';
    for (const key of Object.keys(snap)) {
      if (!SNAP_KEYS.includes(key)) return `snap 含非几何字段 ${key}`;
    }
    if (!cleanId(snap.on)) return 'snap.on 必须是实例 id';
    if (snap.stud !== undefined && !(Number.isInteger(snap.stud) && snap.stud >= 0)) return 'snap.stud 必须是非负整数';
    if (snap.receptor !== undefined && !(Number.isInteger(snap.receptor) && snap.receptor >= 0)) return 'snap.receptor 必须是非负整数';
    if (snap.under !== undefined && typeof snap.under !== 'boolean') return 'snap.under 必须是布尔值';
    if (snap.rot !== undefined && !(Number.isInteger(snap.rot) && ROTS.has(snap.rot))) return 'snap.rot 只能是 0/90/180/270';
    if (snap.up !== undefined && (typeof snap.up !== 'string' || !UPS.has(snap.up))) return 'snap.up 非法';
    if (snap.along !== undefined && !(typeof snap.along === 'number' && Number.isFinite(snap.along))) return 'snap.along 必须是有限数字';
  }
  return null;
}

function validateGroupChange(change, trialId, memberSet) {
  if (!isRecord(change)) return { ok: false, code: 'trial-change-invalid', msg: `trial ${trialId} 的 change 必须是对象` };
  for (const key of Object.keys(change)) {
    if (!['partId', 'before', 'after'].includes(key)) {
      return { ok: false, code: 'trial-change-invalid', msg: `trial ${trialId} 的 change 含非几何字段 ${key}` };
    }
  }
  const partId = cleanId(change.partId);
  if (!partId) return { ok: false, code: 'trial-change-invalid', msg: `trial ${trialId} 的 change 缺少有效 partId` };
  if (!memberSet.has(partId)) {
    return { ok: false, code: 'trial-changes-mismatch', msg: `trial ${trialId} 的 change.partId=${partId} 不在 trial.memberIds 中（越界成员）` };
  }
  for (const side of ['before', 'after']) {
    const err = poseShapeError(change[side]);
    if (err) return { ok: false, code: 'trial-change-invalid', msg: `trial ${trialId} 的 change ${partId} 的 ${side} 位姿非法：${err}` };
  }
  if (cleanId(change.before.part) !== cleanId(change.after.part)) {
    return { ok: false, code: 'trial-change-invalid', msg: `trial ${trialId} 的 change ${partId} 改变了设计件号（刚体组变换不得换件）` };
  }
  return { ok: true, partId };
}

function validateGroupAnchor(anchor, memberSet) {
  if (!isRecord(anchor)) return { ok: false, msg: '缺少 anchor' };
  const parentId = cleanId(anchor.parentId);
  const partId = cleanId(anchor.partId);
  if (!parentId) return { ok: false, msg: 'anchor.parentId 非法' };
  if (!partId) return { ok: false, msg: 'anchor.partId 非法' };
  if (!memberSet.has(partId)) return { ok: false, msg: `anchor.partId=${partId} 不在组成员中` };
  if (memberSet.has(parentId)) return { ok: false, msg: `anchor.parentId=${parentId} 在组内（锚点支撑必须在组外）` };
  if (!(Number.isInteger(anchor.stud) && anchor.stud >= 0)) return { ok: false, msg: 'anchor.stud 必须是非负整数' };
  if (!(Number.isInteger(anchor.receptor) && anchor.receptor >= 0)) return { ok: false, msg: 'anchor.receptor 必须是非负整数' };
  if (anchor.under !== undefined && typeof anchor.under !== 'boolean') return { ok: false, msg: 'anchor.under 必须是布尔值' };
  return { ok: true };
}

function validateGroupPhysical(physical, planInfo, errors, warnings) {
  if (!isRecord(physical)) {
    addGroupIssue(errors, 'physical-invalid', 'physical 必须是对象');
    return null;
  }
  if (physical.ok !== true) addGroupIssue(errors, 'physical-not-ok', 'physical.ok 不是 true，拒绝排名');
  if (Array.isArray(physical.errors) && physical.errors.length > 0) {
    addGroupIssue(errors, 'physical-has-errors', `physical.errors 非空（${physical.errors.length} 条），拒绝排名`);
  }
  if (!Array.isArray(physical.trials)) {
    addGroupIssue(errors, 'physical-invalid', 'physical.trials 必须是数组');
    return null;
  }
  if (physical.exclusions !== undefined && !Array.isArray(physical.exclusions)) {
    addGroupIssue(errors, 'physical-invalid', 'physical.exclusions 必须是数组');
  }
  const trials = new Map();
  for (const trial of physical.trials) {
    if (!isRecord(trial)) {
      addGroupIssue(errors, 'trial-invalid', 'physical.trials 含非对象行');
      continue;
    }
    const trialId = cleanId(trial.trialId);
    const groupId = cleanId(trial.groupId);
    if (!trialId) {
      addGroupIssue(errors, 'trial-invalid', 'trial 缺少有效 trialId');
      continue;
    }
    if (!groupId) {
      addGroupIssue(errors, 'trial-invalid', `trial ${trialId} 缺少有效 groupId`, { trialId });
      continue;
    }
    if (trials.has(trialId)) {
      addGroupIssue(errors, 'trial-duplicate-id', `physical.trials 中 trialId 重复：${trialId}`, { trialId, groupId });
      continue;
    }
    if (!GROUP_TRIAL_KINDS.has(trial.kind)) {
      addGroupIssue(errors, 'trial-kind-invalid', `trial ${trialId} 的 kind 非法：${String(trial.kind)}`, { trialId, groupId });
      continue;
    }
    if (!GROUP_TRIAL_STATUSES.has(trial.status)) {
      addGroupIssue(errors, 'trial-status-invalid', `trial ${trialId} 的 status 非法：${String(trial.status)}`, { trialId, groupId });
      continue;
    }
    if (!Number.isInteger(trial.rotation) || !ROTS.has(trial.rotation)) {
      addGroupIssue(errors, 'trial-invalid', `trial ${trialId} 的 rotation 只能是 0/90/180/270`, { trialId, groupId });
      continue;
    }
    if (trial.reasons !== undefined && (!Array.isArray(trial.reasons) || trial.reasons.some((item) => typeof item !== 'string'))) {
      addGroupIssue(errors, 'trial-invalid', `trial ${trialId} 的 reasons 必须是字符串数组`, { trialId, groupId });
      continue;
    }
    if (trial.identityAccepted === true) {
      addGroupIssue(warnings, 'identity-claim-ignored', `trial ${trialId} 声称 identityAccepted=true，已忽略；身份从不自动确认`, { trialId, groupId });
    }
    if (planInfo?.groups) {
      const group = planInfo.groups.get(groupId);
      if (!group) {
        addGroupIssue(errors, 'trial-group-unknown', `trial ${trialId} 引用了 plan 中不存在的分组：${groupId}`, { trialId, groupId });
        continue;
      }
      if (group.locked) {
        addGroupIssue(errors, 'trial-group-locked', `trial ${trialId} 针对已锁定分组 ${groupId}`, { trialId, groupId });
        continue;
      }
      if (!group.selected) {
        addGroupIssue(errors, 'trial-unrequested', `trial ${trialId} 针对未请求（未选中）的分组 ${groupId}`, { trialId, groupId });
        continue;
      }
    }
    if (!Array.isArray(trial.memberIds) || trial.memberIds.length < 2) {
      addGroupIssue(errors, 'trial-invalid', `trial ${trialId} 的 memberIds 必须是 ≥2 个实例 id 的数组`, { trialId, groupId });
      continue;
    }
    const memberIds = trial.memberIds.map(cleanId);
    let badMembers = memberIds.some((id) => !id);
    for (let i = 1; !badMembers && i < memberIds.length; i += 1) {
      if (byString(memberIds[i - 1], memberIds[i]) >= 0) badMembers = true;
    }
    if (badMembers) {
      addGroupIssue(errors, 'trial-invalid', `trial ${trialId} 的 memberIds 必须唯一、非空并按字典序排序`, { trialId, groupId });
      continue;
    }
    const group = planInfo?.groups ? planInfo.groups.get(groupId) : null;
    if (group && (memberIds.length !== group.memberIds.length || memberIds.some((id, index) => id !== group.memberIds[index]))) {
      addGroupIssue(errors, 'trial-members-mismatch', `trial ${trialId} 的 memberIds 与分组 ${groupId} 的成员集合不一致（伪造/越界成员）`, { trialId, groupId });
      continue;
    }
    const memberSet = new Set(memberIds);
    if (!Array.isArray(trial.changes) || trial.changes.length !== memberIds.length) {
      addGroupIssue(errors, 'trial-changes-mismatch', `trial ${trialId} 的 changes 必须每个成员恰好一条（期望 ${memberIds.length} 条）`, { trialId, groupId });
      continue;
    }
    const changeIds = [];
    let changeError = null;
    for (const change of trial.changes) {
      const outcome = validateGroupChange(change, trialId, memberSet);
      if (!outcome.ok) {
        changeError = outcome;
        break;
      }
      changeIds.push(outcome.partId);
    }
    if (changeError) {
      addGroupIssue(errors, changeError.code, changeError.msg, { trialId, groupId });
      continue;
    }
    changeIds.sort(byString);
    if (changeIds.some((id, index) => id !== memberIds[index])) {
      addGroupIssue(errors, 'trial-changes-mismatch', `trial ${trialId} 的 changes 成员集合与 trial.memberIds 不一致（重复/遗漏/越界）`, { trialId, groupId });
      continue;
    }
    const anchorInfo = validateGroupAnchor(trial.anchor, memberSet);
    if (!anchorInfo.ok) {
      addGroupIssue(errors, 'trial-anchor-invalid', `trial ${trialId} 的 anchor 非法：${anchorInfo.msg}`, { trialId, groupId });
      continue;
    }
    trials.set(trialId, trial);
  }
  let evaluated = trials.size;
  let truncated = false;
  if (physical.stats !== undefined && !isRecord(physical.stats)) {
    addGroupIssue(errors, 'physical-stats-invalid', 'physical.stats 必须是对象');
  } else if (isRecord(physical.stats)) {
    if (physical.stats.evaluated !== undefined) {
      if (!(Number.isInteger(physical.stats.evaluated) && physical.stats.evaluated >= 0)) {
        addGroupIssue(errors, 'physical-stats-invalid', 'physical.stats.evaluated 必须是非负整数');
      } else {
        evaluated = physical.stats.evaluated;
        if (evaluated > trials.size) {
          addGroupIssue(errors, 'physical-count-mismatch', `physical.stats.evaluated=${evaluated} 大于 trials 行数 ${trials.size}`);
        }
        if (evaluated === 0 && [...trials.values()].some((trial) => trial.status === 'feasible')) {
          addGroupIssue(errors, 'physical-count-mismatch', 'physical.stats.evaluated=0（零预算）却存在 feasible 试组；不得从零预算得出通过结论');
        }
      }
    }
    truncated = Number.isInteger(physical.stats.truncated) ? physical.stats.truncated > 0 : physical.stats.truncated === true;
  }
  const zeroBudget = evaluated === 0 || trials.size === 0;
  return { trials, evaluated, truncated, zeroBudget };
}

function validateGroupVisual(visual, physInfo, errors, warnings) {
  if (!isRecord(visual)) {
    addGroupIssue(errors, 'visual-invalid', 'visual 必须是对象');
    return null;
  }
  if (visual.ok !== true) addGroupIssue(errors, 'visual-not-ok', 'visual.ok 不是 true，拒绝排名');
  if (Array.isArray(visual.errors) && visual.errors.length > 0) {
    addGroupIssue(errors, 'visual-has-errors', `visual.errors 非空（${visual.errors.length} 条），拒绝排名`);
  }
  if (!Array.isArray(visual.comparisons)) {
    addGroupIssue(errors, 'visual-invalid', 'visual.comparisons 必须是数组');
    return null;
  }
  const comparisons = new Map();
  for (const comp of visual.comparisons) {
    if (!isRecord(comp)) {
      addGroupIssue(errors, 'comparison-invalid', 'visual.comparisons 含非对象行');
      continue;
    }
    const trialId = cleanId(comp.trialId);
    const groupId = cleanId(comp.groupId);
    if (!trialId) {
      addGroupIssue(errors, 'comparison-invalid', 'comparison 缺少有效 trialId');
      continue;
    }
    if (comparisons.has(trialId)) {
      addGroupIssue(errors, 'comparison-duplicate', `同一 trialId 出现多条 comparison：${trialId}`, { trialId, groupId: groupId || undefined });
      continue;
    }
    const trial = physInfo?.trials ? physInfo.trials.get(trialId) : null;
    if (!trial) {
      addGroupIssue(errors, 'comparison-orphan', `comparison 引用了 physical 中不存在的 trialId：${trialId}`, { trialId, groupId: groupId || undefined });
      continue;
    }
    const trialGroup = cleanId(trial.groupId);
    if (groupId !== trialGroup) {
      addGroupIssue(errors, 'comparison-group-mismatch', `comparison.groupId=${groupId || 'null'} 与 trial.groupId=${trialGroup} 不一致`, { trialId, groupId: trialGroup || undefined });
      continue;
    }
    if (trial.status !== 'feasible') {
      addGroupIssue(errors, 'comparison-non-feasible', `comparison 只能对应 feasible 试组；${trialId} status=${trial.status}`, { trialId, groupId: trialGroup });
      continue;
    }
    if (!GROUP_VERDICTS.has(comp.verdict)) {
      addGroupIssue(errors, 'comparison-invalid', `comparison ${trialId} 的 verdict 非法：${String(comp.verdict)}`, { trialId, groupId: trialGroup });
      continue;
    }
    if (!(Number.isInteger(comp.supportViews) && comp.supportViews >= 0)
      || !(Number.isInteger(comp.regressViews) && comp.regressViews >= 0)
      || !(typeof comp.netPixels === 'number' && Number.isFinite(comp.netPixels))) {
      addGroupIssue(errors, 'comparison-invalid', `comparison ${trialId} 的 supportViews/regressViews/netPixels 非法`, { trialId, groupId: trialGroup });
      continue;
    }
    if (comp.identityAccepted === true) {
      addGroupIssue(warnings, 'identity-claim-ignored', `comparison ${trialId} 声称 identityAccepted=true，已忽略`, { trialId, groupId: trialGroup });
    }
    // 保留 B 的 comparison reasons 与中文 retakeGuidance（用于相机歧义诊断，不改变评分）。
    let compReasons = [];
    if (comp.reasons !== undefined) {
      if (!Array.isArray(comp.reasons) || comp.reasons.some((item) => typeof item !== 'string')) {
        addGroupIssue(errors, 'comparison-invalid', `comparison ${trialId} 的 reasons 必须是字符串数组`, { trialId, groupId: trialGroup });
        continue;
      }
      compReasons = comp.reasons.map((item) => item.trim()).filter(Boolean);
    }
    let compRetakeGuidance = null;
    if (comp.retakeGuidance !== undefined && comp.retakeGuidance !== null) {
      if (typeof comp.retakeGuidance === 'string') {
        compRetakeGuidance = cleanText(comp.retakeGuidance, 240);
      } else if (Array.isArray(comp.retakeGuidance) && comp.retakeGuidance.every((item) => typeof item === 'string')) {
        const joined = comp.retakeGuidance.map((item) => item.trim()).filter(Boolean).join('；');
        compRetakeGuidance = joined ? cleanText(joined, 240) : null;
      } else {
        addGroupIssue(errors, 'comparison-invalid', `comparison ${trialId} 的 retakeGuidance 必须是字符串或字符串数组`, { trialId, groupId: trialGroup });
        continue;
      }
    }
    const viewsInfo = validateComparisonViews(comp.views, trialId, '', errors);
    if (!viewsInfo) continue;
    const views = viewsInfo.views;
    const grouped = viewsInfo.grouped;
    const info = grouped ? groupComparisonViews(views) : null;
    const contradictory = comparisonAggregateContradictions(comp, views, grouped, info);
    if (comp.verdict === 'improved') contradictory.push(...improvedContradictions(comp, views, grouped, info));
    if (contradictory.length > 0) {
      addGroupIssue(errors, 'comparison-contradictory', `comparison ${trialId} 自相矛盾：${contradictory.join('；')}`, { trialId, groupId: trialGroup });
      continue;
    }
    comparisons.set(trialId, {
      trialId,
      groupId: trialGroup,
      verdict: comp.verdict,
      supportViews: comp.supportViews,
      regressViews: comp.regressViews,
      netPixels: comp.netPixels,
      reasons: compReasons,
      retakeGuidance: compRetakeGuidance,
      views,
    });
  }
  if (physInfo?.trials) {
    for (const [trialId, trial] of physInfo.trials) {
      if (trial.status === 'feasible' && !comparisons.has(trialId)) {
        addGroupIssue(errors, 'comparison-missing', `feasible 试组 ${trialId} 缺少 comparison（阶段不完整）`, { trialId, groupId: cleanId(trial.groupId) || undefined });
      }
    }
  }
  return { comparisons };
}

function canonicalGroupAfterKey(trial) {
  const changes = Array.isArray(trial?.changes) ? trial.changes : [];
  const rows = changes
    .map((change) => [cleanId(change?.partId) || '', canonicalAfterKey(change)])
    .sort((a, b) => byString(a[0], b[0]));
  return JSON.stringify(rows);
}

function groupProjectionKeys(trial, comp) {
  const keys = [comparisonEvidenceKey(comp)];
  const afterKey = canonicalGroupAfterKey(trial);
  if (afterKey) keys.push(afterKey);
  return keys;
}

const CAMERA_AMBIGUITY_CODE = 'camera-vs-movement-ambiguity';

/** 单个 comparison 里“仍可用的独立方向数”：分组视图按非 unusable 的 independenceGroup 计数；旧无分组桩按方向去重。 */
function usableDirectionCountOf(comparison) {
  const views = Array.isArray(comparison?.views) ? comparison.views : [];
  const grouped = views.some((view) => view.independenceGroup !== null && view.independenceGroup !== undefined);
  if (grouped) {
    const groups = new Set();
    for (const view of views) {
      if (view.verdict === 'unusable') continue;
      if (view.independenceGroup === null || view.independenceGroup === undefined) continue;
      groups.add(view.independenceGroup);
    }
    return groups.size;
  }
  const usable = views.filter((view) => view.verdict !== 'unusable');
  const withPose = usable.filter((view) => view.pose);
  if (withPose.length === 0) return new Set(usable.map((view) => view.photoId)).size;
  const kept = [];
  for (const view of withPose) {
    const vec = dirVector(view.pose.az, view.pose.el);
    if (kept.every((other) => angleBetween(other, vec) >= RT.directionSeparationDeg)) kept.push(vec);
  }
  return kept.length;
}

/**
 * 相机歧义诊断（不改任何物理/视觉评分）：仅当该组全部可行试组的 comparison 都是
 * inconclusive 且 reasons 含 camera-vs-movement-ambiguity 时成立，并统计仍可用的独立方向数
 * 与受影响照片（优先 unusable 视阈，否则取全部相关照片）。
 */
function cameraAmbiguityInsight(enriched) {
  const none = { allAmbiguous: false, usableDirections: 0, photoIds: [], retakeGuidance: null };
  if (!Array.isArray(enriched) || enriched.length === 0) return none;
  const allAmbiguous = enriched.every((item) => item.comp.verdict === 'inconclusive'
    && Array.isArray(item.comp.reasons) && item.comp.reasons.includes(CAMERA_AMBIGUITY_CODE));
  if (!allAmbiguous) return none;
  let usableDirections = 0;
  const unusablePhotos = [];
  const allPhotos = [];
  let retakeGuidance = null;
  for (const item of enriched) {
    const count = usableDirectionCountOf(item.comp);
    if (count > usableDirections) usableDirections = count;
    for (const view of item.comp.views) {
      const id = cleanId(view.photoId);
      if (!id) continue;
      allPhotos.push(id);
      if (view.verdict === 'unusable') unusablePhotos.push(id);
    }
    if (!retakeGuidance && typeof item.comp.retakeGuidance === 'string' && item.comp.retakeGuidance.trim()) {
      retakeGuidance = cleanText(item.comp.retakeGuidance, 240);
    }
  }
  let photoIds = uniqueSorted(unusablePhotos).slice(0, 6);
  if (photoIds.length === 0) photoIds = uniqueSorted(allPhotos).slice(0, 6);
  return { allAmbiguous: true, usableDirections, photoIds, retakeGuidance };
}

function buildGroupActions(decisions) {
  const actions = [];
  for (const decision of decisions) {
    if (decision.status === 'review-candidate') {
      const kindLabel = KIND_LABELS[decision.trialKind] || decision.trialKind;
      actions.push({
        code: 'group-correction-review-candidate',
        groupId: decision.groupId,
        trialId: decision.trialId,
        ...(Array.isArray(decision.photoIds) && decision.photoIds.length ? { photoIds: decision.photoIds } : {}),
        msg: `建议人工复核：分组 ${decision.groupId} 的组试换 ${decision.trialId}（${kindLabel}）在 ${decision.supportViews} 个独立方向视角获得一致的整组轮廓改善，无回归视角，净改善 ${decision.netPixels} 像素；仅列为候选，不自动改模型，也不确认身份。`,
      });
    } else if (decision.status === 'ambiguous') {
      const competing = Array.isArray(decision.competingTrialIds) ? decision.competingTrialIds.join('、') : '';
      const head = decision.overlapConflict
        ? `分组 ${decision.groupId} 与重叠分组的获胜试换（${competing}）成员冲突，不能同时推荐；两个分组都弃权，建议人工复核并补拍独立视角。`
        : `分组 ${decision.groupId} 存在并列或同投影重复的改善证据${competing ? `（${competing}）` : ''}，不能按顺序决胜；建议保持原状并补拍独立视角后人工复核。`;
      actions.push({
        code: decision.overlapConflict ? 'group-correction-overlap-conflict' : 'group-correction-ambiguous',
        groupId: decision.groupId,
        ...(Array.isArray(decision.photoIds) && decision.photoIds.length ? { photoIds: decision.photoIds } : {}),
        msg: head,
      });
    } else if (decision.status === 'insufficient') {
      const cameraAmbiguity = Array.isArray(decision.reasons)
        && decision.reasons.some((line) => typeof line === 'string' && line.includes(CAMERA_AMBIGUITY_CODE));
      if (cameraAmbiguity) {
        const photos = Array.isArray(decision.photoIds) ? decision.photoIds : [];
        actions.push({
          code: 'group-correction-camera-ambiguity-retake',
          groupId: decision.groupId,
          ...(photos.length ? { photoIds: photos } : {}),
          msg: `分组 ${decision.groupId} 缺少可判定的组校正证据（相机位移与整组移动歧义）：${decision.guidance}${photos.length ? `（受影响照片：${photos.join('、')}）` : ''}`,
        });
      } else {
        actions.push({
          code: 'group-correction-insufficient',
          groupId: decision.groupId,
          ...(Array.isArray(decision.photoIds) && decision.photoIds.length ? { photoIds: decision.photoIds } : {}),
          msg: `分组 ${decision.groupId} 缺少可判定的组校正证据：${decision.guidance}`,
        });
      }
    } else if (decision.status === 'locked') {
      actions.push({
        code: 'group-correction-locked-skip',
        groupId: decision.groupId,
        msg: `分组 ${decision.groupId} 已锁定或受保护，跳过组校正请求与排名；保持现状，如需测试先由人工显式解锁并留下说明。`,
      });
    }
  }
  actions.sort((a, b) => byString(a.groupId, b.groupId) || byString(a.code, b.code) || byString(a.trialId || '', b.trialId || ''));
  return actions;
}

/**
 * @param {object} plan planGroupCorrections 的完整输出
 * @param {object} physical Phase 37 A 的完整输出（含 trials / stats）
 * @param {object} visual Phase 37 B 的完整输出（含 comparisons）
 */
export function rankGroupCorrections(plan, physical, visual) {
  const errors = [];
  const warnings = [];
  const planInfo = validateGroupPlan(plan, errors, warnings);
  const physInfo = validateGroupPhysical(physical, planInfo, errors, warnings);
  const visInfo = validateGroupVisual(visual, physInfo, errors, warnings);

  const baseStats = {
    groups: 0,
    decisionsByStatus: {},
    requested: 0,
    zeroBudget: physInfo?.zeroBudget === true,
    truncated: physInfo?.truncated === true,
    trials: { total: 0, feasible: 0, rejected: 0, unverified: 0, kinds: {} },
    comparisons: { total: 0, improved: 0, regressed: 0, inconclusive: 0 },
    duplicateProjectionTrials: 0,
    overlapConflicts: 0,
    thresholds: { ...GR },
    identityAccepted: false,
  };

  if (errors.length > 0) {
    return {
      ok: false,
      errors: finalizeGroupIssues(errors),
      warnings: finalizeGroupIssues(warnings),
      stats: baseStats,
      decisions: [],
      actions: [],
      limitations: [...RANK_LIMITATIONS],
      identityAccepted: false,
    };
  }

  const allTrials = [...physInfo.trials.values()].sort((a, b) => byString(a.trialId, b.trialId));
  const trialKindCounts = {};
  for (const trial of allTrials) trialKindCounts[trial.kind] = (trialKindCounts[trial.kind] || 0) + 1;
  const compValues = [...visInfo.comparisons.values()];
  const compVerdictCounts = { improved: 0, regressed: 0, inconclusive: 0 };
  for (const comp of compValues) compVerdictCounts[comp.verdict] += 1;

  const trialsByGroup = new Map();
  for (const trial of allTrials) {
    const groupId = cleanId(trial.groupId);
    if (!trialsByGroup.has(groupId)) trialsByGroup.set(groupId, []);
    trialsByGroup.get(groupId).push(trial);
  }
  const zeroBudget = physInfo.zeroBudget;

  // 每组的可行试组及 comparison
  const feasibleByGroup = new Map();
  for (const trial of allTrials) {
    if (trial.status !== 'feasible') continue;
    const groupId = cleanId(trial.groupId);
    if (!feasibleByGroup.has(groupId)) feasibleByGroup.set(groupId, []);
    feasibleByGroup.get(groupId).push({ trial, comp: visInfo.comparisons.get(trial.trialId) });
  }

  // 同投影/同证据重复检测（按分组分组，避免跨组误判）
  const duplicateKeysByGroup = new Map();
  let duplicateTrialCount = 0;
  for (const [groupId, list] of feasibleByGroup) {
    const keyCount = new Map();
    for (const item of list) {
      for (const key of groupProjectionKeys(item.trial, item.comp)) {
        keyCount.set(key, (keyCount.get(key) || 0) + 1);
      }
    }
    const duplicates = new Set();
    for (const item of list) {
      if (groupProjectionKeys(item.trial, item.comp).some((key) => keyCount.get(key) > 1)) duplicates.add(item.trial.trialId);
    }
    duplicateKeysByGroup.set(groupId, duplicates);
    duplicateTrialCount += duplicates.size;
  }

  const summaries = [];
  let cameraAmbiguityGroups = 0;
  const groupIds = [...planInfo.groups.keys()].sort(byString);
  for (const groupId of groupIds) {
    const group = planInfo.groups.get(groupId);
    const memberIds = group.memberIds.slice();

    if (group.locked) {
      const lockText = cleanText(group.excluded?.msg, 200) || '已锁定/受保护';
      summaries.push({
        groupId,
        memberIds,
        status: 'locked',
        trialId: null,
        reasons: [
          `分组 ${groupId} 已锁定/受保护（${lockText}），不参与组校正排名，保持现状`,
          '锁定/受保护分组即使被显式指定也不会收到请求或成为候选；不拆分已声明分组，也不越权解锁',
        ],
        identityAccepted: false,
        guidance: '保持现状；如需实物测试，先由人工显式解锁并留下说明。',
      });
      continue;
    }

    const request = planInfo.requests.get(groupId);
    if (!request) {
      const why = group.excluded
        ? `${group.excluded.code}：${cleanText(group.excluded.msg, 200) || group.excluded.code}`
        : '未选中（plan.requests 中没有该分组）';
      summaries.push({
        groupId,
        memberIds,
        status: 'insufficient',
        trialId: null,
        reasons: [
          `未发出组校正请求：${why}`,
          '没有请求就没有组试换证据，不能据此得出任何组校正成功结论',
        ],
        identityAccepted: false,
        ...(group.retakePhotoIds.length ? { photoIds: group.retakePhotoIds } : {}),
        guidance: group.guidance || '保持现状；如需进一步判断请补拍独立视角或人工复核原图。',
      });
      continue;
    }

    const groupTrials = trialsByGroup.get(groupId) || [];
    const rejectedCount = groupTrials.filter((trial) => trial.status === 'rejected').length;
    const unverifiedCount = groupTrials.filter((trial) => trial.status === 'unverified').length;
    const feasible = groupTrials.filter((trial) => trial.status === 'feasible');

    if (groupTrials.length === 0 || zeroBudget) {
      summaries.push({
        groupId,
        memberIds,
        status: 'insufficient',
        trialId: null,
        reasons: [
          zeroBudget
            ? '物理阶段零预算/零试组（evaluated=0 或 trials 为空），不能产生任何组校正成功结论'
            : `该分组已请求，但物理阶段没有产生任何试组${physInfo.truncated ? '（预算已截断）' : '（可能全部被预检排除）'}`,
          '保持现状；这不是排除该分组的证据',
        ],
        identityAccepted: false,
        ...(group.retakePhotoIds.length ? { photoIds: group.retakePhotoIds } : {}),
        guidance: group.guidance || '保持现状；补拍独立视角后再复核。',
      });
      continue;
    }

    if (feasible.length === 0) {
      summaries.push({
        groupId,
        memberIds,
        status: 'insufficient',
        trialId: null,
        reasons: [
          `物理阶段没有可行组试换（rejected=${rejectedCount}, unverified=${unverifiedCount}, feasible=0）；缺少可复算的可行组变换`,
          '没有 feasible 就不做视觉排名，保持现状',
        ],
        identityAccepted: false,
        ...(group.retakePhotoIds.length ? { photoIds: group.retakePhotoIds } : {}),
        guidance: group.guidance || '保持现状；人工核对组内连接与姿态约束。',
      });
      continue;
    }

    const enriched = feasible
      .map((trial) => ({ trial, comp: visInfo.comparisons.get(trial.trialId) }))
      .sort((a, b) => byString(cleanId(a.trial.trialId), cleanId(b.trial.trialId)));
    const improved = enriched.filter((item) => item.comp.verdict === 'improved');
    const regressedCount = enriched.filter((item) => item.comp.verdict === 'regressed').length;
    const inconclusiveCount = enriched.filter((item) => item.comp.verdict === 'inconclusive').length;

    if (improved.length === 0) {
      const lines = enriched.slice(0, G.maxListedReasons)
        .map((item) => `${item.trial.trialId}(kind=${item.trial.kind}, support=${item.comp.supportViews}, regress=${item.comp.regressViews}, net=${item.comp.netPixels})`);
      // 相机歧义：全部可行试组都是 inconclusive（camera-vs-movement-ambiguity）且可用独立方向 < 2 时，
      // 属于证据不足（非普通 keep）；绝不改分、不改回归否决，也不影响其它组的有效获胜者。
      const ambiguity = cameraAmbiguityInsight(enriched);
      if (ambiguity.allAmbiguous && ambiguity.usableDirections < GR.minSupportViews) {
        cameraAmbiguityGroups += 1;
        const defaultGuidance = `相机位移与整组移动在当前视角下无法区分：请从与现有视角夹角 ≥ ${RT.directionSeparationDeg}° 的明显不同方位补拍至少两个独立整机视角（固定机身或避免变焦/位移后重拍），再复核。`;
        const retake = ambiguity.retakeGuidance || defaultGuidance;
        summaries.push({
          groupId,
          memberIds,
          status: 'insufficient',
          trialId: null,
          reasons: [
            `相机歧义证据不足（${CAMERA_AMBIGUITY_CODE}）：全部 ${enriched.length} 个可行组试组的轮廓比对都是 inconclusive，且只剩 ${ambiguity.usableDirections} 个独立可用方向（少于 ${GR.minSupportViews} 个），无法区分相机位移与整组移动；保持现状`,
            ...lines,
            '这不是排除分组的证据：未改动任何物理/视觉评分，回归否决仍按原口径生效；请按建议补拍受影响视角后重跑',
          ],
          identityAccepted: false,
          ...(ambiguity.photoIds.length ? { photoIds: ambiguity.photoIds } : {}),
          guidance: `独立可用方向仅 ${ambiguity.usableDirections} 个（少于 ${GR.minSupportViews} 个）。${retake}`,
        });
        continue;
      }
      summaries.push({
        groupId,
        memberIds,
        status: 'keep',
        trialId: null,
        reasons: [
          `物理可行组试换进行整组轮廓比对：improved=0, regressed=${regressedCount}, inconclusive=${inconclusiveCount}；未见跨独立视角的一致改善`,
          ...lines,
          '保持现状（保留原分组声明与姿态），没有可推荐的组校正',
        ],
        identityAccepted: false,
        guidance: '保持现状；如需进一步确认可补拍更多独立视角后复核。',
      });
      continue;
    }

    const duplicateIds = duplicateKeysByGroup.get(groupId) || new Set();
    const improvedIds = new Set(improved.map((item) => item.trial.trialId));
    const sharedKeysSet = new Set();
    for (const item of improved) {
      const keys = groupProjectionKeys(item.trial, item.comp);
      if (keys.some((key) => enriched.some((other) => other.trial.trialId !== item.trial.trialId
        && groupProjectionKeys(other.trial, other.comp).includes(key)))) sharedKeysSet.add(item.trial.trialId);
    }
    const blockedImprovedIds = new Set([...sharedKeysSet, ...[...improvedIds].filter((id) => duplicateIds.has(id))]);
    const candidatesImp = improved.filter((item) => !blockedImprovedIds.has(item.trial.trialId));

    if (candidatesImp.length === 0) {
      const blockedIds = [...blockedImprovedIds].sort(byString).slice(0, GR.maxCompetingTrialIds);
      const listed = improved.slice(0, G.maxListedReasons)
        .map((item) => `${item.trial.trialId}(kind=${item.trial.kind}, support=${item.comp.supportViews}, net=${item.comp.netPixels})`)
        .concat(improved.length > G.maxListedReasons ? [`…共 ${improved.length} 个`] : []);
      summaries.push({
        groupId,
        memberIds,
        status: 'ambiguous',
        trialId: null,
        reasons: [
          `改善组试换共享同一整组投影/证据（同投影重复：${blockedIds.join('、')}），去重后仍无法唯一确定`,
          `候选改善：${listed.join('；')}`,
          '不按顺序决胜，保守弃权并保持原状，等待人工复核或补拍',
        ],
        identityAccepted: false,
        competingTrialIds: blockedIds,
        guidance: '保持现状；补拍更多独立方向视角后人工复核，不接受同投影重复证据。',
      });
      continue;
    }

    const dominators = candidatesImp.filter((item) => improved.every((other) => other === item || dominates(item.comp, other.comp)));
    const winner = dominators.length === 1 ? dominators[0] : null;

    if (!winner) {
      const topItems = improved.filter((item) => !improved.some((other) => other !== item && dominates(other.comp, item.comp)));
      const top = topItems.length ? topItems : improved;
      const topIds = top.map((item) => item.trial.trialId).sort(byString).slice(0, GR.maxCompetingTrialIds);
      const listed = improved.slice(0, G.maxListedReasons)
        .map((item) => `${item.trial.trialId}(kind=${item.trial.kind}, support=${item.comp.supportViews}, regress=${item.comp.regressViews}, net=${item.comp.netPixels}${blockedImprovedIds.has(item.trial.trialId) ? ', 同投影重复' : ''})`)
        .concat(improved.length > G.maxListedReasons ? [`…共 ${improved.length} 个`] : []);
      const topAllBlocked = top.every((item) => blockedImprovedIds.has(item.trial.trialId));
      const head = top.length > 1
        ? (topAllBlocked
          ? `排名最高的 ${top.length} 个改善组试换互为同投影/同证据重复（最高名次并列且无法区分），没有唯一严格胜者；不得退而推荐更弱的未阻塞候选`
          : `有 ${top.length} 个改善组试换在支持度/净改善像素上并列或不可比较，无法严格分出唯一胜者`)
        : '最高名次的改善组试换仍与同投影/同证据的其它试换绑定，或与其它 improved 试换不可比较，没有唯一严格胜者';
      summaries.push({
        groupId,
        memberIds,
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
      });
      continue;
    }

    const comp = winner.comp;
    const photos = supportPhotoIds(comp);
    const supportRows = comp.views.filter((view) => view.verdict === 'support').length;
    const distinctShas = new Set(comp.views.filter((view) => view.verdict === 'support').map((view) => view.sha256)).size;
    const groupedComp = comp.views.some((view) => view.independenceGroup !== null && view.independenceGroup !== undefined);
    summaries.push({
      groupId,
      memberIds,
      status: 'review-candidate',
      trialId: winner.trial.trialId,
      trialKind: winner.trial.kind,
      rotation: winner.trial.rotation,
      supportViews: comp.supportViews,
      regressViews: comp.regressViews,
      netPixels: comp.netPixels,
      photoIds: photos,
      reasons: [
        `唯一改善候选：组试换 ${winner.trial.trialId}（kind=${winner.trial.kind}, rotation=${winner.trial.rotation}, status=feasible）在 ${comp.supportViews} 个独立方向视角获得支持（${groupedComp ? `按 independenceGroup 归并，原始 support 行 ${supportRows} 个，` : ''}独立 SHA ${distinctShas} 个），regressViews=${comp.regressViews}，净改善 ${comp.netPixels} 像素`,
        `支撑照片：${photos.join('、') || '无'}`,
        '仅列为人工复核候选：identityAccepted=false，不自动修改模型、不自动确认、不改变 diff/validate 门槛',
      ],
      identityAccepted: false,
      guidance: '人工复核该候选：对照支撑视角原图确认整组轮廓改善后，再由人工决定是否手工修改。',
    });
  }

  // ── 重叠分组获胜者冲突：不得同时推荐互相重叠的分组校正
  if (cameraAmbiguityGroups > 0) {
    addGroupIssue(warnings, 'group-camera-ambiguity-insufficient', `共 ${cameraAmbiguityGroups} 个分组因相机与整组移动无法区分（${CAMERA_AMBIGUITY_CODE}）且独立可用方向不足 ${GR.minSupportViews} 个而证据不足；未改动任何评分，请按动作补拍受影响视角后重跑`);
  }
  const winners = summaries.filter((decision) => decision.status === 'review-candidate');
  const conflictPeers = new Map();
  let overlapConflictPairs = 0;
  for (let i = 0; i < winners.length; i += 1) {
    for (let j = i + 1; j < winners.length; j += 1) {
      const a = winners[i];
      const b = winners[j];
      const setA = new Set(a.memberIds);
      const shared = b.memberIds.filter((id) => setA.has(id));
      if (shared.length === 0) continue;
      overlapConflictPairs += 1;
      const key = `${a.groupId}\u0000${b.groupId}`;
      conflictPeers.set(key, { shared, a, b });
    }
  }
  let overlapConflictGroups = 0;
  if (conflictPeers.size > 0) {
    const involved = new Set();
    for (const { a, b } of conflictPeers.values()) {
      involved.add(a.groupId);
      involved.add(b.groupId);
    }
    for (let i = 0; i < summaries.length; i += 1) {
      const decision = summaries[i];
      if (decision.status !== 'review-candidate' || !involved.has(decision.groupId)) continue;
      const peers = [];
      const shared = new Set();
      const competing = new Set([decision.trialId]);
      for (const { a, b, shared: sharedIds } of conflictPeers.values()) {
        if (a.groupId === decision.groupId) {
          peers.push(b.groupId);
          competing.add(b.trialId);
          for (const id of sharedIds) shared.add(id);
        } else if (b.groupId === decision.groupId) {
          peers.push(a.groupId);
          competing.add(a.trialId);
          for (const id of sharedIds) shared.add(id);
        }
      }
      peers.sort(byString);
      const competingTrialIds = [...competing].sort(byString).slice(0, GR.maxCompetingTrialIds);
      summaries[i] = {
        groupId: decision.groupId,
        memberIds: decision.memberIds,
        status: 'ambiguous',
        trialId: null,
        overlapConflict: true,
        reasons: [
          `分组 ${decision.groupId} 与 ${peers.join('、')} 的获胜组试换成员重叠（共享成员：${[...shared].sort(byString).join('、')}），不能同时推荐互相重叠的分组校正`,
          `双方最佳试换：${competingTrialIds.join('、')}`,
          '保守弃权：涉及的获胜分组都不作为 review-candidate，保持原状，等待人工复核或补拍',
        ],
        identityAccepted: false,
        competingTrialIds,
        guidance: '保持现状；补拍能区分重叠分组的独立视角并人工复核后，再决定是否只采纳其中一个分组校正。',
      };
      overlapConflictGroups += 1;
    }
  }

  const decisions = summaries.slice().sort((a, b) => byString(a.groupId, b.groupId));
  const actions = buildGroupActions(decisions);
  const decisionsByStatus = {};
  for (const decision of decisions) decisionsByStatus[decision.status] = (decisionsByStatus[decision.status] || 0) + 1;

  const stats = {
    groups: decisions.length,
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
    overlapConflicts: overlapConflictPairs,
    overlapConflictGroups,
    thresholds: { ...GR },
    identityAccepted: false,
  };

  return {
    ok: true,
    errors: [],
    warnings: finalizeGroupIssues(warnings),
    stats,
    decisions,
    actions,
    limitations: [...RANK_LIMITATIONS],
    identityAccepted: false,
  };
}


// ───────────────────────────── Phase 38 内部复用（不属于 Phase 37 公共契约）

// joint-plan.js 在“完整联合成员集”上复用与 Phase 37 完全相同的锁/刚性/接口/残差/优先级口径；
// 这些导出只暴露既有纯函数，不改变 planGroupCorrections / rankGroupCorrections 的任何行为与默认值。
export {
  analyzeGroup as analyzeGroupRow,
  prepareResidualViews,
  accumulateResiduals,
  emptyResidual,
  compareGroupPriority,
};
