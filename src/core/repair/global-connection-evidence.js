/**
 * Phase 51 B: global connection evidence for bounded candidate poses / hypotheses.
 *
 * The only questions this module answers:
 *   · Does a candidate survive the *same* production pipeline as every other
 *     repair path (`recompute` → `validate(..., STRICT_OPTS)` → real partBoxes /
 *     connector checks → 3D collision)?
 *   · What is the *real* connector graph of the candidate, with rigid stud
 *     clutches, legal axial (pin↔hole/axle) fits and non-rigid joints kept apart
 *     from mere AABB face-touch / near-neighbour contact?
 *
 * Design rules (shared contract .tmp/orca51/contract.md):
 *   - read-only: every input is cloned before any production primitive may
 *     mutate it; the caller's model/catalog/candidates are never touched.
 *   - deterministic: every returned array is sorted; no raw geometry, buffers,
 *     paths, world coordinates or masks ever leave this module.
 *   - fail-closed: a physical failure is disclosed as `physicalValid:false`
 *     with a compact reason; it is never downgraded into a low-score success.
 *   - no identity confirmation, no truth/holdout read, no threshold relaxed.
 */
import { validate } from '../core.js';
import { recompute } from '../assembly/mounts.js';
import { partBoxes } from '../collision/boxes.js';
import { partsCollide } from '../collision/sweep.js';
import { partConnectors } from '../connectors/matching.js';
import { STRICT_OPTS, extras } from '../convert/trial-substitutions.js';
import {
  clone, isObj, getDef, byString, boxesSignature,
  collectExactRigidConnectorPairs,
} from './group-geometry.js';

export const GLOBAL_CONNECTIONS_FORMAT = 'brickkit.phase51b.connections/1';

/** Fields a phase-51 hypothesis may rewrite on an existing instance. */
const ALLOWED_AFTER_KEYS = new Set(['part', 'at', 'rot', 'up', 'snot', 'snap', 'color']);

/** Compact reason codes that count as a *physical* failure (never a low score). */
const PHYSICAL_FAILURE = new Set([
  'invalid-candidate',
  'invalid-part-instance',
  'duplicate-instance-id',
  'missing-definition',
  'geometry-failed',
  'connector-failed',
  'non-finite-definition',
  'recompute-failed',
  'recompute-drift',
  'validate-failed',
  'new-structural-error',
  'new-structural-warning',
  'unverified-motion',
  'collision-check-failed',
  'interpenetration',
]);

const LIMITATIONS = Object.freeze([
  '只描述真实连接器与严格物理检查，不确认件号身份、不读取真值或清点记录。',
  '面贴/近邻只按 AABB 接触披露，绝不作为扣合边。',
  '轴/孔配合按 connectorPairMatches 的双向不对称口径判定，不把圆销插十字轴孔当合法连接。',
  '连接图不含原始几何、缓冲、路径或世界坐标；只返回实例 id、接口类别与紧凑计数。',
  '候选先 recompute 与 validate(STRICT_OPTS)；物理失败披露为 physicalValid:false，不降级为低分成功。',
]);

// ───────────────────────────────────────────── small helpers

function unionFind(ids) {
  const parent = new Map(ids.map((id) => [id, id]));
  const find = (x) => {
    let cur = x;
    while (parent.get(cur) !== cur) cur = parent.get(cur);
    let node = x;
    while (parent.get(node) !== node) {
      const next = parent.get(node);
      parent.set(node, cur);
      node = next;
    }
    return cur;
  };
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  return { find, union };
}

/** True when two box groups overlap or touch in all three axes (studs/plates units). */
function boxesTouch(boxesA, boxesB, tol = 1e-5) {
  for (const a of boxesA || []) {
    for (const b of boxesB || []) {
      if (a.x0 > b.x1 + tol || b.x0 > a.x1 + tol) continue;
      if (a.y0 > b.y1 + tol || b.y0 > a.y1 + tol) continue;
      if (a.z0 > b.z1 + tol || b.z0 > a.z1 + tol) continue;
      return true;
    }
  }
  return false;
}

/** Materialize a hypothesis (`{id,changes:[{partId,after}]}`) onto a clone of the baseline. */
function applyChanges(baseline, changes) {
  const out = clone(baseline);
  const byId = new Map();
  for (const p of out.parts) if (isObj(p) && typeof p.id === 'string') byId.set(p.id, p);
  for (const ch of changes) {
    if (!isObj(ch) || typeof ch.partId !== 'string' || !byId.has(ch.partId)) {
      throw new Error(`假设变更指向未知实例 ${ch?.partId}`);
    }
    if (!isObj(ch.after)) throw new Error(`假设变更 ${ch.partId} 缺少 after 字段`);
    for (const key of Object.keys(ch.after)) {
      if (!ALLOWED_AFTER_KEYS.has(key)) throw new Error(`假设变更含不允许的字段 ${key}`);
    }
    const target = byId.get(ch.partId);
    for (const key of Object.keys(ch.after)) target[key] = clone(ch.after[key]);
  }
  return out;
}

// ───────────────────────────────────────────── physical pipeline (fail-closed)

/**
 * Run `recompute` and production `validate(STRICT_OPTS)` on a candidate copy,
 * comparing validation issues against the baseline. Returns compact reason
 * codes; nothing here relaxes a threshold or silently repairs the candidate.
 */
function physicalChecks(candModel, catalog, baselineReport) {
  const reasons = new Set();

  // 1. production recompute (atomic on its own clone)
  let recomputed;
  try {
    recomputed = recompute(clone(candModel), catalog);
  } catch {
    reasons.add('recompute-failed');
    return reasons;
  }
  // fixed-point geometry stability: a candidate pose must survive replay
  const before = new Map();
  const after = new Map();
  for (const p of candModel.parts || []) if (isObj(p) && typeof p.id === 'string') before.set(p.id, p);
  for (const p of recomputed?.parts || []) if (isObj(p) && typeof p.id === 'string') after.set(p.id, p);
  if (before.size !== after.size) reasons.add('recompute-drift');
  for (const [id, p] of before) {
    const q = after.get(id);
    if (!q) { reasons.add('recompute-drift'); continue; }
    const def = getDef(catalog, p.part);
    if (!def) { reasons.add('missing-definition'); continue; }
    let sb, sa;
    try {
      sb = boxesSignature(partBoxes(p, def));
      sa = boxesSignature(partBoxes(q, def));
    } catch {
      reasons.add('geometry-failed');
      continue;
    }
    if (sb !== sa || (p.rot ?? 0) !== (q.rot ?? 0) || (p.up || '+y') !== (q.up || '+y')) {
      reasons.add('recompute-drift');
    }
  }

  // 2. production strict validation with baseline-relative comparison
  let report;
  try {
    report = validate(clone(candModel), catalog, STRICT_OPTS);
  } catch {
    reasons.add('validate-failed');
    return reasons;
  }
  if (extras(report.errors, baselineReport?.errors || []).length) reasons.add('new-structural-error');
  if (extras(report.warnings, baselineReport?.warnings || []).length) reasons.add('new-structural-warning');
  const uncertain = extras(report.info, baselineReport?.info || [])
    .filter((x) => /unverified|uncertain|undecided/i.test(x.code || ''));
  if (uncertain.length) reasons.add('unverified-motion');

  return reasons;
}

// ───────────────────────────────────────────── connector graph

/**
 * Classify the real connection between two fully-resolved parts.
 * `rigid` = exact stud↔antistud clutch (snapPart-reproducible);
 * `axial` = legal pin↔hole/axle fit; `joint` = other non-rigid joint;
 * `loose` = connector-level stud match that is not an exact snap.
 */
function classifyPair(a, defA, boxSigA, connA, b, defB, connB) {
  let res;
  try {
    res = collectExactRigidConnectorPairs(a, defA, boxSigA, connA, b, defB, connB);
  } catch (e) {
    return { error: e?.message || String(e) };
  }
  if (!res.connected) return { connected: false };
  const rigid = res.rigidPairs.length;
  if (rigid > 0) return { connected: true, kind: 'rigid', rigid };
  const kinds = res.nonRigidPairs.map((p) => p.kind);
  if (kinds.some((k) => k === 'pin->hole' || k === 'pin->axle' || k === 'hole->pin' || k === 'axle->pin')) {
    return { connected: true, kind: 'axial', rigid: 0 };
  }
  if (kinds.length) return { connected: true, kind: 'joint', rigid: 0 };
  if (res.looseRigidPairs.length) return { connected: true, kind: 'loose', rigid: 0 };
  return { connected: true, kind: 'joint', rigid: 0 };
}

/** Build the compact connection graph of one concrete model. */
function buildGraph(model, catalog) {
  const reasons = new Set();
  const edges = [];
  const unsupported = [];
  const parts = Array.isArray(model.parts) ? model.parts : [];

  const byId = new Map();
  for (const p of parts) {
    if (!isObj(p) || typeof p.id !== 'string' || !p.id) { reasons.add('invalid-part-instance'); continue; }
    if (byId.has(p.id)) { reasons.add('duplicate-instance-id'); continue; }
    byId.set(p.id, p);
  }
  const ids = [...byId.keys()].sort(byString);

  const defById = new Map(), boxById = new Map(), sigById = new Map(), connById = new Map();
  for (const id of ids) {
    const p = byId.get(id);
    const def = getDef(catalog, p.part);
    if (!def) { reasons.add('missing-definition'); continue; }
    let boxes, sig, conn;
    try { boxes = partBoxes(p, def); sig = boxesSignature(boxes); }
    catch { reasons.add('geometry-failed'); continue; }
    try { conn = partConnectors(p, def); }
    catch { reasons.add('connector-failed'); continue; }
    if (!Array.isArray(conn.studs) || !Array.isArray(conn.receptors)) {
      reasons.add('connector-failed');
      continue;
    }
    defById.set(id, def);
    boxById.set(id, boxes);
    sigById.set(id, sig);
    connById.set(id, conn);
  }
  const validIds = [...defById.keys()].sort(byString);

  const uf = unionFind(validIds);
  const degree = new Map(validIds.map((id) => [id, 0]));
  let snapContactCount = 0;

  for (let i = 0; i < validIds.length; i++) {
    for (let j = i + 1; j < validIds.length; j++) {
      const aId = validIds[i], bId = validIds[j];
      const a = byId.get(aId), b = byId.get(bId);
      const defA = defById.get(aId), defB = defById.get(bId);
      const boxA = boxById.get(aId), boxB = boxById.get(bId);
      const connA = connById.get(aId), connB = connById.get(bId);

      // 3D interpenetration (real collision, connector envelopes respected)
      let hit = null;
      try {
        hit = partsCollide(a, defA, boxA, b, defB, boxB, { connA, connB });
      } catch {
        reasons.add('collision-check-failed');
      }
      if (hit) {
        reasons.add('interpenetration');
        unsupported.push({ a: aId, b: bId, kind: 'penetration' });
      }

      const cls = classifyPair(a, defA, sigById.get(aId), connA, b, defB, connB);
      if (cls.error) {
        reasons.add('connector-check-failed');
        continue;
      }
      if (cls.connected) {
        uf.union(aId, bId);
        degree.set(aId, degree.get(aId) + 1);
        degree.set(bId, degree.get(bId) + 1);
        snapContactCount += cls.rigid;
        edges.push({ a: aId, b: bId, kind: cls.kind, count: cls.rigid || 1 });
      } else if (!hit && boxesTouch(boxA, boxB)) {
        // AABB face-touch / near-neighbour without a real connector: NOT a snap.
        unsupported.push({ a: aId, b: bId, kind: 'face-touch' });
        reasons.add('face-touch');
      }
    }
  }

  for (const id of validIds) if (degree.get(id) === 0) reasons.add('floating-part');

  const compMap = new Map();
  for (const id of validIds) {
    const root = uf.find(id);
    if (!compMap.has(root)) compMap.set(root, []);
    compMap.get(root).push(id);
  }
  const connectedComponents = [...compMap.values()]
    .map((list) => list.slice().sort(byString))
    .sort((x, y) => byString(x[0], y[0]));
  edges.sort((x, y) => byString(x.a, y.a) || byString(x.b, y.b) || byString(x.kind, y.kind));
  unsupported.sort((x, y) => byString(x.a, y.a) || byString(x.b, y.b) || byString(x.kind, y.kind));

  return {
    connectionEdges: edges,
    connectedComponents,
    snapContactCount,
    unsupportedContacts: unsupported,
    reasons: [...reasons].sort(byString),
  };
}

/** Evaluate one materialized candidate model into the compact evidence record. */
function evaluateOne(candModel, catalog, baselineReport, id, changes) {
  const phys = physicalChecks(candModel, catalog, baselineReport);
  const graph = buildGraph(candModel, catalog);
  const all = new Set([...phys, ...graph.reasons]);
  const physicalValid = ![...all].some((code) => PHYSICAL_FAILURE.has(code));
  return {
    id,
    ...(changes !== null ? { changes: clone(changes) } : {}),
    connectionEdges: graph.connectionEdges,
    connectedComponents: graph.connectedComponents,
    snapContactCount: graph.snapContactCount,
    unsupportedContacts: graph.unsupportedContacts,
    physicalValid,
    reasons: [...all].sort(byString),
  };
}

// ───────────────────────────────────────────── public API

/**
 * Build the global connector graph for a baseline plus every bounded candidate.
 *
 * @param {object} model baseline draft (read-only)
 * @param {object} catalog merged catalog `{parts, colors}` (read-only)
 * @param {Array<object>} candidateModelsOrHypotheses full models or `{id,changes}` hypotheses
 * @param {object} options `{ maxCandidates?:number }`
 * @returns {object} compact, deterministic evidence shell
 */
export function evaluateGlobalConnections(model, catalog, candidateModelsOrHypotheses, options = {}) {
  const errors = [], warnings = [];
  const out = {
    format: GLOBAL_CONNECTIONS_FORMAT,
    ok: true,
    errors,
    warnings,
    truncated: false,
    baseline: null,
    candidates: [],
    stats: {},
    limitations: LIMITATIONS,
    identityAccepted: false,
    applied: 0,
  };

  if (!isObj(model) || !Array.isArray(model.parts)) {
    errors.push({ code: 'invalid-model', msg: 'model 必须是含 parts 数组的对象' });
    out.ok = false;
    return out;
  }
  if (!isObj(catalog) || !isObj(catalog.parts)) {
    errors.push({ code: 'invalid-catalog', msg: 'catalog 必须是含 parts 对象的对象' });
    out.ok = false;
    return out;
  }
  const list = Array.isArray(candidateModelsOrHypotheses) ? candidateModelsOrHypotheses : [];
  const maxCandidates = Number.isInteger(options.maxCandidates) && options.maxCandidates > 0
    ? options.maxCandidates : 64;
  const selected = list.slice(0, maxCandidates);
  if (list.length > selected.length) out.truncated = true;

  let baselineReport;
  try {
    baselineReport = validate(clone(model), catalog, STRICT_OPTS);
  } catch (e) {
    baselineReport = { ok: false, errors: [{ code: 'validate-failed', msg: String(e?.message || e) }], warnings: [], info: [] };
    warnings.push({ code: 'baseline-validate-failed', msg: '基线严格校验执行失败，候选按无基线问题比较' });
  }
  if (baselineReport.errors?.length) {
    warnings.push({ code: 'baseline-invalid', msg: '基线自身含结构错误；候选只按新增问题判定' });
  }

  out.baseline = evaluateOne(model, catalog, baselineReport, 'baseline', null);

  for (let idx = 0; idx < selected.length; idx++) {
    const cand = selected[idx];
    const fallbackId = isObj(cand) && typeof cand.id === 'string' ? cand.id : `candidate-${idx}`;
    try {
      let candModel, changes = null;
      if (isObj(cand) && Array.isArray(cand.parts)) {
        candModel = clone(cand);
      } else if (isObj(cand) && Array.isArray(cand.changes)) {
        changes = cand.changes;
        candModel = applyChanges(model, cand.changes);
      } else {
        throw new Error('候选必须是完整模型或含 changes 的假设');
      }
      const id = isObj(cand) && typeof cand.id === 'string' ? cand.id : fallbackId;
      out.candidates.push(evaluateOne(candModel, catalog, baselineReport, id, changes));
    } catch (e) {
      warnings.push({ code: 'candidate-materialize-failed', msg: `${fallbackId}: ${e?.message || String(e)}` });
      out.candidates.push({
        id: fallbackId,
        connectionEdges: [],
        connectedComponents: [],
        snapContactCount: 0,
        unsupportedContacts: [],
        physicalValid: false,
        reasons: ['invalid-candidate'],
      });
    }
  }

  out.stats = {
    candidates: out.candidates.length,
    physicalValid: out.candidates.filter((c) => c.physicalValid).length,
    physicalInvalid: out.candidates.filter((c) => !c.physicalValid).length,
    baselineComponents: out.baseline.connectedComponents.length,
    baselineSnapContacts: out.baseline.snapContactCount,
    truncated: out.truncated,
  };
  // shell compatibility: hypotheses carry the same compact graph evidence
  out.hypotheses = out.candidates;
  return out;
}

export default evaluateGlobalConnections;
