/**
 * @fileoverview 零件级精确拟合器（B1.5）—— `opts.partAccurate === true` 时的唯一入口。
 *
 * 编排顺序（计划 §8 Task B1.5 Step 3）：
 *   `carveShell`（剥壳）→ `segmentCourses` / `estimatePhase`（课程相位与板层）
 *   → `classifySurfaceCells`（表面格 → round / tile / slope / plate 家族）
 *   → 逐课程「目录索引取候选 → 错缝评分铺砌 → BOM 硬过滤（兜底也过滤）」
 *   → `validate` 闭环（只接受不恶化的改动：合并跨缝件 / 换模式重铺）
 *   → span 不变式 + `stats.partAccurate`。
 *
 * 与默认路径（`fitHullToParts`）的关系：**完全独立**。默认路径逐位不变；
 * 只有 `opts.partAccurate === true` 时 `visual-hull.js` 才分派到本模块。
 *
 * 硬约束（计划 §5.2 不变式）：
 *   1. 零 3D 穿模（`validate` 把关）；
 *   2. 单一刚体连通（每件都通过「至少一颗凸点坐在下层件上」硬规则 + 最大连通块兜底）；
 *   3. BOM 模式 `outsideBom === 0`（**没有任何斜坡 / 兜底通道绕过库存**）；
 *   4. `parts.every(p => p.status === 'inferred')`；
 *   5. `computeModelSpan(model)` 与目标 `dims` 逐轴一致（±15% + 体积比 ≥0.55）。
 *
 * 禁止事项（计划 §7）：不读真值模型、不硬编码任何具体模型的零件清单；
 * 全部决策只来自体素网格、照片颜色、目录几何与调用方传入的 `--bom`。
 */

import { validate, partBoxes, partConnectors } from '../../core.js';
import { computeModelSpan } from '../layer-profile.js';
import { evaluateScaleGate } from '../scale-gate.js';
import {
  buildCatalogIndex,
  buildBomIndex,
  bomFamilyCandidates,
  CANONICAL_BY_SHAPE,
} from './part-catalog-index.js';
import { carveShell, bboxFillRatio, fillPinholes, carveCavities, gridHasGround } from './hollow-shell.js';
import { estimatePhase, findLateralPlateLayers, findPlateLayers, segmentCourses } from './course-phase.js';
import { classifySurfaceCells, findRoofCourses } from './surface-classifier.js';
import { solveSnotChannel } from './snot-channel.js';
import { compileObservationPriors, SURFACE_KIND_TO_FAMILY } from '../vlm/observation-priors.js';
import {
  detectGridSymmetry,
  detectLayerSymmetry,
  mirrorOrbit,
  mirrorPlacement,
  placementKey,
  regularizeVoxelSymmetry,
  symmetryAxes,
} from './symmetry-tiler.js';

/** 结构审计码（与 `vh-diagnose.js` 的 `STRUCTURAL_CODES` 同集合）。 */
const STRUCTURAL_CODES = new Set([
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
]);

const MAX_PART_DIM = 8;
/** 无 BOM 时的最大件尺寸：与既有 BRICK_CANDIDATES_A / PLATE_CANDIDATES_A 同口径（最长 4 格）。 */
const PLAIN_MAX_DIM = 4;
const PLAIN_MAX_AREA = Infinity;
/** 板层允许更大的件：底板/端盖本来就是大块薄板（真值里 8×8 / 8×6 板都存在）。 */
const PLAIN_PLATE_MAX_DIM = 8;

/** 剥壳厚度阶梯：结构审计不干净时逐档回退（计划 §10 的「保守模式」）。 */
const SHELL_LADDER = [1, 2, 0];

/**
 * 无 BOM 的件数密度预算：每个零件最多覆盖多少个**外露表面格**。
 *
 * 为什么用外露面积而不是件数写死：`plainPartTarget` 原来固定 180，是给最碎的一档
 * （剥壳后的笼状壳体）兜底的常数，套到小实心模型上会把 74 件压到 11 件（每件跨 30 格）。
 * 外露格数才是「这个模型需要多少张皮」的尺度无关量：实测 8×8×29 实心屋 884 格 / 74 件 ≈ 11.9，
 * 10×10×36 笼状壳 1419 格 / 118 件 ≈ 12.0。取 12 与既有 cottage 结果逐位一致。
 */
const COVERAGE_PER_PART = 12;
/** 预算上限：再碎也不超过这个件数（第一阶段碎片化护栏）。 */
const PLAIN_PART_CAP = 180;
/** 无 BOM 的默认件数预算（第一阶段：把「几百件碎片」压到可装配的规模内）。 */
const PLAIN_PART_TARGET = 174;

/** 统计网格里 6 邻域有空位的外露格数（体素 × 面口径，与表面分类同源）。 */
function countExposedCells(grid) {
  const { xStuds: X, yPlates: Y, zStuds: Z } = grid;
  const at = (x, y, z) => (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) ? 0 : (grid.data[(y * Z + z) * X + x] ? 1 : 0);
  let n = 0;
  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        if (!at(x, y, z)) continue;
        if (!at(x + 1, y, z) || !at(x - 1, y, z) || !at(x, y, z + 1) || !at(x, y, z - 1)
          || !at(x, y + 1, z) || !at(x, y - 1, z)) n++;
      }
    }
  }
  return n;
}

/**
 * observations v2 件号级软先验的加分。
 *
 * 量级刻意定在「错缝惩罚 100 分」之下、「面积权重 1.5/格」之上：
 * 先验命中的件会被优先选中，但绝不会为了凑一个先验件拼出 ≥6 片的共面竖缝
 * （那会直接触发 `vertical-through-seam` 审计码）。
 */
const PRIOR_PART_BONUS = 20;

function normalizeCatalog(raw) {
  if (!raw) return { parts: {} };
  return raw.parts ? raw : { parts: raw };
}

function occ(grid, x, y, z) {
  const X = grid.xStuds, Y = grid.yPlates, Z = grid.zStuds;
  if (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) return 0;
  return grid.data[(y * Z + z) * X + x] ? 1 : 0;
}

/** 课程掩膜：h=3 取「3 片里占 ≥2 片」，h=1 取「该片有料」。 */
function courseMask(grid, yStart, h) {
  const X = grid.xStuds, Y = grid.yPlates, Z = grid.zStuds;
  const need = h >= 3 ? 2 : 1;
  const rows = Array.from({ length: Z }, () => new Uint8Array(X));
  let count = 0;
  for (let z = 0; z < Z; z++) {
    for (let x = 0; x < X; x++) {
      let n = 0;
      for (let py = yStart; py < Math.min(Y, yStart + h); py++) if (occ(grid, x, py, z)) n++;
      if (n >= need) { rows[z][x] = 1; count++; }
    }
  }
  return { rows, count };
}

/** 一件零件在当前课程里的支撑情况：返回「被下层件顶住」的格数。 */
function supportedCells(support, x, z, w, d) {
  let n = 0;
  for (let dz = 0; dz < d; dz++) {
    for (let dx = 0; dx < w; dx++) {
      if (support[z + dz]?.[x + dx]) n++;
    }
  }
  return n;
}

/**
 * 课程精化：把「夹在两段砖课程之间的 3 个 1 片课程」合并回 3 片砖课程。
 *
 * 为什么需要它（GT-Voxel 消融实测）：`segmentCourses` 先按「相邻层足迹 Jaccard」切游程，
 * 再在游程内部按 3 片切砖课程。当某一片的足迹突变（雕刻噪声、剥壳、真值里的大平台收窄），
 * 那一层就被单独切成一个 1 片游程 → 变成 1 片板课程。灯笼的 `y=7/8/9` 正是这样被切碎的：
 * 它们本该是一个从 `y=7` 起的 3 片砖课程。
 *
 * 后果不是「少铺两件」，而是**整根立柱的相位被推后一格**：砖课程改成从 `y=10` 起，
 * 叠出来的 `3062b` 落在 `8/11/14/…`，而真值是 `7/10/13/…`；`6060` 的每一条竖向连接边
 * 都整体错一格，Connection F1 停在 0.16，`meanPositionErrorStuds` 也卡在 0.5 以上。
 *
 * 判据（五条同时成立才合并，刻意保守）：
 *   1. 连续三层都是 `h === 1`，且 `reason` 不是 `forced`（调用方显式声明的板层）也不是
 *      `detected`（`findPlateLayers` 真的判出「上下皆空」的真薄片层）——这两类绝不吞掉；
 *   2. 这 3 片**夹在两段非 1 片课程之间**（上面紧接着有课程、下面紧接着有课程）——
 *      真值里的薄板段通常就在模型顶部/底部或独立一段，不会夹在两层砖中间；
 *   3. 合并后的 3 片掩膜格数 ≥ 最宽那一片的 `minDensity`（默认 0.6）——
 *      问的是「合并会不会把最宽那一片的大部分丢掉」；
 *   4. 厚度证据：3 片掩膜（每列 ≥2 片有料）占「任一片有料」格的比例 ≥ `minThickness`（默认 0.5）——
 *      真正三片各自独立的薄板这个比例接近 0；
 *   5. **塔架证据**：这段区间里必须存在 ≥`minPillars` 根「贯穿 ≥`minPillarRun` 片」的细柱
 *      （见 `detectIsolatedColumns`）。这一条是给 mecha 这类模型的否决权：它的 `y=7..9`
 *      是 1 片厚的夹板臂 + 5 片 SNOT 行，三段掩膜同样「够密够厚」，但合并会把薄臂压成
 *      3 片砖、Part+Color 从 0.345 掉到 0.286。真正的合并理由是**细柱跨课程的相位对齐**，
 *      没有这种塔架就不该动它。
 *
 * @param {{courses:Array<{y:number,h:number,kind:string,reason:string}>}} seg
 * @param {object} grid
 * @param {object} [opts]
 * @returns {Array<{y:number,h:number,kind:string,reason:string}>} 新的课程序列（不修改入参）
 */
function refineCourses(seg, grid, opts = {}) {
  const courses = Array.isArray(seg?.courses) ? seg.courses : [];
  if (opts.enabled === false || courses.length < 3) return courses;
  const minDensity = Number.isFinite(Number(opts.minDensity)) ? Number(opts.minDensity) : 0.6;
  const minThickness = Number.isFinite(Number(opts.minThickness)) ? Number(opts.minThickness) : 0.5;
  const minPillars = Math.max(1, Math.round(Number(opts.minPillars) || 2));
  const minPillarRun = Math.max(3, Math.round(Number(opts.minPillarRun) || 6));
  const maxNarrowRatio = Number.isFinite(Number(opts.maxNarrowRatio)) ? Number(opts.maxNarrowRatio) : 0.5;
  const Y = grid.yPlates;
  // `opts.feasible(y, h)` 回答「这个课程有没有本钱铺成砖层」（BOM 模式下就是「库存里 3 片砖够不够」）。
  // 库存不够时合并只会把三层薄板压成一个铺不出来的空洞层。
  const feasible = typeof opts.feasible === 'function' ? opts.feasible : () => true;
  const pillarRuns = Array.isArray(opts.pillarRuns) ? opts.pillarRuns : [];
  const tallPillarsIn = (y0, y1) => pillarRuns.filter((run) => run.h >= minPillarRun && run.y0 < y1 && run.y1 > y0).length;
  const mergeable = (c) => c && c.h === 1 && c.reason !== 'forced' && c.reason !== 'detected';
  const out = [];
  let i = 0;
  while (i < courses.length) {
    const c0 = courses[i];
    if (i + 2 < courses.length
      && mergeable(c0) && mergeable(courses[i + 1]) && mergeable(courses[i + 2])
      && courses[i + 1].y === c0.y + 1 && courses[i + 2].y === c0.y + 2
      && c0.y + 3 <= Y) {
      const prevCourse = out.length ? out[out.length - 1] : null;
      const nextCourse = courses[i + 3] || null;
      const below = prevCourse && prevCourse.y + prevCourse.h === c0.y;
      const above = nextCourse && nextCourse.y === c0.y + 3;
      // 已经连续 ≥4 个 1 片课程时不动：那是真正的薄片段，不是交界抖动。
      const fourthContinues = i + 3 < courses.length && courses[i + 3].h === 1 && courses[i + 3].y === c0.y + 3;
      if (below && above && !fourthContinues && feasible(c0.y, 3) && tallPillarsIn(c0.y, c0.y + 3) >= minPillars) {
        const three = courseMask(grid, c0.y, 3).count;
        // 归一化到**最宽的那一片**，不是三段之和：真值里灯笼 y=7 是 16 格的宽环、y=8 是 24 格的板层、
        // y=9 只剩 8 格的四根角柱——三段之和 48 会把「3 片里 ≥2 片」的 16 格算成密度 0.33 而拒绝合并，
        // 但这三段其实是同一个砖课程（真值的 4 颗 `3062b` 恰好跨 y=7..9）。用 max 归一（16/24 = 0.67）
        // 问的才是真问题：「合并会不会把最宽那一片的大部分丢掉」。
        let widest = 0;
        for (let dy = 0; dy < 3; dy++) widest = Math.max(widest, courseMask(grid, c0.y + dy, 1).count);
        // 厚度证据：三段里有料片数 ≥2 的格（`courseMask` 用的就是这条口径）占「任一片有料」格的比例。
        // 真实的三片薄板各自独立时这个比例接近 0（每列只有 1 片有料）；同一砖课程里的
        // 立柱/平台交界才有 ≥2 片（实测灯笼 16/24 = 0.67、mecha 稀疏夹板行 20/28 = 0.71）。
        const anyRows = (() => {
          let any = 0;
          for (let z = 0; z < grid.zStuds; z++) {
            for (let x = 0; x < grid.xStuds; x++) {
              if (occ(grid, x, c0.y, z) || occ(grid, x, c0.y + 1, z) || occ(grid, x, c0.y + 2, z)) any++;
            }
          }
          return any;
        })();
        const thickness = anyRows > 0 ? three / anyRows : 0;
        const narrowCount = narrowCells(courseMask(grid, c0.y, 3).rows, grid.xStuds, grid.zStuds).count;
        // 窄格率否决：合并后的课程若**过半**是 1 格宽通道，它就不是砖层而是薄臂/檐口。
        // 3 片厚的砖会把 1 片薄臂压成 3 片（灯笼 y=7 的 12/16 格是 1 格宽手臂，
        // 真值是 1 片厚 `3023`），合并后 Part+Color 从 0.76 掉到 0.69、Connection 从 0.31 掉到 0.24。
        const narrowRatio = maxNarrowRatio > 0 ? narrowCount / three : 0;
        if (three > 0 && widest > 0 && three / widest >= minDensity && thickness >= minThickness
          && narrowRatio <= maxNarrowRatio) {
          out.push({ y: c0.y, h: 3, kind: 'brick', reason: 'merged-plate-triplet' });
          i += 3;
          continue;
        }
      }
    }
    out.push(c0);
    i++;
  }
  return out;
}

/**
 * 隔离细柱检测：逐片扫描每一列，只有「局部横截面积 ≤ 2×2」的连续片段才算细柱。
 *
 * 与 `surface-classifier.detectRoundColumnCells` 的差别是**按片分段**而不是按整根柱段判定：
 * 分类器要求整段 `[y0, y1)` 每一片的横截面都 ≤ 2×2，一根从大平台里钻出来的立柱
 * （底部几片嵌在平台里、横截面被邻件撑大）因此整根被判掉——实测灯笼 4 根角柱 + 中心柱
 * 全部漏检（`roundColumns: 0`），拟合器只好把 `3062b` 撒到普通墙体里补缝。
 *
 * 这里改成：先找出所有「该片局部横截面 ≤ 2×2」的格，再把竖直连续的格并成段，
 * 段长 ≥ `minRun`（默认 3 片）才算细柱。横截面用 5×5 邻域的**占据格数**与外包尺寸共同判定。
 *
 * @returns {{cells:Set<string>, runs:Array<{x:number,z:number,y0:number,y1:number,h:number,area:number}>}}
 */
function detectIsolatedColumns(grid, opts = {}) {
  const X = grid.xStuds, Y = grid.yPlates, Z = grid.zStuds;
  const minRun = Math.max(3, Math.round(Number(opts.minRun) || 3));
  const maxArea = Math.max(1, Math.round(Number(opts.maxArea) || 4));
  const recoverJitter = opts.recoverJitter === true;
  const cells = new Set();
  const areaAt = new Map();
  const cross = (x, y, z) => {
    let count = 0, minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    const shape = [];
    for (let dz = -2; dz <= 2; dz++) {
      for (let dx = -2; dx <= 2; dx++) {
        if (!occ(grid, x + dx, y, z + dz)) continue;
        count++;
        if (recoverJitter) shape.push(`${dx},${dz}`);
        minX = Math.min(minX, x + dx); maxX = Math.max(maxX, x + dx);
        minZ = Math.min(minZ, z + dz); maxZ = Math.max(maxZ, z + dz);
      }
    }
    return { count, width: maxX >= minX ? maxX - minX + 1 : 0, depth: maxZ >= minZ ? maxZ - minZ + 1 : 0, shape: shape.join(';') };
  };
  const isCompact = ({ count, width, depth }) => count > 0 && count <= maxArea && width <= 2 && depth <= 2;
  const connectedSection = (x, y, z) => {
    const cells = [[x, z]];
    let minX = x, maxX = x, minZ = z, maxZ = z;
    for (const [cx, cz] of cells) {
      for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        const nx = cx + dx, nz = cz + dz;
        if (!occ(grid, nx, y, nz) || cells.some(([px, pz]) => px === nx && pz === nz)) continue;
        cells.push([nx, nz]);
        minX = Math.min(minX, nx); maxX = Math.max(maxX, nx);
        minZ = Math.min(minZ, nz); maxZ = Math.max(maxZ, nz);
        if (cells.length > maxArea || maxX - minX > 1 || maxZ - minZ > 1) return null;
      }
    }
    const shape = cells.sort(([ax, az], [bx, bz]) => az - bz || ax - bx)
      .map(([cx, cz]) => `${cx - x},${cz - z}`).join(';');
    return { count: cells.length, width: maxX - minX + 1, depth: maxZ - minZ + 1, shape };
  };
  for (let z = 0; z < Z; z++) {
    for (let x = 0; x < X; x++) {
      let y = 0;
      while (y < Y) {
        if (!occ(grid, x, y, z)) { y++; continue; }
        const y0 = y;
        while (y < Y && occ(grid, x, y, z)) y++;
        const y1 = y;
        if (y1 - y0 < minRun) continue;
        const sections = [];
        for (let py = y0; py < y1; py++) {
          const c = cross(x, py, z);
          sections.push(isCompact(c) ? c : recoverJitter ? connectedSection(x, py, z) : null);
        }
        // A one-slice expansion can hide an otherwise persistent column.
        // The central cell is occupied throughout this run. Only inherit the
        // section across the expansion when two layers on each side agree.
        if (recoverJitter) {
          const observed = sections.slice();
          const sameSection = (a, b) => a && b && a.shape === b.shape;
          for (let i = 2; i + 2 < sections.length; i++) {
            const section = observed[i - 1];
            if (!observed[i] && [i - 2, i + 1, i + 2].every((j) => sameSection(section, observed[j]))) {
              sections[i] = section;
            }
          }
        }
        let a = 0;
        while (a < sections.length) {
          if (!sections[a]) { a++; continue; }
          let b = a;
          while (b + 1 < sections.length && sections[b + 1]) b++;
          if (b - a + 1 >= minRun) {
            for (let k = a; k <= b; k++) {
              const c = recoverJitter ? sections[k] : sections[a];
              const key = `${x},${y0 + k},${z}`;
              cells.add(key);
              areaAt.set(key, { area: Math.min(4, Math.max(1, c.count)), width: c.width, depth: c.depth });
            }
          }
          a = b + 1;
        }
      }
    }
  }
  const runs = [];
  const seen = new Set();
  for (const key of cells) {
    if (seen.has(key)) continue;
    const [x, y, z] = key.split(',').map(Number);
    let y1 = y;
    while (cells.has(`${x},${y1 + 1},${z}`)) y1++;
    for (let py = y; py <= y1; py++) seen.add(`${x},${py},${z}`);
    const info = areaAt.get(key) || { area: 1 };
    runs.push({ x, z, y0: y, y1: y1 + 1, h: y1 - y + 1, area: info.area });
  }
  runs.sort((p, q) => p.y0 - q.y0 || p.z - q.z || p.x - q.x);
  return { cells, cellArea: areaAt, runs };
}

/** 课程聚合时的表面类别优先级（越靠前越具体，覆盖越泛的类别）。 */
const COURSE_KIND_PRIORITY = Object.freeze(['round', 'slope', 'cslope', 'step', 'tile', 'box']);
const COURSE_KIND_RANK = new Map(COURSE_KIND_PRIORITY.map((k, i) => [k, i]));
/**
 * 聚合时**丢掉**的类别：`plate` 与 `arch` 是「1 片厚」的语义，只对单层课程成立。
 *
 * 把它们提升到 3 片砖课程会引发真实事故：mecha 的 `y=13..15` 课程中段有一排 1 片厚夹板，
 * 聚合后这些格被标成 `plate`，铺砌器随即在**砖课程**里发薄板/大面积平板，
 * Part+Color 从 0.357 掉到 0.345。1 片厚的证据已经由 `segmentCourses` 的课程切分承担，
 * 这里不再重复消费。
 */
const COURSE_KIND_DROP = new Set(['plate', 'arch']);

/**
 * 课程级表面特征聚合。
 *
 * 旧实现只看 `yStart` 这一片的 `surface.columns`。对 3 片砖课程那等于只看最底下 1 片：
 *   · 斜屋顶外沿的收窄恰好出现在课程**顶部**（第 2/3 片），单看底层一律是 `box` →
 *     斜坡件永远拿不到家族奖励，`3010` 等矩形大砖把屋顶贪心吞掉（实拍观测：54 颗 `3010`）；
 *   · 细柱在课程内只有 1 片是「水平 4 邻域全空」，另外 2 片被上下件包住 → 单看底层判不出 `round`。
 *
 * 聚合规则：把课程区间 `[yStart, yStart+h)` 内每格的类别按 `COURSE_KIND_PRIORITY` 取**最具体**者；
 * 同时把隔离细柱的格并入 `pillarAt`（细柱证据胜过表面类别，因为它是三维连续的）。
 *
 * @returns {{kindAt:Map<string,string>, pillarAt:Map<string,{area:number}>, histogram:Record<string,number>}}
 */
function aggregateCourseSurface(surface, yStart, h, isolated = null) {
  const kindAt = new Map();
  const pillarAt = new Map();
  const histogram = {};
  for (const cell of (surface.cells || [])) {
    if (cell.y < yStart || cell.y >= yStart + h) continue;
    if (COURSE_KIND_DROP.has(cell.kind)) continue;
    const xy = `${cell.x},${cell.z}`;
    const prev = kindAt.get(xy);
    if (prev === undefined || (COURSE_KIND_RANK.get(cell.kind) ?? 99) < (COURSE_KIND_RANK.get(prev) ?? 99)) kindAt.set(xy, cell.kind);
  }
  if (isolated && isolated.cells && isolated.cells.size) {
    for (const key of isolated.cells) {
      const [x, y, z] = key.split(',');
      const py = Number(y);
      if (py < yStart || py >= yStart + h) continue;
      const info = isolated.cellArea?.get(key) || null;
      const xy = `${x},${z}`;
      if (!pillarAt.has(xy)) pillarAt.set(xy, { area: info?.area ?? 1 });
    }
  }
  for (const kind of kindAt.values()) histogram[kind] = (histogram[kind] || 0) + 1;
  return { kindAt, pillarAt, histogram };
}

/**
 * 窄格统计：课程掩膜里「任何 2×2 全满块都盖不到」的格，且必须落在一条**长度 ≥ `minRun`** 的
 * 1 格宽通道上。
 *
 * 这些格**只能**由 1 格宽件（`min(w,d) === 1`，含 1×1）覆盖。BOM 模式下的真实事故：
 * 灯笼 y=7 的四条手臂是 1 格宽的 12 格，而更早的密实课程（y=0 平台 24 格）把 `3024`（1×1 板）
 * 一次性吃干净，轮到手臂时库存只剩 2×2 / 4×4 大板 → 手臂整段不铺，上一层的 4 根角柱
 * 跟着失去支撑（实测 `y=8` 课程 24 格里只铺出 1 件，Connection F1 停在 0.31）。
 *
 * 为什么要 `minRun`：单格的 2×2 空洞（凹角、内檐）在实物上通常由跨过去的 2×2 件盖住
 * （跨缝咬合还更好），只有**真正的 1 格宽通道**才是「非小件不可」。不设这条时，
 * cottage 每个密实课程的角落都被判成窄格，无 BOM 结果被拆碎（Part-only 0.56 → 0.37）。
 *
 * @param {Uint8Array[]} rows 课程掩膜（`courseMask().rows`）
 * @param {number} W
 * @param {number} D
 * @param {number} [minRun=3] 1 格宽通道的最短长度（格）
 * @returns {{cells:Array<[number,number]>, count:number}}
 */
function narrowCells(rows, W, D, minRun = 3) {
  const loose = Array.from({ length: D }, () => new Uint8Array(W));
  for (let z = 0; z < D; z++) {
    for (let x = 0; x < W; x++) {
      if (!rows[z]?.[x]) continue;
      let fits = false;
      for (const [ox, oz] of [[-1, -1], [-1, 0], [0, -1], [0, 0]]) {
        const bx = x + ox, bz = z + oz;
        if (bx < 0 || bz < 0 || bx + 1 >= W || bz + 1 >= D) continue;
        if (rows[bz][bx] && rows[bz][bx + 1] && rows[bz + 1][bx] && rows[bz + 1][bx + 1]) { fits = true; break; }
      }
      if (!fits) loose[z][x] = 1;
    }
  }
  // 只保留「沿 x 或 z 方向连续 ≥ minRun 格」的松散格：单格凹角不算窄格。
  const runOk = Array.from({ length: D }, () => new Uint8Array(W));
  for (let z = 0; z < D; z++) {
    let x = 0;
    while (x < W) {
      if (!loose[z][x]) { x++; continue; }
      let e = x;
      while (e + 1 < W && loose[z][e + 1]) e++;
      if (e - x + 1 >= minRun) for (let k = x; k <= e; k++) runOk[z][k] = 1;
      x = e + 1;
    }
  }
  for (let x = 0; x < W; x++) {
    let z = 0;
    while (z < D) {
      if (!loose[z][x]) { z++; continue; }
      let e = z;
      while (e + 1 < D && loose[e + 1][x]) e++;
      if (e - z + 1 >= minRun) for (let k = z; k <= e; k++) runOk[k][x] = 1;
      z = e + 1;
    }
  }
  const cells = [];
  for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) if (runOk[z][x]) cells.push([x, z]);
  return { cells, count: cells.length };
}

/**
 * 一件候选是否属于「1 格宽带」：`min(w, d) === 1`。
 *
 * 1 格宽通道只能由 1 格宽带覆盖——1×2 / 1×4 / 1×6 砖与 1×1 小件都算，**不能**再按面积收紧：
 * 1 格厚的墙体正是靠 1×4 砖咬合起来的，把它排掉会让每一次窄格预留都变成碎片化
 * （实测 cottage 围墙全是 1 格厚，收紧后 Part+Color 从 0.60 掉到 0.45）。
 */
const isNarrowPiece = (cand) => Math.min(cand.w, cand.d) === 1;

/**
 * 逐课程铺砌。
 *
 * 评分沿用既有 `tileRegion` 的口径（错缝 100 > 连通桥接 60 > 面积 1.5），
 * 差别只有三处：
 *   · **BOM 是硬过滤**（库存为 0 的候选直接跳过，不走 500 分软惩罚）；
 *   · **支撑是硬约束**（候选必须至少有一颗凸点坐在下层件上，否则整模会悬空）；
 *   · **悬空风险格优先铺**（下层比本层窄的悬挑只能靠跨到有支撑邻格的件带走）。
 *
 * @returns {{placements:Array<{part,x,z,w,d,rot}>, uncovered:Array<[number,number]>}}
 */
function tileCourse(mask, W, D, candidates, pattern, ctx = {}) {
  const covered = Array.from({ length: D }, () => new Uint8Array(W));
  if (ctx.preCovered) {
    for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) if (ctx.preCovered[z]?.[x]) covered[z][x] = 1;
  }
  const placements = [];
  const uncovered = [];
  let symmetryGroups = 0;
  let symmetryPlacements = 0;
  const avoidX = ctx.avoidXSeams || null;
  const avoidZ = ctx.avoidZSeams || null;
  const bom = ctx.bomBudget || null;
  const support = ctx.support || null;
  const volumeQuota = Number.isFinite(ctx.volumeQuota) ? ctx.volumeQuota : Infinity;
  let placedVolume = 0;
  // 窄格簿记（见 `narrowCells` 与 `scoreCandidate` 里的预留罚分）。
  const narrowCells = ctx.narrowCells || null;
  const narrowRemaining = narrowCells
    ? Array.from({ length: D }, (_, z) => Uint8Array.from({ length: W }, (_, x) => (narrowCells[z]?.[x] ? 1 : 0)))
    : null;
  let narrowLeftCount = narrowCells ? (ctx.narrowCount ?? 0) : 0;
  const specialGroupsSeen = new Set();
  const xGrad = ctx.edgeGradient?.xGrad || null;
  const zGrad = ctx.edgeGradient?.zGrad || null;

  // 精确的顶部凸点分布判定：
  //   · 无任何整格顶凸点的件（tile / cslope / ridge / jumper）：整件上方必须全空
  //     （jumper 15573 的顶凸点在半格中心，整格件压上去会被顶住报 stud-intrusion）；
  //   · 局部有顶凸点的斜坡（slope：3037 / 3039 / 3040b）：只有**斜坡无凸点那一侧**上方必须空，
  //     高侧那一排顶凸点允许承托下一层斜坡或屋脊——这样人字屋顶才能逐层搭到顶！
  const STUDLESS_KINDS = new Set(['tile', 'cslope', 'ridge', 'jumper']);
  const canPlace = (pw, pd, x, z) => {
    if (x + pw > W || z + pd > D) return false;
    for (let dz = 0; dz < pd; dz++) {
      for (let dx = 0; dx < pw; dx++) {
        if (!mask[z + dz][x + dx] || covered[z + dz][x + dx]) return false;
      }
    }
    return true;
  };

  const countSeamHits = (pw, pd, x, z) => {
    // 统计候选件的**四条边所在平面**压在上层砖缝上的加权次数（每个平面只计一次）。
    //
    // 早先按「逐行/逐列」累加：大件（2×4）的 z 向边会被 4 列各计一次，
    // 于是「越大越容易撞缝」——实测把铺砌推向 1×1/1×2 碎片（mecha 单层 43 格铺出 33 件）。
    // 去重后仍然保留「件的边界落在砖缝平面上」这个判据（垂直通缝的真正来源），
    // 但不再对大件施加尺寸惩罚。
    //
    // `avoidX` / `avoidZ` 可以是 Set（权重 1）或 Map（平面 → 权重）。后者用于
    // 「连续两层都出现的缝」加重惩罚：只避上一层时，两层交替避让仍然会拼出一条
    // ≥6 片的共面竖缝（BOM 模式实测 12 片）。
    const weightOf = (set, plane) => (set instanceof Map ? (set.get(plane) || 0) : (set.has(plane) ? 1 : 0));
    let hits = 0;
    if (avoidX) {
      if (x > 0 && weightOf(avoidX, x) > 0) {
        for (let dz = 0; dz < pd; dz++) if (mask[z + dz]?.[x - 1]) { hits += weightOf(avoidX, x); break; }
      }
      if (x + pw < W && weightOf(avoidX, x + pw) > 0) {
        for (let dz = 0; dz < pd; dz++) if (mask[z + dz]?.[x + pw]) { hits += weightOf(avoidX, x + pw); break; }
      }
    }
    if (avoidZ) {
      if (z > 0 && weightOf(avoidZ, z) > 0) {
        for (let dx = 0; dx < pw; dx++) if (mask[z - 1]?.[x + dx]) { hits += weightOf(avoidZ, z); break; }
      }
      if (z + pd < D && weightOf(avoidZ, z + pd) > 0) {
        for (let dx = 0; dx < pw; dx++) if (mask[z + pd]?.[x + dx]) { hits += weightOf(avoidZ, z + pd); break; }
      }
    }
    return hits;
  };

  const colWidth = new Uint8Array(W);
  for (let cx = 0; cx < W; cx++) {
    let w = 0;
    for (let cz = 0; cz < D; cz++) if (mask[cz][cx]) w++;
    colWidth[cx] = w;
  }
  const isNarrowCol = (cx) => {
    if (cx < 0 || cx >= W || colWidth[cx] === 0) return false;
    const left = cx > 0 ? colWidth[cx - 1] : 0;
    const right = cx + 1 < W ? colWidth[cx + 1] : 0;
    return colWidth[cx] <= 2 && (left > colWidth[cx] || right > colWidth[cx]);
  };
  const countBridges = (pw, pd, x, z) => {
    let n = 0;
    if (pw >= 2) {
      for (let dx = 0; dx < pw; dx++) {
        if (!isNarrowCol(x + dx)) continue;
        for (let dz = 0; dz < pd; dz++) if (mask[z + dz][x + dx]) n++;
      }
    }
    return n;
  };

  const areaWeight = Number.isFinite(Number(ctx.areaWeight)) ? Number(ctx.areaWeight) : 1.5;
  const surfaceBonus = Number.isFinite(Number(ctx.surfaceBonus)) ? Number(ctx.surfaceBonus) : 250;
  // 每家连接器家族的**单层配额**：只按本层掩膜格数的一个固定比例发放。
  // 没有这条上限时，「侧凸点开在外沿」的奖励会把主干上的普通砖也换成 SNOT 砖，
  // 上层零件失去下沉的垂直扣合面（实测 mecha 19 件 snot 让 Connection F1 从 0.0034 归零）。
  // 配额用格数比例而不是件数常数，避免对大小不同的模型产生不同语义。
  const groupShare = Number.isFinite(Number(ctx.specialGroupShare)) ? Number(ctx.specialGroupShare) : 0.2;
  let maskCells = 0;
  for (let z = 0; z < D; z++) for (let x = 0; x < W; x++) if (mask[z][x] && !(ctx.preCovered?.[z]?.[x])) maskCells++;
  const groupQuota = Math.max(1, Math.ceil(maskCells * groupShare));
  const groupCount = new Map();
  const groupTotals = ctx.specialGroupTotals || null;
  const groupMaxTotal = Number.isFinite(Number(ctx.specialGroupMaxTotal)) ? Number(ctx.specialGroupMaxTotal) : Infinity;
  const chiralTotals = ctx.chiralTotals || null;
  const groupOverQuota = (group) => (
    (Number.isFinite(groupQuota) && (groupCount.get(group) || 0) >= groupQuota)
    || (groupTotals && (groupTotals.get(group) || 0) >= groupMaxTotal)
  );
  const scoreCandidate = (cand, x, z) => {
    const pw = cand.w, pd = cand.d;
    const hits = countSeamHits(pw, pd, x, z);
    const bridges = countBridges(pw, pd, x, z);
    let crossGrad = 0;
    let boundaryGrad = 0;
    if (xGrad) {
      for (let bx = x + 1; bx < x + pw; bx++) crossGrad += xGrad[bx] || 0;
      if (x > 0 && mask[z][x - 1]) boundaryGrad += xGrad[x] || 0;
      if (x + pw < W && mask[z][x + pw]) boundaryGrad += xGrad[x + pw] || 0;
    }
    if (zGrad) {
      for (let bz = z + 1; bz < z + pd; bz++) crossGrad += zGrad[bz] || 0;
      if (z > 0 && mask[z - 1]?.[x]) boundaryGrad += zGrad[z] || 0;
      if (z + pd < D && mask[z + pd]?.[x]) boundaryGrad += zGrad[z + pd] || 0;
    }
    let score = hits * 100 + crossGrad * 12 - boundaryGrad * 4 - bridges * 60 - (pw * pd) * areaWeight;
    if (ctx.colorPenalty) score += ctx.colorPenalty(cand, x, z);
    // ── BOM 模式窄格预留 ─────────────────────────────────────────────────────
    // 1 格宽的小件（1×1 / 1×2 / 1×3）是窄手臂、细柱、檐口的**唯一**可行解。
    // 大板件提前把它们吃干净，后面整段窄结构就铺不上、上层跟着塌（实测灯笼 y=7/8 两段）。
    // 判据：本课程还有窄格没铺时，大件每盖住 1 格窄格加一笔重罚；窄格铺完之后罚分自动消失
    // （由调用方把 `narrowLeft` 归零），因此不会无辜压制密实课程里的正常大件。
    if (narrowLeftCount > 0 && !isNarrowPiece(cand) && narrowCells) {
      let narrowHit = 0;
      for (let dz = 0; dz < pd; dz++) {
        for (let dx = 0; dx < pw; dx++) if (narrowCells[z + dz]?.[x + dx]) narrowHit++;
      }
      if (narrowHit > 0) score += narrowHit * (ctx.narrowPenalty ?? 90);
    }
    // Cross-layer coupling rewards footprints that land on the same lower-course
    // studs. Narrow round columns receive the strongest reward because a continuous
    // vertical stack is a direct connection rather than a merely supported overlap.
    if (Array.isArray(ctx.lowerPlacements) && ctx.lowerPlacements.length > 0) {
      let exact = 0;
      let overlap = 0;
      for (const lower of ctx.lowerPlacements) {
        if (lower.x === x && lower.z === z && lower.w === pw && lower.d === pd) exact++;
        const ox = Math.max(0, Math.min(x + pw, lower.x + lower.w) - Math.max(x, lower.x));
        const oz = Math.max(0, Math.min(z + pd, lower.z + lower.d) - Math.max(z, lower.z));
        overlap += ox * oz;
      }
      const pillarCell = ctx.surfaceKindAt && ctx.surfaceKindAt(x, z) === 'round';
      const narrow = pillarCell && (cand.kind === 'round' || (pw <= 2 && pd <= 2 && cand.h >= 3));
      score -= narrow ? exact * 180 + overlap * 8 : 0;
    }
    if (ctx.crossLayerScore) score -= Number(ctx.crossLayerScore(cand, x, z)) || 0;
    // 表面家族奖励：独立立柱用圆砖、外露平顶用瓦、斜屋顶用斜坡——几何上更贴近实物，也更接近真值零件分布。
    const sk = ctx.surfaceKindAt ? ctx.surfaceKindAt(x, z) : null;
    if (sk && sk === cand.kind) score -= surfaceBonus;
    // 只给当前位置本来就合法的同族候选加分，不抹去原有的立柱、斜面或跨层支撑证据。
    else if (ctx.localFamilies && ctx.localFamilies.get(`${x},${z}`) === cand.kind) score -= PRIOR_PART_BONUS;
    // 隔离细柱：几何证据（三维连续 ≤2×2 的柱段）胜过表面类别，单独给一档强奖励。
    // 没有这条时，`roundColumns` 判出的柱子在 3 片砖课程里只有最底 1 片够得到 `round`
    // 类别，另外 2 片的 `box` 让普通砖把柱位吃掉（实测灯笼 4 根角柱全部丢位）。
    //
    // 只在 `h >= 3` 的砖课程上启用：1 片板课程里「横截面细」是薄片层的常态（夹板行、
    // 光面瓦行），拿它当立柱证据会把正常的薄臂拆成 1×1 堆（实测 mecha 无 BOM
    // `meanErr` 从 1.43 涨到 1.80）。
    const pillarH = Number.isFinite(Number(ctx.pillarMinH)) ? Number(ctx.pillarMinH) : 3;
    const pillar = (Number(ctx.courseH || 3) >= pillarH) && ctx.pillarAt
      ? (typeof ctx.pillarAt === 'function' ? ctx.pillarAt(x, z) : ctx.pillarAt.get(`${x},${z}`))
      : null;
    if (pillar) {
      if (cand.kind === 'round') {
        const wantArea = Math.max(1, Math.min(4, Math.round(Number(pillar.area) || 1)));
        // 1×1 柱位用 1×1 圆柱、2×2 柱位用 2×2 圆柱；尺寸不合的圆砖不给这份奖励。
        if (pw * pd === wantArea || (wantArea >= 3 && pw * pd >= 2 && pw * pd <= 4)) score -= ctx.pillarBonus ?? 320;
      } else if (pw * pd >= 6) {
        // 大矩形件**跨越**细柱会让柱心失去垂直连续性（上一层的圆柱接不到同一轴），
        // 罚它把柱位让给 ≤2×2 的件（圆柱或 1×1/1×2 砖）。
        //
        // 阈值刻意定在 6 格（≥2×3）而不是「>2×2」：2×2 / 1×2 / 1×3 都是柱位本身合理的
        // 覆盖件（2×2 圆柱、2×2 砖、1×3 砖都在真值里出现），罚它们只会把柱位拆碎
        // （实测 mecha 四个 2×2 柱位被拆成 1×1 堆，meanErr 从 1.49 涨到 1.80）。
        score += (pw * pd) * 6;
      }
    }
    if (cand.kind === 'slope' && ctx.slopeFitScore) {
      score -= ctx.slopeFitScore(cand, x, z);
    }
    if (cand.kind === 'ridge' && ctx.ridgeFitScore) {
      score -= ctx.ridgeFitScore(cand, x, z);
    }
    const group = ctx.specialGroupFor ? ctx.specialGroupFor(cand, x, z) : null;
    const overQuota = group ? groupOverQuota(group) : false;
    if (ctx.connectorFitScore && !overQuota) score -= ctx.connectorFitScore(cand, x, z);
    if (group && !overQuota && !specialGroupsSeen.has(group)) score -= Number(ctx.specialGroupBonus) || 0;
    // 配额用尽：该组件的形态奖励清零，并让位给普通砖板（普通件不扣分，因此自然胜出）。
    if (overQuota) score += Number(ctx.specialGroupOverQuotaPenalty) || 0;
    // observations v2 的件号级软先验（无 BOM 时才可能存在）：软加分，量级低于错缝惩罚。
    if (cand.priorBonus) score -= cand.priorBonus;
    return score;
  };

  const markPlaced = (cand, x, z) => {
    for (let dz = 0; dz < cand.d; dz++) {
      for (let dx = 0; dx < cand.w; dx++) {
        covered[z + dz][x + dx] = 1;
        if (narrowRemaining && narrowRemaining[z + dz]?.[x + dx]) {
          narrowRemaining[z + dz][x + dx] = 0;
          narrowLeftCount = Math.max(0, narrowLeftCount - 1);
        }
      }
    }
    if (bom && (bom.get(cand.part) || 0) > 0) bom.set(cand.part, bom.get(cand.part) - 1);
    placedVolume += cand.w * cand.d;
    if (ctx.specialGroupFor) {
      const group = ctx.specialGroupFor(cand, x, z);
      if (group) {
        specialGroupsSeen.add(group);
        groupCount.set(group, (groupCount.get(group) || 0) + 1);
        if (groupTotals) groupTotals.set(group, (groupTotals.get(group) || 0) + 1);
      }
    }
    if (chiralTotals && ctx.chiralPairOf) {
      if (ctx.chiralPairOf(cand.part)) chiralTotals.set(cand.part, (chiralTotals.get(cand.part) || 0) + 1);
    }
    placements.push({ part: cand.part, x, z, w: cand.w, d: cand.d, rot: cand.rot });
  };

  const zOrder = [];
  if (ctx.spreadOrder === true && D > 1) {
    for (let i = 0; i < D; i++) { zOrder.push(i); if (D - 1 - i !== i) zOrder.push(D - 1 - i); }
  } else if (pattern === 'B' && D > 1) {
    zOrder.push(D - 1);
    for (let z = 0; z < D - 1; z++) zOrder.push(z);
  } else {
    for (let z = 0; z < D; z++) zOrder.push(z);
  }
  // x 方向默认升序（反向扫描实测会把零件分布整体改坏，Part F1 掉 10~20%）。
  // BOM 模式例外：库存远小于壳层体量，必须把件**摊开**铺，否则支撑面会缩成一个角，
  // 上层跟着连锁铺不上。
  const xOrder = [];
  if (ctx.spreadOrder === true && W > 1) {
    for (let i = 0; i < W; i++) { xOrder.push(i); if (W - 1 - i !== i) xOrder.push(W - 1 - i); }
  } else {
    for (let x = 0; x < W; x++) xOrder.push(x);
  }

  const studlessOk = (cand, x, z) => {
    if (cand.kind === 'slope') {
      return ctx.slopeOk ? ctx.slopeOk(cand, x, z) : false;
    }
    if (cand.kind === 'ridge' && ctx.ridgeOk) {
      if (!ctx.ridgeOk(cand, x, z)) return false;
    }
    if (cand.kind === 'snot') {
      return ctx.snotOk ? ctx.snotOk(cand, x, z) : false;
    }
    if (cand.kind === 'barplate' || cand.kind === 'clip') {
      return ctx.protrusionOk ? ctx.protrusionOk(cand, x, z) : false;
    }
    if (!STUDLESS_KINDS.has(cand.kind)) return true;
    if (!ctx.clearAbove) return false;
    return ctx.clearAbove(x, z, cand.w, cand.d);
  };

  const detectedSymmetryAxes = ctx.symmetryPairing === false
    ? []
    : symmetryAxes(ctx.symmetry, Number(ctx.symmetryThreshold) || 0.85)
      .sort((a, b) => Number(ctx.symmetry?.[`${b}MirrorIoU`] ?? ctx.symmetry?.[`mirror${b.toUpperCase()}IoU`] ?? 0)
        - Number(ctx.symmetry?.[`${a}MirrorIoU`] ?? ctx.symmetry?.[`mirror${a.toUpperCase()}IoU`] ?? 0));
  // One axis per greedy pass keeps the search bounded and leaves the orthogonal
  // axis available for later courses. Exact four-way evidence is still exposed by
  // the detector and can be requested by callers through `symmetryPairAxes`.
  const activeSymmetryAxes = ctx.symmetryPairAxes === 'both'
    ? detectedSymmetryAxes
    : detectedSymmetryAxes.slice(0, 1);
  const catalogIndex = ctx.catalogIndex || null;
  const catPartMirror = (part) => {
    const entry = catalogIndex?.get?.(String(part));
    return entry?.capabilities?.chiralPair || entry?.chiralPair || part;
  };
  const mirroredCandidate = (origin, mirrored) => candidates.find((candidate) => (
    candidate.part === mirrored.part
      && candidate.w === mirrored.w
      && candidate.d === mirrored.d
      && candidate.rot === mirrored.rot
  )) || (mirrored.part === origin.part && mirrored.w === origin.w && mirrored.d === origin.d
    ? origin
    : null);
  const strictNegativeHalf = (placement, axis) => {
    const limit = axis === 'x' ? Math.floor(W / 2) : Math.floor(D / 2);
    return axis === 'x'
      ? placement.x + placement.w <= limit
      : placement.z + placement.d <= limit;
  };
  const bomCanUse = (group) => {
    if (!bom) return true;
    const need = new Map();
    for (const item of group) need.set(item.cand.part, (need.get(item.cand.part) || 0) + 1);
    for (const [part, qty] of need) if ((bom.get(part) || 0) < qty) return false;
    return true;
  };
  const validPlacement = (candidate, x, z) => {
    if (!canPlace(candidate.w, candidate.d, x, z)) return false;
    if (!studlessOk(candidate, x, z)) return false;
    if (support && supportedCells(support, x, z, candidate.w, candidate.d) === 0) return false;
    return true;
  };
  const pickSymmetryAt = (x, z) => {
    if (activeSymmetryAxes.length === 0) return null;
    const anchor = { part: null, x, z, w: 1, d: 1, rot: 0 };
    let best = null;
    let bestScore = Infinity;
    for (const cand of candidates) {
      if (bom && (bom.get(cand.part) || 0) <= 0) continue;
      anchor.part = cand.part;
      anchor.w = cand.w;
      anchor.d = cand.d;
      anchor.rot = cand.rot;
      const axes = activeSymmetryAxes.filter((axis) => {
        if (!strictNegativeHalf(anchor, axis)) return false;
        const reflected = mirrorPlacement(anchor, axis, axis === 'x' ? W : D, catalogIndex);
        return placementKey(reflected) !== placementKey(anchor);
      });
      if (axes.length === 0) continue;
      const orbit = mirrorOrbit(anchor, axes, { x: W, z: D }, catalogIndex);
      if (orbit.length < 2) continue;
      const group = [];
      const seen = new Set();
      let valid = true;
      for (const placement of orbit) {
        const key = `${placement.part}|${placement.x}|${placement.z}|${placement.w}|${placement.d}|${placement.rot}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const counterpart = mirroredCandidate(cand, placement);
        if (!counterpart || !validPlacement(counterpart, placement.x, placement.z)) {
          valid = false;
          break;
        }
        group.push({ cand: counterpart, x: placement.x, z: placement.z });
      }
      if (!valid || group.length < 2 || !bomCanUse(group)) continue;
      const groupScore = group.reduce((sum, item) => sum + scoreCandidate(item.cand, item.x, item.z), 0);
      if (groupScore < bestScore) {
        bestScore = groupScore;
        best = group;
      }
    }
    if (!best) return null;
    const normal = pickAt(x, z);
    if (!normal) return best;
    const first = best[0].cand;
    const normalPair = catPartMirror(normal.part, catalogIndex);
    const sameShape = normal.w === first.w && normal.d === first.d && normal.rot === first.rot
      && (normal.part === first.part || normalPair === first.part);
    if (!sameShape) return null;
    const normalScore = scoreCandidate(normal, x, z);
    // A mirror group is accepted whenever it is **no worse** than the plain greedy pick,
    // not only when it is strictly better. With the strict `<` comparison the group had
    // to beat the greedy candidate by a full scoring unit, which on the frozen benchmarks
    // essentially never happened: measured `symmetryPlacements` was 0 on all six
    // (model x plain/BOM) combinations even though 29/29 cottage courses and 29/29 mecha
    // courses clear the `mirrorIoU >= 0.85` gate. Accepting ties lets the geometric
    // symmetry evidence actually reach the placement stage.
    return bestScore / best.length <= normalScore + 1e-9 ? best : null;
  };

  const pickAt = (x, z) => {
    let bestCand = null;
    let bestScore = Infinity;
    for (const cand of candidates) {
      if (bom && (bom.get(cand.part) || 0) <= 0) continue;      // BOM 硬过滤
      if (!validPlacement(cand, x, z)) continue;
      const sc = scoreCandidate(cand, x, z);
      if (sc < bestScore) { bestScore = sc; bestCand = cand; }
    }
    return bestCand;
  };

  const markGroup = (group) => {
    symmetryGroups++;
    symmetryPlacements += group.length;
    for (const item of group) markPlaced(item.cand, item.x, item.z);
  };

  // ── 第一遍：悬空风险格优先 ────────────────────────────────────────────────
  // 掩膜里「正下方没有件顶住」的格子（下层比本层窄的悬挑）只能靠**跨到有支撑的邻格**
  // 的件带走。若先按自然顺序铺，大件会把有支撑的那一排吃干，悬挑格永远铺不上 →
  // 上层跟着连锁铺不上，span 直接塌。
  if (support) {
    for (const z of zOrder) {
      for (const x of xOrder) {
        if (!mask[z][x] || covered[z][x]) continue;
        if (support[z]?.[x]) continue;
        if (placedVolume >= volumeQuota) continue;
        let best = null;
        let bestScore = Infinity;
        for (const cand of candidates) {
          if (bom && (bom.get(cand.part) || 0) <= 0) continue;
          for (let az = z - cand.d + 1; az <= z; az++) {
            for (let ax = x - cand.w + 1; ax <= x; ax++) {
              if (ax < 0 || az < 0) continue;
              if (!canPlace(cand.w, cand.d, ax, az)) continue;
              if (!studlessOk(cand, ax, az)) continue;
              if (supportedCells(support, ax, az, cand.w, cand.d) === 0) continue;
              const sc = scoreCandidate(cand, ax, az);
              if (sc < bestScore) { bestScore = sc; best = { cand, ax, az }; }
            }
          }
        }
        if (best) markPlaced(best.cand, best.ax, best.az);
      }
    }
  }

  // ── BOM 模式极值边优先（保证 y=0 底座覆盖完整 X/Z 外包络，避免 span 在水平方向塌陷）──
  if (ctx.spreadOrder === true && bom && !support) {
    let minX = W, maxX = -1, minZ = D, maxZ = -1;
    for (let z = 0; z < D; z++) {
      for (let x = 0; x < W; x++) {
        if (!mask[z][x]) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
    const anchorTargets = [];
    for (let z = 0; z < D; z++) {
      for (let x = 0; x < W; x++) {
        if (!mask[z][x]) continue;
        if (x === minX || x === maxX || z === minZ || z === maxZ) anchorTargets.push([x, z]);
      }
    }
    // 四个极值边各先挑 1 个点落件（避免全部预算被同一条边吃干）
    const pickExtreme = (pred) => {
      for (const [x, z] of anchorTargets) {
        if (!pred(x, z) || covered[z][x] || placedVolume >= volumeQuota) continue;
        let best = null;
        let bestScore = Infinity;
        for (const cand of candidates) {
          if ((bom.get(cand.part) || 0) <= 0) continue;
          for (let az = Math.max(0, z - cand.d + 1); az <= z; az++) {
            for (let ax = Math.max(0, x - cand.w + 1); ax <= x; ax++) {
              if (!canPlace(cand.w, cand.d, ax, az) || !studlessOk(cand, ax, az)) continue;
              const sc = scoreCandidate(cand, ax, az);
              if (sc < bestScore) { bestScore = sc; best = { cand, ax, az }; }
            }
          }
        }
        if (best) { markPlaced(best.cand, best.ax, best.az); return; }
      }
    };
    if (minX <= maxX) {
      pickExtreme((x) => x === minX);
      pickExtreme((x) => x === maxX);
      pickExtreme((_, z) => z === minZ);
      pickExtreme((_, z) => z === maxZ);
    }
  }

  // ── 第二遍：自然顺序铺满其余格子 ──────────────────────────────────────────
  for (const z of zOrder) {
    for (const x of xOrder) {
      if (!mask[z][x] || covered[z][x]) continue;
      if (placedVolume >= volumeQuota) { uncovered.push([x, z]); continue; }
      const symmetricGroup = pickSymmetryAt(x, z);
      if (symmetricGroup && placedVolume + symmetricGroup.reduce((sum, item) => sum + item.cand.w * item.cand.d, 0) <= volumeQuota) {
        markGroup(symmetricGroup);
        continue;
      }
      const bestCand = pickAt(x, z);
      if (bestCand) markPlaced(bestCand, x, z);
      else {
        uncovered.push([x, z]);
      }
    }
  }

  return { placements, uncovered, symmetryGroups, symmetryPlacements };
}

/** 缓存每个 (part, rot) 的顶部凸点占位格与无凸点占位格（来自真实目录几何 partConnectors）。 */
const _studProfileCache = new WeakMap();
function topStudProfile(cat, partId, rot = 0) {
  let byKey = _studProfileCache.get(cat);
  if (!byKey) { byKey = new Map(); _studProfileCache.set(cat, byKey); }
  const normRot = (((Math.round((rot || 0) / 90) * 90) % 360) + 360) % 360;
  const key = `${partId}|${normRot}`;
  if (byKey.has(key)) return byKey.get(key);
  const def = cat?.parts?.[partId];
  if (!def || !Array.isArray(def.size)) return null;
  const [sx, sz] = def.size;
  const [w, d] = normRot % 180 === 0 ? [sx, sz] : [sz, sx];
  const studSet = new Set();
  if (def.kind === 'tile' || def.kind === 'cslope' || def.kind === 'ridge' || def.kind === 'jumper') {
    // 显式无整格顶凸点家族（jumper 半格凸点不可直接承托整格件底面）
  } else {
    let studs = [];
    try {
      const conn = partConnectors({ id: '_p', part: partId, color: 0, at: [0, 0, 0], rot: normRot }, def);
      studs = (conn?.studs || []).filter((s) => s.dir === '+y');
    } catch { studs = []; }
    for (const s of studs) {
      const gx = Math.min(w - 1, Math.max(0, Math.floor(s.pos[0])));
      const gz = Math.min(d - 1, Math.max(0, Math.floor(s.pos[2])));
      studSet.add(`${gx},${gz}`);
    }
    if (studSet.size === 0 && (def.kind === 'brick' || def.kind === 'plate' || def.kind === 'round')) {
      for (let dz = 0; dz < d; dz++) for (let dx = 0; dx < w; dx++) studSet.add(`${dx},${dz}`);
    }
  }
  const studCells = [];
  const studlessCells = [];
  for (let dz = 0; dz < d; dz++) {
    for (let dx = 0; dx < w; dx++) {
      if (studSet.has(`${dx},${dz}`)) studCells.push([dx, dz]);
      else studlessCells.push([dx, dz]);
    }
  }
  const prof = { w, d, studCells, studlessCells, hasStuds: studCells.length > 0, partialStuds: studCells.length > 0 && studlessCells.length > 0 };
  byKey.set(key, prof);
  return prof;
}

/** 本课程零件占位后的真实顶凸点支撑面（供上一层用：斜坡低侧/光面瓦不提供支撑）。 */
function supportFromPlacements(placements, W, D, cat = null) {
  const rows = Array.from({ length: D }, () => new Uint8Array(W));
  for (const p of placements) {
    const prof = (cat && p.part) ? topStudProfile(cat, p.part, p.rot || 0) : null;
    if (prof) {
      for (const [dx, dz] of prof.studCells) {
        const z = p.z + dz, x = p.x + dx;
        if (z >= 0 && z < D && x >= 0 && x < W) rows[z][x] = 1;
      }
      continue;
    }
    for (let dz = 0; dz < p.d; dz++) {
      for (let dx = 0; dx < p.w; dx++) {
        const z = p.z + dz, x = p.x + dx;
        if (z >= 0 && z < D && x >= 0 && x < W) rows[z][x] = 1;
      }
    }
  }
  return rows;
}

function collectLayerSeams(placements, mask, W, D) {
  // 逐行/逐列登记：件的四条边只要有一格与掩膜里的邻格相贴，就算一条砖缝。
  // 只看锚点那一行会漏掉「2 格深的件只在第二行压缝」的情形——那正是垂直通缝的来源。
  const xSeams = new Set();
  const zSeams = new Set();
  for (const p of placements) {
    const x1 = p.x + p.w;
    const z1 = p.z + p.d;
    for (let dz = 0; dz < p.d; dz++) {
      if (p.x > 0 && mask[p.z + dz]?.[p.x - 1]) xSeams.add(p.x);
      if (x1 < W && mask[p.z + dz]?.[x1]) xSeams.add(x1);
    }
    for (let dx = 0; dx < p.w; dx++) {
      if (p.z > 0 && mask[p.z - 1]?.[p.x + dx]) zSeams.add(p.z);
      if (z1 < D && mask[z1]?.[p.x + dx]) zSeams.add(z1);
    }
  }
  return { xSeams, zSeams };
}

/**
 * 查询 SNOT 侧凸点件在指定朝向 `rot` 下，所有会向外探出的侧凸点落入的相邻整格偏移 `[dx, dz]`。
 * 若该件侧凸点内凹（`def.recessed` 如 4070）或无侧凸点，则返回 `[]`（任意整格位均无侧凸点侵入）。
 */
const _sideStudCache = new Map();
function sideStudOutwardOffsets(cat, partId, rot = 0) {
  const key = `${partId}|${rot}`;
  if (_sideStudCache.has(key)) return _sideStudCache.get(key);
  const def = cat?.parts?.[partId];
  if (!def) { _sideStudCache.set(key, null); return null; }
  if (def.recessed) { _sideStudCache.set(key, []); return []; }
  const out = [];
  const seen = new Set();
  try {
    const conn = partConnectors({ part: partId, at: [0, 0, 0], rot, up: '+y' }, def);
    for (const s of (conn.studs || [])) {
      if (!s || s.dir === '+y' || s.dir === '-y' || !Array.isArray(s.pos)) continue;
      let dx = Math.floor(s.pos[0]);
      let dz = Math.floor(s.pos[2]);
      if (s.dir === '+x') dx = Math.floor(s.pos[0] + 0.25);
      else if (s.dir === '-x') dx = Math.floor(s.pos[0] - 0.25);
      else if (s.dir === '+z') dz = Math.floor(s.pos[2] + 0.25);
      else if (s.dir === '-z') dz = Math.floor(s.pos[2] - 0.25);
      const k = `${dx},${dz}`;
      if (!seen.has(k)) { seen.add(k); out.push([dx, dz]); }
    }
  } catch {
    _sideStudCache.set(key, null);
    return null;
  }
  _sideStudCache.set(key, out);
  return out;
}

/**
 * 查询外凸件（如 barplate 48336 / clip 60470, 63868）在朝向 `rot` 下超出 `[0,w)×[0,h)×[0,d)` 的全部整格偏移 `[dx, dy, dz]`。
 * 只有这些外凸净空格全部落在实体外部空域（且 `y+dy >= 0`）时，才允许在 BOM 模式放置，确保零穿模。
 */
const _protrusionCache = new Map();
function protrusionClearanceOffsets(cat, partId, rot = 0) {
  const key = `${partId}|${rot}`;
  if (_protrusionCache.has(key)) return _protrusionCache.get(key);
  const def = cat?.parts?.[partId];
  if (!def) { _protrusionCache.set(key, null); return null; }
  const [sx, sz] = def.size || [1, 1];
  const h = def.h ?? 3;
  const [w, d] = rot % 180 === 0 ? [sx, sz] : [sz, sx];
  const out = [];
  const seen = new Set();
  try {
    const boxes = partBoxes({ part: partId, at: [0, 0, 0], rot }, def);
    if (!Array.isArray(boxes) || boxes.length === 0) { _protrusionCache.set(key, null); return null; }
    const eps = 1e-4;
    for (const b of boxes) {
      const x0 = b.x0 ?? b[0], x1 = b.x1 ?? b[1];
      const y0 = b.y0 ?? b[2], y1 = b.y1 ?? b[3];
      const z0 = b.z0 ?? b[4], z1 = b.z1 ?? b[5];
      const ix0 = Math.floor(x0 + eps), ix1 = Math.ceil(x1 - eps) - 1;
      const iy0 = Math.floor(y0 + eps), iy1 = Math.ceil(y1 - eps) - 1;
      const iz0 = Math.floor(z0 + eps), iz1 = Math.ceil(z1 - eps) - 1;
      for (let dy = iy0; dy <= iy1; dy++) {
        for (let dz = iz0; dz <= iz1; dz++) {
          for (let dx = ix0; dx <= ix1; dx++) {
            if (dx >= 0 && dx < w && dy >= 0 && dy < h && dz >= 0 && dz < d) continue;
            const k = `${dx},${dy},${dz}`;
            if (!seen.has(k)) { seen.add(k); out.push([dx, dy, dz]); }
          }
        }
      }
    }
  } catch {
    _protrusionCache.set(key, null);
    return null;
  }
  _protrusionCache.set(key, out);
  return out;
}

/** 把目录条目展开成 `{part,w,d,rot}` 候选（方向性零件展开全部 4 个 90° 朝向）。 */
const DIRECTIONAL_KINDS = new Set(['slope', 'cslope', 'wedge', 'snot', 'barplate', 'clip']);
const PLAIN_CONNECTOR_FAMILIES = Object.freeze(['round', 'snot', 'slope', 'cslope', 'wedge', 'tile', 'jumper', 'barplate', 'clip']);
function expandCandidates(entries, { maxDim = MAX_PART_DIM, maxArea = Infinity } = {}) {
  const out = [];
  const seen = new Set();
  for (const e of entries) {
    if (!e || e.sx > maxDim || e.sz > maxDim) continue;
    if (e.sx * e.sz > maxArea) continue;
    const orientations = DIRECTIONAL_KINDS.has(e.kind)
      ? [[e.sx, e.sz, 0], [e.sz, e.sx, 90], [e.sx, e.sz, 180], [e.sz, e.sx, 270]]
      : (e.sx === e.sz ? [[e.sx, e.sz, 0]] : [[e.sx, e.sz, 0], [e.sz, e.sx, 90]]);
    for (const [w, d, rot] of orientations) {
      const key = `${e.id}|${w}x${d}|${rot}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ part: e.id, w, d, rot, area: w * d, kind: e.kind, h: e.h });
    }
  }
  out.sort((a, b) => (b.area - a.area) || String(a.part).localeCompare(String(b.part)) || (a.rot - b.rot));
  return out;
}

/** 零件的实体包围盒是否完全落在 `size × h` 的格框内（不外凸），按 (def, rot) 缓存。 */
const _gridSafeCache = new WeakMap();
function isGridSafePart(def, rot = 0) {
  let byRot = _gridSafeCache.get(def);
  if (byRot && byRot.has(rot)) return byRot.get(rot);
  let ok = true;
  let boxes = null;
  try { boxes = partBoxes({ part: def.__id, at: [0, 0, 0], rot }, def); } catch { ok = false; }
  if (ok && (!Array.isArray(boxes) || boxes.length === 0)) ok = false;
  if (ok) {
    const [sx, sz] = def.size || [1, 1];
    const h = def.h ?? 3;
    const [w, d] = rot % 180 === 0 ? [sx, sz] : [sz, sx];
    for (const b of boxes) {
      const x0 = b.x0 ?? b[0], x1 = b.x1 ?? b[1];
      const y0 = b.y0 ?? b[2], y1 = b.y1 ?? b[3];
      const z0 = b.z0 ?? b[4], z1 = b.z1 ?? b[5];
      if (x0 < -1e-6 || x1 > w + 1e-6 || y0 < -1e-6 || y1 > h + 1e-6 || z0 < -1e-6 || z1 > d + 1e-6) {
        ok = false;
        break;
      }
    }
  }
  if (!byRot) { byRot = new Map(); _gridSafeCache.set(def, byRot); }
  byRot.set(rot, ok);
  return ok;
}

/** 颜色：整件体积多数票（表层格加权，因为照片颜色只在外表面可观测）。 */
function resolveColor(grid, x0, yStart, yEnd, z0, w, d, fallback, surfaceWeight = 8, surfaceRefGrid = null) {
  const counts = new Map();
  const X = grid.xStuds, Y = grid.yPlates, Z = grid.zStuds;
  const ref = surfaceRefGrid || grid;
  for (let y = Math.max(0, yStart); y < Math.min(Y, yEnd); y++) {
    for (let z = Math.max(0, z0); z < Math.min(Z, z0 + d); z++) {
      for (let x = Math.max(0, x0); x < Math.min(X, x0 + w); x++) {
        if (!occ(grid, x, y, z)) continue;
        const c = grid.colors ? grid.colors[(y * Z + z) * X + x] : -1;
        if (!(c >= 0)) continue;
        // 外表面判定必须对照「剥壳前的原始体素网格」：否则中空壳层的内壁也会被当成外表面，
        // 把被相邻件污染的内部体素颜色按高权重算进来。同时排除 y=0 底面阴影。
        const onSurface = !occ(ref, x, y + 1, z) || !occ(ref, x - 1, y, z) || !occ(ref, x + 1, y, z)
          || !occ(ref, x, y, z - 1) || !occ(ref, x, y, z + 1);
        const weight = onSurface ? surfaceWeight : 1;
        counts.set(c, (counts.get(c) || 0) + weight);
      }
    }
  }
  if (counts.size === 0) return fallback;
  let best = fallback;
  let bestVotes = 0;
  for (const [c, cnt] of counts.entries()) {
    if (cnt > bestVotes || (cnt === bestVotes && c === fallback)) { bestVotes = cnt; best = c; }
  }
  return best;
}

function courseColor(grid, yStart, yEnd, fallback, surfaceWeight, surfaceRefGrid = null) {
  return resolveColor(grid, 0, yStart, yEnd, 0, grid.xStuds, grid.zStuds, fallback, surfaceWeight, surfaceRefGrid);
}

function mkModel(parts, name) {
  return { meta: { name, front: '+z' }, parts };
}

function audit(parts, cat, name) {
  const report = validate(mkModel(parts, name), cat, { seamAudit: true, motionAudit: true });
  const errors = report.errors || [];
  const warnings = report.warnings || [];
  const structural = warnings.filter((w) => STRUCTURAL_CODES.has(w.code)).length;
  const float = errors.filter((e) => ['floating', 'unconnected', 'support', 'overlap', 'stud-intrusion', 'collision'].includes(e.code)).length;
  const comps = report.stats?.connectedComponents ?? 1;
  return {
    report,
    errors,
    warnings,
    structural,
    float,
    comps,
    total: float * 1000 + Math.max(0, comps - 1) * 100 + structural * 10 + errors.length,
  };
}

export function normalizeIdsAndSteps(parts) {
  const list = parts.map((p) => ({ ...p, at: [...p.at] }));
  list.sort((a, b) => (a.at[1] - b.at[1]) || (a.at[2] - b.at[2]) || (a.at[0] - b.at[0]));
  const idMap = new Map();
  const yToStep = new Map();
  let seq = 0;
  list.forEach((p, i) => {
    if (!yToStep.has(p.at[1])) yToStep.set(p.at[1], ++seq);
    p.step = yToStep.get(p.at[1]);
    const id = `p${String(i + 1).padStart(3, '0')}`;
    idMap.set(p.id, id);
    p.id = id;
  });
  for (const p of list) {
    if (p.mount !== undefined) p.mount = idMap.get(p.mount) ?? p.mount;
    if (p.snap?.on !== undefined) p.snap = { ...p.snap, on: idMap.get(p.snap.on) ?? p.snap.on };
  }
  return list;
}

function closeRecoveredPillarSpans(parts, grid, recoveredRuns, surface, ctx) {
  const { cat, index, name, defaultColor, surfaceWeight, partStatus, phase, forcePlateLayers } = ctx;
  const roundByHeight = new Map([1, 3].map((h) => [h, index.canonicalFamily('round', h, { preferredOnly: true })
    .find((entry) => entry.sx === 1 && entry.sz === 1 && topStudProfile(cat, entry.id)?.hasStuds)]));
  if ([...roundByHeight.values()].some((part) => !part)) return null;

  // Runs are independent columns but they share `current`, so the geometry snapshot (and the
  // set of mount-referenced parents) must be taken per run: a run closed earlier may have
  // removed the very part a later run would otherwise have counted as an obstacle.
  const snapshot = (list) => ({
    connectors: list.map((part) => ({
      part,
      ...partConnectors(part, cat.parts[part.part]),
      boxes: partBoxes(part, cat.parts[part.part]),
    })),
    referenced: new Set(list.flatMap((part) => [part.mount, part.snap?.on])),
  });
  let current = parts;
  let state = null;
  let spans = 0;
  for (const { x, z, y0, y1 } of recoveredRuns) {
    if (![x, z, y0, y1].every(Number.isInteger) || y1 - y0 < 6) continue;
    const { connectors, referenced } = snapshot(current);
    const atAxis = ({ pos, dir }) => dir === '+y' && Math.abs(pos[0] - x - 0.5) < 1e-6
      && Math.abs(pos[2] - z - 0.5) < 1e-6;
    const lower = connectors.flatMap(({ studs }) => studs).filter((stud) => stud.kind === 'top'
      && atAxis(stud) && Number.isInteger(stud.pos[1]) && stud.pos[1] <= y0 && stud.pos[1] >= y0 - 3);
    const upper = connectors.flatMap(({ receptors }) => receptors).filter((receptor) => receptor.kind === 'antistud'
      && atAxis(receptor) && Number.isInteger(receptor.pos[1]) && receptor.pos[1] >= y1 && receptor.pos[1] <= y1 + 3);
    if (!lower.length || !upper.length) continue;
    const start = Math.max(...lower.map(({ pos }) => pos[1]));
    const end = Math.min(...upper.map(({ pos }) => pos[1]));
    const height = end - start;
    if (forcePlateLayers?.some((y) => Number(y) >= start && Number(y) < end)) continue;
    if (Array.from({ length: height }, (_, i) => start + i).some((y) => !occ(grid, x, y, z))) continue;
    // A non-round surface assertion over the shaft means "this column is not a cylinder".
    // `hints` is optional on the classifier result, so read it defensively: a missing field
    // must mean "no assertions", never a thrown TypeError that silently drops the candidate.
    if ((surface.hints ?? []).some(({ box, kind }) => kind !== 'round'
      && x >= box.x0 && x < box.x1 && z >= box.z0 && z < box.z1 && start < box.y1 && end > box.y0)) continue;

    const affected = connectors.filter(({ boxes }) => boxes.some((box) => box.x1 > x && box.x0 < x + 1
      && box.z1 > z && box.z0 < z + 1 && box.y1 > start && box.y0 < end));
    if (affected.some(({ part }) => {
      const def = cat.parts[part.part];
      return (part.up ?? '+y') !== '+y' || part.snap || part.mount || referenced.has(part.id)
        || part.at[0] !== x || part.at[2] !== z || part.at[1] < start || part.at[1] + def.h > end
        || !['round', 'brick', 'plate'].includes(def.kind) || ![1, 3].includes(def.h)
        || def.size[0] !== 1 || def.size[1] !== 1;
    })) continue;

    // Retain the model's brick phase where that fills the span with as few thin pieces
    // as possible. Otherwise phase locally from the lower connector plane.
    const pad = ((phase - start) % 3 + 3) % 3;
    const brickStart = pad <= height % 3 ? start + pad : start;
    const runColor = resolveColor(grid, x, start, end, z, 1, 1, defaultColor, surfaceWeight);
    const replacement = [];
    for (let y = start; y < end;) {
      const h = y >= brickStart && (y - brickStart) % 3 === 0 && y + 3 <= end ? 3 : 1;
      replacement.push({
        id: `pillar-${x}-${z}-${y}`,
        part: roundByHeight.get(h).id,
        at: [x, y, z],
        rot: 0,
        color: resolveColor(grid, x, y, y + h, z, 1, 1, runColor, surfaceWeight),
        status: partStatus,
        step: 1,
      });
      y += h;
    }
    const occupiedHeight = affected.reduce((n, { part }) => n + cat.parts[part.part].h, 0);
    if (occupiedHeight === height && replacement.length >= affected.length) continue;
    const removed = new Set(affected.map(({ part }) => part));
    const proposal = [...current.filter((part) => !removed.has(part)), ...replacement];
    const checked = audit(normalizeIdsAndSteps(proposal), cat, name);
    if (checked.total > 0 || checked.comps !== 1) continue;
    current = proposal;
    state = checked;
    spans++;
  }
  return state ? { parts: normalizeIdsAndSteps(current), state, spans } : null;
}

/** 零件在凸点网格上的占位矩形（按目录 size/h 与 rot 推）。 */
function partFootprint(p, cat) {
  const def = cat.parts?.[p.part];
  if (!def || !Array.isArray(def.size)) return null;
  const [sx, sz] = def.size;
  const rot = (((Math.round((p.rot || 0) / 90) * 90) % 360) + 360) % 360;
  const [w, d] = rot % 180 === 0 ? [sx, sz] : [sz, sx];
  const h = def.h ?? 3;
  return { x0: p.at[0], x1: p.at[0] + w, z0: p.at[2], z1: p.at[2] + d, y0: p.at[1], y1: p.at[1] + h };
}

/**
 * 凸点扣合连通分量：两件在「上件底面 = 下件顶面」且足迹有重叠时相连
 * （同层侧面相贴**不算**相连——那正是 `seam-disconnected` 审计要抓的形态）。
 */
function studComponents(parts, cat) {
  const rects = parts.map((p) => partFootprint(p, cat));
  const n = parts.length;
  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[ra] = rb; };
  for (let i = 0; i < n; i++) {
    const a = rects[i];
    if (!a) continue;
    for (let j = i + 1; j < n; j++) {
      const b = rects[j];
      if (!b) continue;
      const vertical = (a.y1 === b.y0 || b.y1 === a.y0);
      if (!vertical) continue;
      if (a.x0 < b.x1 && b.x0 < a.x1 && a.z0 < b.z1 && b.z0 < a.z1) union(i, j);
    }
  }
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push(i);
  }
  return [...groups.values()].sort((x, y) => y.length - x.length);
}

/**
 * 合并两处空腔减法的拒收账目（`carveShell` 与「针孔填充之后再挖一次」各报一份）。
 *
 * 同一 `(id, reason)` 只留一条——两处会对同一条 cavity 重复记录，去重后才是用户视角的
 * 「这条观察为什么没生效」。**任何一处已经真的挖掉了该 cavity 的体素，这条就不算被拒收**：
 * 第一遍挖完、第二遍扫到「已无料可挖」是正常空操作，不该被记成拒收。
 */
function mergeCavityRejections(...lists) {
  const appliedIds = new Set();
  for (const list of lists) {
    for (const c of Array.isArray(list) ? list : []) {
      if (c?.applied === true) appliedIds.add(c.id ?? null);
    }
  }
  const seen = new Set();
  const out = [];
  for (const list of lists) {
    for (const c of Array.isArray(list) ? list : []) {
      if (c?.applied !== false) continue;
      if (appliedIds.has(c.id ?? null)) continue;
      const key = `${c.id ?? ''}|${c.reason ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
  }
  return out;
}

/** 只保留最大的凸点连通块（保证 `connectedComponents === 1`）。 */
function pruneToLargestComponent(parts, cat) {
  const comps = studComponents(parts, cat);
  if (comps.length <= 1) return parts;
  const keep = new Set(comps[0]);
  return parts.filter((_, i) => keep.has(i));
}

/** 矩形 r 减去子矩形 b 后的矩形分解（最多 4 块，无重叠）。 */
function rectMinus(r, b) {
  const out = [];
  if (r.z0 < b.z0) out.push({ x0: r.x0, x1: r.x1, z0: r.z0, z1: b.z0 });
  if (b.z1 < r.z1) out.push({ x0: r.x0, x1: r.x1, z0: b.z1, z1: r.z1 });
  const z0 = Math.max(r.z0, b.z0);
  const z1 = Math.min(r.z1, b.z1);
  if (z0 < z1) {
    if (r.x0 < b.x0) out.push({ x0: r.x0, x1: b.x0, z0, z1 });
    if (b.x1 < r.x1) out.push({ x0: b.x1, x1: r.x1, z0, z1 });
  }
  return out.filter((q) => q.x1 > q.x0 && q.z1 > q.z0);
}

/**
 * **跨缝变体**：两件隔着一条砖缝平面相贴，但**垂直方向的跨度并不相等**
 * （`seamVariants` 的重切分 / 合并都要求两侧跨度完全相同，所以这类形态一个变体都产不出来）。
 *
 * 实测灯笼的 `vertical-through-seam`（z=1、y 4..16）就是这种形态：
 * `3004@(5,7,0)`（x 5..7, z 0..1）与 `3005@(6,7,1)`（x 6..7, z 1..2）——
 * 它们的 x 跨度不同，任何「整块合并 / 换切点」都碰不到那条缝。
 *
 * 修法：在两件的**公共列/行**上抠出一块**横跨缝平面**的件，再把两件的剩余部分各自重新铺满。
 * 抠出来的块必须存在对应的目录件，剩余部分也必须能铺满，否则丢弃该变体。
 *
 * @returns {Array<Array<object>>} 候选零件数组（调用方逐个 audit，只接受严格变好的）
 */
function crossSeamVariants(parts, cat, targetIds, allowedParts) {
  const rects = parts.map((p) => partFootprint(p, cat));
  const out = [];
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i];
    const ra = rects[i];
    if (!ra || !targetIds.has(a.id)) continue;
    const da = cat.parts?.[a.part];
    if (!da || (da.kind !== 'brick' && da.kind !== 'plate')) continue;
    const h = ra.y1 - ra.y0;
    for (let j = 0; j < parts.length; j++) {
      if (i === j) continue;
      const b = parts[j];
      const rb = rects[j];
      if (!rb || rb.y0 !== ra.y0 || rb.y1 !== ra.y1) continue;
      const db = cat.parts?.[b.part];
      if (!db || db.kind !== da.kind) continue;

      const alongZ = ra.z1 === rb.z0 || rb.z1 === ra.z0;
      const alongX = ra.x1 === rb.x0 || rb.x1 === ra.x0;
      if (!alongX && !alongZ) continue;

      // 公共跨度（沿缝平面方向）
      const ox0 = Math.max(ra.x0, rb.x0), ox1 = Math.min(ra.x1, rb.x1);
      const oz0 = Math.max(ra.z0, rb.z0), oz1 = Math.min(ra.z1, rb.z1);
      // 跨缝块：在公共跨度上把两件沿缝方向并起来
      const block = alongZ
        ? { x0: ox0, x1: ox1, z0: Math.min(ra.z0, rb.z0), z1: Math.max(ra.z1, rb.z1) }
        : { x0: Math.min(ra.x0, rb.x0), x1: Math.max(ra.x1, rb.x1), z0: oz0, z1: oz1 };
      const bw = block.x1 - block.x0;
      const bd = block.z1 - block.z0;
      if (!(bw > 0 && bd > 0)) continue;
      const spec = findRectPart(cat, da.kind, h, bw, bd, allowedParts);
      if (!spec) continue;

      const rest = [...rectMinus(ra, block), ...rectMinus(rb, block)];
      const restSpecs = rest.map((q) => findRectPart(cat, da.kind, h, q.x1 - q.x0, q.z1 - q.z0, allowedParts));
      if (restSpecs.some((s) => !s)) continue;

      const others = parts.filter((_, k) => k !== i && k !== j);
      const next = [
        ...others,
        { ...a, part: spec.part, at: [block.x0, ra.y0, block.z0], rot: spec.rot },
        ...rest.map((q, k) => ({ ...a, part: restSpecs[k].part, at: [q.x0, ra.y0, q.z0], rot: restSpecs[k].rot })),
      ];
      out.push(next);
    }
  }
  return out.slice(0, 60);
}

/**
 * 跨缝重铺候选：针对审计码点名的零件，枚举「把相邻两件重新切分 / 合并成另一组目录件」
 * 的所有变体。**重切分优先**（件数不变、尺寸分布不变），合并兜底（按合并后面积升序，
 * 避免一上来就把两根 1×8 并成一根 2×8 —— 那会把零件分布彻底改坏）。
 *
 * @returns {Array<Array<object>>} 候选零件数组（调用方逐个 audit，只接受严格变好的）
 */
function seamVariants(parts, cat, targetIds, allowedParts) {
  const rects = parts.map((p) => partFootprint(p, cat));
  const resplits = [];
  const merges = [];

  for (let i = 0; i < parts.length; i++) {
    const a = parts[i];
    const ra = rects[i];
    if (!ra || !targetIds.has(a.id)) continue;
    const da = cat.parts?.[a.part];
    if (!da || (da.kind !== 'brick' && da.kind !== 'plate')) continue;
    for (let j = 0; j < parts.length; j++) {
      if (i === j) continue;
      const b = parts[j];
      const rb = rects[j];
      if (!rb || rb.y0 !== ra.y0 || rb.y1 !== ra.y1) continue;
      const db = cat.parts?.[b.part];
      if (!db || db.kind !== da.kind) continue;
      const h = ra.y1 - ra.y0;
      const touchX = ra.z0 === rb.z0 && ra.z1 === rb.z1 && (ra.x1 === rb.x0 || rb.x1 === ra.x0);
      const touchZ = ra.x0 === rb.x0 && ra.x1 === rb.x1 && (ra.z1 === rb.z0 || rb.z1 === ra.z0);
      if (!touchX && !touchZ) continue;
      const ux0 = Math.min(ra.x0, rb.x0), uz0 = Math.min(ra.z0, rb.z0);
      const uw = Math.max(ra.x1, rb.x1) - ux0;
      const ud = Math.max(ra.z1, rb.z1) - uz0;
      const others = parts.filter((_, k) => k !== i && k !== j);

      // ⓪ 单件自切：把目标件自己切成两件（切点任意）——这会改变接缝位置，
      //     是「只有一件被点名、邻件不可动」时唯一可行的手段。
      {
        const axisLenX = ra.x1 - ra.x0;
        const axisLenZ = ra.z1 - ra.z0;
        for (const [len, other, alongX] of [[axisLenX, axisLenZ, true], [axisLenZ, axisLenX, false]]) {
          if (len < 2) continue;
          for (let s2 = 1; s2 < len; s2++) {
            const a1 = findRectPart(cat, da.kind, h, alongX ? s2 : other, alongX ? other : s2, allowedParts);
            const a2 = findRectPart(cat, da.kind, h, alongX ? len - s2 : other, alongX ? other : len - s2, allowedParts);
            if (!a1 || !a2) continue;
            const q1 = { ...a, part: a1.part, at: [ra.x0, ra.y0, ra.z0], rot: a1.rot };
            const q2 = { ...a, part: a2.part, at: alongX ? [ra.x0 + s2, ra.y0, ra.z0] : [ra.x0, ra.y0, ra.z0 + s2], rot: a2.rot };
            resplits.push({ parts: [...parts.filter((_, k) => k !== i), q1, q2], maxArea: Math.max(s2, len - s2) * other });
          }
        }
      }

      // ① 重切分：沿接触轴换一个切点（切点必须离开原来的接缝平面）
      const axisLen = touchX ? uw : ud;
      const otherLen = touchX ? ud : uw;
      for (let s = 1; s < axisLen; s++) {
        const s1 = findRectPart(cat, da.kind, h, touchX ? s : otherLen, touchX ? otherLen : s, allowedParts);
        const s2 = findRectPart(cat, da.kind, h, touchX ? axisLen - s : otherLen, touchX ? otherLen : axisLen - s, allowedParts);
        if (!s1 || !s2) continue;
        const p1 = { ...a, part: s1.part, at: [ux0, ra.y0, uz0], rot: s1.rot };
        const p2 = touchX
          ? { ...b, part: s2.part, at: [ux0 + s, ra.y0, uz0], rot: s2.rot }
          : { ...b, part: s2.part, at: [ux0, ra.y0, uz0 + s], rot: s2.rot };
        resplits.push({ parts: [...others, p1, p2], maxArea: Math.max(s, axisLen - s) * otherLen });
      }

      // ①b 三段重切：把并集切成三件，**中间那件横跨原来的接缝平面**。
      //     两段重切永远把接缝留在原地（切点只是挪位），只有三段才能让某一件真正跨过去。
      {
        const boundary = touchX ? Math.abs(ra.x1 - rb.x0) : Math.abs(ra.z1 - rb.z0);
        for (const [c1, c2] of [[boundary - 1, boundary + 1], [boundary - 1, boundary + 2], [boundary - 2, boundary + 1], [boundary - 2, boundary + 2]]) {
          if (c1 < 1 || c2 > axisLen - 1 || c2 - c1 < 1) continue;
          const lens = [c1, c2 - c1, axisLen - c2];
          const specs = lens.map((len) => findRectPart(cat, da.kind, h, touchX ? len : otherLen, touchX ? otherLen : len, allowedParts));
          if (specs.some((sp) => !sp)) continue;
          const segs = lens.map((len, k) => {
            const off = [0, c1, c2][k];
            return {
              ...a,
              part: specs[k].part,
              at: touchX ? [ux0 + off, ra.y0, uz0] : [ux0, ra.y0, uz0 + off],
              rot: specs[k].rot,
            };
          });
          resplits.push({ parts: [...others, ...segs], maxArea: Math.max(...lens) * otherLen });
        }
      }

      // ② 合并：整块并成一件
      const merged = findRectPart(cat, da.kind, h, uw, ud, allowedParts);
      if (merged) {
        merges.push({
          area: uw * ud,
          parts: [...others, { ...a, part: merged.part, at: [ux0, ra.y0, uz0], rot: merged.rot }],
        });
      }
    }
  }

  merges.sort((x, y) => x.area - y.area);
  // 重切分优先按「切出来的最大件面积」升序：尽量不把零件分布改坏。
  resplits.sort((x, y) => x.maxArea - y.maxArea);
  const out = resplits.slice(0, 60).map((v) => v.parts);
  for (const m of merges.slice(0, 30)) out.push(m.parts);
  // 跨缝变体（两侧跨度不等的情形）放最后：它会改变件数，只在前面都失败时才用。
  for (const v of crossSeamVariants(parts, cat, targetIds, allowedParts)) out.push(v);
  return out;
}

/** 在目录里找一个恰好占 `w×d`、高度 `h` 的矩形件（BOM 模式下必须在庫存内）。 */
function findRectPart(cat, kind, h, w, d, allowedParts) {
  const a = Math.min(w, d), b = Math.max(w, d);
  for (const [id, def] of Object.entries(cat.parts || {})) {
    if (!def || def.kind !== kind) continue;
    if ((def.h ?? 3) !== h) continue;
    if (!Array.isArray(def.size)) continue;
    if (Math.min(def.size[0], def.size[1]) !== a || Math.max(def.size[0], def.size[1]) !== b) continue;
    if (allowedParts && !allowedParts.has(id)) continue;
    const rot = def.size[0] === w ? 0 : 90;
    return { part: id, rot };
  }
  return null;
}

/** 严格校验候选零件数组不超用任何 BOM 件号且不含库存外件号（used[id] <= provided[id]）。 */
function withinBom(partsList, bomInitial) {
  if (!bomInitial) return true;
  const used = new Map();
  for (const p of partsList) {
    const limit = bomInitial.get(p.part) || 0;
    const next = (used.get(p.part) || 0) + 1;
    if (next > limit) return false;
    used.set(p.part, next);
  }
  return true;
}

/** 根据已留存零件从初始 BOM 重算精确剩余预算（事务副本）。 */
function remainingBomFrom(partsList, bomInitial) {
  if (!bomInitial) return null;
  const rem = new Map(bomInitial);
  for (const p of partsList) {
    rem.set(p.part, Math.max(0, (rem.get(p.part) || 0) - 1));
  }
  return rem;
}

/**
 * 修补闭环（单调护栏：只接受严格变好且严格满足 BOM 数量守恒的改动）：
 *   ① 剔除导致硬错误（悬空 / 断连 / 穿模）的件；
 *   ② 对审计码点名的零件做「换模式重铺」；
 *   ③ 对审计码点名的零件做「跨缝重铺 / 合并」；
 *   ④ 单层单侧 / 逐条剔除兜底。
 */
function repairParts(parts, cat, name, ctx = {}) {
  let cur = normalizeIdsAndSteps(parts);
  let curState = audit(cur, cat, name);
  if (curState.total === 0) return { parts: cur, state: curState };
  const bomInitial = ctx.bomInitial || null;

  for (let pass = 0; pass < 12; pass++) {
    let improved = false;

    // ① 硬错误
    if (curState.errors.length > 0) {
      const badIds = new Set();
      for (const e of curState.errors) {
        for (const id of (e.parts || e.ids || [])) badIds.add(id);
      }
      if (badIds.size > 0 && badIds.size < cur.length) {
        const next = cur.filter((p) => !badIds.has(p.id));
        const nextState = audit(next, cat, name);
        if (nextState.total < curState.total) {
          cur = normalizeIdsAndSteps(next);
          curState = nextState;
          improved = true;
        }
      }
    }
    if (improved) continue;

    // ② 换模式重铺（优先：只挪动接缝位置，不改变零件尺寸分布）
    if (curState.structural > 0 && ctx.retile) {
      const problemYs = new Set();
      for (const w of curState.warnings) {
        if (!STRUCTURAL_CODES.has(w.code)) continue;
        for (const id of (w.parts || w.ids || [])) {
          const p = cur.find((q) => q.id === id);
          if (p) problemYs.add(p.at[1]);
        }
      }
      const retileYs = new Set();
      for (const y of problemYs) { retileYs.add(y); retileYs.add(y - 3); retileYs.add(y + 3); retileYs.add(y - 1); retileYs.add(y + 1); }
      for (const y of [...retileYs].filter((v) => v >= 0).sort((a, b) => a - b)) {
        for (const pat of ['B', 'A']) {
          for (const aw of [1.5, 0, -2]) {
          const cand = ctx.retile(cur, y, pat, aw);
          if (!cand || !withinBom(cand, bomInitial)) continue;
          const candState = audit(cand, cat, name);
          if (candState.total < curState.total) {
            cur = normalizeIdsAndSteps(cand);
            curState = candState;
            improved = true;
            break;
          }
          }
          if (improved) break;
        }
        if (curState.total === 0) break;
      }
    }
    if (improved) continue;

    // ③ 跨缝重铺 / 合并（兜底）
    if (curState.structural > 0) {
      const targetIds = new Set();
      for (const w of curState.warnings) {
        if (!STRUCTURAL_CODES.has(w.code)) continue;
        for (const id of (w.parts || w.ids || [])) targetIds.add(id);
      }
      if (targetIds.size > 0) {
        for (const variant of seamVariants(cur, cat, targetIds, ctx.allowedParts || null)) {
          if (!withinBom(variant, bomInitial)) continue;
          const variantState = audit(variant, cat, name);
          if (variantState.total < curState.total) {
            cur = normalizeIdsAndSteps(variant);
            curState = variantState;
            improved = true;
            break;
          }
        }
      }
    }
    if (improved) continue;

    // ④ 逐条剔除兜底：把某条结构审计码点名的零件整组拿掉，只接受严格变好的。
    //    `cantilever-single-stud`（单凸点悬臂）与无法跨缝的 `vertical-through-seam` 在
    //    BOM 模式下经常找不到可行的重切分（库存里没有能跨过去的件），此时「不铺那一段」
    //    是唯一能同时满足「零结构审计码」与「零穿模」的选项——拿掉悬臂分支总比留一个
    //    实物上会下垂的假连接好。单调护栏保证它不会为了别的目标去删东西。
    if (curState.structural > 0) {
      const groups = new Map();
      for (const w of curState.warnings) {
        if (!STRUCTURAL_CODES.has(w.code)) continue;
        const ids = (w.parts || w.ids || []).filter(Boolean);
        if (!ids.length || ids.length >= cur.length) continue;
        const key = `${w.code}|${ids.slice().sort().join(',')}`;
        if (!groups.has(key)) groups.set(key, ids);
      }
      // 候选剔除集：整组 → 逐件 → 按课程（同一 at[1]）分组。
      // 整组往往会把缝两侧都拿掉（可能断连，反而变差）；逐件 / 按层拆开才有机会
      // 「只拆掉缝的一侧」。
      const candidates = [];
      const seenCand = new Set();
      const pushCand = (arr) => {
        if (!arr || !arr.length || arr.length >= cur.length) return;
        const k = arr.slice().sort().join(',');
        if (seenCand.has(k)) return;
        seenCand.add(k);
        candidates.push(arr);
      };
      for (const w of curState.warnings) {
        if (w.code !== 'vertical-through-seam') continue;
        const m = String(w.msg || '').match(/^([xz])=(-?\d+(?:\.\d+)?)/);
        if (!m) continue;
        const axis = m[1];
        const coord = Number(m[2]);
        const ids = (w.parts || w.ids || []).filter(Boolean);
        const byY = new Map();
        for (const id of ids) {
          const p = cur.find((q) => q.id === id);
          if (!p) continue;
          const r = partFootprint(p, cat);
          if (!r) continue;
          if (!byY.has(p.at[1])) byY.set(p.at[1], { neg: [], pos: [] });
          const side = axis === 'x' ? (r.x1 <= coord ? 'neg' : 'pos') : (r.z1 <= coord ? 'neg' : 'pos');
          byY.get(p.at[1])[side].push(id);
        }
        // 单层单侧剔除优先：只拿掉通缝某一层的某一侧，保留另一侧的竖向支撑，把 ≥6 片通缝打断为 3 片。
        for (const { neg, pos } of byY.values()) {
          pushCand(neg);
          pushCand(pos);
        }
      }
      for (const ids of groups.values()) {
        pushCand(ids);
        const byY = new Map();
        for (const id of ids) {
          const p = cur.find((q) => q.id === id);
          if (!p) continue;
          const k = p.at[1];
          if (!byY.has(k)) byY.set(k, []);
          byY.get(k).push(id);
        }
        for (const list of byY.values()) if (list.length < ids.length) pushCand(list);
        for (const id of ids) pushCand([id]);
      }
      for (const ids of candidates.slice(0, 16)) {
        if (ids.length >= cur.length) continue;
        let next = cur.filter((p) => !ids.includes(p.id));
        // 剔除后可能留下悬空件（它原本只靠被剔除的那件支撑）：逐轮把报错的件一并清掉，
        // 否则 `total` 会被 floating 错误（×1000）压死，整条兜底永远不生效。
        for (let k = 0; k < 4; k++) {
          const st = audit(next, cat, name);
          if (st.errors.length === 0) {
            if (st.comps > 1) {
              const pruned = pruneToLargestComponent(next, cat);
              if (pruned.length > 0 && pruned.length >= Math.floor(cur.length * 0.75)) { next = pruned; continue; }
            }
            break;
          }
          const bad = new Set();
          for (const e of st.errors) for (const id of (e.parts || e.ids || [])) bad.add(id);
          const present = new Set(next.map((p) => p.id));
          const drop = [...bad].filter((id) => present.has(id));
          if (drop.length === 0 || drop.length >= next.length) break;
          next = next.filter((p) => !bad.has(p.id));
        }
        if (next.length === 0) continue;
        const nextState = audit(next, cat, name);
        if (nextState.total < curState.total) {
          cur = normalizeIdsAndSteps(next);
          curState = nextState;
          improved = true;
          break;
        }
      }
    }
    if (!improved) break;
  }
  return { parts: cur, state: curState };
}

/**
 * 对高密度剥壳结果做有界的同层矩形合并。
 * 只合并同高度、同颜色、同家族且共享整条边的零件，每次都经过真实审计。
 * 该压缩只用于无 BOM 的密集体素结果，避免改变库存路径的守恒口径。
 *
 * `targetCount` 缺省按「暴露表面格数 / COVERAGE_PER_PART」推导（见 `plainPartTarget`）：
 * 零件数不该由模型大小写死——同一个阈值放在 8×8×29 的实心小屋上会把 74 件压到 11 件
 * （每件跨 30 格），放到 10×10×36 的笼状灯笼上却仍留 180 件碎片。按表面面积给一个
 * 与尺寸无关的密度预算（每件至多覆盖若干外露格）才既不碎也不糊。
 */
function compactDenseParts(parts, cat, index, name, targetCount = 180) {
  let cur = normalizeIdsAndSteps(parts);
  if (cur.length <= targetCount) return cur;
  for (let pass = 0; pass < 8 && cur.length > targetCount; pass++) {
    let changed = false;
    const rects = cur.map((p) => partFootprint(p, cat));
    for (let i = 0; i < cur.length && cur.length > targetCount; i++) {
      const a = cur[i], ra = rects[i], da = cat.parts?.[a.part];
      if (!ra || !da || (da.kind !== 'brick' && da.kind !== 'plate')) continue;
      for (let j = i + 1; j < cur.length && cur.length > targetCount; j++) {
        const b = cur[j], rb = rects[j], db = cat.parts?.[b.part];
        if (!rb || !db || db.kind !== da.kind || ra.y0 !== rb.y0 || ra.y1 !== rb.y1) continue;
        const overlapX = Math.min(ra.x1, rb.x1) - Math.max(ra.x0, rb.x0);
        const overlapZ = Math.min(ra.z1, rb.z1) - Math.max(ra.z0, rb.z0);
        const touchX = (ra.x1 === rb.x0 || rb.x1 === ra.x0) && overlapZ > 0;
        const touchZ = (ra.z1 === rb.z0 || rb.z1 === ra.z0) && overlapX > 0;
        if (!touchX && !touchZ) continue;
        const x0 = Math.min(ra.x0, rb.x0), z0 = Math.min(ra.z0, rb.z0);
        const w = Math.max(ra.x1, rb.x1) - x0, d = Math.max(ra.z1, rb.z1) - z0;
        if (w * d !== (ra.x1 - ra.x0) * (ra.z1 - ra.z0) + (rb.x1 - rb.x0) * (rb.z1 - rb.z0)) continue;
        const canonical = index.canonicalFamily(da.kind, da.h, { preferredOnly: true })
          .find((entry) => Math.min(entry.sx, entry.sz) === Math.min(w, d)
            && Math.max(entry.sx, entry.sz) === Math.max(w, d));
        if (!canonical) continue;
        const rot = canonical.sx === w && canonical.sz === d ? 0 : 90;
        const merged = { ...a, part: canonical.id, at: [x0, ra.y0, z0], rot };
        const next = cur.filter((_, k) => k !== i && k !== j);
        next.push(merged);
        const checked = audit(normalizeIdsAndSteps(next), cat, name);
        if (checked.errors.length > 0 || checked.comps !== 1) continue;
        cur = normalizeIdsAndSteps(next);
        changed = true;
        break;
      }
      if (changed) break;
    }
    if (!changed) break;
  }
  return cur;
}

function pruneRedundantDenseParts(parts, cat, name, targetCount = 180) {
  let cur = normalizeIdsAndSteps(parts);
  if (cur.length <= targetCount) return cur;
  const target = computeModelSpan({ parts: cur }, cat);
  const preservesSpan = (list) => {
    const span = computeModelSpan({ parts: list }, cat);
    return span.xStuds >= target.xStuds && span.zStuds >= target.zStuds && span.yPlates >= target.yPlates;
  };
  for (let pass = 0; pass < 3 && cur.length > targetCount; pass++) {
    const order = cur.map((p, i) => ({ i, p, def: cat.parts?.[p.part] }))
      .sort((a, b) => ((a.def?.h ?? 3) - (b.def?.h ?? 3)) || (a.p.at[1] - b.p.at[1])
        || (a.p.at[2] - b.p.at[2]) || (a.p.at[0] - b.p.at[0]));
    let changed = false;
    for (const item of order) {
      if (cur.length <= targetCount) break;
      const next = cur.filter((_, i) => i !== item.i);
      if (!preservesSpan(next)) continue;
      const checked = audit(next, cat, name);
      if (checked.errors.length > 0 || checked.structural > 0 || checked.comps !== 1) continue;
      cur = normalizeIdsAndSteps(next);
      changed = true;
    }
    if (!changed) break;
  }
  return cur;
}

function partsWithinGridBounds(parts, cat, dims) {
  return parts.every((part) => {
    const def = cat.parts?.[part.part];
    if (!def) return false;
    let boxes;
    try { boxes = partBoxes(part, def); } catch { return false; }
    return Array.isArray(boxes) && boxes.every((box) => {
      const x0 = box.x0 ?? box[0];
      const x1 = box.x1 ?? box[1];
      const y0 = box.y0 ?? box[2];
      const y1 = box.y1 ?? box[3];
      const z0 = box.z0 ?? box[4];
      const z1 = box.z1 ?? box[5];
      const sideMounted = part.up && part.up !== '+y';
      return y0 >= -1e-6 && y1 <= dims.yPlates + 1e-6
        && (sideMounted || (x0 >= -1e-6 && x1 <= dims.xStuds + 1e-6 && z0 >= -1e-6 && z1 <= dims.zStuds + 1e-6));
    });
  });
}

function trimPlainToCap(parts, cat, name, targetCount, targetSpan) {
  let cur = parts.map((p) => ({ ...p, at: [...p.at] }));
  const required = new Set();
  const kindOf = (part) => cat.parts?.[part]?.kind;
  if (cur.some((p) => kindOf(p.part) === 'snot')) required.add('snot');
  if (cur.some((p) => ['wedge', 'slope', 'cslope'].includes(kindOf(p.part)))) required.add('shape');
  if (cur.some((p) => ['tile', 'jumper', 'clip'].includes(kindOf(p.part)))) required.add('surface');
  const groupOf = (part) => {
    const kind = kindOf(part);
    if (kind === 'snot') return 'snot';
    if (['wedge', 'slope', 'cslope'].includes(kind)) return 'shape';
    if (['tile', 'jumper', 'clip'].includes(kind)) return 'surface';
    return null;
  };
  const keepsRequiredFamily = (list) => {
    const counts = new Map();
    for (const p of list) {
      const group = groupOf(p.part);
      if (group) counts.set(group, (counts.get(group) || 0) + 1);
    }
    return [...required].every((group) => (counts.get(group) || 0) > 0);
  };
  const wasGrounded = computeModelSpan({ parts: cur }, cat).minY <= 0;
  const baselineTopple = audit(cur, cat, name).warnings.filter((w) => w.code === 'gravity-topple').length;
  while (cur.length > targetCount) {
    const parents = new Set(cur.flatMap((p) => [p.mount, p.snap?.on]));
    const order = cur.map((part, index) => ({ part, index }))
      .filter(({ part }) => !(part.up && part.up !== '+y') && !parents.has(part.id))
      .sort((a, b) => {
        const ak = cat.parts?.[a.part.part]?.kind || '';
        const bk = cat.parts?.[b.part.part]?.kind || '';
        return (ak === 'round' ? -1 : ak === 'brick' ? 0 : 1) - (bk === 'round' ? -1 : bk === 'brick' ? 0 : 1)
          || a.part.at[1] - b.part.at[1] || a.part.at[2] - b.part.at[2] || a.part.at[0] - b.part.at[0];
      });
    let changed = false;
    for (const { index } of order) {
      const next = cur.filter((_, i) => i !== index);
      if (!keepsRequiredFamily(next)) continue;
      const nextSpan = computeModelSpan({ parts: next }, cat);
      if (wasGrounded && !(nextSpan.minY <= 0)) continue;
      if (!evaluateScaleGate({ reconstructed: nextSpan, expected: targetSpan }).ok) continue;
      const state = audit(next, cat, name);
      const topple = state.warnings.filter((w) => w.code === 'gravity-topple').length;
      if (state.errors.length > 0 || state.structural > 0 || state.comps !== 1 || topple > baselineTopple) continue;
      cur = next;
      changed = true;
      break;
    }
    if (!changed) break;
  }
  return { parts: cur, state: audit(cur, cat, name) };
}

function promotePlainConnectorFamilies(parts, cat, index, name) {
  let cur = parts.map((p) => ({ ...p, at: [...p.at] }));
  const current = audit(cur, cat, name);
  if (current.errors.length > 0 || current.comps !== 1) return { parts: cur, state: current, changed: false };

  const orientationCandidates = (entry, targetW, targetD) => {
    const out = [];
    for (const rot of [0, 90, 180, 270]) {
      const w = rot % 180 === 0 ? entry.sx : entry.sz;
      const d = rot % 180 === 0 ? entry.sz : entry.sx;
      if (w === targetW && d === targetD) out.push(rot);
    }
    return out;
  };
  const connectorRank = (family, entry) => {
    const def = cat.parts?.[entry.id] || {};
    if (family === 'snot') {
      return [def.endClip === true ? 0 : 1, entry.capabilities?.sideFaces?.length || 0, String(entry.id)];
    }
    return [-(Array.isArray(def.clips) ? def.clips.length : 0), String(entry.id)];
  };
  const families = ['snot', 'clip'];
  let changed = false;
  for (const family of families) {
    let accepted = false;
    const entriesByH = new Map();
    for (const p of cur) {
      const def = cat.parts?.[p.part];
      if (!def || entriesByH.has(def.h ?? 3)) continue;
      entriesByH.set(def.h ?? 3, index.family(family, def.h ?? 3).slice()
        .sort((a, b) => {
          const ar = connectorRank(family, a);
          const br = connectorRank(family, b);
          for (let k = 0; k < ar.length; k++) {
            if (ar[k] !== br[k]) return typeof ar[k] === 'string' ? ar[k].localeCompare(br[k]) : ar[k] - br[k];
          }
          return 0;
        }));
    }
    const sourceOrder = cur.map((source, i) => ({ source, i })).sort((a, b) => {
      if (family === 'clip') {
        return (b.source.at[1] - a.source.at[1]) || (a.source.at[2] - b.source.at[2]) || (a.source.at[0] - b.source.at[0]);
      }
      return a.i - b.i;
    });
    for (const item of sourceOrder) {
      if (accepted) break;
      const i = item.i;
      const source = cur[i];
      const sourceDef = cat.parts?.[source.part];
      if (!sourceDef || source.snap || source.mount) continue;
      if (source.up && source.up !== '+y') continue;
      const snappedChildren = cur.map((p, index) => ({ p, index })).filter(({ p }) => p.snap?.on === source.id);
      const sourceConnectors = snappedChildren.length ? partConnectors(source, sourceDef) : null;
      if (family === 'clip' && (sourceDef.h ?? 3) !== 1) continue;
      const rot = (((Math.round((source.rot || 0) / 90) * 90) % 360) + 360) % 360;
      const sourceW = rot % 180 === 0 ? sourceDef.size?.[0] : sourceDef.size?.[1];
      const sourceD = rot % 180 === 0 ? sourceDef.size?.[1] : sourceDef.size?.[0];
      if (!(sourceW > 0 && sourceD > 0)) continue;
      const entries = entriesByH.get(sourceDef.h ?? 3) || [];
      for (const entry of entries) {
        const entryDef = cat.parts?.[entry.id];
        if (family === 'clip' && (!Array.isArray(entryDef?.clips) || entryDef.clips.length < 2)) continue;
        if (entry.id === source.part) continue;
        for (const nextRot of orientationCandidates(entry, sourceW, sourceD)) {
          const replacement = { ...source, part: entry.id, rot: nextRot };
          const next = cur.slice();
          next[i] = replacement;
          if (sourceConnectors) {
            const connectors = partConnectors(replacement, entryDef);
            let preservesSnaps = true;
            for (const { p, index } of snappedChildren) {
              const side = p.snap.under ? 'receptors' : 'studs';
              const original = sourceConnectors[side][p.snap.stud ?? 0];
              const stud = original ? connectors[side].findIndex((c) => c.kind === original.kind
                && c.dir === original.dir && c.axis === original.axis
                && (p.snap.along === undefined || c.span === original.span)
                && c.pos.every((value, axis) => Math.abs(value - original.pos[axis]) <= 1e-6)) : -1;
              if (stud < 0) {
                preservesSnaps = false;
                break;
              }
              // The replacement can expose the same connector at a different index.
              next[index] = { ...p, snap: { ...p.snap, stud } };
            }
            if (!preservesSnaps) continue;
          }
          const state = audit(next, cat, name);
          if (state.errors.length > 0 || state.structural > 0 || state.comps !== 1) continue;
          cur = next;
          changed = true;
          accepted = true;
          break;
        }
        if (accepted) break;
      }
    }
  }
  return { parts: cur, state: audit(cur, cat, name), changed };
}

/**
 * 单档（给定剥壳厚度）的完整拟合。
 *
 * `opts.observationPriors`（`observation-priors.js` 的编译产物）是**纯软先验**：
 *   · `cavityBoxes` → `carveShell({ cavities })` + 针孔填充之后再补一次 `carveCavities`
 *     （`fillPinholes` 会把「水平四邻全占」的 1 格空洞填回去，那正好覆盖 1 格宽的显式空腔）；
 *   · `surfaceHints` → `classifySurfaceCells({ hints })`，顺带把 `tile` / `round` 家族
 *     的 `tileHint` / `roundTips` 打开（否则平顶永远是 box，圆柱永远不出）；
 *   · `preferredFamilies` / `inventoryHints` → 只影响**候选家族与规范件挑选**，不是 BOM 硬过滤；
 *   · `snotHints` → 只给 SNOT 通道的「意图上限 / 层级」，坐标仍由 builder 的扣合原语求解。
 * 没有任何 `observations` 时，`priors` 五个数组全空，这条通道逐位不影响既有结果。
 */
function fitOnce(voxelGrid, opts, cfg, shared) {
  const shellThickness = cfg.thickness;
  const localOpts = {
    ...opts,
    ...(cfg.detectTransitions !== undefined ? { detectTransitions: cfg.detectTransitions } : {}),
    ...(cfg.areaWeight !== undefined ? { areaWeight: cfg.areaWeight } : {}),
    ...(cfg.fillPinholes !== undefined ? { fillPinholes: cfg.fillPinholes } : {}),
    ...(cfg.splitThinRuns !== undefined ? { splitThinRuns: cfg.splitThinRuns } : {}),
  };
  const X = voxelGrid.xStuds;
  const Y = voxelGrid.yPlates;
  const Z = voxelGrid.zStuds;
  const {
    cat, name, defaultColor, partStatus, surfaceWeight, index, bomInitial, priors,
  } = shared;
  const cavityBoxes = Array.isArray(priors?.cavityBoxes) ? priors.cavityBoxes : [];
  const surfaceHints = Array.isArray(priors?.surfaceHints) ? priors.surfaceHints : [];
  const hintKinds = new Set(surfaceHints.map((h) => h.kind));
  const priorTile = hintKinds.has('tile');
  const priorRound = hintKinds.has('round');

  const fillBefore = bboxFillRatio(voxelGrid);
  const minFillToCarve = Number.isFinite(Number(localOpts.minFillToCarve)) ? Number(localOpts.minFillToCarve) : 0.5;
  // 显式 `cavities` 是**断言**，不是启发式剥壳：即使模型本来就低于剥壳阈值
  // （mecha 实测 fill 0.31 < 0.5），观察点名的门洞 / 内腔也必须真的被挖掉。
  // 否则一份正确的 observations 会静默不生效——那比不接先验更糟。
  const shouldCarve = localOpts.hollow !== false && shellThickness > 0 && fillBefore >= minFillToCarve;
  // 剥壳会削掉双坡屋顶的内侧支撑行（详见下方 opt-in 分支）。这份「未剥壳的原始表面分类」
  // 只在 `preserveRoofSlopes` 打开时才算：默认路径不多跑一次全网格分类，逐位与旧行为一致。
  const observedRoof = shouldCarve && localOpts.useSlopes !== false && localOpts.preserveRoofSlopes === true
    && voxelGrid.carveAudit?.carveFidelity === 'sharp'
    && (!bomInitial || [...bomInitial.keys()].some((id) => index.get(id)?.kind === 'slope'))
    ? classifySurfaceCells(voxelGrid)
    : null;
  const roofCourseStarts = observedRoof ? findRoofCourses(observedRoof) : [];
  const roofEavePlates = roofCourseStarts.length ? findPlateLayers(voxelGrid)
    .filter(({ reason }) => reason === 'interior-flange' || reason === 'taper-base').map(({ y }) => y) : [];
  const shellRaw = shouldCarve
    ? carveShell(voxelGrid, {
      thickness: shellThickness,
      keepBottomPlates: localOpts.keepBottomPlates ?? 0,
      keepLargestComponent: true,
      bridgeDiagonals: localOpts.bridgeDiagonals !== false,
      ...(cavityBoxes.length ? { cavities: cavityBoxes } : {}),
    })
    : (cavityBoxes.length
      ? (() => {
        // 字段名对齐 `carveShell` 的返回口径：`stats.partAccurate.observationPriors.cavityVoxels`
        // 统一读 `shell.cavityVoxels`，否则「剥壳阈值以下」这条分支会如实挖了却报 0。
        const carved = carveCavities(voxelGrid, cavityBoxes, { keepBottomPlates: localOpts.keepBottomPlates ?? 0 });
        return {
          grid: carved.grid,
          removedVoxels: carved.removedVoxels,
          cavityVoxels: carved.removedVoxels,
          cavities: carved.cavities,
          rejectedCavities: carved.rejectedCavities || [],
          cavityRejected: carved.cavityRejected === true,
          alreadyHollow: true,
          shellThickness: 0,
          before: voxelGrid.count(),
          after: carved.grid.count(),
        };
      })()
      : { grid: voxelGrid, removedVoxels: 0, alreadyHollow: true, shellThickness: 0, before: voxelGrid.count(), after: voxelGrid.count(), rejectedCavities: [], cavityRejected: false });
  // Keep the backing row needed for the studs of a slope. Infer course starts
  // from the original roof profile so retained interior voxels cannot shift them.
  // This remains opt-in while the photo-derived connection tradeoff is unresolved.
  let shell = shellRaw;
  if (observedRoof?.roofBackingCells.size && shellRaw.removedVoxels > 0) {
    shell = carveShell(voxelGrid, {
      thickness: shellThickness,
      keepBottomPlates: localOpts.keepBottomPlates ?? 0,
      keepLargestComponent: true,
      bridgeDiagonals: localOpts.bridgeDiagonals !== false,
      preserveCells: observedRoof.roofBackingCells,
      ...(cavityBoxes.length ? { cavities: cavityBoxes } : {}),
    });
  }
  // 体素级双边正则化（Phase 7 包 A）：只修补**壳层**上的 1 格雕刻抖动。
  // 为什么不放在剥壳之前：实测三个冻结基准的**原始**雕刻体（未剥壳）本就高度双边对称
  // （`xMirrorIoU` 0.66–1.00），退化恰恰发生在剥壳之后（逐层均值 0.54 → 0.44–0.53）。
  // 在原始体上补镜像会让剥壳重新吃掉补出来的格（lantern 补 718 格后剥壳再挖 1480 格，
  // 结果逐字回到未补版本），在壳层上补才有意义。
  const regularized = regularizeVoxelSymmetry(shell.grid, {
    symmetryRegularize: localOpts.symmetryRegularize !== false,
    symmetryThreshold: localOpts.symmetryRegularizeThreshold,
    cavities: cavityBoxes,
    // 未剥壳的原始雕刻体：正则化只允许「补回雕刻削掉的格」，绝不允许发明原始体里
    // 没有的外表面几何（否则会把实拍里本不存在的凸起补出来）。
    hull: voxelGrid,
  });
  // 填平壳层内 1 格噪点针孔（默认开）：避免被四邻包住的 1 格空洞把相邻砖切碎。
  const pinholes = cfg.fillPinholes === false || localOpts.fillPinholes === false
    ? { grid: regularized.grid, filled: 0 }
    : fillPinholes(regularized.grid, { maxIterations: localOpts.pinholeIterations });
  const regularization = {
    changed: regularized.changed,
    added: regularized.added,
    removed: regularized.removed,
    axes: regularized.axes,
    axisStats: regularized.axisStats,
    before: regularized.before,
    after: regularized.after,
    bypassed: regularized.bypassed,
    rolledBack: regularized.rolledBack,
  };
  // 显式空腔必须赢过针孔填充：1 格宽的门缝 / 竖格窗正好满足 `fillPinholes` 的判据。
  const cavityAfterPinholes = cavityBoxes.length
    ? carveCavities(pinholes.grid, cavityBoxes, { keepBottomPlates: localOpts.keepBottomPlates ?? 0 })
    : { grid: pinholes.grid, removedVoxels: 0, cavities: [] };
  const grid = cavityAfterPinholes.grid;
  const gridSymmetry = detectGridSymmetry(grid);
  // 空腔被拒收的完整账目（两处减法合并去重），供 `fitPartsAccurate` 判定「要不要丢弃这批 cavity」。
  const cavityRejections = mergeCavityRejections(shell.cavities, cavityAfterPinholes.cavities);

  const phaseInfo = estimatePhase(grid, {
    bom: bomInitial,
    catalogIndex: index,
    thicknessMode: localOpts.thicknessMode,
  });
  // BOM 模式：课程粒度跟着库存走——库存里板件体量占比高（≥40%）才把「足迹突变层」
  // 当板层，否则那些层根本无件可铺（实测 cottage BOM 板件只占 16%，开启后只铺出 4 件）。
  let bomPlateShare = null;
  if (bomInitial) {
    let plateVol = 0, totalVol = 0;
    for (const [id, qty] of bomInitial.entries()) {
      const e = index.get(id);
      if (!e || !(qty > 0)) continue;
      const vol = qty * e.area * e.h;
      totalVol += vol;
      if (e.h === 1) plateVol += vol;
    }
    bomPlateShare = totalVol > 0 ? plateVol / totalVol : 0;
  }
  const detectTransitions = localOpts.detectTransitions !== undefined
    ? localOpts.detectTransitions
    : (bomPlateShare == null ? true : bomPlateShare >= 0.4);
  // A narrow bilateral flare in a sharp sparse hull can be wider than the
  // studs beneath it because it was built on its side. Keep individual plates
  // available in that band so a nominal brick course cannot swallow the wings.
  const inferredPlateLayers = !bomInitial && !localOpts.forcePlateLayers && !priors
    && localOpts.inferLateralPlateLayers === true && fillBefore < 0.45
    && voxelGrid.carveAudit?.carveFidelity === 'sharp'
    ? findLateralPlateLayers(voxelGrid)
    : [];
  const seg = segmentCourses(grid, {
    bom: bomInitial,
    catalogIndex: index,
    forcePlateLayers: localOpts.forcePlateLayers ?? inferredPlateLayers,
    detectTransitions,
    transitionJaccard: localOpts.transitionJaccard,
    coalesceJitter: shell.removedVoxels > 0 && fillBefore >= 0.45,
    // 相位：把砖课程边界对齐到 `y ≡ phase (mod 3)`（实测真值灯笼 72/88、cottage 60/77 落在 y%3==1）。
    phase: localOpts.phase ?? phaseInfo.phase,
    preferStructuralHeights: localOpts.preferStructuralHeights === true,
    courseHeights: localOpts.courseHeights,
    roofCourseStarts,
    roofEavePlates,
    ...(localOpts.splitThinRuns !== undefined ? { splitThinRuns: localOpts.splitThinRuns } : {}),
  });
  const roofStarts = new Set(seg.courses.filter(({ reason }) => reason === 'roof-terrace').map(({ y }) => y));

  // 隔离细柱（按片分段，见 `detectIsolatedColumns`）：BOM 模式也开——库存里有没有圆柱是
  // 候选过滤的事，不该拿它当「这根柱子存不存在」的判据（旧实现只在无 BOM 时判，BOM 下
  // 圆柱全靠 `surfaceKindAt === 'round'` 偶然命中，28 颗 `3062b` 被撒在墙里补缝）。
  // 它同时是课程精化的**塔架证据**，所以必须先于 `refineCourses` 算好。
  const isolated = localOpts.detectPillars === false
    ? { cells: new Set(), cellArea: new Map(), runs: [] }
    : detectIsolatedColumns(grid, {
      minRun: localOpts.pillarMinRun,
      maxArea: localOpts.pillarMaxArea,
      recoverJitter: voxelGrid.carveAudit?.carveFidelity === 'sharp',
    });

  // 课程精化：把「夹在两段砖课程之间的 3 个 1 片课程」合并回 3 片砖课程（详见 `refineCourses`）。
  // 这条不做会让整根立柱的相位后退 1 格、Connection F1 归零；显式 `refineCourses: false` 可关闭。
  // `feasible` 是 BOM 侧的否决权：库存里 3 片砖的**可铺面积**不够撑起这门课程时，
  // 合并只会把三层薄板压成一个铺不出来的空洞（实测 mecha 的稀疏夹板行）。
  const brickStockArea = (() => {
    if (!bomInitial) return Infinity;
    let area = 0;
    for (const [id, qty] of bomInitial.entries()) {
      if (!(qty > 0)) continue;
      const e = index.get(id);
      if (e && e.h === 3) area += qty * e.area;
    }
    return area;
  })();
  const refineFeasible = (y, h) => {
    if (!bomInitial) return true;
    const cells = courseMask(grid, y, h).count;
    return brickStockArea >= cells;
  };
  const refined = localOpts.refineCourses === false
    ? { courses: seg.courses }
    : {
      courses: refineCourses(seg, grid, {
        phase: localOpts.phase ?? phaseInfo.phase,
        minDensity: localOpts.refineCourseMinDensity,
        minThickness: localOpts.refineCourseMinThickness,
        minPillars: localOpts.refineCourseMinPillars,
        minPillarRun: localOpts.refineCourseMinPillarRun,
        maxNarrowRatio: localOpts.refineCourseMaxNarrowRatio,
        feasible: refineFeasible,
        pillarRuns: isolated.runs,
      }),
    };
  if (refined.courses !== seg.courses) {
    seg.courses = refined.courses;
  }

  const connectorInference = !bomInitial && fillBefore < 0.45;
  // 调用方已提供显式表面形态先验（如 round/plate/slope/arch）且未声明侧装/连接件家族时，
  // 不再用低填充率盲猜去强插机翼/夹板/SNOT 连接件家族，以免覆盖显式观测并引入幻觉异形件。
  const connectorFamilySet = new Set(['snot', 'wedge', 'clip', 'barplate', 'jumper']);
  const priorsSuppressConnectorFamilies = Boolean(
    priors
    && Array.isArray(priors.surfaceHints) && priors.surfaceHints.length > 0
    && (!Array.isArray(priors.snotHints) || priors.snotHints.length === 0)
    && !(Array.isArray(priors.preferredFamilies) && priors.preferredFamilies.some((f) => connectorFamilySet.has(f?.family ?? f?.kind ?? f))),
  );
  const allowConnectorFamilies = localOpts.allowConnectorFamilies !== false && !priorsSuppressConnectorFamilies;
  const specialGroupTotals = new Map();
  const specialGroupMaxTotal = Math.max(2, Math.ceil(seg.courses.length * 0.22));
  const chiralTotals = new Map();

  const bomHasTile = bomInitial ? [...bomInitial.keys()].some((id) => index.get(id)?.kind === 'tile') : false;
  const bomHasRound = bomInitial ? [...bomInitial.keys()].some((id) => index.get(id)?.kind === 'round') : false;
  const surfaceOptions = {
    roundTips: localOpts.roundTips === true || bomHasRound || priorRound,
    roundColumns: !bomInitial && localOpts.roundColumns !== false,
    tileHint: localOpts.tileHint === true || bomHasTile || priorTile,
    // 显式 `surfaceHints`（调用方手写）与编译后的 `observation-priors.surfaceHints` 都吃；
    // 后者在前（权重高），重叠时由分类器按 confidence 裁决。
    hints: [...surfaceHints, ...(Array.isArray(localOpts.surfaceHints) ? localOpts.surfaceHints : [])],
  };
  const surface = classifySurfaceCells(grid, surfaceOptions);
  // 局部答案只用于选件。保留无提示的几何分类做跨层、立柱和斜面判定，
  // 避免单层薄板提示覆盖整根柱子的几何证据。命中统计来自同一个分类器。
  const localSurface = shared.localSurfaceHints
    ? classifySurfaceCells(grid, { ...surfaceOptions, hints: shared.localSurfaceHints }) : null;
  const localCells = localSurface?.cells.filter(({ x, y, z, kind }) => surface.columns.get(`${x},${y},${z}`) !== kind);

  const bomBudget = bomInitial ? new Map(bomInitial) : null;
  const parts = [];
  const courses = [];
  let partSeq = 0;
  let prevSeams = null;
  let prevPrevSeams = null;
  let support = null;
  let courseIdx = 0;
  /** 跨两层的砖缝权重：只在上层出现过 → 1；连续两层都出现 → 2（加重，避免拼出 ≥6 片通缝）。 */
  const weightedSeams = (cur, older) => {
    if (!cur) return null;
    const w = (set, old) => {
      const m = new Map();
      for (const k of set) m.set(k, old?.has(k) ? 2 : 1);
      return m;
    };
    return { xSeams: w(cur.xSeams, older?.xSeams), zSeams: w(cur.zSeams, older?.zSeams) };
  };

  const courseMasks = seg.courses.map((c) => courseMask(grid, c.y, c.h));
  const remainingNeedByH = { 1: [], 2: [], 3: [], 5: [] };
  const remainingNeed = [];
  let acc = 0;
  const accByH = { 1: 0, 2: 0, 3: 0, 5: 0 };
  for (let i = courseMasks.length - 1; i >= 0; i--) {
    const cnt = courseMasks[i].count;
    const h = seg.courses[i].h;
    acc += cnt * h;
    if (accByH[h] === undefined) accByH[h] = 0;
    accByH[h] += cnt;
    remainingNeed[i] = acc;
    for (const key of Object.keys(remainingNeedByH)) remainingNeedByH[key][i] = accByH[key] || 0;
  }

  const candidatesFor = (family, h, { allowProtrusions = false } = {}) => {
    let entries;
    if (bomBudget) {
      entries = bomFamilyCandidates(index, bomBudget, family, h);
    } else {
      entries = index.canonicalFamily(family, h, { preferredOnly: true });
    }
    const plainConnectorEntries = [];
    if (!bomBudget && connectorInference && allowConnectorFamilies) {
      for (const kind of PLAIN_CONNECTOR_FAMILIES) {
        if ((h !== 1 && ['wedge', 'tile', 'jumper', 'barplate', 'clip'].includes(kind))
          || (h === 1 && ['snot', 'slope', 'cslope'].includes(kind))) continue;
        const familyEntries = index.canonicalFamily(kind, h, { preferredOnly: true }).filter((entry) => {
          // 楔形件实为缺角多边形：无 BOM 时限制为中小尺寸（≤4×2），避免 3×6 等巨型机翼斜削矩形主干破坏正交对称轮廓。
          if (kind === 'wedge') return Math.max(entry.sx, entry.sz) <= 4 && Math.min(entry.sx, entry.sz) <= 2;
          // 光面瓦顶部无凸点：无 BOM 时限制为中小装饰瓦（≤2×2），避免 2×6 大瓦封死大面积顶凸点。
          if (kind === 'tile') return Math.max(entry.sx, entry.sz) <= 2 && Math.min(entry.sx, entry.sz) <= 2;
          return true;
        });
        plainConnectorEntries.push(...familyEntries);
        // 楔形/手性件的另一侧来自目录 chiralPair 字段，不按模型名挑选。
        for (const entry of familyEntries) {
          const pair = entry.capabilities?.chiralPair ? index.get(entry.capabilities.chiralPair) : null;
          if (pair && pair.kind === kind && pair.h === h) {
            if (kind === 'wedge' && !(Math.max(pair.sx, pair.sz) <= 4 && Math.min(pair.sx, pair.sz) <= 2)) continue;
            plainConnectorEntries.push(pair);
          }
        }
      }
    }
    // ── observations v2 软先验（仅无 BOM 分支）：把观察点名的家族 / 件号拉进候选表 ──────
    // 这**不是** BOM 硬过滤：先验件号只是「优先选它」，选不上照常铺别的件。
    // 没有 priors 时 `priorEntries` 恒为空，下面这段逐位不影响既有结果。
    let priorEntries = [];
    if (!bomBudget && priors) {
      const wantKinds = new Set();
      for (const f of (priors.preferredFamilies || [])) if (f.h == null || f.h === h) wantKinds.add(f.family);
      for (const kind of wantKinds) {
        if (kind === family || kind === 'brick' || kind === 'plate') continue;
        if (kind === 'round') continue;                          // 圆砖已经在默认候选里
        if (kind === 'slope' && h !== 3) continue;
        if (kind === 'tile' && h !== 1) continue;
        for (const e of index.canonicalFamily(kind, h, { preferredOnly: true })) {
          if (e.sx > (localOpts.plainMaxDim ?? PLAIN_MAX_DIM) || e.sz > (localOpts.plainMaxDim ?? PLAIN_MAX_DIM)) continue;
          priorEntries.push(e);
        }
      }
      for (const hint of (priors.inventoryHints || [])) {
        const e = index.get(hint.part);
        if (!e || e.h !== h) continue;
        if (e.sx > (localOpts.plainMaxDim ?? PLAIN_MAX_DIM) || e.sz > (localOpts.plainMaxDim ?? PLAIN_MAX_DIM)) continue;
        priorEntries.push(e);
      }
    }
    const priorIds = new Set(priorEntries.map((e) => e.id));
    let candidates = bomBudget
      ? expandCandidates(entries)
      : expandCandidates([
        ...entries,
        ...plainConnectorEntries,
        // 独立立柱（表面分类判成 round）用圆砖：无 BOM 时也允许，且只会在被判成 round 的格子上被选中。
        ...(localOpts.roundPillars === false ? [] : index.canonicalFamily('round', h, { preferredOnly: true })),
        // 斜坡屋顶/收窄外沿（h=3）：仅当斜坡无凸点低侧上方确为空且高侧上方有料时才允许放置（slopeOk 强约束）。
        ...(h === 3 && localOpts.useSlopes !== false
          ? index.canonicalFamily('slope', 3, { preferredOnly: true }).filter((e) => e.id === '3037' || e.id === '3039' || e.id === '3040b')
          : []),
        // 对称双坡汇聚屋脊（h=3）：仅当 surface-classifier 检出屋脊证据时纳入无 BOM 候选（受 ridgeOk 强约束）。
        ...(h === 3 && localOpts.useSlopes !== false && Array.isArray(surface.ridges) && surface.ridges.length > 0
          ? index.canonicalFamily('ridge', 3, { preferredOnly: true })
          : []),
        ...priorEntries,
      ], {
        maxDim: family === 'plate' ? (localOpts.plainPlateMaxDim ?? PLAIN_PLATE_MAX_DIM) : (localOpts.plainMaxDim ?? PLAIN_MAX_DIM),
        maxArea: localOpts.plainMaxArea ?? PLAIN_MAX_AREA,
      });
    if (!bomBudget && priorIds.size) {
      // 观察点名的件号给一个**软**加分（低于错缝 100 分，高于面积权重），
      // 保证「先验命中的件优先，但绝不会为了它拼出一条通缝」。
      candidates = candidates.map((c) => (priorIds.has(c.part) ? { ...c, priorBonus: PRIOR_PART_BONUS } : c));
    }
    if (bomBudget) {
      // BOM 里的特殊家族也允许参与铺砌：圆砖/瓦（h 匹配）、以及 h=3 的斜坡与屋脊。
      // 少了它们，BOM 模式会在库存耗尽后整层铺不出来（实测 cottage 第 7 层之后全空）。
      const extra = [];
      for (const kind of ['round', 'tile', 'jumper', 'wedge', 'snot']) extra.push(...bomFamilyCandidates(index, bomBudget, kind, h));
      if (h === 3) { extra.push(...bomFamilyCandidates(index, bomBudget, 'slope', 3)); extra.push(...bomFamilyCandidates(index, bomBudget, 'ridge', 3)); }
      const extraCands = expandCandidates(extra).filter((cand) => {
        const def = cat.parts[cand.part];
        if (!def) return false;
        if (!def.__id) def.__id = cand.part;
        return isGridSafePart(def, cand.rot);
      });
      if (allowProtrusions && h === 1) {
        const protExtra = [
          ...bomFamilyCandidates(index, bomBudget, 'barplate', 1),
          ...bomFamilyCandidates(index, bomBudget, 'clip', 1),
        ];
        if (protExtra.length) extraCands.push(...expandCandidates(protExtra));
      }
      if (extraCands.length) candidates = [...extraCands, ...candidates];
      candidates.sort((a, b) => (b.area - a.area) || String(a.part).localeCompare(String(b.part)));
    }
    return candidates;
  };

  const slopeProfileAt = (cand, x, y, z, h) => {
    const profile = topStudProfile(cat, cand.part, cand.rot);
    if (!profile?.partialStuds) return null;
    if (h === 3 && roofStarts.has(y) && profile.studlessCells.some(([dx, dz]) => (
      observedRoof.roofSlopeCells.get(`${x + dx},${y},${z + dz}`) !== cand.rot
    ))) return null;
    return profile;
  };
  const runSingleLayer = (y, h, kind, cmRows, cmCount, pattern, quota) => {
    const family = kind === 'plate' ? 'plate' : 'brick';
    const candidates = candidatesFor(family, h);
    if (candidates.length === 0) return null;
    const makeSlopeCallbacks = (layerY, layerH, isBom) => ({
      slopeOk: (cand, x, z) => {
        const prof = slopeProfileAt(cand, x, layerY, z, layerH);
        if (!prof) return false;
        // 1) 斜面无凸点低侧：上方不能有被压住的占据体素（否则下一层悬空或穿进斜面）
        for (const [dx, dz] of prof.studlessCells) {
          for (let py = layerY + layerH; py < Math.min(Y, layerY + layerH + 3); py++) {
            if (occ(grid, x + dx, py, z + dz)) return false;
          }
        }
        // 2) 高侧顶凸点排：无 BOM 时必须全部高侧格上方有料且低侧至少有一格被表面分类判为 slope/step
        //    （确认这确实是收窄斜面，而非空心笼拐角误放斜坡破坏上层错缝支撑）；
        //    BOM 模式下也优先放收窄面，但顶层外露也允许消耗库存斜坡。
        if (!isBom) {
          for (const [dx, dz] of prof.studCells) {
            if (!occ(grid, x + dx, layerY + layerH, z + dz)) return false;
          }
          let slopeSurface = false;
          for (const [dx, dz] of prof.studlessCells) {
            const sk = surface.columns.get(`${x + dx},${layerY},${z + dz}`);
            if (sk === 'slope' || sk === 'step') { slopeSurface = true; break; }
          }
          if (!slopeSurface) return false;
        }
        return true;
      },
      slopeFitScore: (cand, x, z) => {
        const prof = topStudProfile(cat, cand.part, cand.rot);
        if (!prof || !prof.partialStuds) return 0;
        let highAbove = 0;
        for (const [dx, dz] of prof.studCells) {
          if (occ(grid, x + dx, layerY + layerH, z + dz)) highAbove++;
        }
        // 高侧凸点越完整承托上层、斜坡面积越大，越优先替换普通直砖
        return highAbove > 0 ? 180 + highAbove * 25 : (isBom ? 40 : 0);
      },
      ...(() => {
        // 仅当本层屋脊上方完全为空（最高屋顶脊）且沿脊轴连续至少 4 格时才视为真实屋脊带，
        // 避免粗糙照片体素的 1–2 格孤立噪点误触屋脊加分。
        const layerRidges = (surface.ridges || []).filter((r) => r.y >= layerY && r.y < layerY + layerH);
        if (layerRidges.length < 4) return { ridgeOk: () => isBom, ridgeFitScore: () => 0 };
        const byBand = new Map();
        for (const r of layerRidges) {
          const bKey = r.axis === 'x' ? `x:${r.z}:${r.width}` : `z:${r.x}:${r.width}`;
          if (!byBand.has(bKey)) byBand.set(bKey, []);
          byBand.get(bKey).push(r);
        }
        const validRidges = [];
        for (const arr of byBand.values()) {
          if (arr.length < 4) continue;
          const topClear = arr.every((r) => {
            for (let k = 0; k < r.width; k++) {
              const rx = r.axis === 'z' ? r.x + k : r.x;
              const rz = r.axis === 'x' ? r.z + k : r.z;
              if (occ(grid, rx, layerY + layerH, rz)) return false;
            }
            return true;
          });
          if (topClear) validRidges.push(...arr);
        }
        if (validRidges.length < 4) return { ridgeOk: () => isBom, ridgeFitScore: () => 0 };
        const ridgeCellAxis = new Map();
        const ridgeCellWidth = new Map();
        const ridgeBandMin = new Map();
        for (const r of validRidges) {
          const coord = r.axis === 'x' ? r.x : r.z;
          const bKey = r.axis === 'x' ? `x:${r.z}:${r.width}` : `z:${r.x}:${r.width}`;
          ridgeBandMin.set(bKey, Math.min(ridgeBandMin.get(bKey) ?? Infinity, coord));
          for (let k = 0; k < r.width; k++) {
            const rx = r.axis === 'z' ? r.x + k : r.x;
            const rz = r.axis === 'x' ? r.z + k : r.z;
            const key = `${rx},${rz}`;
            ridgeCellAxis.set(key, { axis: r.axis, bKey });
            ridgeCellWidth.set(key, r.width);
          }
        }
        const matchesRidge = (cand, x, z) => {
          let meta = null;
          let width = null;
          for (let dz = 0; dz < cand.d; dz++) {
            for (let dx = 0; dx < cand.w; dx++) {
              const key = `${x + dx},${z + dz}`;
              const m = ridgeCellAxis.get(key);
              const w = ridgeCellWidth.get(key);
              if (!m) return null;
              if (meta && meta.bKey !== m.bKey) return null;
              if (width && width !== w) return null;
              meta = m;
              width = w;
            }
          }
          if (!meta) return null;
          const okShape = meta.axis === 'x' ? (cand.d === width && cand.w >= cand.d) : (cand.w === width && cand.d >= cand.w);
          return okShape ? { axis: meta.axis, bKey: meta.bKey } : null;
        };
        return {
          ridgeOk: (cand, x, z) => (isBom ? true : Boolean(matchesRidge(cand, x, z))),
          ridgeFitScore: (cand, x, z) => {
            if (isBom) return 0;
            const m = matchesRidge(cand, x, z);
            if (!m) return 0;
            // 沿屋脊端头整倍对齐（避免把 4 格屋脊摆到 8 格脊带正中间卡死两端）
            const start = m.axis === 'x' ? x : z;
            const len = m.axis === 'x' ? cand.w : cand.d;
            const bandStart = ridgeBandMin.get(m.bKey) ?? 0;
            const aligned = ((start - bandStart) % len) === 0;
            return 300 + (aligned ? 120 : 0);
          },
        };
      })(),
    });
    const makeSnotCallback = (layerY, layerH, refGrid = grid) => ({
      snotOk: (cand, x, z) => {
        const offsets = sideStudOutwardOffsets(cat, cand.part, cand.rot);
        if (!offsets) return false;
        // 侧凸点必须朝向体素外侧空域（禁止伸入相邻已占体素，确保零 stud-intrusion）
        for (const [dx, dz] of offsets) {
          for (let py = layerY; py < Math.min(Y, layerY + layerH); py++) {
            if (occ(refGrid, x + dx, py, z + dz)) return false;
          }
        }
        return true;
      },
      protrusionOk: (cand, x, z) => {
        const offsets = protrusionClearanceOffsets(cat, cand.part, cand.rot);
        if (!offsets) return false;
        for (const [dx, dy, dz] of offsets) {
          const py = layerY + dy;
          if (py < 0) return false;
          if (occ(voxelGrid, x + dx, py, z + dz)) return false;
        }
        return true;
      },
    });
    const makeConnectorCallbacks = (layerY, layerH) => {
      const active = connectorInference && layerY > 0;
      return {
        connectorFitScore: active ? (cand, x, z) => {
          if (cand.kind === 'snot') {
            const offsets = sideStudOutwardOffsets(cat, cand.part, cand.rot) || [];
            let boundary = 0;
            for (const [dx, dz] of offsets) {
              if (!occ(grid, x + dx, layerY, z + dz)) boundary++;
            }
            return boundary > 0 ? 90 + boundary * 12 : 0;
          }
          if (cand.kind === 'wedge' || cand.kind === 'slope' || cand.kind === 'cslope') {
            const edge = (x === 0 || z === 0 || x + cand.w === X || z + cand.d === Z) ? 1 : 0;
            // 手性对称成对平衡：具有目录 chiralPair 的零件优先选用本手性对中已放数量较少的一侧，避免单边堆砌。
            let chiralBonus = 0;
            const pairId = cat.parts?.[cand.part]?.chiralPair;
            if (pairId) {
              const mine = chiralTotals.get(cand.part) || 0;
              const theirs = chiralTotals.get(pairId) || 0;
              if (mine < theirs) chiralBonus = 30;
              else if (mine > theirs) chiralBonus = -30;
            }
            return (edge ? 72 : 0) + chiralBonus;
          }
          if (cand.kind === 'tile' || cand.kind === 'jumper' || cand.kind === 'clip' || cand.kind === 'barplate') {
            const aboveClear = layerY + layerH >= Y || !occ(grid, x, layerY + layerH, z);
            return aboveClear ? 84 : 0;
          }
          return 0;
        } : null,
        specialGroupFor: active ? (cand) => {
          if (cand.kind === 'snot') return 'snot';
          if (cand.kind === 'wedge' || cand.kind === 'slope' || cand.kind === 'cslope') return 'shape';
          if (cand.kind === 'tile' || cand.kind === 'jumper' || cand.kind === 'clip' || cand.kind === 'barplate') return 'surface-connector';
          return null;
        } : null,
        specialGroupBonus: active ? 110 : 0,
        specialGroupShare: active ? Number(localOpts.specialGroupShare ?? 0.08) : 1,
        specialGroupOverQuotaPenalty: active ? 400 : 0,
        specialGroupTotals: active ? specialGroupTotals : null,
        specialGroupMaxTotal: active ? specialGroupMaxTotal : Infinity,
        chiralTotals: active ? chiralTotals : null,
        chiralPairOf: active ? (id) => cat.parts?.[id]?.chiralPair || null : null,
      };
    };

    const lowerPlacements = parts.flatMap((part) => {
      const footprint = partFootprint(part, cat);
      if (!footprint || footprint.y1 !== y) return [];
      return [{ x: footprint.x0, z: footprint.z0, w: footprint.x1 - footprint.x0, d: footprint.z1 - footprint.z0, part: part.part }];
    });
    const layerSymmetry = detectLayerSymmetry(cmRows, X, Z);
    const courseSurface = localOpts.courseSurfaceAggregate === false
      ? {
        kindAt: { get: (x, z) => surface.columns.get(`${x},${y},${z}`) || null },
        pillarAt: new Map(),
        histogram: {},
      }
      : aggregateCourseSurface(surface, y, h, localOpts.coursePillars === false ? null : isolated);
    // 1 格宽小件预留：只在本课程确实有窄格、且库存里还有 1 格宽小件时启用
    // （无 BOM 时小件供应无限，预留恒开；BOM 时库存为 0 就自然失效，不会把整层拖住）。
    const narrow = narrowCells(cmRows, X, Z);
    const narrowRows = (() => {
      const rows = Array.from({ length: Z }, () => new Uint8Array(X));
      for (const [x, z] of narrow.cells) rows[z][x] = 1;
      return rows;
    })();
    // The roof backing consumes part of the shared BOM budget and can change
    // the wall tiling below it. Prefer footprints within a single observed
    // color region. This is a weak tie-break against seam and support evidence.
    const colorPenalty = bomBudget && roofStarts.size && voxelGrid.colors && localOpts.roofColorCoherence !== false
      ? (cand, x, z) => {
        const votes = new Map();
        let observed = 0;
        let majority = 0;
        for (let py = y; py < y + h; py++) for (let pz = z; pz < z + cand.d; pz++) for (let px = x; px < x + cand.w; px++) {
          if (!occ(voxelGrid, px, py, pz)) continue;
          const color = voxelGrid.colors[(py * Z + pz) * X + px];
          if (color < 0) continue;
          observed++;
          const count = (votes.get(color) || 0) + 1;
          votes.set(color, count);
          majority = Math.max(majority, count);
        }
        return 4 * (observed - majority) / h;
      }
      : null;
    const localFamilies = localCells?.length ? new Map() : null;
    for (const cell of localCells ?? []) {
      if (cell.y >= y && cell.y < y + h) localFamilies.set(`${cell.x},${cell.z}`, SURFACE_KIND_TO_FAMILY[cell.kind]);
    }
    const tiles = tileCourse(cmRows, X, Z, candidates, pattern, {
      colorPenalty,
      localFamilies,
      symmetry: layerSymmetry,
      symmetryPairing: localOpts.symmetryTiling !== false,
      catalogIndex: index,
      lowerPlacements,
      ...(prevSeams ? { avoidXSeams: weightedSeams(prevSeams, prevPrevSeams).xSeams, avoidZSeams: weightedSeams(prevSeams, prevPrevSeams).zSeams } : {}),
      ...(bomBudget ? {
        bomBudget,
        bomInitial,
      } : {}),
      ...(support ? { support } : {}),
      volumeQuota: quota,
      spreadOrder: Boolean(bomBudget),
      areaWeight: localOpts.areaWeight,
      // `surfaceKindAt` 必须按 `(x, z)` 两参调用（`tileCourse` 就是这么用的），
      // 直接 `.get.bind(map)` 会拿 `x` 当键、`z` 当默认值，一律查不到（实测 round 家族整批丢失）。
      surfaceKindAt: (x, z) => courseSurface.kindAt.get(`${x},${z}`) || null,
      pillarAt: courseSurface.pillarAt,
      pillarMinH: localOpts.pillarMinCourseH,
      courseH: h,
      surfaceBonus: localOpts.surfaceBonus,
      // 窄格预留只在 BOM 模式启用：无 BOM 时小件供应无限，大件盖住窄格之后仍可用 1×1 补缝，
      // 强行预留反而把密实课程拆碎（实测 cottage 无 BOM Part-only 从 0.56 掉到 0.37）。
      ...(bomBudget && narrow.count > 0 ? {
        narrowCells: narrowRows,
        narrowCount: narrow.count,
        narrowPenalty: localOpts.narrowReservePenalty,
      } : {}),
      ...makeSlopeCallbacks(y, h, Boolean(bomBudget)),
      ...makeSnotCallback(y, h),
      ...makeConnectorCallbacks(y, h),
      clearAbove: (x, z, w, d) => {
        for (let dz = 0; dz < d; dz++) for (let dx = 0; dx < w; dx++) {
          for (let py = y + h; py < Math.min(Y, y + h + 3); py++) {
            if (occ(grid, x + dx, py, z + dz)) return false;
          }
        }
        return true;
      },
    });
    const fallback = courseColor(grid, y, y + h, defaultColor, surfaceWeight, voxelGrid);
    for (const t of tiles.placements) {
      parts.push({
        id: `p${++partSeq}`,
        part: t.part,
        color: resolveColor(grid, t.x, y, y + h, t.z, t.w, t.d, fallback, surfaceWeight, voxelGrid),
        at: [t.x, y, t.z],
        rot: t.rot,
        step: courseIdx,
        status: partStatus,
      });
    }
    if (tiles.placements.length > 0) {
      prevPrevSeams = prevSeams;
      prevSeams = collectLayerSeams(tiles.placements, cmRows, X, Z);
      support = supportFromPlacements(tiles.placements, X, Z, cat);
    }
    courses.push({
      course: courseIdx,
      y,
      h,
      kind,
      pattern,
      symmetry: layerSymmetry,
      symmetryGroups: tiles.symmetryGroups || 0,
      symmetryPlacements: tiles.symmetryPlacements || 0,
      partCount: tiles.placements.length,
      cellCount: cmCount,
      uncovered: tiles.uncovered.length,
      // 未铺格坐标（诊断用）：`uncovered` 只是计数，看不出「哪一片塌了」。
      // GT-Voxel 消融里正是靠它定位「y=8 只铺 1 件 / 24 格」这类逐层塌陷。
      uncoveredCells: tiles.uncovered.map(([x, z]) => [x, z]),
      surfaceHistogram: courseSurface.histogram,
      pillarCells: courseSurface.pillarAt.size,
    });
    return tiles;
  };

  const stockAreaForH = (h) => {
    if (!bomBudget) return Infinity;
    let area = 0;
    for (const [id, qty] of bomBudget.entries()) {
      if (!(qty > 0)) continue;
      const e = index.get(id);
      if (e && e.h === h) area += qty * e.area;
    }
    return area;
  };

  for (let ci = 0; ci < seg.courses.length; ci++) {
    const c = seg.courses[ci];
    const cm = courseMasks[ci];
    if (cm.count === 0) { support = supportFromPlacements([], X, Z); prevSeams = null; prevPrevSeams = null; continue; }
    courseIdx++;
    const pattern = ((courseIdx % 2 === 0) !== (localOpts.flipPatterns === true)) ? 'B' : 'A';
    const family = c.kind === 'plate' ? 'plate' : 'brick';
    const candidates = candidatesFor(family, c.h);

    // BOM 模式按「同层高（h=1/h=3）剩余库存面积 × 本层面积占比」精确分配格数额度
    // （注意 tileCourse 里的 placedVolume 是格面积 w*d，不能直接拿体积 area*h 去比，否则砖层会超支 3 倍）。
    const calcQuota = (h, countHere) => {
      if (!bomBudget) return Infinity;
      const stockH = stockAreaForH(h);
      const needH = (h === 1 ? remainingNeedByH[1][ci] : remainingNeedByH[3][ci]) || countHere || 1;
      return Math.max(1, Math.round(stockH * countHere / needH));
    };

    // 先按规划层高尝试铺砌；若无可用候选或该层高剩件（如 tile/jumper/过宽 wedge）在本层一件都放不下，
    // 再触发 BOM 动态跨层高降级（支持 h=3 / h=5 / h=2 / h=1），防止 support 被清空导致上半部整段断层。
    const primaryRes = candidates.length > 0
      ? runSingleLayer(c.y, c.h, c.kind, cm.rows, cm.count, pattern, calcQuota(c.h, cm.count))
      : null;
    if (primaryRes && primaryRes.placements.length > 0) continue;

    if (bomBudget) {
      let recovered = false;
      // 1) h=1 完全无同高候选时先试 h=3 砖（保持既有板层对齐，避免有 tile/wedge 候选但被 clearAbove 挡住时把屋顶板层错位成砖层）
      if (!recovered && candidates.length === 0 && c.h === 1 && c.y + 3 <= Y && candidatesFor('brick', 3).length > 0) {
        const merged3 = courseMask(grid, c.y, 3);
        const r3 = merged3.count > 0 ? runSingleLayer(c.y, 3, 'brick', merged3.rows, merged3.count, pattern, calcQuota(3, merged3.count)) : null;
        if (r3 && r3.placements.length > 0) {
          while (ci + 1 < seg.courses.length && seg.courses[ci + 1].y < c.y + 3) ci++;
          recovered = true;
        }
      }
      // 2) 试 h=5 SNOT 砖（如 22885）：优先跨 5 片（若上方需对齐且有板则补 1 片凑满 6 片）
      if (!recovered && c.y + 5 <= Y && candidatesFor('brick', 5).length > 0) {
        const merged5 = courseMask(grid, c.y, 5);
        const r5 = merged5.count > 0 ? runSingleLayer(c.y, 5, 'brick', merged5.rows, merged5.count, pattern, Math.max(1, Math.round(stockAreaForH(5)))) : null;
        if (r5 && r5.placements.length > 0) {
          let coveredTo = c.y + 5;
          if (c.y + 6 <= Y && candidatesFor('plate', 1).length > 0) {
            const subTop = courseMask(grid, c.y + 5, 1);
            if (subTop.count > 0) {
              const remHere = Math.max(1, Y - (c.y + 5));
              const rTop = runSingleLayer(c.y + 5, 1, 'plate', subTop.rows, subTop.count, pattern === 'A' ? 'B' : 'A', Math.max(2, Math.round(stockAreaForH(1) / remHere)));
              if (rTop && rTop.placements.length > 0) coveredTo = c.y + 6;
            }
          }
          // 若 c.y+5 或 c.y+6 后紧接剩余空间（如 27..29 剩 2 片），允许继续用 h=2 登顶
          if (coveredTo + 2 <= Y && candidatesFor('brick', 2).length > 0) {
            const nextCourseY = seg.courses[ci + 1]?.y ?? Y;
            if (coveredTo < nextCourseY || coveredTo + 2 === Y) {
              const merged2 = courseMask(grid, coveredTo, 2);
              const r2 = merged2.count > 0 ? runSingleLayer(coveredTo, 2, 'brick', merged2.rows, merged2.count, pattern === 'A' ? 'B' : 'A', Math.max(1, Math.round(stockAreaForH(2)))) : null;
              if (r2 && r2.placements.length > 0) coveredTo += 2;
            }
          }
          while (ci + 1 < seg.courses.length && seg.courses[ci + 1].y < coveredTo) ci++;
          recovered = true;
        }
      }
      // 3) 试 h=2 SNOT 砖（如 99206）：跨 2 片（必要时再补 1 片凑满 3 片）
      if (!recovered && c.y + 2 <= Y && candidatesFor('brick', 2).length > 0) {
        const merged2 = courseMask(grid, c.y, 2);
        const r2 = merged2.count > 0 ? runSingleLayer(c.y, 2, 'brick', merged2.rows, merged2.count, pattern, Math.max(1, Math.round(stockAreaForH(2)))) : null;
        if (r2 && r2.placements.length > 0) {
          let coveredTo = c.y + 2;
          if (c.h === 3 && c.y + 3 <= Y && candidatesFor('plate', 1).length > 0) {
            const sub1 = courseMask(grid, c.y + 2, 1);
            if (sub1.count > 0) {
              const remHere = Math.max(1, Y - (c.y + 2));
              const r1 = runSingleLayer(c.y + 2, 1, 'plate', sub1.rows, sub1.count, pattern === 'A' ? 'B' : 'A', Math.max(2, Math.round(stockAreaForH(1) / remHere)));
              if (r1 && r1.placements.length > 0) coveredTo = c.y + 3;
            }
          }
          while (ci + 1 < seg.courses.length && seg.courses[ci + 1].y < coveredTo) ci++;
          recovered = true;
        }
      }
      // 4) h=3 无砖时拆成最多 3 层板继续往上长——按剩余到顶片数均摊板件额度
      if (!recovered && c.h === 3 && candidatesFor('plate', 1).length > 0) {
        let anyPlaced = false;
        const remPlatesToTop = Math.max(1, Y - c.y);
        for (let dy = 0; dy < 3 && c.y + dy < Y; dy++) {
          const sub = courseMask(grid, c.y + dy, 1);
          if (sub.count === 0) break;
          const remHere = Math.max(1, remPlatesToTop - dy);
          const q = Math.max(2, Math.round(stockAreaForH(1) / remHere));
          const subRes = runSingleLayer(c.y + dy, 1, 'plate', sub.rows, sub.count, (dy % 2 === 0 ? pattern : (pattern === 'A' ? 'B' : 'A')), q);
          if (!subRes || subRes.placements.length === 0) break;
          anyPlaced = true;
        }
        if (anyPlaced) recovered = true;
      }
      if (recovered) continue;
    }

    support = supportFromPlacements([], X, Z);
    prevSeams = null;
    prevPrevSeams = null;
  }

  // ── 补铺（BOM 模式）：库存还有富余时再走多轮，先按原层高补满、再用剩余 h=1 板件填补空位 ──
  // 严格透传 `bomBudget`（零超用、零越界），同时允许剩余的 h=1 板/圆板/瓦在有支撑的空位逐片叠加，
  // 让 BOM 守恒率在不破坏 spanOk 与零穿模的前提下尽可能接近真实库存。
  if (bomBudget) {
    const occupiedAt = (yPlane) => {
      const occRows = Array.from({ length: Z }, () => new Uint8Array(X));
      for (const p of parts) {
        const r = partFootprint(p, cat);
        if (!r || yPlane < r.y0 || yPlane >= r.y1) continue;
        for (let zz = Math.max(0, r.z0); zz < Math.min(Z, r.z1); zz++) {
          for (let xx = Math.max(0, r.x0); xx < Math.min(X, r.x1); xx++) occRows[zz][xx] = 1;
        }
      }
      return occRows;
    };
    const occupiedSpan = (y0, y1) => {
      const occRows = Array.from({ length: Z }, () => new Uint8Array(X));
      for (const p of parts) {
        const r = partFootprint(p, cat);
        if (!r || r.y1 <= y0 || r.y0 >= y1) continue;
        for (let zz = Math.max(0, r.z0); zz < Math.min(Z, r.z1); zz++) {
          for (let xx = Math.max(0, r.x0); xx < Math.min(X, r.x1); xx++) occRows[zz][xx] = 1;
        }
      }
      return occRows;
    };
    const supportAt = (yPlane) => {
      if (yPlane === 0) return null;
      const below = parts.filter((p) => {
        const r = partFootprint(p, cat);
        return r && r.y1 === yPlane;
      });
      return below.length
        ? supportFromPlacements(below.map((p) => {
          const r = partFootprint(p, cat);
          return { part: p.part, rot: p.rot || 0, x: r.x0, z: r.z0, w: r.x1 - r.x0, d: r.z1 - r.z0 };
        }), X, Z, cat)
        : supportFromPlacements([], X, Z);
    };
    const seamsAt = (yPlane, cmRows) => {
      const below = parts.filter((p) => {
        const r = partFootprint(p, cat);
        return r && r.y1 === yPlane;
      });
      return below.length
        ? collectLayerSeams(below.map((p) => {
          const r = partFootprint(p, cat);
          return { x: r.x0, z: r.z0, w: r.x1 - r.x0, d: r.z1 - r.z0 };
        }), cmRows, X, Z)
        : null;
    };
    const backfillLayer = (y, h, family, cmRows, pat) => {
      const cands = candidatesFor(family, h);
      if (cands.length === 0) return 0;
      const preCovered = occupiedSpan(y, y + h);
      const belowSupport = supportAt(y);
      const belowSeams = seamsAt(y, cmRows);
      const lowerPlacements = parts.flatMap((part) => {
        const footprint = partFootprint(part, cat);
        if (!footprint || footprint.y1 !== y) return [];
        return [{ x: footprint.x0, z: footprint.z0, w: footprint.x1 - footprint.x0, d: footprint.z1 - footprint.z0, part: part.part }];
      });
      const layerSymmetry = detectLayerSymmetry(cmRows, X, Z);
      const tiles = tileCourse(cmRows, X, Z, cands, pat, {
        symmetry: layerSymmetry,
        catalogIndex: index,
        lowerPlacements,
        ...(belowSupport ? { support: belowSupport } : {}),
        ...(belowSeams ? { avoidXSeams: belowSeams.xSeams, avoidZSeams: belowSeams.zSeams } : {}),
        bomBudget,
        preCovered,
        spreadOrder: true,
        areaWeight: localOpts.areaWeight,
        surfaceBonus: localOpts.surfaceBonus,
        slopeOk: (cand, x, z) => {
          const prof = slopeProfileAt(cand, x, y, z, h);
          if (!prof) return false;
          for (const [dx, dz] of prof.studlessCells) {
            for (let py = y + h; py < Math.min(Y, y + h + 3); py++) {
              if (occ(grid, x + dx, py, z + dz)) return false;
            }
          }
          return true;
        },
        slopeFitScore: (cand, x, z) => {
          const prof = topStudProfile(cat, cand.part, cand.rot);
          if (!prof || !prof.partialStuds) return 0;
          let highAbove = 0;
          for (const [dx, dz] of prof.studCells) if (occ(grid, x + dx, y + h, z + dz)) highAbove++;
          return highAbove > 0 ? 180 + highAbove * 25 : 40;
        },
        snotOk: (cand, x, z) => {
          const offsets = sideStudOutwardOffsets(cat, cand.part, cand.rot);
          if (!offsets) return false;
          for (const [dx, dz] of offsets) {
            for (let py = y; py < Math.min(Y, y + h); py++) {
              if (occ(voxelGrid, x + dx, py, z + dz)) return false;
            }
          }
          return true;
        },
        protrusionOk: (cand, x, z) => {
          const offsets = protrusionClearanceOffsets(cat, cand.part, cand.rot);
          if (!offsets) return false;
          for (const [dx, dy, dz] of offsets) {
            const py = y + dy;
            if (py < 0) return false;
            if (occ(voxelGrid, x + dx, py, z + dz)) return false;
          }
          return true;
        },
        clearAbove: (x, z, w, d) => {
          for (let dz = 0; dz < d; dz++) for (let dx = 0; dx < w; dx++) {
            for (let py = y + h; py < Math.min(Y, y + h + 3); py++) {
              if (occ(grid, x + dx, py, z + dz)) return false;
            }
          }
          return true;
        },
      });
      const fallback = courseColor(grid, y, y + h, defaultColor, surfaceWeight, voxelGrid);
      for (const t of tiles.placements) {
        parts.push({
          id: `p${++partSeq}`,
          part: t.part,
          color: resolveColor(grid, t.x, y, y + h, t.z, t.w, t.d, fallback, surfaceWeight, voxelGrid),
          at: [t.x, y, t.z],
          rot: t.rot,
          step: courseIdx,
          status: partStatus,
        });
      }
      return tiles.placements.length;
    };

    for (let round = 0; round < 2; round++) {
      let added = 0;
      for (let ci = 0; ci < seg.courses.length; ci++) {
        const c = seg.courses[ci];
        const cm = courseMasks[ci];
        if (cm.count === 0) continue;
        const stockLeft = [...bomBudget.values()].reduce((a, b) => a + Math.max(0, b), 0);
        if (stockLeft <= 0) break;
        const pat = (ci % 2 === 0) ? 'B' : 'A';
        const family = c.kind === 'plate' ? 'plate' : 'brick';
        added += backfillLayer(c.y, c.h, family, cm.rows, pat);
        // 仅在第 2 轮把剩余库存跨层高补位，避免每轮重复遍历所有单层子片
        if (round === 1 && c.h === 3 && candidatesFor('plate', 1).length > 0) {
          for (let dy = 0; dy < 3 && c.y + dy < Y; dy++) {
            const sub = courseMask(grid, c.y + dy, 1);
            if (sub.count === 0) continue;
            added += backfillLayer(c.y + dy, 1, 'plate', sub.rows, dy % 2 === 0 ? pat : (pat === 'A' ? 'B' : 'A'));
          }
        }
        if (round === 1 && c.h === 1 && c.y + 3 <= Y && candidatesFor('brick', 3).length > 0) {
          const merged = courseMask(grid, c.y, 3);
          if (merged.count > 0) {
            added += backfillLayer(c.y, 3, 'brick', merged.rows, pat);
          }
        }
      }
      if (added === 0) break;
    }

    // Pass 3（BOM 雕刻壳内腔剩余库存回填）：
    // 若抽壳后的薄壁铺完仍有富余库存，则在「原始雕刻体素 voxelGrid 内部」（绝不超出实拍轮廓）
    // 的有支撑空位继续回填剩余砖/板/圆砖/SNOT/瓦/斜坡/屋脊/夹板，拉升真实库存守恒率。
    const stockLeftBeforeP3 = [...bomBudget.values()].reduce((a, b) => a + Math.max(0, b), 0);
    if (stockLeftBeforeP3 > 0) {
      const backfillInHull = (y, h, family, pat) => {
        if (y + h > Y) return 0;
        const cands = candidatesFor(family, h, { allowProtrusions: true });
        if (cands.length === 0) return 0;
        const fullMask = courseMask(voxelGrid, y, h);
        if (fullMask.count === 0) return 0;
        const preCovered = occupiedSpan(y, y + h);
        const belowSupport = supportAt(y);
        if (y > 0 && belowSupport) {
          let hasSup = false;
          for (let zz = 0; zz < Z && !hasSup; zz++) for (let xx = 0; xx < X; xx++) if (belowSupport[zz][xx]) { hasSup = true; break; }
          if (!hasSup) return 0;
        }
        const belowSeams = seamsAt(y, fullMask.rows);
        const aboveOcc = occupiedSpan(y + h, Math.min(Y, y + h + 3));
        const lowerPlacements = parts.flatMap((part) => {
          const footprint = partFootprint(part, cat);
          if (!footprint || footprint.y1 !== y) return [];
          return [{ x: footprint.x0, z: footprint.z0, w: footprint.x1 - footprint.x0, d: footprint.z1 - footprint.z0, part: part.part }];
        });
        const layerSymmetry = detectLayerSymmetry(fullMask.rows, X, Z);
        const tiles = tileCourse(fullMask.rows, X, Z, cands, pat, {
          symmetry: layerSymmetry,
          symmetryPairing: localOpts.symmetryTiling !== false,
          catalogIndex: index,
          lowerPlacements,
          ...(belowSupport ? { support: belowSupport } : {}),
          ...(belowSeams ? { avoidXSeams: belowSeams.xSeams, avoidZSeams: belowSeams.zSeams } : {}),
          bomBudget,
          preCovered,
          spreadOrder: true,
          areaWeight: localOpts.areaWeight,
          surfaceBonus: localOpts.surfaceBonus,
          slopeOk: (cand, x, z) => {
            const prof = slopeProfileAt(cand, x, y, z, h);
            if (!prof) return false;
            for (const [dx, dz] of prof.studlessCells) {
              if (aboveOcc[z + dz]?.[x + dx]) return false;
            }
            return true;
          },
          slopeFitScore: (cand, x, z) => {
            const prof = topStudProfile(cat, cand.part, cand.rot);
            if (!prof || !prof.partialStuds) return 0;
            let highAbove = 0;
            for (const [dx, dz] of prof.studCells) if (aboveOcc[z + dz]?.[x + dx]) highAbove++;
            return highAbove > 0 ? 180 + highAbove * 25 : 60;
          },
          snotOk: (cand, x, z) => {
            const offsets = sideStudOutwardOffsets(cat, cand.part, cand.rot);
            if (!offsets) return false;
            for (const [dx, dz] of offsets) {
              for (let py = y; py < Math.min(Y, y + h); py++) {
                if (occ(voxelGrid, x + dx, py, z + dz)) return false;
              }
            }
            return true;
          },
          protrusionOk: (cand, x, z) => {
            const offsets = protrusionClearanceOffsets(cat, cand.part, cand.rot);
            if (!offsets) return false;
            for (const [dx, dy, dz] of offsets) {
              const py = y + dy;
              if (py < 0) return false;
              if (occ(voxelGrid, x + dx, py, z + dz)) return false;
            }
            return true;
          },
          clearAbove: (x, z, w, d) => {
            for (let dz = 0; dz < d; dz++) for (let dx = 0; dx < w; dx++) {
              if (aboveOcc[z + dz]?.[x + dx]) return false;
            }
            return true;
          },
        });
        if (!tiles.placements.length) return 0;
        const fallback = courseColor(voxelGrid, y, y + h, defaultColor, surfaceWeight, voxelGrid);
        for (const t of tiles.placements) {
          parts.push({
            id: `p${++partSeq}`,
            part: t.part,
            color: resolveColor(voxelGrid, t.x, y, y + h, t.z, t.w, t.d, fallback, surfaceWeight, voxelGrid),
            at: [t.x, y, t.z],
            rot: t.rot,
            step: courseIdx,
            status: partStatus,
          });
        }
        return tiles.placements.length;
      };

      const savedLen = parts.length;
      const savedBom = new Map(bomBudget);
      for (let pass3 = 0; pass3 < 2; pass3++) {
        let p3Added = 0;
        for (let y = 0; y < Y; y++) {
          const leftNow = [...bomBudget.values()].reduce((a, b) => a + Math.max(0, b), 0);
          if (leftNow <= 0) break;
          const pat = (y % 2 === 0) ? 'A' : 'B';
          if (stockAreaForH(5) > 0) p3Added += backfillInHull(y, 5, 'brick', pat);
          if (stockAreaForH(3) > 0) p3Added += backfillInHull(y, 3, 'brick', pat);
          if (stockAreaForH(2) > 0) p3Added += backfillInHull(y, 2, 'brick', pat);
          if (stockAreaForH(1) > 0) p3Added += backfillInHull(y, 1, 'plate', pat);
        }
        if (p3Added === 0) break;
      }
      // 事务自检：若 Pass 3 任何回填件引入了穿模、悬空或破坏 scaleGate，则逐件试加只吸纳完全合规的件
      if (parts.length > savedLen) {
        const p3TargetSpan = { xStuds: X, zStuds: Z, yPlates: Y };
        const chk = validate({ format: 'brickbuild', version: '0.2', meta: { name: 'p3-chk', front: '+z' }, parts }, cat, { seamAudit: true, motionAudit: true });
        const chkStruct = chk.warnings.filter((w) => STRUCTURAL_CODES.has(w.code)).length;
        const chkSpan = computeModelSpan({ parts }, cat);
        const chkGate = evaluateScaleGate({ reconstructed: chkSpan, expected: p3TargetSpan });
        const origSpan = computeModelSpan({ parts: parts.slice(0, savedLen) }, cat);
        const origGate = evaluateScaleGate({ reconstructed: origSpan, expected: p3TargetSpan });
        if (chk.errors.length > 0 || chkStruct > 0 || chk.stats.connectedComponents !== 1 || (origGate.ok && !chkGate.ok)) {
          const p3Cands = parts.splice(savedLen);
          bomBudget.clear();
          for (const [k, v] of savedBom.entries()) bomBudget.set(k, v);
          let baseAudit = validate({ format: 'brickbuild', version: '0.2', meta: { name: 'p3-base', front: '+z' }, parts }, cat, { seamAudit: true, motionAudit: true });
          let baseErr = baseAudit.errors.length;
          let baseStr = baseAudit.warnings.filter((w) => STRUCTURAL_CODES.has(w.code)).length;
          let baseComps = baseAudit.stats.connectedComponents;
          for (const candP of p3Cands) {
            if ((bomBudget.get(candP.part) || 0) <= 0) continue;
            parts.push(candP);
            const v2 = validate({ format: 'brickbuild', version: '0.2', meta: { name: 'p3-try', front: '+z' }, parts }, cat, { seamAudit: true, motionAudit: true });
            const e2 = v2.errors.length;
            const s2 = v2.warnings.filter((w) => STRUCTURAL_CODES.has(w.code)).length;
            const c2 = v2.stats.connectedComponents;
            const sp2 = origGate.ok ? evaluateScaleGate({ reconstructed: computeModelSpan({ parts }, cat), expected: p3TargetSpan }).ok : true;
            if (e2 <= baseErr && s2 <= baseStr && c2 <= baseComps && sp2) {
              bomBudget.set(candP.part, bomBudget.get(candP.part) - 1);
              baseErr = e2;
              baseStr = s2;
              baseComps = c2;
            } else {
              parts.pop();
            }
          }
        }
      }
    }
  }

  // 修补：重铺某一课程（保留其余课程），换指定模式；BOM 模式下使用事务预算副本，绝不超用库存
  const retile = (curParts, y, pat, areaWeightOverride) => {
    // `y` 可能不是课程起点（审计码点的是零件的 at[1]，可能是 3 片砖课程的中间层）。
    const course = seg.courses.find((c) => c.y === y)
      || seg.courses.find((c) => y >= c.y && y < c.y + c.h);
    if (!course) return null;
    const isShelled = !bomInitial && shell.removedVoxels > 0 && fillBefore >= 0.45;
    const yStart = isShelled ? course.y : y;
    if (yStart < 0 || yStart + course.h > Y) return null;
    const cm = courseMask(grid, yStart, course.h);
    if (cm.count === 0) return null;
    const kept = isShelled
      ? curParts.filter((p) => {
        const footprint = partFootprint(p, cat);
        return !footprint || footprint.y1 <= yStart || footprint.y0 >= yStart + course.h;
      })
      : curParts.filter((p) => p.at[1] !== y);
    const retileBudget = remainingBomFrom(kept, bomInitial);
    const family = course.kind === 'plate' ? 'plate' : 'brick';
    let candidates;
    if (retileBudget) {
      const baseEntries = bomFamilyCandidates(index, retileBudget, family, course.h);
      const extra = [];
      for (const kind of ['round', 'tile', 'jumper', 'wedge', 'snot']) extra.push(...bomFamilyCandidates(index, retileBudget, kind, course.h));
      if (course.h === 3) {
        extra.push(...bomFamilyCandidates(index, retileBudget, 'slope', 3));
        extra.push(...bomFamilyCandidates(index, retileBudget, 'ridge', 3));
      }
      const extraCands = expandCandidates(extra).filter((cand) => {
        const def = cat.parts[cand.part];
        if (!def) return false;
        if (!def.__id) def.__id = cand.part;
        return isGridSafePart(def, cand.rot);
      });
      candidates = [...extraCands, ...expandCandidates(baseEntries)];
      candidates.sort((a, b) => (b.area - a.area) || String(a.part).localeCompare(String(b.part)));
    } else {
      candidates = candidatesFor(family, course.h);
    }
    if (!candidates.length) return null;
    const below = curParts.filter((p) => {
      const h = cat.parts?.[p.part]?.h ?? 3;
      return p.at[1] + h === yStart;
    });
    const belowSupport = below.length
      ? supportFromPlacements(below.map((p) => {
        const r = partFootprint(p, cat);
        return { part: p.part, rot: p.rot || 0, x: r.x0, z: r.z0, w: r.x1 - r.x0, d: r.z1 - r.z0 };
      }), X, Z, cat)
      : (yStart === 0 ? null : supportFromPlacements([], X, Z));
    const alt = tileCourse(cm.rows, X, Z, candidates, pat, {
      symmetry: detectLayerSymmetry(cm.rows, X, Z),
      symmetryPairing: localOpts.symmetryTiling !== false,
      catalogIndex: index,
      lowerPlacements: below.map((part) => {
        const footprint = partFootprint(part, cat);
        return footprint ? { x: footprint.x0, z: footprint.z0, w: footprint.x1 - footprint.x0, d: footprint.z1 - footprint.z0, part: part.part } : null;
      }).filter(Boolean),
      ...(belowSupport ? { support: belowSupport } : {}),
      ...(retileBudget ? { bomBudget: retileBudget } : {}),
      areaWeight: areaWeightOverride ?? localOpts.areaWeight,
      slopeOk: (cand, x, z) => {
        const prof = slopeProfileAt(cand, x, yStart, z, course.h);
        if (!prof) return false;
        for (const [dx, dz] of prof.studlessCells) {
          for (let py = yStart + course.h; py < Math.min(Y, yStart + course.h + 3); py++) {
            if (occ(grid, x + dx, py, z + dz)) return false;
          }
        }
        return true;
      },
      snotOk: (cand, x, z) => {
        const offsets = sideStudOutwardOffsets(cat, cand.part, cand.rot);
        if (!offsets) return false;
        for (const [dx, dz] of offsets) {
          for (let py = yStart; py < Math.min(Y, yStart + course.h); py++) {
            if (occ(grid, x + dx, py, z + dz)) return false;
          }
        }
        return true;
      },
      protrusionOk: (cand, x, z) => {
        const offsets = protrusionClearanceOffsets(cat, cand.part, cand.rot);
        if (!offsets) return false;
        for (const [dx, dy, dz] of offsets) {
          const py = yStart + dy;
          if (py < 0) return false;
          if (occ(voxelGrid, x + dx, py, z + dz)) return false;
        }
        return true;
      },
      clearAbove: (x, z, w, d) => {
        for (let dz = 0; dz < d; dz++) for (let dx = 0; dx < w; dx++) {
          for (let py = yStart + course.h; py < Math.min(Y, yStart + course.h + 3); py++) {
            if (occ(grid, x + dx, py, z + dz)) return false;
          }
        }
        return true;
      },
    });
    const fallback = courseColor(grid, yStart, yStart + course.h, defaultColor, surfaceWeight, voxelGrid);
    const reseated = alt.placements.map((t, i) => ({
      id: `r${yStart}_${i + 1}`,
      part: t.part,
      color: resolveColor(grid, t.x, yStart, yStart + course.h, t.z, t.w, t.d, fallback, surfaceWeight, voxelGrid),
      at: [t.x, yStart, t.z],
      rot: t.rot,
      step: 1,
      status: partStatus,
    }));
    const combined = [...kept, ...reseated];
    return withinBom(combined, bomInitial) ? combined : null;
  };

  // 无 BOM 的件数预算：按**外露表面格数**推导，而不是按尺寸写死 180。
  // 每件最多覆盖 `COVERAGE_PER_PART` 个外露格，把「碎到几百件」与「糊成十几件」两极都掐掉：
  //   · 8×8×29 的实心小屋外露 884 格 → 74 件（与改动前逐位相同）；
  //   · 10×10×36 的笼状壳外露 1419 格 → 118 件（改动前 180 件碎片）。
  // 该预算只用于无 BOM 的高密度结果；BOM 路径（库存才是硬约束）不受影响。
  const plainTarget = Number.isFinite(Number(localOpts.plainPartTarget))
    ? Number(localOpts.plainPartTarget)
    : (connectorInference ? (fillBefore < 0.45 ? 60 : 180) : PLAIN_PART_TARGET);
  const mergeOnly = !bomInitial && parts.length > plainTarget
    ? compactDenseParts(parts, cat, index, name, plainTarget)
    : parts;

  const compacted = !bomInitial && localOpts.allowDensePrune !== false
    ? pruneRedundantDenseParts(mergeOnly, cat, name, plainTarget)
    : mergeOnly;

  const preRepairState = audit(normalizeIdsAndSteps(compacted), cat, name);
  const preRepairHist = {};
  for (const p of compacted) preRepairHist[p.part] = (preRepairHist[p.part] || 0) + 1;
  const repaired = repairParts(compacted, cat, name, {
    retile,
    allowedParts: bomInitial ? new Set(bomInitial.keys()) : null,
    bomInitial,
  });
  let finalParts = repaired.parts;
  let finalState = repaired.state;

  if (!bomInitial && !partsWithinGridBounds(finalParts, cat, { xStuds: X, yPlates: Y, zStuds: Z })) {
    const bounded = finalParts.filter((part) => partsWithinGridBounds([part], cat, { xStuds: X, yPlates: Y, zStuds: Z }));
    const boundedState = audit(bounded, cat, name);
    if (bounded.length > 0 && boundedState.errors.length === 0
      && boundedState.structural === 0 && boundedState.comps === 1) {
      finalParts = bounded;
      finalState = boundedState;
    }
  }

  // 修补后 BOM 残余库存安全吸纳：当修补完成后模型已达 0 error / 0 structural / 单连通，
  // 若 BOM 守恒率仍低于 0.90，在原始雕刻体素 voxelGrid 内部逐层（y=1..Y-1 优先，确保直接扣在已有凸点上）
  // 事务性试加剩余库存件，仅保留不引入任何 error/structural/断连/越界的新增件。
  if (bomInitial && finalState.total === 0 && finalState.comps === 1) {
    const postTargetSpan = { xStuds: X, zStuds: Z, yPlates: Y };
    const postRem = remainingBomFrom(finalParts, bomInitial);
    const totalProv = [...bomInitial.values()].reduce((a, b) => a + b, 0);
    const curRate = totalProv > 0 ? finalParts.length / totalProv : 1;
    if (postRem && curRate < 0.90) {
      const postOccSpan = (list, y0, y1) => {
        const rows = Array.from({ length: Z }, () => new Uint8Array(X));
        for (const p of list) {
          const r = partFootprint(p, cat);
          if (!r || r.y1 <= y0 || r.y0 >= y1) continue;
          for (let zz = Math.max(0, r.z0); zz < Math.min(Z, r.z1); zz++) {
            for (let xx = Math.max(0, r.x0); xx < Math.min(X, r.x1); xx++) rows[zz][xx] = 1;
          }
        }
        return rows;
      };
      const postSupAt = (list, yPlane) => {
        if (yPlane === 0) return null;
        const below = list.filter((p) => { const r = partFootprint(p, cat); return r && r.y1 === yPlane; });
        return below.length
          ? supportFromPlacements(below.map((p) => {
            const r = partFootprint(p, cat);
            return { part: p.part, rot: p.rot || 0, x: r.x0, z: r.z0, w: r.x1 - r.x0, d: r.z1 - r.z0 };
          }), X, Z, cat)
          : supportFromPlacements([], X, Z);
      };
      const postOrigOk = evaluateScaleGate({ reconstructed: computeModelSpan({ parts: finalParts }, cat), expected: postTargetSpan }).ok;
      const postCandsForH = (h) => {
        const list = [];
        const baseFam = h === 1 ? 'plate' : 'brick';
        list.push(...bomFamilyCandidates(index, postRem, baseFam, h));
        for (const k of ['round', 'tile', 'jumper', 'wedge', 'snot']) list.push(...bomFamilyCandidates(index, postRem, k, h));
        if (h === 3) {
          list.push(...bomFamilyCandidates(index, postRem, 'slope', 3));
          list.push(...bomFamilyCandidates(index, postRem, 'ridge', 3));
        }
        const safe = expandCandidates(list).filter((c) => {
          const def = cat.parts[c.part];
          if (!def) return false;
          if (!def.__id) def.__id = c.part;
          return isGridSafePart(def, c.rot);
        });
        if (h === 1) {
          const prot = [
            ...bomFamilyCandidates(index, postRem, 'barplate', 1),
            ...bomFamilyCandidates(index, postRem, 'clip', 1),
          ];
          if (prot.length) safe.push(...expandCandidates(prot));
        }
        return safe;
      };
      const work = finalParts.slice();
      for (let pass = 0; pass < 2; pass++) {
        let accepted = 0;
        for (let y = 1; y < Y; y++) {
          const remLeft = [...postRem.values()].reduce((a, b) => a + Math.max(0, b), 0);
          if (remLeft <= 0) break;
          for (const h of [5, 3, 2, 1]) {
            if (y + h > Y) continue;
            const cands = postCandsForH(h);
            if (!cands.length) continue;
            const sup = postSupAt(work, y);
            let hasSup = false;
            for (let zz = 0; zz < Z && !hasSup; zz++) for (let xx = 0; xx < X; xx++) if (sup[zz][xx]) { hasSup = true; break; }
            if (!hasSup) continue;
            const fullMask = courseMask(voxelGrid, y, h);
            if (fullMask.count === 0) continue;
            const preCov = postOccSpan(work, y, y + h);
            const aboveOcc = postOccSpan(work, y + h, Math.min(Y, y + h + 3));
            const simRem = new Map(postRem);
            const lowerPlacements = work.flatMap((part) => {
              const footprint = partFootprint(part, cat);
              if (!footprint || footprint.y1 !== y) return [];
              return [{ x: footprint.x0, z: footprint.z0, w: footprint.x1 - footprint.x0, d: footprint.z1 - footprint.z0, part: part.part }];
            });
            const layerSymmetry = detectLayerSymmetry(fullMask.rows, X, Z);
            const tiles = tileCourse(fullMask.rows, X, Z, cands, y % 2 === 0 ? 'A' : 'B', {
              symmetry: layerSymmetry,
              symmetryPairing: localOpts.symmetryTiling !== false,
              catalogIndex: index,
              lowerPlacements,
              support: sup,
              bomBudget: simRem,
              preCovered: preCov,
              spreadOrder: true,
              areaWeight: localOpts.areaWeight,
              slopeOk: (cand, x, z) => {
                const prof = slopeProfileAt(cand, x, y, z, h);
                if (!prof) return false;
                for (const [dx, dz] of prof.studlessCells) if (aboveOcc[z + dz]?.[x + dx]) return false;
                return true;
              },
              snotOk: (cand, x, z) => {
                const offsets = sideStudOutwardOffsets(cat, cand.part, cand.rot);
                if (!offsets) return false;
                for (const [dx, dz] of offsets) for (let py = y; py < Math.min(Y, y + h); py++) if (occ(voxelGrid, x + dx, py, z + dz)) return false;
                return true;
              },
              protrusionOk: (cand, x, z) => {
                const offsets = protrusionClearanceOffsets(cat, cand.part, cand.rot);
                if (!offsets) return false;
                for (const [dx, dy, dz] of offsets) {
                  if (y + dy < 0 || occ(voxelGrid, x + dx, y + dy, z + dz)) return false;
                }
                return true;
              },
              clearAbove: (x, z, w, d) => {
                for (let dz = 0; dz < d; dz++) for (let dx = 0; dx < w; dx++) if (aboveOcc[z + dz]?.[x + dx]) return false;
                return true;
              },
            });
            if (!tiles.placements.length) continue;
            const fallback = courseColor(voxelGrid, y, y + h, defaultColor, surfaceWeight, voxelGrid);
            for (const t of tiles.placements) {
              if ((postRem.get(t.part) || 0) <= 0) continue;
              const candP = {
                id: `p${++partSeq}`,
                part: t.part,
                color: resolveColor(voxelGrid, t.x, y, y + h, t.z, t.w, t.d, fallback, surfaceWeight, voxelGrid),
                at: [t.x, y, t.z],
                rot: t.rot,
                step: courseIdx,
                status: partStatus,
              };
              work.push(candP);
              const v2 = validate({ format: 'brickbuild', version: '0.2', meta: { name, front: '+z' }, parts: work }, cat, { seamAudit: true, motionAudit: true });
              const s2 = v2.warnings.filter((w) => STRUCTURAL_CODES.has(w.code)).length;
              const sp2 = postOrigOk ? evaluateScaleGate({ reconstructed: computeModelSpan({ parts: work }, cat), expected: postTargetSpan }).ok : true;
              if (v2.errors.length === 0 && s2 === 0 && v2.stats.connectedComponents === 1 && sp2 && withinBom(work, bomInitial)) {
                postRem.set(t.part, postRem.get(t.part) - 1);
                accepted++;
              } else {
                work.pop();
              }
            }
          }
        }
        if (accepted === 0) break;
      }
      if (work.length > finalParts.length) {
        finalParts = normalizeIdsAndSteps(work);
        finalState = audit(finalParts, cat, name);
      }
    }
  }

  if (finalState.errors.length > 0 || finalState.comps > 1) {
    const trimmed = pruneToLargestComponent(finalParts, cat)
      .filter((p) => !finalState.errors.some((e) => (e.parts || e.ids || []).includes(p.id)));
    const trimmedState = audit(trimmed, cat, name);
    if (trimmedState.total < finalState.total) {
      finalParts = normalizeIdsAndSteps(trimmed);
      finalState = trimmedState;
    }
  }

  // ── SNOT 侧装通道（Track B / B1.5）──────────────────────────────────────────
  // 只处理「正下方无料、且没有任何朝上件盖住」的悬挑体素——那批格朝上铺砌结构性铺不上。
  // 坐标全部由 builder.place / attachSnotCladding（内部 snapPart）求解，本处不手算；
  // 求不出零穿模解、违反 BOM 数量守恒或加了之后审计变差 → 整体回滚，并如实计入 `snotUnresolved`。
  let snotStats = { enabled: localOpts.allowSnot !== false, attempted: 0, placed: 0, unresolved: 0, cores: 0, claddings: 0, overhangCells: 0, reasons: [] };
  if (localOpts.allowSnot !== false) {
    const snotBom = remainingBomFrom(finalParts, bomInitial);
    // observations v2 的 `assemblies` 侧装意图（`up !== '+y'`）：只用来**放宽/收紧预算**
    // （意图条数与向外叠层数），坐标仍然 100% 由 builder 的扣合原语求解。
    // 有侧装意图 → 至少给到「意图条数」那么多名额；没有 → 逐位不变。
    const snotHints = Array.isArray(priors?.snotHints) ? priors.snotHints.filter((h) => h.side) : [];
    const maxIntents = snotHints.length
      ? Math.max(Number.isFinite(Number(localOpts.snotMaxIntents)) ? Number(localOpts.snotMaxIntents) : 6, snotHints.length)
      : (connectorInference ? 2 : localOpts.snotMaxIntents);
    const hintLayers = snotHints.reduce((m, h) => Math.max(m, (Number.isInteger(h.snot) ? h.snot : 0) + 1), 0);
    const maxLayers = snotHints.length
      ? Math.max(Number.isFinite(Number(localOpts.snotMaxLayers)) ? Number(localOpts.snotMaxLayers) : 2, hintLayers)
      : (connectorInference ? 1 : localOpts.snotMaxLayers);
    const intentLadder = (Number.isFinite(Number(maxIntents)) && Number(maxIntents) > 2)
      ? [Number(maxIntents), 2, 1]
      : (Number(maxIntents) === 2 ? [2, 1] : [maxIntents]);
    // 侧装叠层阶梯回退：2 层外挂太厚撞出审计回归时，自动降级为 1 层薄装甲，避免整批回滚清零。
    const resolvedLayers = Number.isFinite(Number(maxLayers)) ? Number(maxLayers) : 2;
    const layerLadder = resolvedLayers > 1 ? [resolvedLayers, 1] : [resolvedLayers];
    const explicitSideBudget = Number.isFinite(Number(localOpts.snotMaxSideCladdings));
    const sideCladdingEvidenceAfter = bomInitial ? 0 : 1;
    let snotAccepted = false;
    for (const tryLayers of layerLadder) {
      if (snotAccepted) break;
      for (const tryIntents of intentLadder) {
        const channel = solveSnotChannel(grid, {
          parts: finalParts,
          catalog: cat,
          // 传修补完成后的精确剩余库存（从 finalParts 重算，避免与 repairParts 后的实际消耗脱节）
          bom: snotBom,
          partStatus,
          defaultColor,
          colorAt: (x, y, z) => {
            const c = grid.colors ? grid.colors[(y * Z + z) * X + x] : -1;
            return c >= 0 ? c : defaultColor;
          },
          // **BOM 模式关闭通路 1**：通路 1 会新放核心砖 + 侧装甲，而 BOM 的语义是
          // 「这些件确实在模型里」——用库存里的板去搭一块真值里没有的核心砖，
          // 等于凭空改写 BOM。实测真实照片 mecha BOM：多出的 `3068b` 让 Part+Color
          // 从 0.261 掉到 0.2588。BOM 下不做通路 1；需要时显式传 `snotMaxIntents`。
          maxIntents: (bomInitial && !Number.isFinite(Number(localOpts.snotMaxIntents)) && snotHints.length === 0) ? 0 : tryIntents,
          maxLayers: tryLayers,
          // Additional default side claddings need both visible coverage and locally supported color.
          // Skin replacement and reorientation still change occupied poses and remain opt-in.
          ...(Number.isFinite(Number(localOpts.snotCoreCandidateCap)) ? { coreCandidateCap: Number(localOpts.snotCoreCandidateCap) } : {}),
          maxSideCladdings: explicitSideBudget ? Number(localOpts.snotMaxSideCladdings) : 3,
          ...(explicitSideBudget ? {} : { sideCladdingEvidenceAfter }),
          ...(Number.isFinite(Number(localOpts.snotMaxSkinSwaps)) ? { maxSkinSwaps: Number(localOpts.snotMaxSkinSwaps) } : {}),
          ...(Number.isFinite(Number(localOpts.snotMaxReorients)) ? { maxReorients: Number(localOpts.snotMaxReorients) } : {}),
          ...(snotHints.length ? { snotHints, perIntentAudit: true } : {}),
        });
        snotStats = { ...channel.stats, ...(snotHints.length ? { hintedIntents: snotHints.length } : {}) };
        if (channel.added.length > 0 || channel.stats.reoriented > 0) {
          const bomOk = withinBom(channel.parts, bomInitial);
          const snotSpan = bomOk ? computeModelSpan({ parts: channel.parts }, cat) : null;
          const snotGroundedOk = Boolean(snotSpan && snotSpan.minY >= 0);
          const nextState = (bomOk && snotGroundedOk) ? audit(channel.parts, cat, name) : null;
          if (bomOk && snotGroundedOk && nextState.total <= finalState.total && nextState.comps === 1 && nextState.errors.length === 0) {
            finalParts = channel.parts;
            finalState = nextState;
            snotAccepted = true;
            break;
          }
          snotStats.reasons = [...(snotStats.reasons || []), !bomOk ? 'bom-overuse-rollback' : (!snotGroundedOk ? 'snot-below-ground' : 'fitter-audit-regression')];
          snotStats.unresolved = snotStats.attempted;
          snotStats.placed = 0;
          snotStats.cores = 0;
          snotStats.claddings = 0;
          snotStats.sideCladdings = 0;
          snotStats.skinSwaps = 0;
          snotStats.reoriented = 0;
        }
      }
    }
  }

  if (!bomInitial && connectorInference && allowConnectorFamilies && fillBefore < 0.45 && finalState.total === 0 && finalState.comps === 1) {
    const promoted = promotePlainConnectorFamilies(finalParts, cat, index, name);
    if (promoted.changed && promoted.state.total <= finalState.total && promoted.state.comps === 1) {
      finalParts = promoted.parts;
      finalState = promoted.state;
    }
  }
  if (!bomInitial && finalState.total === 0 && finalState.comps === 1) {
    const trimmed = trimPlainToCap(finalParts, cat, name, Math.min(PLAIN_PART_CAP, plainTarget), { xStuds: X, zStuds: Z, yPlates: Y });
    if (trimmed.parts.length < finalParts.length && trimmed.state.errors.length === 0
      && trimmed.state.structural === 0 && trimmed.state.comps === 1) {
      finalParts = trimmed.parts;
      finalState = trimmed.state;
    }
  }

  // A restored run can cross several thin and brick courses. Refit just its 1×1
  // shaft against the unchanged ends after pruning and side attachments have settled.
  const recoveredRuns = voxelGrid.carveAudit?.restoredColumns;
  const completedPillars = !bomInitial && localOpts.detectPillars !== false && localOpts.roundPillars !== false
    && localOpts.roundColumns !== false && recoveredRuns?.length && finalState.total === 0 && finalState.comps === 1
    ? closeRecoveredPillarSpans(finalParts, grid, recoveredRuns, surface, {
      cat, index, name, defaultColor, surfaceWeight, partStatus, phase: localOpts.phase ?? phaseInfo.phase,
      forcePlateLayers: localOpts.forcePlateLayers,
    })
    : null;
  if (completedPillars) {
    finalParts = completedPillars.parts;
    finalState = completedPillars.state;
  }

  let bomConservation = 0;
  if (bomInitial) {
    const used = new Map();
    for (const p of finalParts) used.set(p.part, (used.get(p.part) || 0) + 1);
    let provided = 0, matched = 0;
    for (const [k, qty] of bomInitial.entries()) { provided += qty; matched += Math.min(qty, used.get(k) || 0); }
    bomConservation = provided > 0 ? matched / provided : 0;
  }

  const builtSpan = computeModelSpan({ parts: finalParts }, cat);
  const targetSpan = { xStuds: X, zStuds: Z, yPlates: Y };
  const spanGate = evaluateScaleGate({ label: 'visual-hull-span', reconstructed: builtSpan, expected: targetSpan });

  const symmetryActivation = courses.reduce((stats, course) => ({
    courses: stats.courses + (course.symmetryGroups > 0 ? 1 : 0),
    groups: stats.groups + (course.symmetryGroups || 0),
    placements: stats.placements + (course.symmetryPlacements || 0),
  }), { courses: 0, groups: 0, placements: 0 });

  return {
    parts: finalParts,
    courses,
    shell,
    grid,
    seg,
    phaseInfo,
    roofStarts,
    inferredPlateLayers,
    surface: localSurface ?? surface,
    cavityAfterPinholes,
    finalState,
    preRepairState,
    preRepairHist,
    bomConservation,
    builtSpan,
    targetSpan,
    spanGate,
    fillBefore,
    snotStats,
    cavityBoxes,
    cavityRejections,
    gridSymmetry,
    regularization,
    symmetryActivation,
    completedPillarSpans: completedPillars?.spans ?? 0,
  };
}

/** 只按原始清单的显式标记分流。已编译先验没有原始作用域，不能混用。 */
export function localSurfaceObservations({ observations, observationPriors, surfaceHints }) {
  if (observations?.scope !== 'local-surfaces') return null;
  if (observationPriors || surfaceHints?.length) {
    throw new Error('local-surfaces 不能同时传入其他先验或表面提示');
  }
  return observations;
}

/**
 * 零件级精确拟合入口。
 *
 * @param {object} voxelGrid 雕刻体素（已含颜色）
 * @param {object} opts
 * @param {object} opts.catalog              合并目录
 * @param {{xStuds:number,zStuds:number,yPlates:number}} [opts.dims]
 * @param {object|Map|null} [opts.bom]       BOM（`null` = 无 BOM）
 * @param {number} [opts.shellThickness]     显式指定剥壳厚度（省略则走厚度 × 过渡层阶梯回退）
 * @param {number} [opts.keepBottomPlates=0]
 * @param {number} [opts.thicknessMode]      显式「底部 1 片底板」提示
 * @param {number[]} [opts.forcePlateLayers]
 * @param {Set<string>|string[]} [opts.preferredIds] 精选目录件号（规范件挑选）
 * @param {string} [opts.partStatus='inferred']
 * @param {object} [opts.observations]       ObservationSet v2（原始清单；由本模块编译成软先验）
 * @param {object} [opts.observationPriors]  已编译的软先验（`compileObservationPriors` 的产物）。
 *   两者都不给时，先验通道整体关闭，**既有行为逐位不变**。
 * @param {boolean} [opts.symmetryRegularize=true] 壳层体素双边正则化开关。
 *   `false` 时逐位回到未正则化的拟合结果（`stats.partAccurate.symmetryRegularization.bypassed === true`）。
 *   正则化只修补剥壳引入的 1 格双边抖动，且被证据门槛 / 4 面凹坑门槛 / 原始雕刻体上限 /
 *   连通分量守卫四道条件约束，详见 `symmetry-tiler.js` 的 `regularizeVoxelSymmetry`。
 * @param {boolean} [opts.preserveRoofSlopes=false] Retain the backing of observed gable slopes and align roof courses to their terraces.
 * @param {boolean} [opts.roofColorCoherence=true] Prefer color-consistent footprints in the opt-in roof BOM fit.
 * @param {boolean} [opts.inferLateralPlateLayers=false] Infer thin courses for paired lateral flares in a sharp, sparse plain hull.
 * @param {number} [opts.symmetryRegularizeThreshold=0.72] 启动正则化所需的全局镜像 IoU 门槛。
 * @returns {{parts:Array<object>, model:object, courses:Array<object>, stats:object}}
 */
export function fitPartsAccurate(voxelGrid, opts = {}) {
  const X = voxelGrid.xStuds;
  const Y = voxelGrid.yPlates;
  const Z = voxelGrid.zStuds;
  const cat = normalizeCatalog(opts.catalog);
  const name = opts.name || 'Visual Hull Model';
  const defaultColor = opts.defaultColor ?? 71;
  const partStatus = opts.partStatus || opts.status || 'inferred';
  const surfaceWeight = Number.isFinite(Number(opts.colorSurfaceWeight)) ? Number(opts.colorSurfaceWeight) : 8;

  const bomInitial = buildBomIndex(opts.bom);
  const index = buildCatalogIndex(cat, { preferred: opts.preferredIds });
  // ── observations v2 软先验 ─────────────────────────────────────────────────
  // 优先吃调用方已经编译好的 `observationPriors`；否则现编译 `observations`。
  // 两者都没有（或编译结果 `usable === false`）时 `priors` 为 null——先验通道整体关闭。
  const local = localSurfaceObservations(opts);
  let priors = null;
  let priorWarnings = [];
  if (opts.observationPriors && typeof opts.observationPriors === 'object') {
    priors = opts.observationPriors.usable === false ? null : opts.observationPriors;
    priorWarnings = Array.isArray(opts.observationPriors.warnings) ? opts.observationPriors.warnings : [];
  } else if (opts.observations && typeof opts.observations === 'object') {
    // 传 `dims` 给编译器：让「完全越界 / 全负数」的 surface / cavity 在**消费前**就被跳过
    // 并留 `obs-region-out-of-bounds` warning（审计第 4 条最小修复项的网格交集门禁）。
    const compiled = compileObservationPriors(opts.observations, {
      catalog: cat,
      dims: { xStuds: X, yPlates: Y, zStuds: Z },
    });
    if (local) {
      // 同时查原清单，避免越界裁切或空候选把混入的其他意图悄悄丢掉。
      const present = (value) => Array.isArray(value) ? value.length > 0 : value != null;
      const surfaces = Array.isArray(local.surfaces) ? local.surfaces : [local.surfaces];
      if (!compiled.ok || compiled.sourceVersion !== 2 || !surfaces.length
        || ['inventory', 'cavities', 'assemblies', 'decisions'].some((key) => present(local[key]))
        || surfaces.some((s) => !['x', 'y', 'z'].every((k) => s?.region?.[k] != null)
          || ['part', 'parts', 'partHints', 'color'].some((k) => present(s[k])))) {
        throw new Error('local-surfaces 仅接受三轴有界的 v2 表面观察，不能混入空腔、总成、件号或颜色');
      }
      compiled.preferredFamilies = [];
    }
    priorWarnings = compiled.warnings || [];
    priors = compiled.usable ? compiled : null;
  }
  // 将局部提示与整模策略隔离。完整编译结果只保留给最终命中统计和告警。
  const shared = {
    cat, name, defaultColor, partStatus, surfaceWeight, index, bomInitial,
    priors: local ? null : priors, localSurfaceHints: local ? priors?.surfaceHints : null,
  };

  // ── 阶梯回退：结构审计不干净就换一档，直到「零错误 + 零结构审计码 + span 合规」──────
  // 当原始体素本身已低于剥壳阈值时（shouldCarve 恒为 false），厚度 1/2/0 完全等价，只跑 [0] 避免 3 倍重复计算。
  const fillOverall = bboxFillRatio(voxelGrid);
  const minFillOverall = Number.isFinite(Number(opts.minFillToCarve)) ? Number(opts.minFillToCarve) : 0.5;
  // 硬门禁的判据基线：原始输入是否非空、是否接地（`y=0` 有占据）。
  const inputOccupied = voxelGrid.count ? voxelGrid.count() : voxelGrid.data.reduce((n, v) => n + (v ? 1 : 0), 0);
  const inputHasGround = gridHasGround(voxelGrid);
  const activeShellLadder = (opts.hollow !== false && fillOverall >= minFillOverall) ? SHELL_LADDER : [0];
  const areaWeights = bomInitial ? [undefined, -1.5] : [undefined];
  const ladder = Number.isFinite(Number(opts.shellThickness))
    ? [{ thickness: Math.max(0, Math.round(Number(opts.shellThickness))) }]
    : activeShellLadder.flatMap((thickness) => [true, false].flatMap((detectTransitions) => areaWeights.map((areaWeight) => ({
      thickness,
      detectTransitions,
      ...(areaWeight !== undefined ? { areaWeight } : {}),
    }))));
  let best = null;
  const attempts = [];
  const candidates = [];
  // 原始输入非空 + `y=0` 接地 → 产出必须有件、单连通、且最低件落在 `y=0`。
  // 空模型 / 断连 / 底部悬空的候选**绝不允许**胜过合法候选（审计 P1-1 / P1-2 的硬门禁）。
  const inputVoxels = inputOccupied;
  const requireGrounded = inputHasGround;
  const hardVerdict = (r) => {
    const reasons = [];
    // 输入本身就是空网格时没有「必须有件」可言（下游按空模型处理即可），不判硬失败。
    if (inputVoxels > 0) {
      if (r.parts.length === 0) reasons.push('empty-model');
      if (r.finalState.comps !== 1) reasons.push('not-single-component');
      if (requireGrounded) {
        const span = computeModelSpan({ parts: r.parts }, cat);
        if (!(span.minY <= 0)) reasons.push('floating-bottom');
      }
    }
    return { ok: reasons.length === 0, reasons };
  };
  for (const cfg of ladder) {
    const thickness = cfg.thickness;
    const r = fitOnce(voxelGrid, opts, cfg, shared);
    // 结构审计（严格最高优先级：1 条审计码罚分 100 > span 50 > 守恒率 20）+ span 是硬门槛；
    // BOM 守恒率是软目标（同为 0 错误 0 审计码时，span 合规且守恒率高者胜）。
    const score = r.finalState.total * 10 + (r.spanGate.ok ? 0 : 50) - (r.bomConservation || 0) * 20;
    const hard = hardVerdict(r);
    attempts.push({
      shellThickness: thickness,
      detectTransitions: cfg.detectTransitions !== false,
      parts: r.parts.length,
      errors: r.finalState.errors.length,
      structural: r.finalState.structural,
      connectedComponents: r.finalState.comps,
      spanOk: r.spanGate.ok,
      bomConservation: +(r.bomConservation || 0).toFixed(4),
      score,
      hardOk: hard.ok,
      hardReasons: hard.reasons,
    });
    candidates.push({ r, score, hard });
    if (r.finalState.total === 0 && r.spanGate.ok && (!bomInitial || (r.bomConservation || 0) >= 0.90)) break;
  }

  // ── 硬门禁择优：先只从「通过硬不变量」的候选里选，全部不合格才退回旧口径 ─────────
  // `cavitiesRejected / failClosed` 的账目在这里落定，不靠下游 `validate` 事后发现。
  let selected = null;
  let fallingBack = false;
  let cavityRejections = [];
  const hardFailReasons = [];
  {
    const pass = candidates.filter((c) => c.hard.ok);
    if (pass.length > 0) {
      selected = pass.reduce((a, b) => (b.score < a.score ? b : a));
    } else {
      // 全部候选都违反硬不变量：说明输入的 observations（含 cavities）本身是破坏性的。
      // 先丢掉 cavities 重跑一遍阶梯，看「无破坏性空腔的安全基础候选」是否合法。
      const anyCavityApplied = candidates.some((c) => (c.r.shell?.cavityVoxels || 0) > 0
        || (c.r.cavityAfterPinholes?.removedVoxels || 0) > 0);
      const hasCavityBoxes = Array.isArray(priors?.cavityBoxes) && priors.cavityBoxes.length > 0;
      if (hasCavityBoxes && anyCavityApplied) {
        fallingBack = true;
        const safeShared = { ...shared, priors: { ...priors, cavityBoxes: [] } };
        const safeCandidates = [];
        for (const cfg of ladder) {
          const r = fitOnce(voxelGrid, opts, cfg, safeShared);
          const score = r.finalState.total * 10 + (r.spanGate.ok ? 0 : 50) - (r.bomConservation || 0) * 20;
          const hard = hardVerdict(r);
          attempts.push({
            shellThickness: cfg.thickness,
            detectTransitions: cfg.detectTransitions !== false,
            parts: r.parts.length,
            errors: r.finalState.errors.length,
            structural: r.finalState.structural,
            connectedComponents: r.finalState.comps,
            spanOk: r.spanGate.ok,
            bomConservation: +(r.bomConservation || 0).toFixed(4),
            score,
            hardOk: hard.ok,
            hardReasons: hard.reasons,
            cavitiesDropped: true,
          });
          safeCandidates.push({ r, score, hard });
        }
        const safePass = safeCandidates.filter((c) => c.hard.ok);
        if (safePass.length > 0) {
          selected = safePass.reduce((a, b) => (b.score < a.score ? b : a));
        } else {
          selected = safeCandidates.reduce((a, b) => (b.score < a.score ? b : a), safeCandidates[0]);
        }
        for (const c of candidates) for (const reason of c.hard.reasons) {
          const tag = `cavity-${reason}`;
          if (!hardFailReasons.includes(tag)) hardFailReasons.push(tag);
        }
      } else {
        // 没有可丢的 cavity（或多候选失败与 cavity 无关）→ 保持旧择优口径，但显式 fail-closed。
        selected = candidates.reduce((a, b) => (b.score < a.score ? b : a), candidates[0]);
        for (const c of candidates) for (const reason of c.hard.reasons) {
          if (!hardFailReasons.includes(reason)) hardFailReasons.push(reason);
        }
      }
    }
  }
  if (selected) best = selected.r;
  const hardOk = !!selected?.hard?.ok;
  if (fallingBack) {
    // 全部带 cavity 的候选都违反硬不变量 → 整批 cavity 作废（`cavitiesRejected: true`）。
    cavityRejections = mergeCavityRejections(
      ...candidates.map((c) => c.r.cavityRejections),
      ...priors.cavityBoxes.map((c) => ({
        id: c?.id ?? null,
        applied: false,
        removed: 0,
        reason: 'cavity-dropped-unsafe',
      })),
    );
  } else if (best) {
    cavityRejections = mergeCavityRejections(best.cavityRejections);
  }
  const cavitiesRejected = fallingBack || cavityRejections.length > 0;

  const finalParts = best.parts;
  const finalState = best.finalState;

  // ── BOM 守恒 ────────────────────────────────────────────────────────────────
  let bomStats = null;
  let bomUsage = null;
  if (bomInitial) {
    const used = new Map();
    for (const p of finalParts) used.set(p.part, (used.get(p.part) || 0) + 1);
    let provided = 0;
    let matched = 0;
    let outsideBom = 0;
    const providedObj = {};
    const usedObj = {};
    const remaining = {};
    const deficits = {};
    const surplus = {};
    for (const [k, qty] of bomInitial.entries()) {
      provided += qty;
      providedObj[k] = qty;
      const u = used.get(k) || 0;
      usedObj[k] = u;
      matched += Math.min(qty, u);
      remaining[k] = Math.max(0, qty - u);
      if (qty > u) surplus[k] = qty - u;
      if (u > qty) deficits[k] = u - qty;
    }
    for (const [k, u] of used.entries()) {
      if (!bomInitial.has(k)) { outsideBom += u; deficits[k] = u; usedObj[k] = u; }
    }
    bomStats = {
      provided,
      matched,
      conservationRate: provided > 0 ? +(matched / provided).toFixed(4) : 1,
      outsideBom,
    };
    bomUsage = {
      provided: providedObj,
      used: usedObj,
      remaining,
      deficits,
      surplus,
      conservationRate: bomStats.conservationRate,
    };
  }

  const familyHistogram = {};
  let finalBricks = 0;
  let finalPlates = 0;
  let finalSlopes = 0;
  for (const p of finalParts) {
    const def = cat.parts?.[p.part];
    const kind = def?.kind || 'unknown';
    familyHistogram[kind] = (familyHistogram[kind] || 0) + 1;
    if (kind === 'slope' || kind === 'cslope') finalSlopes++;
    else if ((def?.h ?? 3) === 1) finalPlates++;
    else finalBricks++;
  }

  const model = {
    meta: {
      name,
      front: '+z',
      visualHull: {
        dims: { xStuds: X, yPlates: Y, zStuds: Z },
        totalVoxels: voxelGrid.count(),
        fillRatio: voxelGrid.fillRatio(),
        partAccurate: true,
      },
    },
    parts: finalParts,
  };

  const stats = {
    totalVoxels: voxelGrid.count(),
    totalParts: finalParts.length,
    brickCount: finalBricks,
    plateCount: finalPlates,
    slopeCount: finalSlopes,
    edgeGuided: false,
    spanInvariant: {
      built: { xStuds: best.builtSpan.xStuds, zStuds: best.builtSpan.zStuds, yPlates: best.builtSpan.yPlates },
      target: best.targetSpan,
      ok: best.spanGate.ok,
      reasons: best.spanGate.reasons,
    },
    ...(bomUsage ? { bomUsage } : {}),
    partAccurate: {
      familyHistogram,
      hollowApplied: best.shell.removedVoxels > 0,
      alreadyHollow: best.shell.alreadyHollow,
      shellThickness: best.shell.shellThickness,
      shellVoxelsBefore: best.shell.before,
      shellVoxelsAfter: best.shell.after,
      bboxFillBefore: best.fillBefore,
      phaseOffset: best.phaseInfo.phase,
      phaseReason: best.phaseInfo.reason,
      ...(best.roofStarts.size ? { roofCourseStarts: [...best.roofStarts] } : {}),
      ...(best.inferredPlateLayers.length ? { inferredPlateLayers: best.inferredPlateLayers } : {}),
      plateLayers: best.courses.filter((c) => c.h === 1).length,
      surfaceHistogram: best.surface.histogram,
      shellAttempts: attempts,
      bom: bomStats,
      // 硬门禁总账（fail-closed 可见性）：`hardOk:false` 表示所有候选都没能满足
      // 「非空 / 单连通 / 接地」硬不变量，下游不得把它当成无错成功。
      hardGate: {
        ok: hardOk,
        reasons: hardFailReasons,
        inputVoxels,
        inputGrounded: inputHasGround,
        cavitiesDropped: fallingBack,
      },
      // observations v2 软先验的**实测生效情况**（没有 observations 时 `enabled: false`，
      // 其余字段一律 0 / 空数组 —— 绝不拿空值冒充「先验没用上」以外的意思）。
      observationPriors: priors
        ? {
          enabled: true,
          ...(local ? { scope: local.scope } : {}),
          surfaceHints: (priors.surfaceHints || []).length,
          surfaceHintHits: best.surface.hintHits || {},
          cavityBoxes: (priors.cavityBoxes || []).length,
          cavityVoxels: (best.shell.cavityVoxels || 0) + (best.cavityAfterPinholes?.removedVoxels || 0),
          cavities: best.shell.cavities || [],
          // 空腔硬不变量账目：被拒收的 / 被丢弃的 cavity 一律如实记录，绝不静默生效。
          cavitiesRejected,
          cavityRejections,
          snotHints: (priors.snotHints || []).length,
          preferredFamilies: (priors.preferredFamilies || []).map((f) => ({ family: f.family, h: f.h, weight: f.weight })),
          inventoryHints: (priors.inventoryHints || []).length,
          warnings: priorWarnings,
        }
        : { enabled: false, surfaceHints: 0, cavityBoxes: 0, cavityVoxels: 0, snotHints: 0, inventoryHints: 0, warnings: priorWarnings },
      // SNOT 侧装通道（Track B / B1.5）：`snotUnresolved` 是「试了但求不出零穿模解 / 加了会变差」
      // 而降级回朝上件的意图数——只报实测值，不拿它冒充「侧装已支持」。
      snot: best.snotStats,
      symmetry: best.gridSymmetry,
      symmetryRegularization: best.regularization,
      symmetryActivation: best.symmetryActivation,
      ...(best.completedPillarSpans ? { completedPillarSpans: best.completedPillarSpans } : {}),
      symmetryCourses: best.courses.filter((course) => course.symmetry).map((course) => ({
        course: course.course,
        y: course.y,
        h: course.h,
        xMirrorIoU: course.symmetry.xMirrorIoU,
        zMirrorIoU: course.symmetry.zMirrorIoU,
        fourWayScore: course.symmetry.fourWayScore,
        symmetryGroups: course.symmetryGroups || 0,
        symmetryPlacements: course.symmetryPlacements || 0,
      })),
      snotUnresolved: best.snotStats?.unresolved ?? 0,
      audit: {
        errors: finalState.errors.length,
        structuralCodes: finalState.warnings.filter((w) => STRUCTURAL_CODES.has(w.code)).map((w) => ({ code: w.code, msg: String(w.msg || "").slice(0, 140), parts: (w.parts || w.ids || []).slice(0, 8) })),
        structural: finalState.structural,
        connectedComponents: finalState.comps,
      },
      preRepairFamilyHistogram: best.preRepairHist,
      auditBeforeRepair: {
        errors: best.preRepairState.errors.length,
        errorCodes: [...new Set(best.preRepairState.errors.map((e) => e.code))],
        structural: best.preRepairState.structural,
        connectedComponents: best.preRepairState.comps,
      },
    },
  };

  return { parts: finalParts, model, courses: best.courses, stats };
}

export { CANONICAL_BY_SHAPE, detectIsolatedColumns, refineCourses, aggregateCourseSurface };
