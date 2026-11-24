/**
 * @fileoverview 结构连续性与重力倾覆静态审计（seam-disconnected / vertical-through-seam / cantilever / gravity-topple）。
 * 接缝断连与竖直通缝核心算法委托 `./seam-core.js`。
 */

import {
  SEAM_CORE_DEFAULTS,
  touchingSeamPairs,
  seamDisconnected,
  verticalThroughSeams,
} from './seam-core.js';

export const SEAM_WINDOW = SEAM_CORE_DEFAULTS.window;        // 片：局部连通窗口（±6 片，约 13 层）
export { touchingSeamPairs };

/**
 * `cantilever-single-stud`：非地面分支与主体**只通过 1 颗凸点**相连，且该分支不可忽略。
 *
 * 「不可忽略」= 分支 ≥ 2 件 **且** 其中至少一件水平跨度 ≥ 3 格。
 *
 * 为什么第二个条件不能省：cottage 的桌腿（3005 1×1 + 3068b 2×2 桌面）与 trex 的头冠
 * （4073 + 98138，都是 Ø1 圆件）同样是「单凸点 + 2 件」，但它们的水平跨度只有 1~2 格、
 * 基本是竖直叠柱，重力沿凸点轴线，不需要抗弯。只有横向探出 3 格以上的悬臂才真正吃弯矩
 * （灯笼的四臂每段 3 格、只压一颗凸点）。
 *
 * 判定用**扣合配对**而不是边数：一对零件之间可能同时有 2 颗凸点扣合（这才算抗弯），
 * 只数邻接边会把「两颗凸点扣同一对件」误算成两条独立连接。
 * 「凸点扣合」的物理口径是**平动锁死紧配合离合器**（lockingClutchStats）：凸点↔底孔与
 * 人仔榫↔榫眼（minifig peg↔socket）同属一类——站立人仔的髋部是**两颗榫同时就位**的
 * 双离合器，与「2 颗凸点扣合」是同一条物理事实，不落入下面的「0 颗凸点转动副」候选；
 * bar↔clip（可滑）、pin↔hole（可转）仍按转动副处理。
 * 地面分支不参与：从底座向上叠的单点柱本来就是这么搭的。
 */
export function cantileverFindings(entries, adj, studPairCount, groundY, opts = {}) {
  const mechParts = opts.mechParts || new Set();
  const wheelIds = opts.wheelIds || new Set();
  const n = entries.length;
  if (n < 3) return [];

  // A18: 迭代 Tarjan 桥边分解 + 子树聚合，将 O(E_c*(N+E)) 降到 O(N+E)
  const idToIdx = new Map();
  const onGround = new Uint8Array(n);
  const spanArr = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const e = entries[i];
    idToIdx.set(e.id, i);
    if (wheelIds.has(e.id)) onGround[i] = 1;
    const b = e.box;
    if (b) {
      spanArr[i] = Math.max(b.x1 - b.x0, b.z1 - b.z0);
      if (Math.abs(b.y0 - groundY) < 0.05 || (groundY < 0 && Math.abs(b.y0) < 0.05)) onGround[i] = 1;
    }
  }

  const adjIdx = Array.from({ length: n }, () => []);
  const addEdge = (u, v) => {
    if (u === v) return;
    if (!adjIdx[u].includes(v)) adjIdx[u].push(v);
    if (!adjIdx[v].includes(u)) adjIdx[v].push(u);
  };
  for (let i = 0; i < n; i++) {
    const nbs = adj.get(entries[i].id);
    if (!nbs) continue;
    for (const nbId of nbs) {
      const j = idToIdx.get(nbId);
      if (j !== undefined) addEdge(i, j);
    }
  }

  const visited = new Uint8Array(n);
  const tin = new Int32Array(n);
  const low = new Int32Array(n);
  const parent = new Int32Array(n).fill(-1);
  const subSize = new Int32Array(n);
  const subGround = new Int32Array(n);
  const subMaxSpan = new Float64Array(n);
  const eulerIn = new Int32Array(n);
  const eulerOut = new Int32Array(n);
  const eulerOrder = [];
  let timer = 0;

  const bridges = [];
  for (let root = 0; root < n; root++) {
    if (!onGround[root] || visited[root]) continue;
    // 以接地节点作为 DFS 根：对任意桥边 (parent -> child)，parent 侧必含 root（接地），
    // 故「仅一侧接地」充要条件为 child 子树无任何接地点（subGround[child] === 0）。
    visited[root] = 1;
    tin[root] = low[root] = ++timer;
    subSize[root] = 1;
    subGround[root] = 1;
    subMaxSpan[root] = spanArr[root];
    eulerIn[root] = eulerOrder.length;
    eulerOrder.push(root);
    const stack = [{ u: root, iter: 0 }];

    while (stack.length) {
      const top = stack[stack.length - 1];
      const u = top.u;
      const nbs = adjIdx[u];
      if (top.iter < nbs.length) {
        const v = nbs[top.iter++];
        if (v === parent[u]) continue;
        if (visited[v]) {
          if (tin[v] < low[u]) low[u] = tin[v];
        } else {
          visited[v] = 1;
          parent[v] = u;
          tin[v] = low[v] = ++timer;
          subSize[v] = 1;
          subGround[v] = onGround[v];
          subMaxSpan[v] = spanArr[v];
          eulerIn[v] = eulerOrder.length;
          eulerOrder.push(v);
          stack.push({ u: v, iter: 0 });
        }
      } else {
        eulerOut[u] = eulerOrder.length;
        stack.pop();
        const p = parent[u];
        if (p !== -1) {
          if (low[u] < low[p]) low[p] = low[u];
          subSize[p] += subSize[u];
          subGround[p] += subGround[u];
          if (subMaxSpan[u] > subMaxSpan[p]) subMaxSpan[p] = subMaxSpan[u];
          if (low[u] > tin[p] && subGround[u] === 0 && subSize[u] >= 2 && subMaxSpan[u] >= 3) {
            bridges.push({ p, u, inIdx: eulerIn[u], outIdx: eulerOut[u], span: subMaxSpan[u] });
          }
        }
      }
    }
  }

  const out = [];
  for (const br of bridges) {
    const idA = entries[br.p].id;
    const idB = entries[br.u].id;
    const k = idA < idB ? `${idA}|${idB}` : `${idB}|${idA}`;
    const nPair = studPairCount.get(k) || 0;
    let jointKind = null;
    if (nPair === 1) jointKind = 'single-stud';
    else if (nPair === 0 && !mechParts.has(idA) && !mechParts.has(idB) && !wheelIds.has(idA) && !wheelIds.has(idB)) {
      jointKind = 'rotational-joint';
    }
    if (!jointKind) continue;
    const branch = [];
    for (let idx = br.inIdx; idx < br.outIdx; idx++) {
      branch.push(entries[eulerOrder[idx]].id);
    }
    out.push({
      joint: idA < idB ? [idA, idB] : [idB, idA],
      branch,
      span: br.span,
      jointKind,
    });
  }
  return out;
}

/** 2D (x, z) 平面点集的逆时针凸包（Monotone Chain） */
function convexHullXZ(points) {
  if (!points || !points.length) return [];
  const pts = points
    .map(([x, z]) => [Math.round(x * 1e6) / 1e6, Math.round(z * 1e6) / 1e6])
    .sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const uniq = [];
  for (const p of pts) {
    if (!uniq.length || uniq[uniq.length - 1][0] !== p[0] || uniq[uniq.length - 1][1] !== p[1]) uniq.push(p);
  }
  if (uniq.length <= 2) return uniq;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of uniq) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
    lower.push(p);
  }
  const upper = [];
  for (let i = uniq.length - 1; i >= 0; i--) {
    const p = uniq[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

/** 点 (px, pz) 到 2D 凸包外部的最短欧氏距离（落在凸包内部或边界上返回 0） */
function distOutsideConvexHullXZ(px, pz, hull) {
  if (!hull || !hull.length) return 0;
  if (hull.length === 1) return Math.hypot(px - hull[0][0], pz - hull[0][1]);
  const distToSeg = (ax, az, bx, bz) => {
    const dx = bx - ax, dz = bz - az;
    const len2 = dx * dx + dz * dz;
    if (len2 < 1e-12) return Math.hypot(px - ax, pz - az);
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2));
    return Math.hypot(px - (ax + t * dx), pz - (az + t * dz));
  };
  if (hull.length === 2) return distToSeg(hull[0][0], hull[0][1], hull[1][0], hull[1][1]);
  let inside = true;
  let minDist = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const c = (b[0] - a[0]) * (pz - a[1]) - (b[1] - a[1]) * (px - a[0]);
    if (c < -1e-6) inside = false;
    minDist = Math.min(minDist, distToSeg(a[0], a[1], b[0], b[1]));
  }
  return inside ? 0 : minDist;
}

/**
 * 「倾覆」断言下限（格）：质心越界超过它才允许断言「真实重力下会倾覆」。
 *
 * 0.05 的依据（2026-11-08 独立评审修正，证据链见 docs/minifig-audit-fix.md §2.6/§8）：
 *   · 本判据的输入是「均匀密度 AABB 盒体积代理 + 目录盒摆放」。对普通砖/板件（实心矩形
 *     盒、目录摆放与官方 .dat 一致），AABB 均匀密度就是精确质量分布，代理质心误差实测
 *     ~0.01–0.02 格——0.05 格（0.4mm）是噪声上界的 2.5 倍以上，越过它无法再用代理噪声解释；
 *   · 边界实测（.tmpwork/review-boundary-probe.mjs，全普通板件、无人仔无薄壳）：逐层外挑
 *     + 内侧配重的板件塔越界 0.167 格（1.33mm）为刚体必倾覆；0.250 / 0.389 格同理。
 *     曾有一版把本常量放宽到 0.25 来消除人仔误报——被独立评审否决（0.05..0.25 之间的
 *     真实失稳被全局吞掉，且运行时与「稳定」完全同形），已恢复；
 *   · 人仔/薄壳件**不适用**本阈值：目录 76382 颈榫前偏 +1.0/+1.4 格 × 薄壳实心化计重
 *     3~7 倍，让站立人仔出现 0.073 格的**虚假**越界（真实质心在腰带高度、支撑内 ~0.5 格）。
 *     这类件的代理误差 ~0.2 格，由 GRAVITY_TOPPLE_PROXY_BOUND 的不确定带单独处理——
 *     人仔误报必须在作用域内（代理可靠性）解决，不得放宽全局阈值。
 */
const GRAVITY_TOPPLE_RESOLUTION = 0.05;

/**
 * 人仔/薄壳组件（质量代理不可靠）的「不确定带」上限（格）。
 *
 * 含 `kind === 'minifig'` / `minifig` 连接器数据的接地分量，其盒体积代理误差被目录摆放
 * 偏差与薄壳计重双重放大（实测 ~0.2 格，docs/minifig-audit-fix.md §2.3 敏感性区间宽 0.27）：
 *   · 越界 ∈ (0, 0.25] —— **既不断言倾覆、也不当稳定放行**，而是把 {overhangDist,
 *     resolution} 作为显式不确定诊断写进 validate 的 info（code
 *     `gravity-overhang-uncertain`）与 stats.gravityOverhangUncertain——「未知」必须
 *     可追踪，不得静默吞掉；
 *   · 越界 > 0.25 —— 超出代理误差上界（~0.2 格）+ 支撑包络容差，即使代理不可靠也断言倾覆。
 * 0.25 只对人仔/薄壳代理标定，**绝不**作为普通砖件的全局阈值（独立评审已否决该做法，
 * 见 docs/minifig-audit-fix.md §8）。根治路径是目录侧修正 76382/11303 的 minifig 摆放
 * （§7.1 移交项），届时不确定带自然收窄。
 */
const GRAVITY_TOPPLE_PROXY_BOUND = 0.25;

/**
 * `gravity-topple`：三维实体体积加权重心（CoM）水平投影落在地基支撑凸包之外，模型在重力下倾覆。
 *
 * 判据：
 *   · 按连通分量分别计算每个接地刚体（≥2 件）的 3D 体积加权质心 `[cx, cy, cz]`；
 *   · 收集该分量内所有接地盒（`y0 ≈ groundY`、负层倒装模型的 `y0 ≈ 0` 底盘基准、或车轮着地件）的四角水平坐标，求 2D 支撑凸包；
 *   · 普通分量：质心水平投影 `[cx, cz]` 越界 > GRAVITY_TOPPLE_RESOLUTION（0.05 格）→ 断言倾覆；
 *   · 含质量代理不可靠零件（`unreliableProxyIds`，人仔/薄壳件）的分量：
 *     越界 ∈ (0, GRAVITY_TOPPLE_PROXY_BOUND] → 归入 uncertain（显式不确定、不断言倾覆、
 *     也不静默当稳定）；越界 > GRAVITY_TOPPLE_PROXY_BOUND → 仍断言倾覆。
 *
 * ── 轮件接地的两种口径（2026-11 新增，默认兼容旧行为）──
 *   · **legacy（缺省）**：`wheelIds` 里的件一律算着地，AABB 四角进支撑凸包。
 *     这是历史口径，保留它是因为既有回归断言（core.test / physics-audit / p17a…）建立在
 *     逐字节相同的 warning 输出上；它的问题是「悬空 1 片的轮子仍然撑大支撑多边形」。
 *   · **exact（传 `wheelGround`）**：只把**真正落在同一水平面**的轮件算作支撑，
 *     且支撑点用图柱真实接地斑块（`src/core/vehicle-contact.js` 的 `patchPoints`），
 *     不再用 AABB 四角。`wheelGround` 由 `wheelGroundFindings` 产出，`groundY` 传
 *     **非轮件**的最低实体面。启用路径：`validate(..., { wheelGroundAudit: true })`
 *     （同时产 `wheel-noncoplanar` / `wheel-not-grounded` warning）或直接调用本函数。
 *
 * 返回 `{ topple: [...], uncertain: [...] }`：topple 每条 {com, supportHull, overhangDist,
 * parts, proxyReliable}；uncertain 每条另带 {resolution, uncertainAbove}——供 validate 写进
 * info/stats，保证 (0, 0.25] 格带与「质心在支撑内」在结构化输出里可区分。
 */
export function gravityToppleFindings({ entries, boxesMap, adj, groundY, wheelIds = new Set(), unreliableProxyIds = new Set(), wheelGround = null }) {
  const topple = [];
  const uncertain = [];
  if (!entries || !entries.length) return { topple, uncertain };
  const entryById = new Map(entries.map((e) => [e.id, e]));
  const seen = new Set();
  const r3 = (v) => Math.round(v * 1000) / 1000;
  // exact 模式：轮件支撑点由真实接地斑块提供；legacy 模式保持旧 AABB 四角行为。
  const exactWheels = wheelGround && wheelGround.byId instanceof Map ? wheelGround.byId : null;
  const exactGroundY = exactWheels && Number.isFinite(wheelGround.groundY) ? wheelGround.groundY : groundY;
  for (const e of entries) {
    if (seen.has(e.id)) continue;
    const comp = [];
    const q = [e.id];
    seen.add(e.id);
    while (q.length) {
      const cur = q.shift();
      comp.push(cur);
      for (const nb of adj?.get(cur) || []) {
        if (!seen.has(nb) && entryById.has(nb)) {
          seen.add(nb);
          q.push(nb);
        }
      }
    }
    if (comp.length < 2) continue;
    // 质量代理可靠性按分量判定：任一成员是人仔/薄壳件，整个分量的盒体积质心都不可信
    // （该件的代理误差会通过共享支撑面传导到分量质心）。
    const proxyUnreliable = unreliableProxyIds.size > 0 && comp.some((id) => unreliableProxyIds.has(id));
    let sumV = 0, sumX = 0, sumY = 0, sumZ = 0;
    const groundPts = [];
    for (const id of comp) {
      const ent = entryById.get(id);
      const boxes = (boxesMap && boxesMap.get(id)?.length) ? boxesMap.get(id) : (ent?.box ? [ent.box] : []);
      const isWheel = wheelIds.has(id);
      const exact = exactWheels && exactWheels.get(id);
      for (const b of boxes) {
        const v = Math.max(0.01, (b.x1 - b.x0) * (b.y1 - b.y0) * (b.z1 - b.z0));
        sumV += v;
        sumX += v * 0.5 * (b.x0 + b.x1);
        sumY += v * 0.5 * (b.y0 + b.y1);
        sumZ += v * 0.5 * (b.z0 + b.z1);
        if (exact) {
          // exact 模式：轮件的 AABB 不进凸包（AABB 方角会把「轮子在空中」也当成支撑），
          // 只在其圆柱最低点真正落到地面平面时才用真实接地斑块。
          if (exact.grounded === true) for (const q2 of exact.patchPoints || []) groundPts.push([q2[0], q2[1]]);
          continue;
        }
        if (isWheel || Math.abs(b.y0 - groundY) <= 0.15 || (groundY < 0 && Math.abs(b.y0) <= 0.15)) {
          groundPts.push([b.x0, b.z0], [b.x1, b.z0], [b.x1, b.z1], [b.x0, b.z1]);
        }
      }
    }
    // exact 模式：非轮件也要按**真实地面平面**判接地，而不是按「非轮件自己的最低点」——
    // 车壳离地 1 片时，车壳底面的四角不是支撑（它们是悬空的）。
    if (exactWheels) {
      for (const id of comp) {
        if (wheelIds.has(id)) continue;
        for (const b of (boxesMap && boxesMap.get(id)?.length) ? boxesMap.get(id) : (entryById.get(id)?.box ? [entryById.get(id).box] : [])) {
          if (Math.abs(b.y0 - exactGroundY) <= 0.15) groundPts.push([b.x0, b.z0], [b.x1, b.z0], [b.x1, b.z1], [b.x0, b.z1]);
        }
      }
    }
    if (!groundPts.length || sumV <= 0) continue;
    const cx = sumX / sumV, cy = sumY / sumV, cz = sumZ / sumV;
    const hull = convexHullXZ(groundPts);
    const overhangDist = distOutsideConvexHullXZ(cx, cz, hull);
    // 断言下限：普通分量用 GRAVITY_TOPPLE_RESOLUTION（0.05，真实失稳边界）；
    // 代理不可靠分量只在越界连代理误差上界（0.25）都压不住时才断言。
    const assertBound = proxyUnreliable ? GRAVITY_TOPPLE_PROXY_BOUND : GRAVITY_TOPPLE_RESOLUTION;
    if (overhangDist > assertBound) {
      topple.push({
        com: [r3(cx), r3(cy), r3(cz)],
        supportHull: hull,
        overhangDist: r3(overhangDist),
        parts: comp,
        proxyReliable: !proxyUnreliable,
      });
    } else if (proxyUnreliable && overhangDist > 0) {
      // 人仔/薄壳分量的亚上界越界：不丢掉、不下结论，标记为可追踪的不确定诊断。
      uncertain.push({
        com: [r3(cx), r3(cy), r3(cz)],
        supportHull: hull,
        overhangDist: r3(overhangDist),
        parts: comp,
        resolution: GRAVITY_TOPPLE_RESOLUTION,
        uncertainAbove: GRAVITY_TOPPLE_PROXY_BOUND,
      });
    }
  }
  return { topple, uncertain };
}

/**
 * 结构审计主入口（**只在 opts.seamAudit === true 时被 validate 调用**）。
 * 返回 { seamDisconnected:[], verticalThroughSeam:[], cantilever:[], gravityTopple:[],
 *        gravityUncertain:[] }（原始结构化结果，供调用方映射成 warning / info）。
 *
 * 依赖 validate 已经算好的：boxesMap（每件世界多盒）、adj（真实扣合图）、studPairCount（每对零件的凸点扣合数）、
 * unreliableProxyIds（质量代理不可靠的零件 id——人仔/薄壳件，重力判据据此分流 uncertain）。
 */
export function auditStructure({ entries, adj, studPairCount, groundY, boxesMap, mechParts, wheelIds, unreliableProxyIds, wheelGround = null }) {
  const pairs = touchingSeamPairs(entries);
  const gravity = gravityToppleFindings({ entries, boxesMap, adj, groundY, wheelIds, unreliableProxyIds, wheelGround });
  return {
    seamDisconnected: seamDisconnected(entries, adj, pairs, { groundY }),
    verticalThroughSeam: verticalThroughSeams(entries, pairs, { groundY }),
    cantilever: cantileverFindings(entries, adj, studPairCount, groundY, { mechParts, wheelIds }),
    // { topple, uncertain }：topple → gravity-topple warning（断言倾覆）；
    // uncertain → gravity-overhang-uncertain info（显式不确定，不当稳定也不当倾覆）。
    gravityTopple: gravity.topple,
    gravityUncertain: gravity.uncertain,
  };
}
