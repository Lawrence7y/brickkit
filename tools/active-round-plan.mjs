/**
 * @fileoverview Phase 24-A：**联合搜索方向 + 中心 + 倍率**的三张圆板主动特写规划
 * （同步、纯函数、只用已冻结预测几何，不读任何像素）。
 *
 * ── 与 23-A 的差别（为什么另写一份）─────────────────────────────────────────
 * 23-A `planRoundCloseups` 把方向**钉死**在 22-A 选出的三张全景机位 `(45,30)/(165,30)/(285,30)`
 * 一类的选择上，只在其 u/v 平面里平移 + 缩放。24-A 不固定沿用 22-A 的方向：它在
 * `retakePoses()` 的 **72 个标准方向**（`el ∈ {15,30,45}`、`az ∈ {0,15,…,345}`）上**联合**搜索
 * 「方向 × 窗口中心 × 倍率」，同时仍复用同一套成像与取景契约：
 *  · `makeRetakeCamera`（零滚转正交、正方形画幅 `hw == hh`）；
 *  · 23-A 的**整组安全边距**（`MARGIN_REL = 6%` 半幅、`SAFETY_PX = 4` 像素下限）与
 *    **板身 / 凸点余量**（取景外框 = 整格名义外接盒 + `STUD_PLATE = 0.6` 片凸点高度）；
 *  · 相机中心只允许在 u/v 平面平移，`zoom = 全景 hw / 特写 hw > 1`。
 * 因此产出的 `shots` 与 **23-D `renderRoundCloseups`**、**23-E `validateCloseupPlan`** 的合同
 * 一致（名义宽度/特写宽度匹配、只在 u/v 平移、`> 1×`、`photoId` 不撞原视角）。
 *
 * ── 「有信息」不是「整组入框」───────────────────────────────────────────────
 * 整组入框只是必要条件。本模块对**每一颗新增圆板**分别判定该机位是否有可辨信息，两条口径
 * （任一成立即算该颗在这个视角「有信息」）：
 *  1. **顶面几何可见**：在圆板顶面圆盘上按固定环取样（1 + 6 + 10 点），沿 `+dir` 打「朝相机的
 *     第一条射线」，撞到任何别的实体就算看不见；被拆件（`removedIds`）从遮挡里移除，同组相邻
 *     新圆板按 r=0.5 的圆柱参与互挡。要求可见样本 ≥ 3 且比例 ≥ 25%，**并且**顶面圆盘在该倍率
 *     下的投影短轴 ≥ `MIN_PART_DIAM_PX`（投影分辨率够，才算「看得清」）。
 *  2. **圆弧/角隙理论可见范围**（与 21-A/22-A 同一套角隙定义）：每格四角各一个角隙取样点
 *     `(±0.41, ±0.41)`（角半径 0.58，落在标称圆边界 0.5 与方板名义角 √2/2 之间），内点
 *     `(±0.24, ±0.24)` 作对照。某角可归因 ⟺ ①方板假设下该点确实是实体、②圆板假设下该点
 *     既不在实体内部、也没有前沿遮挡、也没有后向填充（相邻圆件柱面互挡亦算遮挡）、③内点在
 *     两个假设里都是实体、④该角隙在本倍率下的**投影宽度 ≥ `MIN_GAP_PX(=4.5)` 像素**。
 *     可归因角数 ≥ `MIN_GAP_CORNERS(=2)` 才算这一颗「有信息」。
 * 透明件不做任何特判：**一律按实体遮挡**（保守方向：宁可少报可见，绝不假设透光）。
 *
 * ── 优化目标（严格字典序、全部整数、确定性）────────────────────────────────
 * 三张特写待选之后，逐候选圆板（不逐像素）统计，字典序比较：
 *  1. `twoViewAllParts`：存在**一对非共线**（归一化 `|dot| ≤ 0.9`）机位，两处都「整组每一颗
 *     都有信息」的候选数 —— 主目标（多机位每一颗均可见）；
 *  2. `twoViewTarget`：同上但只要求整组在两处各有信息（任意一颗）；
 *  3. `partViewInfoSum`：逐件「有信息」的（候选, 件, 机位）三元组计数 —— 让更多颗在更多机位上
 *     都能被读到（多机位每一颗均可见的量）；
 *  4. `twoViewCovered`：存在一对非共线机位**整组都完整入镜**（不看信息，只看入框）的候选数；
 *  5. `oneViewAllParts` / 6. `oneViewTarget` / 7. `oneViewCovered`：单机位版本；
 *  8. `spreadMin` / 9. `spreadMean`：三张两两 `1-|dot|` 的最小 / 均值（量化到 1e-9 整数）——
 *     角度差异与分散；
 * 10. `zoomMilli`：三张倍率之和（×1000，整数）。
 * 全等时保留枚举顺序里先出现的三元组（方向下标升序 + 层内窗口键升序），因此与调用次数、
 * Map 迭代顺序、候选 id 名称、机位名都无关。
 *
 * ── 有限启发式剪枝（不保证全局最优，如实报出）────────────────────────────────
 *  1. **同向原图排除**：某方向与任一**已注册原图**方向的归一化 `|dot| > 0.9` 时，它与那张原图
 *     构成不了非共线对（22-C 的「两张真实注册且不同 photoId、`|dot| ≤ 0.9` 才可能支持」），
 *     且近似重复取景不增加独立信息 —— 该方向被排除并逐条记录。若排除后不足 3 个方向，
 *     按「与原图最大 `|dot|` 升序」放宽补足，并显式标注放宽了哪几张。
 *  2. 三张两两必须非共线（`|dot| ≤ 0.9`）—— 优先当成规则：三元组先比非共线对数（0–3），
 *     再比候选级指标。只有当可用方向被原图方向挤到凑不出三张两两非共线时才退化为
 *     「非共线对数最多」，此时仍给满固定三张，并在 `diagnostics.warnings` 里写明
 *     `pose-collinearity-relaxed`（那三张之间不能当独立证据，计数也按真实几何算）。
 *  3. **每方向窗口**：只取「单候选群」与「邻近候选群前缀（最多并 4 组）」两类窗口，每个
 *     （方向, 倍率）桶按单机位指标留前 `WINDOWS_PER_LEVEL` 个，再每倍率只留 1 个进搜索 ——
 *     被丢弃的窗口数如实报出。
 *  4. **两段式三元组搜索**：第一段用每个方向的「首选窗口」穷举方向三元组（受预算约束的
 *     方向数），保留前 `REFINE_TRIPLES` 个三元组；第二段只对这些三元组穷举各方向的实际
 *     窗口组合。**没有**穷举全部（窗口, 倍率, 方向）组合空间 —— 因此不保证全局最优。
 *  5. 工作量估算超预算时按**解析代理分**（朝相机的角隙数 + 进全景画幅的目标数）确定性地
 *     只保留前若干个方向，剪掉的个数显式报出。
 *
 * ── 输出 ────────────────────────────────────────────────────────────────────
 * `{ shots: [{photoId,az,el,size,cam,zoom,coveredIds}], diagnostics }`。
 *  · `shots` 恒为 **3 张**独立 1280 特写（`size` 默认 1280），`coveredIds` 只收**整组完整入镜且
 *    留够安全边距**的候选，**不代表**它们已被照片支持；
 *  · `diagnostics.targets[j]` 给出每个目标的 **至少两张 / 一张 / 无覆盖** 与**原因**，且
 *    `predicted`（几何预测）与 `actual`（用真正发出的相机独立重算）**分开**存放；
 *  · 没有目标时 `shots = []`、`applicable = false` 并写明原因（空输入不是错误）。
 *
 * ── 明确局限（预测近似，不冒充精度）──────────────────────────────────────────
 *  1. 不读照片像素、不读历史报告 / 得分 / 结论 / 参考；命中「几何上有信息」只是必要条件，
 *     不保证真实照片够清晰、够对比、够无噪声，也不保证 23-B/23-C 会判支持。
 *  2. 圆件按标称内切圆柱 r=0.5（实物 ≈0.48），方板按整格名义盒（实物 ≈0.94 格）；取景外框
 *     是整格名义外接盒 + 凸点余量，对圆板是保守超集。凸点只作高度余量，不参与遮挡。
 *  3. 三张倍率各自独立（同一 1280×1280），不承诺三张同倍率；也不保证与 23-A 同倍率。
 *  4. 一个候选真的装不进最小倍率时如实记为 `group-does-not-fit-smallest-zoom`，从不伪造覆盖。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *  · 同步、纯函数：只读入参（不改 model/catalog/grid/candidates）、无随机、无 `Date`、无文件 IO，
 *    结果确定、可 JSON 序列化；不按候选编号 / 坐标 / 机位名特化。
 *  · 输入契约违反即显式抛错（`code`：`invalid-input` / `invalid-geometry` / `budget-exceeded`），
 *    绝不用「空计划」或静默降级伪装成功。
 */
import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { retakePoses } from './retake-planner.mjs';
import { makeRetakeCamera } from './retake-visibility.mjs';

// ── 预算 / 判据常数（全部硬编码，保证确定性与可审计）──────────────────────────
const SHOT_COUNT = 3;                       // 题面：固定预算三张独立特写
const ZOOM_LEVELS = Object.freeze([1.5, 2, 3, 4]); // 合理倍率档（不连续扫倍率，保持有限搜索）
const NONCOLLINEAR_COS = 0.9;               // 归一化 |dot| <= 0.9 才算非共线（22-A/22-C 同口径）
const ORIGINAL_SAME_COS = 0.9;              // 与原图方向 |dot| > 0.9 视为「同向」→ 排除
const MARGIN_REL = 0.06;                    // 23-A 的安全边距：每侧至少占半幅的 6%
const SAFETY_PX = 4;                        // 23-A 的安全边距像素下限（按特写分辨率折算）
const STUD_PLATE = 0.6;                     // 23-A 的凸点高度余量（片；实物 stud ≈0.53 片）
const MIN_VISIBLE_FRAC = 0.25;              // 顶面可见取样比例下限
const MIN_VISIBLE_SAMPLES = 3;              // 且至少这么多个可见取样点
const MIN_TOP_FACING = 0.05;                // 顶面法线与视线的最小同向分量
const MIN_PART_DIAM_PX = 10;                // 顶面圆盘投影短轴的像素下限（投影分辨率）
const MIN_GAP_PX = 4.5;                     // 角隙投影宽度下限（1280 上，与 21-A/22-A 同口径）
const MIN_GAP_CORNERS = 2;                  // 单颗至少这么多可归因角隙才算「有信息」（同 22-A）
const PART_SAMPLES = Object.freeze([        // 圆板顶面圆盘取样环（t = 半径比例, n = 点数）
  Object.freeze({ t: 0, n: 1 }),
  Object.freeze({ t: 0.5, n: 6 }),
  Object.freeze({ t: 0.85, n: 10 }),
]);
const CIRCLE_R = 0.5;                       // 圆件标称内切半径
const SQUARE_CORNER_R = Math.SQRT2 / 2;     // 名义整格方板角半径
const GAP_AXIS = 0.41;                      // 角隙取样点每轴偏移（角半径 0.58）
const INNER_AXIS = 0.24;                    // 内点每轴偏移（角半径 0.34）
const CORNERS = Object.freeze([[1, 1], [1, -1], [-1, 1], [-1, -1]]);
const PLANE_CELL = 1;                       // 相机平面 2D 桶格宽（格）：只做粗筛，命中一律精确求交
const WINDOWS_PER_LEVEL = 2;                // 每个（方向, 倍率）桶保留的窗口数（唯一截断之一）
const WINDOWS_PER_POSE = 4;                 // 每个方向最多带进三元组搜索的窗口数（= 倍率档数）
const MAX_UNION = 4;                        // 邻近候选群前缀最多并几组
const REFINE_TRIPLES = 16;                  // 第二段精修的方向三元组数
const MIN_DIRECTIONS = 6;                   // 自适应剪枝后至少保留的方向数
const MAX_CANDIDATES = 64;
const MAX_CELLS = 8;                        // 与 21-C「1–8 颗 4073」一致
const MAX_SHAPES = 20000;
const MAX_PLANE_INSERTS = 4000000;
const MAX_POINT_INSERTS = 4000000;
const MAX_WORK = 40000000;                  // 形状测试 / 射线 / 取样点总工作量上限
const MAX_TRIPLES = 400000;                 // 第一段穷举的方向三元组上限
const EPS = 1e-9;
const DISP_SCALE = 1e9;
const SELECTION_ORDER = Object.freeze([
  'twoViewAllParts', 'twoViewTarget', 'partViewInfoSum', 'twoViewCovered',
  'oneViewAllParts', 'oneViewTarget', 'oneViewCovered',
  'spreadMin', 'spreadMean', 'zoomMilli',
]);

const round4 = (v) => Math.round(v * 1e4) / 1e4;
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const isId = (v) => typeof v === 'string' && v.trim().length > 0;
const rotOk = (rot) => Number.isFinite(Number(rot))
  && Math.abs(Number(rot) / 90 - Math.round(Number(rot) / 90)) <= 1e-6;
const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const absDot = (a, b) => Math.abs(dot3(a, b));

/** 显式失败：带机器可读 `code`，绝不用「空计划」伪装弃权。 */
function fail(code, detail) {
  const err = new Error(`${code}: ${detail}`);
  err.code = code;
  return err;
}

/** 单位化方向；零向量或非三元数值返回 null。 */
function unitDir(dir) {
  if (!Array.isArray(dir) || dir.length < 3 || !dir.slice(0, 3).every(isFiniteNum)) return null;
  const n = Math.hypot(dir[0], dir[1], dir[2]);
  return n > 0 ? [dir[0] / n, dir[1] / n, dir[2] / n] : null;
}

// ───────────────────────── 输入校验 ─────────────────────────

function checkModel(model, label) {
  if (!isPlainObject(model) || !Array.isArray(model.parts) || model.parts.length === 0) {
    throw fail('invalid-input', `${label}.parts 必须是非空数组`);
  }
  const seen = new Set();
  for (let i = 0; i < model.parts.length; i++) {
    const part = model.parts[i];
    if (!isPlainObject(part)) throw fail('invalid-input', `${label}.parts[${i}] 必须是对象`);
    if (!isId(part.id)) throw fail('invalid-input', `${label}.parts[${i}].id 必须是非空字符串`);
    if (seen.has(part.id)) throw fail('invalid-input', `${label} 存在重复 part id: ${part.id}`);
    seen.add(part.id);
  }
}

function checkCatalog(catalog) {
  if (!isPlainObject(catalog) || !isPlainObject(catalog.parts)) {
    throw fail('invalid-input', 'catalog.parts 必须是对象');
  }
}

function checkGrid(grid) {
  if (!isPlainObject(grid)) throw fail('invalid-input', 'grid 必须是 { xStuds, yPlates, zStuds, ... }');
  for (const key of ['xStuds', 'yPlates', 'zStuds']) {
    if (!Number.isSafeInteger(grid[key]) || grid[key] <= 0) {
      throw fail('invalid-input', `grid.${key} 必须是正整数`);
    }
  }
}

function checkSize(size) {
  if (!Number.isInteger(size) || size < 8 || size > 4096) {
    throw fail('invalid-input', 'size 必须为 8 至 4096 的整数');
  }
}

const dimsOf = (grid) => ({ xStuds: grid.xStuds, yPlates: grid.yPlates, zStuds: grid.zStuds });

// ───────────────────────── 候选：新增圆板格 ─────────────────────────

/** 方形落位的圆件（1×1 / 2×2 圆板…）：用**圆柱**而不是名义外接盒（与 21-A/22-A 同口径）。 */
function squareRoundDef(def) {
  return Boolean(def) && def.kind === 'round' && def.occupies !== false && def.hollow !== true
    && Array.isArray(def.size) && def.size.length === 2 && def.size[0] === def.size[1]
    && Number.isFinite(Number(def.h)) && Number(def.h) > 0
    && !(Array.isArray(def.boxes) && def.boxes.length);
}

/** 圆板格：目录 `kind:'round'`、1×1、h=1、整格朝上落位（4073 及其同形件）。 */
function roundUnitCell(part, catalog) {
  if (!isPlainObject(part) || !isId(part.part)) return { error: 'unsupported-part-kind' };
  const def = catalog.parts[part.part];
  if (!def || def.occupies === false) return { error: 'unsupported-part-kind' };
  if (def.kind !== 'round' || !Array.isArray(def.size) || def.size.length !== 2
    || def.size[0] !== 1 || def.size[1] !== 1 || Number(def.h) !== 1) {
    return { error: 'unsupported-part-kind' };
  }
  if (Array.isArray(def.boxes) && def.boxes.length) return { error: 'unsupported-part-kind' };
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)) {
    return { error: 'invalid-geometry' };
  }
  if ((part.up ?? '+y') !== '+y' || part.snot || part.mount || part.subassembly || part.pose) {
    return { error: 'unsupported-part-kind' };
  }
  if (!rotOk(part.rot ?? 0)) return { error: 'invalid-geometry' };
  return { cell: [part.at[0], part.at[1], part.at[2]] };
}

/** 一个候选新增的圆板格（整组）。返回 `{ cells }` 或 `{ error, detail }`（不抛）。 */
function roundCellsOf(candidate, catalog, grid) {
  const addedIds = candidate.addedIds;
  if (!Array.isArray(addedIds) || !addedIds.length) {
    return { error: 'not-round-substitution', detail: 'addedIds 为空' };
  }
  if (!addedIds.every(isId)) return { error: 'invalid-geometry', detail: 'addedIds 含非字符串' };
  if (new Set(addedIds).size !== addedIds.length) return { error: 'invalid-geometry', detail: 'addedIds 有重号' };
  if (addedIds.length > MAX_CELLS) return { error: 'budget-exceeded', detail: `新增件超过 ${MAX_CELLS}` };
  const byId = new Map(candidate.model.parts.map((p) => [p.id, p]));
  const cells = [];
  const seen = new Set();
  for (const id of addedIds) {
    const part = byId.get(id);
    if (!part) return { error: 'invalid-geometry', detail: `addedIds 含候选模型里没有的件 ${id}` };
    const info = roundUnitCell(part, catalog);
    if (info.error) return { error: info.error, detail: `新增件 ${id}` };
    const [x, y, z] = info.cell;
    const key = `${x},${y},${z}`;
    if (seen.has(key)) return { error: 'not-round-substitution', detail: `同一格两颗圆板 ${key}` };
    seen.add(key);
    if (x < 0 || z < 0 || x + 1 > grid.xStuds || z + 1 > grid.zStuds || y < 0 || y + 1 > grid.yPlates) {
      return { error: 'out-of-grid', detail: `圆板格 ${key} 越出网格` };
    }
    cells.push({ x, y, z, partId: id });
  }
  return { cells };
}

// ───────────────────────── 实体形状（真实多盒 / 圆柱）────────────────────────

function shapeBounds(shape) {
  if (shape.kind === 'box') return [shape.lo, shape.hi];
  return [
    [shape.cx - shape.r, shape.y0, shape.cz - shape.r],
    [shape.cx + shape.r, shape.y1, shape.cz + shape.r],
  ];
}

/** 零件表 → 真实实体形状（保留件 `partBoxes` 多盒 / 方图圆件圆柱），带 partId 供精确过滤。 */
function buildShapes(parts, catalog) {
  const shapes = [];
  for (const part of parts) {
    const def = catalog.parts[part.part];
    if (!def) throw fail('invalid-geometry', `目录缺少零件 ${part.part}`);
    if (def.occupies === false) continue;
    if (squareRoundDef(def) && Array.isArray(part.at) && part.at.length === 3
      && part.at.every(Number.isInteger) && (part.up ?? '+y') === '+y'
      && rotOk(part.rot ?? 0) && !part.pose) {
      const s = Number(def.size[0]);
      const h = Number(def.h);
      shapes.push({
        kind: 'cyl',
        partId: part.id,
        cx: part.at[0] + s / 2,
        cz: part.at[2] + s / 2,
        r: s / 2,
        y0: part.at[1] * PLATE,
        y1: (part.at[1] + h) * PLATE,
      });
      if (shapes.length > MAX_SHAPES) throw fail('budget-exceeded', `实体形状超过 ${MAX_SHAPES}`);
      continue;
    }
    let raw;
    try {
      raw = partBoxes(part, def);
    } catch {
      throw fail('invalid-geometry', `零件 ${part.id} 的包围盒无法计算`);
    }
    if (!Array.isArray(raw)) throw fail('invalid-geometry', `零件 ${part.id} 的包围盒不是数组`);
    for (const b of raw) {
      const nums = [b?.x0, b?.x1, b?.y0, b?.y1, b?.z0, b?.z1];
      if (!nums.every(Number.isFinite)) throw fail('invalid-geometry', `零件 ${part.id} 的盒非法`);
      if (b.x1 < b.x0 - EPS || b.y1 < b.y0 - EPS || b.z1 < b.z0 - EPS) {
        throw fail('invalid-geometry', `零件 ${part.id} 的盒反向`);
      }
      if (!(b.x1 > b.x0 + EPS && b.y1 > b.y0 + EPS && b.z1 > b.z0 + EPS)) continue;
      shapes.push({ kind: 'box', partId: part.id, lo: [b.x0, b.y0 * PLATE, b.z0], hi: [b.x1, b.y1 * PLATE, b.z1] });
      if (shapes.length > MAX_SHAPES) throw fail('budget-exceeded', `实体形状超过 ${MAX_SHAPES}`);
    }
  }
  return shapes;
}

// ───────────────────────── 求交 / 包含 ─────────────────────────

/** 射线与轴对齐盒求交（只认前方 t > 0 的交点）。 */
function slabHit(origin, dir, shape) {
  let t0 = -Infinity, t1 = Infinity;
  for (let i = 0; i < 3; i++) {
    const lo = shape.lo[i], hi = shape.hi[i];
    if (Math.abs(dir[i]) < 1e-12) {
      if (origin[i] < lo || origin[i] > hi) return false;
      continue;
    }
    const a = (lo - origin[i]) / dir[i], b = (hi - origin[i]) / dir[i];
    const enter = Math.min(a, b), exit = Math.max(a, b);
    if (enter > t0) t0 = enter;
    if (exit < t1) t1 = exit;
    if (t0 > t1) return false;
  }
  return t1 > 0;
}

/** 射线与竖直圆柱（圆件真实几何）求交（只认前方 t > 0 的交点）。 */
function cylinderHit(origin, dir, shape) {
  const oy = origin[1], dy = dir[1];
  let ty0 = 0, ty1 = Infinity;
  if (Math.abs(dy) < 1e-12) {
    if (oy < shape.y0 || oy > shape.y1) return false;
  } else {
    const a = (shape.y0 - oy) / dy, b = (shape.y1 - oy) / dy;
    ty0 = Math.min(a, b);
    ty1 = Math.max(a, b);
  }
  const ox = origin[0] - shape.cx, oz = origin[2] - shape.cz;
  const dx = dir[0], dz = dir[2];
  const A = dx * dx + dz * dz;
  if (A < 1e-12) {
    if (ox * ox + oz * oz > shape.r * shape.r) return false;
    return ty1 > 0 && Math.max(ty0, 0) <= ty1;
  }
  const B = 2 * (ox * dx + oz * dz);
  const C = ox * ox + oz * oz - shape.r * shape.r;
  const disc = B * B - 4 * A * C;
  if (disc < 0) return false;
  const root = Math.sqrt(disc);
  const t0 = (-B - root) / (2 * A), t1 = (-B + root) / (2 * A);
  const enter = Math.max(t0, ty0), exit = Math.min(t1, ty1);
  return exit > 0 && enter <= exit;
}

/** 点是否在盒内（半开区间，边界算内：保守地少报「留空」）。 */
function pointInBox(point, shape) {
  return point[0] >= shape.lo[0] - EPS && point[0] <= shape.hi[0] + EPS
    && point[1] >= shape.lo[1] - EPS && point[1] <= shape.hi[1] + EPS
    && point[2] >= shape.lo[2] - EPS && point[2] <= shape.hi[2] + EPS;
}

function pointInCyl(point, shape) {
  if (point[1] < shape.y0 - EPS || point[1] > shape.y1 + EPS) return false;
  const dx = point[0] - shape.cx, dz = point[2] - shape.cz;
  return dx * dx + dz * dz <= shape.r * shape.r + EPS;
}

const rayHitShape = (origin, dir, shape) => (shape.kind === 'box'
  ? slabHit(origin, dir, shape) : cylinderHit(origin, dir, shape));
const pointInShape = (point, shape) => (shape.kind === 'box'
  ? pointInBox(point, shape) : pointInCyl(point, shape));

/** 3D 体素桶（方向无关，只建一次）：给「点是否落在实体里」用。 */
function buildPointIndex(shapes, cost) {
  const map = new Map();
  let inserts = 0;
  for (let i = 0; i < shapes.length; i++) {
    const [lo, hi] = shapeBounds(shapes[i]);
    const x0 = Math.floor(lo[0]), x1 = Math.floor(hi[0]);
    const y0 = Math.floor(lo[1] / PLATE), y1 = Math.floor(hi[1] / PLATE + EPS);
    const z0 = Math.floor(lo[2]), z1 = Math.floor(hi[2]);
    for (let y = y0; y <= y1; y++) {
      for (let z = z0; z <= z1; z++) {
        for (let x = x0; x <= x1; x++) {
          const key = `${x},${y},${z}`;
          const list = map.get(key);
          if (list) list.push(i); else map.set(key, [i]);
          if (++inserts > MAX_POINT_INSERTS) throw fail('budget-exceeded', '3D 体素桶插入超限');
        }
      }
    }
  }
  cost.pointInserts += inserts;
  return map;
}

/**
 * 相机平面 2D 桶：以 `(p - camCenter)·u_axis / v_axis` 为坐标按 `PLANE_CELL` 分格，把每个形状的
 * **保守**投影 AABB 插进去。正交相机下「射线命中某形状 ⇒ 起点落在该形状投影 AABB 内」，
 * 所以起点那一格里的列表是可能命中者的**超集**，再用精确求交过滤 —— 不漏也不假。
 */
function buildPlaneIndex(cam, shapes, cost) {
  const map = new Map();
  let inserts = 0;
  for (let i = 0; i < shapes.length; i++) {
    const [lo, hi] = shapeBounds(shapes[i]);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let c = 0; c < 8; c++) {
      const point = [c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2]];
      const [u, v] = planeUV(cam, point);
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    const iu0 = Math.floor(u0 / PLANE_CELL), iu1 = Math.floor(u1 / PLANE_CELL);
    const iv0 = Math.floor(v0 / PLANE_CELL), iv1 = Math.floor(v1 / PLANE_CELL);
    for (let iv = iv0; iv <= iv1; iv++) {
      for (let iu = iu0; iu <= iu1; iu++) {
        const key = `${iu},${iv}`;
        const list = map.get(key);
        if (list) list.push(i); else map.set(key, [i]);
        if (++inserts > MAX_PLANE_INSERTS) throw fail('budget-exceeded', '2D 平面桶插入超限');
      }
    }
  }
  cost.planeInserts += inserts;
  return map;
}

/** 沿 `dir` 从 `start` 出发是否撞到（过滤后的）实体：先在 2D 桶里取超集，再精确求交。 */
function rayHits(ctx, start, dir, cost) {
  const { planeIndex, shapes, cam, exclude, extra } = ctx;
  const dx = start[0] - cam.cx, dy = start[1] - cam.cy, dz = start[2] - cam.cz;
  const u = (dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2]) / PLANE_CELL;
  const v = (dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2]) / PLANE_CELL;
  const list = planeIndex.get(`${Math.floor(u)},${Math.floor(v)}`);
  if (list) {
    for (let k = 0; k < list.length; k++) {
      const shape = shapes[list[k]];
      if (exclude !== null && exclude.has(shape.partId)) continue;
      cost.shapeTests++;
      cost.work++;
      if (rayHitShape(start, dir, shape)) return true;
    }
  }
  if (extra !== null) {
    for (let k = 0; k < extra.length; k++) {
      const shape = extra[k];
      if (exclude !== null && exclude.has(shape.partId)) continue;
      cost.shapeTests++;
      cost.work++;
      if (rayHitShape(start, dir, shape)) return true;
    }
  }
  return false;
}

/** 点是否在（过滤后的）实体内部：3D 体素桶取超集，再精确包含判定。 */
function pointIn(ctx, point, cost) {
  const { pointIndex, shapes, exclude, extra } = ctx;
  const cx = Math.floor(point[0]), cy = Math.floor(point[1] / PLATE), cz = Math.floor(point[2]);
  const list = pointIndex.get(`${cx},${cy},${cz}`);
  if (list) {
    for (let k = 0; k < list.length; k++) {
      const shape = shapes[list[k]];
      if (exclude !== null && exclude.has(shape.partId)) continue;
      cost.shapeTests++;
      cost.work++;
      if (pointInShape(point, shape)) return true;
    }
  }
  if (extra !== null) {
    for (let k = 0; k < extra.length; k++) {
      const shape = extra[k];
      if (exclude !== null && exclude.has(shape.partId)) continue;
      cost.shapeTests++;
      cost.work++;
      if (pointInShape(point, shape)) return true;
    }
  }
  return false;
}

/**
 * 该模型是否**覆盖**这个点：点在实体内部 ∨ 沿朝相机（`+dir`）撞到实体 ∨ 沿背离相机（`-dir`）
 * 撞到实体。后两项分别对应 21-A 的「真实前方遮挡」与「后方填充（含紧邻下层）」。
 */
function covered(ctx, point, dir, cost) {
  if (pointIn(ctx, point, cost)) return true;
  if (rayHits(ctx, point, dir, cost)) return true;
  return rayHits(ctx, point, [-dir[0], -dir[1], -dir[2]], cost);
}

// ───────────────────────── 投影（零滚转正交相机）────────────────────────

/** 世界点 → 相机平面坐标（以 `cam` 中心为原点，单位：格）。 */
function planeUV(cam, point) {
  const dx = point[0] - cam.cx, dy = point[1] - cam.cy, dz = point[2] - cam.cz;
  return [
    dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2],
    dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2],
  ];
}

/** 世界点 → 像素（`projectVoxelToView` 的 ndc 分支同式；只用于自检与诊断）。 */
function uvToPixel(cam, uv, size) {
  return [((uv[0] / cam.hw) + 1) * 0.5 * (size - 1), (1 - (uv[1] / cam.hh)) * 0.5 * (size - 1)];
}

/** 一幅相机的「像素 / 世界单位」（正交、正方形画幅，两轴同尺度）。 */
const pxScaleOf = (panoramaHw, level, size) => (size - 1) / (2 * panoramaHw / level);

/** 一个圆板格在取景里的保守外框：整格名义外接盒 + 顶面以上的凸点余量（同 23-A）。 */
function cellFrameBox(x, y, z) {
  return { lo: [x, y * PLATE, z], hi: [x + 1, (y + 1) * PLATE + STUD_PLATE * PLATE, z + 1] };
}

/** 一组格在某个相机平面上的投影 AABB（相对该相机中心）。 */
function groupUVBox(cam, cells) {
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const cell of cells) {
    const { lo, hi } = cellFrameBox(cell.x, cell.y, cell.z);
    for (let c = 0; c < 8; c++) {
      const point = [c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2]];
      const [u, v] = planeUV(cam, point);
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
  }
  return { u0, u1, v0, v1 };
}

/** 安全边距占半幅的比例：相对下限（6%）与像素下限（`SAFETY_PX`）取大。 */
const padFraction = (size) => Math.max(MARGIN_REL, (SAFETY_PX * 2) / (size - 1));

/** 候选组是否**整组**进窗口：两轴都在 `hw - pad` 之内（部分入镜不算）。 */
function fitsWindow(box, centerU, centerV, hw, pad) {
  const reach = hw - pad;
  if (!(reach > 0)) return false;
  return Math.max(Math.abs(box.u0 - centerU), Math.abs(box.u1 - centerU)) <= reach + EPS
    && Math.max(Math.abs(box.v0 - centerV), Math.abs(box.v1 - centerV)) <= reach + EPS;
}

// ───────────────────────── 逐件可辨信息（预测）────────────────────────

/**
 * 顶面圆盘在相机平面上的投影短轴（世界单位）。水平圆盘投影为椭圆：长轴 = 直径、
 * 短轴 = 直径·|sin(el)| —— 与相机方位无关，只与俯角有关。
 */
function topDiscMinorWorld(dir) {
  return 2 * CIRCLE_R * Math.abs(dir[1]);
}

/** 角隙在像面上的投影宽度（世界单位；乘 `pxScaleOf` 得像素）。 */
function gapWorld(cam, cell, sx, sz) {
  const cx = cell.x + 0.5, cz = cell.z + 0.5;
  const y = (cell.y + 0.5) * PLATE;
  const ux = sx / Math.SQRT2, uz = sz / Math.SQRT2;
  const near = planeUV(cam, [cx + ux * CIRCLE_R, y, cz + uz * CIRCLE_R]);
  const far = planeUV(cam, [cx + ux * SQUARE_CORNER_R, y, cz + uz * SQUARE_CORNER_R]);
  return Math.hypot(far[0] - near[0], far[1] - near[1]);
}

/**
 * 逐件可见的圆板顶面：顶面圆盘取样，沿 `+dir`（朝相机）打第一条射线，撞到别的实体就算不可见。
 * 透明件一律按实体遮挡（保守）。返回 `{ visible, total }`。
 */
function measurePartTop({ cell, ctx, dir, cost }) {
  const cx = cell.x + 0.5, cz = cell.z + 0.5;
  const top = (cell.y + 1) * PLATE;
  const y = top - 0.02 * PLATE;
  const exclude = new Set(ctx.exclude);
  exclude.add(cell.partId);
  const local = { ...ctx, exclude };
  const facing = dir[1]; // dot([0,1,0], dir)
  let visible = 0, total = 0;
  for (const ring of PART_SAMPLES) {
    for (let i = 0; i < ring.n; i++) {
      total++;
      cost.work += 2;
      if (facing <= MIN_TOP_FACING) continue; // 顶面背向相机：不编造可见
      const a = (2 * Math.PI * i) / ring.n;
      const point = [cx + Math.cos(a) * ring.t * CIRCLE_R, y, cz + Math.sin(a) * ring.t * CIRCLE_R];
      if (rayHits(local, point, dir, cost)) continue;
      visible++;
    }
  }
  return { visible, total };
}

/**
 * 一颗圆板的四个角隙里「几何上可归因」的角数与其投影宽度（世界单位）。分辨率门槛（`MIN_GAP_PX`）
 * 在给定倍率时再折算，因此这里只算与倍率无关的部分。
 * 返回 `{ attributable, widths }`。
 */
function measureCorners({ cell, before, after, dir, cost }) {
  const y = (cell.y + 0.5) * PLATE;
  const cx = cell.x + 0.5, cz = cell.z + 0.5;
  const widths = [];
  let attributable = 0;
  for (const [sx, sz] of CORNERS) {
    cost.work += 4;
    const gap = [cx + sx * GAP_AXIS, y, cz + sz * GAP_AXIS];
    const inner = [cx + sx * INNER_AXIS, y, cz + sz * INNER_AXIS];
    // ① 方板假设下这里确实是实体（否则不是「方板占据、圆板留空」的差异区）。
    if (!covered(before, gap, dir, cost)) continue;
    // ② 圆板假设下这里没有被前方遮挡 / 后方填充 / 相邻圆柱填死 —— 否则不可测（不是反证）。
    if (covered(after, gap, dir, cost)) continue;
    // ③ 内点在两个假设里都是实体（局部对照）。
    if (!covered(before, inner, dir, cost) || !covered(after, inner, dir, cost)) continue;
    attributable++;
    widths.push(gapWorld(after.cam, cell, sx, sz));
  }
  return { attributable, widths };
}

/**
 * 一颗圆板在给定（方向, 倍率）下是否有可辨信息：顶面看得清 ∨ 至少两个角隙够宽够干净。
 * 返回 `{ informative, topOk, topMinPx, arcOk, arcCorners }`。
 */
function partInformative(geom, level, pxScale) {
  const topMinPx = geom.minorWorld * pxScale;
  const topOk = geom.topEnough && topMinPx >= MIN_PART_DIAM_PX - EPS;
  let arcCorners = 0;
  for (const w of geom.widths) if (w * pxScale >= MIN_GAP_PX - EPS) arcCorners++;
  const arcOk = arcCorners >= MIN_GAP_CORNERS;
  return { informative: topOk || arcOk, topOk, topMinPx: round4(topMinPx), arcOk, arcCorners };
}

// ───────────────────────── 主入口 ─────────────────────────

/**
 * 联合搜索「三个方向 × 窗口中心 × 倍率」，给出固定预算的 3 张独立 1280 真特写。
 *
 * @param {object} input
 * @param {object} input.model       改动前的完整基线模型 `{ parts }`
 * @param {object} input.catalog     `{ parts, colors? }`（真实目录）
 * @param {object} input.grid        原始诊断网格（只用 `xStuds/yPlates/zStuds` 与 `colorViews`
 *                                   的 `photoId` / `cam.dir`，**不读任何像素**）
 * @param {Array<object>} input.candidates 已冻结的 round 完整候选（会再按 `physical.valid` 与
 *        「1×1 圆板整格替换」筛一遍，不合格的进 `diagnostics.skipped`）
 * @param {number} [input.size=1280] 特写画幅边长（正方形）
 * @returns {{shots:Array<{photoId:string,az:number,el:number,size:number,cam:object,
 *            zoom:number,coveredIds:string[]}>, diagnostics:object}}
 */
export function planActiveRoundShots(input = {}) {
  if (!isPlainObject(input)) {
    throw fail('invalid-input', '参数必须是 { model, catalog, grid, candidates, size }');
  }
  const { model, catalog, grid, candidates, size = 1280 } = input;
  checkModel(model, 'model');
  checkCatalog(catalog);
  checkGrid(grid);
  checkSize(size);
  if (!Array.isArray(candidates)) throw fail('invalid-input', 'candidates 必须是数组');
  if (candidates.length > MAX_CANDIDATES) throw fail('budget-exceeded', `候选数超过 ${MAX_CANDIDATES}`);

  const cost = {
    work: 0, shapeTests: 0, planeInserts: 0, pointInserts: 0,
    surfaceSamples: 0, cornerEvals: 0, windowsBuilt: 0, triplesEvaluated: 0, picksEvaluated: 0,
  };
  const skipped = [];
  const warnings = [];
  const modelPartIds = new Set(model.parts.map((p) => p.id));
  const targets = [];
  const seenCandIds = new Set();
  for (let i = 0; i < candidates.length; i++) {
    const cand = candidates[i];
    if (!isPlainObject(cand)) throw fail('invalid-input', `candidates[${i}] 必须是对象`);
    if (!isId(cand.id)) throw fail('invalid-input', `candidates[${i}].id 必须是非空字符串`);
    if (seenCandIds.has(cand.id)) throw fail('invalid-input', `候选 id 重复: ${cand.id}`);
    seenCandIds.add(cand.id);
    if (cand.kind !== 'round') {
      throw fail('invalid-input', `候选 ${cand.id} 的 kind 必须是 'round'（收到 ${String(cand.kind)}）`);
    }
    checkModel(cand.model, `候选 ${cand.id}.model`);
    const physical = cand.physical;
    if (!isPlainObject(physical) || physical.valid !== true) {
      const reasons = Array.isArray(physical?.reasons)
        ? physical.reasons.filter((r) => typeof r === 'string' && r.trim()).slice(0, 4) : [];
      skipped.push({
        id: cand.id,
        reason: 'physical-invalid',
        detail: reasons.length ? reasons.join('; ') : 'physical.valid !== true',
      });
      continue;
    }
    const info = roundCellsOf(cand, catalog, grid);
    if (info.error) {
      if (info.error === 'budget-exceeded') throw fail('budget-exceeded', `候选 ${cand.id}：${info.detail}`);
      skipped.push({ id: cand.id, reason: info.error, detail: info.detail ?? '' });
      continue;
    }
    const removedIds = Array.isArray(cand.removedIds) ? cand.removedIds.filter(isId) : [];
    const missingRemoved = removedIds.filter((id) => !modelPartIds.has(id));
    if (missingRemoved.length) {
      warnings.push({
        id: cand.id,
        reason: 'removed-id-not-in-model',
        detail: `被拆件 ${missingRemoved.slice(0, 4).join(', ')} 不在 model.parts 里（不当作已拆走）`,
      });
    }
    targets.push({ id: cand.id, cells: info.cells, removedIds, addedIds: info.cells.map((c) => c.partId) });
  }

  // 已注册原图：只读 photoId 与方向（不读像素 / mask / 颜色），用于「同向原图排除」与 id 去重。
  const originalIds = new Set();
  const originalDirs = [];
  const colorViews = Array.isArray(grid.colorViews) ? grid.colorViews : [];
  for (const view of colorViews) {
    if (!view || !isId(view.photoId)) continue;
    originalIds.add(view.photoId);
    const d = unitDir(view.cam?.dir ?? view.dir);
    if (d) originalDirs.push({ photoId: view.photoId, dir: d });
  }

  const baseDiagnostics = {
    mode: 'predicted-geometry-only',
    readPhotoPixels: false,
    usedHistoricalScores: false,
    usedReferences: false,
    size,
    shotCount: SHOT_COUNT,
    zoomLevels: [...ZOOM_LEVELS],
    selectionOrder: [...SELECTION_ORDER],
    constraints: {
      noncollinearCos: NONCOLLINEAR_COS,
      originalSameDirectionCos: ORIGINAL_SAME_COS,
      marginRelative: MARGIN_REL,
      marginMinPixels: SAFETY_PX,
      studPlateMargin: STUD_PLATE,
      minVisibleFraction: MIN_VISIBLE_FRAC,
      minVisibleSamples: MIN_VISIBLE_SAMPLES,
      minTopFacing: MIN_TOP_FACING,
      minPartDiameterPx: MIN_PART_DIAM_PX,
      minGapPx: MIN_GAP_PX,
      minGapCorners: MIN_GAP_CORNERS,
      capHwEqualsHh: true,
      centerTranslation: '仅相机 u/v 平面（方向由 makeRetakeCamera 的 az/el 决定）',
      wholeGroupInFrame: true,
      budget: SHOT_COUNT,
      zoomStrictlyGreaterThanOne: true,
    },
    skipped,
    warnings,
    limitations: [
      '预测不是支持率：只看冻结模型可见几何，不读照片像素，也不预测真实对比度 / 光照 / 噪声；'
        + '「完整入镜且逐件几何有信息」只是必要条件',
      '圆件按标称内切圆柱 r=0.5、方板按整格名义盒；取景外框用整格外接盒 + 凸点余量，对圆板是保守超集',
      '透明件一律按实体遮挡（保守：宁可少报可见，绝不假设透光）；凸点只贡献高度余量，不参与遮挡',
      '方向 × 窗口 × 倍率是**有限两段式搜索**（方向三元组穷举 + 前若干组精修窗口），不保证全局最优',
      '三张倍率各自独立，不保证三张同倍率；未被覆盖的候选只能退回全景观测',
    ],
  };

  if (!targets.length) {
    const reason = candidates.length === 0 ? 'no-round-candidates' : 'no-qualified-round-candidates';
    return {
      shots: [],
      diagnostics: {
        ...baseDiagnostics,
        applicable: false,
        reason,
        note: `${reason === 'no-round-candidates'
          ? '输入没有任何圆板候选'
          : '输入候选里没有物理有效且几何可识别的 1×1 圆板整格替换（逐条见 skipped）'}：`
          + '没有可特写的目标，shots 为空数组（空输入不是错误，是不适用）。',
        counts: { input: candidates.length, qualified: 0, skipped: skipped.length },
        cost,
      },
    };
  }

  const n = targets.length;
  const panoramaCam = (az, el) => makeRetakeCamera({ dims: dimsOf(grid), az, el, size });

  // ── 1. 方向池：retakePoses() 的 72 个方向，去掉「同向原图」与非法机位 ───────────
  const poseList = retakePoses();
  if (!Array.isArray(poseList) || poseList.length !== 72) {
    throw fail('invalid-input', `retakePoses() 必须返回 72 个标准方向（收到 ${poseList?.length}）`);
  }
  const directions = [];
  const excludedDirections = [];
  for (let i = 0; i < poseList.length; i++) {
    const pose = poseList[i];
    if (!isPlainObject(pose) || !isId(pose.photoId) || !isFiniteNum(pose.az) || !isFiniteNum(pose.el)
      || Math.abs(pose.el) > 90) {
      throw fail('invalid-input', `retakePoses()[${i}] 非法`);
    }
    const cam = panoramaCam(pose.az, pose.el);
    const dir = unitDir(cam.dir);
    if (!dir) throw fail('invalid-geometry', `方向 ${pose.photoId} 的视线为零向量`);
    let maxOriginalDot = 0;
    let sameAs = null;
    for (const o of originalDirs) {
      const d = absDot(dir, o.dir);
      if (d > maxOriginalDot) { maxOriginalDot = d; sameAs = o.photoId; }
    }
    const row = {
      index: i, photoId: pose.photoId, az: pose.az, el: pose.el, cam, dir, maxOriginalDot, sameAs,
    };
    if (maxOriginalDot > ORIGINAL_SAME_COS + EPS) {
      excludedDirections.push({
        photoId: pose.photoId, az: pose.az, el: pose.el,
        reason: 'collinear-with-original-view',
        maxOriginalAbsDot: round4(maxOriginalDot), originalPhotoId: sameAs,
        detail: `与原图 ${sameAs} 的归一化 |dot| = ${round4(maxOriginalDot)} > ${ORIGINAL_SAME_COS}`
          + '：构成不了 22-C 要求的非共线对，近似重复取景不增加独立信息',
      });
      continue;
    }
    directions.push(row);
  }

  // 排除后不足 3 个方向：按「与原图最大 |dot| 升序」放宽补足（显式记录，不静默）。
  const relaxed = [];
  if (directions.length < SHOT_COUNT) {
    const pool = excludedDirections
      .map((e) => ({ e, row: null }))
      .sort((a, b) => (a.e.maxOriginalAbsDot !== b.e.maxOriginalAbsDot
        ? a.e.maxOriginalAbsDot - b.e.maxOriginalAbsDot : a.e.photoId < b.e.photoId ? -1 : 1));
    for (const { e } of pool) {
      if (directions.length >= SHOT_COUNT) break;
      const idx = poseList.findIndex((p) => p.photoId === e.photoId);
      const pose = poseList[idx];
      const cam = panoramaCam(pose.az, pose.el);
      const dir = unitDir(cam.dir);
      directions.push({
        index: idx, photoId: pose.photoId, az: pose.az, el: pose.el, cam, dir,
        maxOriginalDot: e.maxOriginalAbsDot, sameAs: e.originalPhotoId, relaxed: true,
      });
      relaxed.push(e);
    }
    // 被补足的方向不再是「排除」，从排除清单里拿掉（保持两处不重复计数）。
    const relaxedIds = new Set(relaxed.map((e) => e.photoId));
    excludedDirections.length = 0;
    for (let i = 0; i < pool.length; i++) {
      const e = pool[i].e;
      if (!relaxedIds.has(e.photoId)) excludedDirections.push(e);
    }
    if (relaxed.length) {
      warnings.push({
        reason: 'original-direction-exclusion-relaxed',
        detail: `排除同向原图方向后只剩 ${directions.length - relaxed.length} 个可选方向，`
          + `放宽补入 ${relaxed.map((r) => r.photoId).join(', ')}（它们是离原图方向最远的被排除项）`,
      });
    }
  }
  if (!directions.length) throw fail('invalid-geometry', '方向池为空（无法规划任何特写）');

  const dirCount = directions.length;
  // 两两非共线关系（方向由 az/el 决定，与窗口/倍率无关）。
  const relays = new Array(dirCount * dirCount).fill(false);
  const dotCache = new Float64Array(dirCount * dirCount).fill(1);
  for (let a = 0; a < dirCount; a++) {
    for (let b = a + 1; b < dirCount; b++) {
      const d = absDot(directions[a].dir, directions[b].dir);
      dotCache[a * dirCount + b] = d;
      dotCache[b * dirCount + a] = d;
      relays[a * dirCount + b] = d <= NONCOLLINEAR_COS + EPS;
      relays[b * dirCount + a] = relays[a * dirCount + b];
    }
  }

  // ── 2. 基线实体 / 点桶 / 每个候选的新圆板实体 ────────────────────────────────
  const baseShapes = buildShapes(model.parts, catalog);
  const pointIndex = buildPointIndex(baseShapes, cost);
  const candModelById = new Map(candidates.map((c) => [c.id, c.model]));
  const addedShapesById = new Map();
  let partCount = 0;
  for (const target of targets) {
    const parts = candModelById.get(target.id)?.parts ?? [];
    const byId = new Map(parts.map((p) => [p.id, p]));
    addedShapesById.set(target.id, buildShapes(target.addedIds.map((id) => byId.get(id)).filter(Boolean), catalog));
    partCount += target.cells.length;
  }

  // ── 3. 自适应方向剪枝（只在估算超预算时启用，按解析代理分确定性截断）──────────
  const perQuery = 2 + Math.ceil(Math.max(1, baseShapes.length) / 50);
  const estimateWork = dirCount * partCount * 29 * perQuery;
  let directionsUsed = directions.slice();
  let prunedByBudget = 0;
  if (estimateWork > MAX_WORK && dirCount > MIN_DIRECTIONS) {
    const keep = Math.min(dirCount, Math.max(MIN_DIRECTIONS, Math.floor(dirCount * MAX_WORK / estimateWork)));
    const proxy = directions.map((row, idx) => {
      let score = 0;
      for (const target of targets) {
        for (const cell of target.cells) {
          for (const [sx, sz] of CORNERS) {
            if (sx * row.dir[0] + sz * row.dir[2] > 0) score += 1;
          }
        }
      }
      return { row, idx, score };
    });
    proxy.sort((a, b) => (a.score !== b.score ? b.score - a.score : a.idx - b.idx));
    const keptIdx = new Set(proxy.slice(0, keep).map((p) => p.idx));
    directionsUsed = directions.filter((_, idx) => keptIdx.has(idx));
    prunedByBudget = dirCount - directionsUsed.length;
  }
  const usedCount = directionsUsed.length;
  // 方向池下标（`relays` / `dotCache` 的键）与「本模块实际使用顺序」下标分开：
  // 预算剪枝会打乱两者，绝不能混用。
  const usedDirIdx = directionsUsed.map((row) => directions.indexOf(row));
  if (usedDirIdx.some((v) => v < 0)) throw fail('invalid-geometry', '方向池下标映射失败（内部错误）');

  // ── 4. 逐（方向, 候选）预测：顶面可见 + 角隙可归因 + 投影分辨率 ─────────────────
  const geom = directionsUsed.map((row) => {
    const planeIndex = buildPlaneIndex(row.cam, baseShapes, cost);
    const baseCtx = {
      planeIndex, pointIndex, shapes: baseShapes, cam: row.cam, exclude: new Set(), extra: null,
    };
    const minorWorld = topDiscMinorWorld(row.dir);
    const perTarget = targets.map((target) => {
      const addedShapes = addedShapesById.get(target.id);
      const afterCtx = {
        planeIndex, pointIndex, shapes: baseShapes, cam: row.cam,
        exclude: new Set(target.removedIds), extra: addedShapes,
      };
      const perPart = target.cells.map((cell) => {
        const top = measurePartTop({ cell, ctx: afterCtx, dir: row.dir, cost });
        cost.surfaceSamples += top.total;
        const topEnough = top.visible >= MIN_VISIBLE_SAMPLES
          && (top.total ? top.visible / top.total : 0) >= MIN_VISIBLE_FRAC;
        const corners = measureCorners({ cell, before: baseCtx, after: afterCtx, dir: row.dir, cost });
        cost.cornerEvals += CORNERS.length;
        return {
          visible: top.visible,
          total: top.total,
          fraction: round4(top.total ? top.visible / top.total : 0),
          topEnough,
          minorWorld,
          attributable: corners.attributable,
          widths: corners.widths,
        };
      });
      return perPart;
    });
    if (cost.work > MAX_WORK) throw fail('budget-exceeded', `几何预测工作量超过 ${MAX_WORK}`);
    return { row, planeIndex, perTarget };
  });

  // 每个（方向, 倍率）下的逐件 / 整组信息掩码与倍率相关的解析量。
  const levelInfo = geom.map((g) => ZOOM_LEVELS.map((level) => {
    const panoramaHw = g.row.cam.hw;
    const pxScale = pxScaleOf(panoramaHw, level, size);
    const anyMask = new Uint8Array(n);
    const allMask = new Uint8Array(n);
    const parts = [];
    const partCounts = new Int32Array(n);
    let infoCount = 0;
    for (let j = 0; j < n; j++) {
      const perPart = g.perTarget[j];
      let any = false, all = true, cnt = 0;
      const partFlags = [];
      for (const part of perPart) {
        const info = partInformative(part, level, pxScale);
        partFlags.push({ ...info, attributable: part.attributable, fraction: part.fraction });
        if (info.informative) { any = true; cnt++; infoCount++; } else all = false;
      }
      if (any) anyMask[j] = 1;
      if (any && all) allMask[j] = 1;
      partCounts[j] = cnt;
      parts.push(partFlags);
    }
    return { level, pxScale, anyMask, allMask, parts, partCounts, infoCount };
  }));

  // ── 5. 每个方向的窗口（单组 / 邻近前缀并集），按倍率桶截断 ────────────────────
  const padFrac = padFraction(size);
  const poseWindows = geom.map((g, k) => {
    const panoramaHw = g.row.cam.hw;
    const boxes = targets.map((t) => groupUVBox(g.row.cam, t.cells));
    const centers = boxes.map((b) => [(b.u0 + b.u1) / 2, (b.v0 + b.v1) / 2]);
    const all = [];
    const perLevel = ZOOM_LEVELS.map(() => []);
    for (let li = 0; li < ZOOM_LEVELS.length; li++) {
      const level = ZOOM_LEVELS[li];
      const hw = panoramaHw / level;
      const pad = padFrac * hw;
      const info = levelInfo[k][li];
      const byKey = new Map();
      for (let anchor = 0; anchor < n; anchor++) {
        const order = [];
        for (let j = 0; j < n; j++) {
          if (j === anchor) continue;
          const dx = centers[j][0] - centers[anchor][0];
          const dy = centers[j][1] - centers[anchor][1];
          order.push({ j, d2: dx * dx + dy * dy });
        }
        order.sort((a, b) => (a.d2 !== b.d2 ? a.d2 - b.d2 : a.j - b.j));
        let u0 = boxes[anchor].u0, u1 = boxes[anchor].u1;
        let v0 = boxes[anchor].v0, v1 = boxes[anchor].v1;
        for (let step = 0; step <= Math.min(order.length, MAX_UNION - 1); step++) {
          if (step > 0) {
            const { j } = order[step - 1];
            u0 = Math.min(u0, boxes[j].u0); u1 = Math.max(u1, boxes[j].u1);
            v0 = Math.min(v0, boxes[j].v0); v1 = Math.max(v1, boxes[j].v1);
          }
          const centerU = (u0 + u1) / 2;
          const centerV = (v0 + v1) / 2;
          // 并集是否还装得下：装不下就停（并集只会变大，单调）。
          if (!fitsWindow({ u0, u1, v0, v1 }, centerU, centerV, hw, pad)) break;
          const key = `${level}|${round4(centerU)}|${round4(centerV)}`;
          if (byKey.has(key)) { cost.windowsBuilt++; continue; }
          const covMask = new Uint8Array(n);
          const covered = [];
          for (let j = 0; j < n; j++) {
            if (fitsWindow(boxes[j], centerU, centerV, hw, pad)) { covered.push(j); covMask[j] = 1; }
          }
          if (!covered.length) { cost.windowsBuilt++; continue; }
          let infoTargets = 0, allPartsTargets = 0, partInfoSum = 0;
          for (const j of covered) {
            if (info.anyMask[j]) infoTargets++;
            if (info.allMask[j]) allPartsTargets++;
            partInfoSum += info.partCounts[j];
          }
          const win = {
            key, level, li, hw, centerU, centerV, covered, covMask,
            infoTargets, allPartsTargets, partInfoSum, fallback: false,
          };
          byKey.set(key, win);
          all.push(win);
          cost.windowsBuilt++;
        }
      }
      const bucket = [...byKey.values()];
      bucket.sort((a, b) => {
        if (a.infoTargets !== b.infoTargets) return b.infoTargets - a.infoTargets;
        if (a.allPartsTargets !== b.allPartsTargets) return b.allPartsTargets - a.allPartsTargets;
        if (a.covered.length !== b.covered.length) return b.covered.length - a.covered.length;
        return a.key < b.key ? -1 : (a.key > b.key ? 1 : 0);
      });
      perLevel[li] = bucket.slice(0, WINDOWS_PER_LEVEL);
      if (!perLevel[li].length) {
        // 该（方向, 倍率）下没有任何候选组装得下：不在这里伪造窗口（最小倍率都装不下时，
        // 换倍率也不会更好；方向级的兜底在下面统一处理）。
      }
    }
    let kept = perLevel.flat();
    const dropped = all.length - kept.length;
    if (!kept.length) {
      // 方向级兜底：以「半跨最小」的那一组为中心、最小倍率；如实记为未覆盖任何候选。
      let pick = 0;
      let bestHalf = Infinity;
      for (let j = 0; j < n; j++) {
        const box = boxes[j];
        const half = Math.max((box.u1 - box.u0) / 2, (box.v1 - box.v0) / 2);
        if (half < bestHalf - EPS) { bestHalf = half; pick = j; }
      }
      const box = boxes[pick];
      const level = ZOOM_LEVELS[0];
      const hw = panoramaHw / level;
      const pad = padFrac * hw;
      const centerU = (box.u0 + box.u1) / 2;
      const centerV = (box.v0 + box.v1) / 2;
      const covMask = new Uint8Array(n);
      const covered = [];
      for (let j = 0; j < n; j++) {
        if (fitsWindow(boxes[j], centerU, centerV, hw, pad)) { covered.push(j); covMask[j] = 1; }
      }
      const info = levelInfo[k][0];
      let infoTargets = 0, allPartsTargets = 0, partInfoSum = 0;
      for (const j of covered) {
        if (info.anyMask[j]) infoTargets++;
        if (info.allMask[j]) allPartsTargets++;
        partInfoSum += info.partCounts[j];
      }
      kept = [{
        key: `${level}|${round4(centerU)}|${round4(centerV)}`,
        level, li: 0, hw, centerU, centerV, covered, covMask,
        infoTargets, allPartsTargets, partInfoSum, fallback: true,
      }];
    }
    // 每方向最多带 WINDOWS_PER_POSE 个窗口进搜索：优先各倍率桶里最好的那个（同桶内已排序）。
    kept.sort((a, b) => {
      if (a.infoTargets !== b.infoTargets) return b.infoTargets - a.infoTargets;
      if (a.allPartsTargets !== b.allPartsTargets) return b.allPartsTargets - a.allPartsTargets;
      if (a.covered.length !== b.covered.length) return b.covered.length - a.covered.length;
      if (a.li !== b.li) return a.li - b.li;
      return a.key < b.key ? -1 : (a.key > b.key ? 1 : 0);
    });
    const chosen = [];
    const usedLevels = new Set();
    for (const win of kept) {
      if (usedLevels.has(win.li)) continue;
      usedLevels.add(win.li);
      chosen.push(win);
      if (chosen.length >= WINDOWS_PER_POSE) break;
    }
    return { windows: chosen, primary: chosen[0], dropped, built: all.length, boxes, centers };
  });

  // ── 6. 打分：三张特写（方向, 倍率, 窗口）的严格字典序比较 ────────────────────
  const shotOf = (k, win) => ({
    k,
    level: win.level,
    li: win.li,
    cov: win.covMask,
    any: levelInfo[k][win.li].anyMask,
    all: levelInfo[k][win.li].allMask,
    partInfoSum: win.partInfoSum,
    covMaskRef: win.covMask,
  });

  function scorePicks(picks) {
    const indep = [[false, false, false], [false, false, false], [false, false, false]];
    for (let a = 0; a < SHOT_COUNT; a++) {
      for (let b = a + 1; b < SHOT_COUNT; b++) {
        const d = dotCache[usedDirIdx[picks[a].k] * dirCount + usedDirIdx[picks[b].k]];
        indep[a][b] = d <= NONCOLLINEAR_COS + EPS;
        indep[b][a] = indep[a][b];
      }
    }
    let twoViewAllParts = 0, twoViewTarget = 0, twoViewCovered = 0;
    let oneViewAllParts = 0, oneViewTarget = 0, oneViewCovered = 0;
    for (let j = 0; j < n; j++) {
      let cM = 0, iM = 0, lM = 0;
      let anyC = false, anyI = false, anyL = false;
      let pairC = false, pairI = false, pairL = false;
      for (let a = 0; a < SHOT_COUNT; a++) {
        const ca = picks[a].cov[j], ia = picks[a].any[j], la = picks[a].all[j];
        if (ca) { cM |= 1 << a; anyC = true; }
        if (ia) { iM |= 1 << a; anyI = true; }
        if (la) { lM |= 1 << a; anyL = true; }
      }
      if (!anyC && !anyI && !anyL) continue;
      for (let a = 0; a < SHOT_COUNT && !(pairC && pairI && pairL); a++) {
        for (let b = a + 1; b < SHOT_COUNT; b++) {
          if (!indep[a][b]) continue;
          if (cM & (1 << a) && cM & (1 << b)) pairC = true;
          if (iM & (1 << a) && iM & (1 << b)) pairI = true;
          if (lM & (1 << a) && lM & (1 << b)) pairL = true;
        }
      }
      if (anyC) oneViewCovered++;
      if (anyI) oneViewTarget++;
      if (anyL) oneViewAllParts++;
      if (pairC) twoViewCovered++;
      if (pairI) twoViewTarget++;
      if (pairL) twoViewAllParts++;
    }
    const partViewInfoSum = picks.reduce((s, p) => s + p.partInfoSum, 0);
    let spreadMin = DISP_SCALE, spreadSum = 0, spreadPairs = 0;
    for (let a = 0; a < SHOT_COUNT; a++) {
      for (let b = a + 1; b < SHOT_COUNT; b++) {
        const d = dotCache[usedDirIdx[picks[a].k] * dirCount + usedDirIdx[picks[b].k]];
        const q = Math.round((1 - d) * DISP_SCALE);
        if (q < spreadMin) spreadMin = q;
        spreadSum += q;
        spreadPairs++;
      }
    }
    const spreadMean = spreadPairs ? Math.round(spreadSum / spreadPairs) : 0;
    const zoomMilli = Math.round((picks[0].level + picks[1].level + picks[2].level) * 1000);
    return {
      twoViewAllParts, twoViewTarget, partViewInfoSum, twoViewCovered,
      oneViewAllParts, oneViewTarget, oneViewCovered,
      spreadMin, spreadMean, zoomMilli,
    };
  }

  /** `> 0` 表示 `a` 严格优于 `b`；全等返回 0（保留枚举顺序里先出现的那个）。 */
  function compareScore(a, b) {
    for (const key of SELECTION_ORDER) {
      if (a[key] !== b[key]) return a[key] - b[key];
    }
    return 0;
  }

  // ── 7. 第一段：用每个方向的首选窗口穷举方向三元组（受 MAX_TRIPLES 约束）────────
  // 「三张两两非共线」是**规则**：先比三元组里的非共线对数（0–3），再比候选级指标。
  // 只有方向池被原图方向挤到几乎没有可选机位时才会出现「非共线对数 < 3」的三元组 ——
  // 那时仍必须给出固定三张（预算不可让步），并把降级如实写进 diagnostics。
  const relayPairsOf = (ks) => {
    let count = 0;
    for (let i = 0; i < SHOT_COUNT; i++) {
      for (let j = i + 1; j < SHOT_COUNT; j++) {
        if (relays[usedDirIdx[ks[i]] * dirCount + usedDirIdx[ks[j]]]) count++;
      }
    }
    return count;
  };
  const comparePlan = (x, y) => {
    if (x.relayPairs !== y.relayPairs) return x.relayPairs - y.relayPairs;
    return compareScore(x.score, y.score);
  };
  let bestPlan = null;
  const tripleCandidates = [];
  let triples = 0;
  const singleWindows = directionsUsed.map((row, k) => poseWindows[k].primary);
  for (let a = 0; a < usedCount; a++) {
    if (cost.work > MAX_WORK) break;
    for (let b = a + 1; b < usedCount; b++) {
      for (let c = b + 1; c < usedCount; c++) {
        if (++triples > MAX_TRIPLES) {
          throw fail('budget-exceeded', `方向三元组超过 ${MAX_TRIPLES}（方向池 ${usedCount} 过大）`);
        }
        const ks = [a, b, c];
        const picks = [shotOf(a, singleWindows[a]), shotOf(b, singleWindows[b]), shotOf(c, singleWindows[c])];
        const score = scorePicks(picks);
        cost.work += 8 + n;
        const cand = { ks, score, relayPairs: relayPairsOf(ks) };
        tripleCandidates.push(cand);
        if (bestPlan === null || comparePlan(cand, bestPlan) > 0) bestPlan = cand;
      }
    }
  }
  if (!bestPlan) {
    throw fail('invalid-geometry', `没有可用的方向三元组（可用方向 ${usedCount} 个）`);
  }
  if (bestPlan.relayPairs < 3) {
    warnings.push({
      reason: 'pose-collinearity-relaxed',
      detail: `可用方向 ${usedCount} 个里凑不出三张两两 |dot| <= ${NONCOLLINEAR_COS} 的机位，`
        + `最好的三元组只有 ${bestPlan.relayPairs} 对非共线；三张仍按预算给出，但这些方向之间不能构成独立证据`,
    });
  }
  cost.triplesEvaluated = triples;

  // 只精修前 REFINE_TRIPLES 个三元组（同分并列全部保留），再穷举它们的窗口组合。
  tripleCandidates.sort((x, y) => {
    const cmp = comparePlan(y, x);
    if (cmp !== 0) return cmp;
    for (let i = 0; i < 3; i++) if (x.ks[i] !== y.ks[i]) return x.ks[i] - y.ks[i];
    return 0;
  });
  const refine = tripleCandidates.slice(0, REFINE_TRIPLES);
  let bestPicks = null;
  let bestScore = null;
  let bestRelayPairs = -1;
  let picksEvaluated = 0;
  for (const cand of refine) {
    const [ka, kb, kc] = cand.ks;
    for (const wa of poseWindows[ka].windows) {
      for (const wb of poseWindows[kb].windows) {
        for (const wc of poseWindows[kc].windows) {
          picksEvaluated++;
          const picks = [shotOf(ka, wa), shotOf(kb, wb), shotOf(kc, wc)];
          const score = scorePicks(picks);
          cost.work += 8 + n;
          if (bestScore === null || (cand.relayPairs > bestRelayPairs)
            || (cand.relayPairs === bestRelayPairs && compareScore(score, bestScore) > 0)) {
            bestScore = score;
            bestRelayPairs = cand.relayPairs;
            bestPicks = [{ k: ka, win: wa }, { k: kb, win: wb }, { k: kc, win: wc }];
          }
        }
      }
    }
  }
  cost.picksEvaluated = picksEvaluated;
  if (!bestPicks) throw fail('invalid-geometry', '没有任何可用窗口（方向或候选几何异常）');

  // ── 8. 组装三张特写：方向由 az/el 决定，中心只在 u/v 平移，hw = 全景 hw / zoom ──
  const usedPhotoIds = new Set();
  const shots = [];
  const perShot = [];
  for (let i = 0; i < SHOT_COUNT; i++) {
    const row = directionsUsed[bestPicks[i].k];
    const win = bestPicks[i].win;
    let photoId = `active-${row.az}-${row.el}`;
    for (let t = 2; usedPhotoIds.has(photoId) || originalIds.has(photoId); t++) {
      photoId = `active-${row.az}-${row.el}-${t}`;
    }
    usedPhotoIds.add(photoId);
    const base = row.cam;
    const hw = base.hw / win.level;
    const hh = hw;
    const cam = {
      cx: base.cx + win.centerU * base.u_axis[0] + win.centerV * base.v_axis[0],
      cy: base.cy + win.centerU * base.u_axis[1] + win.centerV * base.v_axis[1],
      cz: base.cz + win.centerU * base.u_axis[2] + win.centerV * base.v_axis[2],
      hw,
      hh,
      dir: [base.dir[0], base.dir[1], base.dir[2]],
      u_axis: [base.u_axis[0], base.u_axis[1], base.u_axis[2]],
      v_axis: [base.v_axis[0], base.v_axis[1], base.v_axis[2]],
    };
    // 位置自检：平移量只在 u/v 平面内（与视线严格正交），且 hw == hh。
    const offset = [cam.cx - base.cx, cam.cy - base.cy, cam.cz - base.cz];
    if (Math.abs(dot3(offset, row.dir)) > 1e-9) {
      throw fail('invalid-geometry', `方向 ${row.photoId} 的中心平移不在相机平面内`);
    }
    if (Math.abs(cam.hw - cam.hh) > 1e-12) throw fail('invalid-geometry', 'hw 与 hh 不相等');
    if (!(win.level > 1 + 1e-9)) throw fail('invalid-geometry', `倍率 ${win.level} 不是真特写`);
    // 最终入框复核（用真正的相机重算，部分入镜不算整组）。
    const pad = padFrac * hw;
    const coveredIds = [];
    const informativeIds = [];
    const allPartsIds = [];
    const info = levelInfo[bestPicks[i].k][win.li];
    for (let j = 0; j < n; j++) {
      const box = groupUVBox(cam, targets[j].cells);
      if (!fitsWindow(box, 0, 0, hw, pad)) continue;
      coveredIds.push(targets[j].id);
      if (info.anyMask[j]) informativeIds.push(targets[j].id);
      if (info.allMask[j]) allPartsIds.push(targets[j].id);
      const p00 = uvToPixel({ hw, hh }, [box.u0, box.v0], size);
      const p11 = uvToPixel({ hw, hh }, [box.u1, box.v1], size);
      const minMargin = Math.min(p00[0], p11[0], size - 1 - p00[0], size - 1 - p11[0],
        p00[1], p11[1], size - 1 - p00[1], size - 1 - p11[1]);
      if (minMargin < SAFETY_PX - 1e-6) {
        throw fail('invalid-geometry', `候选 ${targets[j].id} 在 ${photoId} 上边距不足（${round4(minMargin)}px）`);
      }
    }
    shots.push({ photoId, az: row.az, el: row.el, size, cam, zoom: win.level, coveredIds });
    perShot.push({
      photoId,
      az: row.az,
      el: row.el,
      sourcePose: row.photoId,
      relaxedOriginalExclusion: Boolean(row.relaxed),
      zoom: win.level,
      panoramaHw: round4(base.hw),
      hw: round4(hw),
      hh: round4(hh),
      centerOffset: { u: round4(win.centerU), v: round4(win.centerV) },
      center: { cx: round4(cam.cx), cy: round4(cam.cy), cz: round4(cam.cz) },
      windowFallback: win.fallback,
      marginWorld: round4(pad),
      marginPixels: round4((pad / hw) * (size - 1) / 2),
      pxScale: round4(pxScaleOf(base.hw, win.level, size)),
      windowCandidatesBuilt: poseWindows[bestPicks[i].k].built,
      windowCandidatesDropped: poseWindows[bestPicks[i].k].dropped,
      coveredCount: coveredIds.length,
      informativeCount: informativeIds.length,
      allPartsCount: allPartsIds.length,
      coveredIds,
      informativeIds,
      allPartsIds,
    });
  }

  // ── 9. 契约自检（与 23-E `validateCloseupPlan` 同一把尺子，独立重算一次）───────
  const nominalOf = (shot) => makeRetakeCamera({
    dims: dimsOf(grid), az: shot.az, el: shot.el, size: shot.size,
  });
  for (const shot of shots) {
    const nominal = nominalOf(shot);
    for (let k = 0; k < 3; k++) {
      if (Math.abs(shot.cam.dir[k] - nominal.dir[k]) > 1e-9) throw fail('invalid-geometry', '相机方向与 az/el 不符');
      if (Math.abs(shot.cam.u_axis[k] - nominal.u_axis[k]) > 1e-9) throw fail('invalid-geometry', 'u 轴被改动');
      if (Math.abs(shot.cam.v_axis[k] - nominal.v_axis[k]) > 1e-9) throw fail('invalid-geometry', 'v 轴被改动');
    }
    if (Math.abs(nominal.hw / shot.cam.hw - shot.zoom) > 1e-6) throw fail('invalid-geometry', 'zoom 与名义宽度不符');
    if (originalIds.has(shot.photoId)) throw fail('invalid-geometry', `photoId ${shot.photoId} 撞上原视角`);
  }

  // ── 10. 逐目标覆盖（至少两张 / 一张 / 无 + 原因），预测与实际分开 ────────────────
  const shotIndexByPhoto = new Map(shots.map((s, i) => [s.photoId, i]));
  const targetRows = targets.map((target, j) => {
    const predictedCovered = [];
    const predictedInformative = [];
    const predictedAllParts = [];
    for (let i = 0; i < SHOT_COUNT; i++) {
      const id = shots[i].photoId;
      if (perShot[i].coveredIds.includes(target.id)) predictedCovered.push(id);
      if (perShot[i].informativeIds.includes(target.id)) predictedInformative.push(id);
      if (perShot[i].allPartsIds.includes(target.id)) predictedAllParts.push(id);
    }
    let noncollinearPairs = 0;
    for (let a = 0; a < predictedCovered.length; a++) {
      for (let b = a + 1; b < predictedCovered.length; b++) {
        const ka = bestPicks[shotIndexByPhoto.get(predictedCovered[a])].k;
        const kb = bestPicks[shotIndexByPhoto.get(predictedCovered[b])].k;
        if (relays[usedDirIdx[ka] * dirCount + usedDirIdx[kb]]) noncollinearPairs++;
      }
    }
    // 实际：用**真正发出的相机**独立重投影，不走窗口算术。
    const actual = [];
    for (let i = 0; i < SHOT_COUNT; i++) {
      const shot = shots[i];
      const box = groupUVBox(shot.cam, target.cells);
      const inFrame = Math.max(Math.abs(box.u0), Math.abs(box.u1)) <= shot.cam.hw + EPS
        && Math.max(Math.abs(box.v0), Math.abs(box.v1)) <= shot.cam.hh + EPS;
      const pad = padFrac * shot.cam.hw;
      const withMargin = fitsWindow(box, 0, 0, shot.cam.hw, pad);
      const p00 = uvToPixel({ hw: shot.cam.hw, hh: shot.cam.hh }, [box.u0, box.v0], shot.size);
      const p11 = uvToPixel({ hw: shot.cam.hw, hh: shot.cam.hh }, [box.u1, box.v1], shot.size);
      const marginPx = Math.min(p00[0], p11[0], shot.size - 1 - p00[0], shot.size - 1 - p11[0],
        p00[1], p11[1], shot.size - 1 - p00[1], shot.size - 1 - p11[1]);
      actual.push({
        photoId: shot.photoId,
        zoom: shot.zoom,
        wholeGroupInFrame: inFrame,
        wholeGroupWithMargin: withMargin,
        // 有符号：整组投影框到画幅四边的**最小**距离（负数 = 已经出框），不是「保证金」。
        frameMarginPxSigned: round4(marginPx),
        marginPx: withMargin ? round4(marginPx) : null,
        projectedWidthPx: round4(p11[0] - p00[0]),
        projectedHeightPx: round4(p00[1] - p11[1]),
      });
    }
    const actualCovered = actual.filter((a) => a.wholeGroupWithMargin).map((a) => a.photoId);
    if (actualCovered.length !== predictedCovered.length
      || actualCovered.some((id) => !predictedCovered.includes(id))) {
      throw fail('invalid-geometry', `候选 ${target.id} 的预测入框与实际重投影不一致`);
    }
    let reason = 'covered-in-two-or-more';
    if (actualCovered.length === 0) {
      let bestFitZoom = 0;
      for (let k = 0; k < usedCount; k++) {
        const box = poseWindows[k].boxes[j];
        const halfExtent = Math.max((box.u1 - box.u0) / 2, (box.v1 - box.v0) / 2);
        const z = directionsUsed[k].cam.hw / halfExtent;
        if (z > bestFitZoom) bestFitZoom = z;
      }
      reason = bestFitZoom < ZOOM_LEVELS[0] ? 'group-does-not-fit-smallest-zoom' : 'outside-selected-windows';
    } else if (actualCovered.length === 1) {
      reason = 'only-one-shot-covers-group';
    } else if (noncollinearPairs === 0) {
      reason = 'two-shots-but-collinear';
    }
    return {
      id: target.id,
      cells: target.cells.map((c) => ({ id: c.partId, at: [c.x, c.y, c.z] })),
      shotCount: actualCovered.length,
      reason,
      reasonNote: {
        'covered-in-two-or-more': '整组在至少两张特写里完整入镜并留够安全边距，且其中有一对非共线机位',
        'two-shots-but-collinear': '整组在两张里入镜，但这两张方向共线（|dot| > 0.9），不算两非共线观测',
        'only-one-shot-covers-group': '只在其中一张里完整入镜：另一张要退到全景观测',
        'outside-selected-windows': '整组本可在某个倍率下装下，但没被任何被选中的窗口覆盖',
        'group-does-not-fit-smallest-zoom': `整组跨度连最小倍率 ${ZOOM_LEVELS[0]}× 都装不下`,
      }[reason],
      predicted: {
        coveredIn: predictedCovered,
        informativeIn: predictedInformative,
        allPartsInformativeIn: predictedAllParts,
        noncollinearPairs,
        parts: targets[j].cells.map((cell, p) => ({
          id: cell.partId,
          at: [cell.x, cell.y, cell.z],
          perShot: shots.map((shot, i) => {
            const g = geom[bestPicks[i].k].perTarget[j][p];
            const pxScale = pxScaleOf(directionsUsed[bestPicks[i].k].cam.hw, shot.zoom, size);
            const info = partInformative(g, shot.zoom, pxScale);
            return {
              photoId: shot.photoId,
              similar: {
                visibleSamples: g.visible,
                totalSamples: g.total,
                visibleFraction: g.fraction,
                topMinDiameterPx: round4(g.minorWorld * pxScale),
                attributableCorners: g.attributable,
                gapWidthsPx: g.widths.map((w) => round4(w * pxScale)),
              },
              informative: info.informative,
              viaTop: info.topOk,
              viaArc: info.arcOk,
            };
          }),
        })),
      },
      actual,
    };
  });

  const twoOrMore = targetRows.filter((t) => t.shotCount >= 2).length;
  const exactlyOne = targetRows.filter((t) => t.shotCount === 1).length;
  const none = targetRows.filter((t) => t.shotCount === 0).length;

  return {
    shots,
    diagnostics: {
      ...baseDiagnostics,
      applicable: true,
      reason: 'planned-active-closeups',
      counts: {
        input: candidates.length,
        qualified: n,
        skipped: skipped.length,
        targetsCoveredTwiceOrMore: twoOrMore,
        targetsCoveredOnce: exactlyOne,
        targetsCoveredNone: none,
        twoViewAllParts: bestScore.twoViewAllParts,
        twoViewTarget: bestScore.twoViewTarget,
        twoViewCovered: bestScore.twoViewCovered,
        oneViewAllParts: bestScore.oneViewAllParts,
        oneViewTarget: bestScore.oneViewTarget,
        oneViewCovered: bestScore.oneViewCovered,
        partViewInfoSum: bestScore.partViewInfoSum,
      },
      search: {
        directionPoolSize: poseList.length,
        directionsExcluded: excludedDirections.length,
        directionsRelaxed: relaxed.length,
        directionsAvailable: dirCount,
        directionsUsed: usedCount,
        directionsPrunedByBudget: prunedByBudget,
        windowsPerDirection: poseWindows.map((w) => w.windows.length),
        windowsBuiltPerDirection: poseWindows.map((w) => w.built),
        windowsDroppedPerDirection: poseWindows.map((w) => w.dropped),
        windowsPerLevel: WINDOWS_PER_LEVEL,
        windowsPerPose: WINDOWS_PER_POSE,
        maxUnionGroups: MAX_UNION,
        triplesEvaluated: triples,
        refineTriples: refine.length,
        picksEvaluated,
        note: '两段式有限搜索：先按每个方向的首选窗口穷举非共线方向三元组，再对前若干三元组穷举各方向的实际窗口；'
          + '没有穷举全部（方向, 窗口, 倍率）组合空间，因此不保证全局最优',
      },
      excludedDirections: excludedDirections.slice(0, 24),
      excludedDirectionCount: excludedDirections.length,
      originalViews: {
        count: originalIds.size,
        photoIds: [...originalIds].slice(0, 16),
        note: `只读 photoId 与方向；与本轮任一方向归一化 |dot| > ${ORIGINAL_SAME_COS} 的方向被排除（同向原图排除）`,
      },
      poseIndependence: {
        relayPairs: bestRelayPairs,
        absDots: [
          { pair: [shots[0].photoId, shots[1].photoId], absDot: round4(absDot(unitDir(shots[0].cam.dir), unitDir(shots[1].cam.dir))) },
          { pair: [shots[0].photoId, shots[2].photoId], absDot: round4(absDot(unitDir(shots[0].cam.dir), unitDir(shots[2].cam.dir))) },
          { pair: [shots[1].photoId, shots[2].photoId], absDot: round4(absDot(unitDir(shots[1].cam.dir), unitDir(shots[2].cam.dir))) },
        ].map((row) => ({ ...row, noncollinear: row.absDot <= NONCOLLINEAR_COS + 1e-6 })),
        note: `只有 |dot| <= ${NONCOLLINEAR_COS} 的一对方向才算「两非共线观测」；`
          + `三张两两非共线对数 = ${bestRelayPairs}/3`,
      },
      selection: {
        order: [...SELECTION_ORDER],
        values: bestScore,
        rationale: `在 ${triples} 个方向三元组 + ${picksEvaluated} 个窗口组合里按「非共线对数优先」再按字典序取最优：`
          + `三张两两非共线对数 ${bestRelayPairs}/3，`
          + `两处整组每颗都有信息的候选 ${bestScore.twoViewAllParts} 个，`
          + `两处整组各有信息的 ${bestScore.twoViewTarget} 个，`
          + `逐件信息（候选,件,机位）计数 ${bestScore.partViewInfoSum}，`
          + `两处整组入框的 ${bestScore.twoViewCovered} 个；`
          + `倍率 ${bestPicks.map((p) => p.win.level).join('/')}`,
        note: '全部是几何预测值，不是实际照片支持率；supported/score 只能由 23-B/23-C 在真实照片上给出',
      },
      shots: perShot,
      targets: targetRows,
      viewCost: {
        note: '视野代价：倍率 z 只保留 1/z² 的全景面积，未入镜的目标在本轮特写里根本没有观测',
        zoomAreaFractions: bestPicks.map((p) => round4(1 / (p.win.level * p.win.level))),
        droppedTargets: targetRows.filter((t) => t.shotCount === 0).map((t) => t.id),
      },
      cost: {
        work: cost.work,
        shapeTests: cost.shapeTests,
        planeBucketInserts: cost.planeInserts,
        pointBucketInserts: cost.pointInserts,
        surfaceSamples: cost.surfaceSamples,
        cornerEvaluations: cost.cornerEvals,
        windowsBuilt: cost.windowsBuilt,
        triplesEvaluated: triples,
        picksEvaluated,
        workLimit: MAX_WORK,
      },
    },
  };
}
