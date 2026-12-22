/**
 * Phase 45 A: strict physical evaluation of one atomic structural hypothesis.
 *
 * A hypothesis is replayed exactly as the shared contract defines it:
 *   baseline clone → delete `removeIds` → append `addParts` in order → the
 *   production `recompute` is applied; untouched baseline instances stay
 *   byte-identical (never re-posed, never re-declared).
 *
 * Every trial must pass, fail-closed:
 *   - instance/field hygiene of the added parts (rigid catalogue geometry,
 *     valid placed coordinates, real `snapPart` connection, no fabricated
 *     lock/confirmed/identity fields; colour is only an estimate);
 *   - no dangling references (remaining parts, model-level containers,
 *     declared collision pairs) to removed instances and freshly unique ids
 *     for added ones (a removed id is never reused);
 *   - baseline locks: only a *pure* `snap-parent` automatic protection may be
 *     touched, and only by clutching a **free** parent endpoint of that
 *     protected parent while every original contact of untouched instances is
 *     kept. Any explicit/manual/confirmed/unknown/field lock keeps the strict
 *     exact contact rule: its contact set must not change at all;
 *   - `snapIndexCheck` on every candidate instance, real connector isolation
 *     checks, removal must not split a baseline connector component, added
 *     parts must all reach the remaining baseline assembly;
 *   - 3D collision of every added part against the whole candidate model;
 *   - production `validate(..., STRICT_OPTS)` with the exact "new errors /
 *     new warnings / new unverified info" comparison (no threshold relaxed);
 *   - production `recompute` fixed point on added parts and geometry stability
 *     of every untouched instance;
 *   - no-op rejection when the candidate is physically identical to baseline.
 *
 * Pure, synchronous, deterministic and read-only.
 */
import { validate } from '../core.js';
import { recompute } from '../assembly/mounts.js';
import { partBoxes } from '../collision/boxes.js';
import { partsCollide } from '../collision/sweep.js';
import { connectorPairMatches, partConnectors } from '../connectors/matching.js';
import { STRICT_OPTS, extras, finiteDefinition, snapIndexCheck } from '../convert/trial-substitutions.js';
import {
  boxesSignature,
  byString,
  clone,
  connectorsSignature,
  getDef,
  isObj,
  validPlacedCoords,
} from './group-geometry.js';
import { hypothesisGeometrySupported } from './part-hypotheses-candidates.js';
import { isPureSnapDependencyLock } from './part-hypotheses-locks.js';

export const STRUCTURE_EVAL_LIMITS = Object.freeze({
  maxRemoved: 2,
  maxAdded: 2,
});

const ALLOWED_ADDED_KEYS = new Set(['id', 'part', 'color', 'at', 'rot', 'up', 'snot', 'snap', 'step']);
const ALLOWED_ADDED_SNAP_KEYS = new Set(['on', 'stud', 'receptor']);
const sample = (arr, n = 6) => arr.slice(0, n).join(', ') + (arr.length > n ? ` …(+${arr.length - n})` : '');

function reject(code, msg, partId) {
  const out = { ok: false, code, msg };
  if (typeof partId === 'string' && partId) out.partId = partId;
  return out;
}

/**
 * Connector / box lookup graph over a concrete parts array. Connectors, boxes,
 * matched connector pairs and their signatures are memoized per instance id so
 * repeated pair probes stay cheap and deterministic.
 */
export function createConnGraph(parts, catalog) {
  const byId = new Map();
  for (const p of Array.isArray(parts) ? parts : []) {
    if (isObj(p) && typeof p.id === 'string' && p.id && !byId.has(p.id)) byId.set(p.id, p);
  }
  const defCache = new Map();
  const connCache = new Map();
  const boxCache = new Map();
  const boxSigCache = new Map();
  const connSigCache = new Map();
  const pairCache = new Map();

  const defOf = (id) => {
    if (!defCache.has(id)) {
      const p = byId.get(id);
      defCache.set(id, p ? (getDef(catalog, p.part) || null) : null);
    }
    return defCache.get(id);
  };
  const connOf = (id) => {
    if (!connCache.has(id)) {
      const p = byId.get(id);
      const def = defOf(id);
      let conn = null;
      if (p && def) { try { conn = partConnectors(p, def); } catch { conn = null; } }
      connCache.set(id, conn);
    }
    return connCache.get(id);
  };
  const boxOf = (id) => {
    if (!boxCache.has(id)) {
      const p = byId.get(id);
      const def = defOf(id);
      let boxes = null;
      if (p && def) { try { boxes = partBoxes(p, def); } catch { boxes = null; } }
      boxCache.set(id, boxes);
    }
    return boxCache.get(id);
  };
  const boxSigOf = (id) => {
    if (!boxSigCache.has(id)) {
      const boxes = boxOf(id);
      boxSigCache.set(id, boxes === null ? null : boxesSignature(boxes));
    }
    return boxSigCache.get(id);
  };
  const connSigOf = (id) => {
    if (!connSigCache.has(id)) {
      const conn = connOf(id);
      connSigCache.set(id, conn === null ? null : connectorsSignature(conn));
    }
    return connSigCache.get(id);
  };
  /**
   * Matched connector pairs between idA and idB (both directions):
   *   dir 'ab' — idA stud `stud` ↔ idB receptor `receptor`
   *   dir 'ba' — idB stud `stud` ↔ idA receptor `receptor`
   */
  const pairsOf = (idA, idB) => {
    const key = `${idA}\u0000${idB}`;
    if (pairCache.has(key)) return pairCache.get(key);
    const out = [];
    const ca = connOf(idA);
    const cb = connOf(idB);
    if (ca && cb) {
      try {
        for (const s of ca.studs || []) {
          for (const r of cb.receptors || []) {
            if (connectorPairMatches(s, r)) out.push({ dir: 'ab', stud: s.index, receptor: r.index });
          }
        }
        for (const s of cb.studs || []) {
          for (const r of ca.receptors || []) {
            if (connectorPairMatches(s, r)) out.push({ dir: 'ba', stud: s.index, receptor: r.index });
          }
        }
      } catch {
        out.length = 0;
      }
    }
    pairCache.set(key, out);
    return out;
  };
  return {
    byId,
    ids: () => [...byId.keys()],
    defOf,
    connOf,
    boxOf,
    boxSigOf,
    connSigOf,
    pairsOf,
  };
}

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
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  return { find, union };
}

/**
 * Geometry-only world signature of a parts array (instance ids excluded):
 * used for no-op rejection and cross-candidate physical dedupe.
 */
export function physicalMultisetSignature(parts, graph) {
  const rows = [];
  for (const p of Array.isArray(parts) ? parts : []) {
    if (!isObj(p) || typeof p.id !== 'string') return null;
    const boxSig = graph.boxSigOf(p.id);
    const connSig = graph.connSigOf(p.id);
    if (boxSig === null || connSig === null) return null;
    // World geometry only: identical boxes + connectors + part number is the
    // same physical model regardless of instance ids or pose notation.
    rows.push([String(p.part), boxSig, connSig].join('|'));
  }
  rows.sort(byString);
  return rows.join('\n');
}

/**
 * Baseline graph facts the evaluator needs: matched-pair occupancy per parent
 * endpoint, connector components and the baseline physical signature.
 */
export function analyzeBaselineStructure(model, catalog) {
  const graph = createConnGraph(model.parts, catalog);
  const ids = graph.ids();
  const occupiedStuds = new Map();
  const occupiedReceptors = new Map();
  for (const pid of ids) {
    const studs = new Map();
    const receptors = new Map();
    for (const oid of ids) {
      if (oid === pid) continue;
      for (const pair of graph.pairsOf(pid, oid)) {
        if (pair.dir === 'ab') {
          if (!studs.has(pair.stud)) studs.set(pair.stud, oid);
        } else if (!receptors.has(pair.receptor)) {
          receptors.set(pair.receptor, oid);
        }
      }
    }
    occupiedStuds.set(pid, studs);
    occupiedReceptors.set(pid, receptors);
  }
  const uf = unionFind(ids);
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      if (graph.pairsOf(ids[i], ids[j]).length) uf.union(ids[i], ids[j]);
    }
  }
  const compMap = new Map();
  for (const id of ids) {
    const root = uf.find(id);
    if (!compMap.has(root)) compMap.set(root, []);
    compMap.get(root).push(id);
  }
  const components = [...compMap.values()].map((list) => list.slice().sort(byString));
  components.sort((a, b) => byString(a[0], b[0]));
  const componentOf = new Map();
  for (const comp of components) for (const id of comp) componentOf.set(id, comp[0]);
  let physicalSignatureCache = null;
  const physicalSignature = () => {
    if (physicalSignatureCache === null) physicalSignatureCache = physicalMultisetSignature(model.parts, graph);
    return physicalSignatureCache;
  };
  return {
    graph,
    ids,
    idSet: new Set(ids),
    occupiedStuds,
    occupiedReceptors,
    components,
    componentOf,
    physicalSignature,
  };
}

function findRemovedReference(model, removedSet) {
  const seen = new Set();
  const walk = (value, path, depth) => {
    if (depth > 8 || value === null || value === undefined) return null;
    if (typeof value === 'string') return removedSet.has(value) ? path : null;
    if (typeof value !== 'object') return null;
    if (seen.has(value)) return null;
    seen.add(value);
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const hit = walk(value[i], `${path}[${i}]`, depth + 1);
        if (hit) return hit;
      }
      return null;
    }
    for (const key of Object.keys(value).sort(byString)) {
      const hit = walk(value[key], `${path}.${key}`, depth + 1);
      if (hit) return hit;
    }
    return null;
  };
  if (!isObj(model)) return null;
  for (const key of Object.keys(model).sort(byString)) {
    if (key === 'parts') continue;
    const hit = walk(model[key], key, 1);
    if (hit) return hit;
  }
  return null;
}

/**
 * Evaluate one structural candidate { kind, removeIds, addParts }.
 *
 * @returns {{ok:true, reasons:string[]}|{ok:false, code:string, msg:string,
 *   partId?:string}}
 */
export function evaluateStructureCandidate({
  model,
  catalog,
  baselineReport,
  baselineContext,
  baselineStructure,
  candidate,
  locks,
  fieldGuard,
  limits = STRUCTURE_EVAL_LIMITS,
}) {
  if (fieldGuard?.active || fieldGuard?.bailed) {
    return reject('field-constraints-unverified', '字段约束守卫处于激活状态，结构性增删无法由字段增量独立核验');
  }
  if (!isObj(candidate)) return reject('invalid-candidate', '候选必须是对象');
  const removeRaw = candidate.removeIds;
  const addRaw = candidate.addParts;
  if (!Array.isArray(removeRaw) || !Array.isArray(addRaw)) {
    return reject('invalid-candidate', '候选必须包含 removeIds 与 addParts 数组');
  }
  if (removeRaw.length > limits.maxRemoved || addRaw.length > limits.maxAdded) {
    return reject('candidate-scope-exceeded', `候选超出 1–${limits.maxRemoved} 件拆除 / 1–${limits.maxAdded} 件重拼的小区域范围`);
  }
  if (removeRaw.length + addRaw.length === 0) return reject('invalid-candidate', '候选既未移除也未新增任何零件');
  if (!Array.isArray(candidate.evidence) || candidate.evidence.length === 0) {
    // evidence is enforced by the dispatcher; direct calls must still fail closed
    return reject('no-evidence', '候选缺少证据提示，禁止无证据试算');
  }

  const removedSet = new Set();
  const removeIds = [];
  for (const id of removeRaw) {
    if (typeof id !== 'string' || !id || removedSet.has(id)) {
      return reject('invalid-candidate', 'removeIds 必须是互不重复的实例 id');
    }
    if (!baselineContext.byId.has(id)) return reject('unknown-remove-id', `移除目标 ${id} 不存在于基线`, id);
    removedSet.add(id);
    removeIds.push(id);
  }

  const lockState = (id) => {
    if (!locks || typeof locks.has !== 'function' || !locks.has(id)) return 'none';
    return isPureSnapDependencyLock(locks, id) ? 'auto' : 'strict';
  };

  for (const id of removeIds) {
    if (lockState(id) === 'strict') {
      return reject('locked-target', `${id} 被显式/确认/无法核验的锁保护，禁止移除：${locks.get(id)}`, id);
    }
  }

  // —— added part hygiene ——
  const baselineIds = baselineStructure.idSet;
  const addIds = new Set();
  for (const a of addRaw) {
    if (!isObj(a)) return reject('invalid-add-part', '新增零件必须是完整零件对象');
    if (typeof a.id !== 'string' || !a.id) return reject('invalid-add-part', '新增零件缺少合法 id');
    if (baselineIds.has(a.id) || removedSet.has(a.id) || addIds.has(a.id)) {
      return reject('invalid-add-id', `新增零件 id ${a.id} 与既有实例冲突或复用了被移除的 id`, a.id);
    }
    for (const key of Object.keys(a)) {
      if (!ALLOWED_ADDED_KEYS.has(key)) {
        return reject('forbidden-add-field', `新增零件 ${a.id} 含不允许的字段 ${key}（不得携带锁/确认/身份/证据字段）`, a.id);
      }
    }
    if (typeof a.part !== 'string' || !a.part) return reject('invalid-add-part', `新增零件 ${a.id} 缺少件号`, a.id);
    const def = getDef(catalog, a.part);
    if (!def) return reject('candidate-def-missing', `新增零件 ${a.id} 的件号 ${a.part} 不在目录中`, a.id);
    if (!hypothesisGeometrySupported(a, def) || !finiteDefinition(a, def)) {
      return reject('candidate-geometry-unsupported', `新增零件 ${a.id}（${a.part}）不是可自动求解的刚性几何`, a.id);
    }
    if (!validPlacedCoords(a, def)) return reject('invalid-placed-coords', `新增零件 ${a.id} 的坐标/层高不合法`, a.id);
    if (!Number.isInteger(a.color) || a.color < 0) {
      return reject('invalid-add-color', `新增零件 ${a.id} 的颜色必须是整数色号（仅估计值，不代表确认）`, a.id);
    }
    if (!Number.isInteger(a.step) || a.step < 1) return reject('invalid-add-step', `新增零件 ${a.id} 的 step 必须是 ≥1 的整数`, a.id);
    if (!isObj(a.snap) || typeof a.snap.on !== 'string' || !a.snap.on) {
      return reject('missing-add-snap', `新增零件 ${a.id} 必须声明真实 snap 父件扣合`, a.id);
    }
    for (const key of Object.keys(a.snap)) {
      if (!ALLOWED_ADDED_SNAP_KEYS.has(key)) {
        return reject('forbidden-add-field', `新增零件 ${a.id} 的 snap 含不允许的字段 ${key}`, a.id);
      }
    }
    if (!Number.isInteger(a.snap.stud) || a.snap.stud < 0 || !Number.isInteger(a.snap.receptor) || a.snap.receptor < 0) {
      return reject('invalid-add-snap', `新增零件 ${a.id} 的 snap 必须同时给出非负整数 stud/receptor`, a.id);
    }
    addIds.add(a.id);
  }

  // —— replay: baseline clone → delete removeIds → append addParts in order ——
  const candModel = clone(model);
  candModel.parts = candModel.parts.filter((p) => !(isObj(p) && typeof p.id === 'string' && removedSet.has(p.id)));
  for (const a of addRaw) candModel.parts.push(clone(a));
  if (candModel.parts.length !== model.parts.length - removeIds.length + addRaw.length) {
    return reject('invalid-candidate', '回放后的实例数量与候选不一致');
  }
  const candIdSet = new Set();
  for (const p of candModel.parts) {
    if (isObj(p) && typeof p.id === 'string' && p.id) candIdSet.add(p.id);
  }
  for (const a of addRaw) {
    if (a.snap.on === a.id) return reject('dangling-reference', `新增零件 ${a.id} 不能把自身声明为 snap 父件`, a.id);
    if (removedSet.has(a.snap.on) || !candIdSet.has(a.snap.on)) {
      return reject('dangling-reference', `新增零件 ${a.id} 的 snap.on 指向不存在/被移除的实例 ${a.snap.on}`, a.id);
    }
  }
  for (const p of candModel.parts) {
    if (!isObj(p) || addIds.has(p.id)) continue;
    if (isObj(p.snap) && typeof p.snap.on === 'string'
      && (removedSet.has(p.snap.on) || !candIdSet.has(p.snap.on))) {
      return reject('dangling-reference', `${p.id} 的 snap.on 指向被移除/不存在实例 ${p.snap.on}`, p.id);
    }
    if (typeof p.mount === 'string' && removedSet.has(p.mount)) {
      return reject('dangling-reference', `${p.id} 的 mount 指向被移除实例 ${p.mount}`, p.id);
    }
    if (typeof p.subassemblyAnchor === 'string' && removedSet.has(p.subassemblyAnchor)) {
      return reject('dangling-reference', `${p.id} 的 subassemblyAnchor 指向被移除实例 ${p.subassemblyAnchor}`, p.id);
    }
  }
  if (removeIds.length) {
    const danglingPath = findRemovedReference(model, removedSet);
    if (danglingPath) {
      return reject('dangling-reference', `模型字段 ${danglingPath} 仍引用被移除实例（模块/机构/支撑/碰撞声明等结构引用不能靠删除实例消除）`);
    }
  }

  const candGraph = createConnGraph(candModel.parts, catalog);
  for (const a of addRaw) {
    if (!candGraph.defOf(a.id) || !candGraph.connOf(a.id) || !candGraph.boxOf(a.id)) {
      return reject('candidate-geometry-failed', `新增零件 ${a.id} 的候选几何/连接器构造失败`, a.id);
    }
  }

  // —— lock / contact invariants ——
  for (const id of baselineStructure.ids) {
    if (removedSet.has(id)) continue;
    const state = lockState(id);
    if (state === 'none') continue;
    const basePart = baselineContext.byId.get(id);
    if (state === 'strict') {
      for (const rid of removeIds) {
        const pairs = baselineStructure.graph.pairsOf(id, rid);
        const removedPart = baselineContext.byId.get(rid);
        const snapDep = (isObj(basePart.snap) && basePart.snap.on === rid)
          || (isObj(removedPart?.snap) && removedPart.snap.on === id);
        if (pairs.length || snapDep) {
          return reject('frozen-contact-changed', `严格锁定件 ${id} 的既有接触因移除 ${rid} 而变化`, id);
        }
      }
      for (const a of addRaw) {
        if (a.snap.on === id || candGraph.pairsOf(id, a.id).length) {
          return reject('frozen-contact-changed', `严格锁定件 ${id} 的接触端点不得因新增 ${a.id} 改变`, id);
        }
      }
      continue;
    }
    // Pure snap-parent automatic protection: the protected parent itself stays
    // untouched; an added part may only clutch a FREE parent endpoint, so all
    // original contacts stay intact.
    const studOcc = baselineStructure.occupiedStuds.get(id) || new Map();
    const recOcc = baselineStructure.occupiedReceptors.get(id) || new Map();
    for (const a of addRaw) {
      for (const pair of candGraph.pairsOf(id, a.id)) {
        if (pair.dir === 'ab') {
          const owner = studOcc.get(pair.stud);
          if (owner && !removedSet.has(owner)) {
            return reject('auto-protected-anchor-occupied',
              `自动保护父件 ${id} 的凸点 #${pair.stud} 已被 ${owner} 占用，新增 ${a.id} 不得复用`, a.id);
          }
        } else {
          const owner = recOcc.get(pair.receptor);
          if (owner && !removedSet.has(owner)) {
            return reject('auto-protected-anchor-occupied',
              `自动保护父件 ${id} 的底孔 #${pair.receptor} 已被 ${owner} 占用，新增 ${a.id} 不得复用`, a.id);
          }
        }
      }
      if (a.snap.on === id) {
        const owner = studOcc.get(a.snap.stud);
        if (owner && !removedSet.has(owner)) {
          return reject('auto-protected-anchor-occupied',
            `新增 ${a.id} 声明扣在自动保护父件 ${id} 的已占用凸点 #${a.snap.stud}（${owner}）`, a.id);
        }
      }
    }
  }
  for (const a of addRaw) {
    if (lockState(a.snap.on) === 'strict') {
      return reject('frozen-contact-changed',
        `新增 ${a.id} 不得扣在被显式/严格保护/无法核验的父件 ${a.snap.on} 上`, a.id);
    }
  }

  // —— real snap index / interface check on every candidate instance ——
  for (const p of candModel.parts) {
    const def = candGraph.defOf(p.id);
    const conn = candGraph.connOf(p.id);
    if (!def || !conn) {
      return reject(addIds.has(p.id) ? 'candidate-geometry-failed' : 'candidate-def-missing',
        `${p.id} 缺少可用目录定义/连接器`, p.id);
    }
    let broken;
    try {
      broken = snapIndexCheck(candModel, catalog, p, def, conn);
    } catch (e) {
      return reject('snap-index-failed', `${p.id} 扣位核验异常：${e?.message || String(e)}`, p.id);
    }
    if (Array.isArray(broken) && broken.length) {
      return reject('snap-index-broken', `${p.id} 扣位索引/接口损坏：${sample(broken)}`, p.id);
    }
  }

  // —— isolation / connectivity ——
  const candIdsList = candModel.parts.filter((p) => isObj(p) && typeof p.id === 'string').map((p) => p.id);
  for (const a of addRaw) {
    let hasPair = false;
    for (const id of candIdsList) {
      if (id !== a.id && candGraph.pairsOf(a.id, id).length) { hasPair = true; break; }
    }
    if (!hasPair) {
      return reject('isolated-add-part', `新增零件 ${a.id} 未与任何零件形成真实连接器扣合（孤立）`, a.id);
    }
  }
  const uf = unionFind(candIdsList);
  for (let i = 0; i < candIdsList.length; i++) {
    for (let j = i + 1; j < candIdsList.length; j++) {
      if (candGraph.pairsOf(candIdsList[i], candIdsList[j]).length) uf.union(candIdsList[i], candIdsList[j]);
    }
  }
  for (const a of addRaw) {
    const root = uf.find(a.id);
    const reachesBaseline = candIdsList.some((id) => !addIds.has(id) && uf.find(id) === root);
    if (!reachesBaseline) {
      return reject('disconnected-add-part', `新增零件 ${a.id} 所在扣合分量未连到基线装配`, a.id);
    }
  }
  for (const comp of baselineStructure.components) {
    const remaining = comp.filter((id) => !removedSet.has(id));
    if (remaining.length <= 1) continue;
    const root = uf.find(remaining[0]);
    for (const id of remaining.slice(1)) {
      if (uf.find(id) !== root) {
        return reject('isolation', `移除后原扣合连通分量被拆散成孤立部分：${sample(remaining)}`);
      }
    }
  }

  // —— 3D collision of every added part against the whole candidate model ——
  for (const a of addRaw) {
    const aDef = candGraph.defOf(a.id);
    const aBox = candGraph.boxOf(a.id);
    const aConn = candGraph.connOf(a.id);
    for (const other of candModel.parts) {
      if (!isObj(other) || other.id === a.id) continue;
      const oDef = candGraph.defOf(other.id);
      const oBox = candGraph.boxOf(other.id);
      const oConn = candGraph.connOf(other.id);
      if (!oDef || !oBox || !oConn) return reject('candidate-def-missing', `${other.id} 缺少目录定义/连接器`, other.id);
      let hit;
      try {
        hit = partsCollide(a, aDef, aBox, other, oDef, oBox, { connA: aConn, connB: oConn });
      } catch (e) {
        return reject('collision-check-failed', `${a.id}/${other.id} 碰撞核验失败：${e?.message || String(e)}`, a.id);
      }
      if (hit) return reject('collision', `${a.id} 与 ${other.id} 实体穿模 [${hit.join(',')}]`, a.id);
    }
  }

  // —— production strict validation (no threshold relaxed) ——
  let report;
  try {
    report = validate(clone(candModel), catalog, STRICT_OPTS);
  } catch (e) {
    return reject('candidate-validation-failed', `候选全量校验异常：${e?.message || String(e)}`);
  }
  const newErrors = extras(report.errors, baselineReport.errors);
  if (!report.ok || newErrors.length) {
    const codes = [...new Set((newErrors.length ? newErrors : report.errors || []).map((x) => x.code))].sort(byString);
    return reject('new-structural-error', `候选引入结构错误：${sample(codes)}`);
  }
  const newWarnings = extras(report.warnings, baselineReport.warnings);
  if (newWarnings.length) {
    const codes = [...new Set(newWarnings.map((x) => x.code))].sort(byString);
    return reject('new-structural-warning', `候选引入结构/支撑/接缝/装配告警：${sample(codes)}`);
  }
  const uncertain = extras(report.info, baselineReport.info).filter((x) => /unverified|uncertain|undecided/i.test(x.code || ''));
  if (uncertain.length) {
    const codes = [...new Set(uncertain.map((x) => x.code))].sort(byString);
    return reject('unverified-motion', `候选运动/几何未核实：${sample(codes)}`);
  }

  // —— production recompute: fixed point on added parts, stable untouched parts ——
  if (baselineContext.recompError) {
    return reject('baseline-recompute-failed', `基线装配重算失败，无法完成真实支撑回放：${baselineContext.recompError}`);
  }
  let candRecomp;
  try {
    candRecomp = recompute(clone(candModel), catalog);
  } catch (e) {
    return reject('candidate-recompute-failed', `候选装配重算失败：${e?.code || e?.message || String(e)}`);
  }
  const recompById = new Map();
  for (const p of candRecomp.parts || []) {
    if (isObj(p) && typeof p.id === 'string' && !recompById.has(p.id)) recompById.set(p.id, p);
  }
  if (recompById.size !== candModel.parts.length) {
    return reject('recompute-part-count', '装配重放后的实例数量与候选模型不一致');
  }
  for (const a of addRaw) {
    const rp = recompById.get(a.id);
    if (!rp) return reject('recompute-missing-target', `${a.id} 在装配重放后缺失`, a.id);
    const def = candGraph.defOf(a.id);
    let rBox;
    let rConn;
    try {
      rBox = boxesSignature(partBoxes(rp, def));
      rConn = connectorsSignature(partConnectors(rp, def));
    } catch (e) {
      return reject('recompute-candidate-geometry-failed', `${a.id} 装配重放后几何无效：${e?.message || String(e)}`, a.id);
    }
    if (rBox !== candGraph.boxSigOf(a.id) || rConn !== candGraph.connSigOf(a.id)
      || (rp.rot ?? 0) !== (a.rot ?? 0) || (rp.up || '+y') !== (a.up || '+y')) {
      return reject('recompute-target-drift', `${a.id} 经真实装配重放后位姿/接口漂移`, a.id);
    }
  }
  for (const [id, expected] of baselineContext.recompGeometry) {
    if (removedSet.has(id)) continue;
    const rp = recompById.get(id);
    const def = rp ? getDef(catalog, rp.part) : null;
    if (!rp || !def) return reject('recompute-missing-non-target', `装配重放后非目标 ${id} 缺失`, id);
    let got;
    try {
      got = boxesSignature(partBoxes(rp, def));
    } catch (e) {
      return reject('recompute-non-target-failed', `非目标 ${id} 装配重放几何失败：${e?.message || String(e)}`, id);
    }
    if (got !== expected.boxes) return reject('recompute-non-target-drift', `非目标 ${id} 经装配重放后发生几何漂移`, id);
  }

  // —— no-op: physically identical to baseline (only fresh ids / notation) ——
  const candSig = physicalMultisetSignature(candModel.parts, candGraph);
  if (candSig === null) return reject('candidate-geometry-failed', '候选物理签名构造失败');
  const baseSig = baselineStructure.physicalSignature();
  if (baseSig !== null && candSig === baseSig) {
    return reject('no-op-candidate', '候选与基线在真实几何/连接器世界空间上等价（仅实例 id 或声明记法不同）');
  }

  return {
    ok: true,
    reasons: [
      'real-connectors-preserved',
      'snap-indices-valid',
      'no-new-structural-issues',
      'recompute-stable',
      'lock-invariants-preserved',
    ],
  };
}
