import { validate, barClipMatches, partsConnected, partConnectors } from '../core.js';
import { matchMechAxis } from '../collision/sweep.js';
import { buildPartToRestMap, transformConnectors } from '../geom/angled-subassembly.js';
import { auditHingeCompatibility, partPairs } from './hinge.js';

const vector = v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite);
const strict = { seamAudit: true, motionAudit: true };
const key = issue => JSON.stringify([issue.code, [...(issue.parts ?? [])].sort(), issue.msg]);
function audit(model, catalog) {
  const { errors, warnings } = validate(model, catalog, strict);
  const hinge = auditHingeCompatibility(model, catalog);
  return { errors, warnings, hinge };
}

// Count distinct crossing part pairs, never the two endpoints of one joint.
function contacts(model, catalog, ids, matches) {
  const rest = buildPartToRestMap(model);
  const rows = model.parts.filter(p => catalog.parts[p.part]).map(p => {
    const def = catalog.parts[p.part];
    return { p, def, conn: transformConnectors(partConnectors(p, def), rest.get(p.id)) };
  });
  const byId = new Map(rows.map(r => [r.p.id, r.conn]));
  const edges = [];
  for (const a of rows.filter(r => ids.has(r.p.id))) for (const b of rows) {
    if (!ids.has(b.p.id) && partsConnected(a.p, a.def, b.p, b.def, a.conn, b.conn)) edges.push([a.p.id, b.p.id]);
  }
  const hingeEdges = new Map();
  for (const pair of matches) {
    const bar = byId.get(pair.a.id).studs.find(s => s.index === pair.bar.index && s.kind === 'bar');
    const clip = byId.get(pair.b.id).receptors.find(r => r.index === pair.clip.index && r.kind === 'clip');
    if (bar && clip && barClipMatches(bar, clip)) {
      const edge = [pair.a.id, pair.b.id];
      hingeEdges.set(JSON.stringify(edge), edge);
    }
  }
  return { edges, crossingEdgeCount: edges.length, hingeEdges: [...hingeEdges.values()], hingeEdgeCount: hingeEdges.size };
}

function intervals(group) {
  const result = [];
  if (Number.isFinite(group.restAngle)) result.push({ kind: 'assembly-to-rest', bounds: [0, group.restAngle] });
  const range = group.range;
  if (Array.isArray(range) && range.length === 2 && range.every(Number.isFinite) && range[0] < range[1]) {
    result.push({ kind: 'declared-range', bounds: [...range] });
  }
  return result;
}

// Only the inspected group's angle is varied. All other groups stay at rest.
// Sampling does not create a mechanism or establish a physical range of travel.
function sample(model, catalog, field, index, ids, matches, interval, budget) {
  const trial = structuredClone(model);
  const [from, to] = interval.bounds;
  const n = from === to ? 0 : Math.max(8, Math.ceil(Math.abs(to - from) / 5));
  const samples = [];
  if (n + 1 > budget.remaining) return { ...interval, complete: false, samples, reason: 'sample-budget' };
  for (let i = 0; i <= n; i++) {
    const angle = i === n ? to : from + (to - from) * i / n;
    trial[field][index].restAngle = angle;
    const { errors, warnings } = validate(trial, catalog, strict);
    const relevant = issue => !issue.parts?.length || issue.parts.some(id => ids.has(id));
    const { crossingEdgeCount, hingeEdgeCount } = contacts(trial, catalog, ids, matches);
    samples.push({ angle, crossingEdgeCount, hingeEdgeCount,
      errors: errors.filter(relevant).map(e => ({ code: e.code, parts: e.parts })),
      warnings: warnings.filter(relevant).map(e => e.code) });
    budget.remaining--;
  }
  return { ...interval, complete: true, samples };
}

/** Read-only counterfactual. Neither aligned models nor planner actions are returned. */
export function diagnosePivots(model, catalog, { lockedIds = [], maxSamples = 512 } = {}) {
  if (!Number.isSafeInteger(maxSamples) || maxSamples < 0 || maxSamples > 4096) throw new RangeError('maxSamples must be 0..4096');
  const budget = { remaining: maxSamples };
  const locked = new Set(lockedIds);
  const baseline = audit(model, catalog);
  const aligned = structuredClone(model);
  const groups = [];
  const pairs = [...partPairs(model, catalog)].filter(pair => pair.rawMatch);
  const owners = new Set([...(model.mechanisms ?? []), ...(model.subassemblies ?? [])].flatMap(g => g.parts ?? []));
  for (const field of ['subassemblies', 'mechanisms']) {
    for (const [index, spec] of (model[field] ?? []).entries()) {
      if (field === 'mechanisms' && spec.type !== 'hinge') continue;
      const ids = new Set(spec.parts ?? []);
      const crossing = pairs.filter(p => ids.has(p.a.id) !== ids.has(p.b.id));
      const matches = crossing.filter(p => p.family.state === 'compatible' && !owners.has(ids.has(p.a.id) ? p.b.id : p.a.id));
      const axes = matches.map(p => ({ edge: [p.a.id, p.b.id], pivot: p.bar.pos, axis: p.bar.axis }));
      const reasons = [];
      const row = { field, index, id: spec.id, parts: [...ids], originalPivot: spec.pivot, axis: spec.axis,
        restAngle: spec.restAngle ?? null, range: spec.range ?? null, axes, reasons, decision: 'diagnostic-only' };
      groups.push(row);
      row.lockedIds = [...new Set([...ids, ...axes.flatMap(a => a.edge)])].filter(id => locked.has(id));
      if (row.lockedIds.length) reasons.push('locked');
      const subgroups = Array.isArray(spec.groups) ? spec.groups.filter(Array.isArray) : [spec.parts ?? []];
      row.rigidGroups = subgroups.map(parts => ({ parts: [...parts] }));
      if (!row.rigidGroups.length || row.rigidGroups.some(g => !g.parts.length)) reasons.push('invalid-rigid-groups');
      if (!Number.isFinite(spec.restAngle) && spec.restAngle !== undefined) reasons.push('invalid-rest-angle');
      if (crossing.some(p => p.family.state !== 'compatible')) reasons.push('unverified-interface');
      if (!axes.length) reasons.push('no-proven-fixed-hinge');
      if (!intervals(spec).some(i => i.kind === 'declared-range')) reasons.push(spec.range == null ? 'no-declared-range' : 'invalid-range');
      if (!vector(spec.pivot) || !vector(spec.axis) || !spec.axis.some(Boolean)) reasons.push('invalid-axis');
      if (!axes.length || reasons.includes('invalid-axis')) continue;
      const first = axes[0];
      for (const axis of axes) {
        const { parallel, dist } = matchMechAxis(spec.pivot, spec.axis, axis);
        axis.offsetStuds = dist;
        axis.parallel = parallel;
      }
      if (axes.some(a => !a.parallel || matchMechAxis(first.pivot, spec.axis, a).dist > 1e-6)) {
        reasons.push('non-coaxial');
        continue;
      }
      aligned[field][index].pivot = [...first.pivot];
      row.alignedPivot = [...first.pivot];
    }
  }
  const after = audit(aligned, catalog);
  const beforeKeys = new Set([...baseline.errors, ...baseline.warnings, ...baseline.hinge.errors, ...baseline.hinge.warnings].map(key));
  const added = [...after.errors, ...after.warnings, ...after.hinge.errors, ...after.hinge.warnings].filter(issue => !beforeKeys.has(key(issue)));
  for (const row of groups) {
    const ids = new Set(row.parts);
    const matches = pairs.filter(p => row.axes.some(a => a.edge[0] === p.a.id && a.edge[1] === p.b.id));
    row.newIssues = added.filter(issue => !issue.parts?.length || issue.parts.some(id => ids.has(id)));
    if (after.errors.some(e => !e.parts?.length || e.parts.some(id => ids.has(id)))) row.reasons.push('unresolved-error');
    if (after.hinge.errors.length || after.hinge.warnings.length) row.reasons.push('hinge-audit');
    if (row.newIssues.length) row.reasons.push('new-issue');
    if (!row.reasons.includes('invalid-axis')) {
      for (const [label, pose] of [['original', model], ['aligned', aligned]]) {
        if (label === 'aligned' && !row.alignedPivot) continue;
        const spec = pose[row.field][row.index];
        const rest = contacts(pose, catalog, ids, matches);
        const checks = intervals(spec).map(interval => sample(pose, catalog, row.field, row.index, ids, matches, interval, budget));
        row[label] = { rest, checks };
        if (checks.some(c => !c.complete)) row.reasons.push('sample-budget');
        if (label === 'aligned') {
          for (const group of row.rigidGroups) {
            group.fixedEdges = rest.edges.filter(([moving, fixed]) => group.parts.includes(moving) && !owners.has(fixed));
            group.supportEdgeCount = group.fixedEdges.length;
            if (group.supportEdgeCount <= 1) row.reasons.push('no-independent-support');
            if (!rest.hingeEdges.some(edge => edge.some(id => group.parts.includes(id)))) row.reasons.push('unsupported-rigid-group');
          }
          if (!rest.hingeEdgeCount || checks.some(c => c.samples.some(s => !s.hingeEdgeCount))) row.reasons.push('lost-hinge');
          if (checks.some(c => c.samples.some(s => s.errors.length))) row.reasons.push('sample-error');
          if (checks.some(c => c.samples.some(s => s.warnings.includes('cantilever-single-stud')))) row.reasons.push('cantilever-at-sample');
        }
      }
    }
    if (row.reasons.includes('no-independent-support')) row.reasons.push('missing-load-bearing-evidence');
    row.reasons = [...new Set(row.reasons)];
    if (row.reasons.length) row.decision = 'reject';
  }
  return { diagnosticOnly: true, baseline, aligned: after, added, groups, samples: maxSamples - budget.remaining, maxSamples,
    limitations: ['discrete-samples-only', 'crossing-edges-do-not-prove-load-capacity', 'no-inferred-motion-range'] };
}
