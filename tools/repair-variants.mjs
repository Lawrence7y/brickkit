#!/usr/bin/env node
/**
 * @fileoverview Phase 20-C 特殊零件检索与等占据替换提案。
 *
 * 只回答一个问题：给定当前模型、合并目录、网格与 19-C 的普通矩形件索引，
 * 「同样一团体素，还能由哪些普通件拼出来」——注意是**同一团体素**（逐格占据不变），
 * 所以提案不改变外形轮廓，只改变内构、接缝走向、以及圆/方的细节。这些差异在照片里
 * 常常**不可辨**，因此每条提案都只是**检索机会**，不是「应该换」的结论，也不是证据：
 * 它不读照片、不读参考、不打分、不写 id、不跑物理验收（外部接触保护与审计按计划由 20-D 统一执行）。
 *
 * ## 三类提案（kind 只有 `variant` 与 `round` 两个值）
 *
 * 1. `variant`｜**同尺寸替换**：目录里同一外形包络、逐格接口完全相同的另一个件号。
 *    本模块的兼容清单刻意很小，只有一对：
 *      · `3004`（砖 1×2）↔ `3065`（砖 1×2，无中管）。
 *    准入不是「表里有就换」，而是逐条用目录实测核对：同 kind / 同 h / 同 `size`、
 *    `needsExactBoxCheck` 为假、`partBoxes` 恰好是**一个**与 `size × h` 完全重合的盒、
 *    每列恰好 1 个**顶面**（第 `h` 片）朝上顶凸点 + 1 个**底面**（第 0 片）格内底受体，
 *    且两件的**逐列接口签名与离格（内构）接口完全相等**。
 *    合并目录并没有记录「中管」这个几何，所以本模块只能证明「外部包络与接口逐格相同」，
 *    **不能**证明「无中管」在照片里可辨——见下方局限。
 * 2. `variant`｜**等占据合并 / 拆铺**：种子**单独成组**（这样单颗件也能拆铺），或与同层、同一步、
 *    同色、同族、同片高、侧面相接的 1–2 颗普通砖/板成组（一组至多 3 件、总面积 ≤ 16 格），
 *    用目录规范普通件做**精确覆盖**（复用 `local-search.js` 的 `covers`）：逐格占据完全相同，
 *    只有件的切分与接缝位置变了。
 *    覆盖里与原件逐格同形（件号 + 位置 + 朝向都相同）的件会被剔除——那种件其实没变，不该换 id。
 * 3. `round`｜**普通板多格拆为 1×1 圆板**：单件普通板（1–8 格）整块拆成逐格的 `4073`
 *    （圆板 1×1）。这不是 1 对 1：2×4 板会得到 8 颗圆板。准入依据同样逐格核对接口：
 *    被拆板每列恰好是「1 顶面凸点 + 1 底面格内受体」，而 `4073` 的单列签名与之完全一致。
 *
 * ## 逐列接口的口径（与真实连接器格式对齐）
 *
 * `partConnectors` 输出的 `pos` 是**世界坐标**：x/z 以格计、**y 以片计**，且顶凸点的 y 就是
 * 零件顶面（`h` 片）、底受体在底面（0 片）。所以「一格」在本模块里是**竖直柱**：列键取
 * `(x,z)`，凸点/受体的归属由**绝对片层**判定——顶凸点必须在 `h` 片、底受体必须在 0 片。
 * 落在面之间（内腔凸点、抬高底孔）或列心之外（格角内管、侧凸点）的连接器一律记入 `loose`，
 * 由判据拒绝，**绝不夹到最近一层**：夹层会把两件不同的接口伪造成相同。
 * 逐列签名文本的字段序固定为 `${side}:${dx}:${dz}:${kind}:${dir}:${ly}`（dx/dz 为格内偏移、
 * ly 为绝对片层），这样两件的比较不依赖任何写在源码里的魔数。
 *
 * ## 边界（都是刻意的保守）
 *
 * · **只提未锁定、未引用、朝上**的件：复用 `local-search.js` 的 `protectedIds`（用户锁、模块、
 *   侧装/SNOT、机构、支撑、步序引用、未知字段一律锁定），再加 `up === '+y'`、无 `snot`、
 *   `rot` 为 90° 整数倍、整数 `at`、目录里存在、色号合法。
 * · **色号是调色板整数（含 0）**：本仓库模型与 `tools/progressive-repair.mjs` 的提案契约都只接受
 *   安全整数色号（`Number.isSafeInteger`）；`0` 是合法色号（黑色），不是「缺值」。字符串色号不在
 *   本仓库口径内，作不了种子——本模块既不改色也不猜色，只是照抄原件的整数色号。
 * · **只提 19-C 索引认得的普通矩形外形**：种子形状必须出现在 `index.variants`（`kind|h|w×d`）里，
 *   索引不认得（斜面/SNOT/tile/圆件/异形）就整颗跳过。**不改索引**，只读 `index.variants` 与
 *   `index.at`；`index.at` 的 `cells` 必须是 `Set<"x,y,z">`，本模块按这个真实签名传参。
 *   新增的砖/板件还会用 `index.at` 在同一团释放体素上复核一次方向确实可铺；
 *   `round` 增件不在 19-C 索引家族内（索引只收砖/板），所以圆件只能用目录精确盒 + 接口核对，
 *   这一点在缺少索引条目时也不会静默放行。
 * · **占据必须逐格独占**：种子的每个体素在当前 `partBoxes` 归属里必须唯一属于它自己；
 *   任何外来件（含多盒异形件）伸进这些格，整条提案作废——不拿重叠的输入去算「等占据」。
 *   模型里只要有一颗件的 `partBoxes` 算不出来（重叠/姿态数据缺失），占据就是**未知**，
 *   本模块直接返回空提案，绝不把「算不出来」当成「没人占」。
 * · **不猜颜色、不改颜色**：提案只沿用原件颜色；等占据分组要求同色，跨色的相邻件不合并
 *   （否则就等于替用户选了一个颜色）。
 * · **确定性**：种子按 `(y, z, x, step, id)` 全序，覆盖枚举按件数从少到多、逐格索引升序，
 *   提案按 `(at, part, rot)` 排序后成键去重；方形件的 `rot 90°` 与 `0°` 占格相同，只发 `0°`。
 *   同样的输入在任何机器、任何次数下得到逐字相同的结果。
 * · **预算**：`limit` 默认 64、硬上限 256。三类提案各自成队列后**逐轮交替取件**，
 *   任一类都吃不完整份预算；单个种子每类至多 6 条，单个分组至多 2 条；
 *   入队时按提案键去重，重复提案不占队列名额。
 * · **输入不可变**：`model` / `catalog` / `grid` / `index` 一律只读，返回值是全新对象。
 *
 * ## 明确不宣称的东西
 *
 * · 不宣称「圆件 = 立方实心轮廓」：把一格拆成 `4073` 只声明「目录把该件记为 1×1×1 的外接盒、
 *   每格一个顶凸点与一个底受体」，圆形本体四个角是空的；只有在照片分辨率分不出那四个角时，
 *   它才是一个可能的解释。**绝不**用圆件的存在去反推「这里原本是实心方块」。
 * · 不宣称「全套目录可用」：能出现在 `addedParts` 里的件号只有 `3065`、`4073` 与合并目录里
 *   `plainShapes` 承认的规范普通砖/板；其余四千多件不在本模块的检索范围内。
 * · 不宣称「同包络 = 同一件」：`3004` 与 `3065`、方板与圆板的区别在目录里可能根本没有记录，
 *   这正是它们构成检索机会的原因，也是本模块不敢把它们当成结论的原因。
 *
 * @example
 * import { proposeVariantRepairs } from './tools/repair-variants.mjs';
 * const proposals = proposeVariantRepairs({ model, catalog, grid, index, limit: 64 });
 * // [{ kind:'variant', removedIds:['p3'], addedParts:[{ part:'3065', color:4, at:[0,0,0], rot:0, step:1, status:'inferred' }] }, …]
 */
import { needsExactBoxCheck, partBoxes } from '../src/core/collision/boxes.js';
import { partConnectors } from '../src/core/connectors/matching.js';
import { readPartShape } from '../src/core/convert/parts/part-catalog-index.js';
import { covers, plainShapes, protectedIds } from '../src/core/convert/choices/local-search.js';

/** 预算缺省值与硬上限（`limit` 超出即截断，绝不「大致遵守」）。 */
const DEFAULT_LIMIT = 64;
const HARD_LIMIT = 256;
/** 等占据分组：总面积上限与件数上限（与 `local-search.js` 的 `MAX_AREA = 16` 同口径）。 */
const MAX_GROUP_AREA = 16;
const MAX_GROUP_PARTS = 3;
/**
 * 单颗种子每一类最多产出的提案数（防止一个种子吃满预算）。
 * 等占据一类要同时装下「自己的拆铺」「与单颗邻居的合并」「与两颗邻居的合并」，所以给 6：
 * 单个分组仍只贡献 `MAX_PER_GROUP` 条，三类名额互不挤占。
 */
const MAX_PER_SEED = 6;
/** 单个等占据分组最多贡献的提案数：种子自己的拆铺与带伙伴的合并各留名额，不让一个分组吃满。 */
const MAX_PER_GROUP = 2;
/** 每块补丁允许的精确覆盖搜索节点数（确定性计数，不随机器快慢变化）。 */
const PATCH_NODES = 512;
/** 只做普通砖与普通板的重新切分；圆件、tile、斜面、SNOT 一律不参与。 */
const RETILE_FAMILIES = new Set(['brick', 'plate']);
/** 家族与片高必须一一对应，否则「同片高」这条前提就不再成立。 */
const PLAIN_H = Object.freeze({ brick: 3, plate: 1 });
/** 1×1 圆板 `4073` 的专项判据：`round` 家族固定 1 片高、1×1 格。 */
const ROUND_H = Object.freeze({ round: 1 });
/** 圆板拆铺的格数上限：`covers` 一件补丁至多 8 个件。 */
const MAX_ROUND_CELLS = 8;
/** 圆板 1×1 的规范件号。刻意只收这一颗，不把整个 round 家族都当成可用。 */
const ROUND_SPLIT_PLATE = '4073';

/**
 * 同尺寸替换的兼容清单：`件号 → 可替换的另一个件号`。
 *
 * 清单故意很小，并且**不是**准入依据——真正的准入是运行时逐条核对目录实测接口
 * （见 `sameCellInterface`）。这里只声明「这一对值得去核对」。
 * · `3004` 砖 1×2 ↔ `3065` 砖 1×2（无中管）：合并目录里两件的 `kind/size/h`、
 *   精确盒、逐列顶凸点与底受体完全相同，差别只有名称声明的「无中管」内构。
 *   3065 常用于透明材质，但**件号不等于透明**，本模块不据此推断任何颜色或材质。
 */
const SAME_ENVELOPE_SUBSTITUTES = Object.freeze({
  3004: Object.freeze(['3065']),
  3065: Object.freeze(['3004']),
});

/** 本模块承认的受体种类（与 19-C 同口径：反凸点与轴孔）。 */
const RECEPTOR_KINDS = new Set(['antistud', 'axle']);

const EPS = 1e-6;
const round6 = (v) => Math.round(v / EPS) * EPS;
const frac = (v) => round6(v - Math.floor(v));

/** 逐列签名的字段序：`${side}:${dx}:${dz}:${kind}:${dir}:${ly}`（ly 为**绝对**片层）。 */
const cellText = (side, dx, dz, kind, dir, ly) => `${side}:${round6(dx)}:${round6(dz)}:${kind}:${dir}:${round6(ly)}`;
/** 离格（不归属任何一列）连接器的比较文本：坐标是局部世界坐标，不夹层、不取整。 */
const looseText = (side, kind, pos, dir) => `${side}|${kind}|${round6(pos[0])},${round6(pos[1])},${round6(pos[2])}|${dir}`;

/** 稳定件号比较（避免依赖 locale 与输入顺序）。 */
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** `limit` 归一：缺省 64，非有限数按缺省，负数与 0 得 0（严守预算，不「大致」）。 */
function budgetOf(limit) {
  if (limit === undefined) return DEFAULT_LIMIT;
  const n = Number(limit);
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.max(0, Math.min(Math.floor(n), HARD_LIMIT));
}

/** 入参必须完整可信：缺任一项都不猜，直接返回空提案（调用方负责先建索引）。 */
function validInput(model, catalog, grid, index) {
  if (!model || typeof model !== 'object' || !Array.isArray(model.parts) || model.parts.length === 0) return false;
  if (!catalog || typeof catalog !== 'object' || !catalog.parts || typeof catalog.parts !== 'object') return false;
  if (!grid || typeof grid !== 'object') return false;
  if (!['xStuds', 'yPlates', 'zStuds'].every((k) => Number.isSafeInteger(grid[k]) && grid[k] > 0)) return false;
  if (!['get', 'idx', 'inBounds'].every((k) => typeof grid[k] === 'function')) return false;
  if (!index || typeof index !== 'object' || !Array.isArray(index.variants) || typeof index.at !== 'function') return false;
  return model.parts.every((p) => p && typeof p.id === 'string' && p.id
    && catalog.parts[p.part] && Array.isArray(p.at) && p.at.length === 3
    && p.at.every((v) => Number.isFinite(v)));
}

/**
 * 色号是否可用：本仓库模型与提案契约都用**整数调色板色号**（`0` 是黑色，合法），
 * 字符串色号不在口径内（下游 `tools/progressive-repair.mjs` 只认安全整数色号）。
 * 这里既不补默认色、也不接受「差不多」的色号。
 */
function usableColor(color) {
  return Number.isSafeInteger(color) && color >= 0;
}

/**
 * 连接器的**逐列**归属：列 = 竖直柱 `(x,z)`，面由**绝对片层**判定。
 *
 * · 顶凸点（`side='s'`）必须落在零件顶面 `py === shape.h`；
 * · 底受体（`side='r'`）必须落在零件底面 `py === 0`；
 * · x/z 必须是半个格（列心）。落在列心之外的连接器（2×2 以上砖的中心内管、侧凸点、夹口）
 *   不属于任何一列，记入 `loose`——它们正是同包络下**不可辨**的内构。
 * 越界片层（内腔凸点 / 抬高底孔）同样进 `loose`：**不夹到最近一层**，
 * 否则两件不同的接口会被伪造成同一件。
 *
 * @param {string} id 件号
 * @param {object} def 目录条目
 * @returns {{ shape: object, columns: Map<string, {studs:string[], receptors:string[]}>,
 *   loose: string[], looseTrusted: boolean }|null}
 */
function interfaceOf(id, def) {
  const shape = readPartShape(id, def);
  if (!shape) return null;
  const { studs, receptors } = partConnectors({ part: id, at: [0, 0, 0] }, def);
  const columns = new Map();
  const loose = [];
  let looseTrusted = true;
  const column = (key) => {
    let col = columns.get(key);
    if (!col) { col = { studs: [], receptors: [] }; columns.set(key, col); }
    return col;
  };
  const place = (conn, side) => {
    const pos = conn.pos;
    if (!Array.isArray(pos) || pos.length !== 3 || !pos.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      loose.push(`${side}|unreadable|?,?,?|${conn.dir}`);
      looseTrusted = false;
      return;
    }
    const [px, py, pz] = pos;
    const onCenter = frac(px) === 0.5 && frac(pz) === 0.5;
    // 面归属：顶凸点只能在第 h 片（顶面），底受体只能在第 0 片（底面）。
    const onFace = side === 's' ? Math.abs(py - shape.h) < EPS : Math.abs(py) < EPS;
    if (!onCenter || !onFace) {
      loose.push(looseText(side, conn.kind, pos, conn.dir));
      // 离格连接器只允许是**底面**受体且种类可信（内管 = 格角反凸点、轴孔）。
      if (side !== 'r' || !RECEPTOR_KINDS.has(conn.kind) || Math.abs(py) >= EPS) looseTrusted = false;
      return;
    }
    const cx = Math.floor(px), cz = Math.floor(pz);
    const col = column(`${cx},${cz}`);
    const text = cellText(side, px - cx, pz - cz, conn.kind, conn.dir, py);
    (side === 's' ? col.studs : col.receptors).push(text);
  };
  for (const s of studs) place(s, 's');
  for (const r of receptors) place(r, 'r');
  for (const col of columns.values()) { col.studs.sort(); col.receptors.sort(); }
  return { shape, columns, loose: loose.sort(), looseTrusted };
}

/** 两件在**逐列接口**、**离格（内构）接口**上是否完全一致；外形包络必须相同。 */
function sameCellInterface(a, b) {
  if (!a || !b) return false;
  if (a.shape.kind !== b.shape.kind || a.shape.h !== b.shape.h) return false;
  if (a.shape.sx !== b.shape.sx || a.shape.sz !== b.shape.sz) return false;
  if (a.loose.length !== b.loose.length) return false;
  if (a.loose.some((v, i) => v !== b.loose[i])) return false;
  if (a.columns.size !== b.columns.size) return false;
  for (const [key, col] of a.columns) {
    const other = b.columns.get(key);
    if (!other) return false;
    if (col.studs.length !== other.studs.length || col.studs.some((v, i) => v !== other.studs[i])) return false;
    if (col.receptors.length !== other.receptors.length
      || col.receptors.some((v, i) => v !== other.receptors[i])) return false;
  }
  return true;
}

/** 列签名文本 → 字段（`${side}:${dx}:${dz}:${kind}:${dir}:${ly}`）。 */
function parseCellText(text) {
  const [side, dx, dz, kind, dir, ly] = String(text).split(':');
  return { side, dx: Number(dx), dz: Number(dz), kind, dir, ly: Number(ly) };
}

/** 签名比较（同一套单列签名是否逐字相同）。 */
function sameSignature(a, b) {
  if (!a || !b) return false;
  if (a.studs.length !== b.studs.length || a.receptors.length !== b.receptors.length) return false;
  return a.studs.every((v, i) => v === b.studs[i]) && a.receptors.every((v, i) => v === b.receptors[i]);
}

/**
 * 每列都是**同一套**「1 个顶面凸点 + 1 个底面格内受体」时，返回这套单列签名；否则 `null`。
 * 这是「一块板能否整块拆成逐格 1×1」与「两件是否同逐格接口」的唯一依据。
 */
function uniformCellSignature(iface) {
  if (!iface || !iface.looseTrusted) return null;
  const { shape, columns } = iface;
  if (columns.size !== shape.area) return null;
  let sig = null;
  for (const col of columns.values()) {
    if (col.studs.length !== 1 || col.receptors.length !== 1) return null;
    const stud = parseCellText(col.studs[0]);
    if (stud.side !== 's' || stud.kind !== 'top' || stud.dir !== '+y' || stud.dx !== 0.5 || stud.dz !== 0.5) return null;
    if (Math.abs(stud.ly - shape.h) >= EPS) return null;                      // 凸点必须在顶面
    const receptor = parseCellText(col.receptors[0]);
    if (receptor.side !== 'r' || receptor.dir !== '+y' || receptor.dx !== 0.5 || receptor.dz !== 0.5) return null;
    if (!RECEPTOR_KINDS.has(receptor.kind) || Math.abs(receptor.ly) >= EPS) return null; // 受体必须在底面
    if (!sig) sig = { studs: [col.studs[0]], receptors: [col.receptors[0]] };
    else if (!sameSignature(sig, { studs: [col.studs[0]], receptors: [col.receptors[0]] })) return null;
  }
  return sig;
}

/** 是否是「普通整格件」：单一精确盒、满顶部凸点、逐格底部受体，与 19-C 的判据同序同义。 */
function plainGeometryVerdict(id, def, heights = PLAIN_H) {
  if (!def || typeof def !== 'object') return 'catalog-missing';
  const shape = readPartShape(id, def);
  if (!shape) return 'shape-unreadable';
  if (!Object.hasOwn(heights, shape.kind)) return `kind-${shape.kind}`;
  if (shape.h !== heights[shape.kind]) return 'h-not-canonical';
  if (needsExactBoxCheck(def)) return 'exact-multi-box';
  if (def.occupies === false) return 'non-occupying';
  if (def.offGrid) return 'off-grid';
  if (!Array.isArray(def.size) || !def.size.every(Number.isInteger)) return 'non-integer-size';
  if (def.h !== shape.h) return 'h-mismatch';
  // 接口按真实连接器格式核对：顶凸点在顶面、底受体在底面，离格件只能是底面受体。
  const iface = interfaceOf(id, def);
  if (!iface) return 'interface-unreadable';
  if (!iface.looseTrusted) return 'loose-untrusted-interface';
  let studs = 0, cellReceptors = 0;
  for (const col of iface.columns.values()) {
    studs += col.studs.length;
    cellReceptors += col.receptors.length;
    for (const text of col.receptors) {
      const receptor = parseCellText(text);
      if (!RECEPTOR_KINDS.has(receptor.kind) || Math.abs(receptor.ly) >= EPS) return 'untrusted-bottom-receptor';
    }
  }
  if (studs !== shape.area) return 'top-studs-incomplete';
  if (cellReceptors !== shape.area) return 'bottom-holes-incomplete';
  // 精确盒必须就是 size × h 本身：多盒 / 空壳 / 倾斜件的「同尺寸」只是近似，不能当作同包络。
  let boxes;
  try { boxes = partBoxes({ part: id, at: [0, 0, 0] }, def); } catch { return 'box-uncomputable'; }
  if (!Array.isArray(boxes) || boxes.length !== 1) return 'not-single-box';
  const [b] = boxes;
  if (b.x0 !== 0 || b.x1 !== shape.sx || b.y0 !== 0 || b.y1 !== shape.h || b.z0 !== 0 || b.z1 !== shape.sz) return 'box-mismatch';
  return null;
}

/** 足迹：`rot` 后 x/z 各占几格。 */
function footprint(shape, rot) {
  return (rot % 180 ? [shape.sz, shape.sx] : [shape.sx, shape.sz]);
}

/** 同一件逐格实体格（整数 `at` + 形状直接铺，不经盒）。 */
function rectCells(part, shape) {
  const [w, d] = footprint(shape, part.rot ?? 0);
  const [x0, y0, z0] = part.at;
  const cells = [];
  for (let y = y0; y < y0 + shape.h; y++) {
    for (let z = z0; z < z0 + d; z++) for (let x = x0; x < x0 + w; x++) cells.push([x, y, z]);
  }
  return cells;
}

/** 投影列（精确覆盖按列计，砖的 3 片高不重复计）。 */
function rectColumns(part, shape) {
  const [w, d] = footprint(shape, part.rot ?? 0);
  const [x0, , z0] = part.at;
  const out = [];
  for (let z = z0; z < z0 + d; z++) for (let x = x0; x < x0 + w; x++) out.push({ x, z, color: part.color, part });
  return out;
}

/**
 * 整格归属：格索引 → 件 id；两件同格记 null（输入有重叠，不猜归属）。
 * `partBoxes` 算不出来时返回 `null`：占据**未知**，调用方必须放弃整次检索，绝不当作空格。
 */
function occupancy(model, catalog, grid) {
  const owner = new Map();
  for (const part of model.parts) {
    let boxes;
    try { boxes = partBoxes(part, catalog.parts[part.part]); } catch { return null; }
    if (!Array.isArray(boxes)) return null;
    for (const b of boxes) {
      for (let y = Math.floor(b.y0); y < Math.ceil(b.y1); y++) {
        for (let z = Math.floor(b.z0); z < Math.ceil(b.z1); z++) {
          for (let x = Math.floor(b.x0); x < Math.ceil(b.x1); x++) {
            if (!grid.inBounds(x, y, z)) continue;
            const i = grid.idx(x, y, z);
            owner.set(i, owner.has(i) ? null : part.id);
          }
        }
      }
    }
  }
  return owner;
}

/** 这颗件的每一个体素必须唯一属于它自己（外来件伸进一格就整条提案作废）。 */
function ownedCells(part, shape, ctx) {
  const cells = rectCells(part, shape);
  return cells.every(([x, y, z]) => ctx.grid.inBounds(x, y, z)
    && ctx.owner.get(ctx.grid.idx(x, y, z)) === part.id);
}

/** 未锁定、未引用、朝上的普通件外壳检查（与目录/锁定表无关的部分）。 */
function basicEligible(part, ctx) {
  if (!part || typeof part.id !== 'string' || !part.id) return false;
  // 调色板色号 0 表示黑色。
  if (!usableColor(part.color)) return false;
  if (part.up !== undefined && part.up !== '+y') return false;
  if (part.snot) return false;
  if (((part.rot ?? 0) % 90) !== 0) return false;
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isSafeInteger)) return false;
  if (ctx.locked.has(part.id)) return false;
  return Boolean(ctx.catalog.parts[part.part]);
}

/**
 * 缓存：同一次调用里同一件号的几何/接口判据只算一次。
 * · `shapes`  = `plainShapes(catalog)` 的**候选池**（覆盖枚举只能发自这里，口径与 19-C 一致）；
 * · `any`     = 任意件号的 `readPartShape`（`3065` 这类非规范号只在该池之外读取，绝不因此入选候选池）；
 * · `geometry`/`round`/`iface`/`cells` = 逐件号判据。
 */
function caches() {
  return {
    shapes: new Map(), any: new Map(), geometry: new Map(),
    round: new Map(), iface: new Map(), cells: new Map(),
  };
}

/** 任意件号的形状（只读目录、按件号缓存）；目录缺项或不合法返回 `null`。 */
function shapeFor(id, def, cache) {
  if (!cache.any.has(id)) cache.any.set(id, def ? readPartShape(id, def) : null);
  return cache.any.get(id);
}

function geometryOk(id, def, cache) {
  if (!cache.geometry.has(id)) cache.geometry.set(id, plainGeometryVerdict(id, def, PLAIN_H) === null);
  return cache.geometry.get(id);
}

function roundGeometryOk(id, def, cache) {
  if (!cache.round.has(id)) cache.round.set(id, plainGeometryVerdict(id, def, ROUND_H) === null);
  return cache.round.get(id);
}

function interfaceFor(id, def, cache) {
  if (!cache.iface.has(id)) cache.iface.set(id, def ? interfaceOf(id, def) : null);
  return cache.iface.get(id);
}

/** 逐列接口 + 单列统一签名（两件比较的公共入口）。 */
function cellSignatureFor(id, def, cache) {
  if (cache.cells.has(id)) return cache.cells.get(id);
  const iface = interfaceFor(id, def, cache);
  const sig = uniformCellSignature(iface);
  const result = sig ? { iface, sig } : null;
  cache.cells.set(id, result);
  return result;
}

/** 19-C 索引是否认得这个普通矩形外形（`kind|h|w×d`）：不认得就整颗跳过。 */
function indexHasShape(index, kind, h, sx, sz) {
  const variants = index && Array.isArray(index.variants) ? index.variants : [];
  return variants.some((v) => v && v.kind === kind && v.h === h && v.w === sx && v.d === sz);
}

/**
 * 用 `index.at` 在同一团释放体素上复核：这颗新增件的方向确实能整件铺进去，
 * 而且 19-C 索引里有同样 `kind/h/w/d` 的方向。索引只读、不被修改。
 * `index.at` 的真实签名是 `{ x, y, z, cells: Set<"x,y,z"> }`（y 以片计），返回方向条目数组。
 */
function fitsIndex(index, cells, piece) {
  if (!index || typeof index.at !== 'function') return false;
  let fits;
  try { fits = index.at({ x: piece.at[0], y: piece.at[1], z: piece.at[2], cells }); } catch { return false; }
  if (!Array.isArray(fits)) return false;
  return fits.some((v) => v && v.kind === piece.kind && v.h === piece.h && v.w === piece.w && v.d === piece.d);
}

/** 新增件的统一形状：不写 id、不写分数、不写整模。颜色只沿用原件。 */
function addedPartOf(part, rot) {
  return {
    part: part.part,
    color: part.color,
    at: [...part.at],
    rot,
    step: part.step,
    status: 'inferred',
  };
}

/** 提案归一：`removedIds` 升序、`addedParts` 按 `(at, part, rot)` 全序——输出逐字可复现。 */
function normalizeProposal(proposal) {
  const addedParts = proposal.addedParts
    .map((p) => ({ ...p, at: [...p.at] }))
    .sort((a, b) => a.at[1] - b.at[1] || a.at[2] - b.at[2] || a.at[0] - b.at[0]
      || (a.part < b.part ? -1 : a.part > b.part ? 1 : 0) || a.rot - b.rot);
  const removedIds = proposal.removedIds.slice().sort();
  return { kind: proposal.kind, removedIds, addedParts };
}

/** 提案去重键：`removedIds` 与 `addedParts` 都已归一，顺序无关。 */
function proposalKey(proposal) {
  const removed = proposal.removedIds.join(',');
  const added = proposal.addedParts.map((p) => `${p.part}@${p.at.join(',')}#${p.rot}`).join(';');
  return `${proposal.kind}|${removed}|${added}`;
}

/** 逐格位置键：判「这件其实没变」用（件号 + 位置 + 朝向；颜色在分组内已经相同）。 */
function placementKey(part) {
  return `${part.part}|${part.at[0]},${part.at[1]},${part.at[2]}|${part.rot ?? 0}`;
}

// —— 第 1 类：同尺寸替换 ——————————————————————————————————————————————

/** 在同尺寸替换清单里，给种子找一个接口逐列相同、且足迹能对上的替代件。 */
function swapProposals(seed, def, shape, ctx) {
  const substitutes = SAME_ENVELOPE_SUBSTITUTES[seed.part];
  if (!Array.isArray(substitutes) || !substitutes.length) return [];
  if (!geometryOk(seed.part, def, ctx.cache)) return [];
  const seedIface = cellSignatureFor(seed.part, def, ctx.cache);
  if (!seedIface) return [];
  const [w, d] = footprint(shape, seed.rot ?? 0);
  const freed = freedCells([seed], (p) => shapeFor(p.part, ctx.catalog.parts[p.part], ctx.cache));
  const out = [];
  for (const subId of substitutes) {
    if (out.length >= MAX_PER_SEED) break;
    const subDef = ctx.catalog.parts[subId];
    if (!subDef) continue;
    const subShape = shapeFor(subId, subDef, ctx.cache);
    if (!subShape || subShape.kind !== shape.kind || subShape.h !== shape.h) continue;
    if (subShape.sx !== shape.sx || subShape.sz !== shape.sz) continue;
    if (!geometryOk(subId, subDef, ctx.cache)) continue;
    const subIface = cellSignatureFor(subId, subDef, ctx.cache);
    if (!subIface) continue;
    // 逐列接口与内构接口必须完全一致：这是「同外在」的唯一依据。
    if (!sameCellInterface(seedIface.iface, subIface.iface)) continue;
    const rots = subShape.sx === subShape.sz ? [0] : [0, 90];
    const usable = rots.filter((rot) => {
      const [fw, fd] = footprint(subShape, rot);
      return fw === w && fd === d;
    });
    if (!usable.length) continue;
    const prefer = ((seed.rot ?? 0) % 180 + 180) % 180;
    const rot = usable.includes(prefer) ? prefer : usable[0];
    if (!fitsIndex(ctx.index, freed, { kind: shape.kind, h: shape.h, w, d, at: seed.at })) continue;
    out.push({
      kind: 'variant',
      removedIds: [seed.id],
      addedParts: [addedPartOf({ ...seed, part: subId }, rot)],
    });
  }
  return out;
}

// —— 第 2 类：等占据合并 / 拆铺 ——————————————————————————————————————————

/** 同层、同一步、同色、同族、同片高、相接的普通件，且都未锁定未引用朝上、逐格独占。 */
function groupable(part, seed, ctx) {
  const shape = shapeFor(part.part, ctx.catalog.parts[part.part], ctx.cache);
  const seedShape = shapeFor(seed.part, ctx.catalog.parts[seed.part], ctx.cache);
  if (!shape || !seedShape) return false;
  if (!basicEligible(part, ctx)) return false;
  if (part.color !== seed.color) return false;
  if (part.step !== seed.step) return false;
  if (part.at[1] !== seed.at[1]) return false;
  if (shape.kind !== seedShape.kind || shape.h !== seedShape.h) return false;
  if (shape.area > MAX_GROUP_AREA) return false;
  if (!geometryOk(part.part, ctx.catalog.parts[part.part], ctx.cache)) return false;
  return ownedCells(part, shape, ctx);
}

/**
 * 本种子的候选分组：**种子单独成组**（单颗件也能拆铺，规格要求的「多格拆为更小件」不依赖邻居），
 * 再加「种子 + 至多两颗相邻伙伴」的确定性子集（单件与成对交替取样，合并不会被单件名额挤掉）。
 */
function groupsFor(seed, shape, ctx) {
  const own = new Set(rectCells(seed, shape).map(([x, y, z]) => ctx.grid.idx(x, y, z)));
  const partnerIds = new Set();
  for (const [x, y, z] of rectCells(seed, shape)) {
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, nz = z + dz;
      if (!ctx.grid.inBounds(nx, y, nz)) continue;
      const i = ctx.grid.idx(nx, y, nz);
      if (own.has(i)) continue;
      const id = ctx.owner.get(i);
      if (typeof id === 'string' && id !== seed.id) partnerIds.add(id);
    }
  }
  const byPartId = new Map(ctx.model.parts.map((p) => [p.id, p]));
  const partners = [...partnerIds].map((id) => byPartId.get(id))
    .filter((p) => p && groupable(p, seed, ctx))
    .sort((a, b) => a.at[2] - b.at[2] || a.at[0] - b.at[0] || byId(a, b));
  const singles = partners.map((p) => [p]);
  const pairs = [];
  for (let i = 0; i < partners.length; i++) {
    for (let j = i + 1; j < partners.length; j++) pairs.push([partners[i], partners[j]]);
  }
  const picks = [];
  for (let k = 0; picks.length < MAX_PER_SEED && (k < singles.length || k < pairs.length); k++) {
    if (k < singles.length && picks.length < MAX_PER_SEED) picks.push(singles[k]);
    if (k < pairs.length && picks.length < MAX_PER_SEED) picks.push(pairs[k]);
  }
  const groups = [];
  // 种子单独成组：拆铺只看这颗件自己的体素，与有没有邻居无关。
  if (shape.area <= MAX_GROUP_AREA && ownedCells(seed, shape, ctx)) groups.push([seed]);
  for (const pick of picks) {
    const group = [seed, ...pick];
    if (group.length > MAX_GROUP_PARTS) continue;
    const area = group.reduce((sum, p) => sum + shapeFor(p.part, ctx.catalog.parts[p.part], ctx.cache).area, 0);
    if (area > MAX_GROUP_AREA) continue;
    if (!group.every((p) => ownedCells(p, shapeFor(p.part, ctx.catalog.parts[p.part], ctx.cache), ctx))) continue;
    groups.push(group);
  }
  return groups;
}

/** 一组被移除件的全部体素键集合（19-C 的 `at` 用它判「整件能不能放进去」）。 */
function freedCells(parts, shapeOf) {
  const cells = new Set();
  for (const part of parts) {
    const shape = shapeOf(part);
    if (!shape) continue;
    for (const [x, y, z] of rectCells(part, shape)) cells.add(`${x},${y},${z}`);
  }
  return cells;
}

/** 一组补丁的精确覆盖 → 只留真正变了的部分（逐格同形的件不换 id）。 */
function* coverProposals(group, shape, seed, ctx) {
  const cells = group.flatMap((p) => rectColumns(p, shapeFor(p.part, ctx.catalog.parts[p.part], ctx.cache)));
  cells.sort((a, b) => a.z - b.z || a.x - b.x);
  const patch = { cells, h: shape.h, y: seed.at[1], step: seed.step };
  const hits = cells.map(({ x, z }) => ({ x, z }));
  const nodes = { nodes: PATCH_NODES };
  const freed = freedCells(group, (p) => shapeFor(p.part, ctx.catalog.parts[p.part], ctx.cache));
  // 候选池 = `plainShapes` 承认的规范件号：覆盖只会发出这些件号，绝不扩到整套目录。
  for (const cover of covers(patch, ctx.cache.shapes, shape.kind, hits, nodes)) {
    const coverKeys = new Set(cover.map(placementKey));
    const removedKeys = new Set(group.map(placementKey));
    const removed = group.filter((p) => !coverKeys.has(placementKey(p)));
    const added = cover.filter((p) => !removedKeys.has(placementKey(p)));
    // 一件都没增减（覆盖与原样逐格相同）不算提案；只剩单边也不该出现在「等占据」里。
    if (!removed.length || !added.length) continue;
    const pieces = [];
    let ok = true;
    for (const piece of added) {
      const pieceShape = shapeFor(piece.part, ctx.catalog.parts[piece.part], ctx.cache);
      if (!pieceShape) { ok = false; break; }
      const [w, d] = footprint(pieceShape, piece.rot ?? 0);
      if (!fitsIndex(ctx.index, freed, { kind: pieceShape.kind, h: pieceShape.h, w, d, at: piece.at })) { ok = false; break; }
      pieces.push(addedPartOf(piece, piece.rot ?? 0));
    }
    if (!ok) continue;
    yield { kind: 'variant', removedIds: removed.map((p) => p.id), addedParts: pieces };
    if (nodes.nodes <= 0) return;
  }
}

function retileProposals(seed, def, shape, ctx) {
  if (!RETILE_FAMILIES.has(shape.kind)) return [];
  if (!shapeFor(seed.part, def, ctx.cache)) return [];
  if (shape.area > MAX_GROUP_AREA) return [];
  if (!geometryOk(seed.part, def, ctx.cache)) return [];
  const out = [];
  for (const group of groupsFor(seed, shape, ctx)) {
    if (out.length >= MAX_PER_SEED) break;
    let taken = 0;
    for (const proposal of coverProposals(group, shape, seed, ctx)) {
      out.push(proposal);
      taken++;
      if (out.length >= MAX_PER_SEED || taken >= MAX_PER_GROUP) break;
    }
  }
  return out;
}

// —— 第 3 类：普通板多格拆为 1×1 圆板 ————————————————————————————————————

/**
 * 单件普通板整块拆成逐格 `4073`。
 *
 * 准入只有一条：被拆板的**每一列**都是「1 个顶面凸点 + 1 个底面受体」，且与 `4073` 的单列
 * 签名完全一致；离格（格角）内构属于不可辨的内部，只允许是底面受体，不用它反推外形。
 * 这不是 1 对 1：2×4 板会得到 8 颗圆板（所以「只做 1 对 1」在这里是不成立的）。
 */
function roundProposals(seed, def, shape, ctx) {
  if (shape.kind !== 'plate' || shape.h !== PLAIN_H.plate) return [];
  if (shape.area < 1 || shape.area > MAX_ROUND_CELLS) return [];
  if (!geometryOk(seed.part, def, ctx.cache)) return [];
  const roundDef = ctx.catalog.parts[ROUND_SPLIT_PLATE];
  if (!roundDef) return [];
  const roundShape = shapeFor(ROUND_SPLIT_PLATE, roundDef, ctx.cache);
  if (!roundShape || roundShape.kind !== 'round' || roundShape.h !== PLAIN_H.plate || roundShape.area !== 1) return [];
  // `round` 不在砖/板的 PLAIN_H 里，必须走专项判据：单一 1×1×1 精确盒 + 顶面单凸点 + 底面单受体。
  if (!roundGeometryOk(ROUND_SPLIT_PLATE, roundDef, ctx.cache)) return [];
  const seedCells = cellSignatureFor(seed.part, def, ctx.cache);
  const roundCells = cellSignatureFor(ROUND_SPLIT_PLATE, roundDef, ctx.cache);
  if (!seedCells || !roundCells) return [];
  // 单列签名必须一致：这是「每格能否由一颗圆板顶替」的唯一依据。
  if (!sameSignature(seedCells.sig, roundCells.sig)) return [];
  const cells = rectColumns(seed, shape);
  const patch = { cells, h: shape.h, y: seed.at[1], step: seed.step };
  const roundShapes = new Map([[ROUND_SPLIT_PLATE, roundShape]]);
  const hits = cells.map(({ x, z }) => ({ x, z }));
  const nodes = { nodes: PATCH_NODES };
  const out = [];
  for (const cover of covers(patch, roundShapes, 'round', hits, nodes)) {
    if (cover.length !== shape.area) continue;                    // 每格必须恰好一颗圆板
    const addedParts = cover.map((piece) => addedPartOf(piece, 0));
    out.push({ kind: 'round', removedIds: [seed.id], addedParts });
    if (out.length >= MAX_PER_SEED || nodes.nodes <= 0) break;
  }
  return out;
}

// —— 组装 ————————————————————————————————————————————————————————————————

/** 三类提案逐轮交替取件：任何一类都吃不完整份预算。 */
function interleave(buckets, budget) {
  const out = [];
  const seen = new Set();
  for (let round = 0; out.length < budget; round++) {
    let progressed = false;
    for (const bucket of buckets) {
      if (out.length >= budget) break;
      const proposal = bucket[round];
      if (!proposal) continue;
      progressed = true;
      const key = proposalKey(proposal);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(proposal);
    }
    if (!progressed) break;
  }
  return out;
}

/**
 * 有限检索：同步、纯函数、确定性、输入不可变。
 *
 * @param {object} input
 * @param {object} input.model 当前模型（只读；可能是上一轮修正后的模型）
 * @param {object} input.catalog 合并目录 `{ parts: { [id]: def } }`（只读）
 * @param {object} input.grid 体素网格（只读；只用到 `xStuds/yPlates/zStuds` 与 `idx/inBounds`）
 * @param {object} input.index 19-C `buildMultilayerIndex(catalog)` 的结果（只读；不修改）
 * @param {number} [input.limit=64] 提案数上限（缺省 64，硬上限 256）
 * @returns {Array<{kind:'variant'|'round', removedIds:string[],
 *   addedParts:Array<{part:string,color:number,at:[number,number,number],rot:0|90,step:number|undefined,status:'inferred'}>}>}
 *
 * 每条提案都**相对同一份输入**独立成立：不写新 id、不写整模、不打分、不排优先级；
 * 调用方（20-B / 20-D）拿到后用真实照片与物理审计独立裁决。
 */
export function proposeVariantRepairs({ model, catalog, grid, index, limit = DEFAULT_LIMIT } = {}) {
  if (!validInput(model, catalog, grid, index)) return [];
  const budget = budgetOf(limit);
  if (budget <= 0) return [];

  // 占据表算不出来（重叠 / 姿态盒缺失）时，占据就是未知：不猜、直接给空提案。
  const owner = occupancy(model, catalog, grid);
  if (!owner) return [];

  const cache = caches();
  cache.shapes = plainShapes(catalog);
  const ctx = {
    model, catalog, grid, index, cache,
    locked: protectedIds(model),
    owner,
  };

  const seeds = model.parts
    .filter((p) => basicEligible(p, ctx))
    .sort((a, b) => a.at[1] - b.at[1] || a.at[2] - b.at[2] || a.at[0] - b.at[0]
      || (a.step ?? 0) - (b.step ?? 0) || byId(a, b));

  const buckets = [[], [], []];
  // 每个队列的已入队提案键：同一个分组被多颗种子看到时，重复提案不占队列名额。
  const queued = [new Set(), new Set(), new Set()];
  for (const seed of seeds) {
    if (buckets.every((bucket) => bucket.length >= budget)) break;
    const def = catalog.parts[seed.part];
    const shape = shapeFor(seed.part, def, cache);
    if (!shape) continue;
    // 19-C 索引不认得这个普通矩形外形（斜面/SNOT/tile/圆件/异形）→ 整颗跳过，绝不扩大口径。
    if (!indexHasShape(index, shape.kind, shape.h, shape.sx, shape.sz)) continue;
    // 占据必须逐格由这颗件独占：外来件伸进一格，就不拿它去算同包络。
    if (!ownedCells(seed, shape, ctx)) continue;
    const produced = [
      swapProposals(seed, def, shape, ctx),
      retileProposals(seed, def, shape, ctx),
      roundProposals(seed, def, shape, ctx),
    ];
    for (const [i, list] of produced.entries()) {
      const bucket = buckets[i];
      for (const proposal of list) {
        if (bucket.length >= budget) break;
        const normalized = normalizeProposal(proposal);
        const key = proposalKey(normalized);
        if (queued[i].has(key)) continue;
        queued[i].add(key);
        bucket.push(normalized);
      }
    }
  }
  return interleave(buckets, budget);
}
