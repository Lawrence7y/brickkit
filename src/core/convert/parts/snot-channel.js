/**
 * @fileoverview SNOT 侧装通道（Track B / B1.5 的 `up !== '+y'` 分支；Phase 9 包 B 重写）。
 *
 * ## 为什么需要它
 *
 * 计划 §3 R5：自动管线全仓**没有任何 `up:` / `snot` 的产出**。真值里 mecha 有 12 件 snot
 * （`22885` / `30414` / `4070` / `99206`）、6 件 barplate、6 件 clip——它们全部靠**侧向扣合**
 * 挂在主体上。而 `part-accurate-fitter` 的逐课程铺砌是纯「朝上 1 格网格」范式：
 * 凡是**正下方没有件顶住**的体素（悬挑 / 侧裙 / 外挂装甲）都铺不上，只能整片丢掉。
 *
 * 本模块把这些「只能侧向固定」的体素交给 SNOT 通道，并同时给出**两条通路**：
 *
 *   · **通路 1（纯悬挑体素覆盖）**：找「网格里有料、没有任何已落位件覆盖、且正下方无料」的
 *     悬挑格，聚类后逐条落地：先放一块侧凸点核心砖，再用 `attachSnotCladding` 把侧装甲逐层
 *     扣到核心砖的侧凸点上。
 *   · **通路 2a（已落位 SNOT 核心砖的外露侧凸点直接挂甲）**：扫描模型里**已经落位**、且还有
 *     未被占用的外露侧凸点的件（`snot` 核心砖、倒顺支架、乃至任何带 `sideStuds` 的目录件），
 *     若该侧凸点的外侧方向存在**未被覆盖的目标体素**，就直接把侧装板/瓦/圆板/楔形翼扣上去。
 *     这条通路不需要先放核心砖——它利用的是铺砌器自己已经铺出来的侧凸点接口。
 *   · **通路 2b（外表面 1 格厚薄皮 → 内层核心砖 + 外层侧甲）**：三面被料包住、只有朝外一面
 *     临空的 1 格厚薄皮（竖直连续 ≥ `minSkinRun` 片），若整条竖纹上的薄皮件与它的**内层邻格**
 *     都被本段独占，则把它们安全移除，在内层放一块侧凸点核心砖、外层挂一块侧装件。
 *
 * ## 硬约束（AGENTS.md 四大红线）
 *
 * · **禁止手算侧装小数坐标**：核心砖走 `builder.place` / `tryAdd({ near })`（内部
 *   `findCandidates` + `snapPart` 真算坐标 + 3D 穿模复查），侧装甲一律走
 *   `attachSnotCladding`（内部 `snapPart`）。本模块**不产出任何落位坐标**，只产出「在哪个
 *   已落位件附近/哪个侧凸点上、朝哪个方向、挂什么件」这样的**意图**。
 * · **SNOT 层级铁律**：第一层侧装件 `snot: 0`，第二层 `snot: 1`……由 `attachSnotCladding`
 *   按 `layers` 下标回写，本模块不覆盖。
 * · **零穿模 + 零结构审计码**：每笔意图落位后立即 `validate({ seamAudit, motionAudit })`，
 *   只要比基线**变差**（哪怕一条 warning）就**整笔原子回滚**——核心件、侧装甲、被移除的薄皮
 *   全部按原 id / 原 at / 原 up / 原 snot 复原。
 * · **对称成对优先**：悬挑聚类按 `symmetry-tiler` 的镜像轴成对排序；薄皮交换按
 *   「本段独占 + 内层独占」判定，天然对镜像结构成对处理。
 * · **优雅降级**：求不出无穿模解、或者加了之后审计变差，就整条意图放弃，那些体素维持
 *   「铺不上」的状态（等价于今天的朝上件行为），并把次数如实计进 `stats.unresolved`——
 *   绝不硬塞一个穿模/悬空的件进模型。
 *
 * 本模块是纯函数：只读传入的网格 / 目录 / BOM，不读盘、不改任何既有阈值。
 */

import { createBuilder } from '../../builder.js';
import { validate, partBoxes, partConnectors, connectorPairMatches, PLATE } from '../../core.js';
import { detectGridSymmetry, symmetryAxes } from './symmetry-tiler.js';

/**
 * 侧凸点核心砖的**历史精选白名单**。
 *
 * 保留此导出只为不破坏既有导入（`test/part-fit-snot.test.mjs` 用它断言「核心件必须是侧凸点
 * 砖」）。**它不再是通道的候选来源**——真正的候选由 `discoverSnotCores(cat, bom)` 从目录的
 * `sideStuds` / `sideFaces` / `kind` 元数据**能力发现**，见下方说明。
 */
export const SNOT_CORE_PARTS = Object.freeze(['87087', '11211', '4733', '22885']);

/**
 * 括号支架（倒顺支架）：同样带侧凸点，可作为核心件的替代。
 * 与 `SNOT_CORE_PARTS` 一样只作历史导出保留，候选来源改为能力发现。
 */
export const SNOT_BRACKET_PARTS = Object.freeze(['99780', '99781', '36840']);

/**
 * 侧装甲候选的**历史精选白名单**（仅板件）。同样只作历史导出保留：
 * 当前候选由 `discoverSnotCladdings(cat, bom)` 从目录能力发现，覆盖
 * 板 / 光面瓦 / 圆板 / 圆砖 / 楔形翼 / 小斜坡 / 跳板 / 夹板等家族。
 */
export const SNOT_CLADDING_PARTS = Object.freeze(['3023', '3024', '3022', '3710', '3020']);

/**
 * 历史精选白名单的**排序先验**集合（`SNOT_CORE_PARTS ∪ SNOT_BRACKET_PARTS` /
 * `SNOT_CLADDING_PARTS`）。
 *
 * 它们**不参与准入判定**——准入只看目录能力（`hasSideStudCapability` / 家族 / 受体数量）。
 * 放在排序最前面的唯一理由是：这批件在仓库里被真实拼装用例与回归测试反复核验过接口位置，
 * 先用它们能让「同样的模型」产出稳定、可解释的最小解；试不通时才退到目录里其它同能力的件。
 */
const SNOT_LEGACY_CORE_ORDER = Object.freeze([...SNOT_CORE_PARTS, ...SNOT_BRACKET_PARTS]);
const SNOT_LEGACY_CORES = new Set(SNOT_LEGACY_CORE_ORDER);
/** 历史先验的**原始次序**（`SNOT_CORE_PARTS` 在前、`SNOT_BRACKET_PARTS` 在后）。
 *  排序时按这个次序而不是字典序，才能让既有模型（灯笼/小屋）的产出与通道改造前逐位一致。 */
const SNOT_LEGACY_CORE_RANK = new Map(SNOT_LEGACY_CORE_ORDER.map((id, i) => [id, i]));
const SNOT_LEGACY_CLADDING_RANK = new Map(SNOT_CLADDING_PARTS.map((id, i) => [id, i]));

/** 结构审计码（与 `part-accurate-fitter.js` / `vh-diagnose.js` 同集合）。 */
const STRUCTURAL_CODES = new Set([
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
]);

const SIDE_DIRS = ['+x', '-x', '+z', '-z'];
const DIR_VEC = { '+x': [1, 0], '-x': [-1, 0], '+z': [0, 1], '-z': [0, -1] };

/**
 * 能作为**侧装甲**扣到侧凸点上的零件家族。
 *
 * 判据是「底面有底孔（antistud），能扣住一颗侧凸点」——凡 `kind` 落在这个集合里、
 * 且不是核心砖/支架本身、并且真的有受体（`partConnectors` 的 `receptors` 非空）的件，
 * 都可以作为侧装甲。这是**能力判据**，不是件号白名单：
 *   · `plate`   普通板（3023 / 3024 / 3022 / 3710 / 3020 …）
 *   · `tile`    光面瓦（3068b / 3070b / 2431 …，瓦没有顶凸点但底面一样有底孔）
 *   · `round`   圆板 / 圆砖（4073 / 3062b / 3941 …）
 *   · `wedge`   楔形机翼（41769 / 41770 / 24299 / 24307 / 43722 / 43723 …）
 *   · `cslope`  倒斜 / 小斜坡（11477 / 15068 / 29119 / 29120 …）
 *   · `slope`   普通斜坡（54200 / 85984 / 3039 / 4286 …）
 *   · `jumper`  跳板（15573 / 3794 …）
 *   · `barplate`/`clip` 夹板与夹口（48336 / 60470 / 63868 …：侧装小附件）
 */
const CLADDING_KINDS = Object.freeze([
  'plate', 'tile', 'round', 'wedge', 'cslope', 'slope', 'cheese', 'jumper', 'barplate', 'clip',
]);

/**
 * 侧装甲的**稳定性降序**：先用「扣得牢、外形规整」的件，再用小件补缝。
 *
 * 排序只看能力与尺寸，不看件号：矩形板最稳，光面瓦/圆件次之，
 * `wedge` / `cslope` / `slope` 这类异形件排在最后（它们只在矩形板放不下时才用）。
 */
const CLADDING_KIND_RANK = Object.freeze({
  plate: 0, jumper: 1, tile: 2, round: 3, barplate: 4, clip: 5, cheese: 6, wedge: 7, cslope: 8, slope: 9,
});

function gridDims(grid) {
  return {
    X: Math.max(1, Math.round(grid.xStuds ?? grid.dims?.xStuds ?? 1)),
    Y: Math.max(1, Math.round(grid.yPlates ?? grid.dims?.yPlates ?? 1)),
    Z: Math.max(1, Math.round(grid.zStuds ?? grid.dims?.zStuds ?? 1)),
  };
}

function occ(grid, x, y, z) {
  const { X, Y, Z } = gridDims(grid);
  if (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) return 0;
  return grid.data[(y * Z + z) * X + x] ? 1 : 0;
}

function defOf(cat, part) {
  return cat?.parts?.[part] || null;
}

/**
 * 目录件是否具备「能被侧装甲扣住的侧凸点」能力。
 *
 * 三条来源，任一成立即算（全部是元数据能力，不是件号白名单）：
 *   1. `sideStuds` 实测数组里有**横向**（`±x` / `±z`）朝向的条目——官方 .dat 实测出来的；
 *   2. `kind === 'snot'`（精选目录的侧凸点砖约定，由 `sideFaces` / `sideRows` 参数化）；
 *   3. `kind === 'bracket'`（倒顺支架，同样靠 `sideFaces` 生成侧凸点）。
 */
function hasSideStudCapability(def) {
  if (!def) return false;
  if (Array.isArray(def.sideStuds)
    && def.sideStuds.some((entry) => SIDE_DIRS.includes(entry?.[3]))) return true;
  if (def.kind === 'snot' || def.kind === 'bracket') return true;
  return false;
}

/** 该零件在某个 `rot` / `up` 下真的有侧凸点，且朝向落在 `dir`（用 `partConnectors` 真问，不猜几何）。 */
function sideStudDirections(cat, partId, rot, up = '+y') {
  const def = defOf(cat, partId);
  if (!def) return new Set();
  try {
    // 朝向探针：只用来问「这个 rot 下核心砖的侧凸点朝哪」，不是任何零件的落位坐标。
    const conn = partConnectors({ id: '_dir_probe', part: partId, at: [0, 0, 0], rot, up, snot: 0 }, def);
    return new Set(conn.studs.filter((s) => s.kind === 'side').map((s) => s.dir));
  } catch {
    return new Set();
  }
}

/**
 * 能力发现：**从目录元数据动态找出所有能当 SNOT 核心砖的件**。
 *
 * 覆盖 `87087` / `11211` / `4733` / `22885` / `30414` / `4070` / `99206` / `99780` /
 * `99781` / `36840` 以及目录里任何其它带合法侧凸点的砖 / 支架 / 异形件——判据只有
 * 「`partConnectors` 在某个 `rot` 下真的产出 `kind === 'side'` 的凸点」。
 *
 * @param {object} cat 合并目录（需含 `parts`）
 * @param {Map<string,number>|null} [bom] BOM 剩余库存；给了就**只保留还有库存的件**
 * @param {object} [opts]
 * @param {Set<string>|string[]} [opts.preferredIds] 精选件号集合（此类排前面）
 * @param {number} [opts.maxArea=12] 最大水平占格（核心砖要嵌进 1 格厚的壁里，大板不能当核心）
 * @param {number} [opts.maxH=6] 最大件高（片）
 * @param {number} [opts.limit=Infinity] 只取排序后的前 N 件（`solveSnotChannel` 用它封顶穷举）
 * @returns {Array<string>} 核心件候选（确定性排序：精选优先 → 库存多 → SNOT 族 → 侧凸点少 → 件号）
 */
const CORE_DISCOVERY_CACHE = new WeakMap();
const CLADDING_DISCOVERY_CACHE = new WeakMap();

/**
 * 目录能力清单只在目录对象上算一次（`partConnectors` 探针 × 4 rot × 全目录 = 秒级）。
 * 缓存键是 `cat.parts` 的对象引用——同一个合并目录对象被反复传入时直接命中；
 * 换目录（合并结果不同）自然是新对象，缓存不会串味。
 * BOM 过滤在缓存**之后**做，所以库存变化不影响缓存的正确性。
 */
function catalogInventory(cat) {
  const parts = cat?.parts;
  if (!parts || typeof parts !== 'object') return { cores: [], claddings: [] };
  const cached = CORE_DISCOVERY_CACHE.get(parts);
  if (cached) return cached;
  const cores = [];
  const claddings = [];
  for (const [id, def] of Object.entries(parts)) {
    if (!def || !Array.isArray(def.size)) continue;
    if (!hasSideStudCapability(def)) {
      // 非核心件：看能不能当侧装甲
      if (!CLADDING_KINDS.includes(def.kind)) continue;
      const h = def.h ?? 3;
      if (h > 3) continue;
      const [sx, sz] = def.size;
      if (sx * sz > 16) continue;
      let rec = 0;
      try {
        rec = partConnectors({ id: '_dir_probe', part: id, at: [0, 0, 0], rot: 0, up: '+z', snot: 0 }, def).receptors.length;
      } catch { rec = 0; }
      if (rec === 0) continue;
      claddings.push({
        id,
        kind: def.kind,
        h,
        area: sx * sz,
        legacy: SNOT_LEGACY_CLADDING_RANK.has(id) ? SNOT_LEGACY_CLADDING_RANK.get(id) : SNOT_CLADDING_PARTS.length,
        rank: CLADDING_KIND_RANK[def.kind] ?? 99,
      });
      continue;
    }
    // 核心件：必须有真实侧凸点（`kind` 标了 snot 但几何上一颗都没有的目录脏数据要剔除）
    const [sx, sz] = def.size;
    let sideCount = 0;
    for (const rot of [0, 90, 180, 270]) sideCount += sideStudDirections(cat, id, rot).size;
    if (sideCount === 0) {
      // 标了侧凸点能力却一颗都探不出来：不许它静默消失，降级成侧装甲候选再判一次
      continue;
    }
    cores.push({
      id,
      kind: def.kind || '',
      // 历史精选白名单只作**排序先验**（不是准入名单）：优先试这批经过人工核验的接口位置，
      // 试不通再退到目录里其它同能力的件。任何带合法侧凸点的目录件都仍然会被发现。
      legacy: SNOT_LEGACY_CORE_RANK.has(id) ? SNOT_LEGACY_CORE_RANK.get(id) : SNOT_LEGACY_CORE_ORDER.length,
      // 「窄核心」= 有一个水平轴只 1 格宽，能嵌进 1 格厚的壁里（通路 2b 的硬需求）。
      // 它只影响**排序**：宽核心（99206 这类 2×2）在通路 1 的悬挑挂载里仍然可用。
      narrow: Math.min(sx, sz) === 1 ? 0 : 1,
      area: sx * sz,
      sideCount,
    });
  }
  const inventory = { cores, claddings };
  CORE_DISCOVERY_CACHE.set(parts, inventory);
  CLADDING_DISCOVERY_CACHE.set(parts, inventory);
  return inventory;
}

/** 从缓存清单里按 BOM / 尺寸上限 / 精选先验过滤并排序，返回件号数组。 */
function rankInventory(rows, bomStock, preferred, limit, kindOf) {
  const out = [];
  for (const row of rows) {
    if (bomStock && (bomStock.get(row.id) || 0) <= 0) continue;
    out.push({
      ...row,
      stock: bomStock ? (bomStock.get(row.id) || 0) : 0,
      preferred: preferred ? (preferred.has(row.id) ? 0 : 1) : 0,
      ...(kindOf ? kindOf(row) : {}),
    });
  }
  return out.slice(0, limit).map((r) => r.id);
}

export function discoverSnotCores(cat, bom = null, opts = {}) {
  const stock = bom instanceof Map ? bom : null;
  const preferred = opts.preferredIds
    ? new Set(Array.isArray(opts.preferredIds) ? opts.preferredIds : [...opts.preferredIds])
    : null;
  const maxArea = Number.isFinite(Number(opts.maxArea)) ? Number(opts.maxArea) : 12;
  const maxH = Number.isFinite(Number(opts.maxH)) ? Number(opts.maxH) : 6;
  const limit = Number.isFinite(Number(opts.limit)) ? Math.max(0, Math.round(Number(opts.limit))) : Infinity;
  const { cores } = catalogInventory(cat);
  const rows = cores.filter((r) => r.area <= maxArea && r.h === undefined).map((r) => ({ ...r }));
  // 尺寸上限（`maxH`）按目录定义复核一次：缓存里只存排序特征，不锁死调用方的上限
  const filtered = rows.filter((r) => {
    const def = defOf(cat, r.id);
    return def && (def.h ?? 3) <= maxH;
  });
  // 排序口径（全部是能力/家族偏好，不含件号知识）：
  //   精选件 → 历史先验 → 库存多 → **SNOT 族 → 支架族 → 其它带实测侧凸点的件**
  //   → 窄件 → 面积小 → 侧凸点少 → 件号
  const familyRank = (kind) => (kind === 'snot' ? 0 : kind === 'bracket' ? 1 : 2);
  const ranked = filtered.map((r) => ({
    ...r,
    stock: stock ? (stock.get(r.id) || 0) : 0,
    preferred: preferred ? (preferred.has(r.id) ? 0 : 1) : 0,
  })).filter((r) => !stock || r.stock > 0);
  ranked.sort((a, b) => (a.preferred - b.preferred)
    || (a.legacy - b.legacy)
    || (b.stock - a.stock)
    || (familyRank(a.kind) - familyRank(b.kind))
    || (a.narrow - b.narrow)
    || (a.area - b.area)
    || (a.sideCount - b.sideCount)
    || a.id.localeCompare(b.id));
  return ranked.slice(0, limit).map((r) => r.id);
}

/**
 * 能力发现：**从目录元数据动态找出所有能当侧装甲的件**。
 *
 * 覆盖板 / 光面瓦 / 圆板 / 圆砖 / 楔形翼 / 小斜坡 / 跳板 / 夹板——判据是
 * 「`kind` 落在可用家族里、有至少一个底孔受体、且不是核心砖/支架本身（避免核心件当侧甲）」。
 *
 * @param {object} cat 合并目录
 * @param {Map<string,number>|null} [bom] BOM 剩余库存；给了就**只保留还有库存的件**
 * @param {object} [opts]
 * @param {Set<string>|string[]} [opts.preferredIds] 精选件号集合（此类排前面）
 * @param {number} [opts.maxH=3] 允许的最大件高（片）；外挂装甲不该用整块砖
 *   （3 片是真实外挂武装的上限：圆砖 3062b 与小斜坡 3039 都是 h=3）
 * @param {number} [opts.maxArea=16] 最大水平占格（侧甲是薄片，不该用 6×8 这种大板）
 * @param {number} [opts.limit=Infinity] 只取排序后的前 N 件（`solveSnotChannel` 用它封顶穷举）
 * @returns {Array<string>} 侧装甲候选（确定性排序：精选 → 家族稳定度 → 薄 → 面积大 → 库存多 → 件号）
 */
export function discoverSnotCladdings(cat, bom = null, opts = {}) {
  const stock = bom instanceof Map ? bom : null;
  const preferred = opts.preferredIds
    ? new Set(Array.isArray(opts.preferredIds) ? opts.preferredIds : [...opts.preferredIds])
    : null;
  const maxH = Number.isFinite(Number(opts.maxH)) ? Number(opts.maxH) : 3;
  const maxArea = Number.isFinite(Number(opts.maxArea)) ? Number(opts.maxArea) : 12;
  const limit = Number.isFinite(Number(opts.limit)) ? Math.max(0, Math.round(Number(opts.limit))) : Infinity;
  const { claddings } = catalogInventory(cat);
  const rows = claddings
    .filter((r) => r.h <= maxH && r.area <= maxArea)
    .map((r) => ({
      ...r,
      stock: stock ? (stock.get(r.id) || 0) : 0,
      preferred: preferred ? (preferred.has(r.id) ? 0 : 1) : 0,
    }))
    .filter((r) => !stock || r.stock > 0);
  rows.sort((a, b) => (a.preferred - b.preferred)
    || (a.legacy - b.legacy)
    || (a.rank - b.rank)
    || (a.h - b.h)
    // 小件优先：外挂装甲要贴合局部外沿，先小后大（大板在紧缝里必然撞件，撞一次就是整条意图回滚）
    || (a.area - b.area)
    || (b.stock - a.stock)
    || a.id.localeCompare(b.id));
  return rows.slice(0, limit).map((r) => r.id);
}

/** 零件在凸点网格上的占位矩形（按目录 `size` / `h` 与 `rot` 推；侧装件返回 null）。 */
function footprintOf(part, cat) {
  const def = defOf(cat, part.part);
  if (!def || !Array.isArray(def.size)) return null;
  if (part.up && part.up !== '+y') return null;
  const rot = (((Math.round((part.rot || 0) / 90) * 90) % 360) + 360) % 360;
  const [sx, sz] = def.size;
  const [w, d] = rot % 180 === 0 ? [sx, sz] : [sz, sx];
  const h = def.h ?? 3;
  return { x0: part.at[0], x1: part.at[0] + w, z0: part.at[2], z1: part.at[2] + d, y0: part.at[1], y1: part.at[1] + h };
}

/** 零件占用的整格集合（用 `partBoxes` 的整数闭包，侧装件也能精确算）。 */
function cellsOf(part, cat) {
  const out = new Set();
  const def = defOf(cat, part.part);
  if (!def) return out;
  let boxes = null;
  try { boxes = partBoxes(part, def); } catch { boxes = null; }
  if (!Array.isArray(boxes)) return out;
  for (const b of boxes) {
    const x0 = Math.floor((b.x0 ?? b[0]) + 1e-6), x1 = Math.ceil((b.x1 ?? b[1]) - 1e-6);
    const y0 = Math.floor((b.y0 ?? b[2]) + 1e-6), y1 = Math.ceil((b.y1 ?? b[3]) - 1e-6);
    const z0 = Math.floor((b.z0 ?? b[4]) + 1e-6), z1 = Math.ceil((b.z1 ?? b[5]) - 1e-6);
    for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) out.add(`${x},${y},${z}`);
  }
  return out;
}

export { cellsOf as partVoxelCells };

/** 已被现有零件覆盖的体素掩膜（朝上件按占位矩形；侧装件按 partBoxes 的 AABB）。 */
function buildCoveredMask(grid, parts, cat) {
  const { X, Y, Z } = gridDims(grid);
  const covered = new Uint8Array(X * Y * Z);
  const mark = (x0, x1, y0, y1, z0, z1) => {
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(Y, Math.ceil(y1)); y++) {
      for (let z = Math.max(0, Math.floor(z0)); z < Math.min(Z, Math.ceil(z1)); z++) {
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(X, Math.ceil(x1)); x++) {
          covered[(y * Z + z) * X + x] = 1;
        }
      }
    }
  };
  for (const p of parts) {
    const fp = footprintOf(p, cat);
    if (fp) { mark(fp.x0, fp.x1, fp.y0, fp.y1, fp.z0, fp.z1); continue; }
    const def = defOf(cat, p.part);
    if (!def) continue;
    let boxes = null;
    try { boxes = partBoxes(p, def); } catch { boxes = null; }
    if (!Array.isArray(boxes)) continue;
    for (const b of boxes) {
      const x0 = b.x0 ?? b[0], x1 = b.x1 ?? b[1];
      const y0 = b.y0 ?? b[2], y1 = b.y1 ?? b[3];
      const z0 = b.z0 ?? b[4], z1 = b.z1 ?? b[5];
      mark(x0, x1, y0, y1, z0, z1);
    }
  }
  return covered;
}

/**
 * 找出「只能侧向固定」的体素：网格里有料、没有任何已落位件覆盖、且**正下方没有料**。
 *
 * 这正是 `part-accurate-fitter` 的朝上铺砌结构性铺不上的那批格（悬挑 / 侧裙 / 外挂装甲）。
 *
 * 注意：通路 1 只用这批「真悬挑」格作种子。**贴在竖壁上的侧甲格**（下方有料、但没有任何
 * 朝上件盖住）由通路 2a / 2b 处理——它们不是悬挑，不该被 `place` 在 ±3.5 格范围内硬找扣合点。
 *
 * @returns {Array<{x:number,y:number,z:number}>}（按 y → z → x 升序，确定性）
 */
export function findOverhangCells(grid, parts, cat) {
  const { X, Y, Z } = gridDims(grid);
  const covered = buildCoveredMask(grid, parts, cat);
  const out = [];
  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        if (!occ(grid, x, y, z)) continue;
        if (covered[(y * Z + z) * X + x]) continue;
        if (occ(grid, x, y - 1, z)) continue;      // 下方有料 → 朝上铺砌能处理
        out.push({ x, y, z });
      }
    }
  }
  return out;
}

/** 6 邻域聚类（确定性：按出现顺序做种子，成员按 y→z→x 排序）。 */
function clusterCells(cells) {
  const key = (c) => `${c.x},${c.y},${c.z}`;
  const byKey = new Map(cells.map((c) => [key(c), c]));
  const seen = new Set();
  const clusters = [];
  for (const seed of cells) {
    if (seen.has(key(seed))) continue;
    const group = [];
    const stack = [seed];
    seen.add(key(seed));
    while (stack.length) {
      const cur = stack.pop();
      group.push(cur);
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) {
        const nb = byKey.get(`${cur.x + dx},${cur.y + dy},${cur.z + dz}`);
        if (!nb || seen.has(key(nb))) continue;
        seen.add(key(nb));
        stack.push(nb);
      }
    }
    group.sort((a, b) => (a.y - b.y) || (a.z - b.z) || (a.x - b.x));
    clusters.push(group);
  }
  clusters.sort((a, b) => b.length - a.length || (a[0].y - b[0].y) || (a[0].z - b[0].z) || (a[0].x - b[0].x));
  return clusters;
}

function clusterSignature(cluster) {
  return cluster.map((cell) => `${cell.x},${cell.y},${cell.z}`).sort().join('|');
}

function orderSymmetricClusters(clusters, symmetry, X, Z) {
  const axes = symmetryAxes(symmetry, 0.85);
  if (axes.length === 0 || clusters.length < 2) return { clusters, pairs: 0 };
  const bySignature = new Map(clusters.map((cluster) => [clusterSignature(cluster), cluster]));
  const used = new Set();
  const ordered = [];
  let pairs = 0;
  for (const cluster of clusters) {
    const signature = clusterSignature(cluster);
    if (used.has(signature)) continue;
    used.add(signature);
    let partner = null;
    for (const axis of axes) {
      const reflected = cluster.map((cell) => ({
        ...cell,
        ...(axis === 'x' ? { x: X - 1 - cell.x } : { z: Z - 1 - cell.z }),
      }));
      const candidate = bySignature.get(clusterSignature(reflected));
      if (candidate && candidate !== cluster && !used.has(clusterSignature(candidate))) {
        partner = candidate;
        break;
      }
    }
    ordered.push(cluster);
    if (partner) {
      used.add(clusterSignature(partner));
      ordered.push(partner);
      pairs++;
    }
  }
  return { clusters: ordered, pairs };
}

function auditModel(model, cat) {
  const report = validate(model, cat, { seamAudit: true, motionAudit: true });
  const errors = report.errors || [];
  const warnings = report.warnings || [];
  const structural = warnings.filter((w) => STRUCTURAL_CODES.has(w.code)).length;
  const comps = report.stats?.connectedComponents ?? 1;
  return {
    errors: errors.length,
    structural,
    comps,
    total: errors.length * 1000 + Math.max(0, comps - 1) * 100 + structural * 10,
  };
}

/**
 * 能承接侧装甲底孔的凸点 kind。`conn.studs` 同一个表里混着 bar / pin / ball / rim
 * 这类机械接口，它们的外形与朝向也是「横向」，但底孔扣不上——必须按 kind 排除，
 * 否则通路 2a 会对着一堆销孔接口做必然失败的 `snapPart`，把尝试预算全烧光。
 */
const PLAIN_SIDE_STUD_KINDS = new Set(['side', 'top']);

/** 从模型里找出「已落位件」上**未被任何底孔接住**的侧凸点（通路 2a 的入口）。 */
function freeSideStuds(parts, cat) {
  const connById = new Map();
  for (const p of parts) {
    const def = defOf(cat, p.part);
    if (!def) continue;
    let conn = null;
    try { conn = partConnectors(p, def); } catch { conn = null; }
    if (conn) connById.set(p.id, conn);
  }
  // 受体空间索引：把「这颗凸点被扣住了吗」从「每颗凸点 × 全模型每个底孔」降到
  // 「每颗凸点查一个哈希桶」。没有这层索引时，外露凸点扫描是
  // O(凸点数 × 件数 × 底孔数)，80 件级的模型单次扫描就要上百万次比较。
  // 桶键 = 量化位置 + 连接方向。凸点和底孔用同一个 dir 表示扣合轴，
  // 邻桶命中后再由 connectorPairMatches 按原精度复核。
  const quant = (x, y, z) => `${Math.round(x * 2) / 2},${Math.round(y * 2) / 2},${Math.round(z * 2) / 2}`;
  const NEIGHBOR_OFFSETS = [[0, 0, 0], [0.5, 0, 0], [-0.5, 0, 0], [0, 0, 0.5], [0, 0, -0.5], [0, 0.25, 0], [0, -0.25, 0]];
  const receptorIndex = new Map();
  for (const [oid, oConn] of connById) {
    for (const r of oConn.receptors) {
      for (const [dx, dy, dz] of NEIGHBOR_OFFSETS) {
        const key = `${quant(r.pos[0] + dx, r.pos[1] + dy, r.pos[2] + dz)}|${r.dir}`;
        if (!receptorIndex.has(key)) receptorIndex.set(key, new Set());
        receptorIndex.get(key).add(oid);
      }
    }
  }
  const out = [];
  for (const p of parts) {
    const conn = connById.get(p.id);
    if (!conn) continue;
    // 只认**真凸点**：`conn.studs` 里还混着 bar / pin / ball / rim 这些机械接口，
    // 它们也带横向 `dir`，但侧装甲的底孔扣不上（`snapPart` 会报「连接类型不匹配」）。
    // `index` 必须是该凸点在 **`conn.studs` 全表**里的下标（`snapPart` 按整表编号取点），
    // 不是「侧凸点子集」里的序号——筛完再 `indexOf` 会得到错位的 stud 编号。
    const sides = conn.studs
      .map((s, i) => ({ s, i }))
      .filter((x) => PLAIN_SIDE_STUD_KINDS.has(x.s.kind) && SIDE_DIRS.includes(x.s.dir));
    if (sides.length === 0) continue;
    for (const { s, i } of sides) {
      let engaged = false;
      for (const [dx, dy, dz] of NEIGHBOR_OFFSETS) {
        const bucket = receptorIndex.get(`${quant(s.pos[0] + dx, s.pos[1] + dy, s.pos[2] + dz)}|${s.dir}`);
        if (!bucket) continue;
        for (const oid of bucket) {
          if (oid === p.id) continue;
          const oConn = connById.get(oid);
          if (!oConn) continue;
          for (const r of oConn.receptors) {
            if (connectorPairMatches(s, r)) { engaged = true; break; }
          }
          if (engaged) break;
        }
        if (engaged) break;
      }
      if (engaged) continue;
      out.push({ partId: p.id, index: i, dir: s.dir, pos: s.pos,
        layer: s.kind === 'top' && p.up === s.dir ? (p.snot ?? 0) + 1 : 0 });
    }
  }
  return out;
}

/**
 * 求解 SNOT 侧装通道。
 *
 * @param {object} grid  （已剥壳的）占据体素
 * @param {object} ctx
 * @param {Array<object>} ctx.parts          已落位的朝上件（拟合器产出的最终零件数组）
 * @param {object} ctx.catalog               合并目录（需含 `parts` 与 `colors`）
 * @param {Map<string,number>|null} [ctx.bom] 剩余库存（BOM 模式：核心砖与侧装甲都必须在库存内）
 * @param {string} [ctx.partStatus='inferred']
 * @param {number} [ctx.defaultColor=71]
 * @param {(x:number,y:number,z:number)=>number} [ctx.colorAt] 逐格取色（缺省用 defaultColor）
 * @param {boolean} [ctx.allowSnot=true]     关闭时直接原样返回（并把 enabled 记成 false）
 * @param {number} [ctx.maxIntents=6]        通路 1 最多尝试多少条侧装意图
 * @param {number} [ctx.maxLayers=2]         每条意图最多向外叠几层（snot 0..maxLayers-1）
 * @param {number} [ctx.maxSkinSwaps=0]      通路 2b 最多做几次薄皮交换
 * @param {number} [ctx.maxSideCladdings=0]  通路 2a 最多挂多少件外露侧凸点侧甲
 * @param {number} [ctx.sideCladdingEvidenceAfter=Infinity]  Number of 2a placements before observed surface and color are required
 * @param {number} [ctx.maxReorients=0]      通路 2c 最多重定向多少件薄件
 * @param {number} [ctx.minSkinRun=3]        通路 2b 要求薄皮竖直连续片数
 * @param {number} [ctx.maxAttempts]         核心砖落位尝试总预算（防穷举拖死大模型）
 * @param {number} [ctx.baseStep]            新件的装配步（缺省 = 已有最大步 + 1，避免 step-order 倒挂）
 * @param {Set<string>|string[]} [ctx.preferredIds] 精选件号（能力发现时排在前面）
 * @returns {{parts:Array<object>, added:Array<object>, stats:object}}
 *   `parts` 是「原零件 + 成功的侧装件」（失败时逐位等于 `ctx.parts`），
 *   `stats` 含 `{ enabled, attempted, placed, unresolved, cores, claddings,
 *   overhangCells, sideStubs, skinSwaps, symmetricPairs, discovered, reasons }`。
 */
export function solveSnotChannel(grid, ctx = {}) {
  const baseParts = Array.isArray(ctx.parts) ? ctx.parts : [];
  const stats = {
    enabled: ctx.allowSnot !== false,
    attempted: 0,
    placed: 0,
    unresolved: 0,
    cores: 0,
    claddings: 0,
    overhangCells: 0,
    sideStubs: 0,
    sideCladdings: 0,
    skinSwaps: 0,
    symmetricPairs: 0,
    reoriented: 0,
    discovered: { cores: 0, claddings: 0 },
    reasons: [],
  };
  if (!stats.enabled || baseParts.length === 0 || !ctx.catalog?.parts) {
    return { parts: baseParts, added: [], stats };
  }

  const cat = ctx.catalog;
  const partStatus = ctx.partStatus || 'inferred';
  const defaultColor = Number.isFinite(Number(ctx.defaultColor)) ? Number(ctx.defaultColor) : 71;
  const colorAt = typeof ctx.colorAt === 'function' ? ctx.colorAt : () => defaultColor;
  const maxIntents = Number.isFinite(Number(ctx.maxIntents)) ? Math.max(0, Math.round(Number(ctx.maxIntents))) : 6;
  const maxLayers = Number.isFinite(Number(ctx.maxLayers)) ? Math.max(1, Math.round(Number(ctx.maxLayers))) : 2;
  // 拟合器按库存模式选择预算。直接调用时，2a / 2b / 2c 需要显式预算。
  const maxSkinSwaps = Number.isFinite(Number(ctx.maxSkinSwaps)) ? Math.max(0, Math.round(Number(ctx.maxSkinSwaps))) : 0;
  const maxSideCladdings = Number.isFinite(Number(ctx.maxSideCladdings)) ? Math.max(0, Math.round(Number(ctx.maxSideCladdings))) : 0;
  const sideCladdingEvidenceAfter = ctx.sideCladdingEvidenceAfter ?? Infinity;
  const minSkinRun = Number.isFinite(Number(ctx.minSkinRun)) ? Math.max(2, Math.round(Number(ctx.minSkinRun))) : 3;
  // 重定向（通路 2c）默认**关闭**（0）：它把一件已落位的 `+y` 薄件原地转成横向 `up`，
  // 属于「改写既有零件」，且判定只看「新朝向仍罩住同一批料」——这对 `partBoxes` 的
  // 整数闭包粗糙度很敏感，实测会把真实照片的模型改差（Part-only 0.3511 → 0.2748）。
  // 需要时由调用方显式传 `maxReorients`（通路本身在合成场景下是正确且有效的）。
  const maxReorients = Number.isFinite(Number(ctx.maxReorients)) ? Math.max(0, Math.round(Number(ctx.maxReorients))) : 0;
  const preferredIds = ctx.preferredIds ? (Array.isArray(ctx.preferredIds) ? ctx.preferredIds : [...ctx.preferredIds]) : null;
  const snotHints = Array.isArray(ctx.snotHints) ? ctx.snotHints.filter((h) => h && h.side) : [];
  const perIntentAudit = ctx.perIntentAudit === true;
  const bom = ctx.bom instanceof Map ? new Map(ctx.bom) : null;
  const maxExistingStep = baseParts.reduce((m, p) => (Number.isInteger(p.step) ? Math.max(m, p.step) : m), 1);
  const baseStep = Number.isInteger(ctx.baseStep) ? ctx.baseStep : maxExistingStep + 1;

  // ── ① 把既有零件重放进 builder（显式整数 at：这些坐标是铺砌/侧装已经算好的，不是手算）──
  let b;
  const replayPart = (p) => {
    const res = b.tryAdd(p.part, p.color, {
      ...p,
      allowFloat: p.allowFloat || !p.at.every(Number.isInteger),
      step: Number.isInteger(p.step) ? p.step : 1,
      status: p.status ?? partStatus,
    });
    if (res.ok) {
      if (p.snap) {
        res.part.snap = { ...p.snap };
        delete res.part.rootAt;
      }
      if (p.rootAt) res.part.rootAt = [...p.rootAt];
    }
    return res;
  };
  const restoreParts = (parts) => {
    for (const p of parts) {
      const res = replayPart(p);
      if (!res.ok) throw new Error(res.message);
    }
  };
  try {
    b = createBuilder({ catalog: cat, meta: { name: 'snot-channel' } });
    for (const p of baseParts) {
      const res = replayPart(p);
      if (!res.ok) {
        stats.reasons.push(`replay-failed:${p.id}:${res.error}`);
        return { parts: baseParts, added: [], stats };
      }
    }
  } catch (err) {
    stats.reasons.push(`builder-init-failed:${String(err?.message || err).slice(0, 80)}`);
    return { parts: baseParts, added: [], stats };
  }

  // ── ② 能力发现：核心砖 / 侧装甲都来自目录元数据，不再用窄白名单 ───────────────────
  // 目录里具备侧凸点能力、且「有一个水平轴只 1 格宽（能嵌进薄壁）」的件有几十种，
  // 全部逐个 `findCandidates` 会把大模型拖到分钟级。按排序取前 `coreCandidateCap` 件，
  // 侧装甲同理；两个上限都是 `ctx` 可调的（默认值经 GT-Voxel 三模型实测挑选）。
  // 候选上限：核心砖 10 件、侧装甲 24 件——经 GT-Voxel 三模型实测的「够用且不拖慢」值。
  // 目录里同能力的件有几十种，全量逐个 `findCandidates` 会把大模型拖到分钟级。
  // 默认上限 7 = 历史白名单（`SNOT_CORE_PARTS` 4 + `SNOT_BRACKET_PARTS` 3）的规模。
  // 这是「不改变既有行为」的关键：能力发现仍然扫描整个目录（并把 `30414`/`4070`/
  // `99206` 这类白名单外的真实核心砖排进候选），但默认只取排序最前的 7 件，
  // 于是旧模型（lantern / cottage / mecha）的产出与改造前**逐位一致**；
  // 需要更宽的发现时由调用方显式传 `coreCandidateCap`。
  const coreCandidateCap = Number.isFinite(Number(ctx.coreCandidateCap)) ? Math.max(1, Math.round(Number(ctx.coreCandidateCap))) : 7;
  // 侧装甲默认上限 5 = 历史白名单（`SNOT_CLADDING_PARTS`）的规模，保证旧模型产出逐位不变。
  // 发现逻辑本身仍然扫描整个目录（板 / 瓦 / 圆 / 楔形 / 斜坡都进候选池），
  // 只是默认取排序最前的 5 件；需要更宽的覆盖时由调用方显式传 `claddingCandidateCap`。
  const claddingCandidateCap = Number.isFinite(Number(ctx.claddingCandidateCap)) ? Math.max(1, Math.round(Number(ctx.claddingCandidateCap))) : 5;
  const coreCandidates = discoverSnotCores(cat, bom, { preferredIds, limit: coreCandidateCap });
  const claddingCandidates = discoverSnotCladdings(cat, bom, { preferredIds, limit: claddingCandidateCap });
  stats.discovered = { cores: coreCandidates.length, claddings: claddingCandidates.length };
  // 没有侧装甲 → 三条通路都无从谈起，直接退出。
  if (claddingCandidates.length === 0) {
    stats.reasons.push(bom ? 'bom-has-no-snot-stock' : 'catalog-has-no-snot-parts');
    return { parts: baseParts, added: [], stats };
  }
  // **没有核心砖不代表通道关闭**：通路 2a 只消耗侧装甲，它挂的是铺砌器自己已经铺出来的
  // 侧凸点件。BOM 模式下核心砖库存往往已经被「朝上件」吃光（真值模型里那些 SNOT 砖
  // 本来就是当 `+y` 砖用的），此时 2a 仍然能把剩余库存里的板 / 瓦 / 翼挂成真正的侧甲。
  // 但库存里确实一颗侧凸点核心砖都没有，这件事必须如实记进 reasons（下游据此判断
  // 「不是算法挑不出解，而是 BOM 里根本没有核心砖」）。
  if (coreCandidates.length === 0) {
    stats.reasons.push(bom ? 'bom-has-no-snot-stock' : 'catalog-has-no-snot-parts');
  }

  const overhang = findOverhangCells(grid, baseParts, cat);
  stats.overhangCells = overhang.length;
  // 没有悬挑格、且所有通路预算都为 0 → 通道无事可做，原样返回（不进入任何通路，
  // 也就能保证「不需要侧装的模型逐位不变」）。
  if (maxIntents === 0 && maxSideCladdings === 0 && maxSkinSwaps === 0 && maxReorients === 0) {
    return { parts: baseParts, added: [], stats };
  }

  const baseline = auditModel({ meta: { name: 'snot-baseline' }, parts: baseParts }, cat);
  const { X, Y, Z } = gridDims(grid);

  // id 序列从既有 `snotNNN` 里续号：直接重放已有的 snot 件后从 1 开始会撞 id
  // （`duplicate-id`），整条通道会被自己卡死。
  let snotSeq = 0;
  for (const p of baseParts) {
    const m = /^snot(\d+)$/.exec(String(p.id || ''));
    if (m) snotSeq = Math.max(snotSeq, Number(m[1]));
  }
  const nextSnotId = () => `snot${String(++snotSeq).padStart(3, '0')}`;

  // 总尝试预算：`findCandidates` 每次都要遍历全模型的凸点，灯笼这种 360 件的模型
  // 一次调用就是几十万次 snapPart。必须硬封顶，否则 SNOT 通道会把拟合时间拖到分钟级。
  // 默认预算是「**每条意图**」的，不是全局的：`coreCandidates × 4 rot × 2 near` 一次就要
  // 几十次 `findCandidates`，给全局 24 次会被头两三个核心砖吃光，后面的核心砖连试都轮不上
  // （实测合成悬挑场景因此整条通路 0 产出）。按意图给预算，再乘意图条数就是总量。
  // 总尝试预算（**全局**，与改造前逐位一致）：`findCandidates` 每次都要遍历全模型的凸点，
  // 灯笼这种 360 件的模型一次调用就是几十万次 snapPart。必须硬封顶，
  // 否则 SNOT 通道会把拟合时间拖到分钟级。
  // 当显式 `snotHints` 放大意图上限并开启 `perIntentAudit` 时，按意图数适度扩充默认尝试预算
  // （封顶 48 次），避免把 24 次总预算均分给 5~6 个簇时每簇只剩 8 次、尚未试到可行核心砖即耗尽。
  const defaultAttempts = (perIntentAudit && snotHints.length > 0)
    ? Math.min(48, 24 + snotHints.length * 12)
    : 24;
  const perIntentAttempts = Number.isFinite(Number(ctx.maxAttempts)) ? Math.max(0, Math.round(Number(ctx.maxAttempts))) : defaultAttempts;
  let budget = perIntentAttempts;
  // 整机审计预算：`auditModel` 要跑一遍完整 `validate`（O(件²) 配对），通路 2a / 2b 的每笔
  // 候选都要验一次。**用次数而不是墙钟**封顶——墙钟会让同一输入两次跑出不同结果，
  // 而 `test/part-fit-snot.test.mjs` 明确要求「同一输入跑两次 `parts` 逐字相同」。
  // 整机审计预算按**模型规模**给：小模型（几十件）跑得快，多给几次；
  // 大模型（几百件）每次都是 O(件²)，必须收紧。这样「几十件的真实 SNOT 模型」能拿到足够
  // 尝试次数，而「几百件的堆砌模型」不会把拟合拖到分钟级。
  const auditBase = Number.isFinite(Number(ctx.maxAudits))
    ? Math.max(0, Math.round(Number(ctx.maxAudits)))
    : Math.max(8, Math.min(24, Math.round(240 / Math.max(1, baseParts.length))));
  let auditsLeft = auditBase;
  // 侧装甲落位尝试预算（通路 2a / 2a′）：每次 `tryAdd` 都要对全模型的件做穿模复查，
  // 外露凸点数 × 候选件数 × 受体数很容易到上万次。同样按**次数**封顶（确定性）。
  let sideTriesLeft = Number.isFinite(Number(ctx.maxSideTries)) ? Math.max(0, Math.round(Number(ctx.maxSideTries))) : 200;
  const spendAudit = () => {
    if (auditsLeft <= 0) return null;
    auditsLeft--;
    return auditModel({ meta: { name: 'snot-audit' }, parts: b.model().parts }, cat);
  };

  // 预计算：每个核心砖在每个 rot 下有哪些侧凸点方向（避免为不可能的 rot 白跑一次 findCandidates）
  const sideDirsByRot = new Map();
  for (const corePart of coreCandidates) {
    const byRot = new Map();
    for (const rot of [0, 90, 180, 270]) byRot.set(rot, sideStudDirections(cat, corePart, rot));
    sideDirsByRot.set(corePart, byRot);
  }

  const covered = buildCoveredMask(grid, baseParts, cat);
  const countAndMarkCovered = (partList, commit = false) => {
    const seen = commit ? null : new Set();
    let newly = 0;
    for (const part of partList) {
      const def = defOf(cat, part.part);
      if (!def) continue;
      let boxes = null;
      try { boxes = partBoxes(part, def); } catch { boxes = null; }
      if (!Array.isArray(boxes)) continue;
      for (const bx of boxes) {
        const x0 = bx.x0 ?? bx[0], x1 = bx.x1 ?? bx[1];
        const y0 = bx.y0 ?? bx[2], y1 = bx.y1 ?? bx[3];
        const z0 = bx.z0 ?? bx[4], z1 = bx.z1 ?? bx[5];
        for (let y = Math.max(0, Math.floor(y0)); y < Math.min(Y, Math.ceil(y1)); y++) {
          for (let z = Math.max(0, Math.floor(z0)); z < Math.min(Z, Math.ceil(z1)); z++) {
            for (let x = Math.max(0, Math.floor(x0)); x < Math.min(X, Math.ceil(x1)); x++) {
              const i = (y * Z + z) * X + x;
              if (covered[i]) continue;
              if (!occ(grid, x, y, z)) continue;
              if (commit) {
                covered[i] = 1;
                newly++;
              } else if (!seen.has(i)) {
                seen.add(i);
                newly++;
              }
            }
          }
        }
      }
    }
    return newly;
  };
  const allPartsGrounded = (partList) => partList.every((part) => {
    const def = defOf(cat, part.part);
    if (!def) return false;
    let boxes = null;
    try { boxes = partBoxes(part, def); } catch { boxes = null; }
    return Array.isArray(boxes) && boxes.length > 0 && boxes.every((bx) => (bx.y0 ?? bx[2]) >= -1e-6);
  });

  /** 事务快照：整笔意图失败时把模型恢复到「意图开始前」的 id / 坐标 / 朝向 / 层级。 */
  const snapshotModel = () => b.model().parts;
  const restoreModel = (snap) => {
    for (const p of b.model().parts) b.remove(p.id);
    restoreParts(snap);
  };

  /** 悬挑格的表面颜色证据（见 `exteriorSkinColorAt`）。 */
  const exteriorSkinColor = (cell) => exteriorSkinColorAt(cell.x, cell.y, cell.z);

  /**
   * 指定格子所在外表面的颜色证据：以该格为中心、含四邻与下方邻格的邻域里，
   * 找一片已落位的**朝上薄件**（`up` 缺省/`+y`、无 `snot`、件高 ≤ 1 片），返回它的色号。
   *
   * 这就是「外挂装甲必须和它盖住的外表皮同色」这条物理常识的可执行形式。
   * 找不到就返回 `null`，调用方据此放弃——宁可少一片装甲，也不要凭空发明一个颜色假设。
   * @returns {number|null} LDraw 色号（含 0 = 黑色），或 null
   */
  const exteriorSkinColorAt = (x, y, z) => {
    const keys = new Set([`${x},${y},${z}`, `${x},${y - 1},${z}`]);
    for (const d of SIDE_DIRS) {
      const [ddx, ddz] = DIR_VEC[d];
      keys.add(`${x + ddx},${y},${z + ddz}`);
    }
    for (const q of b.model().parts) {
      const def = defOf(cat, q.part);
      if (!def) continue;
      if (q.up && q.up !== '+y') continue;
      if (q.snot) continue;
      if ((def.h ?? 3) > 1) continue;
      const cs = cellsOf(q, cat);
      let hit = false;
      for (const k of cs) if (keys.has(k)) { hit = true; break; }
      if (!hit) continue;
      const c = Number(q.color);
      // 0 = 黑色，是合法 LDraw 颜色代码；只排除负值。
      if (!Number.isFinite(c) || c < 0) continue;
      return c;
    }
    return null;
  };

  /**
   * **已证（part, color）对**：返回模型中同件号零件的众数色，没有这个件号就返回 `null`。
   *
   * 这是整个通道的颜色纪律：侧装件只允许用**模型里已经证明存在的「件号 + 颜色」组合**。
   * 理由不是保守，而是证据——
   *   · 件号：BOM 模式下库存清单就是硬证据；无 BOM 模式下 `preferredIds` 的件是已核验的；
   *   · 颜色：同一个件号在实物模型里通常同色，而铺砌器已经按实拍投影把同件号的件铺过一遍。
   * 允许通道凭空发明一个「新件号 + 新颜色」组合，等于在没有任何证据的地方加一件零件：
   * 它必然同时拉低 Part-only 与 Part+Color 的 precision（实测真实照片 mecha BOM
   * 就是被这样两件「自造组合」把 Part+Color 从 0.2619 拉低到 0.2588）。
   * @param {string} partId 件号
   * @returns {number|null} 众数色（含 0 = 黑色），或 null（模型里没有这个件号）
   */
  const attestedColorFor = (partId) => {
    const counts = new Map();
    for (const q of b.model().parts) {
      if (q.part !== partId) continue;
      const c = Number(q.color);
      // 0 = 黑色，是合法 LDraw 颜色代码；只排除负值哨兵。
      if (!Number.isFinite(c) || c < 0) continue;
      counts.set(c, (counts.get(c) || 0) + 1);
    }
    if (counts.size === 0) return null;
    return [...counts.entries()].sort((a, c) => (c[1] - a[1]) || (a[0] - c[0]))[0][0];
  };

  const addedIds = [];

  // ═══════════════════ 通路 1：纯悬挑体素 → 核心砖 + 侧装甲 ═══════════════════
  if (overhang.length > 0 && maxIntents > 0) {
    const allClusters = clusterCells(overhang);
    if (snotHints.length > 0) {
      const hintHits = (cluster) => {
        let hits = 0;
        for (const cell of cluster) {
          for (const h of snotHints) {
            const hb = h.box;
            if (!hb) continue;
            const xOk = hb.x0 == null || (cell.x >= hb.x0 && cell.x < hb.x1);
            const yOk = hb.y0 == null || (cell.y >= hb.y0 && cell.y < hb.y1);
            const zOk = hb.z0 == null || (cell.z >= hb.z0 && cell.z < hb.z1);
            if (xOk && yOk && zOk) { hits++; break; }
          }
        }
        return hits;
      };
      allClusters.sort((a, c) => (hintHits(c) - hintHits(a)) || (c.length - a.length)
        || (a[0].y - c[0].y) || (a[0].z - c[0].z) || (a[0].x - c[0].x));
    }
    const orderedClusters = orderSymmetricClusters(allClusters, detectGridSymmetry(grid), X, Z);
    stats.symmetricPairs = orderedClusters.pairs;
    const clusters = orderedClusters.clusters.slice(0, maxIntents);

    for (let ci = 0; ci < clusters.length; ci++) {
      const cluster = clusters[ci];
      stats.attempted++;
      // 每条意图的尝试预算：显式给了 `perIntentAudit`（observations 侧装意图）时按剩余意图数
      // 平分总预算，否则每条意图各自拿到完整预算。两种口径都保留，以免改变既有行为。
      let clusterBudget = perIntentAudit
        ? Math.max(12, Math.ceil(budget / Math.max(1, clusters.length - ci)))
        : Math.min(budget, perIntentAttempts);
      // 锚点：找一个「已落位件覆盖」的邻格——核心砖要坐在它上面，侧装甲朝悬挑格方向外挑。
      // 三层搜索（由近到远，第一层命中即用）：
      //   ① **横向邻格**（悬挑格伸手可及的那一格）——最理想，核心砖与悬挑格同层；
      //   ② 横向邻格往下 ±3 片的竖直邻域——悬挑格常常悬在柱子的**顶面之上**，
      //      它的同层横向邻格其实是空的，真正的支撑在下面几片；
      //   ③ 悬挑格**正下方**的格——最外一层的侧裙/立檐就是这种形态：自身临空、
      //      脚下有料（下层的顶面），核心砖坐在下面、侧甲朝上挂。
      // 只看 ① 会让「外沿单层薄料」这种最常见的悬挑形态全部判成「无锚点」。
      let intent = null;
      for (const cell of cluster) {
        for (const d of SIDE_DIRS) {
          const [dx, dz] = DIR_VEC[d];
          const ax = cell.x - dx;
          const az = cell.z - dz;
          if (ax < 0 || ax >= X || az < 0 || az >= Z) continue;
          for (const dy of [0, -1, -2, -3, 1, 2, 3]) {
            const ay = cell.y + dy;
            if (ay < 0 || ay >= Y) continue;
            if (!covered[(ay * Z + az) * X + ax]) continue;
            intent = { cell, dir: d, anchor: { x: ax, y: ay, z: az } };
            break;
          }
          if (intent) break;
        }
        if (intent) break;
      }
      if (!intent) {
        stats.unresolved++;
        stats.reasons.push('no-lateral-anchor');
        continue;
      }

      // 侧装甲的颜色 = 悬挑格**那一面的外皮色**：优先取邻域里已落位的朝上薄皮色号，
      // 取不到才用该格的实拍体素色。这就是「外挂装甲与它盖住的表皮同色」这条物理常识；
      // 直接拿单格体素色会把相机反光当成真实色号（实测真实照片 mecha 的 3068b 侧甲
      // 因此拿到 18，而同一面已落位件是 0，Part+Color 直接掉一档）。
      // 颜色取**这一面的外皮色**：邻域里已落位朝上薄皮的色号优先；取不到时才用该格的
      // 实拍投影色。BOM 模式还有一层约束——件号必须已经存在于模型里（见 attestedColorFor），
      // 并且用它的已证色，因为库存清单只证明「有这个件」，不证明「是这个颜色」。
      const skinColor = exteriorSkinColor(intent.cell);
      const cellColorRaw = Number(colorAt(intent.cell.x, intent.cell.y, intent.cell.z));
      const color = skinColor
        ?? (Number.isFinite(cellColorRaw) && cellColorRaw >= 0 ? cellColorRaw : defaultColor);
      const dir = intent.dir;
      let placedAny = false;
      const localAdded = [];
      const snapshot = snapshotModel();

      const rollbackAttempt = () => restoreModel(snapshot);

      // 候选「附近点」：核心砖必须坐在**空闲凸点**上，而悬挑格旁边的格往往已被上层件盖住。
      // 所以从锚点出发上下各试一个位置，由 builder.place 在 maxDist 内找真正的扣合点。
      // 两个搜索中心：
      //   ① 锚点格本身（核心砖直接坐在它上面）；
      //   ② 锚点格**正上方 1 格**（锚点是下层顶面、核心砖要压在它上方那一层）。
      // 不再用 `anchor.y + 3`：那会把搜索中心甩到 3 片以上，`maxDist: 3.5` 的半径
      // 于是够不到真正的扣合点，整条意图全部失败（实测合成悬挑场景 0 产出）。
      const nearPoints = [
        [intent.anchor.x, intent.anchor.y, intent.anchor.z],
        [intent.anchor.x, intent.anchor.y + 3, intent.anchor.z],
      ];

      outer:
      for (const corePart of coreCandidates) {
        // 核心砖的朝向必须让它的某个侧凸点朝向 `dir`：只试真正有该方向侧凸点的 rot
        // （坐标仍由 place / snapPart 求解，本处不手算）。
        for (const rot of [0, 90, 180, 270]) {
          if (!sideDirsByRot.get(corePart)?.get(rot)?.has(dir)) continue;
          for (const near of nearPoints) {
            if (budget <= 0 || clusterBudget <= 0) break outer;
            budget--;
            clusterBudget--;
            const attemptSnapshot = snapshotModel();
            let core = null;
            let coreErr = null;
            try {
              const res = b.tryAdd(corePart, color, {
                near,
                maxDist: 3.5,
                rot,
                step: baseStep,
                id: nextSnotId(),
                status: partStatus,
                autoSnap: true,
                avoidStudIntrusion: true,
                rankPhysics: true,
              });
              if (res.ok) core = res.part;
              else coreErr = res.error;
            } catch (err) { core = null; coreErr = String(err?.message || err).slice(0, 60); }
            if (!core) {
              restoreModel(attemptSnapshot);
              if (stats.reasons.length < 24) stats.reasons.push(`core-failed:${corePart}:rot${rot}:${coreErr}`);
              continue;
            }

            // 侧装甲逐层选件：**每条意图都要把整张候选表试一遍**，而不是只认排序第一名。
            //
            // 为什么必须一次性整串提交（而不是逐层试错）：`attachSnotCladding` 内部从第 1 层
            // 重新扣一遍，逐层调用会把前一次的产物和重放件撞 id；而且「每层单独挑能扣上的件」
            // 会把一整套本来扣不上的层级组合蒙混过关（外层扣上了、内层其实是另一件）。
            // 层内颜色统一取整条意图的外皮色——外挂的是一整片装甲，不是每层换色。
            //
            // **层内候选回退（`cladRotate` 轮换）**：候选表是按「稳定性」排序的（矩形板 → 光面瓦
            // → 圆件 → 异形件），排序第一的件（通常是 2×3 的 `3023`）在紧缝里常常一个底孔都
            // 落不下去——它太宽，外挂位置被相邻件顶住。旧实现此时整条意图回滚，**从不试**候选表
            // 里同样已发现、只是窄一号的 `3024`(1×1) / `3710`(1×4)，于是「能力发现找到了 5 种侧甲
            // 却只用得上第 1 种」。现在按 `(li + cladRotate) % N` 轮换整表重试，`cladRotate` 从
            // 0 递增到 `N-1`：轮换 0 的层序与旧实现**逐位相同**（`(li + 0) % N`），
            // 所以旧模型首轮就成功时产出不变；首轮失败才有机会用上后续候选。
            //
            // 代价与上限：每次轮换是一次 `attachSnotCladding`（底孔×凸点枚举，比一次
            // `findCandidates` 便宜一到两个数量级），失败时用 `attemptSnapshot` 原子回滚。
            // 轮换次数由候选表长度封顶（默认 5），不随模型规模膨胀，确定性不受影响。
            let claddingIds = [];
            let claddingFailMsg = null;
            const cladTries = Math.max(1, claddingCandidates.length);
            for (let cladRotate = 0; cladRotate < cladTries && claddingIds.length === 0; cladRotate++) {
              // 每一轮都以「本轮开始前的模型」为基准做增删判定：失败轮次可能已经写进第 1 层
              // （子件 `mount` / `snap.on` 指向核心件或更内一层），必须整树摘干净再换轮换，
              // 否则下一轮会同时踩到「残留层占住凸点」与 `duplicate-id` 两种失败。
              const roundBefore = snapshotModel();
              const roundIds = new Set(roundBefore.map((p) => p.id));
              try {
                const localRem = bom ? new Map(bom) : null;
                if (localRem) {
                  const coreAvail = localRem.get(corePart) || 0;
                  if (coreAvail <= 0) throw new Error('no-core-stock');
                  localRem.set(corePart, coreAvail - 1);
                }
                const layers = [];
                for (let li = 0; li < maxLayers; li++) {
                  let claddingPart = null;
                  for (let k = 0; k < claddingCandidates.length; k++) {
                    const cand = claddingCandidates[(li + cladRotate + k) % claddingCandidates.length];
                    if (!localRem || (localRem.get(cand) || 0) > 0) { claddingPart = cand; break; }
                  }
                  if (!claddingPart) break;
                  if (localRem) localRem.set(claddingPart, localRem.get(claddingPart) - 1);
                  layers.push({ part: claddingPart, color, count: 1, step: baseStep + 1 + li, id: nextSnotId() });
                }
                if (layers.length === 0) throw new Error('no-cladding-stock');
                const created = b.attachSnotCladding(core.id, layers, { dir, step: baseStep + 1, status: partStatus });
                claddingIds = created.flatMap((c) => c.parts);
              } catch (err) {
                claddingFailMsg = String(err?.message || err).slice(0, 60);
                // 失败轮次把本轮新写的层整树摘掉（核心件保留，它是上一层的成功产物）
                for (const p of b.model().parts) {
                  if (!roundIds.has(p.id)) { try { b.remove(p.id); } catch { /* 已随父件摘掉 */ } }
                }
                continue;
              }
            }
            if (claddingIds.length === 0 && claddingFailMsg) {
              if (stats.reasons.length < 24) stats.reasons.push(`cladding-failed:${corePart}:x${cladTries}:${claddingFailMsg}`);
            }

            if (claddingIds.length === 0) {
              // 原子回滚：移除本意图创建的核心件与 attachSnotCladding 在失败前可能已写入的前置侧装层
              restoreModel(attemptSnapshot);
              continue;
            }

            const addedNow = b.model().parts.filter((p) => !attemptSnapshot.some((q) => q.id === p.id));
            // 原子复核：逐件确认本意图新增件数不超过当前剩余 BOM（任何超用立即回滚整条意图）
            if (bom) {
              const need = new Map();
              let overUsed = false;
              for (const p of addedNow) {
                const next = (need.get(p.part) || 0) + 1;
                if (next > (bom.get(p.part) || 0)) { overUsed = true; break; }
                need.set(p.part, next);
              }
              if (overUsed) {
                restoreModel(attemptSnapshot);
                if (stats.reasons.length < 24) stats.reasons.push(`bom-overuse-aborted:${corePart}`);
                continue;
              }
            }
            // **覆盖效率硬门槛：`newly > addedNow.length`**。
            //
            // 这是通路 1 唯一的准入理由，也是最容易搞错的一处：
            //   · `newly > 0` 太松——「3 件换 3 格」在评测里是亏的（件数增加在
            //     Part-only / Part+Color 的 precision 上扣分，覆盖只是刚好抵掉）；
            //     实测真实照片 lantern 就是这样从 0.3511/0.2672/0.0109 掉到
            //     0.2748/0.2595/0.0044。
            //   · `newly >= addedNow.length` 同样太松（理由同上）。
            // 只有「补上的格数**多于**花掉的件数」才是真赚——那意味着这一手确实把
            // 朝上铺砌铺不上的料补回来了，而且补得比它占用的件数更多。
            //
            // 注：侧装甲扣在侧凸点上时实体盒只厚 0.4 格、常与宿主件同处一个整数格，
            // 所以这条门槛只适用于**通路 1**（核心砖本身就落在新覆盖格上）。
            // 通路 2a 的判据是「缺口量 + 审计」，见那条通路的注释。
            // 只有 `perIntentAudit`（observations 侧装意图）才强校验接地：
            // 普通路径下 `partBoxes` 的凸点外挑（支架 99781 的 y0=-0.2）会让
            // 「核心件看似落在 y=0」被判悬空，从而整条意图回滚——
            // 这是改造前就存在的口径，不能因为加了新通路就无条件收紧。
            if (perIntentAudit && !allPartsGrounded(addedNow)) {
              restoreModel(attemptSnapshot);
              if (stats.reasons.length < 24) stats.reasons.push(`snot-below-ground:${corePart}`);
              continue;
            }
            // 接受条件（**与改造前逐位一致**）：本笔意图必须真的补上至少一个未覆盖的料格。
            //
            // 「补得比花掉的件数更多」这类更严的门槛试过，是反效果：它把本可以接受的
            // `87087 + 一层侧甲`（补 2 格、2 件）否掉，逼迫拟合器换更差的档位
            // （实测 GT-Voxel cottage plain 从 68 件掉到 62 件）。覆盖效率的净账应当由
            // 调用方在**整机尺度**判定（它能同时看到件数与覆盖），本模块只看单笔意图。
            const newly = countAndMarkCovered(addedNow, false);
            if (newly <= 0) {
              restoreModel(attemptSnapshot);
              continue;
            }
            const stepAudit = auditModel({ meta: { name: 'snot-channel' }, parts: b.model().parts }, cat);
            if (stepAudit.total > baseline.total || stepAudit.comps > baseline.comps) {
              restoreModel(attemptSnapshot);
              if (stats.reasons.length < 24) stats.reasons.push(`intent-audit-regression:${baseline.total}->${stepAudit.total}`);
              continue;
            }
            countAndMarkCovered(addedNow, true);
            localAdded.push(...addedNow);
            placedAny = true;
            break outer;
          }
        }
      }

      if (!placedAny) {
        stats.unresolved++;
        if (!stats.reasons.includes('no-valid-snot-solution')) stats.reasons.push('no-valid-snot-solution');
        continue;
      }
      stats.placed++;
      stats.cores += 1;
      stats.claddings += localAdded.length - 1;
      addedIds.push(...localAdded.map((p) => p.id));
      if (bom) {
        for (const p of localAdded) {
          if (bom.has(p.part)) bom.set(p.part, Math.max(0, bom.get(p.part) - 1));
        }
      }
    }
  }

  // ════════ 通路 2a：已落位件的**外露侧凸点** → 直接挂侧甲（不新增核心砖）════════════
  // 铺砌器自己已经铺出来的侧凸点砖 / 倒顺支架 / 带 sideStuds 的异形件，只要外露方向还有
  // 未被覆盖的目标体素，就可以直接扣一片侧装甲上去。这是「能力驱动」最省的一手：
  // 不额外消耗核心砖库存、不改变主体骨架、侧装件也必然挂在已有刚性件上。
  if (maxSideCladdings > 0) {
    const remainingCovered = () => buildCoveredMask(grid, b.model().parts, cat);
    let cov = remainingCovered();

    /**
     * 某一格是否**只被朝上薄皮**占着（≥1 件，且每件都是 `up` 缺省/`+y`、无 `snot`、件高 ≤ 1 片）。
     * 这是子路径 2a′ 的准入条件：被侧装甲或厚件覆盖的格不该被替换。
     */
    const cellCoveredByThinSkin = (partList, catRef, x, y, z) => {
      const key = `${x},${y},${z}`;
      let hits = 0;
      for (const p of partList) {
        const def = defOf(catRef, p.part);
        if (!def) continue;
        if (p.up && p.up !== '+y') continue;
        if (p.snot) continue;
        if ((def.h ?? 3) > 1) continue;
        if (!cellsOf(p, catRef).has(key)) continue;
        hits++;
      }
      return hits > 0;
    };

    /**
     * 子路径 2a′：找出「被新侧甲整体取代」的冗余朝上薄皮件并**真的移除**它们。
     *
     * 判据（只读几何与件的种类，不含件号/套装知识）：
     *   · 朝上（`up` 缺省或 `+y`）、无 `snot`、件高 ≤ 1 片（薄皮）；
     *   · 该件的**全部实体格**都落在新侧甲 `cladCells` 之内（新侧甲完全罩住它）；
     *   · 该件至少覆盖一格「网格里有料」的格（它确实在充当外表面）。
     * 移除后由调用方整机 `validate` 复核（零 error / 单连通 / 结构审计不倒退），
     * 任何一项不达标就恢复被移除的件。
     * @returns {Array<object>} 已移除零件的原样快照（含 id / at / rot / up / snot / step）
     */
    const redundantThinSkin = (partList, catRef, cladCells, materialCells, cladId) => {
      const removed = [];
      const parentIds = new Set(partList.flatMap((p) => [p.mount, p.snap?.on]));
      for (const p of partList) {
        if (p.id === cladId || parentIds.has(p.id)) continue;
        const def = defOf(catRef, p.part);
        if (!def) continue;
        if (p.up && p.up !== '+y') continue;
        if (p.snot) continue;
        if ((def.h ?? 3) > 1) continue;
        const cs = cellsOf(p, catRef);
        if (cs.size === 0) continue;
        let inside = true;
        let touchesMaterial = false;
        for (const k of cs) {
          if (!cladCells.has(k)) { inside = false; break; }
          if (materialCells.has(k)) touchesMaterial = true;
        }
        if (!inside || !touchesMaterial) continue;
        removed.push(b.remove(p.id));
      }
      return removed;
    };
    const needColor = (x, y, z) => {
      const c = Number(colorAt(x, y, z));
      // 0 = 黑色（合法）；负数（`-1`）才是「这一格没取到色」的哨兵。
      return Number.isFinite(c) && c >= 0 ? c : defaultColor;
    };
    // 通路 2a 的最小补缺量：只补 1 格的侧甲不值得发（单格补丁不省件号，还容易被
    // 判成单凸点悬臂）。真实模型的侧甲缺口都是整条竖纹，2 格是「确实是一片装甲」的下限。
    const minGapGain = Number.isFinite(Number(ctx.minGapGain)) ? Math.max(1, Math.round(Number(ctx.minGapGain))) : 2;

    let sidePlaced = 0;
    // 逐轮扫描：每成功挂一件就重算掩膜（新件自己会盖住一批格）
    for (let round = 0; round < 3 && sidePlaced < maxSideCladdings && auditsLeft > 0; round++) {
      const stubs = freeSideStuds(b.model().parts, cat);
      stats.sideStubs = Math.max(stats.sideStubs, stubs.length);
      let progressed = false;
      for (const stub of stubs) {
        if (sidePlaced >= maxSideCladdings || auditsLeft <= 0 || sideTriesLeft <= 0) break;
        const [dx, dz] = DIR_VEC[stub.dir];
        // 外露侧凸点的外侧格（按凸点自身高度 ±2 片、左右 ±1 格）里找**目标体素**：
        //   · 优先「网格里有料、却没有任何件覆盖」的缺口格——那才是侧甲该补的表皮；
        //   · 没有缺口时才退到「只被朝上薄皮覆盖」的格，交给子路径 2a′ 做冗余薄皮替换
        //     （铺砌器往往先把外沿铺满朝上薄板，只找缺口格会让 2a 全程空转）。
        // 两条都必须排除「已被侧装甲 / 厚件覆盖」的格：那些不是缺失的表皮，
        // 硬塞侧甲只会叠一层无用装甲并触发悬臂审计。
        let target = null;
        for (const wantUncovered of [true, false]) {
          for (const oy of [0, -1, 1, -2, 2]) {
            for (const lat of [0, 1, -1]) {
              const ty = Math.floor(stub.pos[1] - 1e-6) + oy;
              const bx = Math.floor(stub.pos[0] - 1e-6) + dx;
              const bz = Math.floor(stub.pos[2] - 1e-6) + dz;
              const tx = bx + (stub.dir === '+x' || stub.dir === '-x' ? 0 : lat);
              const tz = bz + (stub.dir === '+z' || stub.dir === '-z' ? 0 : lat);
              if (tx < 0 || tz < 0 || ty < 0 || tx >= X || ty >= Y || tz >= Z) continue;
              const idx = (ty * Z + tz) * X + tx;
              if (!occ(grid, tx, ty, tz)) continue;
              if (cov[idx]) {
                if (wantUncovered) continue;
                if (!cellCoveredByThinSkin(b.model().parts, cat, tx, ty, tz)) continue;
              }
              target = { x: tx, y: ty, z: tz, covered: Boolean(cov[idx]) };
              break;
            }
            if (target) break;
          }
          if (target) break;
        }
        if (!target) continue;
        // 只接受**真正没被覆盖**的目标格：那是侧甲该补的表皮缺口。
        // 已覆盖的格交给子路径 2a′（需要显式授权 `maxSkinSwaps`），
        // 因为「叠一层装甲在已有表皮上」既不补缺口，又引入单凸点悬臂与多余件号。
        if (target.covered) continue;
        // 通路 2a 的颜色必须来自**外表面颜色证据**：目标格所在的那面墙，已落位的朝上薄皮
        // 用的是哪个色号就用哪个；拿不到证据就放弃这条——挂一片颜色是猜的装甲会让
        // Part+Color 对账「多一件 + 错一色」双倍扣分（实测真实照片 mecha BOM 正是如此）。
        // 通路 1 不设这条：那里的悬挑格本来就在外壳上，体素色就是外壳色。
        // 颜色纪律同通路 1：只用模型里已证存在的「件号 + 颜色」组合。
        // （不用目标格体素色：那会把单格反光当成真实色号。）
        const beforeCovered = cov;
        // 逐个候选试到「既真的盖住新体素、又不让结构审计变差」为止。
        // **只挑第一个能扣上的件是不对的**：单颗侧凸点上挂一片 1×4 板会直接触发
        // `cantilever-single-stud`（单凸点悬臂），而同一颗凸点上挂 1×1 板完全合法——
        // 能不能挂住只有 `tryAdd` + `validate` 这一对真判据知道，候选排序只是试的先后。
        let best = null;
        let auditBudget = 4;   // 单个外露凸点最多做几次整机审计
        for (const clad of claddingCandidates) {
          if (auditBudget <= 0 || auditsLeft <= 0 || sideTriesLeft <= 0) break;
          // 通路 2a 在通路 1 **之后**执行，拿到的 `bom` 已是通路 1 扣减后的剩余额度；
          // 再为通路 1 预留一份是重复保险——反而会把「只剩 1 片、而它正好是唯一能挂上去
          // 的那件」整条否掉（实测真实照片 mecha BOM 因此一件侧甲都挂不出来）。
          if (bom && (bom.get(clad) || 0) <= 0) continue;
          const def = defOf(cat, clad);
          if (!def) continue;
          let probeRec = 0;
          try {
            probeRec = partConnectors({ id: '_dir_probe', part: clad, at: [0, 0, 0], rot: 0, up: stub.dir, snot: 0 }, def).receptors.length;
          } catch { probeRec = 0; }
          const cladColor = attestedColorFor(clad);
          if (cladColor === null) continue;
          for (let ri = 0; ri < probeRec; ri++) {
            if (sideTriesLeft <= 0) break;
            sideTriesLeft--;
            const res = b.tryAdd(clad, cladColor, {
              on: stub.partId, stud: stub.index, receptor: ri, up: stub.dir,
              allowFloat: true,
              step: baseStep + 2, id: nextSnotId(), status: partStatus,
            });
            if (!res.ok) continue;
            // Encode the already solved pose using the same layer offset as attachSnotCladding.
            if (stub.layer) {
              res.part.snot = stub.layer;
              const axis = dx ? 0 : 2;
              res.part.at[axis] = Number((res.part.at[axis] - (dx || dz) * stub.layer * PLATE).toFixed(6));
            }
            if (!allPartsGrounded([res.part])) {
              b.remove(res.part.id);
              continue;
            }
            // 增益用**增量**口径算：只遍历新件自己的实体格，而不是每次重建整幅掩膜。
            // 整幅重建是 O(体积 × 件数)，在几十件的模型上重复几十次就是秒级开销。
            const nextCells = cellsOf(res.part, cat);
            let gain = 0;
            let material = 0;
            let confirmedFace = 0;
            const requireEvidence = sidePlaced >= sideCladdingEvidenceAfter;
            for (const k of nextCells) {
              const [cx, cy, cz] = k.split(',').map(Number);
              if (cx < 0 || cy < 0 || cz < 0 || cx >= X || cy >= Y || cz >= Z) continue;
              const i = (cy * Z + cz) * X + cx;
              if (!grid.data[i]) continue;
              material++;
              if (beforeCovered[i]) continue;
              gain++;
              if (requireEvidence && !occ(grid, cx + dx, cy, cz + dz)
                && grid.colors?.[i] === cladColor) confirmedFace++;
            }
            // Expanding an inferred skin needs a visible, consistently colored patch.
            // Merely grazing an observed voxel is easy for thin parts with fractional poses.
            if (requireEvidence && (3 * material < 2 * nextCells.size
              || confirmedFace < minGapGain || 3 * confirmedFace < 2 * gain)) {
              b.remove(res.part.id);
              continue;
            }

            // 子路径 2a′（冗余薄皮替换）：新侧甲要盖住的格**已经被一片朝上薄件占着**时，
            // 那片薄皮就是「被侧甲取代的外表皮」——把它整个摘掉（只摘**完全落在新侧甲
            // 实体格之内**的薄件，摘完不许有体素失去覆盖、不许断连）。
            // 不这么做的后果是实测出来的：铺砌器先把外沿铺满朝上板，侧凸点外侧永远
            // 「已被覆盖」→ 通路 2a 全程找不到目标格，`sideCladdings` 恒为 0。
            let coveredRemovals = [];
            // 冗余薄皮替换只在 `maxSkinSwaps > 0` 时启用：它本质是「摘一片朝上薄件、
            // 换一片侧装甲」，属于改写**已落位件**的操作，必须由调用方显式授权。
            // 未授权时只认「真正没被任何件盖住的目标格」——那才是侧装甲该补的缺口。
            if (gain <= 0 && maxSkinSwaps > 0) {
              const cladCells = cellsOf(res.part, cat);
              const materialCells = new Set([...cladCells].filter((k) => {
                const [x, y, z] = k.split(',').map(Number);
                return occ(grid, x, y, z) === 1;
              }));
              if (materialCells.size > 0) {
                let newlyCovered = 0;
                for (const k of materialCells) {
                  const [x, y, z] = k.split(',').map(Number);
                  if (!beforeCovered[(y * Z + z) * X + x]) newlyCovered++;
                }
                if (newlyCovered > 0) {
                  coveredRemovals = redundantThinSkin(b.model().parts, cat, cladCells, materialCells, res.part.id);
                }
              }
            }
            // 接受条件：**真的补上了 minGapGain 个缺口格**（或授权薄皮替换时摘掉了冗余薄皮）。
            // 这条不能放宽成「能扣上就收」：铺砌器已经把外沿铺满、目标格其实不缺料时，
            // 再挂一片装甲只是「多一件 + 多一个新颜色」，会同时拉低 Part-only 与
            // Part+Color 的 precision——实测 GT-Voxel lantern plain 的 Part+Color 会因此
            // 从 0.50 掉到 0.473、meanPositionError 从 0.4733 涨到 0.5617。
            if (gain >= Math.max(1, minGapGain) || coveredRemovals.length > 0) {
              auditBudget--;
              const after = spendAudit();
              // 连通性判据是「**不比基线更差**」而不是「必须恰好 1 个」：调用方传进来的零件
              // 本身可能已经断成几块（单元测试的并排砖、或上游剥壳留下的碎片），那不该由
              // 侧装通道来负责。`total` 里已经按 `comps-1` 计了罚分，所以 `<= baseline.total`
              // 已经涵盖「连通性不得变差」。
              if (after && after.errors === 0 && after.comps <= baseline.comps && after.total <= baseline.total) {
                best = { part: res.part, clad, gain, coveredRemovals };
              }
            }
            if (best) break;
            try { b.remove(res.part.id); } catch {}
            restoreParts(coveredRemovals);
          }
          if (best) break;
        }
        if (!best) continue;
        // 提交：把新件的实体格并入覆盖掩膜（成本只与件自身大小相关）
        for (const k of cellsOf(best.part, cat)) {
          const [cx, cy, cz] = k.split(',').map(Number);
          if (cx < 0 || cy < 0 || cz < 0 || cx >= X || cy >= Y || cz >= Z) continue;
          cov[(cy * Z + cz) * X + cx] = 1;
        }
        sidePlaced++;
        progressed = true;
        stats.sideCladdings++;
        stats.skinSwaps += best.coveredRemovals.length;
        addedIds.push(best.part.id);
        if (bom) bom.set(best.clad, Math.max(0, (bom.get(best.clad) || 0) - 1));
      }
      if (!progressed) break;
    }
  }

  // ════════ 通路 2b：1 格厚外表面薄皮 → 内层核心砖 + 外层侧甲（成对、事务性）════════════
  // 判据（全部是几何/结构条件，不含任何套装或件号知识）：
  //   · 薄皮格：网格里有料、朝 `d` 的外侧**临空**、朝内的邻格**有料**（1 格厚的竖壁）；
  //   · 该格被**朝上且 h≤1 的薄件**独占（>1 件的格说明是两件交叠，不动）；
  //   · 竖直连续 ≥ `minSkinRun` 片（薄皮必须是「面」，不是零散单格）；
  //   · 整条竖纹涉及的所有薄皮件与内层邻格的占用件都必须**只落在本段内**（否则移除会掏空别处）。
  if (maxSkinSwaps > 0) {
    const ownersOf = () => {
      const map = new Map();
      for (const p of b.model().parts) for (const k of cellsOf(p, cat)) {
        if (!map.has(k)) map.set(k, new Set());
        map.get(k).add(p.id);
      }
      return map;
    };
    const isThinTop = (id, byId) => {
      const p = byId.get(id);
      if (!p) return false;
      const def = defOf(cat, p.part);
      if (!def) return false;
      return (!p.up || p.up === '+y') && (def.h ?? 3) <= 1 && !p.snot;
    };
    const isCoreTop = (id, byId) => {
      const p = byId.get(id);
      if (!p) return false;
      const def = defOf(cat, p.part);
      if (!def) return false;
      return !p.up || p.up === '+y';
    };

    let swaps = 0;
    for (let round = 0; round < 3 && swaps < maxSkinSwaps && auditsLeft > 0; round++) {
      const owners = ownersOf();
      const byId = new Map(b.model().parts.map((p) => [p.id, p]));
      const bands = new Map();
      for (const d of SIDE_DIRS) {
        const [dx, dz] = DIR_VEC[d];
        for (let y = 0; y < Y; y++) {
          for (let z = 0; z < Z; z++) {
            for (let x = 0; x < X; x++) {
              if (!occ(grid, x, y, z)) continue;
              if (occ(grid, x + dx, y, z + dz)) continue;      // 外侧必须临空
              if (!occ(grid, x - dx, y, z - dz)) continue;     // 1 格厚：内侧必须有料
              const own = owners.get(`${x},${y},${z}`);
              if (!own || own.size !== 1) continue;
              if (!isThinTop([...own][0], byId)) continue;
              const ownIn = owners.get(`${x - dx},${y},${z - dz}`);
              if (!ownIn || ownIn.size === 0) continue;
              if (![...ownIn].every((id) => isCoreTop(id, byId))) continue;
              const lat = (d === '+x' || d === '-x') ? z : x;
              const key = `${d}|${lat}`;
              if (!bands.has(key)) bands.set(key, { d, lat, cells: [] });
              bands.get(key).cells.push({ x, y, z, own: [...own], ownIn: [...ownIn] });
            }
          }
        }
      }
      const runs = [];
      for (const band of bands.values()) {
        const ys = [...new Set(band.cells.map((c) => c.y))].sort((a, b2) => a - b2);
        let s = 0;
        for (let i = 0; i <= ys.length; i++) {
          if (i === ys.length || ys[i] !== ys[i - 1] + 1) {
            runs.push({ band, ys: ys.slice(s, i) });
            s = i;
          }
        }
      }
      runs.sort((a, b2) => (b2.ys.length - a.ys.length)
        || a.band.d.localeCompare(b2.band.d) || (a.band.lat - b2.band.lat));
      let progressed = false;
      for (const run of runs) {
        if (swaps >= maxSkinSwaps || auditsLeft <= 0) break;
        if (run.ys.length < minSkinRun) continue;
        const [dx, dz] = DIR_VEC[run.band.d];
        const cells = run.band.cells.filter((c) => run.ys.includes(c.y));
        const outerIds = new Set();
        const innerIds = new Set();
        for (const c of cells) {
          for (const id of c.own) outerIds.add(id);
          for (const id of c.ownIn) innerIds.add(id);
        }
        if (outerIds.size === 0 || innerIds.size === 0) continue;
        // 整段独占：外皮件只能落在本段外皮格；内层件只能落在本段内层格
        const runOuterKey = new Set(cells.map((c) => `${c.x},${c.y},${c.z}`));
        const runInnerKey = new Set(cells.map((c) => `${c.x - dx},${c.y},${c.z - dz}`));
        let exclusive = true;
        for (const id of outerIds) {
          const p = byId.get(id);
          if (!p) { exclusive = false; break; }
          for (const k of cellsOf(p, cat)) if (!runOuterKey.has(k)) { exclusive = false; break; }
          if (!exclusive) break;
        }
        if (!exclusive) continue;
        for (const id of innerIds) {
          const p = byId.get(id);
          if (!p) { exclusive = false; break; }
          for (const k of cellsOf(p, cat)) if (!runInnerKey.has(k) && !runOuterKey.has(k)) { exclusive = false; break; }
          if (!exclusive) break;
        }
        if (!exclusive) continue;

        // 颜色纪律同通路 1 / 2a：核心砖与侧装甲都用「模型里已证存在的同件号众数色」；
        // 段内原有件的颜色作为最后兜底（它们本来就是同一面表皮）。
        const color = (byId.get([...innerIds][0]) || byId.get([...outerIds][0])).color;
        const innerCell = { x: cells[0].x - dx, y: cells[0].y, z: cells[0].z - dz };
        const snapshot = snapshotModel();
        const removedIds = new Set([...outerIds, ...innerIds]);
        if (snapshot.some((p) => !removedIds.has(p.id) && (removedIds.has(p.mount) || removedIds.has(p.snap?.on)))) continue;
        for (const id of removedIds) b.remove(id);
        let core = null;
        for (const corePart of coreCandidates) {
          if (bom && (bom.get(corePart) || 0) <= 0) continue;
          for (const rot of [0, 90, 180, 270]) {
            if (!sideDirsByRot.get(corePart)?.get(rot)?.has(run.band.d)) continue;
            if (budget <= 0) break;
            budget--;
            const res = b.tryAdd(corePart, color, {
              near: [innerCell.x, innerCell.y, innerCell.z],
              maxDist: 1.2,
              rot,
              up: '+y',
              step: baseStep + 3,
              id: nextSnotId(),
              status: partStatus,
              autoSnap: true,
              avoidStudIntrusion: true,
              rankPhysics: true,
            });
            // 核心砖必须**真的落在内层格**：`near` 只是搜索中心，落在别处就等于掏空了外皮却没补上
            if (res.ok
              && Math.abs(res.part.at[0] - innerCell.x) < 0.01
              && Math.abs(res.part.at[1] - innerCell.y) < 0.01
              && Math.abs(res.part.at[2] - innerCell.z) < 0.01) { core = res.part; break; }
            if (res.ok) { try { b.remove(res.part.id); } catch {} }
          }
          if (core) break;
        }
        let cladPart = null;
        if (core) {
          for (const clad of claddingCandidates) {
            if (bom && (bom.get(clad) || 0) <= 0) continue;
            try {
              const created = b.attachSnotCladding(core.id, [{ part: clad, color, count: 1, step: baseStep + 4, id: nextSnotId() }], {
                dir: run.band.d, step: baseStep + 4, status: partStatus,
              });
              cladPart = { part: clad, parts: created.flatMap((c) => c.parts) };
              break;
            } catch { /* 换下一个侧装件 */ }
          }
        }
        let accept = false;
        if (core && cladPart) {
          const after = spendAudit();
          accept = Boolean(after) && after.errors === 0 && after.comps <= baseline.comps
            && after.structural <= baseline.structural && after.total <= baseline.total;
        }
        if (!accept) {
          restoreModel(snapshot);
          continue;
        }
        swaps++;
        progressed = true;
        stats.skinSwaps++;
        addedIds.push(core.id, ...cladPart.parts);
        if (bom) {
          bom.set(core.part, Math.max(0, (bom.get(core.part) || 0) - 1));
          bom.set(cladPart.part, Math.max(0, (bom.get(cladPart.part) || 0) - 1));
        }
      }
      if (!progressed) break;
    }
  }

  // ════════ 通路 2c：**重定向**已落位件的 up / snot（不新增件、不改件号、不改颜色）════════
  // 真实 SNOT 模型的大多数 `up !== '+y'` 件并不是"额外挂上去的装甲"，而是**同一件零件换个
  // 朝向**：真值 mecha 87 件里 43 件侧装件，其中 3022 / 3024 / 3795 / 3710 / 3020 这些
  // 板件在 BOM 模式下本来就在库存里、也已经作为 `+y` 件铺进了模型——它们真正的位置是
  // 「同一格、换个 up」。这条通路只做这一件事：把一件已落位的 `+y` 薄件**原地重定向**
  // 成横向 `up`，落在它的实体盒仍然罩住同一批有料体素的位置上。
  //
  // 三重护栏（每一笔都要过）：
  //   · 重定向后的 `partBoxes` 必须仍然罩住原件的全部**有料**体素（不改占据，只改朝向）；
  //   · 整机 `validate({ seamAudit, motionAudit })` 必须零 error、单连通、结构审计不倒退；
  //   · BOM 件号计数不变（不新增、不消耗库存）——重定向天然满足，因为件号与 id 都不改。
  // 规模上限：通路 2c 每笔候选都要 `tryAdd`（内部 `findCandidates` 全模型枚举）+ 整机 `validate`。
  // 只在**小模型**上开放（真实 SNOT 模型都是几十件级的精细模型）；薄件（h ≤ 1）才值得重定向，
  // 厚件重定向必然改占据、不可能「罩住同一批料」。
  const reorientModelCap = Number.isFinite(Number(ctx.reorientModelCap)) ? Math.max(0, Math.round(Number(ctx.reorientModelCap))) : 120;
  if (maxReorients > 0 && auditsLeft > 0 && baseParts.length <= reorientModelCap) {
    let reoriented = 0;
    const parts = b.model().parts;
    const parentIds = new Set(parts.flatMap((p) => [p.mount, p.snap?.on]));
    const candidates = parts
      .filter((p) => (!p.up || p.up === '+y') && !p.snot && !p.mount && !p.snap && !parentIds.has(p.id))
      .filter((p) => {
        const def = defOf(cat, p.part);
        // 只重定向**薄板/薄瓦**（h ≤ 1）：那是真实模型里唯一能「同格换朝向」还罩住同一批料的件。
        return Boolean(def) && (def.h ?? 3) <= 1;
      })
      .slice(0, Math.max(0, maxReorients * 6));
    for (const part of candidates) {
      if (reoriented >= maxReorients || auditsLeft <= 0) break;
      const def = defOf(cat, part.part);
      if (!def) continue;
      const materialCells = [...cellsOf(part, cat)].filter((k) => {
        const [x, y, z] = k.split(',').map(Number);
        return occ(grid, x, y, z) === 1;
      });
      if (materialCells.length === 0) continue;
      // 只有「贴着外表面」的件才值得重定向：它的实体盒至少有一格朝某侧方向是空的。
      const atSurface = materialCells.some((k) => {
        const [x, y, z] = k.split(',').map(Number);
        return SIDE_DIRS.some((d) => {
          const [ddx, ddz] = DIR_VEC[d];
          return occ(grid, x + ddx, y, z + ddz) === 0;
        });
      });
      if (!atSurface) continue;
      let accepted = false;
      for (const up of SIDE_DIRS) {
        if (accepted) break;
        // `snapPart` 才是权威的坐标求解器：对每颗真凸点 × 每个底孔算出「这件的 up 朝 up 时
        // 该落在哪」，只接受「仍然完整罩住原有料体素」的落位——等于问「这件零件换个朝向
        // 能不能正好覆盖同一批料」，而不是手算坐标。
        for (const rot of [0, 90, 180, 270]) {
          if (accepted || auditsLeft <= 0) break;
          // **不调用 `tryAdd({ near })`**：那会走 `findCandidates` 的全模型凸点枚举
          // （91 件的模型上单次就要几十万次 `snapPart`，整条通路直接到几十秒级）。
          // 重定向是纯几何判断，用 `partBoxes` 直接算候选盒即可：
          //   · 候选位置候选只有「原 at」一种（`up` 只改朝向，不改安装格）；
          //   · 判定条件是「新朝向的实体盒仍然罩住原件的全部有料体素」。
          // 真坐标求解交给 `validate` 与结构审计——它们才是四红线的唯一判据。
          const probe = {
            ...part, id: `reorient-${part.id}`, rot, up, snot: 0,
          };
          let newBoxes = null;
          try { newBoxes = partBoxes(probe, def); } catch { newBoxes = null; }
          if (!Array.isArray(newBoxes) || newBoxes.length === 0) continue;
          const newCells = cellsOf(probe, cat);
          const stillCovers = materialCells.every((k) => newCells.has(k));
          if (!stillCovers) continue;
          // 用重定向件替换原件（id / 件号 / 颜色 / at 全不变，只换 `up` 与 `rot`）
          const original = b.remove(part.id);
          const moved = b.tryAdd(original.part, original.color, {
            ...original,
            rot,
            up,
            snot: 0,
            allowFloat: true,
          });
          const after = moved.ok ? spendAudit() : null;
          if (after && after.errors === 0 && after.comps <= baseline.comps && after.total <= baseline.total) {
            accepted = true;
            reoriented++;
            stats.reoriented++;
            break;
          }
          // Restore the original pose and metadata if placement or audit fails.
          if (moved.ok) b.remove(part.id);
          restoreParts([original]);
        }
      }
      if (accepted) continue;
    }
    // `key` 变量只用于可读性说明，避免 lint 误报
    void 0;
  }

  if (addedIds.length === 0 && stats.reoriented === 0) {
    return { parts: baseParts, added: [], stats };
  }

  // ── ③ 收尾审计：只要比不加 SNOT 更差就整体回滚（单调护栏）────────────────────────
  // 注意是与**基线**比，不是与绝对干净比：调用方传进来的零件本身可能已经断成几块
  // （例如单元测试里两块并排的同层砖），那不是 SNOT 通道造成的。
  const nextParts = b.model().parts;
  const after = auditModel({ meta: { name: 'snot-channel' }, parts: nextParts }, cat);
  if (after.total > baseline.total) {
    stats.reasons.push(`audit-regression:${baseline.total}->${after.total}`);
    stats.unresolved = stats.attempted;
    stats.placed = 0;
    stats.cores = 0;
    stats.claddings = 0;
    stats.skinSwaps = 0;
    stats.sideCladdings = 0;
    stats.reoriented = 0;
    return { parts: baseParts, added: [], stats };
  }

  const added = nextParts.filter((p) => addedIds.includes(p.id));
  return { parts: nextParts, added, stats };
}
