import { validate, partConnectors, barClipMatches, PLATE } from '../core.js';
import { connectorFamilyCompatibility, isKnownHingePart } from '../connectors/compatibility.js';

const clone = (x) => JSON.parse(JSON.stringify(x));
const issueKey = (x) => `${x.code}|${[...(x.parts || [])].sort().join(',')}|${x.msg || ''}`;
const counts = (xs = []) => { const m = new Map(); for (const x of xs) m.set(issueKey(x), (m.get(issueKey(x)) || 0) + 1); return m; };
const noNew = (before, after) => { const b = counts(before), seen = new Map(); return after.filter((x) => { const k = issueKey(x), n = (seen.get(k) || 0) + 1; seen.set(k, n); return n > (b.get(k) || 0); }); };
const vecForDir = (d) => ({ '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1] })[d] || null;
const rotationAxis = (c) => c?.dir?.endsWith('x') ? 'x' : c?.dir?.endsWith('y') ? 'y' : c?.dir?.endsWith('z') ? 'z' : c?.axis;
const validLimit = (v, name) => {
  if (!Number.isFinite(v) || !Number.isInteger(v) || v <= 0) throw new RangeError(`${name} 必须是正整数（不能为负数、0 或 NaN）`);
};

function connectorsFor(part, catalog) {
  const def = catalog.parts[part.part];
  return def ? partConnectors(part, def) : { studs: [], receptors: [] };
}

export function* partPairs(model, catalog) {
  const parts = (model.parts || []).filter((p) => catalog.parts?.[p.part]);
  const connectorCache = new Map();
  const conn = (p) => {
    if (!connectorCache.has(p.id)) connectorCache.set(p.id, connectorsFor(p, catalog));
    return connectorCache.get(p.id);
  };
  for (let i = 0; i < parts.length; i++) for (let j = i + 1; j < parts.length; j++) {
    const a = parts[i], b = parts[j], ca = conn(a), cb = conn(b);
    for (const [owner, other, cOwner, cOther, reversed] of [[a, b, ca, cb, false], [b, a, cb, ca, true]]) {
      for (const bar of cOwner.studs.filter((c) => c.kind === 'bar')) for (const clip of cOther.receptors.filter((c) => c.kind === 'clip')) {
        const family = connectorFamilyCompatibility({ partNo: owner.part }, { partNo: other.part });
        const rawMatch = barClipMatches(bar, clip);
        // Keep off-position pairs in the bounded repair search; the final fitted pose is
        // still required to satisfy barClipMatches (axis, normal clearance and finite span).
        yield { a: owner, b: other, bar, clip, family, rawMatch, reversed };
      }
    }
  }
}

export function auditHingeCompatibility(model, catalog) {
  const errors = [], warnings = [];
  for (const row of partPairs(model || {}, catalog || { parts: {} })) {
    if (!row.rawMatch) continue;
    const parts = [row.a.id, row.b.id];
    if (row.family.state === 'incompatible' && row.rawMatch) {
      errors.push({ code: row.family.reason, parts, msg: `${row.a.part} 与 ${row.b.part} 的杆夹几何对齐，但合页齿型不互补` });
    } else if (row.family.state === 'unknown' && (isKnownHingePart(row.a.part) || isKnownHingePart(row.b.part))) {
      warnings.push({ code: 'hinge-compatibility-unknown', parts, msg: `${row.a.part} 与 ${row.b.part} 的轴线/跨度可形成杆夹候选，但接口族证据不足，不计作可靠扣合` });
    }
  }
  return { errors, warnings };
}

function motionOwner(model, movingId) {
  for (const mech of model.mechanisms || []) {
    const ids = new Set([...(mech.parts || []), ...(mech.groups || []).flat()]);
    if (ids.has(movingId) && mech.type === 'hinge') return { kind: 'mechanism', row: mech };
  }
  for (const sub of model.subassemblies || []) if ((sub.parts || []).includes(movingId)) return { kind: 'subassembly', row: sub };
  return null;
}

function assignPortPosition(part, connectorAtOrigin, targetPos) {
  const next = clone(part);
  next.at = [...(part.at || [0, 0, 0])];
  next.at[0] += targetPos[0] - connectorAtOrigin.pos[0];
  next.at[1] += (targetPos[1] - connectorAtOrigin.pos[1]) / PLATE;
  next.at[2] += targetPos[2] - connectorAtOrigin.pos[2];
  return next;
}

function relevantMotionRows(model, movingId) {
  const rows = [];
  for (const mech of model.mechanisms || []) if (mech.type === 'hinge' && ([...(mech.parts || []), ...(mech.groups || []).flat()].includes(movingId))) rows.push({ kind: 'mechanism', row: mech });
  for (const sub of model.subassemblies || []) if ((sub.parts || []).includes(movingId)) rows.push({ kind: 'subassembly', row: sub });
  return rows;
}

function putAxisAndPivot(trial, movingId, pivot, axis) {
  for (const { kind, row } of relevantMotionRows(trial, movingId)) {
    row.pivot = [...pivot];
    row.axis = [...axis];
    // range/restAngle/angle are deliberately preserved byte-for-byte.
  }
}

export function proposeHingeRepairs(model, catalog, { lockedIds = [], maxCandidates = 5, maxEvaluations = 64 } = {}) {
  validLimit(maxCandidates, 'maxCandidates');
  validLimit(maxEvaluations, 'maxEvaluations');
  const candidates = [], diagnostics = [];
  let evaluations = 0, truncated = false;
  if (!model || !Array.isArray(model.parts) || !catalog?.parts) return { candidates, evaluations, truncated, diagnostics: [{ code: 'invalid-input', msg: 'model.parts 或 catalog.parts 缺失' }] };
  const locked = new Set(lockedIds);
  const baseline = validate(model, catalog, { seamAudit: true, motionAudit: true });
  const baselineCompat = auditHingeCompatibility(model, catalog);
  const considered = new Set();
  // Count actual hinge-capable ports before pairing; unannounced subassemblies and
  // bar-only source models therefore report real inspection work instead of zero.
  for (const part of model.parts) {
    const c = connectorsFor(part, catalog);
    for (const port of [...c.studs, ...c.receptors]) {
      if (port.kind !== 'bar' && port.kind !== 'clip') continue;
      if (evaluations >= maxEvaluations) { truncated = true; break; }
      evaluations++;
    }
    if (truncated) break;
  }
  let scannedPairs = 0;
  outer: for (const pair of partPairs(model, catalog)) {
    if (truncated) break;
    if (evaluations >= maxEvaluations) { truncated = true; break; }
    evaluations++; scannedPairs++; // Every scanned bar/clip pair consumes budget, including undeclared hinges.
    const endpointVariants = [
      { moving: pair.a, fixed: pair.b, movingKind: 'bar', fixedKind: 'clip', partNo: pair.a.part },
      { moving: pair.b, fixed: pair.a, movingKind: 'clip', fixedKind: 'bar', partNo: pair.b.part },
    ];
    for (const e of endpointVariants) {
      if (locked.has(e.moving.id) || !relevantMotionRows(model, e.moving.id).length) continue;
      const key = `${pair.a.id}|${pair.b.id}|${e.moving.id}`;
      if (considered.has(key)) continue;
      considered.add(key);
      const motion = motionOwner(model, e.moving.id);
      if (!motion) continue;
      const candidateParts = [e.partNo];
      // Only exchange known complementary lock leaves; never infer 4081b compatibility.
      if (isKnownHingePart(e.partNo)) candidateParts.push(e.partNo === '44301' ? '44302' : '44301');
      if (isKnownHingePart(e.fixed.part)) {
        if (e.fixed.part === '44302' && e.movingKind === 'clip') candidateParts.push('44301');
        if (e.fixed.part === '44301' && e.movingKind === 'bar') candidateParts.push('44302');
      }
      for (const partNo of [...new Set(candidateParts)]) {
        if (evaluations >= maxEvaluations) { truncated = true; break outer; }
        evaluations++;
        const def = catalog.parts[partNo];
        if (!def || locked.has(e.moving.id)) continue;
        if (partNo !== e.partNo && !isKnownHingePart(partNo)) continue;
        if (partNo === e.partNo && pair.family.state === 'unknown' && isKnownHingePart(e.fixed.part)) continue;
        for (const rot of [e.moving.rot || 0, 0, 90, 180, 270].filter((v, i, all) => all.indexOf(v) === i)) {
          if (evaluations >= maxEvaluations) { truncated = true; break outer; }
          evaluations++;
          const atOrigin = { ...e.moving, part: partNo, at: [0, 0, 0], rot };
          const originConn = connectorsFor(atOrigin, catalog);
          const movingPorts = e.movingKind === 'bar' ? originConn.studs.filter((c) => c.kind === 'bar') : originConn.receptors.filter((c) => c.kind === 'clip');
          for (const movingPort of movingPorts) {
            const staticConn = connectorsFor(e.fixed, catalog);
            const fixedPorts = e.fixedKind === 'bar' ? staticConn.studs.filter((c) => c.kind === 'bar') : staticConn.receptors.filter((c) => c.kind === 'clip');
            for (const fixedPort of fixedPorts) {
              if (evaluations >= maxEvaluations) { truncated = true; break outer; }
              evaluations++;
              const bar = e.movingKind === 'bar' ? movingPort : fixedPort;
              const clip = e.movingKind === 'clip' ? movingPort : fixedPort;
              const family = connectorFamilyCompatibility(
                { partNo: e.movingKind === 'bar' ? partNo : e.fixed.part },
                { partNo: e.movingKind === 'clip' ? partNo : e.fixed.part },
              );
              if (family.state === 'incompatible' || (family.state === 'unknown' && (isKnownHingePart(e.fixed.part) || isKnownHingePart(partNo)))) continue;
              const movingPartAxis = (e.movingKind === 'bar' ? movingPort : fixedPort).axis;
              const axisIndex = movingPartAxis === 'x' ? 0 : movingPartAxis === 'y' ? 1 : 2;
              const currentOffset = (e.moving.at || [0, 0, 0])[axisIndex] * (axisIndex === 1 ? PLATE : 1);
              const targetPosition = [...fixedPort.pos];
              targetPosition[axisIndex] = movingPort.pos[axisIndex] + currentOffset;
              const ideal = assignPortPosition(atOrigin, movingPort, targetPosition);
              // The clip can slide only within the bar's declared finite span; barClipMatches enforces it.
              const trial = clone(model), target = trial.parts.find((p) => p.id === e.moving.id);
              target.part = partNo; target.rot = rot; target.at = ideal.at;
              const updated = connectorsFor(target, catalog);
              const movedPorts = e.movingKind === 'bar' ? updated.studs.filter((c) => c.kind === 'bar') : updated.receptors.filter((c) => c.kind === 'clip');
              const matchedPort = movedPorts.find((mp) => {
                const b = e.movingKind === 'bar' ? mp : fixedPort, c = e.movingKind === 'clip' ? mp : fixedPort;
                return barClipMatches(b, c);
              });
              if (!matchedPort) continue;
              const fittedBar = e.movingKind === 'bar' ? matchedPort : fixedPort;
              const pivot = [...fittedBar.pos];
              const axisName = rotationAxis(fittedBar), dir = vecForDir(fittedBar.dir);
              const axis = dir || (axisName === 'x' ? [1, 0, 0] : axisName === 'y' ? [0, 1, 0] : [0, 0, 1]);
              putAxisAndPivot(trial, e.moving.id, pivot, axis);
              const checked = validate(trial, catalog, { seamAudit: true, motionAudit: true });
              if (noNew(baseline.errors, checked.errors).length || noNew(baseline.warnings, checked.warnings).length) continue;
              if (checked.errors.length) continue;
              const afterCompat = auditHingeCompatibility(trial, catalog);
              if (noNew(baselineCompat.errors, afterCompat.errors).length || noNew(baselineCompat.warnings, afterCompat.warnings).length) continue;
              const changes = [];
              if (String(e.moving.part) !== String(partNo)) changes.push({ id: e.moving.id, field: 'part', from: e.moving.part, to: partNo });
              if (JSON.stringify(e.moving.at) !== JSON.stringify(target.at)) changes.push({ id: e.moving.id, field: 'at', from: e.moving.at, to: target.at });
              if ((e.moving.rot || 0) !== rot) changes.push({ id: e.moving.id, field: 'rot', from: e.moving.rot || 0, to: rot });
              for (const { kind, row } of relevantMotionRows(model, e.moving.id)) {
                const nextRow = (kind === 'mechanism' ? trial.mechanisms : trial.subassemblies).find((x) => x.id === row.id);
                if (JSON.stringify(row.pivot) !== JSON.stringify(nextRow.pivot)) changes.push({ id: row.id, field: 'pivot', from: row.pivot, to: nextRow.pivot });
                if (JSON.stringify(row.axis) !== JSON.stringify(nextRow.axis)) changes.push({ id: row.id, field: 'axis', from: row.axis, to: nextRow.axis });
              }
              if (!changes.length) continue;
              candidates.push({ model: trial, changes, reason: `按${pair.a.part}/${pair.b.part}实测连接器与有限杆段推导位置、方向及转轴；完整 validate 未新增 errors/warnings。` });
              if (candidates.length >= maxCandidates) break outer;
            }
          }
        }
      }
    }
  }
  if (!candidates.length) diagnostics.push({ code: 'no-validated-candidate', msg: scannedPairs ? '扫描到候选接口，但预算内没有无新增校验问题的非空改动。' : '未发现具备杆/夹接口的零件对。' });
  if (truncated) diagnostics.push({ code: 'evaluation-budget', msg: `达到最大评估数 ${maxEvaluations}。` });
  return { candidates, evaluations, truncated, diagnostics };
}
