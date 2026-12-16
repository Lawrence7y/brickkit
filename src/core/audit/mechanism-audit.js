/**
 * @fileoverview 机构运动几何与扫掠核对：转轴共轴/共线、刚性锁死冲突、多刚体分组连通及行程扫掠碰撞。
 */
import {
  MECH_AXIS_TOL,
  AXIS_VEC,
  mechCandidates,
  matchMechAxis,
  sweepCollision,
  sweepGroupCollision,
} from '../collision/sweep.js';
import { connectorPairMatches } from '../connectors/matching.js';
import { axisForPart, validGroupAxes } from '../group-axes.js';

const vec3 = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

const validGroups = (m) => {
  if (!Array.isArray(m.groups) || !m.groups.length) return null;
  const ok = m.groups.every((g) => Array.isArray(g) && g.length && g.every((x) => typeof x === 'string'));
  return ok ? m.groups : null;
};

/**
 * 对声明的可开合机构（hinge / slide / removable）执行转轴、过约束、锁死与行程扫掠核对。
 */
export function auditMechanismGeometry({
  mechanisms,
  good,
  byId,
  boxesMap,
  connMap,
  adj,
  rigidAdj,
  rigidPair,
  cat,
  opts,
  E,
  W,
}) {
  if (!mechanisms?.length) return;
  const defOf = (p) => cat.parts[p.part];
  const connOf = (id) => connMap.get(id);

  for (const m of mechanisms) {
    const tag = m.id || '(无 id)';
    const mine = (m.parts || []).filter((id) => byId.has(id) && boxesMap.has(id));
    if (!mine.length) continue;
    const movingSet = new Set(mine);
    const movingParts = mine.map((id) => byId.get(id));
    const fixedParts = good.filter(({ p }) => !movingSet.has(p.id)).map(({ p }) => p);

    const groupSets = validGroups(m);
    if (!validGroupAxes(m)) {
      E('mech-axis', `${tag}：groupAxes 需要与合页 groups 逐一对应，每组必须有有效支点和非零轴向`, mine);
      continue;
    }
    const scoreAxis = c => {
      const { pivot, axis } = axisForPart(m, c.moving);
      return { c, e: matchMechAxis(pivot, axis, c) };
    };
    if (groupSets) {
      const hingeAxisDeclared = m.type === 'hinge' && vec3(m.pivot) && vec3(m.axis) && m.axis.some((v) => Math.abs(v) > 1e-9);
      groupSets.forEach((ids, gi) => {
        const gset = new Set(ids);
        const inner = new Set([ids[0]]);
        const q = [ids[0]];
        while (q.length) {
          const cur = q.pop();
          for (const n of rigidAdj.get(cur) || []) if (gset.has(n) && !inner.has(n)) { inner.add(n); q.push(n); }
        }
        const loose = ids.filter((id) => !inner.has(id));
        if (loose.length) {
          W('mech-rigid', `${tag}：groups[${gi}] 内 ${loose.join(', ')} 与该组主体不连通，却会被同一次开合一起带走`, ids);
        }
        if (!hingeAxisDeclared) return;
        const gm = ids.map((id) => byId.get(id)).filter(Boolean);
        const own = mechCandidates(gm, fixedParts, defOf, connOf)
          .map(scoreAxis)
          .filter(({ e }) => e.parallel && e.dist <= MECH_AXIS_TOL);
        if (!own.length) {
          E('mech-axis', `${tag}：groups[${gi}]（${ids.join(', ')}）没有落在声明转轴上的真实铰接——这一组只是被滑块带着绕空气转`, ids);
        }
      });
    }

    if (m.type === 'hinge' || m.type === 'slide') {
      const locked = [];
      for (const id of mine) {
        const a = byId.get(id);
        for (const { p: other } of good) {
          if (movingSet.has(other.id)) continue;
          if (rigidPair(a, defOf(a), other, defOf(other))) locked.push(`${id}↔${other.id}`);
        }
      }
      if (locked.length) {
        E('mech-locked', `${tag}：${locked.length} 处刚性扣合仍把运动件固定在静件上——${locked.slice(0, 4).join('、')}；打开前必须先拔开这些扣合，不能当成合页`, m.parts || []);
      }
    }

    if (m.type === 'hinge' && vec3(m.pivot) && vec3(m.axis) && m.axis.some((v) => Math.abs(v) > 1e-9)) {
      const cands = mechCandidates(movingParts, fixedParts, defOf, connOf);
      const scored = cands.map(scoreAxis);
      const matched = scored.filter(({ e }) => e.parallel && e.dist <= MECH_AXIS_TOL);
      if (!matched.length) {
        const near = scored.slice().sort((x, y) => x.e.dist - y.e.dist)[0];
        const hint = near
          ? `最接近的真实铰接在 ${near.c.moving}↔${near.c.fixed || '(目录基座)'}（${near.c.source === 'connector' ? near.c.kinds : 'catalog hinge'}，${near.c.axis ? `轴 ${near.c.axis}` : '球铰中心'}），偏离 ${near.e.dist.toFixed(2)} 格${near.e.parallel ? '' : '且轴向不平行'}`
          : '这些零件之间没有任何真实铰接连接器（bar↔clip / pin↔hole / pin↔axle / ball↔socket）';
        E('mech-axis', `${tag}：转轴没有落在真实铰接上——${hint}`, m.parts || []);
      }

      const connectorCands = cands.filter((c) => c.source === 'connector');
      const offAxis = connectorCands
        .map(scoreAxis)
        .filter(({ e }) => !(e.parallel && e.dist <= MECH_AXIS_TOL));
      if (connectorCands.length && offAxis.length) {
        const detail = offAxis.slice(0, 3)
          .map(({ c, e }) => `${c.moving}↔${c.fixed}（${c.kinds}，偏 ${e.dist.toFixed(2)} 格${e.parallel ? '' : ' 且不平行'}）`)
          .join('；');
        E('mech-axis', `${tag}：${offAxis.length} 处轴类接口不在声明转轴上——${detail}${offAxis.length > 3 ? ' 等' : ''}。多个轴承必须共轴，只命中一个不足以证明能转`, m.parts || []);
      }

      if (!groupSets && movingParts.length > 1) {
        const inner = new Set();
        const q = [movingParts[0].id]; inner.add(movingParts[0].id);
        while (q.length) {
          const cur = q.pop();
          for (const n of adj.get(cur) || []) if (movingSet.has(n) && !inner.has(n)) { inner.add(n); q.push(n); }
        }
        const loose = movingParts.filter((p) => !inner.has(p.id)).map((p) => p.id);
        if (loose.length) {
          W('mech-rigid', `${tag}：运动零件不是一个整体——${loose.join(', ')} 与主体不连通，却会被同一转轴一起带着转`, m.parts || []);
        }
      }

      if (connectorCands.length >= 2) {
        const off = connectorCands.map(scoreAxis);
        const bad = off.filter(({ e }) => !(e.parallel && e.dist <= MECH_AXIS_TOL));
        const scope = groupSets
          ? groupSets.map((g, gi) => ({ gi, ids: new Set(g) }))
          : [{ gi: null, ids: new Set(mine) }];
        for (const s of scope) {
          const own = off.filter(({ c }) => s.ids.has(c.moving));
          const ownBad = bad.filter(({ c }) => s.ids.has(c.moving));
          if (own.length < 2 || !ownBad.length) continue;
          const where = s.gi === null ? '' : `groups[${s.gi}] 的 `;
          const detail = ownBad.slice(0, 4)
            .map(({ c, e }) => `${c.moving}↔${c.fixed}（${c.kinds}，${c.axis ? `轴 ${c.axis}` : '球铰中心'}，离线 ${e.dist.toFixed(2)} 格${e.parallel ? '' : ' 且不平行'}）`)
            .join('；');
          E('hinge-overconstrained', `${tag}：${where}${own.length} 处铰链没有落在同一条轴线上——${detail}${ownBad.length > 4 ? ' 等' : ''}。过约束的机构一件都转不动，实开会把销孔撑裂`, m.parts || []);
        }
      }
    }

    const movingItems = movingParts.map((p) => ({ id: p.id, boxes: boxesMap.get(p.id) || [] }))
      .filter((it) => it.boxes.length);
    const staticItems = fixedParts.map((p) => ({ id: p.id, boxes: boxesMap.get(p.id) || [] }))
      .filter((it) => it.boxes.length);

    const axlePairs = new Set();
    if (m.type === 'hinge' && vec3(m.pivot) && vec3(m.axis)) {
      const consider = (s, r, movingId, fixedId) => {
        const { pivot, axis } = axisForPart(m, movingId);
        if (!connectorPairMatches(s, r)) return;
        if ((s.kind === 'ball' && r.kind === 'socket') || (s.kind === 'socket' && r.kind === 'ball')) {
          const e = matchMechAxis(pivot, axis, { pivot: s.pos, axis: null, spherical: true });
          if (e.parallel && e.dist <= MECH_AXIS_TOL) axlePairs.add(`${movingId}|${fixedId}`);
          return;
        }
        const ax = s.axis || r.axis;
        if (!ax || (s.axis && r.axis && s.axis !== r.axis)) return;
        if (!AXIS_VEC[ax]) return;
        const e = matchMechAxis(pivot, axis, { pivot: s.pos, axis: ax });
        if (e.parallel && e.dist <= MECH_AXIS_TOL) axlePairs.add(`${movingId}|${fixedId}`);
      };
      for (const a of movingParts) {
        const ca = connOf(a.id);
        if (!ca) continue;
        for (const b of fixedParts) {
          const cb = connOf(b.id);
          if (!cb) continue;
          for (const s of ca.studs) for (const r of cb.receptors) consider(s, r, a.id, b.id);
          for (const s of cb.studs) for (const r of ca.receptors) consider(s, r, a.id, b.id);
        }
      }
    }
    const isAxlePair = (a, b) => axlePairs.has(`${a}|${b}`) || axlePairs.has(`${b}|${a}`);

    if (movingItems.length && staticItems.length) {
      const isRemovable = m.type === 'removable';
      if (!isRemovable || opts.motionAudit === true) {
        const hits = m.groupAxes ? groupSets.flatMap((ids, i) =>
          sweepCollision({ ...m, pivot: m.groupAxes[i].pivot, axis: m.groupAxes[i].axis, travel: m.groupAxes[i].travel },
            movingItems.filter(item => ids.includes(item.id)), staticItems, isAxlePair))
          : sweepCollision(m, movingItems, staticItems, isAxlePair);
        if (hits.length) {
          const bucket = (h) => (isRemovable ? `t=${h.v.toFixed(1)}` : `${h.deg}°`);
          const worst = hits.reduce((acc, h) => { const k = `${h.a}×${h.b}`; (acc[k] = acc[k] || []).push(bucket(h)); return acc; }, {});
          const list = Object.entries(worst).slice(0, 4).map(([k, vs]) => `${k}（${vs.length} 个${isRemovable ? '拔出位置' : '角度'}，含 ${vs.slice(0, 3).join('、')}）`);
          E(isRemovable ? 'mech-collision' : 'mech-clearance', `${tag}：可用${isRemovable ? '拔出路径' : '行程'}内发生碰撞——${list.join('；')}${Object.keys(worst).length > 4 ? ` 等 ${Object.keys(worst).length} 对` : ''}`, m.parts || []);
        }
      }
    }

    if (opts.motionAudit === true && groupSets && groupSets.length >= 2 && m.type !== 'removable') {
      const gaxis = Array.isArray(m.groupAxes) ? m.groupAxes : [];
      const gitems = groupSets.map((ids, gi) => ({
        key: gi,
        ...(Array.isArray(gaxis[gi]?.pivot) && Array.isArray(gaxis[gi]?.axis) ? { pivot: gaxis[gi].pivot, axis: gaxis[gi].axis, travel: gaxis[gi].travel } : {}),
        items: ids.map((id) => ({ id, boxes: boxesMap.get(id) || [] })).filter((it) => it.boxes.length),
      })).filter((g) => g.items.length);
      if (gitems.length >= 2) {
        const hits = sweepGroupCollision(m, gitems, [], isAxlePair).filter((h) => h.groupB >= 0);
        if (hits.length) {
          const worst = hits.reduce((acc, h) => { const k = `${h.a}×${h.b}`; (acc[k] = acc[k] || []).push(h.deg); return acc; }, {});
          const list = Object.entries(worst).slice(0, 4).map(([k, degs]) => `${k}（${degs.length} 个角度，含 ${degs.slice(0, 3).join('°、')}°）`);
          E('mech-collision', `${tag}：groups 之间存在运动互撞——${list.join('；')}${Object.keys(worst).length > 4 ? ` 等 ${Object.keys(worst).length} 对` : ''}。各组同步运动时需要单独检查组间碰撞`, m.parts || []);
        }
      }
    }
  }
}
