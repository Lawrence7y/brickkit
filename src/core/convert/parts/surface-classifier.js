/**
 * @fileoverview 外表面体素分类（B1.4）。
 *
 * 输入是（已剥壳的）占据体素，输出是**每个外表面格**的表面类别：
 * `box | slope | cslope | round | tile | plate | arch | step`。
 *
 * 判据只用**局部 6 邻域 + 竖直邻域占用模式**（不引入新依赖、不读盘）：
 *
 * | 类别      | 判据 |
 * |---|---|
 * | `plate`   | 该格上下皆空 —— 竖直孤立，结构上只可能是 1 片厚的板/瓦 |
 * | `arch`    | 同上，但左右（或前后）两侧都有料 —— 跨越空腔的 1 片薄拱 |
 * | `round`   | 水平 4 邻域**全空**（独立立柱）；或「凸尖」：恰有 2 个互相垂直的水平邻格且补齐 2×2 的对角格为空 |
 * | `slope`   | 该格上方 1 片空、上方 2 片也空，而内侧邻格上方仍有料 —— 外侧比内侧矮一级的斜面 |
 * | `cslope`  | 同上且上方整层（3 片）皆空 —— 弧面斜坡（无凸点） |
 * | `step`    | 该格上方整层空、但内侧邻格上方也空 —— 单纯的台阶收窄（不换斜坡件） |
 * | `tile`    | 顶层外露且**显式允许**（`opts.tileHint` / BOM 含 tile）——只作候选提示 |
 * | `box`     | 其余全部（默认） |
 *
 * 刻意保守：纯立方体必须全判 `box`（`plate`/`round`/`slope` 判据在实心立方体上都不成立），
 * 且 `tile` 只在有 BOM/提示时才出——否则任何模型的平顶都会被换成无凸点的瓦，
 * 上面立刻悬空。
 *
 * 本模块**只产出类别提示**，不决定件号；件号由 `part-catalog-index.js` 查表得到。
 */

export const SURFACE_KINDS = Object.freeze(['box', 'slope', 'cslope', 'round', 'tile', 'plate', 'arch', 'step']);

function gridDims(grid) {
  return {
    X: Math.max(1, Math.round(grid.xStuds ?? grid.dims?.xStuds ?? 1)),
    Y: Math.max(1, Math.round(grid.yPlates ?? grid.dims?.yPlates ?? 1)),
    Z: Math.max(1, Math.round(grid.zStuds ?? grid.dims?.zStuds ?? 1)),
  };
}

/**
 * 把一条提示归一成 `{kind, rot, box, facing, region, weight}`。
 *
 * 兼容两种来源：
 *   · `observation-priors.surfaceHints` —— 已归一半开 `box` + 显式 `rot` / `facing`；
 *   · 直接手写的 `{kind, rot, region:{x:[a,b],...}}`（旧调用方）。
 * 两条路径都不改「hint 覆盖几何判据」的既有语义。
 */
function normalizeHint(h) {
  if (!h || typeof h !== 'object') return null;
  if (!SURFACE_KINDS.includes(h.kind)) return null;
  let rot = Number.isFinite(Number(h.rot)) ? (((Math.round(Number(h.rot) / 90) * 90) % 360) + 360) % 360 : null;
  if (rot === null && typeof h.facing === 'string' && FACING_ROT[h.facing] !== undefined) rot = FACING_ROT[h.facing];
  const box = h.box && typeof h.box === 'object'
    ? h.box
    : regionToBox(h.region);
  if (!box) return null;
  return {
    kind: h.kind,
    rot,
    box,
    id: h.id ?? null,
    weight: Number.isFinite(Number(h.confidence)) ? Number(h.confidence) : 1,
  };
}

/** region（整数或 `[min,max]`）→ 半开盒；全轴缺省返回 null（调用方跳过这条提示）。 */
function regionToBox(region) {
  if (region == null) return null;
  if (typeof region !== 'object') return null;
  const box = {};
  let any = false;
  for (const axis of ['x', 'y', 'z']) {
    const v = region[axis];
    if (v === undefined || v === null) continue;
    if (Number.isInteger(v)) { box[`${axis}0`] = v; box[`${axis}1`] = v + 1; any = true; continue; }
    if (Array.isArray(v) && v.length === 2 && Number.isInteger(v[0]) && Number.isInteger(v[1])) {
      box[`${axis}0`] = v[0]; box[`${axis}1`] = v[1] + 1; any = true; continue;
    }
    return null;
  }
  return any ? box : null;
}

/** 朝向 → rot（与 `observation-priors.FACING_TO_ROT` 同口径；本模块自持一份以免循环依赖）。 */
const FACING_ROT = Object.freeze({ '+z': 0, '-x': 90, '-z': 180, '+x': 270 });

function inBox(box, x, y, z) {
  if (box.x0 !== undefined && !(x >= box.x0 && x < box.x1)) return false;
  if (box.y0 !== undefined && !(y >= box.y0 && y < box.y1)) return false;
  if (box.z0 !== undefined && !(z >= box.z0 && z < box.z1)) return false;
  return true;
}

/**
 * 找出沿 Y 轴重复、横截面稳定的细柱。
 *
 * 纯占据体素没有真实圆弧信息，因此这里只接受连续至少三片、每一层局部
 * 横截面积不超过 2×2 且不连接到大块实体的柱段。这个证据足以把 1×1 / 2×2
 * 圆砖柱与普通实心墙区分开，同时不会改变默认分类器的保守行为。
 */
function detectRoundColumnCells(g, X, Y, Z, opts = {}) {
  const minRun = Math.max(3, Math.round(Number(opts.roundColumnMinRun) || 3));
  const maxArea = Math.max(1, Math.round(Number(opts.roundColumnMaxArea) || 4));
  const result = new Set();
  const index = (x, y, z) => `${x},${y},${z}`;
  const localCrossSection = (x, y, z) => {
    let count = 0;
    let minX = X, maxX = -1, minZ = Z, maxZ = -1;
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (!g(x + dx, y, z + dz)) continue;
        count++;
        minX = Math.min(minX, x + dx);
        maxX = Math.max(maxX, x + dx);
        minZ = Math.min(minZ, z + dz);
        maxZ = Math.max(maxZ, z + dz);
      }
    }
    const width = maxX >= minX ? maxX - minX + 1 : 0;
    const depth = maxZ >= minZ ? maxZ - minZ + 1 : 0;
    return { count, width, depth };
  };

  for (let z = 0; z < Z; z++) {
    for (let x = 0; x < X; x++) {
      let y = 0;
      while (y < Y) {
        if (!g(x, y, z)) { y++; continue; }
        const y0 = y;
        while (y < Y && g(x, y, z)) y++;
        const y1 = y;
        if (y1 - y0 < minRun) continue;
        let stable = true;
        for (let py = y0; py < y1; py++) {
          const cross = localCrossSection(x, py, z);
          if (!(cross.count <= maxArea && cross.width <= 2 && cross.depth <= 2)) {
            stable = false;
            break;
          }
        }
        if (!stable) continue;
        for (let py = y0; py < y1; py++) result.add(index(x, py, z));
      }
    }
  }
  return result;
}

/**
 * 找出一层中连续重复的细柱横截面，供课程和拟合器使用。
 * 返回值只包含诊断信息，不暴露任何模型名或件号。
 */
export function detectRoundColumns(grid, opts = {}) {
  const { X, Y, Z } = gridDims(grid);
  const g = (x, y, z) => (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z)
    ? 0
    : (grid.data[(y * Z + z) * X + x] ? 1 : 0);
  const cells = detectRoundColumnCells(g, X, Y, Z, opts);
  const runs = [];
  const seen = new Set();
  for (const key of cells) {
    if (seen.has(key)) continue;
    const [x, y, z] = key.split(',').map(Number);
    let y1 = y;
    while (cells.has(`${x},${y1 + 1},${z}`)) y1++;
    for (let py = y; py <= y1; py++) seen.add(`${x},${py},${z}`);
    runs.push({ x, z, y0: y, y1: y1 + 1, h: y1 - y + 1 });
  }
  runs.sort((a, b) => a.y0 - b.y0 || a.z - b.z || a.x - b.x);
  return { cells, runs };
}


/**
 * 盒是否与网格有交集（供 `clipHintBoxToGrid` 与调用方复用）。
 * `undefined` / `null` 端点表示该轴不设限。
 */
export function boxIntersectsGrid(box, dims) {
  if (!box || typeof box !== 'object') return false;
  const { X, Y, Z } = gridDims(dims || {});
  const lo = (v, n) => (v == null ? 0 : Math.max(0, Math.min(n, Number(v))));
  const hi = (v, n) => (v == null ? n : Math.max(0, Math.min(n, Number(v))));
  return hi(box.x1, X) > lo(box.x0, X)
    && hi(box.y1, Y) > lo(box.y0, Y)
    && hi(box.z1, Z) > lo(box.z0, Z);
}

/**
 * 把盒裁剪到网格边界内；与网格完全无交集（全负数 / 完全越界）返回 `null`。
 *
 * 这是 `hints` 在被用于覆盖几何判据**之前**的网格交集门禁：无交集的 `surface` 整条跳过
 * 并记入 `hintWarnings`（具名 `obs-region-out-of-bounds`），不得静默生效。
 */
export function clipHintBoxToGrid(box, dims) {
  if (!box || typeof box !== 'object') return null;
  const { X, Y, Z } = gridDims(dims || {});
  const out = { ...box };
  for (const [axis, n] of [['x', X], ['y', Y], ['z', Z]]) {
    const lo = box[`${axis}0`];
    const hi = box[`${axis}1`];
    if (lo == null && hi == null) continue;
    const a = lo == null ? 0 : Math.max(0, Math.min(n, Number(lo)));
    const b = hi == null ? n : Math.max(0, Math.min(n, Number(hi)));
    if (!(b > a)) return null;
    out[`${axis}0`] = a;
    out[`${axis}1`] = b;
  }
  return out;
}

/**
 * 分类全部外表面格。
 *
 * @param {object} grid
 * @param {object} [opts]
 * @param {boolean} [opts.roundTips=false]  是否启用「凸尖」round 判据（默认只认独立立柱）
 * @param {boolean} [opts.roundColumns=false] 是否启用连续竖直细柱证据（1×1 / 2×2）
 * @param {boolean} [opts.tileHint=false]   是否允许把外露平顶判成 tile
 * @param {Array<object>} [opts.hints]      可选表面断言。支持两种形状：
 *   `{kind, region:{x:[a,b],y:[a,b],z:[a,b]}}`（旧）与
 *   `{kind, rot|facing, box:{x0,x1,y0,y1,z0,z1}, confidence}`（`observation-priors.surfaceHints`）。
 *   多条提示重叠时按 `confidence` 降序取**最后一条**（调用方已排序，确定性不变）；
 *   `rot`/`facing` 给出时同时覆盖几何判据的朝向。
 * @returns {{cells:Array<{x:number,y:number,z:number,kind:string,rot:number}>,
 *   histogram:Record<string,number>, columns:Map<string,string>, hintHits:Record<string,number>,
 *   roundColumns:Array<object>,
 *   hintWarnings:Array<object>}}
 */
export function classifySurfaceCells(grid, opts = {}) {
  const { X, Y, Z } = gridDims(grid);
  const roundTips = opts.roundTips === true;
  const roundColumns = opts.roundColumns === true;
  const tileHint = opts.tileHint === true;
  const hintWarnings = [];
  const rawHints = Array.isArray(opts.hints) ? opts.hints : [];
  const hints = [];
  for (const [index, raw] of rawHints.entries()) {
    const h = normalizeHint(raw);
    if (!h) continue;
    // 网格交集门禁：无交集的提示整条跳过并留具名 warning，绝不当作有效覆盖。
    const clipped = clipHintBoxToGrid(h.box, grid);
    if (!clipped) {
      hintWarnings.push({
        code: 'obs-region-out-of-bounds',
        msg: `hints[${index}] 的 region 与网格完全没有交集（如全负数 / 完全越界），已跳过且不生效`,
        index,
        id: h.id ?? null,
        kind: h.kind,
      });
      continue;
    }
    hints.push({ ...h, box: clipped });
  }
  hints.sort((a, b) => (a.weight - b.weight) || String(a.id ?? '').localeCompare(String(b.id ?? '')));
  const hintHits = {};

  const g = (x, y, z) => (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z)
    ? 0
    : (grid.data[(y * Z + z) * X + x] ? 1 : 0);
  const roundColumnCells = roundColumns ? detectRoundColumnCells(g, X, Y, Z, opts) : new Set();

  const cells = [];
  const histogram = {};
  for (const k of SURFACE_KINDS) histogram[k] = 0;
  const columns = new Map();

  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        if (!g(x, y, z)) continue;
        const up = g(x, y + 1, z);
        const dn = g(x, y - 1, z);
        const nxp = g(x + 1, y, z), nxn = g(x - 1, y, z);
        const nzp = g(x, y, z + 1), nzn = g(x, y, z - 1);
        const surface = !up || !dn || !nxp || !nxn || !nzp || !nzn
          || x === 0 || x === X - 1 || y === 0 || y === Y - 1 || z === 0 || z === Z - 1;
        if (!surface) continue;

        const horizCount = nxp + nxn + nzp + nzn;
        let kind = 'box';
        let rot = 0;

        if (roundColumnCells.has(`${x},${y},${z}`)) {
          kind = 'round';
        } else if (!up && !dn) {
          // 竖直孤立：1 片厚
          const spansX = nxp && nxn;
          const spansZ = nzp && nzn;
          kind = (spansX || spansZ) ? 'arch' : 'plate';
        } else if (horizCount === 0) {
          kind = 'round';
        } else if (roundTips && horizCount === 2
          && ((nxp && nzp) || (nxp && nzn) || (nxn && nzp) || (nxn && nzn))) {
          // 凸尖：两个水平邻格互相垂直，且补齐 2×2 的对角格为空
          const dx = nxp ? 1 : -1;
          const dz = nzp ? 1 : -1;
          if (!g(x + dx, y, z + dz)) {
            kind = 'round';
            rot = dx > 0 ? (dz > 0 ? 0 : 90) : (dz > 0 ? 270 : 180);
          }
        }

        if (kind === 'box' && !up) {
          // 上方空：看内侧是否更高 —— 斜面 / 台阶判据。
          // `d` 指向「内侧」；外侧一格必须是空的（否则这一格不是外轮廓）。
          const dirs = [
            { dx: 0, dz: -1, rot: 0 },
            { dx: 1, dz: 0, rot: 90 },
            { dx: 0, dz: 1, rot: 180 },
            { dx: -1, dz: 0, rot: 270 },
          ];
          for (const d of dirs) {
            if (g(x - d.dx, y, z - d.dz)) continue;          // 外侧还有料 → 不是这个方向的轮廓
            // 向内找第一格「本层有料、且上方也有料」的邻格（1~3 格内）。
            // 只找「本层有料」的第一格会漏掉 2 格宽的台阶（它的内沿在第 2 格）。
            let k = 0;
            for (let s = 1; s <= 3; s++) {
              const ix = x + d.dx * s, iz = z + d.dz * s;
              if (g(ix, y, iz) && g(ix, y + 1, iz)) { k = s; break; }
            }
            if (k === 0) continue;
            const ix = x + d.dx * k, iz = z + d.dz * k;
            if (g(ix, y + 2, iz)) {
              // 内侧高、外侧低 → 线性斜面（外侧顶片必须是空的）
              if (!g(x, y + 2, z)) { kind = 'slope'; rot = d.rot; }
            } else {
              kind = 'step';
              rot = d.rot;
            }
            break;
          }
          if (kind === 'box' && tileHint) kind = 'tile';
        }

        // 显式提示覆盖几何判据（多条重叠时按 confidence 升序应用 → 最终生效的是权重最高的那条）。
        for (const h of hints) {
          if (!inBox(h.box, x, y, z)) continue;
          kind = h.kind;
          if (h.rot !== null) rot = h.rot;
          hintHits[h.kind] = (hintHits[h.kind] || 0) + 1;
        }

        cells.push({ x, y, z, kind, rot });
        histogram[kind] = (histogram[kind] || 0) + 1;
        columns.set(`${x},${y},${z}`, kind);
      }
    }
  }

  const roundColumnRuns = [];
  const seenRound = new Set();
  for (const key of roundColumnCells) {
    if (seenRound.has(key)) continue;
    const [x, y, z] = key.split(',').map(Number);
    let y1 = y;
    while (roundColumnCells.has(`${x},${y1 + 1},${z}`)) y1++;
    for (let py = y; py <= y1; py++) seenRound.add(`${x},${py},${z}`);
    roundColumnRuns.push({ x, z, y0: y, y1: y1 + 1, h: y1 - y + 1 });
  }
  roundColumnRuns.sort((a, b) => a.y0 - b.y0 || a.z - b.z || a.x - b.x);

  return { cells, histogram, columns, hintHits, hintWarnings, roundColumns: roundColumnRuns };
}

/**
 * 表面类别 → 目录里至少一个件号的映射（冒烟用）。
 * 映射不到时返回 `[]`——调用方据此断言「分类器不会产出目录里不存在的家族」。
 */
export function surfaceKindToParts(index, kind) {
  if (!index || typeof index.family !== 'function') return [];
  const out = [];
  const push = (k, h) => { for (const e of index.family(k, h)) out.push(e.id); };
  switch (kind) {
    case 'box': push('brick', 3); push('plate', 1); break;
    case 'plate': push('plate', 1); break;
    case 'tile': push('tile', 1); break;
    case 'round': push('round', 3); push('round', 1); break;
    case 'slope': push('slope', 3); break;
    case 'cslope': push('cslope', 2); break;
    case 'arch': push('plate', 1); push('arch', 3); push('arch', 6); break;
    case 'step': push('brick', 3); push('plate', 1); break;
    default: break;
  }
  return out;
}
