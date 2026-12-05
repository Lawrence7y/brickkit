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
 * 本模块是纯函数：不读盘、不改 `scale-gate` / `diff` 的任何阈值。
 */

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
 * 壳层提取。
 *
 * @param {object} grid  体素网格（`VoxelGrid` 或同形对象）
 * @param {object} [opts]
 * @param {number}  [opts.thickness=1]        壳层厚度（格）
 * @param {number}  [opts.keepBottomPlates=0] 最底 N 片整层保留（保证接地）
 * @param {boolean} [opts.keepLargestComponent=true] 挖空后只保留最大连通块（保证单一刚体）
 * @returns {{grid:object, removedVoxels:number, alreadyHollow:boolean, shellThickness:number,
 *   keepBottomPlates:number, before:number, after:number, droppedComponents:number,
 *   droppedVoxels:number}}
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

  // ① 到「外部」的 6 邻域距离：网格外与空体素都是外部（距离 0）。
  const dist = new Int16Array(total).fill(-1);
  let frontier = [];
  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        const i = idx(x, y, z);
        if (!src[i]) { dist[i] = 0; continue; }
        const exterior = x === 0 || x === X - 1 || y === 0 || y === Y - 1 || z === 0 || z === Z - 1
          || !src[idx(x - 1, y, z)] || !src[idx(x + 1, y, z)]
          || !src[idx(x, y - 1, z)] || !src[idx(x, y + 1, z)]
          || !src[idx(x, y, z - 1)] || !src[idx(x, y, z + 1)];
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
        if (!src[i]) continue;
        const keep = y < keepBottomPlates || (dist[i] >= 1 && dist[i] <= thickness);
        if (!keep) { out.data[i] = 0; removed++; }
      }
    }
  }

  // ③b 对角桥接（可选）：壳层里「阶梯状对角相接」的两格在 6 邻域下不连通，
  //     而乐高零件只能靠面相邻扣合——这类壳层铺出来的模型必然断成好几块。
  //     这里在**原始占据**允许的前提下补一格桥接，让壳层在层内面相邻连通。
  let bridged = 0;
  if (opts.bridgeDiagonals === true) {
    const has = (g, x, y, z) => (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) ? 0 : (g[idx(x, y, z)] ? 1 : 0);
    for (let y = 0; y < Y; y++) {
      for (let z = 0; z < Z; z++) {
        for (let x = 0; x < X; x++) {
          if (!has(out.data, x, y, z)) continue;
          for (const [dx, dz] of [[1, 1], [1, -1]]) {
            if (!has(out.data, x + dx, y, z + dz)) continue;
            if (has(out.data, x + dx, y, z) || has(out.data, x, y, z + dz)) continue;
            const cand = has(src, x + dx, y, z) ? [x + dx, z] : (has(src, x, y, z + dz) ? [x, z + dz] : null);
            if (!cand) continue;
            const bi = idx(cand[0], y, cand[1]);
            if (!out.data[bi]) { out.data[bi] = 1; bridged++; }
          }
        }
      }
    }
  }

  // ④ 只保留最大连通块（挖空后可能留下与主体只靠已被挖掉的体素相连的碎片）
  let droppedComponents = 0;
  let droppedVoxels = 0;
  if (keepLargest && removed > 0) {
    const comps = connectedComponents(out);
    if (comps.length > 1) {
      for (let c = 1; c < comps.length; c++) {
        droppedComponents++;
        droppedVoxels += comps[c].length;
        for (const i of comps[c]) out.data[i] = 0;
      }
    }
  }

  const before = grid.count ? grid.count() : src.reduce((n, v) => n + (v ? 1 : 0), 0);
  const after = out.count ? out.count() : out.data.reduce((n, v) => n + (v ? 1 : 0), 0);

  return {
    grid: out,
    removedVoxels: removed + droppedVoxels,
    carvedVoxels: removed,
    bridgedVoxels: bridged,
    alreadyHollow: removed === 0 && droppedVoxels === 0,
    shellThickness: thickness,
    keepBottomPlates,
    before,
    after,
    droppedComponents,
    droppedVoxels,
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
