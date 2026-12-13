/**
 * @fileoverview Phase 20-A：「受限外形增删提案」的纯候选生成器（`proposeShapeRepairs`）。
 *
 * 只回答一个问题：**相对同一份输入**，哪些「拆掉哪些件、补上哪些件」的局部改动最可能让外形更接近
 * 雕刻体素？它**不**构造成品、**不**跑 `validate`、**不**看照片打分——那是 20-D 的编排与 20-B 的
 * 证据门槛。因此这里返回的每一条都可能在 20-D 的物理双审计里被否；`limit` 统计的是**返回的独特
 * 提案数**（含后续物理无效者），而不是采纳数。
 *
 * ## 提案形态
 *
 * `{ kind: 'grow'|'trim'|'add'|'remove', removedIds: string[], addedParts: [...] }`
 * · 每项独立针对**同一份输入**：不写 `id`、不写整模、不写分数；`removedIds` 与 `addedParts`
 *   至少一边非空。
 * · `add`：在声明网格内、有真实扣合的顶上补一整颗小型朝上普通砖/板；
 * · `remove`：移去一整颗小型朝上普通砖/板（只在其占地**全部**未被雕刻体素覆盖、且确实外露时提出）；
 * · `grow`/`trim`：把一颗外露的边缘原件沿 ±X/±Z 扩/缩到目录允许的宽深（另一维与片高不变）。
 *
 * ## 口径
 *
 * · 允许改动的只有 `plainShapes` 承认的普通砖/板（满顶凸点、单盒、整格、面积 ≤16），且必须
 *   朝上（`up:'+y'`）、无侧装、`rot` 为 90 的整数倍。圆件、斜面、SNOT、异形件与 `protectedIds`
 *   锁定的件（用户锁、引用、组件、活动件、未知实例字段……）**只作外围障碍**，绝不作为改动目标。
 * · 实际占据一律用 `model` 的 `partBoxes`（多盒、保守取整）；`grid` 的雕刻体素与照片保持最初值，
 *   只作为「模型与雕刻分歧」的证据，不当作模型占用。
 * · 新件必须落在声明网格内、与保留件零穿模（真实多盒 `boxesCollide`），并且与保留件有**真实连接器
 *   扣合**（`contacts`：凸点↔底孔/轴孔），绝不把「格是空的」当成物理可行。
 * · 新件的颜色与步序只从真实接触的支撑件推断：颜色取接触支撑的众数（同数取小值），步序取下方支撑
 *   最大步 + 1；没有下方支撑时退回「贴在上方件之下」，最早一步。坐标一律整数，不捏造悬空小数。
 * · 预算先按「分歧证据 / 纯边界」分档，再按「种类 + 高度」分桶逐轮公平取件，任何一高度/一类都
 *   吃不完整份预算；桶内按（改动量 → 坐标 → 件号/尺寸）确定性排序，并用与顺序无关的签名跨桶去重。
 * · 单层最多检查 192 个补件锚点（按「雕刻缺口优先 → z → x」取前 192 个）：这是生成期预算，
 *   不改变判据，只保证超大网格上的确定性有界耗时。
 *
 * ## 边界（诚实声明）
 *
 * · 纯同步、只读、零 I/O、不联网；连续调用不修改 `model` / `catalog` / `grid` / `index`。
 * · `index.at` 用于 `add` 的逐锚点检索（需要先把自由格物化成 `Set`，体量过大时退回同一判据的直接
 *   判定）；`grow`/`trim` 直接读 `index.variants` 的同一张宽度/深度表。两者都来自
 *   `tools/multilayer-catalog.mjs` 的 `buildMultilayerIndex`。
 * · 只做单点局部改动，不做跨件联合优化、不重排步序、不改颜色、不跨轮迭代（多轮由 20-D 负责）。
 * · 输入不合法（缺目录/网格/索引、零件几何不可读）时返回空数组，不抛错、不静默猜。
 */
import { boxesCollide, partBoxes } from '../src/core/collision/boxes.js';
import { partConnectors } from '../src/core/connectors/matching.js';
import { contacts, plainShapes, protectedIds } from '../src/core/convert/choices/local-search.js';

const KINDS = Object.freeze(['remove', 'trim', 'add', 'grow']);
const KIND_RANK = Object.freeze({ remove: 0, trim: 1, add: 2, grow: 3 });
const PLAIN_KINDS = new Set(['brick', 'plate']);
const DEFAULT_LIMIT = 128;
/** 与 20-D 的总尝试上限同口径：提案再多也没有意义。 */
const MAX_LIMIT = 256;
/** 单件面积上限（与 `local-search.js` 的 `plainShapes` 预算一致，保证「小型」）。 */
const MAX_AREA = 16;
/** 每个 (原件, 轴, 方向) 最多取几个目录尺寸；每个锚点最多发几个尺寸。 */
const MAX_TARGETS = 3, MAX_PER_SITE = 3;
/** 每层最多看多少个候选锚点；每个 (种类, 高度) 桶最多收多少条；全局最多收多少条。 */
const MAX_ANCHORS_PER_LEVEL = 192, MAX_PER_BUCKET = 384, MAX_COLLECTED = 4096;
/** 物化自由格 Set 的体量上限：超过就退回同一判据的直接判定。 */
const MAX_FREE_CELLS = 200000;
const EPS = 1e-6;
const AROUND = Object.freeze([[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]);
const GRID_AXES = Object.freeze(['xStuds', 'yPlates', 'zStuds']);

const pad = (n) => String(n).padStart(6, '0');
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const cmpPart = (a, b) => (a.part < b.part ? -1 : a.part > b.part ? 1 : a.rot - b.rot);
const intAt = (p) => Array.isArray(p.at) && p.at.length === 3 && p.at.every(Number.isSafeInteger);
const stepValue = (v) => (Number.isSafeInteger(v) && v >= 1 ? v : null);

// ───────────────────────────── 入参校验 ─────────────────────────────

function validInput(model, catalog, grid, index) {
  if (!Array.isArray(model?.parts) || !model.parts.length) return false;
  if (!catalog || typeof catalog.parts !== 'object' || !catalog.parts) return false;
  if (!grid || typeof grid.get !== 'function' || typeof grid.idx !== 'function'
    || typeof grid.inBounds !== 'function') return false;
  if (!GRID_AXES.every((k) => Number.isSafeInteger(grid[k]) && grid[k] > 0)) return false;
  if (!grid.data || grid.data.length !== grid.xStuds * grid.yPlates * grid.zStuds) return false;
  if (!index || typeof index !== 'object' || !Array.isArray(index.variants)
    || typeof index.at !== 'function') return false;
  return model.parts.every((p) => p && typeof p.id === 'string' && p.id.length > 0
    && typeof p.part === 'string' && Object.hasOwn(catalog.parts, p.part)
    && Array.isArray(p.at) && p.at.length === 3 && p.at.every(Number.isFinite));
}

// ───────────────────────────── 几何小工具 ─────────────────────────────

/** 普通件在 XZ 上的占地（`rot` 90/270 交换 x/z）与片高。 */
function footprintOf(p, shape) {
  const [w, d] = (p.rot ?? 0) % 180 ? [shape.sz, shape.sx] : [shape.sx, shape.sz];
  return { x0: p.at[0], y0: p.at[1], z0: p.at[2], w, d, h: shape.h, kind: shape.kind };
}

/** 一个整格长方体的体素列表（y 为片）。 */
function rectCells({ x0, y0, z0, w, d, h }) {
  const out = [];
  for (let y = y0; y < y0 + h; y++) {
    for (let z = z0; z < z0 + d; z++) for (let x = x0; x < x0 + w; x++) out.push([x, y, z]);
  }
  return out;
}

const cellKey = ([x, y, z]) => `${x},${y},${z}`;

/** 目录允许的「宽深」表：`${kind}|${h}` → `${w}x${d}` → 一个规范方向条目。 */
function shapeTable(index, catalog) {
  const table = new Map();
  for (const v of index.variants) {
    if (!v || !PLAIN_KINDS.has(v.kind) || !catalog.parts[v.part]) continue;
    const { part, rot, w, d, h, kind } = v;
    if (![w, d, h].every(Number.isSafeInteger) || w < 1 || d < 1 || h < 1) continue;
    if (w * d > MAX_AREA) continue;
    const bucket = `${kind}|${h}`;
    if (!table.has(bucket)) table.set(bucket, new Map());
    const dims = `${w}x${d}`;
    if (!table.get(bucket).has(dims)) table.get(bucket).set(dims, { part, rot, w, d, h, kind, area: w * d });
  }
  return table;
}

// ───────────────────────────── 只读上下文 ─────────────────────────────

/**
 * 一次调用内共享的只读上下文：普通形状表、锁定集、逐件几何、保守占用表。
 * 任何零件几何不可读（多盒/未知 pose 抛错）时整体返回 null，调用方退回空数组。
 */
function buildContext({ model, catalog, grid, index }) {
  const shapes = plainShapes(catalog);
  const locked = protectedIds(model);
  const parts = model.parts.map((p) => {
    const def = catalog.parts[p.part];
    return { p, boxes: partBoxes(p, def), conn: partConnectors(p, def) };
  });

  // 保守占用：盒按 floor/ceil 取整，宁可多算一格也不漏检（与 structure-search 同向）。
  const owner = new Map();
  for (const { p, boxes } of parts) {
    for (const b of boxes) {
      const x0 = Math.floor(b.x0 + EPS), x1 = Math.ceil(b.x1 - EPS);
      const y0 = Math.floor(b.y0 + EPS), y1 = Math.ceil(b.y1 - EPS);
      const z0 = Math.floor(b.z0 + EPS), z1 = Math.ceil(b.z1 - EPS);
      for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) {
        if (!grid.inBounds(x, y, z)) continue;
        const i = grid.idx(x, y, z);
        const prev = owner.get(i);
        if (prev === undefined) owner.set(i, p.id);
        else if (prev !== p.id) owner.set(i, null);
      }
    }
  }

  const ctx = {
    model, catalog, grid, index, shapes, locked, parts, owner,
    solid: (x, y, z) => grid.inBounds(x, y, z) && owner.has(grid.idx(x, y, z)),
    free: (x, y, z) => grid.inBounds(x, y, z) && !owner.has(grid.idx(x, y, z)),
    carved: (x, y, z) => grid.inBounds(x, y, z) && Boolean(grid.get(x, y, z)),
    outsideAll: parts.map(({ p, boxes, conn }) => ({ id: p.id, p, boxes, studs: conn.studs, receptors: conn.receptors })),
    _eligible: null,
  };
  ctx.freeSet = grid.xStuds * grid.yPlates * grid.zStuds <= MAX_FREE_CELLS ? freeKeySet(ctx) : null;
  return ctx;
}

/** 声明网格内所有未被模型占用的格（键与 `index.at` 同格式）。 */
function freeKeySet(ctx) {
  const { xStuds, yPlates, zStuds } = ctx.grid;
  const set = new Set();
  for (let y = 0; y < yPlates; y++) for (let z = 0; z < zStuds; z++) for (let x = 0; x < xStuds; x++) {
    if (!ctx.owner.has(ctx.grid.idx(x, y, z))) set.add(`${x},${y},${z}`);
  }
  return set;
}

/** 可以作为改动目标的普通件：形状普通、朝上、未锁定、整格落位、完全在声明网格内。 */
function eligibleParts(ctx) {
  if (ctx._eligible) return ctx._eligible;
  const out = [];
  for (const entry of ctx.parts) {
    const { p } = entry;
    const shape = ctx.shapes.get(p.part);
    if (!shape || !PLAIN_KINDS.has(shape.kind)) continue;
    if (ctx.locked.has(p.id)) continue;
    if ((p.up ?? '+y') !== '+y' || p.snot) continue;
    if ((p.rot ?? 0) % 90 !== 0) continue;
    if (!intAt(p) || !Number.isSafeInteger(p.color)) continue;
    if (Array.isArray(p.rootAt) && p.rootAt.some((v, i) => v !== p.at[i])) continue;
    const cells = rectCells(footprintOf(p, shape));
    if (!cells.length || cells.some(([x, y, z]) => !ctx.grid.inBounds(x, y, z))) continue;
    out.push({ p, shape, cells });
  }
  out.sort((a, b) => a.p.at[1] - b.p.at[1] || a.p.at[2] - b.p.at[2] || a.p.at[0] - b.p.at[0] || byId(a.p, b.p));
  ctx._eligible = out;
  return out;
}

/** 该件是否真的外露（六个邻域至少一面通到网格外或空格）：只有外形上的件才值得改。 */
function exposedPart(id, cells, ctx) {
  for (const [x, y, z] of cells) {
    for (const [dx, dy, dz] of AROUND) {
      const nx = x + dx, ny = y + dy, nz = z + dz;
      if (!ctx.grid.inBounds(nx, ny, nz) || !ctx.owner.has(ctx.grid.idx(nx, ny, nz))) return true;
    }
  }
  return false;
}

// ───────────────────────── 物理可行性（轻量、真实几何） ─────────────────────────

const specBoxes = (spec, ctx) => partBoxes(spec, ctx.catalog.parts[spec.part]);

function insideGrid(boxes, ctx) {
  const { xStuds, yPlates, zStuds } = ctx.grid;
  return boxes.every((b) => b.x0 >= -EPS && b.y0 >= -EPS && b.z0 >= -EPS
    && b.x1 <= xStuds + EPS && b.y1 <= yPlates + EPS && b.z1 <= zStuds + EPS);
}

/** 新件与任何保留件（`excludeId` 之外）真实多盒穿模即不可行。 */
function collides(spec, boxes, ctx, excludeId) {
  return ctx.parts.some(({ p, boxes: other }) => p.id !== excludeId && Boolean(boxesCollide(boxes, other)));
}

/** 只保留包围盒在 1 格/1 片内可能相接的保留件，扣合判定与全量一致但更快。 */
function nearbyOutside(ctx, boxes, excludeId) {
  return ctx.outsideAll.filter((o) => o.id !== excludeId && o.boxes.some((q) => boxes.some((a) =>
    a.x0 - 1 <= q.x1 && q.x0 <= a.x1 + 1 && a.y0 - 1 <= q.y1 && q.y0 <= a.y1 + 1
    && a.z0 - 1 <= q.z1 && q.z0 <= a.z1 + 1)));
}

/** 普通砖/板只有顶凸点与底孔：扣合必然来自正下方或正上方的实体，先做廉价必要判据。 */
function hasVerticalNeighbour(x0, y0, z0, w, d, h, ctx) {
  for (let z = z0; z < z0 + d; z++) for (let x = x0; x < x0 + w; x++) {
    if (ctx.solid(x, y0 - 1, z) || ctx.solid(x, y0 + h, z)) return true;
  }
  return false;
}

/** 真实扣合到的保留件（凸点↔底孔/轴孔）；空数组表示这颗新件根本扣不住。 */
function contacting(spec, boxes, ctx, excludeId) {
  const outside = nearbyOutside(ctx, boxes, excludeId);
  const hits = [];
  for (const o of outside) if (contacts([spec], [o], ctx.catalog).size) hits.push(o);
  return hits;
}

/** 接触件里是否正压在新件下方（盒顶与新件底同高）。 */
function sitsBelow(o, boxes) {
  const bottom = Math.min(...boxes.map((b) => b.y0));
  return o.boxes.some((q) => Math.abs(q.y1 - bottom) <= 0.15);
}

/** 颜色取接触支撑的众数；同数取更小的颜色号，保证确定性。 */
function inferColor(parts) {
  const counts = new Map();
  for (const p of parts) if (Number.isSafeInteger(p.color)) counts.set(p.color, (counts.get(p.color) ?? 0) + 1);
  if (!counts.size) return null;
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
}

/** 步序：下方支撑最大步 + 1；只有上方接触时排在它之前；都没有就从 1 起。 */
function inferStep(below, all) {
  const under = below.map((p) => p.step).filter((s) => Number.isSafeInteger(s) && s >= 1);
  if (under.length) return Math.max(...under) + 1;
  const any = all.map((p) => p.step).filter((s) => Number.isSafeInteger(s) && s >= 1);
  if (any.length) return Math.max(1, Math.min(...any) - 1);
  return 1;
}

// ───────────────────────────── 提案构造 ─────────────────────────────

const addedKey = (a) => [a.part, a.color, a.at[0], a.at[1], a.at[2], a.rot, a.step].join('|');

/** 与顺序无关的提案签名：同一基线上的同一提案只出现一次。 */
function signature(pr) {
  return `${pr.kind}|${[...pr.removedIds].sort().join(',')}|${pr.addedParts.map(addedKey).sort().join(';')}`;
}

function makeProposal(kind, removed, added) {
  return {
    kind,
    removedIds: removed.map((p) => p.id),
    addedParts: added.map((a) => ({
      part: a.part, color: a.color, at: [...a.at], rot: a.rot ?? 0, step: stepValue(a.step), status: 'inferred',
    })),
  };
}

// ───────────────────────────── 候选生成 ─────────────────────────────

/**
 * `remove`：整件占地**全部**未被雕刻体素覆盖（模型多出来的材料），且该件确实外露。
 * 只提一整颗，不拆件、不改尺寸——拆件是 `structure-search` 与 20-C 的事。
 */
function removeCandidates(ctx) {
  const out = [];
  if (ctx.model.parts.length <= 1) return out;   // 删光就没有模型了
  for (const { p, cells } of eligibleParts(ctx)) {
    if (!exposedPart(p.id, cells, ctx)) continue;
    if (cells.some(([x, y, z]) => ctx.carved(x, y, z))) continue;
    out.push({
      kind: 'remove',
      y: p.at[1],
      priority: 0,
      sortSize: cells.length,
      order: `${pad(p.at[2])}|${pad(p.at[0])}|${p.id}`,
      proposal: makeProposal('remove', [p], []),
    });
  }
  return out;
}

/**
 * `grow` / `trim`：把一颗外露的边缘原件沿 ±X/±Z 换成目录里更宽/更窄的普通砖/板。
 * 缩：新占地必须是原占地的子集；扩：新增格必须全空且在网格内，且新件仍与保留件真实扣合
 * （另一端的邻件可以存在，不做 structure-search 的「自由端」限制）。
 */
function shapeChangeCandidates(ctx, table) {
  const out = [];
  for (const { p, shape, cells } of eligibleParts(ctx)) {
    if (!exposedPart(p.id, cells, ctx)) continue;
    const fp = footprintOf(p, shape);
    const own = new Set(cells.map(cellKey));
    const row = table.get(`${shape.kind}|${shape.h}`);
    if (!row) continue;
    const targets = [...row.values()];
    for (const axis of [0, 2]) {
      for (const sign of [-1, 1]) {
        const growth = (t) => (axis === 0 ? t.w - fp.w : t.d - fp.d);
        const shrink = (t) => (axis === 0 ? fp.w - t.w : fp.d - t.d);
        const grows = targets
          .filter((t) => (axis === 0 ? t.w > fp.w && t.d === fp.d : t.d > fp.d && t.w === fp.w))
          .sort((a, b) => growth(a) - growth(b) || a.area - b.area || cmpPart(a, b))
          .slice(0, MAX_TARGETS);
        for (const t of grows) {
          const nx = axis === 0 && sign < 0 ? fp.x0 - (t.w - fp.w) : fp.x0;
          const nz = axis === 2 && sign < 0 ? fp.z0 - (t.d - fp.d) : fp.z0;
          if (nx < 0 || nz < 0 || nx + t.w > ctx.grid.xStuds || nz + t.d > ctx.grid.zStuds) continue;
          const addedCells = rectCells({ x0: nx, y0: fp.y0, z0: nz, w: t.w, d: t.d, h: fp.h })
            .filter((c) => !own.has(cellKey(c)));
          if (!addedCells.length || !addedCells.every(([x, y, z]) => ctx.free(x, y, z))) continue;
          const spec = { part: t.part, at: [nx, fp.y0, nz], rot: t.rot, color: p.color, step: stepValue(p.step) };
          const boxes = specBoxes(spec, ctx);
          if (!insideGrid(boxes, ctx) || collides(spec, boxes, ctx, p.id)) continue;
          if (!hasVerticalNeighbour(nx, fp.y0, nz, t.w, t.d, fp.h, ctx)) continue;
          if (!contacting(spec, boxes, ctx, p.id).length) continue;
          const carved = addedCells.filter(([x, y, z]) => ctx.carved(x, y, z)).length;
          out.push({
            kind: 'grow',
            y: fp.y0,
            priority: carved === addedCells.length ? 0 : 1,
            sortSize: addedCells.length,
            order: `${pad(fp.z0)}|${pad(fp.x0)}|${pad(axis)}|${pad(sign + 1)}|${t.part}|${pad(t.w)}|${pad(t.d)}`,
            proposal: makeProposal('grow', [p], [spec]),
          });
        }

        const trims = targets
          .filter((t) => (axis === 0 ? t.w < fp.w && t.d === fp.d : t.d < fp.d && t.w === fp.w))
          .sort((a, b) => shrink(a) - shrink(b) || a.area - b.area || cmpPart(a, b))
          .slice(0, MAX_TARGETS);
        for (const t of trims) {
          const nx = axis === 0 && sign < 0 ? fp.x0 + (fp.w - t.w) : fp.x0;
          const nz = axis === 2 && sign < 0 ? fp.z0 + (fp.d - t.d) : fp.z0;
          const next = rectCells({ x0: nx, y0: fp.y0, z0: nz, w: t.w, d: t.d, h: fp.h });
          const kept = new Set(next.map(cellKey));
          const removedCells = cells.filter((c) => !kept.has(cellKey(c)));
          if (!removedCells.length) continue;
          const spec = { part: t.part, at: [nx, fp.y0, nz], rot: t.rot, color: p.color, step: stepValue(p.step) };
          const boxes = specBoxes(spec, ctx);
          if (!insideGrid(boxes, ctx)) continue;   // 子集必然不穿模，但仍须落在网格内
          if (!hasVerticalNeighbour(nx, fp.y0, nz, t.w, t.d, fp.h, ctx)) continue;
          if (!contacting(spec, boxes, ctx, p.id).length) continue;
          const carved = removedCells.filter(([x, y, z]) => ctx.carved(x, y, z)).length;
          out.push({
            kind: 'trim',
            y: fp.y0,
            priority: carved === 0 ? 0 : 1,
            sortSize: removedCells.length,
            order: `${pad(fp.z0)}|${pad(fp.x0)}|${pad(axis)}|${pad(sign + 1)}|${t.part}|${pad(t.w)}|${pad(t.d)}`,
            proposal: makeProposal('trim', [p], [spec]),
          });
        }
      }
    }
  }
  return out;
}

/**
 * `add`：在每一层，把「有空、且六邻域有实体」的空格当作锚点，用目录方向表找整颗放得下的
 * 普通砖/板；占地必须**全部**属于雕刻体素（缺口，优先）或**全部**不属于（在实心顶上补一颗），
 * 部分有、部分没有的一律不猜。新件必须有真实扣合，颜色/步序从支撑件推断。
 */
function addCandidates(ctx, table, limit) {
  const out = [];
  const variants = [];
  for (const bucket of table.values()) for (const v of bucket.values()) variants.push(v);
  variants.sort((a, b) => a.area - b.area || cmpPart(a, b));
  const { xStuds, yPlates, zStuds } = ctx.grid;
  for (let y = 0; y < yPlates && out.length < limit; y++) {
    const anchors = [];
    for (let z = 0; z < zStuds; z++) for (let x = 0; x < xStuds; x++) {
      if (!ctx.free(x, y, z)) continue;
      let neighbour = false;
      for (const [dx, dy, dz] of AROUND) {
        if (ctx.solid(x + dx, y + dy, z + dz)) { neighbour = true; break; }
      }
      if (!neighbour) continue;
      anchors.push({ x, z, missing: ctx.carved(x, y, z) });
    }
    anchors.sort((a, b) => (a.missing === b.missing ? 0 : a.missing ? -1 : 1) || a.z - b.z || a.x - b.x);
    for (const anchor of anchors.slice(0, MAX_ANCHORS_PER_LEVEL)) {
      if (out.length >= limit) break;
      const fits = [];
      const raw = ctx.freeSet
        ? ctx.index.at({ x: anchor.x, y, z: anchor.z, cells: ctx.freeSet })
        : variants.filter((v) => fitsFree(ctx, anchor.x, y, anchor.z, v));
      for (const v of raw) {
        if (!v || !ctx.catalog.parts[v.part]) continue;
        if (v.w * v.d > MAX_AREA) continue;
        if (y + v.h > yPlates || anchor.x + v.w > xStuds || anchor.z + v.d > zStuds) continue;
        const spec = { part: v.part, at: [anchor.x, y, anchor.z], rot: v.rot };
        const boxes = specBoxes(spec, ctx);
        if (!insideGrid(boxes, ctx) || collides(spec, boxes, ctx, null)) continue;
        if (!hasVerticalNeighbour(anchor.x, y, anchor.z, v.w, v.d, v.h, ctx)) continue;
        const hits = contacting(spec, boxes, ctx, null);
        if (!hits.length) continue;
        const cells = rectCells({ x0: anchor.x, y0: y, z0: anchor.z, w: v.w, d: v.d, h: v.h });
        const carved = cells.filter(([x, cy, cz]) => ctx.carved(x, cy, cz)).length;
        if (carved !== 0 && carved !== cells.length) continue;
        const support = hits.filter((o) => sitsBelow(o, boxes));
        const color = inferColor((support.length ? support : hits).map((o) => o.p));
        if (color === null) continue;
        const step = inferStep(support.map((o) => o.p), hits.map((o) => o.p));
        fits.push({
          priority: carved ? 0 : 1,
          area: v.w * v.d,
          order: `${v.part}|${pad(v.w)}|${pad(v.d)}|${pad(v.rot)}`,
          spec: { part: v.part, at: [anchor.x, y, anchor.z], rot: v.rot, color, step },
        });
      }
      // 补缺口优先大件（一颗补满），在实心顶上补优先小件（改动最小）。
      fits.sort((a, b) => a.priority - b.priority
        || (a.priority === 0 ? b.area - a.area : a.area - b.area)
        || (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
      for (const fit of fits.slice(0, MAX_PER_SITE)) {
        if (out.length >= limit) break;
        out.push({
          kind: 'add',
          y,
          priority: fit.priority,
          sortSize: fit.priority === 0 ? -fit.area : fit.area,
          order: `${pad(anchor.z)}|${pad(anchor.x)}|${fit.order}`,
          proposal: makeProposal('add', [], [fit.spec]),
        });
      }
    }
  }
  return out;
}

/** 直接判定（不物化自由格 Set 的回落路径）：整颗落位格必须都空且在界内。 */
function fitsFree(ctx, x0, y0, z0, v) {
  for (let dy = 0; dy < v.h; dy++) for (let dz = 0; dz < v.d; dz++) for (let dx = 0; dx < v.w; dx++) {
    if (!ctx.free(x0 + dx, y0 + dy, z0 + dz)) return false;
  }
  return true;
}

// ───────────────────────────── 主入口 ─────────────────────────────

/**
 * 生成受限的外形增删提案。纯函数、同步、只读；`model` / `catalog` / `grid` / `index` 都不被修改。
 *
 * @param {object} input
 * @param {object} input.model 基线模型（`parts` 必填；可能已被上一轮修正过）
 * @param {object} input.catalog 合并目录 `{ parts }`
 * @param {object} input.grid 声明网格（`VoxelGrid`：`data` 是**最初**的雕刻体素，照片/颜色也保持最初值）
 * @param {object} input.index `buildMultilayerIndex(catalog)` 的结果（`variants` + `at`）
 * @param {number} [input.limit=128] 最多返回多少条**独特**提案（含后续物理无效者，上限 256）
 * @returns {Array<{kind:'grow'|'trim'|'add'|'remove', removedIds:string[],
 *   addedParts:Array<{part:string,color:number,at:number[],rot:number,step:number|null,status:'inferred'}>}>}
 */
export function proposeShapeRepairs({ model, catalog, grid, index, limit = DEFAULT_LIMIT } = {}) {
  if (!validInput(model, catalog, grid, index)) return [];
  const cap = Number.isFinite(limit) ? Math.max(0, Math.min(MAX_LIMIT, Math.floor(limit))) : DEFAULT_LIMIT;
  if (cap === 0) return [];

  let ctx;
  try {
    ctx = buildContext({ model, catalog, grid, index });
  } catch {
    return [];   // 目录/姿态不可读：宁可一件不提，也不拿错几何去猜
  }
  const table = shapeTable(index, catalog);
  if (!table.size) return [];

  const buckets = new Map();
  let collected = 0;
  const collect = (cand) => {
    if (collected >= MAX_COLLECTED || !KINDS.includes(cand.kind)) return;
    const key = `${cand.priority}|${cand.kind}|${cand.y}`;
    let list = buckets.get(key);
    if (!list) { list = []; buckets.set(key, list); }
    if (list.length >= MAX_PER_BUCKET) return;
    list.push(cand);
    collected++;
  };

  for (const cand of removeCandidates(ctx)) collect(cand);
  for (const cand of shapeChangeCandidates(ctx, table)) collect(cand);
  // 补件候选按层惰性推进即可，不必为了一份很小的 `limit` 生成到全局上限。
  for (const cand of addCandidates(ctx, table, Math.min(MAX_COLLECTED, Math.max(64, cap * 8)))) collect(cand);

  // 桶内：确定性坐标序 / 改动量；桶间：分歧证据优先 → 种类 → 高度。
  const ordered = [...buckets.entries()].map(([key, items]) => {
    const [priority, kind, y] = key.split('|');
    items.sort((a, b) => (a.sortSize ?? 0) - (b.sortSize ?? 0)
      || (a.order < b.order ? -1 : a.order > b.order ? 1 : 0));
    return { priority: Number(priority), kind, y: Number(y), items };
  }).sort((a, b) => a.priority - b.priority || KIND_RANK[a.kind] - KIND_RANK[b.kind] || a.y - b.y);

  // 先吃尽「模型与雕刻分歧」（证据类），再轮到边界类；每一类里逐轮公平取件，
  // 每轮每个 (种类, 高度) 桶至多出一条，任何一高度/一类都吃不完整份预算。
  const out = [], seen = new Set();
  for (const priority of [...new Set(ordered.map((b) => b.priority))]) {
    const group = ordered.filter((b) => b.priority === priority);
    for (let round = 0; out.length < cap; round++) {
      let any = false;
      for (const bucket of group) {
        if (out.length >= cap) break;
        const cand = bucket.items[round];
        if (!cand) continue;
        any = true;
        const key = signature(cand.proposal);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(cand.proposal);
      }
      if (!any) break;
    }
  }
  return out;
}
