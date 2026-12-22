/**
 * @fileoverview Phase 41 B: strict physical evaluation for finite multi-instance
 * part hypotheses. Read-only, deterministic and fail-closed.
 */
import { validate } from '../core.js';
import { recompute } from '../assembly/mounts.js';
import { partBoxes } from '../collision/boxes.js';
import { partsCollide } from '../collision/sweep.js';
import {
  partConnectors,
  partsConnected,
} from '../connectors/matching.js';
import {
  STRICT_OPTS,
  declaredCollisionPairs,
  directNeighbors,
  extras,
  snapIndexCheck,
} from '../convert/trial-substitutions.js';
import {
  boxesSignature,
  byString,
  clone,
  connectorsSignature,
  getDef,
  isObj,
  normalizeSnapRecord,
  validPlacedCoords,
} from './group-geometry.js';
import {
  effectivePoseState,
  hypothesisGeometrySupported,
  physicalPoseStateKey,
  stableValueKey,
} from './part-hypotheses-candidates.js';
import { connectorPairEvidence, frozenAnchorCompatible } from './part-hypotheses-anchors.js';

const ALLOWED_CHANGE_KEYS = new Set(['part', 'at', 'rootAt', 'rot', 'up', 'snot', 'snap']);
const sample = (arr, n = 6) => arr.slice(0, n).join(', ') + (arr.length > n ? ` …(+${arr.length - n})` : '');

export function evaluationIssue(code, msg, extra = {}) {
  const out = { code, msg };
  if (typeof extra.partId === 'string' && extra.partId) out.partId = extra.partId;
  return out;
}

/** Collect real matching connector anchor pairs between two parts. */
export function matchedConnectorPairs(a, defA, b, defB) {
  const data = connectorPairEvidence(a, defA, b, defB);
  return data ? data.pairs : [];
}

function compactSnap(snap) {
  const rec = normalizeSnapRecord(snap);
  if (!rec) return null;
  const out = { on: rec.on };
  if (Object.hasOwn(rec, 'stud')) out.stud = rec.stud;
  if (Object.hasOwn(rec, 'receptor')) out.receptor = rec.receptor;
  if (rec.under === true) out.under = true;
  if (Object.hasOwn(rec, 'rot')) out.rot = rec.rot;
  if (Object.hasOwn(rec, 'up')) out.up = rec.up;
  if (Object.hasOwn(rec, 'along')) out.along = rec.along;
  return out;
}

export function buildConnectionSummary(baselineModel, candidateModel, catalog, changedIds) {
  const byId = new Map((baselineModel.parts || []).filter((p) => isObj(p) && typeof p.id === 'string').map((p) => [p.id, p]));
  const candById = new Map((candidateModel.parts || []).filter((p) => isObj(p) && typeof p.id === 'string').map((p) => [p.id, p]));
  const summary = [];
  for (const pid of [...changedIds].sort(byString)) {
    const before = byId.get(pid);
    const after = candById.get(pid);
    const def = before && getDef(catalog, before.part);
    const candDef = after && getDef(catalog, after.part);
    if (!before || !after || !def || !candDef) continue;
    const snapBefore = compactSnap(before.snap);
    const snapAfter = compactSnap(after.snap);
    const neighborChanges = [];
    const anchorChanges = [];
    for (const other of baselineModel.parts || []) {
      if (!isObj(other) || other.id === pid || !getDef(catalog, other.part)) continue;
      const candOther = candById.get(other.id);
      if (!candOther) continue;
      const oDef = getDef(catalog, other.part);
      const bPairs = matchedConnectorPairs(before, def, other, oDef);
      const aPairs = matchedConnectorPairs(after, candDef, candOther, oDef);
      const bKey = JSON.stringify(bPairs);
      const aKey = JSON.stringify(aPairs);
      if (bKey !== aKey) {
        anchorChanges.push({
          neighborId: other.id,
          before: bPairs.slice(0, 8),
          after: aPairs.slice(0, 8),
        });
      }
      const wasConnected = bPairs.length > 0;
      const nowConnected = aPairs.length > 0;
      if (wasConnected !== nowConnected) {
        neighborChanges.push({ neighborId: other.id, before: wasConnected, after: nowConnected });
      }
    }
    if (!snapBefore && !snapAfter && !neighborChanges.length && !anchorChanges.length) continue;
    summary.push({
      partId: pid,
      ...(stableValueKey(snapBefore) !== stableValueKey(snapAfter) ? { snap: { before: snapBefore, after: snapAfter } } : {}),
      ...(neighborChanges.length ? { neighborChanges } : {}),
      ...(anchorChanges.length ? { anchorChanges } : {}),
    });
  }
  return summary;
}

export function collectBaselineContext(model, catalog) {
  const byId = new Map();
  const indexById = new Map();
  for (let i = 0; i < model.parts.length; i++) {
    const p = model.parts[i];
    if (isObj(p) && typeof p.id === 'string' && p.id && !byId.has(p.id)) {
      byId.set(p.id, p);
      indexById.set(p.id, i);
    }
  }
  const sig = (part) => {
    const def = getDef(catalog, part?.part);
    if (!def) return { error: `missing-def:${String(part?.part)}` };
    try {
      return {
        boxes: boxesSignature(partBoxes(part, def)),
        conn: connectorsSignature(partConnectors(part, def)),
      };
    } catch (e) {
      return { error: e?.message || String(e) };
    }
  };
  const geometry = new Map();
  const failures = new Map();
  for (const [id, p] of byId) {
    const row = sig(p);
    if (row.error) failures.set(id, row.error);
    else geometry.set(id, row);
  }
  const neighbors = new Map();
  for (const id of byId.keys()) neighbors.set(id, directNeighbors(model, catalog, id).ids.slice().sort(byString));
  let recomp = null;
  let recompError = null;
  try {
    recomp = recompute(clone(model), catalog);
  } catch (e) {
    recompError = e?.message || String(e);
  }
  const recompGeometry = new Map();
  const recompFailures = new Map();
  if (recomp && Array.isArray(recomp.parts)) {
    for (const p of recomp.parts) {
      if (!isObj(p) || typeof p.id !== 'string' || !p.id) continue;
      const row = sig(p);
      if (row.error) recompFailures.set(p.id, row.error);
      else recompGeometry.set(p.id, row);
    }
  }
  return {
    byId,
    indexById,
    geometry,
    failures,
    neighbors,
    recomp,
    recompError,
    recompGeometry,
    recompFailures,
    declared: declaredCollisionPairs(model),
  };
}

function changedKeys(before, after) {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((k) => stableValueKey(before[k]) !== stableValueKey(after[k])).sort(byString);
}

/**
 * Evaluate one complete hypothesis. `changes` is [{ partId, after: completePart }].
 */
export function evaluateHypothesis({
  model,
  catalog,
  baselineReport,
  baselineContext,
  changes,
  locks,
  fieldGuard,
}) {
  const changedIds = changes.map((c) => c.partId).slice().sort(byString);
  const reject = (code, msg, extra) => ({ ok: false, code, msg, ...(extra || {}) });
  const candModel = clone(model);
  for (const change of changes) {
    const idx = baselineContext.indexById.get(change.partId);
    if (idx === undefined) return reject('unknown-target', `候选实例 ${change.partId} 不存在`, { partId: change.partId });
    candModel.parts[idx] = clone(change.after);
  }

  for (const change of changes) {
    const before = baselineContext.byId.get(change.partId);
    if (!before || !isObj(change.after)) return reject('invalid-change', '候选实例缺少完整对象', { partId: change.partId });
    const keys = changedKeys(before, change.after);
    const bad = keys.filter((k) => !ALLOWED_CHANGE_KEYS.has(k));
    if (bad.length) return reject('forbidden-field-change', `${change.partId} 试图改动非位姿/扣位字段：${sample(bad)}`, { partId: change.partId });
    if (!keys.length) return reject('no-op-change', `${change.partId} 的候选与基线完全相同`, { partId: change.partId });
    if (stableValueKey(effectivePoseState(before)) === stableValueKey(effectivePoseState(change.after))) {
      return reject('hypothesis-no-op', `${change.partId} 的 after 与基线有效位姿一致，仅补默认字段不构成改动`, { partId: change.partId });
    }
    if (physicalPoseStateKey(before, catalog, model) === physicalPoseStateKey(change.after, catalog, candModel)) {
      return reject('no-physical-change', `${change.partId} 的 after 与基线在真实扣合/位姿语义上等价，不构成物理改动`, { partId: change.partId });
    }
    const def = getDef(catalog, change.after.part);
    if (!def || !hypothesisGeometrySupported(change.after, def)) {
      return reject('candidate-geometry-unsupported', `${change.partId} 的候选 ${String(change.after.part)} 几何不受支持`, { partId: change.partId });
    }
    if (!validPlacedCoords(change.after, def)) return reject('invalid-placed-coords', `${change.partId} 的候选坐标/层高不合法`, { partId: change.partId });
    if (locks?.has(change.partId)) return reject('locked-target', `${change.partId} 被锁定：${locks.get(change.partId)}`, { partId: change.partId });
  }
  for (const p of model.parts) {
    if (!isObj(p) || typeof p.id !== 'string' || changedIds.includes(p.id)) continue;
    const after = candModel.parts[baselineContext.indexById.get(p.id)];
    if (stableValueKey(p) !== stableValueKey(after)) return reject('non-target-change', `非目标实例 ${p.id} 被改动`, { partId: p.id });
  }

  if (fieldGuard?.active) {
    if (fieldGuard.bailed) return reject('field-guard-bailed', '字段守卫已安全中止');
    const verdict = fieldGuard.checkCandidate(changes.map((c) => ({ partId: c.partId, after: c.after })));
    if (verdict.status === 'blocked') {
      const fields = [...new Set((verdict.violations || []).map((v) => v.field))].sort(byString);
      return reject('field-constraints-blocked', `字段约束禁止候选变化：${sample(fields)}`);
    }
    if (verdict.status !== 'ok') return reject('field-constraints-unverified', '字段约束无法独立核验候选变化');
  }

  const candGeometry = new Map();
  const candConn = new Map();
  const candBoxes = new Map();
  for (const [id, p] of baselineContext.byId) {
    const part = candModel.parts[baselineContext.indexById.get(id)];
    const def = getDef(catalog, part?.part);
    if (!def) return reject('candidate-def-missing', `候选模型中 ${id} 缺少目录定义`, { partId: id });
    try {
      candGeometry.set(id, {
        boxes: boxesSignature(partBoxes(part, def)),
        conn: connectorsSignature(partConnectors(part, def)),
      });
      candConn.set(id, partConnectors(part, def));
      candBoxes.set(id, partBoxes(part, def));
    } catch (e) {
      return reject('candidate-geometry-failed', `${id} 的候选几何构造失败：${e?.message || String(e)}`, { partId: id });
    }
  }

  // Collision: only pairs involving a changed part can be new. Baseline declared
  // legal overlaps may not be reused after a changed geometry/pose.
  const changedSet = new Set(changedIds);
  for (const pid of changedIds) {
    const part = candModel.parts[baselineContext.indexById.get(pid)];
    const def = getDef(catalog, part.part);
    // All collision operands must come from the same candidate snapshot: when
    // several targets change, the "other" part's def/connectors/boxes must be
    // its post-change values, not the baseline definition with new geometry.
    for (const other of candModel.parts) {
      if (!isObj(other) || other.id === pid) continue;
      const oid = other.id;
      const oDef = getDef(catalog, other.part);
      if (!oDef) {
        return reject('neighbor-def-missing', `候选模型中 ${oid} 缺少目录定义`, { partId: pid });
      }
      let hit;
      try {
        hit = partsCollide(
          part, def, candBoxes.get(pid), other, oDef, candBoxes.get(oid),
          { connA: candConn.get(pid), connB: candConn.get(oid) }
        );
      } catch (e) {
        return reject('collision-check-failed', `${pid}/${oid} 碰撞核验失败：${e?.message || String(e)}`, { partId: pid });
      }
      if (!hit) continue;
      const declared = baselineContext.declared.has([pid, oid].sort(byString).join('|'));
      const baselineGeometry = baselineContext.geometry.get(pid);
      const baselineOther = baselineContext.geometry.get(oid);
      const candGeometryPid = candGeometry.get(pid);
      const candGeometryOid = candGeometry.get(oid);
      const sameAsBaseline = baselineGeometry && baselineOther && candGeometryPid && candGeometryOid
        && baselineGeometry.boxes === candGeometryPid.boxes
        && baselineGeometry.conn === candGeometryPid.conn
        && baselineOther.boxes === candGeometryOid.boxes
        && baselineOther.conn === candGeometryOid.conn;
      if (!declared || changedSet.has(oid) || !sameAsBaseline) {
        return reject('collision', `${pid} 与 ${oid} 实体穿模 [${hit.join(',')}]`, { partId: pid });
      }
    }
  }

  for (const pid of changedIds) {
    const part = candModel.parts[baselineContext.indexById.get(pid)];
    const def = getDef(catalog, part.part);
    const broken = snapIndexCheck(candModel, catalog, part, def, candConn.get(pid));
    if (broken.length) {
      return reject('snap-index-broken', `${pid} 扣位索引/接口损坏：${sample(broken)}`, { partId: pid });
    }
    const candNeighbors = directNeighbors(candModel, catalog, pid).ids.slice().sort(byString);
    const baseNeighbors = baselineContext.neighbors.get(pid) || [];
    if (stableValueKey(candNeighbors) !== stableValueKey(baseNeighbors)) {
      return reject(
        'connection-endpoint-changed',
        `${pid} 的真实直接扣合端点发生变化（${sample(baseNeighbors)} → ${sample(candNeighbors)}）`,
        { partId: pid, before: baseNeighbors, after: candNeighbors }
      );
    }
    for (const neighborId of baseNeighbors) {
      const neighbor = baselineContext.byId.get(neighborId);
      const candNeighbor = candModel.parts[baselineContext.indexById.get(neighborId)];
      const baseNDef = neighbor && getDef(catalog, neighbor.part);
      const candNDef = candNeighbor && getDef(catalog, candNeighbor.part);
      if (!neighbor || !baseNDef || !candNeighbor || !candNDef) {
        return reject('neighbor-def-missing', `${pid} 的邻居 ${neighborId} 缺少合法定义`, { partId: pid });
      }
      const baselinePart = baselineContext.byId.get(pid);
      const baselinePartDef = getDef(catalog, baselinePart.part);
      const beforePairEvidence = connectorPairEvidence(baselinePart, baselinePartDef, neighbor, baseNDef);
      const afterPairEvidence = connectorPairEvidence(part, def, candNeighbor, candNDef);
      const beforePairs = beforePairEvidence ? beforePairEvidence.pairs : [];
      const afterPairs = afterPairEvidence ? afterPairEvidence.pairs : [];
      if (!afterPairs.length || (!partsConnected(part, def, candNeighbor, candNDef, candConn.get(pid), candConn.get(neighborId))
        && !partsConnected(candNeighbor, candNDef, part, def, candConn.get(neighborId), candConn.get(pid)))) {
        return reject('fake-connection', `${pid} 与 ${neighborId} 不再由真实连接器扣合`, { partId: pid });
      }
      if (locks?.has(neighborId)) {
        const compatible = frozenAnchorCompatible({
          locks,
          parentId: neighborId,
          baselineTarget: baselinePart,
          baselineTargetDef: baselinePartDef,
          candidateTarget: part,
          candidateTargetDef: def,
          baselineParent: neighbor,
          candidateParent: candNeighbor,
          baselineEvidence: beforePairEvidence && { ...beforePairEvidence.evidence, signature: stableValueKey(beforePairs) },
          candidateEvidence: afterPairEvidence && { ...afterPairEvidence.evidence, signature: stableValueKey(afterPairs) },
          allowException: fieldGuard?.active !== true,
        });
        if (!compatible) {
          return reject(
            'frozen-connection-endpoint',
            `${neighborId} 是冻结端点，${pid} 的连接器端点不得改变（${sample(beforePairs.map((x) => `${x.direction}${x.stud}/${x.receptor}`))} → ${sample(afterPairs.map((x) => `${x.direction}${x.stud}/${x.receptor}`))}）`,
            { partId: pid }
          );
        }
      }
      if (locks?.has(neighborId) && isObj(baselineContext.byId.get(pid).snap)
        && baselineContext.byId.get(pid).snap.on === neighborId) {
        const bSnap = compactSnap(baselineContext.byId.get(pid).snap);
        const aSnap = compactSnap(part.snap);
        const fields = ['on', 'stud', 'receptor', 'under', 'along'];
        if (fields.some((k) => stableValueKey(bSnap?.[k]) !== stableValueKey(aSnap?.[k]))) {
          return reject('frozen-connection-endpoint', `${neighborId} 是冻结父件，${pid} 的 snap 锚点声明不得改变`, { partId: pid });
        }
      }
    }
    for (const other of model.parts) {
      if (!isObj(other) || other.id === pid || changedIds.includes(other.id) || other.snap?.on !== pid) continue;
      const bSnap = compactSnap(other.snap);
      const aSnap = compactSnap(candModel.parts[baselineContext.indexById.get(other.id)].snap);
      if (stableValueKey(bSnap) !== stableValueKey(aSnap)) {
        return reject('non-target-snap-changed', `非目标子件 ${other.id} 的 snap 声明被改动`, { partId: pid });
      }
    }
  }

  let report;
  try {
    report = validate(clone(candModel), catalog, STRICT_OPTS);
  } catch (e) {
    return reject('candidate-validation-failed', `候选全量校验异常：${e?.message || String(e)}`);
  }
  const newErrors = extras(report.errors, baselineReport.errors);
  if (!report.ok || newErrors.length) {
    const codes = (newErrors.length ? newErrors : report.errors || []).map((x) => x.code);
    return reject('new-structural-error', `候选引入结构错误：${sample([...new Set(codes)])}`);
  }
  const newWarnings = extras(report.warnings, baselineReport.warnings);
  if (newWarnings.length) {
    return reject('new-structural-warning', `候选引入结构/支撑/接缝告警：${sample([...new Set(newWarnings.map((x) => x.code))])}`);
  }
  const uncertain = extras(report.info, baselineReport.info).filter((x) => /unverified|uncertain|undecided/i.test(x.code || ''));
  if (uncertain.length) {
    return reject('unverified-motion', `候选运动/几何未核实：${sample([...new Set(uncertain.map((x) => x.code))])}`);
  }

  if (baselineContext.recompError) {
    return reject('baseline-recompute-failed', `基线装配重算失败，无法完成真实支撑回放：${baselineContext.recompError}`);
  }
  let candRecomp;
  try {
    candRecomp = recompute(clone(candModel), catalog);
  } catch (e) {
    return reject('candidate-recompute-failed', `候选装配重算失败：${e?.code || e?.message || String(e)}`);
  }
  const recompById = new Map((candRecomp.parts || []).filter((p) => isObj(p) && p.id).map((p) => [p.id, p]));
  for (const pid of changedIds) {
    const rp = recompById.get(pid);
    const cp = candModel.parts[baselineContext.indexById.get(pid)];
    const def = getDef(catalog, cp.part);
    if (!rp || !def) return reject('recompute-missing-target', `${pid} 在装配重放后缺失`, { partId: pid });
    let rBox;
    let rConn;
    try {
      rBox = boxesSignature(partBoxes(rp, def));
      rConn = connectorsSignature(partConnectors(rp, def));
    } catch (e) {
      return reject('recompute-candidate-geometry-failed', `${pid} 装配重放后几何无效：${e?.message || String(e)}`, { partId: pid });
    }
    if (rBox !== candGeometry.get(pid).boxes || rConn !== candGeometry.get(pid).conn
      || (rp.rot ?? 0) !== (cp.rot ?? 0) || (rp.up || '+y') !== (cp.up || '+y')) {
      return reject('recompute-target-drift', `${pid} 经真实装配重放后位姿/接口漂移`, { partId: pid });
    }
  }
  for (const [id, expected] of baselineContext.recompGeometry) {
    if (changedIds.includes(id)) continue;
    const rp = recompById.get(id);
    const def = rp && getDef(catalog, rp.part);
    if (!rp || !def) return reject('recompute-missing-non-target', `装配重放后非目标 ${id} 缺失`, { partId: id });
    let got;
    try {
      got = boxesSignature(partBoxes(rp, def));
    } catch (e) {
      return reject('recompute-non-target-failed', `非目标 ${id} 装配重放几何失败：${e?.message || String(e)}`, { partId: id });
    }
    if (got !== expected.boxes) return reject('recompute-non-target-drift', `非目标 ${id} 经装配重放后发生几何漂移`, { partId: id });
  }

  return {
    ok: true,
    changes,
    connections: buildConnectionSummary(model, candModel, catalog, changedIds),
    reasons: ['no-new-structural-issues', 'real-connectors-preserved', 'snap-indices-valid', 'recompute-stable'],
  };
}
