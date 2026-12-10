/**
 * @fileoverview 壳层 / 内腔提取（B1.3）。
 *
 * 背景（计划 §2.5、§3 R2）：`carveVisualHull` 是多视角掩膜求交，**不可能凭空挖出内部空腔**，
 * 于是笼状 / 空心模型（灯笼真值填充率 15%）被雕成 84% 的实心块，产出 244 件对真值 88 件。
 * 本模块在**拟合之前**对占据体素做一次「从外表面向里剥离」的壳层提取：
 *
 *   · 体素到「外部」（网格外 + 空体素）的 6 邻域距离 ≤ `thickness` 的保留，其余挖掉；
 *   · 最底 `keepBottomPlates` 片整层保留（否则整模悬空，`validate` 必报 floating）；
 *   · **已经比同尺寸实心体的壳更薄的输入不再二次挖空**（`alreadyHollow: true`）——
 *     否则会把真笼状模型挖穿。
 *
 * ## 空腔硬不变量（Phase 4B P1 修复）
 *
 * 显式 `cavities` 是**断言**，但只要断言本身是坏的（覆盖整模 / 清空或切断底层地基），
 * 之前会被如实执行到底：`keepLargestComponent` 拿到 0 个分量就静默返回空模型，
 * 或者把受保护的底层当成较小分量丢弃，产出「最低件从 y=4 开始」的悬空模型。
 * 现在每个 cavity 都要过三道硬门禁，任一不过就**拒收该条 cavity**并留下具名原因：
 *
 *   · `cavity-out-of-grid`    与网格完全无交集（全负数 / 完全越界）—— 跳过，不影响结果；
 *   · `cavity-empties-model`  应用后剩余占据为 0 —— 拒收；
 *   · `cavity-clears-ground`  输入在 `y=0` 有占据、应用后 `y=0` 被清空 —— 拒收；
 *   · `cavity-detaches-ground`（`carveShell` 层面）剥壳后保留的连通分量不含 `y=0` 接地体素，
 *     或接地分量不是最大分量 —— 判为「切断底层地基」，整条 cavity 回退。
 *
 * 全部被拒收时结果**逐位等于不带 cavities 的安全网格**，绝不「半应用」。
 *
 * 本模块是纯函数：不读盘、不改 `scale-gate` / `diff` 的任何阈值。
 */

import { detectRoundColumns } from './surface-classifier.js';

const DEFAULT_THICKNESS = 1;

/** 浅拷贝一个体素网格（保留原型与附加审计字段，数据数组全部重建）。 */
export function cloneVoxelGrid(grid) {
  const out = Object.create(Object.getPrototypeOf(grid));
  Object.assign(out, grid);
  out.dims = { ...grid.dims };
  out.data = new Uint8Array(grid.data);
  if (grid.colors) out.colors = new Int16Array(grid.colors);
  if (grid.rgbColors) out.rgbColors = new Int32Array(grid.rgbColors);
  return out;
}

function gridDims(grid) {
  return {
    X: Math.max(1, Math.round(grid.xStuds ?? grid.dims?.xStuds ?? 1)),
    Y: Math.max(1, Math.round(grid.yPlates ?? grid.dims?.yPlates ?? 1)),
    Z: Math.max(1, Math.round(grid.zStuds ?? grid.dims?.zStuds ?? 1)),
  };
}

/** 网格在 `y=0` 是否有占据（接地判据：产出的模型最低件必须落在 `y=0`）。 */
export function gridHasGround(grid) {
  const { X, Z } = gridDims(grid);
  const idx = (x, z) => z * X + x;
  for (let z = 0; z < Z; z++) {
    for (let x = 0; x < X; x++) if (grid.data[idx(x, z)]) return true;
  }
  return false;
}

/** 网格在 `y=0` 的占据体素数（`y=0` 是 `data` 的头 `X*Z` 项）。 */
function groundVoxelCount(data, dims) {
  const n = dims.X * dims.Z;
  let k = 0;
  for (let i = 0; i < n; i++) if (data[i]) k++;
  return k;
}

/** 6 邻域面相邻连通分量（返回每个分量的体素下标数组，按体素数降序）。 */
export function connectedComponents(grid) {
  const { X, Y, Z } = gridDims(grid);
  const total = X * Y * Z;
  const idx = (x, y, z) => (y * Z + z) * X + x;
  const seen = new Uint8Array(total);
  const comps = [];
  const stack = [];
  for (let i = 0; i < total; i++) {
    if (!grid.data[i] || seen[i]) continue;
    const cells = [];
    stack.push(i);
    seen[i] = 1;
    while (stack.length) {
      const cur = stack.pop();
      cells.push(cur);
      const x = cur % X;
      const z = Math.floor(cur / X) % Z;
      const y = Math.floor(cur / (X * Z));
      const push = (nx, ny, nz) => {
        if (nx < 0 || nx >= X || ny < 0 || ny >= Y || nz < 0 || nz >= Z) return;
        const ni = idx(nx, ny, nz);
        if (!grid.data[ni] || seen[ni]) return;
        seen[ni] = 1;
        stack.push(ni);
      };
      push(x - 1, y, z); push(x + 1, y, z);
      push(x, y - 1, z); push(x, y + 1, z);
      push(x, y, z - 1); push(x, y, z + 1);
    }
    comps.push(cells);
  }
  comps.sort((a, b) => b.length - a.length || a[0] - b[0]);
  return comps;
}

/**
 * 把一条「空腔盒」归一成与网格求交后的闭区间整数盒。
 *
 * 盒是**半开区间** `{x0,x1,y0,y1,z0,z1}`（`±Infinity` 表示该轴不设限，由网格尺寸 clamp）。
 * 非法 / 退化 / 与网格不相交的盒返回 `null`（调用方据此跳过，**不猜**）。
 *
 * @returns {{x0:number,x1:number,y0:number,y1:number,z0:number,z1:number,through:boolean,id:string|null}|null}
 */
export function normalizeCavityBox(cavity, dims) {
  if (!cavity || typeof cavity !== 'object') return null;
  const box = cavity.box && typeof cavity.box === 'object' ? cavity.box : cavity.region;
  if (!box || typeof box !== 'object') return null;
  const X = Math.max(1, Math.round(Number(dims?.X ?? dims?.xStuds ?? 1)));
  const Y = Math.max(1, Math.round(Number(dims?.Y ?? dims?.yPlates ?? 1)));
  const Z = Math.max(1, Math.round(Number(dims?.Z ?? dims?.zStuds ?? 1)));
  const clampAxis = (lo, hi, n) => {
    const a = Number.isFinite(Number(lo)) ? Math.round(Number(lo)) : 0;
    const b = Number.isFinite(Number(hi)) ? Math.round(Number(hi)) : n;
    return [Math.max(0, Math.min(n, a)), Math.max(0, Math.min(n, b))];
  };
  const [x0, x1] = clampAxis(box.x0, box.x1, X);
  const [y0, y1] = clampAxis(box.y0, box.y1, Y);
  const [z0, z1] = clampAxis(box.z0, box.z1, Z);
  if (!(x1 > x0 && y1 > y0 && z1 > z0)) return null;
  return {
    x0, x1, y0, y1, z0, z1,
    through: cavity.through === true || cavity.kind === 'through-hole',
    id: cavity.id ?? null,
  };
}

/** 空腔拒收原因（`carveShell` / `carveCavities` 的 `cavities[].reason` 取值）。 */
export const CAVITY_REJECT_REASONS = Object.freeze({
  outOfGrid: 'cavity-out-of-grid',
  /** 盒与网格有交集，但盒内本来就一个占据体素都没有（空腔已成立 / 门外没有料）。 */
  noVoxels: 'cavity-no-occupied-voxels',
  emptiesModel: 'cavity-empties-model',
  clearsGround: 'cavity-clears-ground',
  detachesGround: 'cavity-detaches-ground',
  invalid: 'invalid-or-out-of-grid',
});

/** 被拒收的 cavity 里，「跳过」类（无交集 / 空盒 / 非法盒）——不构成对网格的破坏。 */
function isSkippedCavity(c) {
  return c.applied === false
    && (c.reason === CAVITY_REJECT_REASONS.invalid
      || c.reason === CAVITY_REJECT_REASONS.outOfGrid
      || c.reason === CAVITY_REJECT_REASONS.noVoxels);
}

/**
 * 在网格的**副本**上试挖一个归一化后的盒，返回 `{ data, removed, rejected }`。
 *
 * 三道硬不变量（顺序即优先级），任一不过就整条拒收并**不改动传入的副本**：
 *   1. 与网格无交集（盒与网格边界无交 → `outOfGrid`；有交但盒内没有占据格 → `noVoxels`）；
 *   2. 应用后剩余占据为 0（不得清空主体）；
 *   3. 输入在 `y=0` 有占据、而应用后 `y=0` 被清空（不得清掉地基）。
 *
 * 返回的 `data` 只在 `rejected === null` 时才与传入 `data` 不同。
 */
function tryApplyCavityBox(data, box, dims, ctx) {
  const { X, Y, Z } = dims;
  const idx = (x, y, z) => (y * Z + z) * X + x;
  const next = new Uint8Array(data);
  let removedHere = 0;
  for (let y = Math.max(box.y0, ctx.keepBottomPlates); y < box.y1; y++) {
    for (let z = box.z0; z < box.z1; z++) {
      for (let x = box.x0; x < box.x1; x++) {
        const i = idx(x, y, z);
        if (!next[i]) continue;
        next[i] = 0;
        removedHere++;
      }
    }
  }
  if (removedHere === 0) {
    // 区分两件事：盒与网格在**几何上无交**（全负数 / 完全越界），还是盒内有交但已无料可挖
    // （门洞在剥壳 / 上一轮减法里已经成立）。前者是「越界 region」，后者只是「空操作」。
    const intersects = box.x1 > 0 && box.y1 > 0 && box.z1 > 0
      && box.x0 < X && box.y0 < Y && box.z0 < Z;
    return { data, removed: 0, rejected: intersects ? CAVITY_REJECT_REASONS.noVoxels : CAVITY_REJECT_REASONS.outOfGrid };
  }
  if (ctx.totalOccupied - removedHere <= 0) return { data, removed: 0, rejected: CAVITY_REJECT_REASONS.emptiesModel };
  if (ctx.hadGround && groundVoxelCount(next, dims) === 0) {
    return { data, removed: 0, rejected: CAVITY_REJECT_REASONS.clearsGround };
  }
  return { data: next, removed: removedHere, rejected: null };
}

/**
 * 逐条应用空腔，返回 `{ data, cavityVoxels, cavities }`。
 *
 * 被拒收的 cavity 记 `applied: false` + 具名 `reason`；应用后取消该条对 `data` 的全部影响
 * （即拒收 = 该条从未生效），因此「全部被拒收」与「没给 cavities」逐位相同。
 */
function applyCavityBoxes(data, cavityList, dims, ctx) {
  let cur = data;
  let cavityVoxels = 0;
  let totalOccupied = ctx.totalOccupied;
  const cavities = [];
  for (const cavity of cavityList) {
    const box = normalizeCavityBox(cavity, dims);
    if (!box) {
      cavities.push({ id: cavity?.id ?? null, applied: false, removed: 0, reason: CAVITY_REJECT_REASONS.invalid });
      continue;
    }
    const res = tryApplyCavityBox(cur, box, dims, { ...ctx, totalOccupied });
    if (res.rejected) {
      cavities.push({
        id: box.id,
        applied: false,
        removed: 0,
        reason: res.rejected,
        box: { x0: box.x0, x1: box.x1, y0: box.y0, y1: box.y1, z0: box.z0, z1: box.z1 },
      });
      continue;
    }
    cur = res.data;
    totalOccupied -= res.removed;
    cavityVoxels += res.removed;
    cavities.push({
      id: box.id,
      applied: true,
      removed: res.removed,
      box: { x0: box.x0, x1: box.x1, y0: box.y0, y1: box.y1, z0: box.z0, z1: box.z1 },
    });
  }
  return { data: cur, cavityVoxels, cavities, totalOccupied };
}

/**
 * 只做「显式空腔减法」（不剥壳、不填针孔）。
 *
 * 用途：`fitOnce` 的顺序是 `carveShell` → `fillPinholes`，而 `fillPinholes` 会把
 * 「水平四邻全占」的 1 格空洞重新填上 —— 一条 1 格宽的显式空腔（门缝 / 竖格窗）正好满足
 * 这个判据，会被针孔填充悄悄堵回去。所以拟合器在针孔填充**之后**再跑一次本函数，
 * 保证 `cavities` 断言的格最终一定是空的。
 *
 * 同样是纯函数、零 I/O；`cavities` 为空时**原样返回入参网格**（不 clone、不改一个字节）。
 * 与网格无交集、会清空主体或会清掉地基的 cavity 一律拒收并留下具名 `reason`
 * （见 `CAVITY_REJECT_REASONS`），拒收等于该条从未生效。
 *
 * @param {object} grid
 * @param {Array<object>} cavities
 * @param {object} [opts]
 * @param {number} [opts.keepBottomPlates=0] 底板保护层（这些片不会被挖）
 * @returns {{grid:object, removedVoxels:number, cavities:Array<object>,
 *   rejectedCavities:Array<object>, cavityRejected:boolean, skippedCavities:Array<object>}}
 */
export function carveCavities(grid, cavities, opts = {}) {
  const list = Array.isArray(cavities) ? cavities : [];
  if (list.length === 0) {
    return {
      grid, removedVoxels: 0, cavities: [], rejectedCavities: [], skippedCavities: [], cavityRejected: false,
    };
  }
  const dims = gridDims(grid);
  const keepBottomPlates = Number.isFinite(Number(opts.keepBottomPlates)) && Number(opts.keepBottomPlates) > 0
    ? Math.round(Number(opts.keepBottomPlates))
    : 0;
  const out = cloneVoxelGrid(grid);
  const src = grid.data;
  const ctx = {
    keepBottomPlates,
    hadGround: gridHasGround(grid),
    totalOccupied: src.reduce((n, v) => n + (v ? 1 : 0), 0),
  };
  const res = applyCavityBoxes(src, list, dims, ctx);
  if (res.cavityVoxels > 0) out.data.set(res.data);
  const rejected = res.cavities.filter((c) => c.applied === false && !isSkippedCavity(c));
  const skipped = res.cavities.filter(isSkippedCavity);
  return {
    grid: out,
    removedVoxels: res.cavityVoxels,
    cavities: res.cavities,
    rejectedCavities: rejected,
    skippedCavities: skipped,
    cavityRejected: rejected.length > 0,
    hadGround: ctx.hadGround,
  };
}

/**
 * 壳层提取。
 *
 * @param {object} grid  体素网格（`VoxelGrid` 或同形对象）
 * @param {object} [opts]
 * @param {number}  [opts.thickness=1]        壳层厚度（格）
 * @param {number}  [opts.keepBottomPlates=0] 最底 N 片整层保留（保证接地）
 * @param {boolean} [opts.keepLargestComponent=true] 挖空后只保留最大连通块（保证单一刚体）
 * @param {Array<object>} [opts.cavities]     **显式空腔减法**（`observation-priors.cavityBoxes` 的形状：
 *   `{id, kind, through, box:{x0,x1,y0,y1,z0,z1}}`，半开区间）。
 *   盒内已占据的体素在剥壳之前就被挖掉 —— 这是「门洞 / 内腔」在**视觉外壳里本来就看不见**时
 *   唯一能表达的办法（`carveVisualHull` 的掩膜求交永远填不出内部空腔）。
 *   · 缺省 / 空数组时**行为逐位不变**（默认路径零改动）；
 *   · `keepBottomPlates` 整层保护的格**不会被空腔挖掉**（否则整模悬空，`validate` 必报 floating）；
 *   · 挖完后仍然走「只保留最大连通块」，因此不会留下孤立碎片。
 * @returns {{grid:object, removedVoxels:number, alreadyHollow:boolean, shellThickness:number,
 *   keepBottomPlates:number, before:number, after:number, droppedComponents:number,
 *   droppedVoxels:number, cavityVoxels:number, cavities:Array<object>}}
 */
export function carveShell(grid, opts = {}) {
  const thickness = Number.isFinite(Number(opts.thickness)) && Number(opts.thickness) >= 1
    ? Math.round(Number(opts.thickness))
    : DEFAULT_THICKNESS;
  const keepBottomPlates = Number.isFinite(Number(opts.keepBottomPlates)) && Number(opts.keepBottomPlates) > 0
    ? Math.round(Number(opts.keepBottomPlates))
    : 0;
  const keepLargest = opts.keepLargestComponent !== false;

  const { X, Y, Z } = gridDims(grid);
  const total = X * Y * Z;
  const idx = (x, y, z) => (y * Z + z) * X + x;
  const out = cloneVoxelGrid(grid);
  const src = grid.data;
  const hadGround = gridHasGround(grid);

  // ⓪ 显式空腔减法（在剥壳之前）：只挖「原本有料、且不在底板保护层」的格。
  //    先做减法再算外部距离，壳层厚度会自然把空腔壁补齐 —— 门洞两侧不会变成孤岛。
  //    每条 cavity 都要过 `tryApplyCavityBox` 的三道硬不变量；被拒收的等于从未生效。
  const cavityList = Array.isArray(opts.cavities) ? opts.cavities : [];
  let appliedCavities = [];
  let cavityVoxels = 0;
  let working = src;
  if (cavityList.length > 0) {
    const applied = applyCavityBoxes(src, cavityList, { X, Y, Z }, {
      keepBottomPlates,
      hadGround,
      totalOccupied: src.reduce((n, v) => n + (v ? 1 : 0), 0),
    });
    cavityVoxels = applied.cavityVoxels;
    appliedCavities = applied.cavities;
    if (cavityVoxels > 0) {
      working = applied.data;
      out.data.set(working);
    }
  }

  // ① 到「外部」的 6 邻域距离：网格外与空体素都是外部（距离 0）。
  //    保留显式空腔减法之后的占据快照，供剥壳后的细柱接点恢复使用。
  const dist = new Int16Array(total).fill(-1);
  let frontier = [];
  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        const i = idx(x, y, z);
        if (!working[i]) { dist[i] = 0; continue; }
        const exterior = x === 0 || x === X - 1 || y === 0 || y === Y - 1 || z === 0 || z === Z - 1
          || !working[idx(x - 1, y, z)] || !working[idx(x + 1, y, z)]
          || !working[idx(x, y - 1, z)] || !working[idx(x, y + 1, z)]
          || !working[idx(x, y, z - 1)] || !working[idx(x, y, z + 1)];
        if (exterior) { dist[i] = 1; frontier.push(i); }
      }
    }
  }
  // ② 逐层向里推进
  for (let d = 2; d <= thickness + 1 && frontier.length; d++) {
    const next = [];
    for (const cur of frontier) {
      const x = cur % X;
      const z = Math.floor(cur / X) % Z;
      const y = Math.floor(cur / (X * Z));
      const visit = (nx, ny, nz) => {
        if (nx < 0 || nx >= X || ny < 0 || ny >= Y || nz < 0 || nz >= Z) return;
        const ni = idx(nx, ny, nz);
        if (dist[ni] !== -1) return;
        dist[ni] = d;
        next.push(ni);
      };
      visit(x - 1, y, z); visit(x + 1, y, z);
      visit(x, y - 1, z); visit(x, y + 1, z);
      visit(x, y, z - 1); visit(x, y, z + 1);
    }
    frontier = next;
  }

  // ③ 距离 ≤ thickness 的保留；最底 keepBottomPlates 片整层保留
  let removed = 0;
  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        const i = idx(x, y, z);
        if (!working[i]) continue;
        const keep = y < keepBottomPlates || (dist[i] >= 1 && dist[i] <= thickness) || opts.preserveCells?.has(i);
        if (!keep) { out.data[i] = 0; removed++; }
      }
    }
  }

  // 细柱本身都是外表面，但端部伸入厚平台时，紧贴柱端的承接格可能在壳内。
  // 沿两端的原始料柱补到现存壳面，保证这些细柱在连通块筛选前仍与平台相接。
  if (removed > 0) {
    const { runs } = detectRoundColumns({ data: working, xStuds: X, yPlates: Y, zStuds: Z });
    // 按原始剥壳距离判断路径是否到达壳面；不能把另一根柱刚恢复的格误当作壳面。
    for (const { x, z, y0, y1 } of runs) {
      for (const { start, step } of [{ start: y0 - 1, step: -1 }, { start: y1, step: 1 }]) {
        for (let y = start; y >= keepBottomPlates && y < Y; y += step) {
          const i = idx(x, y, z);
          if (!working[i] || (dist[i] >= 1 && dist[i] <= thickness)) break;
          if (!out.data[i]) {
            out.data[i] = working[i];
            removed--;
          }
        }
      }
    }
  }

  // ③b 对角桥接（可选）：无显式空腔减法的壳层中，对角相接的两格在 6 邻域下不连通。
  //     从原始占据补一个面邻接格。显式空腔路径沿用已减材的壳层，不做这种通用回填。
  let bridged = 0;
  if (opts.bridgeDiagonals === true && cavityVoxels === 0) {
    const has = (g, x, y, z) => (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) ? 0 : (g[idx(x, y, z)] ? 1 : 0);
    for (let y = 0; y < Y; y++) {
      for (let z = 0; z < Z; z++) {
        for (let x = 0; x < X; x++) {
          if (!has(out.data, x, y, z)) continue;
          for (const [dx, dz] of [[1, 1], [1, -1]]) {
            if (!has(out.data, x + dx, y, z + dz)) continue;
            if (has(out.data, x + dx, y, z) || has(out.data, x, y, z + dz)) continue;
            const cand = has(working, x + dx, y, z) ? [x + dx, z] : (has(working, x, y, z + dz) ? [x, z + dz] : null);
            if (!cand) continue;
            const bi = idx(cand[0], y, cand[1]);
            if (!out.data[bi]) { out.data[bi] = 1; bridged++; }
          }
        }
      }
    }
  }

  // ④ 保留连通块：默认取最大分量（单一刚体）；有 cavities 时额外要求**保留下来的分量含
  //    `y=0` 的接地体素**。原来的「只留最大分量」在整底 cavity / 剥壳切穿底层时会把受
  //    保护的底板当小分量丢掉，产出「最低件从 y=4 开始」的悬空模型（审计 P1-2）。
  //    现在只要接地分量不是最大分量（或接地体素被切没了），就判为「切断底层地基」：
  //    整条空腔集合作废，回退到**不带 cavities 的安全网格**（`cavityRejected: true`）。
  //    无 cavities 时这条约束完全不介入——默认路径逐位不变。
  let droppedComponents = 0;
  let droppedVoxels = 0;
  let defeatsGround = false;
  if (keepLargest && (removed > 0 || cavityVoxels > 0)) {
    const comps = connectedComponents(out);
    if (comps.length > 1) {
      const groundIdx = hadGround && cavityVoxels > 0
        ? comps.findIndex((cells) => cells.some((i) => i < X * Z))
        : 0;
      defeatsGround = hadGround && cavityVoxels > 0 && groundIdx !== 0;
      for (let c = 0; c < comps.length; c++) {
        if (c === 0) continue;
        droppedComponents++;
        droppedVoxels += comps[c].length;
        for (const i of comps[c]) out.data[i] = 0;
      }
    }
  }

  const rejectedCavities = appliedCavities.filter((c) => c.applied === false && !isSkippedCavity(c));
  const skippedCavities = appliedCavities.filter(isSkippedCavity);
  if (defeatsGround) {
    // 回退：整条空腔集合作废，按「不带 cavities」的参数重算（安全网格 = 默认路径）。
    const safe = carveShell(grid, { ...opts, cavities: [] });
    safe.cavities = [
      ...appliedCavities.map((c) => (c.applied === true
        ? { ...c, applied: false, reason: CAVITY_REJECT_REASONS.detachesGround }
        : c)),
    ];
    safe.skippedCavities = skippedCavities.map((c) => ({ ...c }));
    safe.rejectedCavities = [
      ...rejectedCavities.map((c) => ({ ...c })),
      ...appliedCavities.filter((c) => c.applied === true)
        .map((c) => ({ ...c, applied: false, reason: CAVITY_REJECT_REASONS.detachesGround })),
    ];
    safe.cavityRejected = safe.rejectedCavities.length > 0;
    safe.cavityVoxels = 0;
    return safe;
  }

  const before = grid.count ? grid.count() : src.reduce((n, v) => n + (v ? 1 : 0), 0);
  const after = out.count ? out.count() : out.data.reduce((n, v) => n + (v ? 1 : 0), 0);

  return {
    grid: out,
    removedVoxels: removed + droppedVoxels + cavityVoxels,
    carvedVoxels: removed,
    cavityVoxels,
    cavities: appliedCavities,
    bridgedVoxels: bridged,
    alreadyHollow: removed === 0 && droppedVoxels === 0 && cavityVoxels === 0,
    shellThickness: thickness,
    keepBottomPlates,
    before,
    after,
    droppedComponents,
    droppedVoxels,
    hadGround,
    rejectedCavities: rejectedCavities.map((c) => ({ ...c })),
    skippedCavities: skippedCavities.map((c) => ({ ...c })),
    cavityRejected: rejectedCavities.length > 0,
  };
}

/**
 * 填平「针孔」：壳层里被四邻包住的 1 格空洞。
 *
 * 为什么需要：`carveVisualHull` 是多视角掩膜求交，灯笼这类笼状模型在多个视角下会留下
 * 大量 1 格大小的斜向噪点（实测壳层里 1 格空洞成片）。而乐高零件的最小粒度是 1×1，
 * 一个被四面包住的 1 格空洞**永远铺不满**（没有零件能正好塞进去而不与四邻穿模），
 * 只能把周围的件切碎去绕开它——实测单层 55 格铺出 25 件（2.2 格/件）。
 *
 * 判据刻意保守（只填「几何上只能是噪声」的空洞）：
 *   · 水平四邻全占（墙上的 1 格洞）；
 *   · 上下皆占且水平 ≥3 邻占（竖向 1 格针孔）。
 * 填完不改变外轮廓（被填的格四周都有料），因此不会损伤 `diff` 的轮廓分。
 *
 * @param {object} grid
 * @param {object} [opts]
 * @param {number} [opts.maxIterations=3]
 * @returns {{grid:object, filled:number}}
 */
export function fillPinholes(grid, opts = {}) {
  const { X, Y, Z } = gridDims(grid);
  const maxIterations = Number.isFinite(Number(opts.maxIterations)) ? Math.max(1, Math.round(Number(opts.maxIterations))) : 3;
  const idx = (x, y, z) => (y * Z + z) * X + x;
  const out = cloneVoxelGrid(grid);
  let filled = 0;
  for (let it = 0; it < maxIterations; it++) {
    let changed = 0;
    for (let y = 0; y < Y; y++) {
      for (let z = 0; z < Z; z++) {
        for (let x = 0; x < X; x++) {
          if (out.data[idx(x, y, z)]) continue;
          const nxp = x + 1 < X && out.data[idx(x + 1, y, z)] ? 1 : 0;
          const nxn = x - 1 >= 0 && out.data[idx(x - 1, y, z)] ? 1 : 0;
          const nzp = z + 1 < Z && out.data[idx(x, y, z + 1)] ? 1 : 0;
          const nzn = z - 1 >= 0 && out.data[idx(x, y, z - 1)] ? 1 : 0;
          const horiz = nxp + nxn + nzp + nzn;
          const up = y + 1 < Y && out.data[idx(x, y + 1, z)] ? 1 : 0;
          const dn = y - 1 >= 0 && out.data[idx(x, y - 1, z)] ? 1 : 0;
          if (horiz === 4 || (up && dn && horiz >= 3)) {
            out.data[idx(x, y, z)] = 1;
            changed++;
          }
        }
      }
    }
    if (changed === 0) break;
    filled += changed;
  }
  return { grid: out, filled };
}

/**
 * 诊断用：输入体素相对「自身包围盒实心体」的填充率。
 * 接近 1 说明雕刻把内部填实了（需要剥壳）；远小于 1 说明本来就是笼状。
 */
export function bboxFillRatio(grid) {
  const { X, Y, Z } = gridDims(grid);
  let minX = X, maxX = -1, minY = Y, maxY = -1, minZ = Z, maxZ = -1;
  let n = 0;
  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        if (!grid.data[(y * Z + z) * X + x]) continue;
        n++;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
      }
    }
  }
  if (n === 0) return 0;
  const vol = (maxX - minX + 1) * (maxY - minY + 1) * (maxZ - minZ + 1);
  return +(n / Math.max(1, vol)).toFixed(4);
}
