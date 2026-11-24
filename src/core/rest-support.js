// src/core/rest-support.js — 重力搁置（restSupports）最小可信实现。
//
// 性质：**独立、纯函数、被注入依赖**。本文件不 import core.js（避免循环依赖），
// 所有引擎原语（boxesCollide / studIntrusionFindings）与已算好的数据
// （世界多盒 boxesMap、连接器 connMap、扣合图 adj、地面可达判定）都由调用方注入。
//
// ───────────────────────── 语义边界（四条铁律）─────────────────────────
// 1. 声明不自动生效：一条 restSupports 只有逐项通过下面的几何 / 方向 / 承重 /
//    稳定 / 时序 / 环检测才「生效」。声明本身不产生任何连接边。
// 2. 只作用于重力支撑图：本模块只返回「可加到 supportAdj 的边」，绝不写 adj /
//    rigidAdj / studPairCount；不伪造扣合、不计刚性、不扩大 allowCollision。
//    接触面是几何事实，但 connectors 配对（partsConnected）仍为 false。
// 3. 接触面来自真实盒顶底，不信任声明坐标：planeY 与 patch 一律由
//    partBoxes 的世界多盒实测（on 顶盒 y1 ≈ part 底盒 y0 且水平重叠面积 > 0）。
//    声明里可选的 contact 只作为「证据」被复核，对不上即判伪造。
// 4. A 托 B、B 托 A 悬空环不能互相洗白：承重方 on 必须由「地面或更早合法结构」
//    支撑（即在不带任何 rest 边的 baseAdj 上、step ≤ part.step 的子图里可达）。
//    rest 边只补最后一跳，rest 边之间不得互相充当接地证据；显式的有向环检测
//    再兜一层。因此设计文档 §3.1 的「无向边 + 只查 id」漏洞不复存在。
//
// ───────────────────────── 稳定性（第三条一票否决）──────────────────
// 判断的是「承托组件」（part 及其 adj 扣合连通、随这处搁置一起落重的簇）的
// 体积加权重心的**水平投影**是否落在「支撑多边形」（接触 patch 的 2D 凸包）内：
//   · 可证明稳定（stable，质心带裕度落在凸包内、质量代理可靠或裕度压过代理误差）
//       → 返回一条边，清除 floating；info 标 rest-support（非扣合、非刚性）。
//   · 无法证明稳定（uncertain，代理不可靠或质心贴边）→ **不返回边**（floating 保留），
//     给明确的 rest-support-uncertain info + stats，绝不「碰一下就判可用」。
//   · 明确失稳（unstable，质心明显越界）→ rest-support-unstable error，floating 保留。
//
// 本文件内所有容差都是「搁置」判据自身的常量，不修改 core.js 的任何
// partBoxes / 连接器 / 物理审计阈值（0.05 / 0.25 与 gravity-topple 同量级但
// 是局部常量，engine 侧一个字节都不动）。

// ── 局部判据常量（只在本文件生效）──────────────────────────────────────
const FACE_TOL = 0.05;        // 片：on 顶盒 y1 与 part 底盒 y0 贴合容差
const PATCH_EPS = 0.05;       // 格：patch 两维都必须 > 它（拒绝点 / 线接触）
const MATCH_TOL = 0.1;        // 格 / 片：声明 contact 与实测值的复核容差
const RESOLUTION = 0.05;      // 格：质心越界断言下限（与 gravity-topple 同量级）
const UNCERTAIN_ABOVE = 0.25; // 格：质量代理误差上界（与 gravity-topple 同量级）
const r3 = (v) => Math.round(v * 1000) / 1000;

/**
 * 接触面判据常量**对外导出**：contact-solver.js 必须用同一组容差，
 * 否则「求解器认为贴住了、validate 认为没贴住」会变成两套口径。
 */
export const CONTACT_FACE_TOL = FACE_TOL;
export const CONTACT_PATCH_EPS = PATCH_EPS;
export const CONTACT_MATCH_TOL = MATCH_TOL;

// 2D 凸包（x,z）——与 core.js 的 convexHullXZ 同算法；独立实现以保持本模块无依赖。
function convexHull(points) {
  if (!points || !points.length) return [];
  const pts = points
    .map(([x, z]) => [Math.round(x * 1e6) / 1e6, Math.round(z * 1e6) / 1e6])
    .sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const uniq = [];
  for (const p of pts) if (!uniq.length || uniq[uniq.length - 1][0] !== p[0] || uniq[uniq.length - 1][1] !== p[1]) uniq.push(p);
  if (uniq.length <= 2) return uniq;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [];
  for (const p of uniq) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop(); lower.push(p); }
  const upper = [];
  for (let i = uniq.length - 1; i >= 0; i--) { const p = uniq[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop(); upper.push(p); }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}
const distToSeg = (px, pz, ax, az, bx, bz) => {
  const dx = bx - ax, dz = bz - az, len2 = dx * dx + dz * dz;
  if (len2 < 1e-12) return Math.hypot(px - ax, pz - az);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / len2));
  return Math.hypot(px - (ax + t * dx), pz - (az + t * dz));
};
// 返回 { outside, insideClearance }：outside>0 表示质心在凸包外及其最短越界距离；
// insideClearance 是质心到最近凸包边的距离（内部裕度）。
function comVsHull(px, pz, hull) {
  if (!hull || !hull.length) return { outside: 0, insideClearance: Infinity };
  if (hull.length === 1) return { outside: Math.hypot(px - hull[0][0], pz - hull[0][1]), insideClearance: 0 };
  let inside = true, minEdge = Infinity;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const c = (b[0] - a[0]) * (pz - a[1]) - (b[1] - a[1]) * (px - a[0]);
    if (c < -1e-6) inside = false;
    minEdge = Math.min(minEdge, distToSeg(px, pz, a[0], a[1], b[0], b[1]));
  }
  if (inside) return { outside: 0, insideClearance: minEdge };
  // 凸包退化为线段时（hull.length===2）minEdge 即越界距离
  return { outside: minEdge, insideClearance: 0 };
}

/**
 * 从「真实盒顶底」求 on 顶 / part 底的接触面与非退化支撑 patch。
 * 只在重力 +y 面（on 的顶面承 part 的底面）建立接触；侧面相贴、点/线接触、
 * 远处件都求不出合法 patch。
 *
 * **逐盒真实面交集**（contact-solver.js 与 applyRestSupports 共用本实现，杜绝两套口径）：
 *   · 只有「on 的某个盒顶面 y1 == part 的某个盒底面 y0」且水平重叠两维都 > PATCH_EPS 才计 patch；
 *   · 返回的 `planeY` / `patch` / `hull` 是**接触面积最大**的那一个平面（主承重面）；
 *   · 若同时存在**两个及以上不同高度**的非退化接触面，`multiPlane=true` 并给出 `planes[]`：
 *     那是「阶梯件嵌套 / 多点异高接触」，不是单一重力搁置面。接触求解器据此拒绝候选；
 *     `applyRestSupports` 仍按主承重面处理（保持既有语义），但把 `multiPlane` 写进 info 供复核。
 *
 * 返回 { ok, reason, planeY, patch:[x0,x1,z0,z1], hull, patches, planes, multiPlane, planeYs, bestGap }。
 */
export function computeContact(onBoxes, partBoxes) {
  const bestGap = (() => {
    let best = Infinity;
    for (const a of onBoxes) for (const b of partBoxes) {
      const gx = Math.max(0, a.x0 - b.x1, b.x0 - a.x1);
      const gy = Math.max(0, a.y0 - b.y1, b.y0 - a.y1);
      const gz = Math.max(0, a.z0 - b.z1, b.z0 - a.z1);
      best = Math.min(best, Math.max(gx, gy, gz));
    }
    return best;
  })();
  if (!onBoxes.length || !partBoxes.length) return { ok: false, reason: 'empty-boxes', bestGap, patches: [], planes: [] };

  const patches = [];
  const planes = [];     // [{ planeY, patches, hull, area }]
  for (const ob of onBoxes) {
    for (const pb of partBoxes) {
      // on 顶盒面 y1 与 part 底盒面 y0 贴合（不是侧面对侧面、也不是穿模）
      if (Math.abs(ob.y1 - pb.y0) > FACE_TOL) continue;
      const x0 = Math.max(ob.x0, pb.x0), x1 = Math.min(ob.x1, pb.x1);
      const z0 = Math.max(ob.z0, pb.z0), z1 = Math.min(ob.z1, pb.z1);
      const w = x1 - x0, d = z1 - z0;
      if (w > PATCH_EPS && d > PATCH_EPS) {
        const y = r3((ob.y1 + pb.y0) / 2);
        patches.push([x0, x1, z0, z1]);
        let grp = planes.find((p) => Math.abs(p.planeY - y) <= MATCH_TOL);
        if (!grp) { grp = { planeY: y, patches: [], hull: [], area: 0 }; planes.push(grp); }
        grp.patches.push([x0, x1, z0, z1]);
      }
    }
  }
  if (!patches.length) {
    // 区分「两件根本不相邻」与「相邻但只是侧面相贴 / 点线接触」
    return { ok: false, reason: bestGap > 0.5 ? 'not-adjacent' : 'no-face-contact', bestGap, patches, planes };
  }
  // 每个平面各自的 patch 包围盒 / 凸包 / 面积
  for (const grp of planes) {
    let bx0 = Infinity, bx1 = -Infinity, bz0 = Infinity, bz1 = -Infinity;
    const hullPts = [];
    for (const [x0, x1, z0, z1] of grp.patches) {
      bx0 = Math.min(bx0, x0); bx1 = Math.max(bx1, x1);
      bz0 = Math.min(bz0, z0); bz1 = Math.max(bz1, z1);
      grp.area += (x1 - x0) * (z1 - z0);
      hullPts.push([x0, z0], [x1, z0], [x1, z1], [x0, z1]);
    }
    grp.patch = [r3(bx0), r3(bx1), r3(bz0), r3(bz1)];
    grp.hull = convexHull(hullPts);
    grp.area = r3(grp.area);
  }
  // 主承重面 = 接触面积最大的一层（面积相同取较低层：重力方向优先）
  const primary = planes.slice().sort((a, b) => (b.area - a.area) || (a.planeY - b.planeY))[0];
  const multiPlane = planes.length > 1;
  return {
    ok: true, planeY: primary.planeY,
    patch: primary.patch, hull: primary.hull, patches, planes,
    multiPlane, planeYs: planes.map((p) => p.planeY).sort((a, b) => a - b),
    bestGap,
  };
}

/**
 * 质量无关的**有界稳定**判据：整件（整承托组件）水平投影必须完全落在支撑多边形内。
 *
 * 依据（不依赖任何密度/质量数值）：静止刚体的质心水平投影必须落在支撑多边形内；而质心必然
 * 落在「实体材料的水平投影」之内（质量只会分布在实际材料上）。因此
 *   footprint ⊆ supportHull  ⇒  无论质量如何分布，质心都在支撑多边形内 ⇒ 不会倾覆。
 * 这是**上界证明**：只用几何，不假设密度、不编造质量；凸包与每个盒都是凸集，只查盒的 4 个角点
 * 即可判定该盒是否完全包含（凸函数极值在顶点）。
 *
 * @returns {{ inside:boolean, maxOutside:number, minClearance:number, point:number[]|null }}
 *   inside=true 表示有界证明成立；否则 maxOutside 是最远越界点的距离（用于诊断与 uncertain 分档）。
 */
export function footprintContainment(boxes, hull) {
  // 空输入 = **无法证明**（不是「证明不成立」）：用 Infinity 与有限越界距离区分开，
  // 免得调用方把「没数据」当成「越界 0.0 格」。
  if (!Array.isArray(boxes) || !boxes.length || !hull || !hull.length) {
    return { inside: false, maxOutside: Infinity, minClearance: 0, point: null, reason: 'empty-input' };
  }
  let maxOutside = 0, minClearance = Infinity, worst = null;
  for (const b of boxes) {
    for (const [x, z] of [[b.x0, b.z0], [b.x1, b.z0], [b.x1, b.z1], [b.x0, b.z1]]) {
      const { outside, insideClearance } = comVsHull(x, z, hull);
      if (outside > maxOutside) { maxOutside = outside; worst = [r3(x), r3(z)]; }
      minClearance = Math.min(minClearance, outside > 0 ? -outside : insideClearance);
    }
  }
  return {
    inside: maxOutside <= 0,
    maxOutside: r3(maxOutside),
    minClearance: Number.isFinite(minClearance) ? r3(minClearance) : null,
    point: worst,
  };
}

/** 承托组件（part + adj 扣合连通簇）的体积加权重心水平投影 [x,z] 与质量代理可靠性。 */
function supportedComponentCom({ part, on, adj, boxOf, defOf }) {
  const ids = new Set([part]);
  const q = [part];
  while (q.length) {
    const cur = q.pop();
    for (const nb of adj.get(cur) || []) {
      if (nb === on || ids.has(nb)) continue;
      ids.add(nb); q.push(nb);
    }
  }
  let sumV = 0, sumX = 0, sumZ = 0;
  let proxyReliable = true, boxCount = 0;
  const unreliableIds = [];
  const allBoxes = [];
  for (const id of ids) {
    const def = defOf(id);
    const unreliable = def && (def.kind === 'minifig' || def.minifig != null);
    if (unreliable) { proxyReliable = false; unreliableIds.push(id); }
    for (const b of boxOf(id) || []) {
      const v = Math.max(0.01, (b.x1 - b.x0) * (b.y1 - b.y0) * (b.z1 - b.z0));
      sumV += v; sumX += v * 0.5 * (b.x0 + b.x1); sumZ += v * 0.5 * (b.z0 + b.z1);
      boxCount++;
      allBoxes.push(b);
    }
  }
  if (!boxCount || sumV <= 0) return { ids: [...ids], com: null, proxyReliable, unreliableIds, boxes: allBoxes };
  return { ids: [...ids], com: [r3(sumX / sumV), r3(sumZ / sumV)], proxyReliable, unreliableIds, boxes: allBoxes };
}

/**
 * 校验并处理 model.restSupports（opt-in）。
 *
 * @param {object} p
 * @param {*}      p.declarations         model.restSupports（原样传入，可能是非数组）
 * @param {fn}     p.boxOf                (id) => 世界多盒数组
 * @param {fn}     p.defOf                (id) => 目录 def
 * @param {fn}     p.partOf               (id) => 零件对象（取 step）
 * @param {Map}    p.connMap              id -> connectors
 * @param {Map}    p.adj                  真实扣合图（只读，用于「非扣合」判定 + 承托簇）
 * @param {fn}     p.isBearerGrounded     (onId, atStep) => boolean（baseAdj 上、step≤atStep 可达）
 * @param {fn}     p.boxesCollide         引擎零穿模判据 (boxesA, boxesB) => hit|null
 * @param {fn}     p.studIntrusionFindings 引擎凸点侵入判据 ({entries, connMap}) => findings
 *
 * @returns { errors, warnings, info, edges, stats, declared }
 *   errors/warnings/info 为完整结构化对象（含 code/msg/parts/declaration 及几何量），
 *   edges 为「可安全加到 supportAdj」的 {part,on,declaration}（仅 stable），
 *   stats 仅在 declared 时由 core.js 合并进 stats。
 */
export function applyRestSupports({
  declarations, boxOf, defOf, partOf, connMap, adj,
  isBearerGrounded, boxesCollide, studIntrusionFindings,
}) {
  const errors = [], warnings = [], info = [], edges = [];
  const declared = declarations !== undefined;
  const stats = { restSupportsDeclared: 0, restSupports: 0, restSupportsUncertain: 0, restSupportsRejected: 0 };
  if (!declared) return { errors, warnings, info, edges, stats, declared: false };

  if (!Array.isArray(declarations)) {
    errors.push({ code: 'rest-support-format', msg: 'restSupports 必须是数组', parts: [], declaration: null });
    return { errors, warnings, info, edges, stats, declared: true };
  }
  stats.restSupportsDeclared = declarations.length;

  const fail = (d, idx, code, msg, extra = {}) => {
    stats.restSupportsRejected++;
    errors.push({ code, msg, parts: [d?.part, d?.on].filter(Boolean), declaration: d?.id ?? `#${idx}`, ...extra });
  };

  // ── 逐条独立校验：格式 → 几何 → 零穿模 → 零侵入 → 方向 → 时序 → 接地 ──
  const valid = [];   // { d, idx, part, on, contact }
  const seenId = new Set();
  for (let idx = 0; idx < declarations.length; idx++) {
    const d = declarations[idx];
    const tag = d && d.id ? d.id : `#${idx}`;
    if (!d || typeof d !== 'object' || Array.isArray(d)) { fail(d, idx, 'rest-support-format', `restSupports ${tag}：每条必须是对象`); continue; }
    if (d.id !== undefined) {
      if (typeof d.id !== 'string' || !d.id) { fail(d, idx, 'rest-support-format', `restSupports ${tag}：id 必须是非空字符串`); continue; }
      if (seenId.has(d.id)) { fail(d, idx, 'rest-support-format', `restSupports ${tag}：id 重复`); continue; }
      seenId.add(d.id);
    }
    const { part, on, face } = d;
    if (typeof part !== 'string' || typeof on !== 'string' || !part || !on) { fail(d, idx, 'rest-support-format', `restSupports ${tag}：需要 part 与 on 两个非空零件 id`); continue; }
    if (part === on) { fail(d, idx, 'rest-support-format', `restSupports ${tag}：part 与 on 不能是同一件`); continue; }
    if (!partOf(part) || !partOf(on)) { fail(d, idx, 'rest-support-format', `restSupports ${tag}：part/on 引用了不存在的零件 id`); continue; }
    if (face !== undefined && face !== '+y') {
      fail(d, idx, 'rest-support-face-unsupported', `restSupports ${tag}：最小可信版本只支持重力 +y 面搁置（收到 face=${JSON.stringify(face)}）；侧向 / 倒挂承托不在本版范围`);
      continue;
    }
    // 非扣合：这对若已真实扣合，就不是「搁置」，而是扣合，声明属于语义错用
    if (adj.get(on)?.has(part)) {
      fail(d, idx, 'rest-support-already-clutched', `restSupports ${tag}：${on} 与 ${part} 已存在真实扣合边（adj），不能用 restSupports 冒充；本特性只登记非扣合搁置`);
      continue;
    }
    // contact 字段（可选）若是伪造坐标会在此被实测推翻；先只校验形状
    if (d.contact !== undefined) {
      const c = d.contact;
      const bad = !c || typeof c !== 'object' || typeof c.planeY !== 'number' || !Number.isFinite(c.planeY)
        || !Array.isArray(c.patch) || c.patch.length !== 4 || !c.patch.every((v) => typeof v === 'number' && Number.isFinite(v))
        || c.patch[0] > c.patch[1] || c.patch[2] > c.patch[3];
      if (bad) { fail(d, idx, 'rest-support-format', `restSupports ${tag}：contact 需要 { planeY:number, patch:[x0,x1,z0,z1] } 且 x0≤x1、z0≤z1`); continue; }
    }

    const onBoxes = boxOf(on) || [], partBoxes = boxOf(part) || [];
    // 零实体穿透（最高优先级硬约束）：两件世界多盒一旦有正体积相交，直接判死，
    // 不得借 allowCollision / 声明豁免 —— 即便穿透发生在接触面之外的侧插也照报。
    const hit = boxesCollide(onBoxes, partBoxes);
    if (hit) {
      fail(d, idx, 'rest-support-penetration', `restSupports ${tag}：${on} 与 ${part} 在格子 [${hit.join(', ')}] 有 3D 实体穿透，搁置不得豁免穿模（不借 allowCollision）`, { at: hit });
      continue;
    }
    const contact = computeContact(onBoxes, partBoxes);
    if (!contact.ok) {
      if (contact.reason === 'not-adjacent') fail(d, idx, 'rest-support-not-adjacent', `restSupports ${tag}：${on} 与 ${part} 相距 ${r3(contact.bestGap)} 格，物理上不存在承重接触面（远处件不能靠声明洗白）`, { bestGap: r3(contact.bestGap) });
      else if (contact.reason === 'empty-boxes') fail(d, idx, 'rest-support-no-face-contact', `restSupports ${tag}：其中一件 occupies:false（无实体盒），没有可承重面`);
      else fail(d, idx, 'rest-support-no-face-contact', `restSupports ${tag}：${on} 顶盒与 ${part} 底盒找不到面接触（侧面相贴 / 点接触 / 线接触都不算承重面；最小版本只认 on 顶面承 part 底面）`, { bestGap: r3(contact.bestGap) });
      continue;
    }
    // 声明 contact 复核（防伪造坐标）
    if (d.contact !== undefined) {
      const c = d.contact;
      const patchSame = c.patch.every((v, i) => Math.abs(v - contact.patch[i]) <= MATCH_TOL);
      if (Math.abs(c.planeY - contact.planeY) > MATCH_TOL || !patchSame) {
        fail(d, idx, 'rest-support-contact-forged', `restSupports ${tag}：声明 contact 与真实盒实测不符（声明 planeY=${c.planeY} patch=${JSON.stringify(c.patch)}；实测 planeY=${contact.planeY} patch=${JSON.stringify(contact.patch)}）——接触面由 partBoxes 求出，不采信手写坐标`, { computedPlaneY: contact.planeY, computedPatch: contact.patch });
        continue;
      }
    }
    // 零未接凸点侵入：承重面不得有未被底孔接住的凸点顶住被搁置件
    const intr = studIntrusionFindings({
      entries: [{ id: on, def: defOf(on), boxes: onBoxes }, { id: part, def: defOf(part), boxes: partBoxes }],
      connMap,
    }).filter((f) => (f.studOwner === on && f.intruder === part) || (f.studOwner === part && f.intruder === on));
    if (intr.length) {
      fail(d, idx, 'rest-support-stud-intrusion', `restSupports ${tag}：承重面有未被接住的凸点侵入 ${part}（${intr.length} 处，沿轴压入最深 ${Math.max(...intr.map((f) => f.axisOverlapPlates))} 片）——实物会被凸点顶住装不平`, { intrusions: intr.length });
      continue;
    }
    // 方向：承重件必须在被搁置件之下（其整体最低面不得高于 part 的最低面）
    const onLow = Math.min(...onBoxes.map((b) => b.y0)), partLow = Math.min(...partBoxes.map((b) => b.y0));
    if (onLow > partLow + FACE_TOL) {
      fail(d, idx, 'rest-support-wrong-direction', `restSupports ${tag}：方向错误——承重件 ${on}（底 y0=${r3(onLow)}）不在被搁置件 ${part}（底 y0=${r3(partLow)}）下方，+y 重力搁置要求 on 在下`);
      continue;
    }
    // 时序：承重件不得晚于被搁置件放置
    const onStep = partOf(on).step, partStep = partOf(part).step;
    if (onStep > partStep) {
      fail(d, idx, 'rest-support-late-bearer', `restSupports ${tag}：承重件 ${on} 在第 ${onStep} 步才放，晚于被搁置件 ${part} 的第 ${partStep} 步——放置时无面可搁`);
      continue;
    }
    // 接地：承重方必须由「地面或更早合法结构」支撑（baseAdj、step ≤ partStep 可达），
    // rest 边之间不能互相当作接地证据 → A托B / B托A 悬空环在这里全部落空。
    if (!isBearerGrounded(on, partStep)) {
      fail(d, idx, 'rest-support-ungrounded-bearer', `restSupports ${tag}：承重件 ${on} 在 step ≤ ${partStep} 的合法结构里没有连到底座（自身悬空）；restSupports 只补最后一跳，悬空环不能互相洗白`);
      continue;
    }
    valid.push({ d, idx, part, on, contact, onStep, partStep });
  }

  // ── 显式有向环检测（在 part→on 声明关系上，兜住任何自洽却成环的声明组）──
  const byPart = new Map();
  for (const v of valid) {
    if (!byPart.has(v.part)) byPart.set(v.part, []);
    byPart.get(v.part).push(v);
  }
  const cycleOf = (start) => {
    // 沿 part→on→(on 作为 part)→... 走；遇到回到 start 或走不动为止
    let cur = start, hops = 0;
    const seen = new Set();
    while (hops++ <= byPart.size + 1) {
      if (seen.has(cur)) return cur === start;
      seen.add(cur);
      const next = byPart.get(cur);
      if (!next || !next.length) return false;
      cur = next[0].on;
      if (cur === start) return true;
    }
    return false;
  };
  const acyclic = [];
  for (const v of valid) {
    if (cycleOf(v.part)) {
      fail(v.d, v.idx, 'rest-support-cycle', `restSupports ${v.d.id ?? `#${v.idx}`}：声明组 part→on 存在有向环（${v.part}↔${v.on} 一类互托），悬空环不得互相洗白`);
    } else acyclic.push(v);
  }

  // ── 稳定性：承托组件重心 vs 支撑多边形；不证明稳定就不当可用 ──
  for (const v of acyclic) {
    const { d, idx, part, on, contact } = v;
    const tag = d.id ?? `#${idx}`;
    const comp = supportedComponentCom({ part, on, adj, boxOf, defOf });
    if (!comp.com) {
      fail(d, idx, 'rest-support-unstable', `restSupports ${tag}：承托组件无实体盒，无法求重心，不能判为可用`);
      continue;
    }
    const { outside, insideClearance } = comVsHull(comp.com[0], comp.com[1], contact.hull);
    // ── 质量无关的**有界稳定证明**（不编造质量）──
    // 若整件承托组件的水平投影完全落在支撑多边形（接触 patch 的凸包）内，则不论质量如何分布，
    // 质心（质量在实体材料上的凸组合）必然也在支撑多边形内 ⇒ 不会倾覆。这是纯几何上界证明，
    // 不假设密度、不采信任何质量代理，因此对人仔这类「质量代理不可靠」件同样有效。
    const contain = footprintContainment(comp.boxes, contact.hull);
    const boundProof = contain.inside && contact.hull.length >= 3;
    let stability, stabilityBasis;
    if (boundProof) {
      // 有界证明成立：质量未知也能判定「不可能越出支撑多边形」
      stability = 'stable';
      stabilityBasis = 'footprint-contained';
    } else if (outside > RESOLUTION) {
      // 质心水平投影明显越出支撑多边形：代理可靠即明确失稳；代理不可靠且越界仍在误差带内 → 不确定
      if (!comp.proxyReliable && outside <= UNCERTAIN_ABOVE) { stability = 'uncertain'; stabilityBasis = 'proxy-unreliable-and-near-edge'; }
      else { stability = 'unstable'; stabilityBasis = 'com-outside-hull'; }
    } else if (outside > 0) {
      // 质心在凸包外但越界量在断言下限内（贴边），任何代理都不能证明稳定
      stability = 'uncertain';
      stabilityBasis = 'com-on-edge';
    } else if (!comp.proxyReliable) {
      // 质心落在支撑多边形内，但质量代理不可靠（人仔/薄壳，误差 ~0.2 格）且足迹未被支撑多边形
      // 完全包住：真实质心可能已被低估/高估到域外，**无法证明稳定** → 明确不确定，绝不当可用
      stability = 'uncertain';
      stabilityBasis = 'proxy-unreliable';
    } else if (insideClearance <= RESOLUTION) {
      // 质心恰好压在支撑多边形边界上（贴边），裕度为零 → 无法证明稳定
      stability = 'uncertain';
      stabilityBasis = 'com-on-edge';
    } else {
      stability = 'stable';
      stabilityBasis = 'volume-proxy';
    }
    const base = {
      parts: [part, on], declaration: tag,
      planeY: contact.planeY, patch: contact.patch,
      // 多点异高接触：主承重面仍按接触面积最大的一层，但把全部平面如实列出（可复核）
      multiPlane: contact.multiPlane === true, planeYs: contact.planeYs || [contact.planeY],
      contactPlanes: (contact.planes || []).map((p) => ({ planeY: p.planeY, area: p.area, patch: p.patch })),
      com: comp.com, supportHull: contact.hull,
      outside: r3(outside), insideClearance: Number.isFinite(insideClearance) ? r3(insideClearance) : null,
      proxyReliable: comp.proxyReliable, unreliableIds: comp.unreliableIds,
      componentIds: comp.ids,
      // 稳定判据来源（可复核）：footprint-contained = 质量无关几何证明；volume-proxy = 体积代理；
      // 其余为不确定/失稳的成因。footprintOutside = 足迹最远越界距离（0 = 完全落在支撑多边形内）。
      stabilityBasis,
      footprintContained: contain.inside,
      footprintOutside: Number.isFinite(contain.maxOutside) ? contain.maxOutside : null,
      footprintWorstPoint: contain.point,
      // 明确的「无质量数据」声明：本模块全程不读任何质量/密度字段，稳定结论只来自几何。
      massAssumed: false,
      rest: true, clutch: false, rigid: false,
    };
    if (stability === 'unstable') {
      fail(d, idx, 'rest-support-unstable', `restSupports ${tag}：承托组件重心水平投影 [x=${comp.com[0]}, z=${comp.com[1]}] 越出支撑多边形 ${r3(outside)} 格（> ${RESOLUTION}），且足迹最远越界 ${contain.maxOutside} 格（未被支撑多边形包住，无法给出质量无关的有界证明），真实重力下会倾覆——碰一下不能判可用`, base);
    } else if (stability === 'uncertain') {
      stats.restSupportsUncertain++;
      info.push({
        ...base, code: 'rest-support-uncertain', provenStable: false,
        msg: `restSupports ${tag}：${part} 搁在 ${on} 上（planeY=${contact.planeY}，patch=${JSON.stringify(contact.patch)}）已登记，但承托组件稳定性**未证明**（判据=${stabilityBasis}；足迹越界 ${Number.isFinite(contain.maxOutside) ? contain.maxOutside : '无法计算'} 格 ⇒ 无质量无关证明；体积代理 ${comp.proxyReliable ? '可靠' : '不可靠'}，质心越界 ${r3(outside)} 格、内部裕度 ${r3(insideClearance)} 格）——仅登记「重力搁置接触」，**非扣合、非刚性、非稳定结论**，按保守口径不作为支撑边、floating 保留；需按真实质量 / 官方几何人工复核`,
      });
    } else {
      stats.restSupports++;
      edges.push({ part, on, declaration: tag });
      info.push({
        ...base, code: 'rest-support', provenStable: true,
        msg: stabilityBasis === 'footprint-contained'
          ? `restSupports ${tag}：${part} 由 ${on} 在 +y 面搁置承重（planeY=${contact.planeY}，patch=${JSON.stringify(contact.patch)}）；承托组件水平足迹完全落在支撑多边形内（最远越界 0 格）⇒ **质量无关的有界稳定证明**（不假设任何密度/质量，质心必在支撑域内）——**重力搁置，非扣合、非刚性**：只进支撑图，partsConnected/studPairCount 仍为 0`
          : `restSupports ${tag}：${part} 由 ${on} 在 +y 面搁置承重（planeY=${contact.planeY}，patch=${JSON.stringify(contact.patch)}，承托组件重心 [x=${comp.com[0]}, z=${comp.com[1]}] 落在支撑多边形内，内部裕度 ${r3(insideClearance)} 格，体积代理可靠）——**重力搁置，非扣合、非刚性**：只进支撑图，partsConnected/studPairCount 仍为 0`,
      });
    }
  }
  return { errors, warnings, info, edges, stats, declared: true };
}
