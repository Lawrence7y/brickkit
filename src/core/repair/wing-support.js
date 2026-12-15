import { PLATE, partBoxes, partConnectors, lockingClutchStats, partsConnected, validate } from '../core.js';
import { issueKeysOf, newIssueKeys, resolveLocks, VALIDATE_OPTS } from '../repair-visible.js';
import { auditHingeCompatibility, partPairs } from './hinge.js';
import { isPlainRectangleDefinition } from './seam.js';
import { buildPartToRestMap, transformConnectors } from '../geom/angled-subassembly.js';

const byId = model => new Map(model.parts.map(p => [p.id, p]));
const allGroups = m => [...(m.subassemblies ?? []), ...(m.mechanisms ?? [])];
const ports = (p, cat) => partConnectors(p, cat.parts[p.part]);
const boxes = (p, cat) => partBoxes(p, cat.parts[p.part]);
const clutch = (a, b, cat) => lockingClutchStats(ports(a, cat), ports(b, cat)).antistudPairs;
const plain = p => Object.keys(p).every(k => ['part','id','at','rot','up','color','step','snot'].includes(k));
const metric = v => [v[0], v[1] * PLATE, v[2]];
const collision = (a, b, cat) => boxes(a, cat).some(x => boxes(b, cat).some(y =>
  ['x','y','z'].every(k => Math.min(x[k+'1'], y[k+'1']) - Math.max(x[k+'0'], y[k+'0']) > 1e-6)));
const floating = report => new Set(report.errors.filter(e => e.code === 'floating').flatMap(e => e.parts));
const audit = (m, cat) => ({ ...validate(m, cat, VALIDATE_OPTS), hinge: auditHingeCompatibility(m, cat) });

function regression(before, after, model) {
  const ids = byId(model);
  const a = issueKeysOf(before, ids), b = issueKeysOf(after, ids);
  return [...newIssueKeys(a.errors, b.errors), ...newIssueKeys(a.warnings, b.warnings),
    ...after.hinge.errors, ...after.hinge.warnings];
}

// Require a rigid path to an original ground part without travelling through a wing.
function groundPaths(model, cat, excluded, originalGround) {
  const fixed = model.parts.filter(p => !excluded.has(p.id));
  const connectors = new Map(fixed.map(p => [p.id, ports(p, cat)]));
  const queue = fixed.filter(p => originalGround.has(p.id));
  const paths = new Map(queue.map(p => [p.id, [p.id]]));
  for (const p of queue) for (const q of fixed) {
    if (paths.has(q.id) || !lockingClutchStats(connectors.get(p.id), connectors.get(q.id)).antistudPairs) continue;
    paths.set(q.id, [q.id, ...paths.get(p.id)]);
    queue.push(q);
  }
  return paths;
}

// The second moving leaf must snap to a different socket on the existing payload.
// Translating the fixed mate by exactly that vector preserves the paired port.
function placements(group, pair, model, cat, reject) {
  const axis = 'xyz'.indexOf(pair.bar.axis);
  const ids = new Set(group.parts);
  const moving = ids.has(pair.a.id) ? pair.a : pair.b;
  const fixed = moving === pair.a ? pair.b : pair.a;
  if (axis < 0 || !Array.isArray(group.axis) || group.axis.length !== 3 || !group.axis.every(Number.isFinite)
    || !group.axis[axis] || group.axis.some((v, i) => i !== axis && Math.abs(v) > 1e-8)) return reject('non-coaxial', group.id);
  if (pair.clip.axis !== pair.bar.axis || pair.bar.pos.some((v,i) => i !== axis && Math.abs(v - pair.clip.pos[i]) > 1e-6)) return reject('off-axis-interface', group.id);
  if (!plain(moving) || !plain(fixed)) return reject('semantic-leaf', group.id);
  const out = new Map();
  for (const anchor of model.parts.filter(p => ids.has(p.id) && p !== moving)) {
    for (const hole of ports(anchor, cat).receptors.filter(h => h.kind === 'antistud' && h.i >= 0 && h.k >= 0)) {
      for (const stud of ports(moving, cat).studs.filter(s => s.kind === 'top' && s.dir === hole.dir)) {
        const delta = hole.pos.map((v, i) => v - stud.pos[i]);
        const span = Math.abs(metric(delta)[axis]);
        if (span < 1 - 1e-6 || delta.some((v, i) => i !== axis && Math.abs(v) > 1e-6)) continue;
        const copy = p => ({ ...p, at: p.at.map((v, i) => v + delta[i]) });
        const a = copy(moving), b = copy(fixed);
        if (!clutch(a, anchor, cat)) continue;
        out.set(delta.join(','), { group, moving, fixed, a, b, anchor: anchor.id, pivot: pair.bar.pos, span, delta });
        if (out.size >= 8) return [...out.values()];
      }
    }
  }
  return out.size ? [...out.values()].sort((a,b) => a.span - b.span) : reject('no-coaxial-payload-socket', group.id);
}

function intervals(group) {
  const angles = new Set([0]);
  const ranges = [[0, group.restAngle ?? 0]];
  if (group.range !== undefined) {
    if (!Array.isArray(group.range) || group.range.length !== 2 || !group.range.every(Number.isFinite) || group.range[0] >= group.range[1]) return null;
    ranges.push(group.range);
  }
  for (const [lo, hi] of ranges) {
    const n = Math.max(1, Math.ceil(Math.abs(hi - lo) / 5));
    if (!Number.isFinite(n) || n > 144) return null;
    for (let i = 0; i <= n; i++) angles.add(i === n ? hi : lo + (hi - lo) * i / n);
  }
  return [...angles];
}

// All crossing contacts must be the two disjoint hinges. Any rigid cross-link locks the joint.
function checkPose(m, cat, group, expected) {
  const rest = buildPartToRestMap(m), ids = new Set(group.parts);
  const conn = new Map(m.parts.map(p => [p.id, transformConnectors(ports(p, cat), rest.get(p.id))]));
  const found = [];
  for (const p of m.parts.filter(p => ids.has(p.id))) for (const q of m.parts) {
    if (ids.has(q.id)) continue;
    const a = conn.get(p.id), b = conn.get(q.id);
    if (!partsConnected(p, cat.parts[p.part], q, cat.parts[q.part], a, b)) continue;
    if (lockingClutchStats(a, b).lockingClutches || !expected.some(([u,v]) => u === p.id && v === q.id)) return false;
    found.push([p.id, q.id]);
  }
  return found.length === 2;
}

export function repairWingSupport(input, catalog, { lockedIds = [], maxEvaluations = 16, maxSamples = 512 } = {}) {
  for (const [value, limit] of [[maxEvaluations, 128], [maxSamples, 4096]]) {
    if (!Number.isSafeInteger(value) || value < 0 || value > limit) throw new RangeError(`budget must be 0..${limit}`);
  }
  const model = structuredClone(input), baseline = audit(model, catalog), detached = floating(baseline);
  const report = { status: 'rejected', baseline, before: model.parts.length, maxEvaluations, maxSamples, evaluations: 0, samples: 0, rejected: {}, examples: [] };
  function reject(code, detail) {
    report.rejected[code] = (report.rejected[code] ?? 0) + 1;
    if (report.examples.length < 20) report.examples.push({ code, detail });
    return [];
  }
  const fail = (code, detail) => { reject(code, detail); return { report }; };
  if (!maxEvaluations || !maxSamples) return fail('budget');
  if (!detached.size) return fail('no-floating');
  if (baseline.errors.some(e => e.code !== 'floating')) return fail('unsafe-baseline');
  const groups = allGroups(model), active = new Set(groups.flatMap(g => g.parts));
  const locks = resolveLocks(model, { locked: lockedIds });
  const protectedIds = new Set([...locks.evidence, ...locks.structural, ...locks.frozen.filter(id => !['non-upright','fractional'].includes(locks.reasons.get(id)))]);
  const candidates = [], pairs = [...partPairs(model, catalog)].filter(p => p.rawMatch);
  for (const [index, g] of groups.entries()) {
    if (!g.parts.some(id => detached.has(id))) continue;
    if (g.parts.some(id => protectedIds.has(id)) || lockedIds.includes(g.id)) return fail('locked-group', g.id);
    if (g.range !== undefined && (!intervals(g) || g.restAngle < g.range[0] || g.restAngle > g.range[1])) return fail('invalid-range', g.id);
    if (g.groups || g.type && g.type !== 'subassembly' || !Array.isArray(g.pivot) || g.pivot.length !== 3 || !g.pivot.every(Number.isFinite)
      || !Number.isFinite(g.restAngle) || !intervals(g) || g.parts.some(id => groups.filter(s => s.parts.includes(id)).length !== 1)) return fail('unsupported-declaration', g.id);
    const links = pairs.filter(p => g.parts.includes(p.a.id) !== g.parts.includes(p.b.id));
    if (links.length !== 1 || links[0].family.state !== 'compatible') return fail('unverified-interface', g.id);
    const options = placements(g, links[0], model, catalog, reject);
    if (!options.length) return { report };
    if (protectedIds.has(options[0].fixed.id) || active.has(options[0].fixed.id)) return fail('protected-fixed', g.id);
    candidates.push(options.map(o => ({ ...o, index })));
  }
  if (!candidates.length || candidates.length > 12) return fail('unsupported-group-count', candidates.length);
  const floor = Math.min(...model.parts.flatMap(p => boxes(p, catalog).map(b => b.y0)));
  const ground = new Set(model.parts.filter(p => boxes(p, catalog).some(b => b.y0 === floor)).map(p => p.id));
  function attempt(selection) {
    report.evaluations++;
    const trial = structuredClone(model), nextGroups = allGroups(trial), used = new Set(byId(trial).keys());
    const extras = [], repairs = [], blockers = new Set();
    function add(part) {
      let i = 1;
      while (used.has(`${part.id}-support-${i}`)) i++;
      const id = `${part.id}-support-${i}`;
      used.add(id);
      const copy = { ...part, id };
      extras.push(copy);
      return copy;
    }
    for (const o of selection) {
      const group = nextGroups[o.index], a = add(o.a), b = add(o.b);
      if (selection.some(other => other !== o && other.fixed.id === o.fixed.id)) return reject('shared-fixed-leaf', o.fixed.id);
      group.parts.push(a.id);
      group.pivot = [...o.pivot];
      const edges = [[o.moving.id, o.fixed.id], [a.id, b.id]];
      repairs.push({ index: o.index, id: group.id, edges, delta: o.delta, separation: o.span, originalPivot: o.group.pivot, pivot: group.pivot, restAngle: group.restAngle, range: group.range ?? null, anchor: o.anchor });
      for (const p of trial.parts) {
        if (collision(p, a, catalog)) return reject('moving-blocked', p.id);
        if (collision(p, b, catalog)) blockers.add(p);
      }
    }
    const relocated = [];
    for (const p of blockers) {
      if (!plain(p) || protectedIds.has(p.id) || active.has(p.id) || ground.has(p.id) || !isPlainRectangleDefinition(catalog.parts[p.part]) || catalog.parts[p.part].h !== 1) return reject('protected-blocker', p.id);
      // Move along the original normal only. Require a complete stud bed on one original cover.
      const covers = trial.parts.filter(q => q !== p && !active.has(q.id) && !blockers.has(q) && q.up === p.up && clutch(q,p,catalog));
      const area = catalog.parts[p.part].size.reduce((a,b) => a*b);
      let fit;
      for (let layer = 1; layer <= 4; layer++) {
        const probe = { ...p, snot: (p.snot ?? 0) + layer };
        const cover = covers.find(q => lockingClutchStats({studs:ports(q,catalog).studs}, {receptors:ports(probe,catalog).receptors}).antistudPairs === area);
        if (cover) { fit = { id: p.id, cover: cover.id, oldSnot: p.snot ?? 0, snot: probe.snot }; break; }
      }
      if (!fit) return reject('no-cover-snap', p.id);
      p.snot = fit.snot;
      relocated.push(fit);
    }
    trial.parts.push(...extras);
    const paths = groundPaths(trial, catalog, new Set(nextGroups.flatMap(g => g.parts)), ground);
    const parts = byId(trial), fitted = [...partPairs(trial,catalog)].filter(p => p.rawMatch && p.family.state === 'compatible');
    for (const r of repairs) {
      const g = nextGroups[r.index];
      r.fixedPaths = [];
      r.payloadEdges = [];
      for (const [moving, fixed] of r.edges) {
        const pair = fitted.find(p => [p.a.id,p.b.id].includes(moving) && [p.a.id,p.b.id].includes(fixed));
        const other = r.edges.find(edge => edge[1] !== fixed)[1];
        let route = paths.get(fixed);
        if (route?.includes(other)) {
          const excluded = new Set(nextGroups.flatMap(group => group.parts));
          excluded.add(other);
          route = groundPaths(trial, catalog, excluded, ground).get(fixed);
        }
        const payload = g.parts.filter(id => !r.edges.some(e => e.includes(id)) && clutch(parts.get(id),parts.get(moving),catalog));
        if (!pair || !route || !payload.length || route.some(id => id !== fixed && r.edges.some(e => e.includes(id)))) return reject('missing-anchor', { moving, fixed, payload, route });
        r.fixedPaths.push(route);
        r.payloadEdges.push([moving, ...payload]);
      }
      if (!r.payloadEdges[0].slice(1).some(id => r.payloadEdges[1].slice(1).includes(id))) return reject('no-common-payload', g.id);
      if (!checkPose(trial, catalog, g, r.edges)) return reject('locked-or-detached', g.id);
    }
    const after = audit(trial, catalog), issues = regression(baseline, after, trial);
    if (issues.length || floating(after).size >= detached.size) return reject('audit', { issues, errors: after.errors });
    for (const r of repairs) {
      const g = nextGroups[r.index];
      r.samples = intervals(g);
      if (report.samples + r.samples.length > maxSamples) return reject('sample-budget');
      const posed = structuredClone(trial);
      const current = allGroups(posed)[r.index];
      for (const angle of r.samples) {
        report.samples++;
        current.restAngle = angle;
        const snapshot = audit(posed, catalog), added = regression(baseline, snapshot, posed);
        if (added.length || snapshot.errors.length || !checkPose(posed, catalog, current, r.edges)) return reject('pose', { id: g.id, angle, added, errors: snapshot.errors });
      }
    }
    const synchronized = [];
    if (repairs.length > 1) {
      const n = Math.max(1, ...repairs.map(r => Math.ceil(Math.abs(r.restAngle) / 5)));
      if (report.samples + n + 1 > maxSamples) return reject('sample-budget');
      const posed = structuredClone(trial), rows = allGroups(posed);
      for (let i = 0; i <= n; i++) {
        report.samples++;
        const angles = repairs.map(r => (rows[r.index].restAngle = r.restAngle * i / n));
        const snapshot = audit(posed, catalog), added = regression(baseline, snapshot, posed);
        if (added.length || snapshot.errors.length || repairs.some(r => !checkPose(posed, catalog, rows[r.index], r.edges))) return reject('synchronized-pose', { angles, added, errors: snapshot.errors });
        synchronized.push(angles);
      }
    }
    Object.assign(report, { status: 'improved', after, synchronized, count: trial.parts.length, repairs, relocated, added: extras, floatingBefore: detached.size, floatingAfter: floating(after).size });
    return { report, model: trial };
  }
  function search(selected) {
    if (report.evaluations >= maxEvaluations || report.samples >= maxSamples) return;
    if (selected.length === candidates.length) return attempt(selected);
    for (const choice of candidates[selected.length]) {
      const result = search([...selected,choice]);
      if (result?.model) return result;
      if (report.evaluations >= maxEvaluations || report.samples >= maxSamples) break;
    }
  }
  const result = search([]);
  if (!result?.model && report.evaluations >= maxEvaluations) reject('budget');
  return result?.model ? result : { report };
}
