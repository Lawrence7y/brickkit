/**
 * @fileoverview Phase 23-A：三张全景机位上的**真实特写网格相机规划**（同步、纯几何预测，不读像素）。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 给定已冻结的物理有效 `kind:'round'` 候选（每块普通朝上平板被换成逐格一颗 1×1 圆板）、
 * 原始诊断网格，以及 22-A `planRoundRetakes().planned` 的三张机位，`planRoundCloseups()` 为
 * **每个原机位各规划一台特写相机**：方向与全景机位完全相同（同一 `az/el` ⇒ 同一 `dir/u_axis/
 * v_axis`），只在相机 **u/v 平面**内平移中心（`cam.cx/cy/cz = 全景中心 + a·u_axis + b·v_axis`），
 * 并把半幅从 `hw0` 缩到 `hw0/zoom`（`hw == hh`，正方形取景框，两轴同尺度，绝不拉伸）。
 *
 * 返回 `{ shots:[{photoId,az,el,size,cam,zoom,coveredIds}], diagnostics }`：
 *  · 顺序与输入 `poses` 完全一致（原 3 机位，一张不多一张不少 —— 预算始终只有三张），
 *  · `cam` 是网格相机 `{cx,cy,cz,hw,hh,dir,u_axis,v_axis}`（与 `makeRetakeCamera` 同构同轴），
 *  · `zoom = 全景 hw / 特写 hw`，取值只来自 `ZOOM_LEVELS = [1.5, 2, 3, 4]`，
 *  · `coveredIds` 只收**新增圆板整组**都进画面且留够安全边距的候选（部分入镜不算整组）。
 *
 * ── 窗口怎么来（有限、确定性）────────────────────────────────────────────────
 * 可选窗口只有两类，全部由几何给出，不看像素、不看候选编号 / 机位名 / 坐标调参：
 *  1. 单个候选群：以该候选新增圆板组的**局部投影中心**为窗口中心；
 *  2. 邻近候选群：以它为中心，按**投影平面距离**（候选组投影中心到锚点组投影中心的距离，
 *     平手按输入顺序）逐个并入其它候选组，每个前缀都构成一个候选窗口（中心 = 并集投影框中心，
 *     所需半幅 = 并集投影框最大半跨）。并集只会变大，所需半幅单调不减，一旦装不进最小倍率就停。
 * 每个窗口的半幅按最合适的倍率向上取整到 `ZOOM_LEVELS`；每个机位按倍率分桶各留前
 * `WINDOWS_PER_LEVEL` 个窗口（单机位指标见下），再在「一机位一窗口」的三元组上做有限穷举。
 * 这是**有截断的有限搜索**，不是全空间最优：`diagnostics.search` 如实报出被丢弃的窗口数与枚举量。
 *
 * ── 判据（全部整数、严格字典序、确定性）──────────────────────────────────────
 *  1. `twoViewVisible`：在所选三张特写里存在**一对非共线**（归一化 `|dot| <= 0.9`）机位都
 *     完整入镜、且该候选在这两张里都有**真实可见**的圆板顶面的候选数 —— 主目标
 *     （同 22-A 的「两非共线观测」口径，并先看表面真的看得见，不优先选被完全盖住的件）；
 *  2. `twoViewHighVisible`：同上且这两张的倍率都 ≥ `HIGH_ZOOM(=2)` —— 高分辨率 **且** 看得见的双观测；
 *  3. `twoViewCovered`：同上但只要求完整入镜（被盖住的件仍有轮廓可测，只是不能当颜色 / 表面证据）；
 *  4. `twoViewHigh`：完整入镜且两张倍率都 ≥ `HIGH_ZOOM`（不管可见性）；
 *  5. `oneViewVisible` / `oneViewCovered`：至少一张里可见 / 至少一张里完整入镜的候选数；
 *  6. `zoomMilli`：三张倍率之和（×1000，整数）。
 * 平手时保留枚举顺序里先出现的三元组（倍率桶升序 + 桶内单机位指标降序 + 窗口键升序），
 * 因此结果与调用次数、Map 迭代顺序、候选 id 名称都无关。
 *
 * ── 表面可见性（为什么还要算它）──────────────────────────────────────────────
 * 完整入镜 ≠ 看得见。逐件在被替换格子的圆板**顶面圆盘**上按固定环取样（1 + 6 + 10 点），
 * 逐点做「沿 `+dir` 朝相机的第一条射线」精确求交：撞到别的实体就算被遮住。圆板按标称内切
 * 圆柱 r=0.5、普通件按 `partBoxes` 的真实多盒（与 22-A 同一套实体），相邻新圆柱也参与遮挡。
 * **透明未知一律按实体遮挡**（最保守方向：宁可少报可见，绝不假设透光）。
 * 顶面法线与视线的同向分量 ≤ `MIN_TOP_FACING` 时（俯视不足）整组记 0 可见，不编造。
 *
 * ── 明确局限（预测近似，不冒充精度）──────────────────────────────────────────
 *  1. 不读任何照片像素、不读历史报告 / 得分 / 真值，也不按候选编号或机位名特化；
 *     「完整入镜且表面几何可见」是必要条件，不保证真实照片里够清晰、够对比、够无噪声。
 *  2. 圆件按标称内切圆柱 r=0.5（实物 ≈0.48），方板按整格名义盒（实物 ≈0.94 格）；
 *     取景用的是**整格名义外接盒 + 凸点余量**（`STUD_PLATE` 片），对圆板是保守超集。
 *  3. 凸点只作为高度余量参与取景，不参与可见性遮挡（真实凸点会额外挡掉一点圆板顶面）。
 *  4. 遮挡只用「朝相机的前向射线」：不与圆板自身体积重叠的其它实体不会漏判；
 *     同一格内被建模成自重叠的件不在本模块的判定范围内（那是物理复验的职责）。
 *  5. 三张的倍率各自独立（同一机位方向、同一 1280×1280），不承诺三张同倍率。
 *  6. 一个候选也真的装不进最小倍率时（整组跨度超过 1.5× 画幅），`shots` 仍按契约给出三张
 *     （倍率取最小档、中心取「半跨最小的那一组」）；`diagnostics.uncoveredTargets` 逐条写明
 *     为什么没覆盖到（`group-does-not-fit-smallest-zoom` / `outside-every-selected-window` /
 *     `only-one-shot-covers-group` / `no-noncollinear-pair`），从不伪造「已覆盖」。
 *  7. 候选声明的 `removedIds` 在基线 `model.parts` 里找不到时**不静默**：进 `diagnostics.warnings`
 *     （那块板实际上没被拆掉，仍留在遮挡里，可见性可能因此变差）。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *  · 同步、纯函数：只读入参（不改 model/catalog/grid/candidates/poses）、无随机、无 `Date`、
 *    无文件 IO，结果确定且可 JSON 序列化。
 *  · 输入契约违反即**显式抛错**（带 `code`：`invalid-input` / `budget-exceeded` /
 *    `invalid-geometry`），绝不用「空计划」或静默降级伪装成功。
 *  · 没有有效圆板（`candidates` 为空，或没有物理有效且几何可识别的圆板）时 `shots = []`，
 *    `diagnostics.applicable = false` 并写明原因 —— 空输入不是错误，是「不适用」。
 *    这种情形下 `poses` 允许是空数组（上游 `planned=[]`）；但只要给了机位，就必须是合法三张。
 */
import { PLATE } from '../src/core/core.js';
import { partBoxes } from '../src/core/collision/boxes.js';
import { makeRetakeCamera } from './retake-visibility.mjs';

// ── 判据常数（全部硬编码，保证确定性与可审计）────────────────────────────────
const POSE_COUNT = 3;                       // 题面：沿用 22-A 的三张全景机位，预算始终三张
const ZOOM_LEVELS = Object.freeze([1.5, 2, 3, 4]); // 合理倍率档（不连续扫倍率，保持有限搜索）
const HIGH_ZOOM = 2;                        // 「高分辨率观测」的最低倍率
const NONCOLLINEAR_COS = 0.9;               // 归一化 |dot| <= 0.9 才算非共线（与 22-A 同口径）
const MARGIN_REL = 0.06;                    // 安全边距：每侧至少占半幅的 6%
const SAFETY_PX = 4;                        // 安全边距的像素下限（按特写分辨率折算）
const STUD_PLATE = 0.6;                     // 凸点高度余量（片；实物 stud ≈0.53 片）
const MIN_VISIBLE_FRAC = 0.25;              // 顶面可见取样比例达到它才算「这个机位看得见」
const MIN_VISIBLE_SAMPLES = 3;              // 且至少这么多个可见取样点
const MIN_TOP_FACING = 0.05;                // 顶面法线与视线的最小同向分量（el>0 恒满足）
const PART_SAMPLES = Object.freeze([        // 圆板顶面圆盘取样环（t = 半径比例，n = 点数）
  Object.freeze({ t: 0, n: 1 }),
  Object.freeze({ t: 0.5, n: 6 }),
  Object.freeze({ t: 0.85, n: 10 }),
]);
const CIRCLE_R = 0.5;                       // 圆件标称内切半径（与 22-A 同一套实体）
const PLANE_CELL = 1;                       // 相机平面 2D 桶格宽（格）：只做粗筛，命中一律精确求交
const WINDOWS_PER_LEVEL = 8;                // 每个机位、每个倍率桶保留的窗口数（有限搜索的唯一截断）
const MAX_CANDIDATES = 64;
const MAX_CELLS = 8;                        // 与 21-C「1–8 颗 4073」一致
const MAX_SHAPES = 20000;
const MAX_PLANE_INSERTS = 2000000;
const MAX_WORK = 40000000;                  // 形状测试 / 取样点总工作量上限
const EPS = 1e-9;
const SELECTION_ORDER = Object.freeze([
  'twoViewVisible', 'twoViewHighVisible', 'twoViewCovered', 'twoViewHigh',
  'oneViewVisible', 'oneViewCovered', 'zoomMilli',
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

/**
 * 三张全景机位：顺序即输出顺序，`photoId` 唯一、`az/el` 有限、不允许非零 `roll`
 * （零滚转正交相机是 22-B/C/D 与 `makeRetakeCamera` 共同的成像前提）。
 */
function preparePoses(poses, grid, size) {
  if (!Array.isArray(poses)) throw fail('invalid-input', 'poses 必须是 planRoundRetakes().planned 数组');
  if (poses.length !== POSE_COUNT) {
    throw fail('invalid-input', `poses 必须恰好 ${POSE_COUNT} 张（预算始终三张，收到 ${poses.length}）`);
  }
  const out = [];
  const ids = new Set();
  for (let i = 0; i < poses.length; i++) {
    const pose = poses[i];
    if (!isPlainObject(pose)) throw fail('invalid-input', `poses[${i}] 必须是 {photoId,az,el}`);
    if (!isId(pose.photoId)) throw fail('invalid-input', `poses[${i}].photoId 必须是非空字符串`);
    if (ids.has(pose.photoId)) throw fail('invalid-input', `poses 出现重复机位 ${pose.photoId}`);
    ids.add(pose.photoId);
    if (!isFiniteNum(pose.az) || !isFiniteNum(pose.el) || Math.abs(pose.el) > 90) {
      throw fail('invalid-input', `poses[${i}]（${pose.photoId}）的 az/el 非法`);
    }
    const roll = pose.roll ?? 0;
    if (roll !== 0) throw fail('invalid-input', `poses[${i}]（${pose.photoId}）的 roll 必须为 0`);
    const cam = makeRetakeCamera({ dims: dimsOf(grid), az: pose.az, el: pose.el, size });
    const len = Math.hypot(cam.dir[0], cam.dir[1], cam.dir[2]);
    if (!(len > EPS)) throw fail('invalid-geometry', `机位 ${pose.photoId} 的视线为零向量`);
    out.push({
      photoId: pose.photoId,
      az: pose.az,
      el: pose.el,
      cam,
      dir: [cam.dir[0] / len, cam.dir[1] / len, cam.dir[2] / len],
    });
  }
  return out;
}

// ───────────────────────── 候选：新增圆板格 ─────────────────────────

/** 方形落位的圆件（1×1 / 2×2 圆板…）：用**圆柱**而不是名义外接盒（与 22-A 同口径）。 */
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

/**
 * 一个候选新增的圆板格（整组）。`addedIds` 指不到的件、目录不认识的圆板、越界格子
 * 一律按 `{ error, detail }` 跳过（不进目标），只有契约级错误才抛。
 */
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
      shapes.push({
        kind: 'box',
        partId: part.id,
        lo: [b.x0, b.y0 * PLATE, b.z0],
        hi: [b.x1, b.y1 * PLATE, b.z1],
      });
      if (shapes.length > MAX_SHAPES) throw fail('budget-exceeded', `实体形状超过 ${MAX_SHAPES}`);
    }
  }
  return shapes;
}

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

const rayHitShape = (origin, dir, shape) => (shape.kind === 'box'
  ? slabHit(origin, dir, shape) : cylinderHit(origin, dir, shape));

/**
 * 相机平面 2D 桶：以 `(p - camCenter)·u_axis / v_axis` 为坐标按 `PLANE_CELL` 分格，把每个形状的
 * **保守**投影 AABB 插进去。正交相机下「射线命中某形状 ⇒ 起点落在该形状投影 AABB 内」，
 * 所以起点那一格里的列表是所有可能命中者的**超集**，再用精确求交过滤 —— 不漏也不假。
 */
function buildPlaneIndex(cam, shapes, cost) {
  const map = new Map();
  let inserts = 0;
  for (let i = 0; i < shapes.length; i++) {
    const [lo, hi] = shapeBounds(shapes[i]);
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (let c = 0; c < 8; c++) {
      const x = c & 1 ? hi[0] : lo[0];
      const y = c & 2 ? hi[1] : lo[1];
      const z = c & 4 ? hi[2] : lo[2];
      const dx = x - cam.cx, dy = y - cam.cy, dz = z - cam.cz;
      const u = dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2];
      const v = dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2];
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    // 上界不扣 EPS：命中该形状的射线，其起点必落在形状投影范围内，扣 EPS 会在格边界漏掉。
    const iu0 = Math.floor(u0 / PLANE_CELL), iu1 = Math.floor(u1 / PLANE_CELL);
    const iv0 = Math.floor(v0 / PLANE_CELL), iv1 = Math.floor(v1 / PLANE_CELL);
    for (let iv = iv0; iv <= iv1; iv++) {
      for (let iu = iu0; iu <= iu1; iu++) {
        const key = `${iu},${iv}`;
        const list = map.get(key);
        if (list) list.push(i); else map.set(key, [i]);
        inserts++;
        if (inserts > MAX_PLANE_INSERTS) throw fail('budget-exceeded', '2D 平面桶插入超限');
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

// ───────────────────────── 投影（makeRetakeCamera 的零滚转正交相机）─────────────────────────

/**
 * 世界点 → 相机平面坐标（以 `cam` 中心为原点，单位：格）。
 * 与 `grid.projectVoxelToView` 的 `alignMode:'ndc'` 分支同式：
 * `px = (u/hw + 1)/2·(w-1)`、`py = (1 - v/hh)/2·(h-1)`，无 perspective（`distance = null`）。
 */
function planeUV(cam, point) {
  const dx = point[0] - cam.cx, dy = point[1] - cam.cy, dz = point[2] - cam.cz;
  return [
    dx * cam.u_axis[0] + dy * cam.u_axis[1] + dz * cam.u_axis[2],
    dx * cam.v_axis[0] + dy * cam.v_axis[1] + dz * cam.v_axis[2],
  ];
}

/** 相机平面坐标 → 像素（仅用于自检 / 诊断；选择不依赖像素，只有几何）。 */
function uvToPixel(cam, uv, size) {
  return [((uv[0] / cam.hw) + 1) * 0.5 * (size - 1), (1 - (uv[1] / cam.hh)) * 0.5 * (size - 1)];
}

/**
 * 一个圆板格在取景里的保守外框：**整格名义外接盒**（圆板 ⊂ 该盒），
 * 高度从板底 `y·PLATE` 到顶面 `(y+1)·PLATE` 再加凸点余量 `STUD_PLATE·PLATE`。
 */
function cellFrameBox(x, y, z) {
  return {
    lo: [x, y * PLATE, z],
    hi: [x + 1, (y + 1) * PLATE + STUD_PLATE * PLATE, z + 1],
  };
}

/** 一组格在某个相机平面上的投影 AABB（相对该相机中心；把点搬到 cam 中心即可，故只需一次）。 */
function groupUVBox(cam, cells) {
  let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
  for (const cell of cells) {
    const { lo, hi } = cellFrameBox(cell.x, cell.y, cell.z);
    for (let c = 0; c < 8; c++) {
      const point = [
        c & 1 ? hi[0] : lo[0],
        c & 2 ? hi[1] : lo[1],
        c & 4 ? hi[2] : lo[2],
      ];
      const [u, v] = planeUV(cam, point);
      if (u < u0) u0 = u; if (u > u1) u1 = u;
      if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
  }
  return { u0, u1, v0, v1 };
}

/** 安全边距占半幅的比例：相对下限（6%）与像素下限（`SAFETY_PX`）取大。 */
function padFraction(size) {
  return Math.max(MARGIN_REL, (SAFETY_PX * 2) / (size - 1));
}

/** 候选组是否**整组**进窗口：两轴都在 `hw - pad` 之内（部分入镜不算）。 */
function fitsWindow(box, centerU, centerV, hw, pad) {
  const reach = hw - pad;
  if (!(reach > 0)) return false;
  return Math.max(Math.abs(box.u0 - centerU), Math.abs(box.u1 - centerU)) <= reach + EPS
    && Math.max(Math.abs(box.v0 - centerV), Math.abs(box.v1 - centerV)) <= reach + EPS;
}

/** 在 `ZOOM_LEVELS` 里取能容纳所需半幅的**最大**倍率（最紧的取景）；都不行返回 null。 */
function pickZoom(panoramaHw, neededHw) {
  for (let i = ZOOM_LEVELS.length - 1; i >= 0; i--) {
    const level = ZOOM_LEVELS[i];
    if (panoramaHw / level + EPS >= neededHw) return level;
  }
  return null;
}

// ───────────────────────── 表面可见性（顶面圆盘前向射线）────────────────────────

/**
 * 逐件可见圆板顶面：顶面圆盘取样，沿 `+dir`（朝相机）打第一条射线，撞到别的实体就算不可见。
 * 透明件不做任何特判：**一律按实体遮挡**（保守）。返回 `{visible,total}`。
 */
function measurePartSurface({ cell, ctx, camera, cost }) {
  const cx = cell.x + 0.5, cz = cell.z + 0.5;
  const top = (cell.y + 1) * PLATE;
  const y = top - 0.02 * PLATE;
  const exclude = new Set(ctx.exclude);
  exclude.add(cell.partId);
  const local = { ...ctx, exclude };
  const facing = camera.dir[1]; // dot([0,1,0], dir)
  let visible = 0, total = 0;
  for (const ring of PART_SAMPLES) {
    for (let i = 0; i < ring.n; i++) {
      total++;
      cost.work += 2;
      if (facing <= MIN_TOP_FACING) continue; // 顶面背向相机（el<=0）：不编造可见
      const a = (2 * Math.PI * i) / ring.n;
      const point = [cx + Math.cos(a) * ring.t * CIRCLE_R, y, cz + Math.sin(a) * ring.t * CIRCLE_R];
      if (rayHits(local, point, camera.dir, cost)) continue;
      visible++;
    }
  }
  return { visible, total };
}

// ───────────────────────── 主入口 ─────────────────────────

/**
 * 为给定的三张全景机位各规划一台**真实特写**网格相机。
 *
 * @param {object} input
 * @param {object} input.model       改动前的完整基线模型 `{ parts }`（这一批格是方板）
 * @param {object} input.catalog     `{ parts, colors? }`（真实目录）
 * @param {object} input.grid        原始诊断网格（只用 `xStuds/yPlates/zStuds`，不读 `colorViews` 像素）
 * @param {Array<object>} input.candidates 冻结后的 round 完整候选：`physical.valid === true` 且几何上是
 *        「1×1 圆板整格替换」的才当目标；其余进 `diagnostics.skipped` 并写明原因。
 * @param {Array<{photoId:string,az:number,el:number}>} input.poses `planRoundRetakes().planned`：
 *        有目标时**恰好三张**（预算始终三张），无目标时允许空数组
 *        （上游 22-A 在没有有效圆板时 `planned = []`）；给了机位但不是合法三张仍显式报错。
 * @param {number} [input.size=1280] 特写画幅边长（正方形，1280×1280）
 * @returns {{shots:Array<{photoId:string,az:number,el:number,size:number,cam:object,
 *            zoom:number,coveredIds:string[]}>, diagnostics:object}}
 */
export function planRoundCloseups(input = {}) {
  if (!isPlainObject(input)) {
    throw fail('invalid-input', '参数必须是 { model, catalog, grid, candidates, poses, size }');
  }
  const { model, catalog, grid, candidates, poses, size = 1280 } = input;
  checkModel(model, 'model');
  checkCatalog(catalog);
  checkGrid(grid);
  checkSize(size);
  if (!Array.isArray(candidates)) throw fail('invalid-input', 'candidates 必须是数组');
  if (candidates.length > MAX_CANDIDATES) {
    throw fail('budget-exceeded', `候选数超过 ${MAX_CANDIDATES}`);
  }
  // `poses` 必须给（哪怕是空数组）：上游 22-A 在没有有效圆板时 `planned = []`，
  // 所以「没有目标 + 没有机位」是合法的空情形，不是错误；给了机位就要是合法的三张。
  if (!Array.isArray(poses)) {
    throw fail('invalid-input', 'poses 必须是数组（有目标时恰好三张 planned 机位；无目标时可为空）');
  }

  const cost = { work: 0, shapeTests: 0, planeInserts: 0, surfaceSamples: 0, windowsBuilt: 0 };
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
    // 声明改动必须能在基线模型里找到被拆件：找不到就**不静默**，如实警告（那块板仍留在遮挡里）。
    const missingRemoved = removedIds.filter((id) => !modelPartIds.has(id));
    if (missingRemoved.length) {
      warnings.push({
        id: cand.id,
        reason: 'removed-id-not-in-model',
        detail: `被拆件 ${missingRemoved.slice(0, 4).join(', ')} 不在 model.parts 里（不当作已拆走）`,
      });
    }
    targets.push({
      id: cand.id,
      cells: info.cells,
      removedIds,
      addedIds: info.cells.map((c) => c.partId),
    });
  }

  // 有目标时：机位必须恰好三张（预算始终三张）。无目标时：允许空数组（上游没有 planned），
  // 但真的给了机位就必须是合法的三张 —— 坏输入仍然显式报错。
  const shotPoses = targets.length || poses.length ? preparePoses(poses, grid, size) : [];

  const baseDiagnostics = {
    mode: 'predicted-geometry-only',
    readPhotoPixels: false,
    usedHistoricalScores: false,
    size,
    shotCount: POSE_COUNT,
    poses: shotPoses.map((p) => ({ photoId: p.photoId, az: p.az, el: p.el })),
    posesGiven: poses.length,
    posesValidated: shotPoses.length,
    posesUsed: targets.length ? shotPoses.length : 0,
    zoomLevels: [...ZOOM_LEVELS],
    selectionOrder: [...SELECTION_ORDER],
    constraints: {
      noncollinearCos: NONCOLLINEAR_COS,
      highZoom: HIGH_ZOOM,
      marginRelative: MARGIN_REL,
      marginMinPixels: SAFETY_PX,
      studPlateMargin: STUD_PLATE,
      minVisibleFraction: MIN_VISIBLE_FRAC,
      minVisibleSamples: MIN_VISIBLE_SAMPLES,
      minTopFacing: MIN_TOP_FACING,
      capHwEqualsHh: true,
      centerTranslation: '仅相机 u/v 平面（方向与原机位逐分量相同）',
      wholeGroupInFrame: true,
      budget: POSE_COUNT,
    },
    skipped,
    warnings,
    limitations: [
      '预测不是支持率：只看模型可见几何，不读照片像素，也不预测真实对比度 / 光照 / 噪声；'
        + '「完整入镜且几何可见」只是必要条件',
      '圆件按标称内切圆柱 r=0.5、方板按整格名义盒；取景外框用整格外接盒 + 凸点余量，对圆板是保守超集',
      '透明件一律按实体遮挡（保守方向：宁可少报可见，绝不假设透光）；不读颜色 / 内部材质',
      '凸点只贡献高度余量，不参与遮挡：真实凸点会再挡掉一点圆板顶面',
      '窗口搜索是有限搜索（每机位每倍率桶只留前若干窗口），不是全空间最优；被丢弃的窗口数量如实报出',
      '三张倍率各自独立，不保证三张同倍率；未覆盖的候选只能退回全景观测',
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
          + '没有可特写的目标，shots 为空数组。'
          + (poses.length === 0
            ? '输入机位也是空数组（上游 22-A 在没有有效圆板时 planned=[]），所以这不是错误而是不适用。'
            : '机位虽然给了，但没有目标可用，同样不输出任何特写。'),
        counts: { input: candidates.length, qualified: 0, skipped: skipped.length },
        cost,
      },
    };
  }

  // ── 1. 基线实体 + 每机位的平面桶 + 每个候选的局部投影框与表面可见性 ─────────
  const baseShapes = buildShapes(model.parts, catalog);
  const n = targets.length;
  const poseInfo = shotPoses.map((pose) => ({
    pose,
    panoramaHw: pose.cam.hw,
    planeIndex: buildPlaneIndex(pose.cam, baseShapes, cost),
  }));

  // 每个候选新增圆板的真实实体形状（相邻新圆柱也参与遮挡）。
  const candModelById = new Map(candidates.map((c) => [c.id, c.model]));
  const addedShapesById = new Map();
  for (const target of targets) {
    const parts = candModelById.get(target.id)?.parts ?? [];
    const byId = new Map(parts.map((p) => [p.id, p]));
    addedShapesById.set(target.id, buildShapes(target.addedIds.map((id) => byId.get(id)).filter(Boolean), catalog));
  }

  /** 一个候选在一张机位上的顶面可见度（只看几何：朝相机的第一条射线是否撞到别的实体）。 */
  function surfaceOf(target, addedShapes, poseInfoOne) {
    const ctx = {
      planeIndex: poseInfoOne.planeIndex,
      shapes: baseShapes,
      cam: poseInfoOne.pose.cam,
      exclude: new Set(target.removedIds),
      extra: addedShapes,
    };
    let visible = 0, total = 0;
    for (const cell of target.cells) {
      const one = measurePartSurface({ cell, ctx, camera: poseInfoOne.pose, cost });
      visible += one.visible;
      total += one.total;
      cost.surfaceSamples += one.total;
    }
    const fraction = total ? visible / total : 0;
    return {
      visible,
      total,
      fraction: round4(fraction),
      enough: visible >= MIN_VISIBLE_SAMPLES && fraction >= MIN_VISIBLE_FRAC,
    };
  }

  // 局部投影框与表面可见度都只与（候选, 机位）有关，与窗口无关：先全部算好，后面搜索只查表。
  const targetInfo = targets.map((target) => {
    const addedShapes = addedShapesById.get(target.id);
    const info = {
      ...target,
      addedShapes,
      uvBox: poseInfo.map((poseInfoOne) => groupUVBox(poseInfoOne.pose.cam, target.cells)),
      surface: null,
    };
    info.surface = poseInfo.map((poseInfoOne) => surfaceOf(target, addedShapes, poseInfoOne));
    if (cost.work > MAX_WORK) throw fail('budget-exceeded', `几何预测工作量超过 ${MAX_WORK}`);
    return info;
  });

  // ── 2. 每机位的窗口（单候选群 / 邻近候选群前缀）────────────────────────────
  const padFrac = padFraction(size);
  const poseWindows = poseInfo.map((info, pi) => {
    const panoramaHw = info.panoramaHw;
    const boxes = targetInfo.map((t) => t.uvBox[pi]);
    const centers = boxes.map((b) => [(b.u0 + b.u1) / 2, (b.v0 + b.v1) / 2]);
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
      for (let k = -1; k < order.length; k++) {
        if (k >= 0) {
          const { j } = order[k];
          u0 = Math.min(u0, boxes[j].u0); u1 = Math.max(u1, boxes[j].u1);
          v0 = Math.min(v0, boxes[j].v0); v1 = Math.max(v1, boxes[j].v1);
        }
        const halfExtent = Math.max((u1 - u0) / 2, (v1 - v0) / 2);
        const neededHw = halfExtent / (1 - padFrac);
        const level = pickZoom(panoramaHw, neededHw);
        // 并集只会变大 ⇒ 所需半幅单调不减；连最小倍率都装不下时更大的并集也装不下。
        if (level === null) break;
        const centerU = (u0 + u1) / 2;
        const centerV = (v0 + v1) / 2;
        const hw = panoramaHw / level;
        const pad = padFrac * hw;
        const key = `${level}|${round4(centerU)}|${round4(centerV)}`;
        if (byKey.has(key)) { cost.windowsBuilt++; continue; }
        const covered = [];
        for (let j = 0; j < n; j++) {
          if (fitsWindow(boxes[j], centerU, centerV, hw, pad)) covered.push(j);
        }
        if (!covered.length) { cost.windowsBuilt++; continue; }
        const visible = covered.filter((j) => targetInfo[j].surface[pi].enough);
        const covMask = new Uint8Array(n);
        for (const j of covered) covMask[j] = 1;
        const visMask = new Uint8Array(n);
        for (const j of visible) visMask[j] = 1;
        byKey.set(key, {
          key,
          level,
          hw,
          centerU,
          centerV,
          covered,
          visible,
          covMask,
          visMask,
          fallback: false,
        });
        cost.windowsBuilt++;
      }
    }
    const all = [...byKey.values()];
    // 每个倍率桶按单机位指标取前若干（唯一截断），桶内平手按窗口键升序 —— 完全确定。
    const kept = [];
    let dropped = 0;
    for (const level of ZOOM_LEVELS) {
      const bucket = all.filter((w) => w.level === level);
      bucket.sort((a, b) => {
        if (a.visible.length !== b.visible.length) return b.visible.length - a.visible.length;
        if (a.covered.length !== b.covered.length) return b.covered.length - a.covered.length;
        return a.key < b.key ? -1 : (a.key > b.key ? 1 : 0);
      });
      kept.push(...bucket.slice(0, WINDOWS_PER_LEVEL));
      dropped += Math.max(0, bucket.length - WINDOWS_PER_LEVEL);
    }
    if (!kept.length) {
      // 退化保险：该机位下没有任何候选组能装进最小倍率。仍要给出**一张**特写（预算始终三张），
      // 但只能是“以最接近能装下的那一组为中心、最小倍率”的窗口，并如实记为未覆盖任何候选。
      let pick = 0;
      let bestHalf = Infinity;
      for (let j = 0; j < n; j++) {
        const box = boxes[j];
        const half = Math.max((box.u1 - box.u0) / 2, (box.v1 - box.v0) / 2);
        if (half < bestHalf - EPS) { bestHalf = half; pick = j; }
      }
      const box = boxes[pick];
      const level = ZOOM_LEVELS[0];
      const centerU = (box.u0 + box.u1) / 2;
      const centerV = (box.v0 + box.v1) / 2;
      const hw = panoramaHw / level;
      const pad = padFrac * hw;
      const covered = [];
      for (let j = 0; j < n; j++) if (fitsWindow(boxes[j], centerU, centerV, hw, pad)) covered.push(j);
      const visible = covered.filter((j) => targetInfo[j].surface[pi].enough);
      const covMask = new Uint8Array(n);
      for (const j of covered) covMask[j] = 1;
      const visMask = new Uint8Array(n);
      for (const j of visible) visMask[j] = 1;
      kept.push({
        key: `${level}|${round4(centerU)}|${round4(centerV)}`,
        level,
        hw,
        centerU,
        centerV,
        covered,
        visible,
        covMask,
        visMask,
        fallback: true,
      });
    }
    return { windows: kept, dropped, built: all.length };
  });

  // 两两非共线关系（方向由 az/el 决定，与窗口无关）。
  const indep = [[false, false, false], [false, false, false], [false, false, false]];
  const dots = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let a = 0; a < POSE_COUNT; a++) {
    for (let b = a + 1; b < POSE_COUNT; b++) {
      const d = absDot(shotPoses[a].dir, shotPoses[b].dir);
      dots[a][b] = d; dots[b][a] = d;
      indep[a][b] = d <= NONCOLLINEAR_COS + EPS;
      indep[b][a] = indep[a][b];
    }
  }

  /** 一机位一窗口的三元组指标（全部整数，严格字典序）。 */
  function scoreTriple(wins) {
    const cov = wins.map((w) => w.covMask);
    const vis = wins.map((w) => w.visMask);
    let twoViewCovered = 0, twoViewVisible = 0, twoViewHigh = 0, twoViewHighVisible = 0;
    let oneViewVisible = 0, oneViewCovered = 0;
    for (let j = 0; j < n; j++) {
      const c = [cov[0][j], cov[1][j], cov[2][j]];
      const v = [vis[0][j], vis[1][j], vis[2][j]];
      const count = c[0] + c[1] + c[2];
      if (count === 0) continue;
      oneViewCovered++;
      if (v[0] || v[1] || v[2]) oneViewVisible++;
      let pair = false, pairVisible = false, pairHigh = false, pairHighVisible = false;
      for (let a = 0; a < POSE_COUNT; a++) {
        for (let b = a + 1; b < POSE_COUNT; b++) {
          if (!indep[a][b] || !c[a] || !c[b]) continue;
          const bothVisible = Boolean(v[a] && v[b]);
          const bothHigh = wins[a].level >= HIGH_ZOOM && wins[b].level >= HIGH_ZOOM;
          pair = true;
          if (bothVisible) pairVisible = true;
          if (bothHigh) pairHigh = true;
          if (bothVisible && bothHigh) pairHighVisible = true;
        }
      }
      if (pair) twoViewCovered++;
      if (pairVisible) twoViewVisible++;
      if (pairHigh) twoViewHigh++;
      if (pairHighVisible) twoViewHighVisible++;
    }
    const zoomMilli = Math.round((wins[0].level + wins[1].level + wins[2].level) * 1000);
    return {
      twoViewVisible, twoViewHighVisible, twoViewCovered, twoViewHigh,
      oneViewVisible, oneViewCovered, zoomMilli,
    };
  }

  /** `> 0` 表示 `a` 严格优于 `b`；全等返回 0（保留枚举顺序里先出现的那个）。 */
  function compareScore(a, b) {
    for (const key of SELECTION_ORDER) {
      if (a[key] !== b[key]) return a[key] - b[key];
    }
    return 0;
  }

  // ── 3. 有限穷举：一机位一窗口 ───────────────────────────────────────────────
  let bestWins = null;
  let bestScore = null;
  let triples = 0;
  for (const w0 of poseWindows[0].windows) {
    if (cost.work > MAX_WORK) break;
    for (const w1 of poseWindows[1].windows) {
      for (const w2 of poseWindows[2].windows) {
        triples++;
        const wins = [w0, w1, w2];
        const score = scoreTriple(wins);
        cost.work += n + 8;
        if (bestWins === null || compareScore(score, bestScore) > 0) {
          bestScore = score;
          bestWins = wins;
        }
      }
    }
  }
  if (!bestWins) throw fail('invalid-geometry', '没有任何可用窗口（机位或候选几何异常）');

  // ── 4. 组装三张特写（方向不变、中心只在 u/v 平面、hw == hh）────────────────
  const shots = [];
  const perShot = [];
  for (let pi = 0; pi < POSE_COUNT; pi++) {
    const win = bestWins[pi];
    const pose = shotPoses[pi];
    const base = pose.cam;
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
    // 位置自检：平移量只在 u/v 平面内（与视线严格正交），且 hw 与 hh 相等。
    const offset = [cam.cx - base.cx, cam.cy - base.cy, cam.cz - base.cz];
    if (Math.abs(dot3(offset, pose.dir)) > 1e-9) {
      throw fail('invalid-geometry', `机位 ${pose.photoId} 的中心平移不在相机平面内`);
    }
    // 最终入框复核：用**实际**相机与安全边距重新确认整组入镜（部分入镜不算整组）。
    const pad = padFrac * hw;
    const coveredIds = [];
    const visibleIds = [];
    for (let j = 0; j < n; j++) {
      const box = targetInfo[j].uvBox[pi];
      const u0 = box.u0 - win.centerU, u1 = box.u1 - win.centerU;
      const v0 = box.v0 - win.centerV, v1 = box.v1 - win.centerV;
      if (!fitsWindow({ u0, u1, v0, v1 }, 0, 0, hw, pad)) continue;
      coveredIds.push(targets[j].id);
      if (targetInfo[j].surface[pi].enough) visibleIds.push(targets[j].id);
      // 像素口径复核：整组投影框必须离画幅边缘 ≥ SAFETY_PX（与上面同一把尺子，独立再算一次）。
      const p00 = uvToPixel({ hw, hh }, [u0, v0], size);
      const p11 = uvToPixel({ hw, hh }, [u1, v1], size);
      const minMargin = Math.min(p00[0], p11[0], size - 1 - p00[0], size - 1 - p11[0],
        p00[1], p11[1], size - 1 - p00[1], size - 1 - p11[1]);
      if (minMargin < SAFETY_PX - 1e-6) {
        throw fail('invalid-geometry', `候选 ${targets[j].id} 在 ${pose.photoId} 上边距不足（${round4(minMargin)}px）`);
      }
    }
    // 视野代价：特写窗口覆盖了模型投影框的多大一块、窗口里有多少是真模型而不是空白背景。
    let mu0 = Infinity, mu1 = -Infinity, mv0 = Infinity, mv1 = -Infinity;
    for (const shape of baseShapes) {
      const [lo, hi] = shapeBounds(shape);
      for (let c = 0; c < 8; c++) {
        const point = [c & 1 ? hi[0] : lo[0], c & 2 ? hi[1] : lo[1], c & 4 ? hi[2] : lo[2]];
        const [u, v] = planeUV(cam, point);
        if (u < mu0) mu0 = u; if (u > mu1) mu1 = u;
        if (v < mv0) mv0 = v; if (v > mv1) mv1 = v;
      }
    }
    const overlapU = Math.max(0, Math.min(mu1, hw) - Math.max(mu0, -hw));
    const overlapV = Math.max(0, Math.min(mv1, hw) - Math.max(mv0, -hw));
    const windowArea = (2 * hw) * (2 * hh);
    const modelBoxArea = Math.max(EPS, (mu1 - mu0) * (mv1 - mv0));
    shots.push({
      photoId: pose.photoId,
      az: pose.az,
      el: pose.el,
      size,
      cam,
      zoom: win.level,
      coveredIds,
    });
    perShot.push({
      photoId: pose.photoId,
      az: pose.az,
      el: pose.el,
      zoom: win.level,
      panoramaHw: round4(base.hw),
      hw: round4(hw),
      hh: round4(hh),
      centerOffset: { u: round4(win.centerU), v: round4(win.centerV) },
      center: { cx: round4(cam.cx), cy: round4(cam.cy), cz: round4(cam.cz) },
      windowFallback: win.fallback,
      marginWorld: round4(pad),
      marginPixels: round4((pad / hw) * (size - 1) / 2),
      zoomAreaFraction: round4(1 / (win.level * win.level)),
      resolutionGain: win.level,
      windowToModelBoxRatio: round4(windowArea / modelBoxArea),
      modelOverlapFraction: round4((overlapU * overlapV) / windowArea),
      coveredIds,
      visibleIds,
      coveredCount: coveredIds.length,
      visibleCount: visibleIds.length,
      windowCandidatesBuilt: poseWindows[pi].built,
      windowCandidatesDropped: poseWindows[pi].dropped,
      windowCandidatesKept: poseWindows[pi].windows.length,
    });
  }

  // ── 5. 覆盖情况与未覆盖目标（如实报告，不藏）───────────────────────────────
  const coverage = targets.map((target, j) => {
    const inShots = [];
    for (let pi = 0; pi < POSE_COUNT; pi++) {
      if (bestWins[pi].covered.includes(j)) inShots.push(pi);
    }
    const visibleIn = inShots.filter((pi) => targetInfo[j].surface[pi].enough);
    let noncollinearPairs = 0;
    for (let a = 0; a < inShots.length; a++) {
      for (let b = a + 1; b < inShots.length; b++) {
        if (indep[inShots[a]][inShots[b]]) noncollinearPairs++;
      }
    }
    return {
      id: target.id,
      cells: target.cells.map((c) => ({ id: c.partId, at: [c.x, c.y, c.z] })),
      coveredInShots: inShots.map((pi) => shotPoses[pi].photoId),
      visibleInShots: visibleIn.map((pi) => shotPoses[pi].photoId),
      zooms: inShots.map((pi) => bestWins[pi].level),
      noncollinearPairs,
      surface: targetInfo[j].surface.map((s, pi) => ({
        photoId: shotPoses[pi].photoId, fraction: s.fraction, visible: s.visible, total: s.total, enough: s.enough,
      })),
    };
  });
  const uncoveredTargets = [];
  for (let j = 0; j < n; j++) {
    const row = coverage[j];
    if (row.noncollinearPairs > 0) continue;
    // 这一组**单独**最多能被放大多少倍（只用来解释「为什么没覆盖」：< 1.5 就是连最小倍率都装不下）。
    let groupMaxZoom = 0;
    for (let pi = 0; pi < POSE_COUNT; pi++) {
      const box = targetInfo[j].uvBox[pi];
      const halfExtent = Math.max((box.u1 - box.u0) / 2, (box.v1 - box.v0) / 2);
      const level = poseInfo[pi].panoramaHw / halfExtent;
      if (level > groupMaxZoom) groupMaxZoom = level;
    }
    let reason = 'no-noncollinear-pair';
    if (row.coveredInShots.length === 0) {
      reason = groupMaxZoom < ZOOM_LEVELS[0] ? 'group-does-not-fit-smallest-zoom' : 'outside-every-selected-window';
    } else if (row.coveredInShots.length === 1) {
      reason = 'only-one-shot-covers-group';
    }
    uncoveredTargets.push({
      id: row.id,
      reason,
      coveredInShots: row.coveredInShots,
      groupMaxFittingZoom: round4(groupMaxZoom),
      groupMaxFittingZoomNote: `这组自己最多能放大 ${round4(groupMaxZoom)}×（< ${ZOOM_LEVELS[0]} 就是连最小倍率都装不下）`,
      surfaceFractions: row.surface.map((s) => s.fraction),
      note: '未覆盖的候选只能退回全景观测；本模块不伪造它的双机位特写',
    });
  }

  const coveredOnce = coverage.filter((c) => c.coveredInShots.length > 0).length;
  const visuallyOnly = coverage.filter((c) => c.surface.some((s) => s.enough)).length;

  return {
    shots,
    diagnostics: {
      ...baseDiagnostics,
      applicable: true,
      reason: 'planned-local-closeups',
      counts: {
        input: candidates.length,
        qualified: n,
        skipped: skipped.length,
        coveredInAnyShot: coveredOnce,
        coveredWithNoncollinearPair: bestScore.twoViewCovered,
        surfaceVisibleInAnyShot: visuallyOnly,
        uncoveredTargets: uncoveredTargets.length,
      },
      search: {
        windowsPerPose: poseWindows.map((w) => w.windows.length),
        windowsBuiltPerPose: poseWindows.map((w) => w.built),
        windowsDroppedPerPose: poseWindows.map((w) => w.dropped),
        windowsPerLevel: WINDOWS_PER_LEVEL,
        triplesEvaluated: triples,
        note: '有限搜索：每个机位每个倍率桶只保留单机位指标最好的若干窗口，再穷举「一机位一窗口」三元组',
      },
      poseIndependence: {
        absDots: [
          { pair: [shotPoses[0].photoId, shotPoses[1].photoId], absDot: round4(dots[0][1]), noncollinear: indep[0][1] },
          { pair: [shotPoses[0].photoId, shotPoses[2].photoId], absDot: round4(dots[0][2]), noncollinear: indep[0][2] },
          { pair: [shotPoses[1].photoId, shotPoses[2].photoId], absDot: round4(dots[1][2]), noncollinear: indep[1][2] },
        ],
        note: `只有 |dot| <= ${NONCOLLINEAR_COS} 的一对机位才算「两非共线观测」`,
      },
      selection: {
        order: [...SELECTION_ORDER],
        values: bestScore,
        rationale: `在 ${triples} 个「一机位一窗口」三元组里按字典序取最优：`
          + `非共线双机位都看得到顶面的候选 ${bestScore.twoViewVisible} 个`
          + `（其中两机位都 ≥${HIGH_ZOOM}× 的 ${bestScore.twoViewHighVisible} 个），`
          + `完整入镜（不看可见性）${bestScore.twoViewCovered} 个，`
          + `单机位入镜 ${bestScore.oneViewCovered} 个、单机位可见 ${bestScore.oneViewVisible} 个，`
          + `倍率 ${bestWins.map((w) => w.level).join('/')}`,
        note: '全部是几何预测值，不是实际照片支持率；supported/score 只能由 23-B/23-C 在真实照片上给出',
      },
      shots: perShot,
      coverage,
      uncoveredTargets,
      viewCost: {
        note: '视野代价：倍率 z 只保留 1/z² 的全景面积，未入镜的目标在本轮特写里根本没有观测',
        zoomAreaFractions: bestWins.map((w) => round4(1 / (w.level * w.level))),
        droppedTargets: uncoveredTargets.map((u) => u.id),
      },
      cost: {
        work: cost.work,
        shapeTests: cost.shapeTests,
        planeBucketInserts: cost.planeInserts,
        surfaceSamples: cost.surfaceSamples,
        windowsBuilt: cost.windowsBuilt,
        triplesEvaluated: triples,
        workLimit: MAX_WORK,
      },
    },
  };
}
