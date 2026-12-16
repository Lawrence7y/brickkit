/**
 * @fileoverview Phase 37 (A): 刚体组几何变换、连接器校验与位姿构造内部纯函数。
 *
 * 严格复用已有装配与连接原语（transformAssembly3D / rotateBetweenDirs / partConnectors /
 * connectorPairMatches / lockingClutchStats / snapPart / partBoxes / partsCollide），
 * 不做文件 I/O，不修改任何输入对象。
 */
import { transformAssembly3D, rotateBetweenDirs } from '../assembly/mounts.js';
import { partBoxes, quarterInteger } from '../collision/boxes.js';
import { partsCollide } from '../collision/sweep.js';
import {
  partConnectors,
  partsConnected,
  connectorPairMatches,
  lockingClutchStats,
  snapPart,
} from '../connectors/matching.js';
import {
  PLATE,
  ROTS,
  UPS,
  r6,
  partCenter,
  rotateLocalVec,
} from '../geom/transforms.js';

export const clone = (value) => JSON.parse(JSON.stringify(value));
export const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
export const finite = (v) => typeof v === 'number' && Number.isFinite(v);
export const r4 = (v) => Math.round(v * 1e4) / 1e4 || 0;
export const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function cleanId(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.length > 128) return null;
  if (s === '__proto__' || s === 'constructor' || s === 'prototype') return null;
  if (/[\u0000-\u001f\u007f]/.test(s)) return null;
  return s;
}

export function getDef(catalog, partNo) {
  if (typeof partNo !== 'string' || !partNo || !isObj(catalog?.parts)) return null;
  return Object.hasOwn(catalog.parts, partNo) ? catalog.parts[partNo] : null;
}

export function toMetric3(pt) {
  return [pt[0], pt[1] * PLATE, pt[2]];
}

export function distStuds(a, b) {
  return Math.hypot(a[0] - b[0], (a[1] - b[1]) * PLATE, a[2] - b[2]);
}

export function distMetric(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

const ORTHO_POSES = (() => {
  const list = [];
  for (const up of UPS) {
    for (const rot of ROTS) {
      list.push({
        rot,
        up,
        ux: rotateLocalVec(1, 0, 0, rot, up),
        uy: rotateLocalVec(0, 1, 0, rot, up),
        uz: rotateLocalVec(0, 0, 1, rot, up),
      });
    }
  }
  return list;
})();

function findExactOrthoPose(ux, uy, uz) {
  return ORTHO_POSES.find((p) =>
    Math.abs(p.ux[0] - ux[0]) < 1e-3 && Math.abs(p.ux[1] - ux[1]) < 1e-3 && Math.abs(p.ux[2] - ux[2]) < 1e-3
    && Math.abs(p.uy[0] - uy[0]) < 1e-3 && Math.abs(p.uy[1] - uy[1]) < 1e-3 && Math.abs(p.uy[2] - uy[2]) < 1e-3
    && Math.abs(p.uz[0] - uz[0]) < 1e-3 && Math.abs(p.uz[1] - uz[1]) < 1e-3 && Math.abs(p.uz[2] - uz[2]) < 1e-3
  ) || null;
}

export function boxesSignature(boxes) {
  return JSON.stringify(
    (boxes || [])
      .map((b) => [r4(b.x0), r4(b.x1), r4(b.y0), r4(b.y1), r4(b.z0), r4(b.z1)])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2] || a[3] - b[3] || a[4] - b[4] || a[5] - b[5])
  );
}

export function connectorsSignature(conn) {
  const normList = (list) => (list || [])
    .map((c) => [
      c.kind || '',
      c.dir || '',
      c.axis || '',
      r4(c.pos?.[0] ?? 0),
      r4(c.pos?.[1] ?? 0),
      r4(c.pos?.[2] ?? 0),
    ])
    .sort((a, b) => byString(a[0], b[0])
      || byString(a[1], b[1])
      || byString(a[2], b[2])
      || a[3] - b[3] || a[4] - b[4] || a[5] - b[5]);
  return JSON.stringify([normList(conn?.studs), normList(conn?.receptors)]);
}

export function collectModelBoxSignatures(parts, catalog) {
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

export function normalizeSnapRecord(snap) {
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

export function poseOf(part, override = null) {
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

export function applySnotDepth(snapped, targetSnot, up) {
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

export function validPlacedCoords(part, def) {
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(finite)) return false;
  const up = part.up || '+y';
  if ((up === '+y' || up === '-y') && !def?.offGrid && !part.snot) {
    return Number.isInteger(part.at[0]) && Number.isInteger(part.at[2]) && quarterInteger(part.at[1]);
  }
  return true;
}

export function isStudKind(c) {
  return Boolean(c && (c.kind === 'top' || c.kind === 'side'));
}

export function isCenterTubeReceptor(c) {
  return Boolean(c && c.kind === 'antistud' && c.i === -1 && c.k === -1);
}

/**
 * 枚举 parent 与 child 在当前位姿下所有满足 connectorPairMatches 且经 snapPart 可精确复现
 * childBoxesSig 的 (stud, receptor) 组合；非中心管优先、索引升序。
 */
export function resolveMatchingSnapPairs(child, childDef, childBoxesSig, parent, parentDef, { under = false, along } = {}) {
  const pConn = partConnectors(parent, parentDef);
  const cConn = partConnectors(child, childDef);
  const cRot = child.rot ?? 0;
  const cUp = child.up || '+y';
  const hasAlong = along !== undefined;
  const alongOpt = hasAlong ? { along } : {};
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
          parentDef,
          pAnchor.index,
          {
            id: child.id,
            part: child.part,
            rot: cRot,
            up: cUp,
            ...(child.connectorFrame ? { connectorFrame: child.connectorFrame } : {}),
          },
          childDef,
          cAnchor.index,
          { under, ...alongOpt }
        );
      } catch {
        continue;
      }
      if (Number.isInteger(child.snot) && child.snot !== 0) {
        snapped = applySnotDepth(snapped, child.snot, cUp);
      }
      let snappedBoxesSig;
      try {
        snappedBoxesSig = boxesSignature(partBoxes({ ...child, ...snapped }, childDef));
      } catch {
        continue;
      }
      if (snappedBoxesSig !== childBoxesSig) continue;
      const isCenterTube = under ? isCenterTubeReceptor(pAnchor) : isCenterTubeReceptor(cAnchor);
      matches.push({
        stud: pAnchor.index,
        receptor: cAnchor.index,
        under,
        dir: pAnchor.dir,
        isCenterTube,
      });
    }
  }

  matches.sort((a, b) => Number(a.isCenterTube) - Number(b.isCenterTube)
    || a.stud - b.stud
    || a.receptor - b.receptor);
  return matches;
}

/** 仅在 memberIds 诱导子图上验证刚性凸点↔底孔连通性（绝不借助外部零件绕行）。 */
export function isRigidClutchConnected(memberIds, connById) {
  if (!Array.isArray(memberIds) || memberIds.length < 2) return false;
  const adj = new Map(memberIds.map((id) => [id, []]));
  for (let i = 0; i < memberIds.length; i++) {
    const a = memberIds[i];
    const ca = connById.get(a);
    if (!ca) return false;
    for (let j = i + 1; j < memberIds.length; j++) {
      const b = memberIds[j];
      const cb = connById.get(b);
      if (!cb) return false;
      if (lockingClutchStats(ca, cb).antistudPairs > 0) {
        adj.get(a).push(b);
        adj.get(b).push(a);
      }
    }
  }
  const seen = new Set([memberIds[0]]);
  const queue = [memberIds[0]];
  while (queue.length) {
    const cur = queue.pop();
    for (const nxt of adj.get(cur) || []) {
      if (!seen.has(nxt)) {
        seen.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return seen.size === memberIds.length;
}

/** 记录组内基线全部配对的连接器索引及刚性对数，用于变换后逐项证明内部关系不变。 */
export function collectInternalConnectorRelations(memberIds, connById) {
  const pairs = [];
  for (let i = 0; i < memberIds.length; i++) {
    const aId = memberIds[i];
    const ca = connById.get(aId);
    for (let j = i + 1; j < memberIds.length; j++) {
      const bId = memberIds[j];
      const cb = connById.get(bId);
      const ab = [];
      const ba = [];
      for (const s of ca.studs || []) {
        for (const r of cb.receptors || []) {
          if (connectorPairMatches(s, r)) ab.push([s.index, r.index]);
        }
      }
      for (const s of cb.studs || []) {
        for (const r of ca.receptors || []) {
          if (connectorPairMatches(s, r)) ba.push([s.index, r.index]);
        }
      }
      if (ab.length || ba.length) {
        const stats = lockingClutchStats(ca, cb);
        pairs.push({ aId, bId, ab, ba, antistudPairs: stats.antistudPairs, lockingClutches: stats.lockingClutches });
      }
    }
  }
  return pairs;
}

export function verifyInternalConnectorRelations(baselineInternal, memberIds, connById) {
  for (const rel of baselineInternal) {
    const ca = connById.get(rel.aId);
    const cb = connById.get(rel.bId);
    if (!ca || !cb) return `internal-connector-missing:${rel.aId}<->${rel.bId}`;
    for (const [si, ri] of rel.ab) {
      const s = ca.studs?.[si];
      const r = cb.receptors?.[ri];
      if (!s || !r || !connectorPairMatches(s, r)) {
        return `internal-connector-broken:${rel.aId}#${si}->${rel.bId}#${ri}`;
      }
    }
    for (const [si, ri] of rel.ba) {
      const s = cb.studs?.[si];
      const r = ca.receptors?.[ri];
      if (!s || !r || !connectorPairMatches(s, r)) {
        return `internal-connector-broken:${rel.bId}#${si}->${rel.aId}#${ri}`;
      }
    }
    const stats = lockingClutchStats(ca, cb);
    if (stats.antistudPairs < rel.antistudPairs || stats.lockingClutches < rel.lockingClutches) {
      return `internal-clutch-degraded:${rel.aId}<->${rel.bId}`;
    }
  }
  if (!isRigidClutchConnected(memberIds, connById)) {
    return 'internal-rigid-disconnected';
  }
  return null;
}

/**
 * 刚体组 3D 正交变换（绕真实附着法向四分之一圈旋转 + 平移到同父件有效连接点）：
 *   · under=false 复用 transformAssembly3D，随后按原 snot 深度无损回写 at/snot；
 *   · under=true 复用 rotateBetweenDirs 执行完全相同的米制刚体变换；
 *   · 对全体成员做米制位置、三轴正交基与成对距离刚性校核，杜绝漂移或变形。
 */
export function transformRigidGroup({
  members,
  parent,
  parentDef,
  parentConn,
  studIndex,
  anchorId,
  anchorReceptor,
  rotDeg,
  under = false,
}) {
  if (!ROTS.includes(rotDeg)) return null;
  const pConn = parentConn || partConnectors(parent, parentDef);
  const pAnchor = under ? pConn.receptors?.[studIndex] : pConn.studs?.[studIndex];
  if (!pAnchor || !UPS.includes(pAnchor.dir)) return null;

  const anchorEntry = members.find((m) => m.p.id === anchorId);
  if (!anchorEntry) return null;
  const aConn = anchorEntry.conn || partConnectors(anchorEntry.p, anchorEntry.def);
  const aAnchor = under ? aConn.studs?.[anchorReceptor] : aConn.receptors?.[anchorReceptor];
  if (!aAnchor || !UPS.includes(aAnchor.dir)) return null;

  // 严格限制为同法向附着（绕真实附着法向旋转，不擅自跨面翻转）。
  const d1 = aAnchor.dir;
  const d2 = pAnchor.dir;
  if (d1 !== d2) return null;
  if (under) {
    if (!isStudKind(aAnchor) || pAnchor.kind !== 'antistud') return null;
  } else {
    if (!isStudKind(pAnchor) || aAnchor.kind !== 'antistud') return null;
  }

  const R0 = toMetric3(aAnchor.pos);
  const S = toMetric3(pAnchor.pos);
  const origById = new Map(members.map((m) => [m.p.id, m]));

  let placedRaw;
  if (!under) {
    placedRaw = transformAssembly3D(
      members.map((m) => ({ p: m.p, def: m.def })),
      parent,
      parentDef,
      studIndex,
      anchorId,
      anchorReceptor,
      rotDeg
    );
    if (!placedRaw || placedRaw.length !== members.length) return null;
  } else {
    placedRaw = [];
    for (const { p, def } of members) {
      const C = toMetric3(partCenter(p, def));
      const rel = [C[0] - R0[0], C[1] - R0[1], C[2] - R0[2]];
      const rotRel = rotateBetweenDirs(rel[0], rel[1], rel[2], d1, d2, rotDeg);
      const C2 = [S[0] + rotRel[0], S[1] + rotRel[1], S[2] + rotRel[2]];
      const c2 = [r6(C2[0]), r6(C2[1] / PLATE), r6(C2[2])];

      const pRot = p.rot || 0;
      const pUp = p.up || '+y';
      const ux0 = rotateLocalVec(1, 0, 0, pRot, pUp);
      const uy0 = rotateLocalVec(0, 1, 0, pRot, pUp);
      const uz0 = rotateLocalVec(0, 0, 1, pRot, pUp);
      const ux = rotateBetweenDirs(ux0[0], ux0[1], ux0[2], d1, d2, rotDeg);
      const uy = rotateBetweenDirs(uy0[0], uy0[1], uy0[2], d1, d2, rotDeg);
      const uz = rotateBetweenDirs(uz0[0], uz0[1], uz0[2], d1, d2, rotDeg);
      const pose = findExactOrthoPose(ux, uy, uz);
      if (!pose) return null;

      const snot = Number.isInteger(p.snot) ? p.snot : 0;
      const off = partCenter({ at: [0, 0, 0], rot: pose.rot, up: pose.up, snot }, def);
      const at = [r6(c2[0] - off[0]), r6(c2[1] - off[1]), r6(c2[2] - off[2])];
      const cand = { ...p, at, rot: pose.rot, up: pose.up, ...(p.snot !== undefined ? { snot } : {}) };
      if (p.snot === undefined) delete cand.snot;
      placedRaw.push(cand);
    }
  }

  // 统一回写各成员原 snot 深度（保持精确的 3D partCenter 不变），并校验坐标与刚体不变性。
  const placed = [];
  const placedCentersMetric = [];
  const origCentersMetric = [];

  for (const candRaw of placedRaw) {
    const origEntry = origById.get(candRaw.id);
    if (!origEntry) return null;
    const { p: orig, def } = origEntry;
    const c2 = partCenter(candRaw, def);
    const targetSnot = Number.isInteger(orig.snot) ? orig.snot : 0;
    const cand = { ...candRaw };
    if (orig.snot !== undefined) {
      const off = partCenter({ at: [0, 0, 0], rot: cand.rot, up: cand.up, snot: targetSnot }, def);
      cand.snot = targetSnot;
      cand.at = [r6(c2[0] - off[0]), r6(c2[1] - off[1]), r6(c2[2] - off[2])];
    } else {
      delete cand.snot;
      const off = partCenter({ at: [0, 0, 0], rot: cand.rot, up: cand.up, snot: 0 }, def);
      cand.at = [r6(c2[0] - off[0]), r6(c2[1] - off[1]), r6(c2[2] - off[2])];
    }

    if (!validPlacedCoords(cand, def)) return null;

    // 校验该成员严格满足同一米制正交变换（中心 + 三轴）。
    const C0 = toMetric3(partCenter(orig, def));
    const C1 = toMetric3(partCenter(cand, def));
    const rel = [C0[0] - R0[0], C0[1] - R0[1], C0[2] - R0[2]];
    const expRel = rotateBetweenDirs(rel[0], rel[1], rel[2], d1, d2, rotDeg);
    const expC1 = [S[0] + expRel[0], S[1] + expRel[1], S[2] + expRel[2]];
    if (distMetric(C1, expC1) > 1e-3) return null;

    const pRot0 = orig.rot || 0;
    const pUp0 = orig.up || '+y';
    const pRot1 = cand.rot || 0;
    const pUp1 = cand.up || '+y';
    for (const basis of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
      const v0 = rotateLocalVec(basis[0], basis[1], basis[2], pRot0, pUp0);
      const expV1 = rotateBetweenDirs(v0[0], v0[1], v0[2], d1, d2, rotDeg);
      const v1 = rotateLocalVec(basis[0], basis[1], basis[2], pRot1, pUp1);
      if (Math.abs(v1[0] - expV1[0]) > 1e-3 || Math.abs(v1[1] - expV1[1]) > 1e-3 || Math.abs(v1[2] - expV1[2]) > 1e-3) {
        return null;
      }
    }

    origCentersMetric.push(C0);
    placedCentersMetric.push(C1);
    placed.push(cand);
  }

  // 成对米制距离严格不变。
  for (let i = 0; i < placed.length; i++) {
    for (let j = i + 1; j < placed.length; j++) {
      const d0 = distMetric(origCentersMetric[i], origCentersMetric[j]);
      const d1m = distMetric(placedCentersMetric[i], placedCentersMetric[j]);
      if (Math.abs(d0 - d1m) > 1e-3) return null;
    }
  }

  // 验证锚点处的具体 (studIndex, anchorReceptor) 确实物理扣合。
  const candAnchor = placed.find((p) => p.id === anchorId);
  if (!candAnchor) return null;
  let candAnchorConn;
  try {
    candAnchorConn = partConnectors(candAnchor, anchorEntry.def);
  } catch {
    return null;
  }
  const candAnchorEnd = under ? candAnchorConn.studs?.[anchorReceptor] : candAnchorConn.receptors?.[anchorReceptor];
  if (!candAnchorEnd) return null;
  const anchorOk = under
    ? connectorPairMatches(candAnchorEnd, pAnchor)
    : connectorPairMatches(pAnchor, candAnchorEnd);
  if (!anchorOk) return null;
  if (!partsConnected(parent, parentDef, candAnchor, anchorEntry.def, pConn, candAnchorConn)) return null;

  return placed;
}

export function groupMetricCentroid(parts, defById) {
  let sx = 0;
  let sy = 0;
  let sz = 0;
  let n = 0;
  for (const p of parts) {
    const def = defById.get(p.id);
    if (!def) continue;
    const c = toMetric3(partCenter(p, def));
    sx += c[0];
    sy += c[1];
    sz += c[2];
    n += 1;
  }
  return n > 0 ? [sx / n, sy / n, sz / n] : [0, 0, 0];
}

/**
 * 组整体视觉/物理几何签名（按 [part, color, boxesSig, connSig] 多重集排序）：
 * 过滤同几何仅换连接器索引的伪唯一变体，以及同件同色对称旋转的空操作。
 */
export function groupVisualSignature(placedParts, boxesSigById, connSigById) {
  return JSON.stringify(
    placedParts
      .map((p) => [
        String(p.part),
        p.color ?? null,
        boxesSigById.get(p.id) || '',
        connSigById.get(p.id) || '',
      ])
      .sort((a, b) => byString(a[0], b[0])
        || byString(String(a[1]), String(b[1]))
        || byString(a[2], b[2])
        || byString(a[3], b[3]))
  );
}

/** 检查组内任意两件之间是否发生意外内部穿模。 */
export function checkInternalSelfCollision(placedParts, defById, boxesById, connById, pairDeclared) {
  for (let i = 0; i < placedParts.length; i++) {
    const a = placedParts[i];
    const defA = defById.get(a.id);
    const boxA = boxesById.get(a.id);
    const connA = connById.get(a.id);
    for (let j = i + 1; j < placedParts.length; j++) {
      const b = placedParts[j];
      const defB = defById.get(b.id);
      const boxB = boxesById.get(b.id);
      const connB = connById.get(b.id);
      const hit = partsCollide(a, defA, boxA, b, defB, boxB, { connA, connB });
      if (hit && !pairDeclared(a.id, b.id)) {
        return `${a.id}<->${b.id}@[${hit.join(',')}]`;
      }
    }
  }
  return null;
}

/**
 * 核验成员与外部件在当前位姿下的全部真实连接器接触：
 *   · rigidPairs：严格满足 connectorPairMatches(stud, antistud) + 同法向 + snapPart 盒几何精确复现的刚性对；
 *     遵循 BrickKit snap/anchor 索引口径：under=false 时 stud 为 outside 凸点、receptor 为 member 底孔；
 *     under=true（member 提供凸点）时 stud 为 outside 底孔、receptor 为 member 凸点；
 *   · looseRigidPairs：仅落在容差内但无法经 snapPart 精确复现几何的松散/漂移接触（绝不计为刚性）；
 *   · nonRigidPairs：bar↔clip、pin↔hole/axle、ball↔socket、rim↔tyre、minifig 等非刚性接触。
 */
export function collectExactRigidConnectorPairs(member, memberDef, memberBoxesSig, memberConn, outside, outsideDef, outsideConn) {
  const connected = partsConnected(member, memberDef, outside, outsideDef, memberConn, outsideConn);
  const clutch = lockingClutchStats(memberConn, outsideConn);
  const rigidPairs = [];
  const looseRigidPairs = [];
  const nonRigidPairs = [];

  const cRot = member.rot ?? 0;
  const cUp = member.up || '+y';
  const childSpec = {
    id: member.id,
    part: member.part,
    rot: cRot,
    up: cUp,
    ...(member.connectorFrame ? { connectorFrame: member.connectorFrame } : {}),
  };

  const verifyExactSnap = (parentIdx, childIdx, under) => {
    try {
      let snapped = snapPart(outside, outsideDef, parentIdx, childSpec, memberDef, childIdx, { under });
      if (Number.isInteger(member.snot) && member.snot !== 0) {
        snapped = applySnotDepth(snapped, member.snot, cUp);
      }
      return boxesSignature(partBoxes({ ...member, ...snapped }, memberDef)) === memberBoxesSig;
    } catch {
      return false;
    }
  };

  for (const s of outsideConn?.studs || []) {
    for (const r of memberConn?.receptors || []) {
      if (!connectorPairMatches(s, r)) continue;
      if (isStudKind(s) && r.kind === 'antistud' && UPS.includes(s.dir) && s.dir === r.dir) {
        if (verifyExactSnap(s.index, r.index, false)) {
          rigidPairs.push({
            stud: s.index,
            receptor: r.index,
            under: false,
            dir: s.dir,
            pos: s.pos,
            isCenterTube: isCenterTubeReceptor(r),
          });
        } else {
          looseRigidPairs.push({ stud: s.index, receptor: r.index, under: false, dir: s.dir, pos: s.pos });
        }
      } else {
        nonRigidPairs.push({ kind: `${s.kind}->${r.kind}`, stud: s.index, receptor: r.index, under: false });
      }
    }
  }

  for (const s of memberConn?.studs || []) {
    for (const r of outsideConn?.receptors || []) {
      if (!connectorPairMatches(s, r)) continue;
      if (isStudKind(s) && r.kind === 'antistud' && UPS.includes(s.dir) && s.dir === r.dir) {
        if (verifyExactSnap(r.index, s.index, true)) {
          rigidPairs.push({
            stud: r.index,
            receptor: s.index,
            under: true,
            dir: r.dir,
            pos: r.pos,
            isCenterTube: isCenterTubeReceptor(r),
          });
        } else {
          looseRigidPairs.push({ stud: r.index, receptor: s.index, under: true, dir: r.dir, pos: r.pos });
        }
      } else {
        nonRigidPairs.push({ kind: `${s.kind}->${r.kind}`, stud: r.index, receptor: s.index, under: true });
      }
    }
  }

  if (connected && rigidPairs.length === 0 && looseRigidPairs.length === 0 && nonRigidPairs.length === 0) {
    nonRigidPairs.push({ kind: 'non-stud-connection', stud: -1, receptor: -1, under: false });
  }

  rigidPairs.sort((a, b) => Number(a.under) - Number(b.under) || a.stud - b.stud || a.receptor - b.receptor);
  looseRigidPairs.sort((a, b) => Number(a.under) - Number(b.under) || a.stud - b.stud || a.receptor - b.receptor);
  return { connected, clutch, rigidPairs, looseRigidPairs, nonRigidPairs };
}

/** 将已验证的边界刚性连接对格式化为确定性的 `{ stud, receptor, under? }[]`。 */
export function formatBoundaryPairIndices(rigidPairs) {
  const seen = new Set();
  const out = [];
  for (const p of rigidPairs || []) {
    const under = p.under === true;
    const key = `${under ? 1 : 0}:${p.stud}:${p.receptor}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(under ? { stud: p.stud, receptor: p.receptor, under: true } : { stud: p.stud, receptor: p.receptor });
  }
  out.sort((a, b) => Number(Boolean(a.under)) - Number(Boolean(b.under))
    || a.stud - b.stud
    || a.receptor - b.receptor);
  return out;
}

/** 检查成员诱导子图内是否存在已啮合的非刚性连接（bar-clip、pin-hole/axle、ball-socket、rim-tyre、minifig）。 */
export function findInternalNonRigidJoint(memberIds, memberById, defById, connById) {
  for (let i = 0; i < memberIds.length; i++) {
    const aId = memberIds[i];
    const a = memberById.get(aId);
    const defA = defById.get(aId);
    const ca = connById.get(aId);
    if (!a || !defA || !ca) continue;
    for (let j = i + 1; j < memberIds.length; j++) {
      const bId = memberIds[j];
      const b = memberById.get(bId);
      const defB = defById.get(bId);
      const cb = connById.get(bId);
      if (!b || !defB || !cb) continue;

      for (const s of ca.studs || []) {
        for (const r of cb.receptors || []) {
          if (!connectorPairMatches(s, r)) continue;
          if (!(isStudKind(s) && r.kind === 'antistud' && UPS.includes(s.dir) && s.dir === r.dir)) {
            return { aId, bId, kind: `${s.kind}->${r.kind}` };
          }
        }
      }
      for (const s of cb.studs || []) {
        for (const r of ca.receptors || []) {
          if (!connectorPairMatches(s, r)) continue;
          if (!(isStudKind(s) && r.kind === 'antistud' && UPS.includes(s.dir) && s.dir === r.dir)) {
            return { aId, bId, kind: `${s.kind}->${r.kind}` };
          }
        }
      }
      if (partsConnected(a, defA, b, defB, ca, cb) && lockingClutchStats(ca, cb).antistudPairs === 0) {
        return { aId, bId, kind: 'non-stud-connection' };
      }
    }
  }
  return null;
}

/**
 * 在成员诱导子图上验证精确刚性连通性（仅计入经 snapPart 精确复现的 stud↔antistud 边，
 * 排除松散漂移啮合），并可额外核验指定子集合（如 seed 与 added）之间存在真实刚性跨接边。
 */
export function checkExactRigidInternalConnectivity(memberIds, memberById, defById, boxesSigById, connById, crossCutSet = null) {
  if (!Array.isArray(memberIds) || memberIds.length < 2) {
    return { connected: false, crossCutRigid: false, loosePairs: [] };
  }
  const adj = new Map(memberIds.map((id) => [id, []]));
  const loosePairs = [];
  let crossCutRigid = !crossCutSet || crossCutSet.size === 0 || crossCutSet.size === memberIds.length;

  for (let i = 0; i < memberIds.length; i++) {
    const aId = memberIds[i];
    const a = memberById.get(aId);
    const defA = defById.get(aId);
    const boxSigA = boxesSigById.get(aId);
    const ca = connById.get(aId);
    if (!a || !defA || !boxSigA || !ca) {
      return { connected: false, crossCutRigid: false, loosePairs };
    }
    for (let j = i + 1; j < memberIds.length; j++) {
      const bId = memberIds[j];
      const b = memberById.get(bId);
      const defB = defById.get(bId);
      const cb = connById.get(bId);
      if (!b || !defB || !cb) continue;
      const res = collectExactRigidConnectorPairs(a, defA, boxSigA, ca, b, defB, cb);
      if (res.looseRigidPairs.length > 0) {
        loosePairs.push(`${aId}<->${bId}`);
      }
      if (res.rigidPairs.length > 0) {
        adj.get(aId).push(bId);
        adj.get(bId).push(aId);
        if (crossCutSet && crossCutSet.has(aId) !== crossCutSet.has(bId)) {
          crossCutRigid = true;
        }
      }
    }
  }

  const seen = new Set([memberIds[0]]);
  const queue = [memberIds[0]];
  while (queue.length) {
    const cur = queue.pop();
    for (const nxt of adj.get(cur) || []) {
      if (!seen.has(nxt)) {
        seen.add(nxt);
        queue.push(nxt);
      }
    }
  }
  return {
    connected: seen.size === memberIds.length,
    crossCutRigid,
    loosePairs,
  };
}

/**
 * 同步校验候选位姿对全部基线外部接触的完整刚性重配对，并拒绝任何非刚性、松散、弱化或丢失的外部支撑，
 * 同时防止对非基线外部件产生新的非刚性/松散接触或搭挂到受保护机构件。
 */
export function verifyBoundaryRematch({
  baseExternalContacts,
  candMemberById,
  defById,
  candBoxesSigById,
  candConnById,
  externalParts,
  extById,
  extDefById,
  extConnById,
  forbiddenNewContactIds = null,
}) {
  const basePairKeys = new Set();
  const boundaryPairs = [];

  for (const contact of baseExternalContacts) {
    const { memberId, outsideId, beforePairs, beforeNonCenterCount, beforeLockingClutches, beforeModes } = contact;
    basePairKeys.add(`${memberId}\u0000${outsideId}`);
    const m = candMemberById.get(memberId);
    const e = extById.get(outsideId);
    const defM = defById.get(memberId);
    const defE = extDefById.get(outsideId);
    const mBoxSig = candBoxesSigById.get(memberId);
    const connM = candConnById.get(memberId);
    const connE = extConnById.get(outsideId);
    if (!m || !e || !defM || !defE || !mBoxSig || !connM || !connE) {
      return {
        ok: false,
        code: 'lost-external-support',
        reason: `lost-external-support:原外部支撑 ${memberId}<->${outsideId} 缺失几何或连接器信息`,
      };
    }

    const afterRes = collectExactRigidConnectorPairs(m, defM, mBoxSig, connM, e, defE, connE);
    if (afterRes.nonRigidPairs.length > 0) {
      return {
        ok: false,
        code: 'nonrigid-external-joint',
        reason: `nonrigid-external-joint:边界接触 ${memberId}<->${outsideId} 出现非刚性接口（${afterRes.nonRigidPairs[0].kind}）`,
      };
    }
    if (afterRes.looseRigidPairs.length > 0) {
      return {
        ok: false,
        code: 'loose-external-engagement',
        reason: `loose-external-engagement:边界接触 ${memberId}<->${outsideId} 存在未精确扣合的松散凸点啮合，禁止计为刚性支撑`,
      };
    }
    if (!afterRes.connected || afterRes.rigidPairs.length === 0) {
      return {
        ok: false,
        code: 'lost-external-support',
        reason: `lost-external-support:原外部支撑不再刚性扣合（${memberId}<->${outsideId}）`,
      };
    }

    const afterModes = new Set(afterRes.rigidPairs.map((p) => `${p.under ? 1 : 0}:${p.dir}`));
    for (const mode of beforeModes) {
      if (!afterModes.has(mode)) {
        return {
          ok: false,
          code: 'boundary-interface-polarity-changed',
          reason: `boundary-interface-polarity-changed:边界支撑 ${memberId}<->${outsideId} 丢失原附着极性/法向（${mode}）`,
        };
      }
    }

    const afterNonCenterCount = afterRes.rigidPairs.filter((p) => !p.isCenterTube).length;
    if (afterRes.rigidPairs.length < beforePairs.length
      || afterNonCenterCount < beforeNonCenterCount
      || afterRes.clutch.lockingClutches < beforeLockingClutches) {
      return {
        ok: false,
        code: 'weakened-external-contact',
        reason: `weakened-external-contact:外部支撑 ${memberId}<->${outsideId} 扣合强度弱化（${beforePairs.length}→${afterRes.rigidPairs.length} 对，常规底孔 ${beforeNonCenterCount}→${afterNonCenterCount}）`,
      };
    }

    boundaryPairs.push({
      memberId,
      outsideId,
      before: formatBoundaryPairIndices(beforePairs),
      after: formatBoundaryPairIndices(afterRes.rigidPairs),
    });
  }

  // 检查全部非基线外部件：禁止新增非刚性搭挂、松散漂移啮合或搭挂到受保护机构/斜装件。
  for (const [memberId, m] of candMemberById) {
    const defM = defById.get(memberId);
    const mBoxSig = candBoxesSigById.get(memberId);
    const connM = candConnById.get(memberId);
    if (!defM || !mBoxSig || !connM) continue;
    for (const e of externalParts) {
      if (basePairKeys.has(`${memberId}\u0000${e.id}`)) continue;
      const defE = extDefById.get(e.id);
      const connE = extConnById.get(e.id);
      if (!defE || !connE) continue;
      if (!partsConnected(m, defM, e, defE, connM, connE)) continue;
      const res = collectExactRigidConnectorPairs(m, defM, mBoxSig, connM, e, defE, connE);
      if (res.nonRigidPairs.length > 0) {
        return {
          ok: false,
          code: 'new-nonrigid-external-joint',
          reason: `new-nonrigid-external-joint:变换后成员 ${memberId} 与外部件 ${e.id} 产生非刚性搭挂（${res.nonRigidPairs[0].kind}）`,
        };
      }
      if (res.looseRigidPairs.length > 0) {
        return {
          ok: false,
          code: 'loose-external-engagement',
          reason: `loose-external-engagement:变换后成员 ${memberId} 与外部件 ${e.id} 产生松散漂移凸点啮合`,
        };
      }
      if ((res.connected || res.rigidPairs.length > 0) && forbiddenNewContactIds?.has(e.id)) {
        return {
          ok: false,
          code: 'new-contact-with-protected-mechanism',
          reason: `new-contact-with-protected-mechanism:变换后成员 ${memberId} 与受保护机构/斜装件 ${e.id} 发生新接触`,
        };
      }
    }
  }

  boundaryPairs.sort((a, b) => byString(a.memberId, b.memberId) || byString(a.outsideId, b.outsideId));
  return { ok: true, boundaryPairs };
}
