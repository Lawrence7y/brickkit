/**
 * Deterministic repair proposals for vertical through-seams. Search has two
 * independent entrances: exact-cover retiling of incident wall tiles and of
 * ordinary pieces in the seam endpoint layers, plus an explicitly opted-in
 * one-stud endpoint replacement. Every proposal keeps its exact envelope by
 * default and must pass the full seam+motion validator.
 *
 * 普通件判定（本文件唯一的几何门槛）：目录字段白名单 + 单实体包围盒 + 直立实例语义，
 * 三者缺一不可。精选目录（`catalog/parts.json`）的砖/板没有额外字段，照原路径通过；
 * 合并目录（精选 + LDraw 实测 `catalog/parts-ldraw.json`）会给普通砖/板补一个数值 `studs`，
 * 这曾让整族在合并目录下彻底失效。现在只额外放行**可证满格**的数值 `studs`：
 * `studs === size[0]*size[1]`，且实算连接器恰好铺满整个顶面网格、只有 `antistud` 底孔、
 * 单实体盒尺寸与 `size/h` 一致。非满格（`studs < 面积`）、非数值、或仍带侧凸点/夹/杆/
 * 空洞/额外碰撞盒等特殊接口的件一律继续拒绝——特殊接口保护没有放宽。
 */
import { partBoxes, partConnectors, unionBox, validate } from '../core.js';
import { touchingSeamPairs, verticalThroughSeams } from '../audit/seam-core.js';

const VALIDATE_OPTIONS = Object.freeze({ seamAudit: true, motionAudit: true });
const EPS = 1e-7;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function issueCounts(report) {
  const errors = new Map();
  const warnings = new Map();
  const add = (map, key) => map.set(key, (map.get(key) || 0) + 1);
  for (const e of report.errors || []) add(errors, `${e.code}|${[...(e.parts || [])].sort().join(',')}`);
  for (const w of report.warnings || []) {
    if (w.code === 'vertical-through-seam') {
      const seam = seamDetails(w);
      add(warnings, seam ? `${w.code}|${seam.axis}|${seam.k}` : `${w.code}|${[...(w.parts || [])].sort().join(',')}`);
    } else add(warnings, `${w.code}|${[...(w.parts || [])].sort().join(',')}`);
  }
  return { errors, warnings };
}

function countCode(map, code) {
  let count = 0;
  for (const [key, n] of map) if (key.startsWith(`${code}|`)) count += n;
  return count;
}

function totalCount(map) {
  let count = 0;
  for (const n of map.values()) count += n;
  return count;
}

function safelyReferencesId(value, id) {
  if (value === id) return true;
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some((item) => safelyReferencesId(item, id));
  return Object.values(value).some((item) => safelyReferencesId(item, id));
}

const SIMPLE_DEF_KEYS = new Set(['name', 'zh', 'kind', 'size', 'h', 'category', 'ldrawOrigin', 'checked']);
const SIMPLE_INSTANCE_KEYS = new Set(['id', 'part', 'color', 'at', 'rot', 'up', 'snot', 'step', 'module', 'rootAt']);
/** LDraw 实测给普通砖/板补的顶凸点计数（合并目录专有字段）。 */
const MEASURED_STUDS_KEY = 'studs';
/** `simpleRectDefinition` 的按定义对象缓存：同一份目录会被逐对件反复查询。 */
const rectDefinitionCache = new WeakMap();

/**
 * 实测满格件：块/板 + 数值 `studs` 恰好等于顶面格数 + 实算连接器铺满整张顶面 + 只有底孔。
 *
 * 为什么要连连接器一起核对，而不是只信 `def.studs`：`studs` 只是 LDraw 数出来的**个数**，
 * 个数相同不等于铺满同一张网格（缺角补角、双层凸点都能凑出同一个数）。这里用
 * `partConnectors` 在原点姿态实算一遍，要求：
 *   · 顶凸点个数 === `size[0]*size[1]`，每个都必须带 `top-i,k` 标签且覆盖全部整数格；
 *   · 不允许任何侧凸点/杆/夹/孔/胎位类输出连接器；
 *   · 输入插孔只允许 `antistud`（普通砖/板只有底孔）；
 *   · `partBoxes` 只有一个实体盒，且长宽高与 `size/h` 完全相等（不是阶梯/斜面/空心外形）。
 * 任何一条不满足 → 不是普通件，保持拒绝。
 */
function fullStudRectangleDef(def) {
  if (typeof def.studs !== 'number' || !Number.isInteger(def.studs) || def.studs <= 0) return false;
  const [sx, sz] = def.size;
  const area = sx * sz;
  if (def.studs !== area) return false;
  const probe = { id: 'stud-probe', part: 'stud-probe', color: 0, at: [0, 0, 0], rot: 0, up: '+y' };
  const { studs, receptors } = partConnectors(probe, def);
  if (studs.length !== area) return false;
  const cells = new Set();
  for (const stud of studs) {
    if (stud.kind !== 'top') return false;
    const match = /^top-(\d+),(\d+)$/.exec(String(stud.label ?? ''));
    if (!match) return false;
    cells.add(`${match[1]},${match[2]}`);
  }
  if (cells.size !== area) return false;
  for (let i = 0; i < sx; i++) for (let k = 0; k < sz; k++) if (!cells.has(`${i},${k}`)) return false;
  if (receptors.some((receptor) => receptor.kind !== 'antistud')) return false;
  const boxes = partBoxes(probe, def);
  if (boxes.length !== 1) return false;
  const box = boxes[0];
  return same(box.x1 - box.x0, sx) && same(box.z1 - box.z0, sz) && same(box.y1 - box.y0, def.h);
}

/** 允许的目录分类：普通砖与普通板。`kind` 已经是 brick/plate，这里再用 `category` 兜一层——
 * `2429c01`「Hinge Plate 1×4 Swivel Complete」的 kind 就是 plate、字段也只有简单键，但 category 是
 * `hinge`：它是真正的特殊接口件，必须继续拒绝（目录字段不记它的旋转接口，只能靠分类挡住）。 */
const RECT_CATEGORIES = new Set(['brick', 'plate']);

function computeSimpleRectDefinition(def) {
  if (!def || typeof def !== 'object' || !['brick', 'plate'].includes(def.kind)
    || !Array.isArray(def.size) || def.size.length !== 2) return false;
  if (def.category !== undefined && !RECT_CATEGORIES.has(def.category)) return false;
  const extraKeys = Object.keys(def).filter((key) => !SIMPLE_DEF_KEYS.has(key));
  // 精选目录：没有任何额外字段 → 原路径直接通过（历史行为保持不变）。
  // 合并目录：只多一个数值 studs —— 仅当它可被证明「满格 + 纯底孔 + 单实体盒」时才放行。
  if (extraKeys.length > 0) {
    if (extraKeys.length !== 1 || extraKeys[0] !== MEASURED_STUDS_KEY) return false;
    if (!fullStudRectangleDef(def)) return false;
  }
  if (def.hollow || def.boxes || def.clips || def.sideFaces || def.sideRows) return false;
  return def.size.every((n) => Number.isInteger(n) && n > 0) && Number.isInteger(def.h) && def.h > 0;
}

function simpleRectDefinition(def) {
  if (!def || typeof def !== 'object') return false;
  const cached = rectDefinitionCache.get(def);
  if (cached !== undefined) return cached;
  const verdict = computeSimpleRectDefinition(def);
  rectDefinitionCache.set(def, verdict);
  return verdict;
}

/**
 * 目录定义的「普通满格矩形件」判据（导出仅供测试与文档核对）。
 *
 * 精选目录里没有额外字段的砖/板照旧通过；合并目录里只多一个数值 `studs` 的定义，
 * 仅当它可被证明满格（数值 === 面积，且实算连接器/实体盒复核一致）时才通过。
 * 特殊接口件（侧凸点/夹/杆/孔/空洞/额外碰撞盒、`kind: 'snot'` 等）一律 `false`。
 */
export function isPlainRectangleDefinition(def) {
  return simpleRectDefinition(def);
}

function uprightRoot(part) {
  if (part.up !== undefined && part.up !== '+y') return false;
  if (part.snot !== undefined && part.snot !== 0) return false;
  if (part.snap !== undefined || part.mount !== undefined) return false;
  if (part.rootAt !== undefined && (!Array.isArray(part.rootAt) || !Array.isArray(part.at)
    || part.rootAt.length !== 3 || part.at.length !== 3
    || part.rootAt.some((n, i) => !same(Number(n), Number(part.at[i]))))) return false;
  return true;
}

function plainRectPart(part, def, boxes, box) {
  if (!simpleRectDefinition(def) || !uprightRoot(part) || !box || boxes.length !== 1) return false;
  if (Object.keys(part).some((key) => !SIMPLE_INSTANCE_KEYS.has(key))) return false;
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)) return false;
  const rot = Number(part.rot ?? 0);
  if (![0, 90, 180, 270].includes(rot)) return false;
  const [w, d] = rot % 180 === 0 ? def.size : [def.size[1], def.size[0]];
  return same(box.x1 - box.x0, w) && same(box.z1 - box.z0, d) && same(box.y1 - box.y0, def.h);
}

function normalizedPart(p) {
  const copy = { ...p };
  delete copy.id;
  delete copy.part;
  delete copy.at;
  delete copy.rot;
  delete copy.rootAt;
  const stable = (value) => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, stable(value[key])]));
    }
    return value;
  };
  return JSON.stringify(stable(copy));
}

function pairUnion(a, b) {
  return {
    x0: Math.min(a.x0, b.x0), x1: Math.max(a.x1, b.x1),
    y0: Math.min(a.y0, b.y0), y1: Math.max(a.y1, b.y1),
    z0: Math.min(a.z0, b.z0), z1: Math.max(a.z1, b.z1),
  };
}

function same(a, b) { return Math.abs(a - b) < EPS; }

function tilesExactly(sideA, sideB, axis, plane) {
  if (!same(sideA.y0, sideB.y0) || !same(sideA.y1, sideB.y1)) return false;
  if (axis === 'x') {
    const depth = Math.min(sideA.z1, sideB.z1) - Math.max(sideA.z0, sideB.z0);
    const seamGap = Math.min(Math.abs(sideA.x1 - sideB.x0), Math.abs(sideB.x1 - sideA.x0));
    return depth > EPS && same(depth, sideA.z1 - sideA.z0) && same(depth, sideB.z1 - sideB.z0)
      && seamGap < EPS && (same(sideA.x1, plane) || same(sideB.x1, plane) || same(sideA.x0, plane) || same(sideB.x0, plane));
  }
  const width = Math.min(sideA.x1, sideB.x1) - Math.max(sideA.x0, sideB.x0);
  const seamGap = Math.min(Math.abs(sideA.z1 - sideB.z0), Math.abs(sideB.z1 - sideA.z0));
  return width > EPS && same(width, sideA.x1 - sideA.x0) && same(width, sideB.x1 - sideB.x0)
    && seamGap < EPS && (same(sideA.z1, plane) || same(sideB.z1, plane) || same(sideA.z0, plane) || same(sideB.z0, plane));
}

function sameGroupSemantics(a, b) {
  return a.color === b.color && (a.step ?? null) === (b.step ?? null)
    && (a.module ?? null) === (b.module ?? null)
    && normalizedPart(a) === normalizedPart(b);
}

function referencedOutside(model, ids) {
  const targets = new Set(ids);
  const parts = Array.isArray(model.parts) ? model.parts : [];
  for (const p of parts) {
    if (targets.has(p.id)) continue;
    for (const id of targets) if (safelyReferencesId(p, id)) return true;
  }
  for (const p of parts.filter((part) => targets.has(part.id))) {
    const withoutOwnId = { ...p };
    delete withoutOwnId.id;
    for (const id of targets) if (id !== p.id && safelyReferencesId(withoutOwnId, id)) return true;
  }
  const rest = { ...model, parts: undefined };
  for (const id of targets) if (safelyReferencesId(rest, id)) return true;
  return false;
}

function structuredSeams(entries, pairs) {
  if (!entries.length) return [];
  const groundY = Math.min(...entries.map((entry) => entry.box.y0));
  return verticalThroughSeams(entries, pairs, { groundY });
}

function seamSpan(finding, pairs, incidentIds) {
  const segments = pairs.filter((pair) => pair.axis === finding.axis && same(pair.k, finding.k)
    && incidentIds.has(pair.a) && incidentIds.has(pair.b));
  if (!segments.length) return null;
  return { u0: Math.min(...segments.map((p) => p.u0)), u1: Math.max(...segments.map((p) => p.u1)) };
}

function adjacentToSeamEndpoint(box, finding) {
  const nearTop = box.y1 >= finding.y1 - 1 - EPS && box.y0 <= finding.y1 + 1 + EPS;
  const nearBottom = box.y1 >= finding.y0 - 1 - EPS && box.y0 <= finding.y0 + 1 + EPS;
  return nearTop || nearBottom;
}

function overlapsSeamSpan(box, finding, span) {
  const lo = finding.axis === 'x' ? box.z0 : box.x0;
  const hi = finding.axis === 'x' ? box.z1 : box.x1;
  return Math.min(hi, span.u1) - Math.max(lo, span.u0) >= 0.5 - EPS;
}

function tilingOptions(target, seam, catalogRects, nodeBudget, maxTiles = 4, maxResults = 16) {
  const width = target.x1 - target.x0;
  const depth = target.z1 - target.z0;
  const height = target.y1 - target.y0;
  if (![width, depth, height].every((n) => Number.isInteger(n) && n > 0)) return { tilings: [], exhausted: false };
  const choices = [];
  for (const [partNo, def] of catalogRects) {
    if (!same(def.h, height)) continue;
    for (const [rot, w, d] of [[0, def.size[0], def.size[1]], [90, def.size[1], def.size[0]]]) {
      if (w > width || d > depth) continue;
      if (choices.some((c) => c.part === partNo && c.rot === rot)) continue;
      choices.push({ part: partNo, rot, w, d });
    }
  }
  choices.sort((a, b) => a.part.localeCompare(b.part) || a.rot - b.rot);
  const occupied = new Uint8Array(width * depth);
  const selected = [];
  const tilings = [];
  let nodes = 0;
  let exhausted = false;
  const covered = () => occupied.every(Boolean);
  const search = () => {
    if (tilings.length >= maxResults) return;
    if (++nodes > nodeBudget) { exhausted = true; return; }
    let cell = -1;
    for (let x = 0; x < width && cell < 0; x++) {
      for (let z = 0; z < depth; z++) {
        const idx = x * depth + z;
        if (!occupied[idx]) { cell = idx; break; }
      }
    }
    if (cell < 0) {
      const crosses = selected.some((p) => seam.axis === 'x'
        ? target.x0 + p.x < seam.k - EPS && target.x0 + p.x + p.w > seam.k + EPS
        : target.z0 + p.z < seam.k - EPS && target.z0 + p.z + p.d > seam.k + EPS);
      if (crosses) tilings.push(selected.map((p) => ({ ...p })));
      return;
    }
    if (selected.length >= maxTiles) return;
    const x = Math.floor(cell / depth), z = cell % depth;
    for (const choice of choices) {
      if (x + choice.w > width || z + choice.d > depth) continue;
      let fits = true;
      for (let dx = 0; dx < choice.w && fits; dx++) for (let dz = 0; dz < choice.d; dz++) {
        if (occupied[(x + dx) * depth + z + dz]) { fits = false; break; }
      }
      if (!fits) continue;
      for (let dx = 0; dx < choice.w; dx++) for (let dz = 0; dz < choice.d; dz++) occupied[(x + dx) * depth + z + dz] = 1;
      selected.push({ ...choice, x, z });
      search();
      selected.pop();
      for (let dx = 0; dx < choice.w; dx++) for (let dz = 0; dz < choice.d; dz++) occupied[(x + dx) * depth + z + dz] = 0;
      if (exhausted || tilings.length >= maxResults) return;
    }
  };
  search();
  if (tilings.length >= maxResults) exhausted = true;
  return { tilings, exhausted, nodes };
}

function compareCandidate(a, b) {
  return a.changes.removed.length - b.changes.removed.length
    || a.changes.edited.length - b.changes.edited.length
    || a.reason.seam.axis.localeCompare(b.reason.seam.axis)
    || a.reason.seam.k - b.reason.seam.k
    || a.reason.seam.y0 - b.reason.seam.y0
    || a.reason.parts.join('|').localeCompare(b.reason.parts.join('|'))
    || String(a.changes.replacement).localeCompare(String(b.changes.replacement));
}

function hasNewIssues(before, after) {
  for (const [key, count] of after.errors) if (count > (before.errors.get(key) || 0)) return true;
  for (const [key, count] of after.warnings) if (count > (before.warnings.get(key) || 0)) return true;
  return false;
}

function isUseful(before, after) {
  return countCode(after.warnings, 'vertical-through-seam') < countCode(before.warnings, 'vertical-through-seam');
}

function seamDetails(warning) {
  // validate's stable structured fields currently carry the incident IDs while
  // the shared audit's axis/plane/interval are included in its message text.
  const match = String(warning.msg || '').match(/(?:^|\s)([xz])=(-?\d+(?:\.\d+)?)\s+处存在.*?y\s+(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?)/);
  return match ? { axis: match[1], k: Number(match[2]), y0: Number(match[3]), y1: Number(match[4]), parts: warning.parts || [] } : null;
}

/**
 * Propose exact-envelope wall-course re-tilings for vertical through-seams.
 * Every candidate is run through the same full physical validator as validate
 * with both seam and motion audits enabled.
 */
/**
 * @param {object} model BrickKit model (never mutated)
 * @param {object} catalog merged part/color catalog
 * @param {{lockedIds?:string[],maxCandidates?:number,maxEvaluations?:number,maxExternalExpansion?:0|1}} options
 */
export function proposeSeamRepairs(model, catalog, {
  lockedIds = [], maxCandidates = 5, maxEvaluations = 64, maxExternalExpansion = 0,
} = {}) {
  if (!Number.isInteger(maxCandidates) || maxCandidates < 0) throw new TypeError('maxCandidates 必须是非负整数');
  if (!Number.isInteger(maxEvaluations) || maxEvaluations < 0) throw new TypeError('maxEvaluations 必须是非负整数');
  if (![0, 1].includes(maxExternalExpansion)) throw new TypeError('maxExternalExpansion 只能是 0 或 1');
  if (!Array.isArray(lockedIds) || !lockedIds.every((id) => typeof id === 'string')) throw new TypeError('lockedIds 必须是字符串数组');
  if (!model || typeof model !== 'object' || !Array.isArray(model.parts) || !catalog?.parts) throw new TypeError('需要有效模型与 catalog.parts');

  const source = clone(model);
  const baselineReport = validate(source, catalog, VALIDATE_OPTIONS);
  const baseline = issueCounts(baselineReport);
  const locked = new Set(lockedIds);
  const boxed = source.parts.map((part) => {
    const def = catalog.parts[part.part];
    const boxes = def ? partBoxes(part, def) : [];
    return { part, def, boxes, box: boxes.length ? unionBox(boxes) : null };
  });
  const auditEntries = boxed.filter(({ box }) => box).map(({ part, def, boxes, box }) => ({ id: part.id, part, def, boxes, box, up: part.up || '+y' }));
  const auditPairs = touchingSeamPairs(auditEntries);
  const findings = structuredSeams(auditEntries, auditPairs);
  const catalogRects = Object.entries(catalog.parts)
    .filter(([, def]) => simpleRectDefinition(def))
    .sort(([a], [b]) => a.localeCompare(b));
  const proposals = new Map();
  let evaluations = 0;
  let truncated = false;
  const diagnostics = { baseline: { errors: totalCount(baseline.errors), warnings: totalCount(baseline.warnings), verticalThroughSeams: findings.length }, generated: 0, searchNodes: 0, rejected: { locked: 0, incompatible: 0, incompatibleReasons: { geometry: 0, semantics: 0, references: 0 }, incompatibleExamples: [], invalid: 0, noImprovement: 0 }, status: findings.length ? 'search' : 'no-through-seam' };
  const maxSearchNodes = Math.max(128, maxEvaluations * 64);

  outer: for (const finding of findings) {
    const ids = new Set(finding.parts || []);
    const incident = boxed.filter(({ part, box }) => box && ids.has(part.id));
    const span = seamSpan(finding, auditPairs, ids);
    const endpointExternal = span ? boxed.filter(({ part, def, boxes, box }) => box && !ids.has(part.id)
      && plainRectPart(part, def, boxes, box) && adjacentToSeamEndpoint(box, finding)
      && overlapsSeamSpan(box, finding, span)) : [];
    const pairs = [];
    const pairSeen = new Set();
    const addPair = (a, b) => {
      if (!tilesExactly(a.box, b.box, finding.axis, finding.k)) return;
      if (finding.axis === 'x' && !same(a.box.z0, b.box.z0)) return;
      if (finding.axis === 'z' && !same(a.box.x0, b.box.x0)) return;
      const union = pairUnion(a.box, b.box);
      const crosses = finding.axis === 'x' ? union.x0 < finding.k - EPS && union.x1 > finding.k + EPS : union.z0 < finding.k - EPS && union.z1 > finding.k + EPS;
      if (!crosses) return;
      const key = [a.part.id, b.part.id].sort().join('|');
      if (pairSeen.has(key)) return;
      pairSeen.add(key);
      pairs.push({ a, b, union });
    };
    for (let i = 0; i < incident.length; i++) for (let j = i + 1; j < incident.length; j++) addPair(incident[i], incident[j]);
    // Independent entrance: pairs in an adjacent endpoint layer are searched
    // even when neither ID participates in the through-seam finding itself.
    for (let i = 0; i < endpointExternal.length; i++) for (let j = i + 1; j < endpointExternal.length; j++) addPair(endpointExternal[i], endpointExternal[j]);
    pairs.sort((a, b) => a.a.part.id.localeCompare(b.a.part.id) || a.b.part.id.localeCompare(b.b.part.id));
    for (const pair of pairs) {
      const { a, b, union } = pair;
      if (locked.has(a.part.id) || locked.has(b.part.id)) { diagnostics.rejected.locked++; continue; }
      const originals = [a, b].sort((x, y) => x.part.id.localeCompare(y.part.id));
      if (!plainRectPart(a.part, a.def, a.boxes, a.box) || !plainRectPart(b.part, b.def, b.boxes, b.box)) {
        diagnostics.rejected.incompatible++; diagnostics.rejected.incompatibleReasons.geometry++;
        if (diagnostics.rejected.incompatibleExamples.length < 8) diagnostics.rejected.incompatibleExamples.push({ ids: [a.part.id, b.part.id], parts: [a.part.part, b.part.part], boxes: [a.box, b.box], reason: 'non-plain-rectangle-envelope' });
        continue;
      }
      if (!sameGroupSemantics(originals[0].part, originals[1].part)
        || !uprightRoot(originals[0].part) || !uprightRoot(originals[1].part)) {
        diagnostics.rejected.incompatible++; diagnostics.rejected.incompatibleReasons.semantics++;
        if (diagnostics.rejected.incompatibleExamples.length < 8) diagnostics.rejected.incompatibleExamples.push({ ids: originals.map((entry) => entry.part.id), parts: originals.map((entry) => entry.part.part), reason: 'semantic-mismatch' });
        continue;
      }
      if (referencedOutside(source, originals.map((entry) => entry.part.id))) {
        diagnostics.rejected.incompatible++; diagnostics.rejected.incompatibleReasons.references++;
        if (diagnostics.rejected.incompatibleExamples.length < 8) diagnostics.rejected.incompatibleExamples.push({ ids: originals.map((entry) => entry.part.id), parts: originals.map((entry) => entry.part.part), reason: 'external-reference' });
        continue;
      }
      if (originals.some((entry) => locked.has(entry.part.id))) { diagnostics.rejected.locked++; continue; }
      const remainingNodes = Math.max(0, maxSearchNodes - diagnostics.searchNodes);
      if (!remainingNodes) { truncated = true; break outer; }
      const { tilings, exhausted, nodes } = tilingOptions(union, finding, catalogRects, remainingNodes);
      diagnostics.searchNodes += nodes;
      if (exhausted) truncated = true;
      const originalSig = originals.map((entry) => `${entry.part.part}@${entry.box.x0},${entry.box.y0},${entry.box.z0},${entry.part.rot ?? 0}`).sort().join('|');
      for (const tiling of tilings) {
        if (evaluations >= maxEvaluations) { truncated = true; break outer; }
        const tilingSig = tiling.map((tile) => `${tile.part}@${union.x0 + tile.x},${union.y0},${union.z0 + tile.z},${tile.rot}`).sort().join('|');
        if (tilingSig === originalSig) continue;
        const targetIds = originals.map((entry) => entry.part.id);
        const allocatedIds = new Set(source.parts.map((p) => p.id));
        const nextId = () => {
          let i = 1, id;
          do { id = `seam-repair-${i++}`; } while (allocatedIds.has(id));
          allocatedIds.add(id);
          return id;
        };
        if (evaluations >= maxEvaluations) { truncated = true; break outer; }
        const candidateModel = clone(source);
        const template = candidateModel.parts.find((p) => p.id === targetIds[0]);
        const replacements = tiling.map((tile, index) => {
          const at = [union.x0 + tile.x, union.y0, union.z0 + tile.z];
          const replacement = index < targetIds.length
            ? candidateModel.parts.find((p) => p.id === targetIds[index])
            : { ...clone(template), id: nextId() };
          replacement.part = tile.part;
          replacement.at = at;
          replacement.rot = tile.rot;
          if (replacement.rootAt !== undefined) replacement.rootAt = [...at];
          return replacement;
        });
        const usedIds = new Set(replacements.map((p) => p.id));
        candidateModel.parts = candidateModel.parts.filter((p) => !targetIds.includes(p.id) || usedIds.has(p.id));
        const currentPartIds = new Set(candidateModel.parts.map((p) => p.id));
        for (const replacement of replacements) if (!currentPartIds.has(replacement.id)) candidateModel.parts.push(replacement);
        const retainedIds = new Set(replacements.map((p) => p.id));
        const removedIds = targetIds.filter((id) => !retainedIds.has(id));
        const addedIds = replacements.map((p) => p.id).filter((id) => !targetIds.includes(id));
        evaluations++;
        diagnostics.generated++;
        const report = validate(candidateModel, catalog, VALIDATE_OPTIONS);
        const after = issueCounts(report);
        if (hasNewIssues(baseline, after)) { diagnostics.rejected.invalid++; continue; }
        if (!isUseful(baseline, after)) { diagnostics.rejected.noImprovement++; continue; }
        const editedIds = targetIds.filter((id) => {
          const before = source.parts.find((p) => p.id === id);
          const afterPart = candidateModel.parts.find((p) => p.id === id);
          return JSON.stringify(before) !== JSON.stringify(afterPart);
        });
        const replacement = tiling.map((tile) => tile.part).join('+');
        const key = `${targetIds.join(':')}:${replacement}:${union.x0},${union.y0},${union.z0}`;
        const changes = { edited: editedIds, removed: removedIds, added: addedIds, replacement };
        proposals.set(key, {
          model: candidateModel,
          changes,
          reason: { kind: 'exact-envelope-retile', seam: { axis: finding.axis, k: finding.k, y0: finding.y0, y1: finding.y1 }, parts: targetIds, message: `以 ${replacement} 在原外形范围内重铺并跨接 ${finding.axis}=${finding.k} 通缝，保留原色、步序与模块` },
        });
      }
    }

    if (maxExternalExpansion === 1) {
      for (const entry of endpointExternal) {
        const { part, def, boxes, box } = entry;
        if (locked.has(part.id)) { diagnostics.rejected.locked++; continue; }
        if (!plainRectPart(part, def, boxes, box) || referencedOutside(source, [part.id])) {
          diagnostics.rejected.incompatible++;
          diagnostics.rejected.incompatibleReasons[referencedOutside(source, [part.id]) ? 'references' : 'geometry']++;
          continue;
        }
        let targetAt = [...part.at];
        let targetW = box.x1 - box.x0, targetD = box.z1 - box.z0;
        if (finding.axis === 'x') {
          if (same(box.x0, finding.k)) targetAt[0] -= 1;
          else if (same(box.x1, finding.k)) targetW += 1;
          else continue;
        } else {
          if (same(box.z0, finding.k)) targetAt[2] -= 1;
          else if (same(box.z1, finding.k)) targetD += 1;
          else continue;
        }
        const crosses = finding.axis === 'x'
          ? targetAt[0] < finding.k - EPS && targetAt[0] + targetW > finding.k + EPS
          : targetAt[2] < finding.k - EPS && targetAt[2] + targetD > finding.k + EPS;
        if (!crosses) continue;
        const choices = catalogRects.filter(([partNo, targetDef]) => {
          if (!same(targetDef.h, box.y1 - box.y0)) return false;
          const r0 = targetDef.size[0], r1 = targetDef.size[1];
          const dims = [
            [0, r0, r1], [90, r1, r0],
          ];
          return dims.some(([rot, w, d]) => same(w, targetW) && same(d, targetD)
            && (partNo !== part.part || rot !== Number(part.rot ?? 0) || targetAt.some((n, i) => !same(n, part.at[i]))));
        });
        for (const [partNo, targetDef] of choices) {
          if (evaluations >= maxEvaluations) { truncated = true; break outer; }
          const rot = same(targetDef.size[0], targetW) ? 0 : 90;
          const candidateModel = clone(source);
          const changed = candidateModel.parts.find((p) => p.id === part.id);
          changed.part = partNo;
          changed.at = targetAt;
          changed.rot = rot;
          if (changed.rootAt !== undefined) changed.rootAt = [...targetAt];
          evaluations++;
          diagnostics.generated++;
          const report = validate(candidateModel, catalog, VALIDATE_OPTIONS);
          const after = issueCounts(report);
          if (hasNewIssues(baseline, after)) { diagnostics.rejected.invalid++; continue; }
          if (!isUseful(baseline, after)) { diagnostics.rejected.noImprovement++; continue; }
          const key = `endpoint:${part.id}:${partNo}:${targetAt.join(',')}:${rot}`;
          proposals.set(key, {
            model: candidateModel,
            changes: { edited: [part.id], removed: [], added: [], replacement: partNo },
            reason: { kind: 'opt-in-endpoint-one-stud-extension', seam: { axis: finding.axis, k: finding.k, y0: finding.y0, y1: finding.y1 }, parts: [part.id], message: `经 maxExternalExpansion: 1 显式授权，将相邻层 ${part.id} 换为 ${partNo} 并跨接 ${finding.axis}=${finding.k} 通缝` },
          });
        }
      }
    }
  }

  const candidates = [...proposals.values()].sort(compareCandidate).slice(0, maxCandidates);
  if (findings.length && candidates.length === 0 && !truncated) diagnostics.status = 'no-safe-candidate';
  else if (candidates.length) diagnostics.status = 'candidates-found';
  return { candidates, evaluations, truncated, diagnostics };
}
