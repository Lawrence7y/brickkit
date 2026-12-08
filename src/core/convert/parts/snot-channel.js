/**
 * @fileoverview SNOT 侧装通道（Track B / B1.5 的 `up !== '+y'` 分支）。
 *
 * ## 为什么需要它
 *
 * 计划 §3 R5：自动管线全仓**没有任何 `up:` / `snot` 的产出**。真值里 mecha 有 12 件 snot
 * （`22885` / `30414` / `4070` / `99206`）、6 件 barplate、6 件 clip——它们全部靠**侧向扣合**
 * 挂在主体上。而 `part-accurate-fitter` 的逐课程铺砌是纯「朝上 1 格网格」范式：
 * 凡是**正下方没有件顶住**的体素（悬挑 / 侧裙 / 外挂装甲）都铺不上，只能整片丢掉。
 *
 * 本模块把这些「只能侧向固定」的体素交给 SNOT 通道：
 *   1. 先放一块**侧凸点核心砖**（`87087` / `11211` / `4733` / `22885`，或括号支架
 *      `99780` / `99781` / `36840`）到悬挑格旁边的已落位件上；
 *   2. 再用 `builder.attachSnotCladding(coreId, layers, { dir })` 把侧装甲逐层扣到核心砖的
 *      侧凸点上——`snot` 层级（0 / 1 / …）由该原语**自动按层号回写**，本模块不手写；
 *   3. 只有当新件真的盖住了至少一个原本铺不上的体素、且整机 `validate` 不变差时才保留。
 *
 * ## 硬约束（AGENTS.md 四大红线）
 *
 * · **禁止手算侧装小数坐标**：核心砖走 `builder.place({ near })`（内部 `findCandidates` +
 *   `snapPart` 真算坐标 + 3D 穿模复查），侧装甲走 `attachSnotCladding`（内部 `snapPart`）。
 *   本模块**不产出任何 `at` 数值**，只产出「在哪个已落位件附近、朝哪个方向、挂几层」这样的
 *   **意图**，坐标一律由既有扣合原语求解。
 * · **SNOT 层级铁律**：第一层侧装件 `snot: 0`，第二层 `snot: 1`……由 `attachSnotCladding`
 *   按 `layers` 下标回写，本模块不覆盖。
 * · **零穿模**：每个候选落位都经 `builder` 的 `firstCollision` 复查；收尾再对整机跑一次
 *   `validate({ seamAudit, motionAudit })`，**只要比不加 SNOT 更差就整体回滚**。
 * · **优雅降级**：求不出无穿模解、或者加了之后结构审计变差，就整条意图放弃，
 *   那些体素维持「铺不上」的状态（等价于今天的朝上件行为），并把次数如实计进
 *   `stats.snotUnresolved`——绝不硬塞一个穿模/悬空的件进模型。
 *
 * 本模块是纯函数：只读传入的网格 / 目录 / BOM，不读盘、不改任何既有阈值。
 */

import { createBuilder } from '../../builder.js';
import { validate, partBoxes, partConnectors } from '../../core.js';
import { detectGridSymmetry, symmetryAxes } from './symmetry-tiler.js';

/** 侧凸点核心砖（第一层侧装件直接扣在它们的侧凸点上）。 */
export const SNOT_CORE_PARTS = Object.freeze(['87087', '11211', '4733', '22885']);

/** 括号支架（倒顺支架）：同样带侧凸点，可作为核心件的替代。 */
export const SNOT_BRACKET_PARTS = Object.freeze(['99780', '99781', '36840']);

/** 侧装甲候选（板件：有底孔可扣侧凸点）。按「小件优先」排序——外挂装甲通常很薄。 */
export const SNOT_CLADDING_PARTS = Object.freeze(['3023', '3024', '3022', '3710', '3020']);

/** 结构审计码（与 `part-accurate-fitter.js` / `vh-diagnose.js` 同集合）。 */
const STRUCTURAL_CODES = new Set([
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
]);

const SIDE_DIRS = ['+x', '-x', '+z', '-z'];
const DIR_VEC = { '+x': [1, 0], '-x': [-1, 0], '+z': [0, 1], '-z': [0, -1] };

function gridDims(grid) {
  return {
    X: Math.max(1, Math.round(grid.xStuds ?? grid.dims?.xStuds ?? 1)),
    Y: Math.max(1, Math.round(grid.yPlates ?? grid.dims?.yPlates ?? 1)),
    Z: Math.max(1, Math.round(grid.zStuds ?? grid.dims?.zStuds ?? 1)),
  };
}

function occ(grid, x, y, z) {
  const { X, Y, Z } = gridDims(grid);
  if (x < 0 || x >= X || y < 0 || y >= Y || z < 0 || z >= Z) return 0;
  return grid.data[(y * Z + z) * X + x] ? 1 : 0;
}

/** 零件在凸点网格上的占位矩形（按目录 `size` / `h` 与 `rot` 推；侧装件返回 null）。 */
function footprintOf(part, cat) {
  const def = cat.parts?.[part.part];
  if (!def || !Array.isArray(def.size)) return null;
  if (part.up && part.up !== '+y') return null;
  const rot = (((Math.round((part.rot || 0) / 90) * 90) % 360) + 360) % 360;
  const [sx, sz] = def.size;
  const [w, d] = rot % 180 === 0 ? [sx, sz] : [sz, sx];
  const h = def.h ?? 3;
  return { x0: part.at[0], x1: part.at[0] + w, z0: part.at[2], z1: part.at[2] + d, y0: part.at[1], y1: part.at[1] + h };
}

/** 已被现有零件覆盖的体素掩膜（朝上件按占位矩形；侧装件按 partBoxes 的 AABB）。 */
function buildCoveredMask(grid, parts, cat) {
  const { X, Y, Z } = gridDims(grid);
  const covered = new Uint8Array(X * Y * Z);
  const mark = (x0, x1, y0, y1, z0, z1) => {
    for (let y = Math.max(0, Math.floor(y0)); y < Math.min(Y, Math.ceil(y1)); y++) {
      for (let z = Math.max(0, Math.floor(z0)); z < Math.min(Z, Math.ceil(z1)); z++) {
        for (let x = Math.max(0, Math.floor(x0)); x < Math.min(X, Math.ceil(x1)); x++) {
          covered[(y * Z + z) * X + x] = 1;
        }
      }
    }
  };
  for (const p of parts) {
    const fp = footprintOf(p, cat);
    if (fp) { mark(fp.x0, fp.x1, fp.y0, fp.y1, fp.z0, fp.z1); continue; }
    const def = cat.parts?.[p.part];
    if (!def) continue;
    let boxes = null;
    try { boxes = partBoxes(p, def); } catch { boxes = null; }
    if (!Array.isArray(boxes)) continue;
    for (const b of boxes) {
      const x0 = b.x0 ?? b[0], x1 = b.x1 ?? b[1];
      const y0 = b.y0 ?? b[2], y1 = b.y1 ?? b[3];
      const z0 = b.z0 ?? b[4], z1 = b.z1 ?? b[5];
      mark(x0, x1, y0, y1, z0, z1);
    }
  }
  return covered;
}

/**
 * 找出「只能侧向固定」的体素：网格里有料、没有任何已落位件覆盖、且**正下方没有料**。
 *
 * 这正是 `part-accurate-fitter` 的朝上铺砌结构性铺不上的那批格（悬挑 / 侧裙 / 外挂装甲）。
 *
 * @returns {Array<{x:number,y:number,z:number}>}（按 y → z → x 升序，确定性）
 */
export function findOverhangCells(grid, parts, cat) {
  const { X, Y, Z } = gridDims(grid);
  const covered = buildCoveredMask(grid, parts, cat);
  const out = [];
  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        if (!occ(grid, x, y, z)) continue;
        if (covered[(y * Z + z) * X + x]) continue;
        if (occ(grid, x, y - 1, z)) continue;      // 下方有料 → 朝上铺砌能处理
        out.push({ x, y, z });
      }
    }
  }
  return out;
}

/** 6 邻域聚类（确定性：按出现顺序做种子，成员按 y→z→x 排序）。 */
function clusterCells(cells) {
  const key = (c) => `${c.x},${c.y},${c.z}`;
  const byKey = new Map(cells.map((c) => [key(c), c]));
  const seen = new Set();
  const clusters = [];
  for (const seed of cells) {
    if (seen.has(key(seed))) continue;
    const group = [];
    const stack = [seed];
    seen.add(key(seed));
    while (stack.length) {
      const cur = stack.pop();
      group.push(cur);
      for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]) {
        const nb = byKey.get(`${cur.x + dx},${cur.y + dy},${cur.z + dz}`);
        if (!nb || seen.has(key(nb))) continue;
        seen.add(key(nb));
        stack.push(nb);
      }
    }
    group.sort((a, b) => (a.y - b.y) || (a.z - b.z) || (a.x - b.x));
    clusters.push(group);
  }
  clusters.sort((a, b) => b.length - a.length || (a[0].y - b[0].y) || (a[0].z - b[0].z) || (a[0].x - b[0].x));
  return clusters;
}

function clusterSignature(cluster) {
  return cluster.map((cell) => `${cell.x},${cell.y},${cell.z}`).sort().join('|');
}

function orderSymmetricClusters(clusters, symmetry, X, Z) {
  const axes = symmetryAxes(symmetry, 0.85);
  if (axes.length === 0 || clusters.length < 2) return { clusters, pairs: 0 };
  const bySignature = new Map(clusters.map((cluster) => [clusterSignature(cluster), cluster]));
  const used = new Set();
  const ordered = [];
  let pairs = 0;
  for (const cluster of clusters) {
    const signature = clusterSignature(cluster);
    if (used.has(signature)) continue;
    used.add(signature);
    let partner = null;
    for (const axis of axes) {
      const reflected = cluster.map((cell) => ({
        ...cell,
        ...(axis === 'x' ? { x: X - 1 - cell.x } : { z: Z - 1 - cell.z }),
      }));
      const candidate = bySignature.get(clusterSignature(reflected));
      if (candidate && candidate !== cluster && !used.has(clusterSignature(candidate))) {
        partner = candidate;
        break;
      }
    }
    ordered.push(cluster);
    if (partner) {
      used.add(clusterSignature(partner));
      ordered.push(partner);
      pairs++;
    }
  }
  return { clusters: ordered, pairs };
}

function auditModel(model, cat) {  const report = validate(model, cat, { seamAudit: true, motionAudit: true });
  const errors = report.errors || [];
  const warnings = report.warnings || [];
  const structural = warnings.filter((w) => STRUCTURAL_CODES.has(w.code)).length;
  const comps = report.stats?.connectedComponents ?? 1;
  return {
    errors: errors.length,
    structural,
    comps,
    total: errors.length * 1000 + Math.max(0, comps - 1) * 100 + structural * 10,
  };
}

/**
 * 求解 SNOT 侧装通道。
 *
 * @param {object} grid  （已剥壳的）占据体素
 * @param {object} ctx
 * @param {Array<object>} ctx.parts          已落位的朝上件（拟合器产出的最终零件数组）
 * @param {object} ctx.catalog               合并目录（需含 `parts` 与 `colors`）
 * @param {Map<string,number>|null} [ctx.bom] 剩余库存（BOM 模式：核心砖与侧装甲都必须在库存内）
 * @param {string} [ctx.partStatus='inferred']
 * @param {number} [ctx.defaultColor=71]
 * @param {(x:number,y:number,z:number)=>number} [ctx.colorAt] 逐格取色（缺省用 defaultColor）
 * @param {boolean} [ctx.allowSnot=true]     关闭时直接原样返回（并把 enabled 记成 false）
 * @param {number} [ctx.maxIntents=6]        最多尝试多少条侧装意图
 * @param {number} [ctx.maxLayers=2]         每条意图最多向外叠几层（snot 0..maxLayers-1）
 * @param {number} [ctx.baseStep]            新件的装配步（缺省 = 已有最大步 + 1，避免 step-order 倒挂）
 * @returns {{parts:Array<object>, added:Array<object>, stats:object}}
 *   `parts` 是「原零件 + 成功的侧装件」（失败时逐位等于 `ctx.parts`），
 *   `stats` 含 `{ enabled, attempted, placed, unresolved, cores, claddings, reasons }`。
 */
export function solveSnotChannel(grid, ctx = {}) {
  const baseParts = Array.isArray(ctx.parts) ? ctx.parts : [];
  const stats = {
    enabled: ctx.allowSnot !== false,
    attempted: 0,
    placed: 0,
    unresolved: 0,
    cores: 0,
    claddings: 0,
    overhangCells: 0,
    symmetricPairs: 0,
    reasons: [],
  };
  if (!stats.enabled || baseParts.length === 0 || !ctx.catalog?.parts) {
    return { parts: baseParts, added: [], stats };
  }

  const cat = ctx.catalog;
  const partStatus = ctx.partStatus || 'inferred';
  const defaultColor = Number.isFinite(Number(ctx.defaultColor)) ? Number(ctx.defaultColor) : 71;
  const colorAt = typeof ctx.colorAt === 'function'
    ? ctx.colorAt
    : () => defaultColor;
  const maxIntents = Number.isFinite(Number(ctx.maxIntents)) ? Math.max(0, Math.round(Number(ctx.maxIntents))) : 6;
  const maxLayers = Number.isFinite(Number(ctx.maxLayers)) ? Math.max(1, Math.round(Number(ctx.maxLayers))) : 2;
  const snotHints = Array.isArray(ctx.snotHints) ? ctx.snotHints.filter((h) => h && h.side) : [];
  const perIntentAudit = ctx.perIntentAudit === true;
  const bom = ctx.bom instanceof Map ? new Map(ctx.bom) : null;
  const maxExistingStep = baseParts.reduce((m, p) => (Number.isInteger(p.step) ? Math.max(m, p.step) : m), 1);
  const baseStep = Number.isInteger(ctx.baseStep) ? ctx.baseStep : maxExistingStep + 1;

  // ── ① 把既有零件重放进 builder（显式整数 at：这些坐标是朝上铺砌已经算好的，不是侧装手算）──
  let b;
  try {
    b = createBuilder({ catalog: cat, meta: { name: 'snot-channel' } });
    for (const p of baseParts) {
      const res = b.tryAdd(p.part, p.color, {
        at: [...p.at],
        ...(p.rot !== undefined ? { rot: p.rot } : {}),
        step: Number.isInteger(p.step) ? p.step : 1,
        id: p.id,
        status: partStatus,
      });
      if (!res.ok) {
        stats.reasons.push(`replay-failed:${p.id}:${res.error}`);
        return { parts: baseParts, added: [], stats };
      }
    }
  } catch (err) {
    stats.reasons.push(`builder-init-failed:${String(err?.message || err).slice(0, 80)}`);
    return { parts: baseParts, added: [], stats };
  }

  const overhang = findOverhangCells(grid, baseParts, cat);
  stats.overhangCells = overhang.length;
  if (overhang.length === 0 || maxIntents === 0) {
    return { parts: baseParts, added: [], stats };
  }

  const baseline = auditModel({ meta: { name: 'snot-baseline' }, parts: baseParts }, cat);
  const allClusters = clusterCells(overhang);
  if (snotHints.length > 0) {
    const hintHits = (cluster) => {
      let hits = 0;
      for (const cell of cluster) {
        for (const h of snotHints) {
          const b = h.box;
          if (!b) continue;
          const xOk = b.x0 == null || (cell.x >= b.x0 && cell.x < b.x1);
          const yOk = b.y0 == null || (cell.y >= b.y0 && cell.y < b.y1);
          const zOk = b.z0 == null || (cell.z >= b.z0 && cell.z < b.z1);
          if (xOk && yOk && zOk) { hits++; break; }
        }
      }
      return hits;
    };
    allClusters.sort((a, b) => (hintHits(b) - hintHits(a)) || (b.length - a.length)
      || (a[0].y - b[0].y) || (a[0].z - b[0].z) || (a[0].x - b[0].x));
  }
  const { X: symmetryX, Z: symmetryZ } = gridDims(grid);
  const orderedClusters = orderSymmetricClusters(allClusters, detectGridSymmetry(grid), symmetryX, symmetryZ);
  stats.symmetricPairs = orderedClusters.pairs;
  const clusters = orderedClusters.clusters.slice(0, maxIntents);

  const coreCandidates = [...SNOT_CORE_PARTS, ...SNOT_BRACKET_PARTS]
    .filter((id) => cat.parts[id] && (!bom || (bom.get(id) || 0) > 0));
  const claddingCandidates = SNOT_CLADDING_PARTS
    .filter((id) => cat.parts[id] && (!bom || (bom.get(id) || 0) > 0));

  if (coreCandidates.length === 0 || claddingCandidates.length === 0) {
    stats.reasons.push(bom ? 'bom-has-no-snot-stock' : 'catalog-has-no-snot-parts');
    return { parts: baseParts, added: [], stats };
  }

  const addedIds = [];
  let snotSeq = 0;
  const nextSnotId = () => `snot${String(++snotSeq).padStart(3, '0')}`;
  // 总尝试预算：`findCandidates` 每次都要遍历全模型的凸点，灯笼这种 360 件的模型
  // 一次调用就是几十万次 snapPart。必须硬封顶，否则 SNOT 通道会把拟合时间拖到分钟级。
  let budget = Number.isFinite(Number(ctx.maxAttempts)) ? Math.max(0, Math.round(Number(ctx.maxAttempts))) : 24;
  // 预计算：每个核心砖在每个 rot 下有哪些侧凸点方向（避免为不可能的 rot 白跑一次 findCandidates）
  const sideDirsByRot = new Map();
  for (const corePart of coreCandidates) {
    const def = cat.parts[corePart];
    const byRot = new Map();
    for (const rot of [0, 90, 180, 270]) {
      try {
        const conn = partConnectors({ id: '_dir_probe', part: corePart, at: [0, 0, 0], rot, up: '+y', snot: 0 }, def);
        byRot.set(rot, new Set(conn.studs.map((s) => s.dir)));
      } catch { byRot.set(rot, new Set()); }
    }
    sideDirsByRot.set(corePart, byRot);
  }
  const covered = buildCoveredMask(grid, baseParts, cat);
  const { X, Y, Z } = gridDims(grid);
  const countAndMarkCovered = (partList, commit = false) => {
    const seen = commit ? null : new Set();
    let newly = 0;
    for (const part of partList) {
      const def = cat.parts[part.part];
      if (!def) continue;
      let boxes = null;
      try { boxes = partBoxes(part, def); } catch { boxes = null; }
      if (!Array.isArray(boxes)) continue;
      for (const bx of boxes) {
        const x0 = bx.x0 ?? bx[0], x1 = bx.x1 ?? bx[1];
        const y0 = bx.y0 ?? bx[2], y1 = bx.y1 ?? bx[3];
        const z0 = bx.z0 ?? bx[4], z1 = bx.z1 ?? bx[5];
        for (let y = Math.max(0, Math.floor(y0)); y < Math.min(Y, Math.ceil(y1)); y++) {
          for (let z = Math.max(0, Math.floor(z0)); z < Math.min(Z, Math.ceil(z1)); z++) {
            for (let x = Math.max(0, Math.floor(x0)); x < Math.min(X, Math.ceil(x1)); x++) {
              const i = (y * Z + z) * X + x;
              if (covered[i]) continue;
              if (!occ(grid, x, y, z)) continue;
              if (commit) {
                covered[i] = 1;
                newly++;
              } else if (!seen.has(i)) {
                seen.add(i);
                newly++;
              }
            }
          }
        }
      }
    }
    return newly;
  };
  const allPartsGrounded = (partList) => partList.every((part) => {
    const def = cat.parts[part.part];
    if (!def) return false;
    let boxes = null;
    try { boxes = partBoxes(part, def); } catch { boxes = null; }
    return Array.isArray(boxes) && boxes.length > 0 && boxes.every((bx) => (bx.y0 ?? bx[2]) >= -1e-6);
  });

  for (let ci = 0; ci < clusters.length; ci++) {
    const cluster = clusters[ci];
    stats.attempted++;
    let clusterBudget = perIntentAudit
      ? Math.max(8, Math.ceil(budget / Math.max(1, clusters.length - ci)))
      : budget;
    // 锚点：找一个「已落位件覆盖的横向邻格」——核心砖要坐在它上面，侧装甲朝悬挑格方向外挑。
    // 允许在竖直方向 ±3 片内找：悬挑格本身往往就在件的**顶面**上（它的同层横向邻格恰好
    // 是件的外沿之上），只看同一层会误判成「无锚点」。
    let intent = null;
    for (const cell of cluster) {
      for (const d of SIDE_DIRS) {
        const [dx, dz] = DIR_VEC[d];
        const ax = cell.x - dx;
        const az = cell.z - dz;
        if (ax < 0 || ax >= X || az < 0 || az >= Z) continue;
        for (const dy of [0, -1, -2, -3, 1, 2, 3]) {
          const ay = cell.y + dy;
          if (ay < 0 || ay >= Y) continue;
          if (!covered[(ay * Z + az) * X + ax]) continue;
          intent = { cell, dir: d, anchor: { x: ax, y: ay, z: az } };
          break;
        }
        if (intent) break;
      }
      if (intent) break;
    }
    if (!intent) {
      stats.unresolved++;
      stats.reasons.push('no-lateral-anchor');
      continue;
    }

    const color = colorAt(intent.cell.x, intent.cell.y, intent.cell.z);
    const dir = intent.dir;
    let placedAny = false;
    const localAdded = [];

    // 候选「附近点」：核心砖必须坐在**空闲凸点**上，而悬挑格旁边的格往往已被上层件盖住。
    // 所以从锚点出发上下各试一个位置，由 builder.place 在 maxDist 内找真正的扣合点。
    const nearPoints = [
      [intent.anchor.x, intent.anchor.y, intent.anchor.z],
      [intent.anchor.x, intent.anchor.y + 3, intent.anchor.z],
    ];

    outer:
    for (const corePart of coreCandidates) {
      // 核心砖的朝向必须让它的某个侧凸点朝向 `dir`：只试真正有该方向侧凸点的 rot
      // （坐标仍由 place / snapPart 求解，本处不手算）。
      for (const rot of [0, 90, 180, 270]) {
        if (!(sideDirsByRot.get(corePart)?.get(rot)?.has(dir))) continue;
        for (const near of nearPoints) {
          if (budget <= 0 || clusterBudget <= 0) break outer;
          budget--;
          clusterBudget--;
          const beforeIds = new Set(b.model().parts.map((p) => p.id));
          const rollbackAttempt = () => {
            const addedIds = b.model().parts.filter((p) => !beforeIds.has(p.id)).map((p) => p.id);
            for (let i = addedIds.length - 1; i >= 0; i--) {
              try { b.remove(addedIds[i]); } catch {}
            }
          };
          let core = null;
          let coreErr = null;
          try {
            const res = b.tryAdd(corePart, color, {
              near,
              maxDist: 3.5,
              rot,
              step: baseStep,
              id: nextSnotId(),
              status: partStatus,
              autoSnap: true,
              avoidStudIntrusion: true,
              rankPhysics: true,
            });
            if (res.ok) core = res.part;
            else coreErr = res.error;
          } catch (err) { core = null; coreErr = String(err?.message || err).slice(0, 60); }
          if (!core) {
            rollbackAttempt();
            if (stats.reasons.length < 24) stats.reasons.push(`core-failed:${corePart}:rot${rot}:${coreErr}`);
            continue;
          }

          let claddingIds = [];
          try {
            // 事务性本地库存副本：先把核心件与每一层侧装件逐层预留，防止 maxLayers>=2 在单个意图内重复消耗同一库存件
            const localRem = bom ? new Map(bom) : null;
            if (localRem) {
              const coreAvail = localRem.get(corePart) || 0;
              if (coreAvail <= 0) throw new Error('no-core-stock');
              localRem.set(corePart, coreAvail - 1);
            }
            const layers = [];
            for (let li = 0; li < maxLayers; li++) {
              let claddingPart = null;
              for (let k = 0; k < claddingCandidates.length; k++) {
                const cand = claddingCandidates[(li + k) % claddingCandidates.length];
                if (!localRem || (localRem.get(cand) || 0) > 0) { claddingPart = cand; break; }
              }
              if (!claddingPart) break;
              if (localRem) localRem.set(claddingPart, localRem.get(claddingPart) - 1);
              layers.push({ part: claddingPart, color, count: 1, step: baseStep + 1 + li, id: nextSnotId() });
            }
            if (layers.length === 0) throw new Error('no-cladding-stock');
            const created = b.attachSnotCladding(core.id, layers, { dir, step: baseStep + 1, status: partStatus });
            claddingIds = created.flatMap((c) => c.parts);
          } catch (err) {
            if (stats.reasons.length < 24) stats.reasons.push(`cladding-failed:${corePart}:${String(err?.message || err).slice(0, 60)}`);
            claddingIds = [];
          }

          if (claddingIds.length === 0) {
            // 原子回滚：移除本意图创建的核心件与 attachSnotCladding 在失败前可能已写入的前置侧装层
            rollbackAttempt();
            continue;
          }

          const addedNow = b.model().parts.filter((p) => !beforeIds.has(p.id));
          // 原子复核：逐件确认本意图新增件数不超过当前剩余 BOM（任何超用立即回滚整条意图）
          if (bom) {
            const need = new Map();
            let overUsed = false;
            for (const p of addedNow) {
              const next = (need.get(p.part) || 0) + 1;
              if (next > (bom.get(p.part) || 0)) { overUsed = true; break; }
              need.set(p.part, next);
            }
            if (overUsed) {
              rollbackAttempt();
              if (stats.reasons.length < 24) stats.reasons.push(`bom-overuse-aborted:${corePart}`);
              continue;
            }
          }
          if (perIntentAudit) {
            if (!allPartsGrounded(addedNow)) {
              rollbackAttempt();
              if (stats.reasons.length < 24) stats.reasons.push(`snot-below-ground:${corePart}`);
              continue;
            }
            const newly = countAndMarkCovered(addedNow, false);
            if (newly <= 0) {
              rollbackAttempt();
              continue;
            }
            const stepAudit = auditModel({ meta: { name: 'snot-channel' }, parts: b.model().parts }, cat);
            if (stepAudit.total > baseline.total) {
              rollbackAttempt();
              if (stats.reasons.length < 24) stats.reasons.push(`intent-audit-regression:${baseline.total}->${stepAudit.total}`);
              continue;
            }
            countAndMarkCovered(addedNow, true);
          } else {
            const newly = countAndMarkCovered(addedNow, true);
            if (newly <= 0) {
              rollbackAttempt();
              continue;
            }
          }
          localAdded.push(...addedNow);
          placedAny = true;
          break outer;
        }
      }
    }

    if (!placedAny) {
      stats.unresolved++;
      if (!stats.reasons.includes('no-valid-snot-solution')) stats.reasons.push('no-valid-snot-solution');
      continue;
    }
    stats.placed++;
    stats.cores += 1;
    stats.claddings += localAdded.length - 1;
    addedIds.push(...localAdded.map((p) => p.id));
    if (bom) {
      for (const p of localAdded) {
        if (bom.has(p.part)) bom.set(p.part, Math.max(0, bom.get(p.part) - 1));
      }
    }
  }

  if (addedIds.length === 0) {
    return { parts: baseParts, added: [], stats };
  }

  // ── ② 收尾审计：只要比不加 SNOT 更差就整体回滚（单调护栏）────────────────────────
  // 注意是与**基线**比，不是与绝对干净比：调用方传进来的零件本身可能已经断成几块
  // （例如单元测试里两块并排的同层砖），那不是 SNOT 通道造成的。
  const nextParts = b.model().parts;
  const after = auditModel({ meta: { name: 'snot-channel' }, parts: nextParts }, cat);
  if (after.total > baseline.total) {
    stats.reasons.push(`audit-regression:${baseline.total}->${after.total}`);
    stats.unresolved = stats.attempted;
    stats.placed = 0;
    stats.cores = 0;
    stats.claddings = 0;
    return { parts: baseParts, added: [], stats };
  }

  const added = nextParts.filter((p) => addedIds.includes(p.id));
  return { parts: nextParts, added, stats };
}
