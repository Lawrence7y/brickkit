#!/usr/bin/env node
/**
 * 可达上界标定工具（Track B / Phase B2.1）。
 *
 * 契约见 `docs/superpowers/plans/2026-12-04-part-f1-auto-reconstruction.md` §2.10 与 §8 Task B2.1。
 *
 * 为什么需要它：Part F1 的绝对分数本身没有意义——一个 88 件真值、产出 244 件的模型拿到 0.19
 * 到底是「拟合器差」还是「几何体素里根本不含这些件」？把两者混为一谈，就会把工程师引向调配色、
 * 调评分这类无效劳动。本工具回答的是**同一份产出体素的天花板**：
 *
 *   · `reach`：真值件的**检索框**（`partBoxes` 并集的 AABB，自动处理 `up` 侧装朝向）在产出体素
 *     占据里被**完全覆盖**的件数。检索框完全覆盖 = 该件的位置与实体范围在几何上「够得着」。
 *   · `reachColor`：在 `reach` 之上，还要求覆盖该检索框的全部体素里**多数颜色**等于真值该件的颜色。
 *   · `R = reach / gtParts` → Part-only F1 上界 `2R / (1+R)`（precision=1 的完美子集假设）。
 *   · `Rc = reachColor / gtParts` → Part+Color F1 上界 `2Rc / (1+Rc)`。
 *   · `reachColorSurface` / `partColorSurfaceMax`：**旁挂诊断**，颜色多数票只统计「落在占据体
 *     外表面」的覆盖框体素（6 邻域至少一格为空；`y=0` 底面的 −y 方向不计，那是接地阴影面），
 *     该件完全埋在内部无外露格时回退该件全部体素。它回答「按件从外表面取色 vs 按整实体体积取色
 *     的上界差多少」——`resolvePlacementColor` 目前做的是后者（见 TEST_READY §5）。
 *     它**不参与**门禁，也绝不改变 `reachColor` / `partColorMax` 的语义和数值（门禁的仍是体积口径）。
 *   · 连接 F1 上界 `2·induced / (induced + gtEdges)`：`induced` 是真值连接图里**两端都已被 reach
 *     覆盖**的边数。边集口径与 `tools/eval-gt.mjs` 的 `extractConnectionGraphs` **同源**（直接复用
 *     该函数），绝不另写一套——两套口径的 F1 永远对不上账。
 *
 * ## 两侧体素口径为什么**不对称**（这是本工具最容易改错的一处）
 *
 *   · **真值侧用 AABB**（§2.10 原文「以真值件的实体 AABB 为检索框」）：检索框回答的是
 *     「这块空间有没有被产出物填上」，所以用最宽松的盒子。
 *   · **产出侧用实体盒并集**（`partBoxes` 逐盒展开，拱门/门框/D 形件的空腔不填）：产出物是**真实
 *     积木**，拱洞和门窗孔在实物上就是空的。若产出侧也用 AABB，会把门框的洞填成实心，凭空抬高中标率
 *     （cottage 的 `partColorMax` 会从 0.574 虚高到 0.600）。
 *
 * 两侧都用 AABB 时 §2.10 表的 Part-only 上界仍然一致（三份脚手架产物本身就是实心的），但颜色列会
 * 偏乐观。夹具里的数字以**本口径**为准，复算不出就先查这里，别改表。
 *
 * ## 自比（同一模型当占据体）为什么不一定等于 1
 *
 * AABB 检索框对**空心件**（门框 `60623`、楔形 `41769`）比它自己的实体更大：检索框里有空腔，而空腔
 * 在产出侧按实体口径是空的 → 自比也覆盖不到（cottage 76/77、mecha 82/87）。这不是缺陷，是口径的
 * 必然结果，测试用实心件模型来钉「自比 = 1」这条性质。
 *
 * 家族分层（`familyTier`）是**能力面**的分层，不是零件种类清单：
 *   `B1a = rect+slope+round`；`B1b = B1a+tile+ridge+door`；`B1c = B1b+jumper+clip`（barplate 并入 clip）；
 *   `B2 = 全目录（任何家族）`。
 * 检索只统计落在该层级家族内的真值件，分母仍是**全部**真值件数——这样「上界」才随能力面单调上升
 * （mecha：B1a 0.525 → B1c 0.682 → B2 0.792）。
 *
 * 平移搜索：§2.10 口径为 x/z 各 ±6 格、y ±8 片。产出体素与真值往往整体错开整数格（雕刻网格原点与
 * 真值件 `at` 不同源），所以必须搜平移；取 `reach` 最大者，并列时取 `reachColor` 更大者，再并列时取
 * 曼哈顿距离更小、字典序更小的平移——保证同一输入永远得到同一个 `shift`（夹具可复现）。
 *
 * 产物 `bench/fixtures/part-f1-ceilings.v1.json` 是门禁（`tools/part-f1-gate.mjs`）与
 * `eval-gt --ceilings` / `bench-model-tiers --ceilings` / `eval-dataset --part-f1` 的唯一真源。
 *
 * 用法：
 *   node tools/part-reach-ceiling.mjs --truth <truth.brick.json> --occupancy <produced.brick.json> \
 *        --tier B1a --model lantern --out bench/fixtures/part-f1-ceilings.v1.json [--pretty]
 *
 *   · `--occupancy` 省略或指向空模型 → `available:false`、上界记 0，**不得读成通过**。
 *   · 给了 `--out` 且文件已存在 → 按 `models[<model>]` 键**合并**（三次写入同一夹具）。
 *   · `--source <tag>`（可选）：写入条目的 `provenance.source`，用来区分**真实实拍重建产物**与
 *     `synthetic-control`（由真值模型无头渲染的控制图）。它是**诚实性标注**，不是分数：任何取值都
 *     不会改变 reach / 上界算法，只影响读者是否被告知「这份占据体来自合成图而非实拍」。缺省时条目
 *     不写 `provenance`（历史三条条目逐字不变）。
 *   · `--provenance-note "<text>"`（可选）：`provenance.note`，给 `--source` 补一句中文说明。
 *   · `--synthetic-control`（可选，等价 `--source synthetic-control` 的显式短旗标）。
 *   · `--reproduce "<cmd>"`（可选，可重复）：追加一条复现命令到夹具顶层 `reproduce[]`，并按字符串去重。
 *     缺省时 `reproduce` 与历史逐字相同——这条旗标只解决「新模型的上界怎么复算」不能只有口头说明的问题。
 *   · `--check-fixture <path>`（可选，**只校验不写入**）：按 `validateCeilingFixture` 的契约检查一份既有
 *     夹具并打印 JSON 结论，通过 exit 0、不通过 exit 1。它把「上界数字从哪来、还能不能复算出来」
 *     从口头约定变成可执行门禁：
 *       – 每个条目的 `truth` 必须在磁盘上存在（真值缺失就无从复算）；
 *       – `reproduce[]` 每条都必须是非空、可照抄的 `node …` 命令；
 *       – 每个条目必须有明确的 `occupancyStatus`：`present`（产物随仓库分发，缺失即错误）或
 *         `regenerable-from-reproduce`（产物落在被 `.gitignore` 忽略的中间目录，缺失允许，但必须
 *         有一条复现命令涉及它的目录）。缺字段时按「产物路径是否落在被忽略目录」唯一推导，
 *         历史三条条目因此不必改动就能被检查。
 *       – `occupancy` 在磁盘上存在时，重算 `computeReachCeiling` 必须与记录的数字逐字段一致
 *         （改算法就要重跑夹具，不许只改表）。
 *       – 任何复现命令若引用了本条目占据体的文件名，就必须引用**完全相同的路径**，防止
 *         「夹具记 A 路径、复现命令写 B 路径」这种读者无从分辨的漂移。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { partBoxes } from '../src/core/core.js';
import { extractConnectionGraphs, loadDefaultCatalog } from './eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PART_F1_CEILINGS_SCHEMA = 'brickkit-part-f1-ceilings/1';

/** §2.10 的搜索范围（x/z 格、y 片）。 */
export const DEFAULT_SEARCH = Object.freeze({ dx: 6, dy: 8, dz: 6 });

/**
 * 家族分层（能力面）。`B2` 为 `null` = 全目录、任何家族都算——写成显式清单会漏掉目录里
 * 尚未归类的 `kind`，而 B2 的定义就是「全家族」，漏掉就不叫全家族了。
 */
export const FAMILY_TIERS = Object.freeze({
  B1a: Object.freeze(['rect', 'slope', 'round']),
  B1b: Object.freeze(['rect', 'slope', 'round', 'tile', 'ridge', 'door']),
  B1c: Object.freeze(['rect', 'slope', 'round', 'tile', 'ridge', 'door', 'jumper', 'clip']),
  B2: null,
});

/**
 * 目录 `kind` → 能力面家族。barplate（带杆板）与 clip 同属「夹持/杆件」家族；
 * 其余未登记 kind 自成一族（B2 仍覆盖它）。
 */
export function familyOfDef(def) {
  const kind = String(def?.kind || '?');
  switch (kind) {
    case 'brick':
    case 'plate':
      return 'rect';
    case 'slope':
    case 'cslope':
    case 'islope':
      return 'slope';
    case 'round':
    case 'cone':
      return 'round';
    case 'ridge':
    case 'arch':
      return 'ridge';
    case 'barplate':
    case 'clip':
      return 'clip';
    case 'doorframe':
      return 'door';
    default:
      return kind;
  }
}

function tierFamilies(familyTier) {
  const key = String(familyTier || 'B2');
  if (!Object.prototype.hasOwnProperty.call(FAMILY_TIERS, key)) {
    throw new Error(`未知家族层级 "${familyTier}"：只接受 ${Object.keys(FAMILY_TIERS).join(' / ')}`);
  }
  return { tier: key, families: FAMILY_TIERS[key] };
}

// 体素键压成整数：key = ((y+OFF)*SPAN + (x+OFF))*SPAN + (z+OFF)。
// 线性可加，于是「平移 (dx,dy,dz)」等价于给键加一个常数 delta，搜索内层循环只有加法与一次 Set/Map 查询。
const SPAN = 1025;
const OFF = 512;
const cellKey = (x, y, z) => ((y + OFF) * SPAN + (x + OFF)) * SPAN + (z + OFF);
const shiftDelta = ({ dx, dy, dz }) => (dy * SPAN + dx) * SPAN + dz;
// 邻格键差（由 `cellKey` 的线性形式直接推导，省掉逐格解码）：Δx = SPAN、Δy = SPAN²、Δz = 1。
const DK_X = SPAN;
const DK_Y = SPAN * SPAN;
const DK_Z = 1;

/** `partBoxes` 的盒数组；无 `partBoxes` 的旧条目按 `size`/`h`/`rot` 兜底（与 eval-gt 的兜底同口径）。 */
function boxesOf(p, def) {
  if (!def) return null;
  if (def.occupies === false) return [];
  let boxes = null;
  try { boxes = partBoxes(p, def); } catch { boxes = null; }
  if (boxes && boxes.length) return boxes;
  const [sx, sz] = def.size || [1, 1];
  const rot = (((Number(p.rot) || 0) % 180) + 180) % 180;
  const w = rot === 0 ? sx : sz;
  const d = rot === 0 ? sz : sx;
  const h = def.h || 3;
  const at = p.at || [0, 0, 0];
  return [{ x0: at[0], x1: at[0] + w, y0: at[1], y1: at[1] + h, z0: at[2], z1: at[2] + d }];
}

/** 检索框：实体盒并集的 AABB（真值侧口径）。 */
function searchBox(p, def) {
  const boxes = boxesOf(p, def);
  if (!boxes) return null;
  if (!boxes.length) return [];
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const b of boxes) {
    x0 = Math.min(x0, b.x0); x1 = Math.max(x1, b.x1);
    y0 = Math.min(y0, b.y0); y1 = Math.max(y1, b.y1);
    z0 = Math.min(z0, b.z0); z1 = Math.max(z1, b.z1);
  }
  const keys = [];
  for (let y = Math.floor(y0); y < Math.ceil(y1); y += 1) {
    for (let x = Math.floor(x0); x < Math.ceil(x1); x += 1) {
      for (let z = Math.floor(z0); z < Math.ceil(z1); z += 1) keys.push(cellKey(x, y, z));
    }
  }
  return keys;
}

/** 实体积（产出侧口径）：`partBoxes` 逐盒展开，空心件（拱门/门框/座舱槽）的腔体留空。 */
function solidKeys(p, def) {
  const boxes = boxesOf(p, def);
  if (!boxes) return null;
  if (!boxes.length) return [];
  const set = new Set();
  for (const b of boxes) {
    for (let y = Math.floor(b.y0); y < Math.ceil(b.y1); y += 1) {
      for (let x = Math.floor(b.x0); x < Math.ceil(b.x1); x += 1) {
        for (let z = Math.floor(b.z0); z < Math.ceil(b.z1); z += 1) set.add(cellKey(x, y, z));
      }
    }
  }
  return [...set];
}

/**
 * 产出模型的体素占据（含颜色）：逐件按实体积写入，后写覆盖先写（`parts[]` 顺序即建模顺序，
 * 与 `builder` 的落盘顺序一致，因此可复现）。
 */
function occupancyVoxels(model, cat) {
  const cells = new Map();
  const parts = Array.isArray(model?.parts) ? model.parts : [];
  for (const p of parts) {
    const keys = solidKeys(p, cat.parts?.[p.part]);
    if (!keys) continue;
    const color = Number.isFinite(p.color) ? p.color : null;
    for (const k of keys) cells.set(k, color);
  }
  return cells;
}

function buildShiftList({ dx, dy, dz }) {
  const out = [];
  for (let sx = -dx; sx <= dx; sx += 1) {
    for (let sy = -dy; sy <= dy; sy += 1) {
      for (let sz = -dz; sz <= dz; sz += 1) {
        out.push({
          dx: sx,
          dy: sy,
          dz: sz,
          delta: shiftDelta({ dx: sx, dy: sy, dz: sz }),
          manhattan: Math.abs(sx) + Math.abs(sy) + Math.abs(sz),
        });
      }
    }
  }
  return out;
}

/**
 * 覆盖框内体素的多数颜色。同票时取**先遇到的那个颜色**（覆盖框的格序固定：先 y、再 x、再 z），
 * 因此结果纯确定性、可复现。`reachColor` 的唯一判据——两处各写一遍必然漂移。
 *
 * 同票规则刻意不选「色号小的赢」：那会让上界随色号数值大小波动（同一份几何、换个配色就变上界），
 * 与「上界只反映几何可达性」的口径冲突。先到先得与几何无关，只与扫描顺序有关。
 */
function majorityColor(keys, occ, delta) {
  const counts = new Map();
  for (let k = 0; k < keys.length; k += 1) {
    const c = occ.get(keys[k] + delta);
    if (c === null || c === undefined) continue;
    counts.set(c, (counts.get(c) || 0) + 1);
  }
  let top = null;
  let topN = 0;
  for (const [c, n] of counts) if (n > topN) { topN = n; top = c; }
  return top;
}

const coversAll = (keys, occ, delta) => keys.every((k) => occ.has(k + delta));

/**
 * 体素是否位于占据体的**外表面**：6 邻域至少一格为空。
 *
 * `y === 0` 的 −y 方向**不计**：那是模型接地的那一面（实物照片里永远看不到、只会是阴影），
 * 而 `occ` 里 y=−1 本来就永远是空的，若把它算成「外露」，整个底面会自动全变外表面。
 * 这一条不是优化，是口径本身：本字段回答的是「从外面能看到的表面取色」。
 */
function isSurfaceCell(k, occ) {
  if (!occ.has(k - DK_Z) || !occ.has(k + DK_Z)) return true;
  if (!occ.has(k - DK_X) || !occ.has(k + DK_X)) return true;
  if (!occ.has(k + DK_Y)) return true;
  const y = Math.floor(k / DK_Y) - OFF;
  if (y !== 0 && !occ.has(k - DK_Y)) return true;
  return false;
}

/**
 * 占据体的外表面体素集。
 *
 * 按「平移不变」构造一次：体素 `k` 在占据体里是否外露，与整份产出物平移多少格无关
 * （邻格是否为空只取决于相对关系），所以表面集只需算一次，之后任意 `shift` 只用一个平移差
 * 去 `has` 即可——不必在每个候选平移的内层循环里重算 6 邻域。
 */
function surfaceCells(occ) {
  const out = new Set();
  for (const k of occ.keys()) if (isSurfaceCell(k, occ)) out.add(k);
  return out;
}

/**
 * **仅用外露表面体素**的多数颜色（`reachColorSurface` 的唯一判据）。
 *
 * 与 `majorityColor` 的差别只有参与计票的格：这里的候选格必须先落在占据体的外表面上。
 * 若该件的覆盖框里**一个外露格都没有**（整件埋在产出实体内部），回退到该件全部体素——
 * 否则「完全埋在里面」会被读成「颜色对不上」，反而把上界低估成 0。
 * 同票规则与 `majorityColor` 逐字一致（扫描序先到者胜），因此结果同样确定性、可复现。
 */
function majorityColorSurface(keys, occ, surfaceSet, delta) {
  const onSurface = [];
  for (let i = 0; i < keys.length; i += 1) if (surfaceSet.has(keys[i] + delta)) onSurface.push(keys[i]);
  return majorityColor(onSurface.length ? onSurface : keys, occ, delta);
}

/** 整体平移搜索：先取 reach 最大，再取 reachColor 最大，再取位移最小（保证确定性）。 */
function bestCoverage(truthParts, boxesByPart, occ, shifts) {
  let best = null;
  for (const s of shifts) {
    const covered = [];
    for (let i = 0; i < truthParts.length; i += 1) {
      const keys = boxesByPart[i];
      if (!keys) continue;
      if (coversAll(keys, occ, s.delta)) covered.push(i);
    }
    if (best && covered.length < best.covered.length) continue;
    const colorMatched = covered.filter((i) => majorityColor(boxesByPart[i], occ, s.delta) === truthParts[i].color);
    const better = !best
      || covered.length > best.covered.length
      || (covered.length === best.covered.length && colorMatched.length > best.colorMatched.length)
      || (covered.length === best.covered.length && colorMatched.length === best.colorMatched.length
        && (s.manhattan < best.shift.manhattan
          || (s.manhattan === best.shift.manhattan && (s.dx < best.shift.dx
            || (s.dx === best.shift.dx && (s.dy < best.shift.dy
              || (s.dy === best.shift.dy && s.dz < best.shift.dz)))))));
    if (better) best = { covered, colorMatched, shift: s };
  }
  return best || { covered: [], colorMatched: [], shift: { dx: 0, dy: 0, dz: 0 } };
}

const round3 = (v) => Math.round(v * 1000) / 1000;
const f1FromRatio = (r) => (r > 0 ? round3((2 * r) / (1 + r)) : 0);

function toRel(p) {
  const abs = path.resolve(p);
  const rel = path.relative(ROOT, abs);
  return (rel && !rel.startsWith('..') ? rel : abs).split(path.sep).join('/');
}

/**
 * 计算一份「真值 × 产出占据」的可达上界。
 *
 * @param {object} [opts]
 * @param {string|null} [opts.truthPath]       真值 `.brick.json` 路径（与 `truthModel` 二选一）
 * @param {string|null} [opts.occupancyPath]   产出 `.brick.json` 路径（与 `occupancyModel` 二选一；可为 null）
 * @param {object|null} [opts.truthModel]      直接给真值模型对象（测试用，免落盘）
 * @param {object|null} [opts.occupancyModel]  直接给产出模型对象（同上）
 * @param {string} [opts.familyTier]           `B1a|B1b|B1c|B2`，默认 `B2`
 * @param {object} [opts.catalog]              合并目录（缺省读仓库目录）
 * @param {{dx:number,dy:number,dz:number}} [opts.search] 平移搜索范围
 * @param {string|null} [opts.source]          **诚实性标注**（可选）：`synthetic-control` 表示占据体来自
 *   真值模型的合成控制图而非真实实拍。它只被原样回包到 `provenance.source`，**绝不参与任何上界计算**。
 * @param {string|null} [opts.provenanceNote]  `provenance.note` 补充说明（仅在给了 `source` 时生效）
 * @returns {object} `{ available, gtParts, reach, reachColor, reachColorSurface, partOnlyMax, partColorMax,
 *   partColorSurfaceMax, connMax, ... }`
 */
export function computeReachCeiling({
  truthPath = null,
  occupancyPath = null,
  truthModel = null,
  occupancyModel = null,
  familyTier = 'B2',
  catalog = null,
  search = DEFAULT_SEARCH,
  source = null,
  provenanceNote = null,
} = {}) {
  const { tier, families } = tierFamilies(familyTier);
  const cat = catalog || loadDefaultCatalog();
  const readJSON = (p) => JSON.parse(fs.readFileSync(path.resolve(p), 'utf8'));
  const truth = truthModel || (truthPath ? readJSON(truthPath) : null);
  const produced = occupancyModel || (occupancyPath ? readJSON(occupancyPath) : null);
  const truthParts = Array.isArray(truth?.parts) ? truth.parts : [];
  if (!truthParts.length) throw new Error('可达上界：真值模型缺失或 parts 为空，无法标定');

  const occ = occupancyVoxels(produced, cat);
  const available = occ.size > 0;
  const boxesByPart = truthParts.map((p) => searchBox(p, cat.parts?.[p.part]));
  const covered = available
    ? bestCoverage(truthParts, boxesByPart, occ, buildShiftList(search))
    : { covered: [], colorMatched: [], shift: { dx: 0, dy: 0, dz: 0 } };

  // 旁挂诊断：同一份产出体素，但颜色多数票只统计「外露表面」体素（y=0 底面不计外露）。
  // 刻意放在 `bestCoverage` **之后**、且只用选中的平移重算一次：平移的选取规则（reach → reachColor
  // → 位移最小）里不含表面票，所以 `reach` / `reachColor` / `shift` 的数值与改动前逐位相同。
  const surfaceSet = available ? surfaceCells(occ) : new Set();
  const coveredSurface = available
    ? covered.covered.filter((i) => majorityColorSurface(boxesByPart[i], occ, surfaceSet, covered.shift.delta) === truthParts[i].color)
    : [];

  // 层级过滤只作用于分子；分母永远是全部真值件（否则「上界」会随层级缩水，失去可比性）。
  const inTier = (p) => families === null || families.includes(familyOfDef(cat.parts?.[p.part]));
  const reachedTier = new Set(covered.covered.filter((i) => inTier(truthParts[i])).map((i) => truthParts[i].id));
  const reachedTierColor = new Set(covered.colorMatched.filter((i) => inTier(truthParts[i])).map((i) => truthParts[i].id));
  const reachedTierColorSurface = new Set(coveredSurface.filter((i) => inTier(truthParts[i])).map((i) => truthParts[i].id));
  const reach = reachedTier.size;
  const reachColor = reachedTierColor.size;
  const reachColorSurface = reachedTierColorSurface.size;

  const gtGraph = extractConnectionGraphs(truth, cat);
  const gtEdges = gtGraph.overallEdges.size;
  let inducedEdges = 0;
  for (const e of gtGraph.overallEdges) {
    const [a, b] = e.split('|');
    if (reachedTier.has(a) && reachedTier.has(b)) inducedEdges += 1;
  }

  const gtParts = truthParts.length;
  const R = reach / gtParts;
  const Rc = reachColor / gtParts;
  const Rcs = reachColorSurface / gtParts;
  const partOnlyMax = available ? f1FromRatio(R) : 0;
  const partColorMax = available ? f1FromRatio(Rc) : 0;
  const partColorSurfaceMax = available ? f1FromRatio(Rcs) : 0;
  const connMax = available && gtEdges > 0 ? round3((2 * inducedEdges) / (inducedEdges + gtEdges)) : 0;

  return {
    ok: true,
    available,
    tier,
    families,
    truthPath: truthPath ? toRel(truthPath) : null,
    occupancyPath: occupancyPath ? toRel(occupancyPath) : null,
    gtParts,
    reach,
    reachColor,
    // 旁挂诊断（**不参与门禁**，也绝不替代 `partColorMax`）：只统计外露表面体素的颜色多数票。
    // 它回答的是「如果按件只从外表面取色，同一份产出体素的颜色上界能高多少」，
    // 用来量化 `resolvePlacementColor` 的「整实体体积多数票」被内部邻居串色吃掉了多少。
    reachColorSurface,
    gtEdges,
    inducedEdges,
    partOnlyMax,
    partColorMax,
    partColorSurfaceMax,
    connMax,
    shift: [covered.shift.dx, covered.shift.dy, covered.shift.dz],
    search: { ...search },
    // 诚实性标注：**只在显式给 `source` 时**出现（缺省时本字段不存在，历史回包逐字不变）。
    // 它不参与任何上界计算，也不改变 reach / partOnlyMax；读者只该用它判断「这份占据体来自实拍还是合成图」。
    ...(source ? { provenance: { source, ...(provenanceNote ? { note: provenanceNote } : {}) } } : {}),
    reasons: available ? [] : ['无可达占据体（--occupancy 缺失或为空）：上界只能记 0，不得读成通过'],
  };
}

/** 由真值文件名推模型键：`examples/lantern.reconstructed.v10.brick.json` → `lantern`。 */
export function defaultModelKey(truthPath) {
  const base = path.basename(String(truthPath || ''));
  return base.split('.')[0] || 'model';
}

/**
 * 夹具顶层 `reproduce[]` 的合成规则（纯函数，零 I/O，测试可直接断言）。
 *
 * 灯笼的复现流水线是基线：不论谁、带不带 `--reproduce` 写夹具，它都必须在。
 * 早先把它们写在 CLI 分支里、再把 `--reproduce` 直接展开进去，等价于「重写一次就丢掉别人加的命令」——
 * 三个模型各写一次夹具，最后只剩最后一个写入者追加的那条。这里改成「基线 ∪ 既有 ∪ 新增」，按字符串去重。
 *
 * @param {object|null} previous 既有夹具（可能缺 `reproduce`）
 * @param {string[]} additions   `--reproduce` 传入的命令
 * @returns {string[]}
 */
export function buildReproduce(previous = null, additions = []) {
  const base = [
    'node cli/brickkit.mjs scaffold --photos examples/lantern.photos.gt.json --dir examples/lantern-photos-gt --dims 10x10x36 -o out/_trackb_baseline/gen-lantern.mjs --model-out out/_trackb_baseline/lantern.scaffold.brick.json',
    'node out/_trackb_baseline/gen-lantern.mjs',
    'node tools/restore-trackb-scaffold-colors.mjs lantern out/_trackb_baseline/lantern.scaffold.brick.json',
    'node tools/part-reach-ceiling.mjs --truth examples/lantern.reconstructed.v10.brick.json --occupancy out/_trackb_baseline/lantern.scaffold.brick.json --tier B1a --model lantern',
  ];
  const prev = Array.isArray(previous?.reproduce) ? previous.reproduce : [];
  const out = [];
  for (const cmd of [...base, ...prev, ...(Array.isArray(additions) ? additions : [])]) {
    const s = typeof cmd === 'string' ? cmd.trim() : '';
    if (!s || out.includes(s)) continue;
    out.push(s);
  }
  return out;
}

/**
 * 判定一个仓库相对路径是否落在「被版本控制忽略」的中间产物目录里。
 *
 * 用 `git check-ignore` 而不是硬编码 `out/` 前缀：忽略规则是仓库的属性，写死在代码里
 * 会在 .gitignore 变更后静默失效，而这里的判据直接决定「产物缺失算不算错误」。
 * git 不可用（无 git、非仓库、超时）时保守退回 false —— 于是缺失会被当成错误报出来，
 * 而不是被当成「可再生成」放过。
 */
function isIgnoredTrackedPath(relPath, { rootDir = ROOT } = {}) {
  const res = spawnSync('git', ['check-ignore', '-q', '--', relPath], { cwd: rootDir, stdio: 'ignore' });
  return res.status === 0;
}

// 夹具/1 的冻结模型与明确的来源要求独立于夹具待校验的内容。
const REQUIRED_CEILING_MODELS = Object.freeze({ lantern: null, cottage: null, mecha: null, '60239': 'synthetic-control' });

const CEILING_NUMERIC_KEYS = [
  'gtParts', 'reach', 'reachColor', 'reachColorSurface', 'gtEdges', 'inducedEdges',
  'partOnlyMax', 'partColorMax', 'partColorSurfaceMax', 'connMax',
];

/**
 * 校验一份上界夹具的**可复现契约**（纯校验，零写入）。
 *
 * 检查项（每条都对应一种「读者会误以为上界已验证」的失效形态）：
 *   1. `schema` 必须是本工具产出的版本，`models` 必须包含全部冻结模型；有固定来源的条目须保留来源和说明。
 *   2. 每条条目的 `truth` 必须在磁盘上存在——真值不在就无从谈复算。
 *   3. 每条条目的 `occupancyStatus` 必须是 `present` / `regenerable-from-reproduce` 之一；
 *      缺省时按「产物路径是否落在被忽略目录」唯一推导（历史三条条目因此不必改）。
 *   4. `present` 条目的 `occupancy` 必须在磁盘上存在，否则报错。
 *   5. 顶层 `reproduce[]` 每条都必须是非空、形如 `node …` 的可照抄命令。
 *   6. 若某条复现命令各自引用了本条目占据体的**文件名**，必须与 `occupancy` 逐字相同
 *      （防止夹具与复现命令指向两个不同路径，读者无从分辨哪个是真的）。
 *   7. `regenerable-from-reproduce` 条目必须至少有一条命令涉及它的产物目录——
 *      「产物既不在磁盘上、也没有流水线能再生成它」是审计里那个静默失效的形态本身。
 *   8. `occupancy` 存在时，用当前算法重算并与记录的数字逐字段比对；
 *      任何不一致都报错——「改算法就要重跑夹具，不许只改表」。
 *
 * @param {object} fixture 已解析的夹具对象
 * @param {object} [opts]
 * @param {string} [opts.rootDir] 仓库根（默认本文件所在仓库）
 * @param {boolean} [opts.recompute=true] 是否对存在的占据体重算上界（false 只做静态检查）
 * @param {object|null} [opts.catalog] 复用目录（多次校验时避免重复量测人仔接口）
 * @param {(rel:string)=>boolean} [opts.isIgnored] 忽略判定注入（测试用，默认走 git）
 * @param {boolean} [opts.allowUnverified=false] 允许跳过本地缺失产物的数值重算（默认 fail-closed，防止全新克隆静默放过篡改）
 * @returns {{ ok:boolean, errors:string[], warnings:string[], models:object[] }}
 */
export function validateCeilingFixture(fixture, {
  rootDir = ROOT,
  recompute = true,
  allowUnverified = false,
  catalog = null,
  isIgnored = null,
} = {}) {
  const errors = [];
  const warnings = [];
  const models = [];
  const ignored = isIgnored || ((rel) => isIgnoredTrackedPath(rel, { rootDir }));

  if (!fixture || typeof fixture !== 'object') {
    return { ok: false, errors: ['夹具不是对象'], warnings, models };
  }
  if (fixture.schema !== PART_F1_CEILINGS_SCHEMA) {
    errors.push(`schema 必须是 ${PART_F1_CEILINGS_SCHEMA}，收到 ${JSON.stringify(fixture.schema)}`);
  }
  const entries = fixture.models && typeof fixture.models === 'object' ? Object.entries(fixture.models) : [];
  if (!entries.length) errors.push('夹具 models 为空：一份没有任何模型的上界夹具无法被门禁读取');
  const modelNames = new Set(entries.map(([name]) => name));
  for (const name of Object.keys(REQUIRED_CEILING_MODELS)) {
    if (!modelNames.has(name)) errors.push(`[ceiling-model-missing] 夹具 models 缺少必含模型 ${name}`);
  }

  const reproduce = Array.isArray(fixture.reproduce) ? fixture.reproduce : [];
  if (!reproduce.length) {
    errors.push('夹具顶层 reproduce[] 为空：读者无法照抄复现命令，上界就成了不可复现的数字');
  }
  const badCmds = reproduce.filter((c) => typeof c !== 'string' || !c.trim() || !/^node\s/.test(c.trim()));
  if (badCmds.length) {
    errors.push(`reproduce[] 有 ${badCmds.length} 条不是可照抄的 node 命令：${JSON.stringify(badCmds.slice(0, 3))}`);
  }

  let sharedCatalog = catalog;
  const getCatalog = () => {
    if (!sharedCatalog) sharedCatalog = loadDefaultCatalog();
    return sharedCatalog;
  };

  for (const [name, e] of entries) {
    const report = { id: name, errors: [], warnings: [], occupancyStatus: null, recomputed: null };
    const pushErr = (msg) => { report.errors.push(msg); errors.push(`${name}: ${msg}`); };
    const pushWarn = (msg) => { report.warnings.push(msg); warnings.push(`${name}: ${msg}`); };

    if (!e || typeof e !== 'object') { pushErr('条目不是对象'); models.push(report); continue; }

    // 2) 真值必须存在
    if (typeof e.truth !== 'string' || !e.truth.trim()) {
      pushErr('缺少 truth 路径');
    } else if (!fs.existsSync(path.resolve(rootDir, e.truth))) {
      pushErr(`真值模型不存在：${e.truth}`);
    }

    // 3) occupancyStatus 必须显式，或按「路径是否被版本控制忽略」唯一推导
    const occPath = typeof e.occupancy === 'string' ? e.occupancy.trim() : '';
    const occExists = occPath ? fs.existsSync(path.resolve(rootDir, occPath)) : false;
    const occDir = occPath ? path.posix.dirname(occPath.split(path.sep).join('/')) : '';
    const occBase = occPath ? path.basename(occPath) : '';
    const referencingCmds = occBase
      ? reproduce.filter((c) => typeof c === 'string' && c.includes(occBase))
      : [];
    const pathAlignedCmds = occPath
      ? reproduce.filter((c) => typeof c === 'string' && c.split(/\s+/).includes(occPath))
      : [];
    const pipelineCmds = occDir
      ? reproduce.filter((c) => typeof c === 'string' && c.includes(`${occDir}/`))
      : [];
    const declared = e.occupancyStatus;
    let status = declared;
    if (status === undefined || status === null) {
      // 推导口径只有一条：产物落在被忽略的目录里 ⇒ 它是可再生中间物；否则它必须随仓库分发。
      // 这条推导刻意不依赖「有没有命令引用它」——把「有人写了命令」当成「产物可再生成」，
      // 正是审计里那个「夹具静默指向不存在的 out/ 路径」的形态。
      const ignoredPath = occPath ? ignored(occPath) : false;
      status = ignoredPath ? 'regenerable-from-reproduce' : 'present';
      pushWarn(`occupancyStatus 未显式声明，按「产物是否落在被忽略目录」推导为 ${status}`);
    } else if (status !== 'present' && status !== 'regenerable-from-reproduce') {
      pushErr(`occupancyStatus 只能是 present / regenerable-from-reproduce，收到 ${JSON.stringify(status)}`);
      status = null;
    }
    report.occupancyStatus = status;

    if (!occPath) {
      pushErr('缺少 occupancy 路径（没有产物就无从复算，只能 available:false）');
    } else if (status === 'present' && !occExists) {
      pushErr(`occupancyStatus=present 但产物不在磁盘上：${occPath}`);
    } else if (status === 'regenerable-from-reproduce') {
      if (!pipelineCmds.length) {
        pushErr(`occupancyStatus=regenerable-from-reproduce 但 reproduce[] 里没有任何命令涉及目录 ${occDir}/——产物既不在磁盘上，也没有一条流水线能再生成它`);
      }
      if (!occExists) {
        if (recompute && !allowUnverified) {
          pushErr(`[ceiling-unverified] 产物 ${occPath} 本地缺失，无法重算核对上界数值（请先执行 reproduce[] 重新生成，或显式传 --allow-unverified 跳过数值重算）`);
        } else {
          pushWarn(`[ceiling-unverified] 产物 ${occPath} 本地缺失，只能靠 reproduce[] 再生成；本次未重算上界`);
        }
      }
    }

    // 6) 指向同一件产物的命令必须用同一路径（防止夹具记 A、命令写 B）
    if (occPath && referencingCmds.length && !pathAlignedCmds.length) {
      pushErr(`reproduce[] 引用了占据体文件名 ${occBase}，但没有一条使用夹具记录的完整路径 ${occPath}（两份路径对不上，读者无从分辨哪个是真的）`);
    }

    // 冻结条目的来源由契约固定，复现命令中的文字只补充识别其它合成控制图。
    const modelCmds = reproduce.filter((c) => typeof c === 'string' && (
      (occBase && c.includes(occBase))
      || (occPath && c.includes(occPath))
      || new RegExp(`--model\\s+${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(c)
    ));
    const syntheticByReproduce = modelCmds.some((c) => /synthetic/i.test(c)) || /synthetic/i.test(occPath);
    if (e.provenance !== undefined && e.provenance !== null) {
      if (typeof e.provenance !== 'object' || Array.isArray(e.provenance)) {
        pushErr('provenance 必须是对象');
      } else {
        if (typeof e.provenance.source !== 'string' || !e.provenance.source.trim()) {
          pushErr('provenance.source 必须是非空字符串');
        }
        if (typeof e.provenance.note !== 'string' || !e.provenance.note.trim()) {
          pushErr('provenance.note 必须是非空说明字符串');
        }
      }
    }
    if (REQUIRED_CEILING_MODELS[name] === 'synthetic-control' || syntheticByReproduce) {
      if (e.provenance?.source !== 'synthetic-control') {
        pushErr(`合成控制图条目的 provenance.source 必须保持 "synthetic-control"（实得 ${JSON.stringify(e.provenance?.source ?? null)}），不得冒充实拍`);
      }
      if (typeof e.provenance?.note !== 'string' || !e.provenance.note.trim()) {
        pushErr('合成控制图条目必须保留非空 provenance.note 说明');
      }
    }

    // 7) 存在就重算，逐字段对账
    if (recompute && occExists && typeof e.truth === 'string' && fs.existsSync(path.resolve(rootDir, e.truth))) {
      try {
        const r = computeReachCeiling({
          truthPath: path.resolve(rootDir, e.truth),
          occupancyPath: path.resolve(rootDir, occPath),
          familyTier: e.tier || 'B2',
          catalog: getCatalog(),
          // provenance 只是诚实性标注，不影响数值；这里不传，避免把条目的标注混进比对。
        });
        report.recomputed = {
          reach: r.reach,
          reachColor: r.reachColor,
          reachColorSurface: r.reachColorSurface,
          gtEdges: r.gtEdges,
          inducedEdges: r.inducedEdges,
          partOnlyMax: r.partOnlyMax,
          partColorMax: r.partColorMax,
          partColorSurfaceMax: r.partColorSurfaceMax,
          connMax: r.connMax,
          shift: r.shift,
          gtParts: r.gtParts,
        };
        if (r.available !== e.available) {
          pushErr(`available 与复算不一致：夹具 ${JSON.stringify(e.available)} / 复算 ${JSON.stringify(r.available)}`);
        }
        for (const key of CEILING_NUMERIC_KEYS) {
          if (e[key] === undefined) continue; // 历史条目可能没有旁挂诊断字段，缺失不算错
          if (e[key] !== r[key]) {
            pushErr(`${key} 与复算不一致：夹具 ${JSON.stringify(e[key])} / 复算 ${JSON.stringify(r[key])}（改算法就要重跑夹具，别只改表）`);
          }
        }
        if (Array.isArray(e.shift)) {
          if (e.shift.length !== r.shift.length || e.shift.some((v, i) => v !== r.shift[i])) {
            pushErr(`shift 与复算不一致：夹具 ${JSON.stringify(e.shift)} / 复算 ${JSON.stringify(r.shift)}（平移不可复现）`);
          }
        }
      } catch (err) {
        pushErr(`重算上界失败：${err.message}`);
      }
    }

    models.push(report);
  }

  return { ok: errors.length === 0, errors, warnings, models };
}

function parseArgs(argv) {
  const out = {
    truth: null, occupancy: null, tier: 'B2', model: null, out: null, pretty: false,
    source: null, provenanceNote: null, reproduce: [], checkFixture: null, allowUnverified: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--truth') out.truth = argv[++i];
    else if (a === '--occupancy') out.occupancy = argv[++i];
    else if (a === '--tier') out.tier = argv[++i];
    else if (a === '--model') out.model = argv[++i];
    else if (a === '--out' || a === '-o') out.out = argv[++i];
    else if (a === '--pretty') out.pretty = true;
    else if (a === '--check-fixture') out.checkFixture = argv[++i];
    else if (a === '--allow-unverified') out.allowUnverified = true;
    // 诚实性标注（可选，向后兼容）：缺省不写 `provenance`，历史三条条目逐字不变。
    else if (a === '--source') out.source = argv[++i];
    else if (a === '--provenance-note') out.provenanceNote = argv[++i];
    // 复现命令（可选，可重复）：把「这个模型的上界怎么复算」写进夹具，而不是只留在会话记录里。
    else if (a === '--reproduce') {
      const cmd = argv[++i];
      if (cmd) out.reproduce.push(String(cmd));
    }
    // 显式短旗标：等价于 `--source synthetic-control`。合成控制图绝不能冒充实拍，所以给它一个
    // 不会被拼错、也不会被误读成普通取值的专用开关。
    else if (a === '--synthetic-control') out.source = 'synthetic-control';
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  // `--check-fixture` 是**只校验不写入**的独立模式：它不需要 --truth，也不会碰任何文件。
  if (args.checkFixture) {
    const fixturePath = path.resolve(args.checkFixture);
    if (!fs.existsSync(fixturePath)) {
      console.error(`找不到夹具：${args.checkFixture}`);
      process.exit(1);
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    } catch (err) {
      console.error(`夹具不是合法 JSON：${args.checkFixture}\n  ${err.message}`);
      process.exit(1);
    }
    const result = validateCeilingFixture(parsed, { rootDir: ROOT, allowUnverified: args.allowUnverified });
    console.log(JSON.stringify({ ok: result.ok, fixture: toRel(fixturePath), ...result }, null, args.pretty ? 2 : 0));
    process.exit(result.ok ? 0 : 1);
  }
  if (!args.truth) {
    console.error('用法: node tools/part-reach-ceiling.mjs --truth <truth.brick.json> --occupancy <produced.brick.json> --tier B1a [--model lantern] [--out fixture.json] [--source <tag> | --synthetic-control] [--provenance-note <text>] [--pretty]\n'
      + '      node tools/part-reach-ceiling.mjs --check-fixture <fixture.json> [--allow-unverified] [--pretty]   # 只校验既有夹具的可复现契约');
    process.exit(2);
  }
  const model = args.model || defaultModelKey(args.truth);
  const ceiling = computeReachCeiling({
    truthPath: args.truth,
    occupancyPath: args.occupancy,
    familyTier: args.tier,
    source: args.source,
    provenanceNote: args.provenanceNote,
  });
  const entry = {
    tier: ceiling.tier,
    truth: ceiling.truthPath,
    occupancy: ceiling.occupancyPath,
    available: ceiling.available,
    gtParts: ceiling.gtParts,
    reach: ceiling.reach,
    reachColor: ceiling.reachColor,
    // 旁挂诊断：同一份产出体素改用「仅外露表面」颜色多数票的上界（不参与门禁，也不替代 partColorMax）
    reachColorSurface: ceiling.reachColorSurface,
    gtEdges: ceiling.gtEdges,
    inducedEdges: ceiling.inducedEdges,
    partOnlyMax: ceiling.partOnlyMax,
    partColorMax: ceiling.partColorMax,
    partColorSurfaceMax: ceiling.partColorSurfaceMax,
    connMax: ceiling.connMax,
    shift: ceiling.shift,
    // `provenance` 只在 `--source` / `--synthetic-control` 显式给出时出现：缺省时条目字段与历史逐字相同。
    ...(ceiling.provenance ? { provenance: ceiling.provenance } : {}),
  };

  let previous = null;
  if (args.out && fs.existsSync(path.resolve(args.out))) {
    try {
      previous = JSON.parse(fs.readFileSync(path.resolve(args.out), 'utf8'));
    } catch (err) {
      console.error(`读取既有夹具失败（拒绝覆盖）：${args.out}\n  ${err.message}`);
      process.exit(1);
    }
  }
  const fixture = {
    ...(previous || {}),
    schema: PART_F1_CEILINGS_SCHEMA,
    note: '可达上界夹具（Track B / B2.1）：由 tools/part-reach-ceiling.mjs 产出，是 Part F1 门禁与 '
      + 'eval-gt --ceilings 的唯一真源。上界高不代表已达标——它只说明「同一份产出体素理论上最多能对多少件」。'
      + 'Track B 复现先重建脚手架，核对零件与坐标后恢复原预测颜色，再复算上界。',
    generatedAt: new Date().toISOString(),
    algorithm: {
      search: { ...DEFAULT_SEARCH },
      reachBox: '真值件：partBoxes 并集 AABB（含 up 侧装朝向）被产出体素完全覆盖',
      occupancy: '产出侧：partBoxes 逐盒展开的实体积（空心件腔体留空），后写覆盖先写',
      color: '覆盖该 AABB 的全部体素里多数颜色 === 真值该件颜色（同票取扫描序先到的颜色）',
      colorSurface: '旁挂诊断（不进上界、不进门禁）：同上多数票，但只统计占据体外表面体素'
        + '（6 邻域至少一格为空；y=0 底面的 −y 不计，那是接地阴影面）；该件完全埋在内部时回退全部体素',
      conn: '2·induced/(induced+gtEdges)，边集口径复用 tools/eval-gt.mjs 的 extractConnectionGraphs',
      rounding: '上界保留 3 位小数（与计划 §2.10 表同口径）',
    },
    familyTiers: Object.fromEntries(Object.entries(FAMILY_TIERS).map(([k, v]) => [k, v === null ? 'all' : [...v]])),
    reproduce: buildReproduce(previous, args.reproduce),
    models: { ...((previous && previous.models) || {}), [model]: entry },
  };

  const txt = JSON.stringify(fixture, null, args.pretty ? 2 : 0);
  if (args.out) {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(path.resolve(args.out), `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
  }
  console.log(txt);
}
