/** 局部选择题的同层试拼。所有命中都对照原模型，候选逐区在已采纳结果上验收。
 *
 * `expandToParts === true`（可选、默认关闭）时允许把「提示框只盖住一部分」的普通件整颗纳入试拼：
 * 框外每侧至多越出 1 格、总共至多补 4 格且不超过框内原件格数；补格只能由同色、同原件家族、
 * 同片高的补齐件承接，绝不把提示外的格改成目标家族。新增接缝必须再经独立照片证据
 * （`scoreBoundaryEvidence`）核对，没有证据一律不采纳。
 */
import { boxesCollide, needsExactBoxCheck, partBoxes } from '../../collision/boxes.js';
import { connectorPairMatches, partConnectors } from '../../connectors/matching.js';
import { validate } from '../../core.js';
import { CANONICAL_BY_SHAPE, readPartShape } from '../parts/part-catalog-index.js';
import { clipRegionToGrid, normalizeObservationRegion, SURFACE_KIND_TO_FAMILY } from '../vlm/observation-priors.js';
import { validateObservationSet } from '../vlm/observation-schema.js';
import { scoreBoundaryEvidence } from './boundary-evidence.js';

const MAX_EXAMINED = 64, MAX_PER_REGION = 8, MAX_AREA = 16, MAX_PARTS = 8;
// 扩展硬上限：XZ 每侧至多越出 1 格，补格总数至多 4，且不得超过原框盖住的原件格数。
const MAX_EXPAND_SIDE = 1, MAX_EXTRA_CELLS = 4;
const SUPPORTED = new Set(['box', 'round', 'plate', 'tile']);
const DIRECTIONS = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
// 拟合器写在零件上的出处字段（层模块、备注、原始落位）不改变装配语义，不据此整件锁定。
const PROVENANCE = new Set(['note', 'module', 'rootAt']);
const PLAIN_FIELDS = new Set(['id', 'part', 'color', 'at', 'rot', 'step', 'up', 'snot', 'status', ...PROVENANCE]);
// 基线只允许带这两类既存告警（fitResult.model 通常不写 format）。其余一律视为基线不可用。
const BASELINE_WARNINGS = new Set(['format', 'step-order']);

function validInput(model, catalog, observations, grid) {
  if (!Array.isArray(model?.parts) || !catalog?.parts || !grid?.data || typeof grid.get !== 'function'
    || typeof grid.idx !== 'function' || typeof grid.inBounds !== 'function'
    || observations?.scope !== 'local-surfaces' || !Array.isArray(observations.surfaces)
    || !observations.surfaces.length) return false;
  const check = validateObservationSet(observations);
  return check.ok && check.version === 2 && !check.warnings.length
    && Object.keys(observations).every((k) => ['format', 'version', 'scope', 'photos', 'surfaces'].includes(k))
    && observations.surfaces.every((s) => Object.keys(s).every((k) => ['id', 'kind', 'confidence', 'region', 'evidence'].includes(k))
      && ['x', 'y', 'z'].every((k) => s.region?.[k] != null)
      && (s.confidence === undefined || (Number.isFinite(s.confidence) && s.confidence >= 0 && s.confidence <= 1)))
    && model.parts.every((p) => p && catalog.parts[p.part] && Array.isArray(p.at) && p.at.length === 3 && p.at.every(Number.isFinite));
}

// 只用目录已登记的规范形状。显式多盒、空壳和特殊接头只作为外围实体参与校验。
export function plainShapes(catalog) {
  const shapes = new Map();
  for (const [key, id] of Object.entries(CANONICAL_BY_SHAPE)) {
    const def = catalog.parts[id], shape = readPartShape(id, def);
    if (shape?.fullKey !== key || !['brick', 'plate', 'round', 'tile'].includes(shape.kind)
      || needsExactBoxCheck(def) || def.occupies === false || def.offGrid || !def.size.every(Number.isInteger)
      || def.h !== shape.h || shape.area > MAX_AREA) continue;
    const { studs, receptors } = partConnectors({ part: id, at: [0, 0, 0] }, def);
    if (studs.length !== (shape.kind === 'tile' ? 0 : shape.area) || studs.some((s) => s.kind !== 'top')
      || receptors.some((r) => r.kind !== 'antistud' && r.kind !== 'axle')) continue;
    shapes.set(id, shape);
  }
  return shapes;
}

export function protectedIds(model) {
  // 未知实例字段也保守锁定，涵盖人工签收、用户锁、组件、侧装、活动件和挂载子件。
  const declared = new Set((Array.isArray(model.modules) ? model.modules : []).map((m) => m?.id).filter((id) => typeof id === 'string'));
  const ids = new Set();
  for (const p of model.parts) {
    const moved = Array.isArray(p.rootAt) && (p.rootAt.length !== 3 || p.rootAt.some((v, i) => v !== p.at[i]));
    if (Object.keys(p).some((k) => !PLAIN_FIELDS.has(k)) || (p.up ?? '+y') !== '+y' || p.snot
      || !p.at.every(Number.isInteger) || (p.status && !['inferred', 'uncertain'].includes(p.status))
      || declared.has(p.module) || moved) ids.add(p.id);
    for (const parent of [p.snap?.on, p.mount, p.subassemblyAnchor]) if (typeof parent === 'string') ids.add(parent);
  }
  for (const mechanism of model.mechanisms ?? []) for (const id of mechanism.parts) ids.add(id);
  for (const d of model.restSupports ?? []) { ids.add(d.part); ids.add(d.on); }
  for (const d of model.groundSupports ?? []) ids.add(d.part);
  for (const link of model.illegalLinks ?? []) { ids.add(link.a); ids.add(link.b); }
  for (const a of model.assemblyAccess ?? []) {
    for (const id of a.lift.parts) ids.add(id);
    for (const item of a.insertions) ids.add(item.part);
  }
  for (const step of model.steps ?? []) for (const id of step?.parts ?? []) if (typeof id === 'string') ids.add(id);
  for (const id of (model.meta?.allowCollision ?? []).flat(2)) ids.add(id);
  return ids;
}

// 六邻域须在原网格和基线实体上同向外露。剥壳内壁、未铺满的体素都不构成证据。
export function exposedCells(parts, catalog, grid) {
  const owners = new Map();
  for (const part of parts) for (const b of partBoxes(part, catalog.parts[part.part])) {
    for (let y = Math.max(0, Math.floor(b.y0)); y < Math.min(grid.yPlates, b.y1); y++) {
      for (let z = Math.max(0, Math.floor(b.z0)); z < Math.min(grid.zStuds, b.z1); z++) {
        for (let x = Math.max(0, Math.floor(b.x0)); x < Math.min(grid.xStuds, b.x1); x++) {
          const i = grid.idx(x, y, z), prev = owners.get(i);
          if (!prev) owners.set(i, { x, y, z, part });
          else if (prev.part !== part) prev.part = null; // 异形件在同一体素内相邻，不猜归属。
        }
      }
    }
  }
  const cells = [];
  for (const [i, cell] of owners) {
    const { x, y, z } = cell;
    if (grid.data[i] && DIRECTIONS.some(([dx, dy, dz]) => !grid.inBounds(x + dx, y + dy, z + dz)
      || (!grid.get(x + dx, y + dy, z + dz) && !owners.has(grid.idx(x + dx, y + dy, z + dz))))) cells.push(cell);
  }
  return cells;
}

// 以外围件的接口和局部接口的世界位置为键。拆合会改变局部件号和接口序号，不能据此判失扣。
export function contacts(parts, outside, catalog) {
  const keys = new Set();
  for (const p of parts) {
    const local = partConnectors(p, catalog.parts[p.part]);
    for (const { id, studs, receptors } of outside) {
      for (const s of studs) for (const r of local.receptors) {
        if (connectorPairMatches(s, r)) keys.add(JSON.stringify([id, 'stud', s.index, r.kind, r.dir, r.pos]));
      }
      for (const s of local.studs) for (const r of receptors) {
        if (connectorPairMatches(s, r)) keys.add(JSON.stringify([id, 'receptor', r.index, s.kind, s.dir, s.pos]));
      }
    }
  }
  return keys;
}

// 告警按「代码 + 涉及的原件 + 所在步」成键；拆合出的新件回映射到它替换的原件，
// 这样「同一处既存违序」在候选里仍然认得出来，而新增违序必然多出基线没有的键。
export function warningKeys(report, partsById, back) {
  const keys = new Map();
  for (const w of report.warnings) {
    const ids = Array.isArray(w.parts) ? w.parts : [];
    const key = JSON.stringify([w.code, ids.map((id) => (typeof id === 'string'
      ? [back.get(id) ?? id, partsById.get(id)?.step ?? null] : id))]);
    keys.set(key, (keys.get(key) ?? 0) + 1);
  }
  return keys;
}

/** 基线可用：零错误、单一连通，且告警只限 format / 既存 step-order。结构审计一律不放行。 */
export function usable(report, model) {
  return report.ok && report.stats?.connectedComponents === 1
    && report.warnings.every((w) => BASELINE_WARNINGS.has(w.code) && (w.code !== 'format' || model.format === undefined));
}

/** 候选不得新增任何告警（结构问题、悬空、步序违序都算）：多重集必须是基线的子集。 */
export function noNewWarnings(after, before) {
  for (const [key, n] of after) if (n > (before.get(key) ?? 0)) return false;
  return true;
}

/** 原件整块参与，同一层、同片高、同一步。只允许提示框的 y 截取砖的部分高度。 */
function footprint(removed, box, shapes) {
  const [first] = removed, y = first.at[1], h = shapes.get(first.part).h;
  const cells = [];
  for (const p of removed) {
    const { sx, sz, h: height } = shapes.get(p.part);
    const [w, d] = p.rot % 180 ? [sz, sx] : [sx, sz];
    const [x0, y0, z0] = p.at;
    if (y0 !== y || height !== h || p.step !== first.step || cells.length + w * d > MAX_AREA
      || x0 < box.x0 || z0 < box.z0 || x0 + w > box.x1 || z0 + d > box.z1) return null;
    for (let z = z0; z < z0 + d; z++) for (let x = x0; x < x0 + w; x++) cells.push({ x, z, color: p.color, part: p });
  }
  cells.sort((a, b) => a.z - b.z || a.x - b.x);
  return { cells, h, y, step: first.step };
}

// 首个空格锚定最小角，正方形不重试旋转；按件数从少到多精确覆盖，避免无依据的碎拆。
export function* covers(patch, shapes, family, hits, budget) {
  const { cells, h, y, step } = patch;
  const candidates = [...shapes.values()].filter((s) => s.kind === family && s.h === h && s.area <= cells.length)
    .sort((a, b) => b.area - a.area || a.a - b.a);
  if (!candidates.length) return;
  const options = cells.map(({ x, z, color }) => {
    const placements = [];
    for (const s of candidates) for (const rot of s.sx === s.sz ? [0] : [0, 90]) {
      const [w, d] = rot ? [s.sz, s.sx] : [s.sx, s.sz];
      let mask = 0, count = 0;
      cells.forEach((c, i) => {
        if (c.color !== color || c.x < x || c.x >= x + w || c.z < z || c.z >= z + d) return;
        mask |= 1 << i;
        count++;
      });
      if (count !== s.area || !hits.some((c) => c.x >= x && c.x < x + w && c.z >= z && c.z < z + d)) continue;
      placements.push({ mask, count, part: { part: s.id, color, at: [x, y, z], rot, step, status: 'inferred' } });
    }
    return placements;
  });
  const stack = [], maxArea = candidates[0].area;
  function* visit(free, count, left) {
    if (budget.nodes <= 0 || count < left || count > left * maxArea) return;
    budget.nodes--;
    if (!free) { yield stack.slice(); return; }
    const i = 31 - Math.clz32(free & -free);
    for (const item of options[i]) {
      if ((free & item.mask) !== item.mask) continue;
      stack.push(item.part);
      yield* visit(free ^ item.mask, count - item.count, left - 1);
      stack.pop();
    }
  }
  for (let n = Math.ceil(cells.length / maxArea); n <= Math.min(MAX_PARTS, cells.length); n++) {
    yield* visit((1 << cells.length) - 1, cells.length, n);
  }
}

// 新件 → 它替换的原件（占地重叠最多者，平手取原顺序），只用于告警回映射。
function replacementMap(added, removed, cells, shapes) {
  const back = new Map();
  for (const part of added) {
    const { sx, sz } = shapes.get(part.part);
    const [w, d] = part.rot % 180 ? [sz, sx] : [sx, sz];
    const [x0, , z0] = part.at;
    let best = null, bestCount = 0;
    for (const [index, old] of removed.entries()) {
      const count = cells.filter((c) => c.part === old && c.x >= x0 && c.x < x0 + w && c.z >= z0 && c.z < z0 + d).length;
      if (count > bestCount) { best = index; bestCount = count; }
    }
    if (best !== null) back.set(part.id, removed[best].id);
  }
  return back;
}

/**
 * 扩展补丁：把提示框只盖住一部分的原件整颗纳入试拼。
 *
 * 逐格标注需求家族（`need`）：框内格 → 目标家族；框外补格 → 该格原件自己的家族。
 * 硬上限：同层、同片高、同一步；XZ 每侧至多越出 1 格；补格总数至多 4；
 * 且补格数不得超过原框盖住的原件格数（否则等于用 1 格证据换一大片无依据的改动）。
 * 任何一条不满足都返回 null —— 宁可不动原模型。
 */
function expandedFootprint(removed, box, shapes, family) {
  const [first] = removed, y = first.at[1], h = shapes.get(first.part).h;
  const cells = [], sources = [];
  let inside = 0, extra = 0;
  for (const p of removed) {
    const { sx, sz, h: height, kind } = shapes.get(p.part);
    const [w, d] = p.rot % 180 ? [sz, sx] : [sx, sz];
    const [x0, y0, z0] = p.at;
    if (y0 !== y || height !== h || p.step !== first.step || cells.length + w * d > MAX_AREA
      || x0 < box.x0 - MAX_EXPAND_SIDE || z0 < box.z0 - MAX_EXPAND_SIDE
      || x0 + w > box.x1 + MAX_EXPAND_SIDE || z0 + d > box.z1 + MAX_EXPAND_SIDE) return null;
    let partExtra = 0;
    for (let z = z0; z < z0 + d; z++) for (let x = x0; x < x0 + w; x++) {
      const within = x >= box.x0 && x < box.x1 && z >= box.z0 && z < box.z1;
      if (within) inside++; else { extra++; partExtra++; }
      cells.push({ x, z, color: p.color, part: p, need: within ? family : kind });
    }
    if (partExtra) sources.push(p.id);
  }
  if (!extra || extra > MAX_EXTRA_CELLS || extra > inside) return null;
  cells.sort((a, b) => a.z - b.z || a.x - b.x);
  return { cells, h, y, step: first.step, family, extra, sources };
}

// 扩展专用覆盖：逐格按 need 取家族，框内件仍须至少命中一格，
// 框外补齐件按定义没有命中格，只能靠外部扣合守恒与照片边界证据验收。
function* expandedCovers(patch, shapes, hits, budget) {
  const { cells, h, y, step, family } = patch;
  const byNeed = new Map();
  for (const s of shapes.values()) {
    if (s.h !== h || s.area > cells.length) continue;
    if (!byNeed.has(s.kind)) byNeed.set(s.kind, []);
    byNeed.get(s.kind).push(s);
  }
  for (const list of byNeed.values()) list.sort((a, b) => b.area - a.area || a.a - b.a);
  const maxArea = Math.max(0, ...[...byNeed.values()].map((list) => list[0].area));
  if (!maxArea) return;
  const options = cells.map(({ x, z, color, need }) => {
    const placements = [];
    for (const s of byNeed.get(need) ?? []) for (const rot of s.sx === s.sz ? [0] : [0, 90]) {
      const [w, d] = rot ? [s.sz, s.sx] : [s.sx, s.sz];
      let mask = 0, count = 0;
      cells.forEach((c, i) => {
        if (c.color !== color || c.need !== need || c.x < x || c.x >= x + w || c.z < z || c.z >= z + d) return;
        mask |= 1 << i;
        count++;
      });
      if (count !== s.area) continue;
      if (need === family && !hits.some((c) => c.x >= x && c.x < x + w && c.z >= z && c.z < z + d)) continue;
      placements.push({ mask, count, part: { part: s.id, color, at: [x, y, z], rot, step, status: 'inferred' } });
    }
    return placements;
  });
  const stack = [];
  function* visit(free, count, left) {
    if (budget.nodes <= 0 || count < left || count > left * maxArea) return;
    budget.nodes--;
    if (!free) { yield stack.slice(); return; }
    const i = 31 - Math.clz32(free & -free);
    for (const item of options[i]) {
      if ((free & item.mask) !== item.mask) continue;
      stack.push(item.part);
      yield* visit(free ^ item.mask, count - item.count, left - 1);
      stack.pop();
    }
  }
  for (let n = Math.ceil(cells.length / maxArea); n <= Math.min(MAX_PARTS, cells.length); n++) {
    yield* visit((1 << cells.length) - 1, cells.length, n);
  }
}

/** 给覆盖件分配唯一 `local-N` id（跳过模型里已占用的 id）。调用方可用副本预演 id。 */
export function localIds(cover, ids, counter) {
  return cover.map((p) => {
    while (ids.has(`local-${counter.next}`)) counter.next++;
    return { ...p, id: `local-${counter.next++}` };
  });
}

/**
 * 物理验收（17-C 原口径，两条路径共用）：零穿模、对外真实扣合逐键守恒、
 * 单一连通、零新增告警。任一条不满足返回 null，调用方继续下一个组合。
 */
export function safeCandidate({ cover, catalog, outside, beforeContacts, model, rest, removed, cells, shapes, before, ids, counter }) {
  if (cover.some((p) => outside.some((q) => boxesCollide(partBoxes(p, catalog.parts[p.part]), q.boxes)))) return null;
  const after = contacts(cover, outside, catalog);
  if (after.size !== beforeContacts.size || [...beforeContacts].some((key) => !after.has(key))) return null;
  const added = localIds(cover, ids, counter);
  const parts = rest.slice();
  parts.splice(model.parts.findIndex((p) => removed.includes(p)), 0, ...added);
  const candidate = { ...model, parts };
  const audit = validate(candidate, catalog, { seamAudit: true, motionAudit: true });
  if (!audit.ok || audit.stats?.connectedComponents !== 1) return null;
  const back = replacementMap(added, removed, cells, shapes);
  if (!noNewWarnings(warningKeys(audit, new Map(parts.map((p) => [p.id, p])), back), before)) return null;
  return { added, candidate };
}

// 独立照片证据：新增接缝是否真的存在。打分器本身出错时直接抛错，
// 绝不把「评分失败」冒充成「照片不支持」。
const visualRank = (visual) => (visual && Number.isFinite(visual.score) ? visual.score : -Infinity);

/** 扩展只在网格尺寸明确（三个轴都是正整数）时生效。 */
const explicitDims = (grid) => ['xStuds', 'yPlates', 'zStuds'].every((k) => Number.isSafeInteger(grid[k]) && grid[k] > 0);

/** 只读、同步。search.regions 始终按原题顺序，试拼按置信度降序。 */
export function searchLocalSurfaces({ model, catalog, observations, grid, expandToParts = false } = {}) {
  const surfaces = Array.isArray(observations?.surfaces) ? observations.surfaces : [];
  const regions = surfaces.map((s, i) => ({ id: typeof s?.id === 'string' ? s.id : `surface#${i}`,
    kind: typeof s?.kind === 'string' ? s.kind : '', applied: false, reason: 'invalid', examined: 0, hits: 0, removedIds: [], addedIds: [] }));
  const search = { attempted: regions.length, accepted: 0, examined: 0, regions };
  // 输入非法（清单不是纯表面 v2、网格或目录缺失）时连命中都无从谈起，整份原样退回。
  if (!validInput(model, catalog, observations, grid)) return { model, search };

  const shapes = plainShapes(catalog), locked = protectedIds(model), cells = exposedCells(model.parts, catalog, grid);
  // 扩展只在显式开启 + 尺寸明确时生效；否则逐字走 17-C 旧路径。
  const expand = expandToParts === true && explicitDims(grid);
  const claimed = new Map(), ids = new Set(model.parts.map((p) => p.id));
  const queue = surfaces.map((s, i) => {
    const box = clipRegionToGrid(normalizeObservationRegion(s.region)?.box, grid);
    const hits = box ? cells.filter(({ x, y, z }) => x >= box.x0 && x < box.x1 && y >= box.y0 && y < box.y1 && z >= box.z0 && z < box.z1) : [];
    const row = regions[i], confidence = s.confidence ?? 0.7;
    row.hits = hits.length;
    const owners = new Set(hits.map((c) => c.part));
    for (const part of owners) {
      const prev = claimed.get(part);
      if (!prev || prev.confidence < confidence) claimed.set(part, { confidence, kind: row.kind });
      else if (prev.confidence === confidence && prev.kind !== row.kind) prev.kind = null;
    }
    return { row, confidence, box, hits, owners, evidence: Array.isArray(s.evidence) ? s.evidence.slice() : [] };
  }).sort((a, b) => b.confidence - a.confidence);

  // 基线本身不可用（错误、断开、结构审计告警）时只如实报命中，一件都不改。
  const baseline = validate(model, catalog, { seamAudit: true, motionAudit: true });
  if (!usable(baseline, model)) {
    for (const { row } of queue) row.reason = 'baseline-unsafe';
    return { model, search };
  }
  const before = warningKeys(baseline, new Map(model.parts.map((p) => [p.id, p])), new Map());

  const counter = { next: 1 };
  const apply = (candidate, added, removed, row) => {
    // 只覆盖不匹配的件，且每件至少命中一格；形态匹配的外露格数必然严格增加。
    model = candidate;
    row.removedIds = removed.map((p) => p.id);
    row.addedIds = added.map((p) => p.id);
    for (const id of row.removedIds) locked.add(id);
    row.reason = 'accepted';
    row.applied = true;
    search.accepted++;
  };
  for (const { row, confidence, box, hits, owners, evidence } of queue) {
    if (confidence < 0.5) { row.reason = 'low-confidence'; continue; }
    if (!hits.length) { row.reason = 'no-hit'; continue; }
    if (!SUPPORTED.has(row.kind)) { row.reason = 'unsupported'; continue; }
    const family = SURFACE_KIND_TO_FAMILY[row.kind];
    const removed = [...owners].filter((p) => catalog.parts[p?.part]?.kind !== family);
    if (!removed.length) { row.reason = 'already-matched'; continue; }
    if (removed.some((p) => !p || !shapes.has(p.part) || locked.has(p.id))) { row.reason = 'protected'; continue; }
    if (removed.some((p) => claimed.get(p).kind !== row.kind)) { row.reason = 'ambiguous'; continue; }
    if (search.examined >= MAX_EXAMINED) { row.reason = 'budget'; continue; }
    row.reason = 'no-safe-candidate';
    if (removed.length > MAX_PARTS) continue;
    // 旧路径优先：整件都在框内时不扩、不打分，逐字保持 17-C 行为。
    const patch = footprint(removed, box, shapes);
    const expanded = patch || !expand ? null : expandedFootprint(removed, box, shapes, family);
    if (!patch && !expanded) continue;
    if (expanded) row.expansion = { extraCells: expanded.extra, sourceIds: expanded.sources.slice(), visual: null };
    const rest = model.parts.filter((p) => !removed.includes(p));
    const outside = rest.map((p) => ({ id: p.id, boxes: partBoxes(p, catalog.parts[p.part]), ...partConnectors(p, catalog.parts[p.part]) }));
    const beforeContacts = contacts(removed, outside, catalog), budget = { nodes: 1024 };
    const safeInput = { catalog, outside, beforeContacts, model, rest, removed, shapes, before, ids, counter };
    if (expanded) {
      // 扩展路径：物理可行后还须独立照片证据。预算内按图像支持排序，并列时取件数更少者。
      let best = null, bestUnsupported = null, feasible = false, exhausted = false;
      for (const cover of expandedCovers(expanded, shapes, hits, budget)) {
        if (search.examined >= MAX_EXAMINED || row.examined >= MAX_PER_REGION) { exhausted = true; break; }
        row.examined++;
        search.examined++;
        const safe = safeCandidate({ ...safeInput, cover, cells: expanded.cells });
        if (!safe) continue;
        feasible = true;
        const visual = scoreBoundaryEvidence({ grid, catalog, removed, added: safe.added, evidence });
        if (visual?.supported === true && Number.isFinite(visual.score)) {
          if (!best || visualRank(visual) > visualRank(best.visual)
            || (visualRank(visual) === visualRank(best.visual) && cover.length < best.cover.length)) {
            best = { cover, ...safe, visual };
          }
        } else if (!bestUnsupported || visualRank(visual) > visualRank(bestUnsupported)) {
          bestUnsupported = visual ?? null;
        }
      }
      if (best) {
        apply(best.candidate, best.added, removed, row);
        row.expansion.visual = best.visual;
      } else if (exhausted || budget.nodes === 0) {
        // 预算用尽：还有组合没被照片核对过，如实报 budget。
        row.reason = 'budget';
      } else if (feasible) {
        // 已有物理可行候选但独立照片不支持：保留实测 visual，一件都不改。
        row.reason = 'insufficient-visual-evidence';
        row.expansion.visual = bestUnsupported;
      }
      continue;
    }
    for (const cover of covers(patch, shapes, family, hits, budget)) {
      if (search.examined >= MAX_EXAMINED || row.examined >= MAX_PER_REGION) { row.reason = 'budget'; break; }
      row.examined++;
      search.examined++;
      const safe = safeCandidate({ ...safeInput, cover, cells: patch.cells });
      if (!safe) continue;
      apply(safe.candidate, safe.added, removed, row);
      break;
    }
    if (!row.applied && budget.nodes === 0) row.reason = 'budget';
  }
  return { model, search };
}
