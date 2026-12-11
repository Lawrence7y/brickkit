/**
 * @fileoverview 竖直课程相位与板层定位（B1.2）。
 *
 * 背景（计划 §2.6、§2.7、§3 R3/R6）：现有 `fitHullToParts` 把所有课程硬钉在 `y % 3 === 0`，
 * 并且**只在顶部余数**补 1 片板层（`remainderPlates = Y - 3*⌊Y/3⌋`，灯笼 Y=36 → 0 块）。
 * 实测真值里：灯笼 72/88、cottage 60/77 的砖层落在 `y % 3 === 1`（= 1 片底板 + 从 y=1 起的砖列），
 * 且真值有 23 / 8 / 63 件 h=1 的板件（端盖、法兰、裙甲、托板）——这些在旧管线里**结构性丢失**。
 *
 * 本模块给出三件事（全部纯函数）：
 *   · `estimatePhase`  —— 首个砖课程的 y 偏移（0|1|2）。**无证据时恒为 0**（保护默认行为）。
 *   · `findPlateLayers`—— 识别竖直孤立薄层、底部外沿和中间过渡层。
 *   · `segmentCourses` —— 把 0..Y-1 切成 `{y, h, kind}` 课程序列（砖课程 3 片、板课程 1 片）。
 *
 * 判据刻意保守：**不得**仅凭「层高 1 片」判板层——实心体里任意相邻 1 片都满足，
 * 必须有「上下皆空」或「足迹严格外扩」这类结构证据。
 */

const BRICK_H = 3;
const PLATE_H = 1;

/**
 * 足迹游程的默认 Jaccard 阈值。
 *
 * 实测（灯笼 / cottage / mecha 三模型）：阈值 0.9 时**几乎每一层**都被判成过渡层
 * （灯笼 36 片 → 27 个课程、550 件），因为剥壳后的足迹本来就逐层抖动；
 * 0.7 能把「厚实体的缓慢收窄」（灯笼：相邻层 Jaccard 0.71~1.00）与
 * 「真薄片层」（mecha：相邻层 Jaccard 0.33~0.67）分开。
 */
export const DEFAULT_TRANSITION_JACCARD = 0.7;

function gridDims(grid) {
  return {
    X: Math.max(1, Math.round(grid.xStuds ?? grid.dims?.xStuds ?? 1)),
    Y: Math.max(1, Math.round(grid.yPlates ?? grid.dims?.yPlates ?? 1)),
    Z: Math.max(1, Math.round(grid.zStuds ?? grid.dims?.zStuds ?? 1)),
  };
}

function occ(grid, X, Y, Z, x, y, z) {
  if (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) return 0;
  return grid.data[(y * Z + z) * X + x] ? 1 : 0;
}

/**
 * 逐层竖直邻接统计。
 * @returns {Array<{y:number, occ:number, isolated:number, topOnly:number, bottomOnly:number,
 *   verticalRepeat:number, footprint:Uint8Array, cells:number}>}
 */
export function analyzeLayers(grid) {
  const { X, Y, Z } = gridDims(grid);
  const rows = [];
  for (let y = 0; y < Y; y++) {
    const footprint = new Uint8Array(X * Z);
    let n = 0, isolated = 0, topOnly = 0, bottomOnly = 0, verticalRepeat = 0;
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        if (!occ(grid, X, Y, Z, x, y, z)) continue;
        footprint[z * X + x] = 1;
        n++;
        const up = occ(grid, X, Y, Z, x, y + 1, z);
        const dn = occ(grid, X, Y, Z, x, y - 1, z);
        if (!up && !dn) isolated++;
        else if (!up) topOnly++;
        else if (!dn) bottomOnly++;
        if (up || dn) verticalRepeat++;
      }
    }
    rows.push({ y, occ: n, isolated, topOnly, bottomOnly, verticalRepeat,
      verticalRepeatRatio: n > 0 ? verticalRepeat / n : 0, footprint, cells: n });
  }
  return rows;
}

/** Find short, paired lateral flares around a continuous core. */
export function findLateralPlateLayers(grid) {
  const { X, Y, Z } = gridDims(grid);
  const sections = analyzeLayers(grid);
  const plateLayers = new Set();
  for (const axis of ['x', 'z']) {
    const span = axis === 'x' ? X : Z;
    const across = axis === 'x' ? Z : X;
    const section = sections.map(({ footprint }) => {
      const width = new Uint16Array(span);
      for (let z = 0; z < Z; z++) for (let x = 0; x < X; x++) {
        width[axis === 'x' ? x : z] += footprint[z * X + x];
      }
      return { width, lo: width.findIndex(Boolean), hi: width.findLastIndex(Boolean) };
    });
    for (let start = 2; start < Y - 2; start++) {
      const base = section[start - 1];
      const below = section[start - 2];
      if (base.lo < 0 || base.hi - base.lo < 2 || base.lo !== below.lo || base.hi !== below.hi) continue;
      const baseFootprint = sections[start - 1].footprint;
      const isPairedFlare = (y) => {
        const { lo, hi, width } = section[y];
        const left = base.lo - lo;
        const right = hi - base.hi;
        if (left < 2 || right < 2 || Math.abs(left - right) > 1) return false;
        // Each wing is a narrow strip in the direction across the spine. A
        // widened full-width course is evidence of a platform, not a wing.
        const wing = (from, to) => width.slice(from, to).every((n) => n >= 2 && n <= across / 2);
        if (!wing(lo, base.lo) || !wing(base.hi + 1, hi + 1)) return false;
        const footprint = sections[y].footprint;
        return baseFootprint.every((n, i) => !n || footprint[i]);
      };
      if (!isPairedFlare(start)) continue;
      let end = start + 1;
      while (end < Y && isPairedFlare(end)) end++;
      if (end - start < 2 || end - start > 2 * BRICK_H) continue;
      // A tapered tip can disappear asymmetrically in one slice. Require the
      // core-width section to resume before treating the widening as local.
      const closes = section.slice(end, end + 2).some(({ lo, hi }) => lo >= base.lo && hi >= lo && hi - lo <= base.hi - base.lo);
      if (!closes) continue;
      for (let y = start; y < end; y++) plateLayers.add(y);
    }
  }
  return [...plateLayers].sort((a, b) => a - b);
}

/** A 的足迹是否**严格包含** B 的足迹（A ⊋ B）。 */
function strictlyContains(a, b) {
  let extra = 0;
  for (let i = 0; i < a.length; i++) {
    if (b[i] && !a[i]) return false;
    if (a[i] && !b[i]) extra++;
  }
  return extra > 0;
}

/**
 * 估计首个砖课程的竖直相位（0 | 1 | 2）。
 *
 * 只有拿到**证据**才返回非 0：
 *   · `opts.thicknessMode === 1`（调用方显式声明「底部有 1 片底板」）；
 *   · `opts.catalogIndex` + `opts.bom` 里存在 h=1 的板件（真实库存里有板，底部就该是板）；
 *   · 底层足迹**严格包含**上一层足迹（实拍确实有底板外沿 / 法兰）。
 *
 * @param {object} grid
 * @param {object} [opts]
 * @param {number} [opts.yPlates]
 * @param {Map<string,number>|null} [opts.bom]
 * @param {object|null} [opts.catalogIndex]
 * @param {number} [opts.thicknessMode]
 * @returns {{phase:number, reason:string, evidence:object}}
 */
export function estimatePhase(grid, opts = {}) {
  const evidence = {
    thicknessMode: opts.thicknessMode ?? null,
    bomHasPlates: false,
    bottomFlange: false,
  };

  if (Number(opts.thicknessMode) === 1) {
    return { phase: 1, reason: 'thickness-mode-hint', evidence };
  }

  const bom = opts.bom instanceof Map ? opts.bom : null;
  if (bom && opts.catalogIndex && typeof opts.catalogIndex.get === 'function') {
    for (const [id, qty] of bom.entries()) {
      if (!(qty > 0)) continue;
      const entry = opts.catalogIndex.get(id);
      if (entry && entry.kind === 'plate' && entry.h === PLATE_H) { evidence.bomHasPlates = true; break; }
    }
  }

  const layers = analyzeLayers(grid);
  const bottom = layers[0];
  const above = layers[1];
  if (bottom && above && bottom.occ > 0 && above.occ > 0 && strictlyContains(bottom.footprint, above.footprint)) {
    evidence.bottomFlange = true;
  }

  if (evidence.bomHasPlates && evidence.bottomFlange) {
    return { phase: 1, reason: 'bom-plates+bottom-flange', evidence };
  }
  if (evidence.bomHasPlates) {
    return { phase: 1, reason: 'bom-contains-plates', evidence };
  }
  if (evidence.bottomFlange) {
    return { phase: 1, reason: 'bottom-flange', evidence };
  }
  return { phase: 0, reason: 'no-evidence', evidence };
}

function taperEndAbove(layers, y) {
  // 两次内收才足以区分屋坡和单个台阶。允许每个台阶持续一整砖高。
  let reductions = 0;
  let lastReduction = y;
  for (let py = y + 1; py <= lastReduction + BRICK_H + (reductions === 0 ? 1 : 0); py++) {
    const prev = layers[py - 1], row = layers[py];
    if (!row?.occ || row.occ > prev.occ) break;
    if (row.occ === prev.occ) {
      if (footprintJaccard(prev.footprint, row.footprint) !== 1) break;
      continue;
    }
    if (!strictlyContains(prev.footprint, row.footprint)) break;
    lastReduction = py;
    reductions++;
  }
  return reductions >= 2 ? lastReduction : null;
}

function coveredOpening(row, below, width) {
  // 从足迹边界漫游空格，仅统计下方四周封闭且被当前层盖住的开口。
  const floor = below.footprint;
  const outside = new Uint8Array(floor.length);
  const queue = [];
  const visit = (i) => {
    if (floor[i] || outside[i]) return;
    outside[i] = 1;
    queue.push(i);
  };
  for (let x = 0; x < width; x++) {
    visit(x);
    visit(floor.length - width + x);
  }
  for (let i = 0; i < floor.length; i += width) {
    visit(i);
    visit(i + width - 1);
  }
  for (const i of queue) {
    const x = i % width;
    if (x > 0) visit(i - 1);
    if (x < width - 1) visit(i + 1);
    if (i >= width) visit(i - width);
    if (i + width < floor.length) visit(i + width);
  }
  let covered = 0;
  for (let i = 0; i < floor.length; i++) {
    if (row.footprint[i] && !floor[i] && !outside[i]) covered++;
  }
  return covered / row.occ;
}

function detectPlateLayers(layers, width, opts) {
  const minIsolatedRatio = Number.isFinite(Number(opts.minIsolatedRatio))
    ? Number(opts.minIsolatedRatio)
    : 0.6;
  const minFlangeRatio = 0.15;
  const out = [];
  for (const row of layers) {
    if (row.occ === 0) continue;
    const below = layers[row.y - 1], above = layers[row.y + 1];
    const ratio = row.isolated / row.occ;
    if (below?.occ && above?.occ && (row.occ - below.occ) / row.occ >= minFlangeRatio
      && strictlyContains(row.footprint, below.footprint)) {
      const taperEnd = taperEndAbove(layers, row.y);
      if (ratio >= minFlangeRatio && strictlyContains(row.footprint, above.footprint)) {
        out.push({ y: row.y, reason: 'interior-flange', coverage: +ratio.toFixed(4), taperEnd });
        continue;
      }
      // 盖住下方空腔的过渡层可能与第一层坡体足迹相同，没有上下皆空的外挑。
      // 上方须连续收窄，且新盖住的面积须足够大。支柱之间的外部空隙不算空腔。
      if (taperEnd !== null && row.bottomOnly / row.occ >= minFlangeRatio) {
        const coverage = coveredOpening(row, below, width);
        if (coverage >= minFlangeRatio) {
          out.push({ y: row.y, reason: 'taper-base', coverage: +coverage.toFixed(4), taperEnd });
          continue;
        }
      }
    }
    if (ratio >= minIsolatedRatio) {
      out.push({ y: row.y, reason: 'isolated-slab', coverage: +ratio.toFixed(4) });
    } else if (row.y === 0 && above?.occ && strictlyContains(row.footprint, above.footprint)) {
      out.push({ y: 0, reason: 'base-flange', coverage: 1 });
    }
  }
  return out;
}

/**
 * 找出竖直孤立薄层、底部外沿与有独立外挑或上方连续收窄的中间过渡层。
 * 全实心且相邻层足迹相同的网格返回 `[]`。
 *
 * @returns {Array<{y:number, reason:string, coverage:number}>}
 */
export function findPlateLayers(grid, opts = {}) {
  return detectPlateLayers(analyzeLayers(grid), gridDims(grid).X, opts)
    .map(({ y, reason, coverage }) => ({ y, reason, coverage }));
}

/**
 * 找出「足迹突变」的过渡层：与上一层或下一层的足迹 Jaccard 相似度低于阈值。
 *
 * 这类层在实物里通常是**法兰 / 裙甲 / 托板**——它们只占 1 片厚，却把上下两段不同截面的
 * 结构接在一起。用 3 片砖去铺它会凭空多出两片高度并把上下两段错开。
 *
 * @param {object} grid
 * @param {number} [minJaccard=0.9]
 * @returns {Array<{y:number, reason:string, similarity:number}>}
 */
export function findTransitionLayers(grid, minJaccard = DEFAULT_TRANSITION_JACCARD) {
  const { X, Y, Z } = gridDims(grid);
  const fp = (y) => {
    const s = new Set();
    for (let z = 0; z < Z; z++) for (let x = 0; x < X; x++) if (occ(grid, X, Y, Z, x, y, z)) s.add(z * X + x);
    return s;
  };
  const jaccard = (a, b) => {
    if (a.size === 0 && b.size === 0) return 1;
    let inter = 0;
    for (const k of a) if (b.has(k)) inter++;
    return inter / Math.max(1, a.size + b.size - inter);
  };
  const sets = [];
  for (let y = 0; y < Y; y++) sets.push(fp(y));
  const out = [];
  for (let y = 0; y < Y; y++) {
    if (sets[y].size === 0) continue;
    const down = y > 0 ? jaccard(sets[y], sets[y - 1]) : 1;
    const up = y < Y - 1 ? jaccard(sets[y], sets[y + 1]) : 1;
    const sim = Math.min(down, up);
    if (sim < minJaccard) out.push({ y, reason: 'footprint-transition', similarity: +sim.toFixed(4) });
  }
  return out;
}

export function inferCourseHeights(grid, opts = {}) {
  const { Y } = gridDims(grid);
  const layers = analyzeLayers(grid);
  const threshold = Number.isFinite(Number(opts.transitionJaccard))
    ? Number(opts.transitionJaccard)
    : DEFAULT_TRANSITION_JACCARD;
  const requested = Array.isArray(opts.heights) && opts.heights.length
    ? opts.heights.map((h) => Math.round(Number(h))).filter((h) => h >= 1 && h <= 5)
    : [5, 3, 2, 1];
  const out = [];
  const seen = new Set();
  const sameEnough = (a, b) => footprintJaccard(a.footprint, b.footprint) >= threshold;
  for (let y = 0; y < Y; y++) {
    if (seen.has(y) || !layers[y]?.occ) continue;
    for (const h of requested) {
      if (h <= 1 || y + h > Y) continue;
      const rows = layers.slice(y, y + h);
      if (rows.some((row) => !row || row.occ === 0)) continue;
      let stable = true;
      for (let i = 1; i < rows.length; i++) {
        if (!sameEnough(rows[i - 1], rows[i])) { stable = false; break; }
      }
      if (!stable) continue;
      out.push({ y, h, reason: h >= 5 ? 'repeated-vertical-profile' : 'stable-course-profile',
        coverage: +(rows.reduce((n, row) => n + row.occ, 0) / Math.max(1, rows.length * Math.max(...rows.map((row) => row.occ)))).toFixed(4) });
      for (let py = y; py < y + h; py++) seen.add(py);
      break;
    }
  }
  return out;
}

/** 两层足迹的 Jaccard 相似度（位图口径，零分配）。 */
function footprintJaccard(a, b) {
  let inter = 0;
  let union = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i] ? 1 : 0;
    const bv = b[i] ? 1 : 0;
    if (av && bv) inter++;
    if (av || bv) union++;
  }
  if (union === 0) return 1;
  return inter / union;
}

/**
 * 把 0..Y-1 切成课程序列。
 *
 * **为什么不是「足迹一变就把两侧都标成板层」**（旧实现，实测把灯笼 36 片切出 27 个课程、
 * 550 件）：一个足迹变化的两侧层各被标一次，于是 3 片砖课程被从中间劈开，
 * 上下两段都被追成 1 片板层。壳层的足迹本来就逐层抖动（雕刻噪声 + 剥壳），
 * 于是几乎**每一层**都成了板层。
 *
 * 现在按**足迹游程（run）**分组：
 *   · 连续且足迹 Jaccard ≥ `transitionJaccard` 的层归同一个 run；
 *   · run 长度 ≥ 3 → 从 run 起点按 3 片一组切砖课程，余数（1~2 片）降级成板课程；
 *   · run 长度 1~2（上下足迹都不同）→ 整段都是板课程（这才是真正的法兰 / 托板 / 薄片层）。
 *
 * 砖课程边界先对齐 `opts.phase`（来自 `estimatePhase`）；检出中间过渡板之后从其上方重新起算。
 * 必要时在 run 头部补 `pad` 片板课程，且只在余下部分还能放一个完整砖课程时补。
 *
 * @param {object} grid
 * @param {object} [opts]
 * @param {number} [opts.yPlates]
 * @param {number[]} [opts.forcePlateLayers] 强制板层的 y 列表
 * @param {boolean} [opts.detectTransitions=true] 是否启用足迹游程判据（关闭则全部非空层归一个 run）
 * @param {number} [opts.transitionJaccard=0.8] 足迹相似度阈值
 * @param {number} [opts.phase=0] 砖课程相位（0|1|2）
 * @param {boolean} [opts.splitThinRuns] 把 3 片游程拆成 3 个板课程（缺省：按 `thinRunRatio ≥ 0.5` 自动判）
 * @param {Map<string,number>|null} [opts.bom]
 * @param {object|null} [opts.catalogIndex]
 * @param {number[]} [opts.roofCourseStarts] Starts of complete roof terraces observed before shell carving
 * @param {number[]} [opts.roofEavePlates] Observed one-plate transitions immediately below roof terraces
 * @returns {{courses:Array<{y:number,h:number,kind:'brick'|'plate',reason:string}>, phase:number,
 *   plateLayers:number[]}}
 */
export function segmentCourses(grid, opts = {}) {
  const { X, Y } = gridDims(grid);
  const layers = analyzeLayers(grid);
  const forced = new Set((opts.forcePlateLayers || []).map((v) => Math.round(Number(v))).filter((v) => Number.isFinite(v)));
  const roofStarts = new Set((opts.roofCourseStarts || []).filter((y) => Number.isInteger(y) && y >= 0
    && y + BRICK_H <= Y && opts.splitThinRuns !== true
    && layers.slice(y, y + BRICK_H).every((row) => row.occ && !forced.has(row.y))));
  const roofLayers = new Set([...roofStarts].flatMap((y) => [y, y + 1, y + 2]));
  const roofBoundaries = new Set([...roofStarts].flatMap((y) => [y, y + BRICK_H]));
  const detected = detectPlateLayers(layers, X, opts).filter(({ y }) => !roofLayers.has(y));
  const plateSet = new Set(detected.map((d) => d.y));
  for (const y of opts.roofEavePlates || []) {
    if (layers[y]?.occ && roofStarts.has(y + 1) && !roofLayers.has(y)) plateSet.add(y);
  }
  for (const y of forced) plateSet.add(y);
  const transitionPlates = new Set();
  const taperTransitionPlates = new Set();
  const taperLayers = new Set();
  for (const { y, taperEnd } of detected) {
    if (taperEnd === undefined) continue;
    transitionPlates.add(y);
    if (taperEnd !== null) {
      taperTransitionPlates.add(y);
      // 屋坡的台阶可能跨越课程序列中的任意层，不能拿它们直接切断砖课程。
      for (let py = y + 2; py <= taperEnd; py++) taperLayers.add(py);
    }
  }

  const useRuns = opts.detectTransitions !== false;
  const threshold = Number.isFinite(Number(opts.transitionJaccard))
    ? Number(opts.transitionJaccard)
    : DEFAULT_TRANSITION_JACCARD;
  const phase = Number.isFinite(Number(opts.phase)) ? (((Math.round(Number(opts.phase)) % BRICK_H) + BRICK_H) % BRICK_H) : 0;
  const structuralHints = opts.preferStructuralHeights === true
    ? new Map(inferCourseHeights(grid, { heights: opts.courseHeights, transitionJaccard: threshold })
      .map((hint) => [hint.y, hint]))
    : new Map();

  // ① 足迹游程
  //   · `detectTransitions !== false`：相邻两层足迹 Jaccard ≥ 阈值则归同一个 run。
  //     比的是**相邻层**（而不是 run 的首层）——否则缓慢收窄的厚实体会被逐层判成新 run。
  //   · `detectTransitions === false`：所有连续非空层归一个 run（纯 3 片分组）。
  const runs = [];
  let prev = null;
  for (let y = 0; y < Y; y++) {
    const row = layers[y];
    if (!row || row.occ === 0) { prev = null; continue; }
    if (prev && prev.y1 === y - 1 && !roofBoundaries.has(y)
      && (!useRuns || roofLayers.has(y) || taperLayers.has(y) || footprintJaccard(prev.fp, row.footprint) >= threshold)) {
      prev.y1 = y;
      prev.len++;
      prev.fp = row.footprint;
      continue;
    }
    prev = { y0: y, y1: y, len: 1, fp: row.footprint };
    runs.push(prev);
  }

  // ② run → 课程
  const courses = [];
  const thinRuns = runs.filter((r) => r.len < BRICK_H).length;
  const thinRunRatio = runs.length > 0 ? thinRuns / runs.length : 0;
  // 「薄层建成」的判据：过半的足迹游程不足一个砖课程高。
  // 实测这个比值在三模型上分不开（灯笼 t=1 是 0.50、mecha t=0 是 0.43），
  // 所以**默认不自动开**——只有调用方显式 `splitThinRuns: true` 才把 3 片游程拆成 3 个板课程。
  // 保留这条通路是为了让「薄层模型」可被显式重建，而不是拿一个分不开的统计量去赌。
  const splitThinRuns = opts.splitThinRuns === true;
  let activePhase = phase;
  for (const run of runs) {
    let y = run.y0;
    while (y <= run.y1) {
      if (roofStarts.has(y)) {
        courses.push({ y, h: BRICK_H, kind: 'brick', reason: 'roof-terrace' });
        y += BRICK_H;
        continue;
      }
      if (plateSet.has(y)) {
        const prevCourse = courses.length ? courses[courses.length - 1] : null;
        courses.push({ y, h: PLATE_H, kind: 'plate', reason: forced.has(y) ? 'forced' : 'detected' });
        // 仅当该过渡板紧接整砖课程之后或上方直接起连续屋坡时才重置相位；
        // 若它已处于多片连续薄板带中（如紧接 h=1 环臂之后），保持原相位以免整段上方立柱错相 1 片。
        if (transitionPlates.has(y)
          && (taperTransitionPlates.has(y) || !prevCourse || prevCourse.h === BRICK_H)) {
          activePhase = (y + PLATE_H) % BRICK_H;
        }
        y += PLATE_H;
        continue;
      }
      const structural = structuralHints.get(y);
      if (structural && structural.h > BRICK_H && y + structural.h - 1 <= run.y1
        && Array.from({ length: structural.h }, (_, k) => y + k).every((py) => !plateSet.has(py))) {
        courses.push({ y, h: structural.h, kind: 'brick', reason: structural.reason });
        y += structural.h;
        continue;
      }
      // 相位对齐：把砖课程起点推到最近的有效相位。
      const pad = (((activePhase - y) % BRICK_H) + BRICK_H) % BRICK_H;
      if (pad > 0 && !splitThinRuns) {
        let free = 0;
        for (let k = 0; k < pad && y + k <= run.y1 && !plateSet.has(y + k); k++) free++;
        if (free === pad && (run.y1 - (y + pad) + 1) >= BRICK_H) {
          for (let k = 0; k < pad; k++) courses.push({ y: y + k, h: PLATE_H, kind: 'plate', reason: `phase-pad-${pad}` });
          y += pad;
          continue;
        }
      }
      let h = 0;
      while (y + h <= run.y1 && h < BRICK_H && !plateSet.has(y + h)) h++;
      if (h === BRICK_H && splitThinRuns) {
        for (let k = 0; k < BRICK_H; k++) courses.push({ y: y + k, h: PLATE_H, kind: 'plate', reason: 'thin-run-split' });
        y += BRICK_H;
      } else if (h === BRICK_H) {
        courses.push({ y, h: BRICK_H, kind: 'brick', reason: run.len >= BRICK_H ? 'full-course' : 'run-course' });
        y += BRICK_H;
      } else if (h > 0) {
        // run 尾部余数（1~2 片）：没有任何砖是 1~2 片高的，只能是板课程。
        for (let k = 0; k < h; k++) {
          courses.push({ y: y + k, h: PLATE_H, kind: 'plate', reason: `remainder-${h}` });
        }
        y += h;
      } else {
        y++;
      }
    }
  }

  // ③ 合并连续 3 片「非强制、非结构检出」的剥壳壁面抖动余数板（仅当 opts.coalesceJitter === true，即经过空心剥壳的实体）：
  // 剥壳后的 1 格薄壁常因雕刻边界 1 格抖动把完整 3 片砖层劈成 `1+2`/`2+1` 短游程（如 lantern y=19..21 / 28..30）；
  // 而天然稀疏/非剥壳模型（如 mecha）的薄层多为真实阶梯板层，不应合并。
  if (opts.coalesceJitter === true && !splitThinRuns && courses.length >= BRICK_H) {
    const merged = [];
    let i = 0;
    while (i < courses.length) {
      if (i + 2 < courses.length) {
        const a = courses[i], b = courses[i + 1], c = courses[i + 2];
        const canMerge = a.kind === 'plate' && b.kind === 'plate' && c.kind === 'plate'
          && b.y === a.y + 1 && c.y === a.y + 2
          && a.reason !== 'forced' && a.reason !== 'detected'
          && b.reason !== 'forced' && b.reason !== 'detected'
          && c.reason !== 'forced' && c.reason !== 'detected';
        if (canMerge) {
          const la = layers[a.y], lb = layers[b.y], lc = layers[c.y];
          const fa = la?.footprint, fb = lb?.footprint, fc = lc?.footprint;
          const minOcc = Math.min(la?.occ || 0, lb?.occ || 0, lc?.occ || 0);
          const maxOcc = Math.max(la?.occ || 0, lb?.occ || 0, lc?.occ || 0);
          if (fa && fb && fc && minOcc >= 4 && maxOcc > 0 && (minOcc / maxOcc) >= 0.50
            && footprintJaccard(fa, fb) >= 0.55 && footprintJaccard(fb, fc) >= 0.55) {
            merged.push({ y: a.y, h: BRICK_H, kind: 'brick', reason: 'coalesced-jitter' });
            i += 3;
            continue;
          }
        }
      }
      merged.push(courses[i]);
      i++;
    }
    courses.length = 0;
    courses.push(...merged);
  }

  const firstBrick = courses.find((c) => c.kind === 'brick');
  const outPhase = firstBrick ? ((firstBrick.y % BRICK_H) + BRICK_H) % BRICK_H : 0;
  return { courses, phase: outPhase, plateLayers: [...plateSet].sort((a, b) => a - b), thinRunRatio, splitThinRuns,
    heightHints: [...structuralHints.values()] };
}
