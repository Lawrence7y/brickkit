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
 *
 * **例外（无空间信息）**：`compileObservationPriors` 对「没给任何有界轴」的 surface 如实透传
 * `region: null` + `bounded: false` + 全 `null` 端点的 `box`。它有两种含义，必须区分：
 *   · `region` 属性缺失 / 为 `null` —— 模型只说了类别、**没说位置**，不得退化成全域覆盖
 *     （否则整模型的外表面会被无端重分类）；这类提示在这里直接跳过，不命中、也不报越界。
 *   · 显式 `region: {}` —— 明确指定全域，照常覆盖全部表面格。
 * 两者的差别全在 `region` 本身（`null` vs 空对象）与 `bounded:false` 上，不靠启发式猜。
 * 家族 / 件号偏好不受影响：那是编译器（`preferredFamilies` / `inventoryHints`）的职责。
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
  // 编译出的「无空间信息」提示（region 缺省 + 没有任何有界轴）：不参与覆盖，直接跳过。
  if (h.bounded === false && h.region == null && !hasBoundedAxis(box)) return null;
  return {
    kind: h.kind,
    rot,
    box,
    id: h.id ?? null,
    weight: Number.isFinite(Number(h.confidence)) ? Number(h.confidence) : 1,
  };
}

/** 盒里是否至少给了一个有界轴端点（`null` / `undefined` = 该轴不设限）。 */
function hasBoundedAxis(box) {
  if (!box || typeof box !== 'object') return false;
  return ['x', 'y', 'z'].some((axis) => box[`${axis}0`] != null || box[`${axis}1`] != null);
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

const INWARD_DIRECTIONS = [
  { dx: 0, dz: -1, rot: 0 },
  { dx: 1, dz: 0, rot: 90 },
  { dx: 0, dz: 1, rot: 180 },
  { dx: -1, dz: 0, rot: 270 },
];

/**
 * 找出沿 Y 轴重复的独立细柱段。逐片检查面连通的水平截面：底座、端盖
 * 和中间平台只终止当前游程。旁边隔着空隙的另一根细柱不计入截面。
 */
function detectRoundColumnRuns(g, X, Y, Z, opts, { matchEnds = false } = {}) {
  const minRun = Math.max(3, Math.round(Number(opts.roundColumnMinRun) || 3));
  const maxArea = Math.min(4, Math.max(1, Math.round(Number(opts.roundColumnMaxArea) || 4)));
  const cells = new Set();
  const runs = [];
  const isNarrow = (x, y, z) => {
    const section = [{ x, z }];
    let minX = x, maxX = x, minZ = z, maxZ = z;
    for (const p of section) {
      for (const { dx, dz } of INWARD_DIRECTIONS) {
        const nx = p.x + dx, nz = p.z + dz;
        if (!g(nx, y, nz) || section.some((q) => q.x === nx && q.z === nz)) continue;
        minX = Math.min(minX, nx); maxX = Math.max(maxX, nx);
        minZ = Math.min(minZ, nz); maxZ = Math.max(maxZ, nz);
        if (section.length === maxArea || maxX - minX > 1 || maxZ - minZ > 1) return false;
        section.push({ x: nx, z: nz });
      }
    }
    return true;
  };

  for (let z = 0; z < Z; z++) {
    for (let x = 0; x < X; x++) {
      let y = 0;
      while (y < Y) {
        const y0 = y;
        while (y < Y && g(x, y, z) && isNarrow(x, y, z)) y++;
        if (y - y0 >= minRun) {
          runs.push({ x, z, y0, y1: y, h: y - y0 });
          // 单侧贴着大实体的短截面也可能只是方形突起。拟合分类保留该几何诊断，
          // 但只在两端都独立或都接到平台时主动选择圆柱类别。
          if (!matchEnds || g(x, y0 - 1, z) === g(x, y, z)) {
            for (let py = y0; py < y; py++) cells.add(`${x},${py},${z}`);
          }
        }
        y++;
      }
    }
  }
  runs.sort((a, b) => a.y0 - b.y0 || a.z - b.z || a.x - b.x);
  return { cells, runs };
}

/** 按相同高度区间和水平面邻接把格列归并成独立细柱。 */
function groupPillars(runs) {
  const key = (x, z, { y0, y1 }) => `${x},${z},${y0},${y1}`;
  const pending = new Map(runs.map((run) => [key(run.x, run.z, run), run]));
  const pillars = [];
  for (const run of runs) {
    if (!pending.delete(key(run.x, run.z, run))) continue;
    const footprint = [{ x: run.x, z: run.z }];
    for (const p of footprint) {
      for (const { dx, dz } of INWARD_DIRECTIONS) {
        const x = p.x + dx, z = p.z + dz;
        if (pending.delete(key(x, z, run))) footprint.push({ x, z });
      }
    }
    pillars.push({ y0: run.y0, y1: run.y1, h: run.h, footprint });
  }
  return pillars;
}

/** 返回细柱的格、逐格列游程，以及按稳定截面归并的柱段诊断。 */
export function detectRoundColumns(grid, opts = {}) {
  const { X, Y, Z } = gridDims(grid);
  const g = (x, y, z) => (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z)
    ? 0
    : (grid.data[(y * Z + z) * X + x] ? 1 : 0);
  const { cells, runs } = detectRoundColumnRuns(g, X, Y, Z, opts);
  return { cells, runs, pillars: groupPillars(runs) };
}

/** 从共高反向斜坡寻找 1～2 格宽的对称屋脊。axis 是屋脊延伸方向。 */
function findRoofRidges(g, slopes) {
  const ridges = new Map();
  for (const { x, y, z, direction, reach } of slopes.values()) {
    const { dx, dz, rot } = direction;
    if (dx < 0 || dz < 0) continue;
    const rx = x + dx * reach, rz = z + dz * reach;
    let ry = y + 2;
    while (g(rx, ry + 1, rz)) ry++;
    if (g(rx - dx, ry, rz - dz)) continue;
    let width = 1;
    if (g(rx + dx, ry, rz + dz)) {
      if (g(rx + dx, ry + 1, rz + dz) || g(rx + 2 * dx, ry, rz + 2 * dz)) continue;
      width++;
    }
    const span = 2 * reach + width - 1;
    const opposite = slopes.get(`${x + dx * span},${y},${z + dz * span}`);
    if (opposite?.direction.rot !== (rot + 180) % 360 || opposite.reach !== reach) continue;
    const axis = dx ? 'z' : 'x';
    ridges.set(`${rx},${ry},${rz},${axis}`, { x: rx, y: ry, z: rz, axis, width });
  }
  return [...ridges.values()];
}

/** 以同一屋脊两侧共高、反向的坡格验证低一阶的斜坡。 */
function roofSlopeSections(slopes, ridges) {
  const sections = new Map();
  for (const ridge of ridges) {
    const key = ridge.axis === 'x' ? `x,${ridge.x}` : `z,${ridge.z}`;
    if (!sections.has(key)) sections.set(key, []);
    sections.get(key).push(ridge);
  }
  const supported = new Set();
  for (const [key, { x, y, z, direction, reach }] of slopes) {
    const { dx, dz, rot } = direction;
    const ridgesInSection = sections.get(dx ? `z,${z}` : `x,${x}`) || [];
    for (const ridge of ridgesInSection) {
      const offset = dx ? ridge.x - x : ridge.z - z;
      const span = 2 * offset + ridge.width - 1;
      if (ridge.y <= y || span * (dx || dz) <= 0) continue;
      const opposite = slopes.get(`${x + Math.abs(dx) * span},${y},${z + Math.abs(dz) * span}`);
      if (opposite?.direction.rot === (rot + 180) % 360 && opposite.reach === reach) {
        supported.add(key);
        break;
      }
    }
  }
  return supported;
}


/**
 * Find complete brick-height terraces converging on the same ridge. Requiring
 * the same sequence along neighboring cross sections rejects isolated steps.
 * Heights are half-open, like the course spans used by the fitter.
 */
export function findRoofCourses({ ridges, roofSlopeRuns }) {
  const sections = new Map();
  for (const run of roofSlopeRuns) {
    const axis = run.rot % 180 === 0 ? 'x' : 'z';
    const along = run[axis];
    const key = `${axis},${along}`;
    if (!sections.has(key)) sections.set(key, new Map());
    const runs = sections.get(key);
    const across = axis === 'x' ? run.z : run.x;
    runs.set(`${across},${run.y1}`, run);
  }
  const brickHeight = 3;
  const bands = new Map();
  for (const ridge of ridges) {
    const { axis, y, width } = ridge;
    const across = axis === 'x' ? ridge.z : ridge.x;
    const runs = sections.get(`${axis},${ridge[axis]}`);
    if (!runs) continue;
    const end = y + 1;
    let start = end - brickHeight;
    // Each complete terrace is one stud farther from both sides of the ridge.
    for (let offset = 1; start >= brickHeight; offset++) {
      const left = runs.get(`${across - offset},${start}`);
      const right = runs.get(`${across + width - 1 + offset},${start}`);
      const inward = axis === 'x' ? 180 : 90;
      if (left?.y0 !== start - brickHeight || right?.y0 !== left.y0
        || left.rot !== inward || right.rot !== (inward + 180) % 360) break;
      start -= brickHeight;
    }
    if (end - start < 3 * brickHeight) continue;
    const key = `${axis},${across},${width},${start},${end}`;
    if (!bands.has(key)) bands.set(key, { start, end, positions: new Set() });
    bands.get(key).positions.add(ridge[axis]);
  }
  const supported = [...bands.values()].filter(({ positions }) => [...positions].some((p) => positions.has(p + 1)));
  if (supported.length === 0) return [];
  // The fitter uses one global phase per horizontal slice. Conflicting roofs
  // at overlapping heights cannot both prescribe a safe course boundary.
  const starts = new Set();
  for (const { start, end } of supported) {
    for (let y = start; y < end; y += brickHeight) starts.add(y);
  }
  const sorted = [...starts].sort((a, b) => a - b);
  return sorted.some((y, i) => i > 0 && y - sorted[i - 1] < brickHeight) ? [] : sorted;
}

/**
 * 盒是否与网格有交集（供 `clipHintBoxToGrid` 与调用方复用）。
 * `undefined` / `null` 端点表示该轴不设限（= 该轴全域）。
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
 *
 * 缺省轴（`null` / `undefined` 端点，如 `observation-priors` 把 `region` 省略轴归一成的
 * `null`）在这里落成**该轴的实际半开全域 `[0, n)`**，而不是原样保留 `null`：
 * 下游 `inBox` 与本模块之外的消费者（`part-accurate-fitter.js:1303` 直接比较
 * `box.x0 / box.x1 / box.z0 / box.z1 / box.y0 / box.y1`）都按**数值**比较端点，
 * `null` 会被当成 `0` 参与比较（`x >= null` 恒真、`x < null` 恒假），
 * 于是任何带缺省轴的提示静默命中 0 格且不带 warning。
 *
 * 返回值因此总是**六个具体端点**（或 `null`），两类消费者无需各自再处理缺省。
 */
export function clipHintBoxToGrid(box, dims) {
  if (!box || typeof box !== 'object') return null;
  const { X, Y, Z } = gridDims(dims || {});
  const out = { ...box };
  for (const [axis, n] of [['x', X], ['y', Y], ['z', Z]]) {
    const lo = box[`${axis}0`];
    const hi = box[`${axis}1`];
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
 *   roundColumns:Array<object>, ridges:Array<{x:number,y:number,z:number,axis:'x'|'z',width:number}>,
 *   slopeRuns:Array<{x:number,z:number,y0:number,y1:number,rot:number}>, hintWarnings:Array<object>}}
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
  const round = roundColumns ? detectRoundColumnRuns(g, X, Y, Z, opts, { matchEnds: true }) : { cells: new Set(), runs: [] };
  const slopes = new Map();

  const cells = [];
  const histogram = Object.fromEntries(SURFACE_KINDS.map((kind) => [kind, 0]));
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

        if (round.cells.has(`${x},${y},${z}`)) {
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
          for (const direction of INWARD_DIRECTIONS) {
            const { dx, dz } = direction;
            if (g(x - dx, y, z - dz)) continue;
            // 向内找上方仍有料的一格，保留现有顶面分类。中途有空隙则只保留顶面提示。
            let reach = 0;
            let continuous = true;
            for (let span = 1; span <= 3; span++) {
              const ix = x + dx * span, iz = z + dz * span;
              if (!g(ix, y, iz)) continuous = false;
              else if (g(ix, y + 1, iz)) { reach = span; break; }
            }
            if (!reach) continue;
            const ix = x + dx * reach, iz = z + dz * reach;
            if (!g(ix, y + 2, iz)) {
              kind = 'step';
            } else if (!g(x, y + 2, z)) {
              kind = 'slope';
              if (continuous) slopes.set(`${x},${y},${z}`, { x, y, z, direction, reach });
            }
            if (kind !== 'box') rot = direction.rot;
            break;
          }
          if (kind === 'box' && tileHint) kind = 'tile';
        }
        cells.push({ x, y, z, kind, rot });
      }
    }
  }

  const ridges = findRoofRidges(g, slopes);
  const roofSlopes = roofSlopeSections(slopes, ridges);
  const roofSlopeCells = new Map();
  const roofBackingCells = new Set();
  const roofSlopeRuns = [];
  const slopeRuns = [];
  for (const [key, { x, y, z, direction: { dx, dz, rot }, reach }] of slopes) {
    let y0 = y;
    while (y0 > y - 2) {
      const py = y0 - 1;
      if (!g(x, py, z) || g(x - dx, py, z - dz)) break;
      let span = 1;
      while (span <= reach && g(x + dx * span, py, z + dz * span)) span++;
      if (span <= reach) break;
      y0 = py;
      // 单侧台阶仍可由整砖错缝形成，只有双坡汇聚才把游程传给拟合器。
    }
    const run = { x, z, y0, y1: y + 1, rot };
    if (roofSlopes.has(key)) {
      roofSlopeRuns.push(run);
      for (let py = y0; py <= y; py++) {
        roofSlopeCells.set(`${x},${py},${z}`, rot);
        // One inward backing row per stepped cell: that is the row a slope needs as its stud
        // row. It is emitted as a *diagnostic* — `carveShell` only honours it when the caller
        // passes `preserveCells`, so the default carve stays bit-identical.
        roofBackingCells.add((py * Z + z + dz) * X + x + dx);
      }
    }
    slopeRuns.push(run);
  }

  for (const cell of cells) {
    const { x, y, z } = cell;
    const key = `${x},${y},${z}`;
    if (cell.kind === 'box' && roofSlopeCells.has(key)) {
      cell.kind = 'slope';
      cell.rot = roofSlopeCells.get(key);
    }
    // 显式提示仍覆盖几何分类及朝向。
    for (const h of hints) {
      if (!inBox(h.box, x, y, z)) continue;
      cell.kind = h.kind;
      if (h.rot !== null) cell.rot = h.rot;
      hintHits[h.kind] = (hintHits[h.kind] || 0) + 1;
    }
    histogram[cell.kind]++;
    columns.set(key, cell.kind);
  }

  return { cells, histogram, columns, hintHits, hintWarnings, hints, roundColumns: round.runs, ridges, slopeRuns, roofSlopeRuns, roofSlopeCells, roofBackingCells };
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
