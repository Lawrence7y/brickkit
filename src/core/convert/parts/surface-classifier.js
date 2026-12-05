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
 * 分类全部外表面格。
 *
 * @param {object} grid
 * @param {object} [opts]
 * @param {boolean} [opts.roundTips=false]  是否启用「凸尖」round 判据（默认只认独立立柱）
 * @param {boolean} [opts.tileHint=false]   是否允许把外露平顶判成 tile
 * @param {Array<object>} [opts.hints]      可选表面断言（`{kind, region:{x:[a,b],y:[a,b],z:[a,b]}}`）
 * @returns {{cells:Array<{x:number,y:number,z:number,kind:string,rot:number}>,
 *   histogram:Record<string,number>, columns:Map<string,string>}}
 */
export function classifySurfaceCells(grid, opts = {}) {
  const { X, Y, Z } = gridDims(grid);
  const roundTips = opts.roundTips === true;
  const tileHint = opts.tileHint === true;
  const hints = Array.isArray(opts.hints) ? opts.hints : [];

  const g = (x, y, z) => (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z)
    ? 0
    : (grid.data[(y * Z + z) * X + x] ? 1 : 0);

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

        if (!up && !dn) {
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

        // 显式提示覆盖几何判据
        for (const h of hints) {
          const r = h?.region;
          if (!r || !SURFACE_KINDS.includes(h.kind)) continue;
          const inRange = (v, range) => !Array.isArray(range) || (v >= range[0] && v <= range[1]);
          if (inRange(x, r.x) && inRange(y, r.y) && inRange(z, r.z)) {
            kind = h.kind;
            if (Number.isFinite(Number(h.rot))) rot = ((Math.round(Number(h.rot) / 90) * 90) % 360 + 360) % 360;
          }
        }

        cells.push({ x, y, z, kind, rot });
        histogram[kind] = (histogram[kind] || 0) + 1;
        columns.set(`${x},${y},${z}`, kind);
      }
    }
  }

  return { cells, histogram, columns };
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
