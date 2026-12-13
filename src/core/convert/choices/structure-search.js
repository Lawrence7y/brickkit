/**
 * @fileoverview 「结构搜索」（Phase 17-G / 接口 A）：同层普通砖/板的等占据重新铺排
 * （拆 / 合 / 移缝）与单件一格外轮廓伸缩（grow / trim）。
 *
 * 从原始模型的**可见普通件**出发，按同层、同一步、同色、同族、相接 1-3 件（总面积 ≤16 格）
 * 枚举目录中真实普通件的整数网格**精确覆盖**，外加单件一格伸缩；覆盖里与原件的占地/件号/
 * 颜色/等效朝向完全相同的配对会被剔除（这种件其实没变，不该被换 id）。候选按「伸缩 / 单件 /
 * 双件 / 三件」各成任务后逐轮公平取件，任何一类都吃不完整份预算。
 * 顺序是**先照片证据、后物理校验**：每个候选先交 `scoreStructureEvidence` 用真实照片核对（至多 256 个），
 * 只对「supported + 有效正分 + 非空 evidence」的候选按分数降序跑物理验收
 * （复用 `local-search.js` 的 `safeCandidate`：零穿模、外围扣合逐键守恒、单连通、
 * 双审计不新增告警，至多 64 次），第一个通过的即采纳，一轮至多一处改动。
 * 因此 `attempted` 是真的打过分的候选数、`examined` 是真的跑过物理校验的次数。
 *
 * 拒绝原因键（`search.rejected`）：`input-invalid` / `baseline-unsafe` / `no-candidate` /
 * `unchanged`（覆盖与原件逐格同形，含纯 ID/rot 变化）/ `unsafe`（物理验收不过）/
 * `evidence`（照片证据不支持）/ `budget`（物理校验预算 64 用完，其值是未校验数）。
 */
import { partBoxes } from '../../collision/boxes.js';
import { partConnectors } from '../../connectors/matching.js';
import { validate } from '../../core.js';
import {
  contacts, covers, exposedCells, localIds, plainShapes, protectedIds, safeCandidate, usable, warningKeys,
} from './local-search.js';
import { scoreStructureEvidence } from './structure-evidence.js';

// 全局硬上限：候选至多 256 个，实跑物理校验至多 64 个，最终至多采纳一处。
const MAX_ATTEMPTED = 256, MAX_EXAMINED = 64, MAX_AREA = 16;
// 单个种子单轮最多产出这么多候选，避免前几件把全部预算用光。
const PASS_CAP = 8;
// 精确覆盖枚举的预算：每块补丁至多 PATCH_NODES 个搜索节点（确定性计数，不随机器快慢变化）。
const PATCH_NODES = 1024;
// 只做普通砖与普通板：圆件、斜件、SNOT、锁件一律不参与。
const FAMILIES = new Set(['brick', 'plate']);
const AROUND = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
const KIND_RANK = { grow: 0, trim: 1, split: 2, merge: 3, retile: 4 };

function validInput(model, catalog, grid) {
  return Array.isArray(model?.parts) && model.parts.length > 0
    && catalog?.parts && typeof catalog.parts === 'object'
    && grid && typeof grid.get === 'function' && typeof grid.idx === 'function' && typeof grid.inBounds === 'function'
    && ['xStuds', 'yPlates', 'zStuds'].every((k) => Number.isSafeInteger(grid[k]) && grid[k] > 0)
    && model.parts.every((p) => p && catalog.parts[p.part] && Array.isArray(p.at) && p.at.length === 3 && p.at.every(Number.isFinite));
}

/** 普通件的实体格（整数 `at` + 形状直接铺，不经过盒）。 */
function rectCells(part, shape) {
  const [w, d] = (part.rot ?? 0) % 180 ? [shape.sz, shape.sx] : [shape.sx, shape.sz];
  const [x0, y0, z0] = part.at, cells = [];
  for (let y = y0; y < y0 + shape.h; y++) {
    for (let z = z0; z < z0 + d; z++) for (let x = x0; x < x0 + w; x++) cells.push([x, y, z]);
  }
  return cells;
}

/** 普通件在 XZ 上的投影格：做精确覆盖时按列计，砖的 Y 片高不重复计。 */
function rectColumns(part, shape) {
  const [w, d] = (part.rot ?? 0) % 180 ? [shape.sz, shape.sx] : [shape.sx, shape.sz];
  const [x0, , z0] = part.at, out = [];
  for (let z = z0; z < z0 + d; z++) for (let x = x0; x < x0 + w; x++) out.push({ x, z });
  return out;
}

/** 任意件的实体格（异形件按盒取整，宁可多算占用也不漏）。 */
function boxCells(part, catalog) {
  const cells = [];
  for (const b of partBoxes(part, catalog.parts[part.part])) {
    for (let y = Math.floor(b.y0); y < b.y1; y++) {
      for (let z = Math.floor(b.z0); z < b.z1; z++) for (let x = Math.floor(b.x0); x < b.x1; x++) cells.push([x, y, z]);
    }
  }
  return cells;
}

/** 整格归属：格索引 → 件 id（两件同格记为 null，不猜归属）。 */
function occupancy(model, catalog, grid) {
  const owner = new Map();
  for (const part of model.parts) {
    for (const [x, y, z] of boxCells(part, catalog)) {
      if (!grid.inBounds(x, y, z)) continue;
      const i = grid.idx(x, y, z);
      owner.set(i, owner.has(i) ? null : part.id);
    }
  }
  return owner;
}

/** 整体外形 + 六个边界平面上的格数，用来判「伸缩后 min/max XYZ 不变」。 */
function modelSummary(model, catalog) {
  const box = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity, z0: Infinity, z1: -Infinity };
  for (const p of model.parts) {
    for (const b of partBoxes(p, catalog.parts[p.part])) {
      box.x0 = Math.min(box.x0, b.x0); box.x1 = Math.max(box.x1, b.x1);
      box.y0 = Math.min(box.y0, b.y0); box.y1 = Math.max(box.y1, b.y1);
      box.z0 = Math.min(box.z0, b.z0); box.z1 = Math.max(box.z1, b.z1);
    }
  }
  const at = { x0: 0, x1: 0, y0: 0, y1: 0, z0: 0, z1: 0 };
  for (const p of model.parts) {
    for (const [x, y, z] of boxCells(p, catalog)) {
      if (x === box.x0) at.x0++; if (x + 1 === box.x1) at.x1++;
      if (y === box.y0) at.y0++; if (y + 1 === box.y1) at.y1++;
      if (z === box.z0) at.z0++; if (z + 1 === box.z1) at.z1++;
    }
  }
  return { box, at };
}

const inside = (box, [x, y, z]) => x >= box.x0 && x + 1 <= box.x1 && y >= box.y0 && y + 1 <= box.y1
  && z >= box.z0 && z + 1 <= box.z1;

/** 缩掉这些格后，六个整体边界平面仍不得空掉。 */
function keepsBounds({ box, at }, cells) {
  const lost = { x0: 0, x1: 0, y0: 0, y1: 0, z0: 0, z1: 0 };
  for (const [x, y, z] of cells) {
    if (x === box.x0) lost.x0++; if (x + 1 === box.x1) lost.x1++;
    if (y === box.y0) lost.y0++; if (y + 1 === box.y1) lost.y1++;
    if (z === box.z0) lost.z0++; if (z + 1 === box.z1) lost.z1++;
  }
  return Object.keys(lost).every((k) => lost[k] === 0 || at[k] > lost[k]);
}

/** 改动的端部不得接触新邻件：六邻域只能是本件自己的格或空（网格外按空处理）。 */
function freeEnd(changed, own, owner, grid) {
  for (const [x, y, z] of changed) {
    for (const [dx, dy, dz] of AROUND) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      if (!grid.inBounds(nx, ny, nz)) continue;
      const i = grid.idx(nx, ny, nz);
      if (!own.has(i) && owner.has(i)) return false;
    }
  }
  return true;
}

const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const coverKey = (cover, removed) => `${removed.map((p) => p.id).sort().join(',')}|${
  cover.map((p) => `${p.part}@${p.at.join(',')}#${p.rot ?? 0}`).sort().join(';')}`;

/** 同层、同一步、同色、同族、同片高，且与该种子侧面相接的普通件（确定性顺序）。 */
function partnersOf(seed, seedShape, seeds, shapes, owner, grid) {
  const cells = rectCells(seed, seedShape);
  const own = new Set(cells.map(([x, y, z]) => grid.idx(x, y, z))), ids = new Set();
  for (const [x, y, z] of cells) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      if (!grid.inBounds(x + dx, y, z + dz)) continue;
      const i = grid.idx(x + dx, y, z + dz);
      const id = own.has(i) ? null : owner.get(i);
      if (id && id !== seed.id) ids.add(id);
    }
  }
  const partsById = new Map(seeds.map((p) => [p.id, p]));
  return [...ids].map((id) => partsById.get(id)).filter((p) => p && shapes.has(p.part)
    && shapes.get(p.part).kind === seedShape.kind && shapes.get(p.part).h === seedShape.h
    && p.color === seed.color && p.step === seed.step && p.at[1] === seed.at[1])
    .sort((a, b) => a.at[2] - b.at[2] || a.at[0] - b.at[0] || byId(a, b));
}

/**
 * 单件一格伸缩：只在自由端沿 X/Z 轴向增减**一个 XZ 格**（Y 覆盖原件整片高），
 * 整体六个边界保持不变；端部六邻域必须全空（网格外按空），即不得接触新邻件造成新缝。
 */
function stretches(seed, cluster, seedShape, index, grid, owner, summary) {
  const out = [];
  const [w, d] = (seed.rot ?? 0) % 180 ? [seedShape.sz, seedShape.sx] : [seedShape.sx, seedShape.sz];
  const [x0, y0, z0] = seed.at, oldCells = rectCells(seed, seedShape);
  const own = new Set(oldCells.map(([x, y, z]) => grid.idx(x, y, z)));
  const cells = rectColumns(seed, seedShape).map(({ x, z }) => ({ x, z, part: seed }));
  for (const axis of [0, 2]) {
    for (const sign of [-1, 1]) for (const delta of [1, -1]) {
      const nw = axis === 0 ? w + delta : w, nd = axis === 2 ? d + delta : d;
      if (nw < 1 || nd < 1) continue;
      const head = `${seedShape.kind}|${seedShape.h}|`;
      const straight = index.get(`${head}${nw}x${nd}`), turned = index.get(`${head}${nd}x${nw}`);
      if (!straight && !turned) continue;
      const target = straight ?? turned;
      const next = { part: target.id, color: seed.color, step: seed.step, status: 'inferred',
        rot: straight ? 0 : 90,
        at: [axis === 0 && sign < 0 ? x0 - delta : x0, y0, axis === 2 && sign < 0 ? z0 - delta : z0] };
      const nextCells = rectCells(next, target);
      const taken = new Set(nextCells.map(([x, y, z]) => `${x},${y},${z}`));
      const left = new Set(oldCells.map(([x, y, z]) => `${x},${y},${z}`));
      const changed = (delta > 0 ? nextCells.filter(([x, y, z]) => !left.has(`${x},${y},${z}`))
        : oldCells.filter(([x, y, z]) => !taken.has(`${x},${y},${z}`)));
      if (changed.length !== seedShape.h || new Set(changed.map(([x, , z]) => `${x},${z}`)).size !== 1) continue;
      if (delta > 0) {
        if (changed.some(([x, y, z]) => !grid.inBounds(x, y, z) || owner.has(grid.idx(x, y, z))
          || !inside(summary.box, [x, y, z]))) continue;
      } else if (!keepsBounds(summary, changed)) continue;
      if (!freeEnd(changed, own, owner, grid)) continue;
      out.push({ kind: delta > 0 ? 'grow' : 'trim', removed: [seed], cover: [next], cells, cluster });
    }
  }
  return out;
}

/** 占地 / 件号 / 颜色 / 等效朝向完全相同：这种件在替换里没变，必须保留原 id，不参与改动。 */
function identicalKey(part, shapes) {
  const s = shapes.get(part.part);
  const [w, d] = (part.rot ?? 0) % 180 ? [s.sz, s.sx] : [s.sx, s.sz];
  return `${part.part}|${w}x${d}|${part.at.join(',')}|${part.color}`;
}

/** 剔除「逐格同形」的原件/覆盖配对，只留真正变化的部分（未变的原件因此不会被换 id）。 */
function prune(group, cover, shapes) {
  const inCover = new Set(cover.map((p) => identicalKey(p, shapes)));
  const shared = new Set(group.map((p) => identicalKey(p, shapes)).filter((k) => inCover.has(k)));
  if (!shared.size) return { removed: group, cover };
  return { removed: group.filter((p) => !shared.has(identicalKey(p, shapes))),
    cover: cover.filter((p) => !shared.has(identicalKey(p, shapes))) };
}

const columnsOf = (parts, shapes) => parts.flatMap((p) => rectColumns(p, shapes.get(p.part))
  .map(({ x, z }) => ({ x, z, color: p.color, part: p })));

/** 一块补丁的精确覆盖：逐个让出候选，未变化的覆盖与「有不动件」的冗余组都会被剔掉。 */
function* coverCandidates({ cluster, seed, group, shapes, rejected }) {
  const shape = shapes.get(seed.part);
  const cells = columnsOf(group, shapes);
  if (!cells.length || cells.length > MAX_AREA) return;
  cells.sort((a, b) => a.z - b.z || a.x - b.x);
  const patch = { cells, h: shape.h, y: seed.at[1], step: seed.step };
  let tried = 0;
  for (const cover of covers(patch, shapes, shape.kind, cells, { nodes: PATCH_NODES })) {
    if (tried++ >= 4 * PASS_CAP) return;
    const kept = prune(group, cover, shapes);
    if (!kept.removed.length) { rejected.unchanged = (rejected.unchanged ?? 0) + 1; continue; }
    const kind = kept.cover.length > kept.removed.length ? 'split'
      : kept.cover.length < kept.removed.length ? 'merge' : 'retile';
    yield { kind, removed: kept.removed, cover: kept.cover, cells: columnsOf(kept.removed, shapes), cluster };
  }
}

/** 每个种子最多考虑这么多同族相接伙伴（双件/三件集群不再只取第一个邻件）。 */
const MAX_PARTNERS = 4;

/** 伙伴的确定性子集：先单伙伴，再伙伴对，各自不超过 `MAX_PARTNERS` 组。 */
function partnerChoices(partners) {
  const picks = [];
  for (let i = 0; i < partners.length && picks.length < MAX_PARTNERS; i++) picks.push([partners[i]]);
  for (let i = 0; i < partners.length && picks.length < MAX_PARTNERS; i++) {
    for (let j = i + 1; j < partners.length && picks.length < MAX_PARTNERS; j++) picks.push([partners[i], partners[j]]);
  }
  return picks;
}

/**
 * 候选池：每个种子的「伸缩 / 单件 / 双件 / 三件」都各成一个任务，然后**逐轮公平取件**——
 * 每轮每个任务至多出一个候选（至多 `PASS_CAP` 轮）。因此预算在小组合与大组合之间、
 * 在不同种子之间同时摊开，任何一类候选都不可能先占满 256 个名额。
 */
function generate({ grid, shapes, seeds, owner, summary, rejected }) {
  const index = new Map();
  for (const s of shapes.values()) index.set(`${s.kind}|${s.h}|${s.sx}x${s.sz}`, s);
  const tasks = [];
  for (const [cluster, seed] of seeds.entries()) {
    const shape = shapes.get(seed.part);
    tasks.push({ iter: stretches(seed, cluster, shape, index, grid, owner, summary)[Symbol.iterator]() });
    tasks.push({ iter: coverCandidates({ cluster, seed, group: [seed], shapes, rejected }) });
    for (const pick of partnerChoices(partnersOf(seed, shape, seeds, shapes, owner, grid))) {
      const group = [seed, ...pick];
      if (group.reduce((sum, p) => sum + shapes.get(p.part).area, 0) > MAX_AREA) continue;
      tasks.push({ iter: coverCandidates({ cluster, seed, group, shapes, rejected }) });
    }
  }
  const queue = [], seen = new Set();
  const add = (cand) => {
    if (queue.length >= MAX_ATTEMPTED) return;
    const key = coverKey(cand.cover, cand.removed);
    if (seen.has(key)) return;
    seen.add(key);
    queue.push(cand);
  };
  for (let round = 0; round < PASS_CAP; round++) {
    for (const task of tasks) {
      if (queue.length >= MAX_ATTEMPTED) return queue;
      const step = task.iter.next();
      if (!step.done) add(step.value);
    }
  }
  return queue;
}

/**
 * 纯候选生成（不跑物理校验、不读照片）：同层同色同族相接 1-3 件的精确覆盖 + 单件一格伸缩。
 * @param {{model:object, catalog:object, grid:object}} input
 * @returns {{candidates:Array<{kind:string, removed:Array, cover:Array, cells:Array, cluster:number}>, rejected:object}}
 */
export function structureCandidates({ model, catalog, grid } = {}) {
  const rejected = {};
  if (!validInput(model, catalog, grid)) return { candidates: [], rejected: { 'input-invalid': 1 } };
  const shapes = plainShapes(catalog), locked = protectedIds(model), owner = occupancy(model, catalog, grid);
  const visible = new Set(exposedCells(model.parts, catalog, grid).map((c) => c.part?.id).filter(Boolean));
  const seeds = model.parts.filter((p) => shapes.has(p.part) && !locked.has(p.id) && visible.has(p.id)
    && FAMILIES.has(shapes.get(p.part).kind) && (p.rot ?? 0) % 90 === 0)
    .sort((a, b) => a.at[1] - b.at[1] || a.at[2] - b.at[2] || a.at[0] - b.at[0]
      || (a.step ?? 0) - (b.step ?? 0) || byId(a, b));
  return { candidates: generate({ grid, shapes, seeds, owner, summary: modelSummary(model, catalog), rejected }), rejected };
}

/**
 * 打分顺序（也是同分时的取舍顺序）：按「种类 + 种子」分桶后逐轮各取一个，
 * 单类或首个集群都吃不完整份预算。
 */
function scoringOrder(queue) {
  const buckets = new Map();
  for (const cand of queue) {
    const key = `${String(KIND_RANK[cand.kind]).padStart(2, '0')}:${String(cand.cluster).padStart(6, '0')}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(cand);
  }
  const keys = [...buckets.keys()].sort(), out = [];
  for (let round = 0; out.length < queue.length; round++) {
    for (const key of keys) { const list = buckets.get(key); if (round < list.length) out.push(list[round]); }
  }
  return out;
}

const supportedEvidence = (r) => r?.supported === true && Number.isFinite(r.score) && r.score > 0
  && Array.isArray(r.evidence) && r.evidence.length > 0 && r.evidence.every((id) => typeof id === 'string' && id);

/**
 * 同步、只读、确定性。`model` / `grid` 不被修改；未采纳时 `model` 原样返回。
 * @param {{model:object, catalog:object, grid:object}} input
 * @returns {{model:object, search:{attempted:number, examined:number, accepted:number, rejected:object, regions:Array}}}
 */
export function searchStructure({ model, catalog, grid } = {}) {
  const search = { attempted: 0, examined: 0, accepted: 0, rejected: {}, regions: [] };
  const { rejected } = search;
  if (!validInput(model, catalog, grid)) { rejected['input-invalid'] = 1; return { model, search }; }

  const baseline = validate(model, catalog, { seamAudit: true, motionAudit: true });
  if (!usable(baseline, model)) { rejected['baseline-unsafe'] = 1; return { model, search }; }

  const found = structureCandidates({ model, catalog, grid });
  Object.assign(rejected, found.rejected);
  search.attempted = found.candidates.length;
  if (!found.candidates.length) { rejected['no-candidate'] = (rejected['no-candidate'] ?? 0) + 1; return { model, search }; }

  const shapes = plainShapes(catalog);
  const ids = new Set(model.parts.map((p) => p.id)), counter = { next: 1 };
  // 证据优先：先用副本按同一规则预演新件 id，让打分器看到的就是该候选在模型里的真实落位。
  const scored = [];
  for (const cand of scoringOrder(found.candidates)) {
    const probe = localIds(cand.cover, ids, { next: counter.next });
    const judged = scoreStructureEvidence({ model, catalog, grid, removed: cand.removed, added: probe });
    if (!supportedEvidence(judged)) { rejected.evidence = (rejected.evidence ?? 0) + 1; continue; }
    scored.push({ cand, evidence: judged.evidence.slice(), score: judged.score });
  }
  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) return { model, search };

  const before = warningKeys(baseline, new Map(model.parts.map((p) => [p.id, p])), new Map());
  const boxes = new Map(), connectors = new Map();
  for (const p of model.parts) {
    boxes.set(p.id, partBoxes(p, catalog.parts[p.part]));
    connectors.set(p.id, partConnectors(p, catalog.parts[p.part]));
  }

  // 高分优先逐个物理验收，第一个通过的就是「唯一一处最高置信改动」。
  for (const [i, hit] of scored.entries()) {
    if (search.examined >= MAX_EXAMINED) { rejected.budget = scored.length - i; break; }
    search.examined++;
    const { cand } = hit;
    const rest = model.parts.filter((p) => !cand.removed.includes(p));
    const outside = rest.map((p) => ({ id: p.id, boxes: boxes.get(p.id), ...connectors.get(p.id) }));
    const safe = safeCandidate({ cover: cand.cover, catalog, outside, model, rest, removed: cand.removed,
      cells: cand.cells, shapes, before, ids, counter, beforeContacts: contacts(cand.removed, outside, catalog) });
    if (!safe) { rejected.unsafe = (rejected.unsafe ?? 0) + 1; continue; }
    search.accepted = 1;
    search.regions = [{ id: 'structure-1', kind: cand.kind, applied: true, reason: 'accepted',
      removedIds: cand.removed.map((p) => p.id), addedIds: safe.added.map((p) => p.id),
      evidence: hit.evidence, score: hit.score }];
    return { model: safe.candidate, search };
  }
  return { model, search };
}
