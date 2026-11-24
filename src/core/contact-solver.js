// src/core/contact-solver.js
// 「重力搁置接触候选」纯函数求解器（不依赖 fs / DOM / core.js，由调用方注入引擎原语）。
//
// 目的：把一个带 pose 的零件（如坐姿人仔 73200）或**整条组件链**（坐姿腿 + 躯干 + 头 + 帽）
// 搁到座舱承重面上时：
//   · y 由「真实承重顶面 − 姿势件最低盒底面」自动求得（受约束算法产出的精确小数是合法求解，
//     AGENTS.md 禁止的是手算捏造悬空小数，不是这里由几何反解出的 y）；
//   · x/z 由「座舱容纳范围」按步长枚举；
//   · 不靠「无底孔 / findCandidates=0」拒绝（rest ≠ clutch，无 receptor 也能搁置）；
//   · 逐候选过零穿模 / 零 stud-intrusion / 方向 / 车顶净高 / 容纳范围；
//   · 输出全部几何可行候选 + margin（含被拒原因分布），供模型与人工复核。
//
// ─────────────────── 2026-11-10 修复的三处求解漏洞（本文件的核心变更） ───────────────────
// ① 【联合外框假接触】旧实现把整件所有盒的 **union 外框** 当底面：`|union.y0 − top|` 与
//    「union ∩ patch」都被当成面接触证据。阶梯件（93606 六段台阶）的 union.y0 是最低一级的
//    底面，而承重面若压在**另一级**下方，旧实现照样给出一个非退化 patch —— 那是空中的假接触。
//    现在接触面一律走 **rest-support.js 的 computeContact()（同一个实现，逐盒真实面交集）**：
//    只有「承重盒 y1 == 被搁置盒 y0 且水平重叠 > 0.05」才算 patch；多层不同高度接触面
//    （刚体不可能同时贴两个高度）由 computeContact 报 multi-plane-contact。
// ② 【跳过承重件自身碰撞】旧实现 `if (ob.id === be.id) continue;` 把承重件整件排除在零穿模
//    检查之外，注释里的理由是「承重件只面接触，已由 ③④ 保证」——但 ③④ 只检查**整件外框底面**，
//    根本不检查被搁置件的其它盒是否会插进承重件的**另一个盒**（L 形转角、多盒壳体、带竖壁的
//    座舱）。现在承重件的盒与障碍一起进碰撞检查（面接触靠 boxesHit 的 0.10 片容差天然不触发），
//    候选上标 `bearerCollisionChecked: true`。
// ③ 【遗漏邻件凸点侵入】旧实现 studIntrusionFindings 只喂了 [BEARING, REST_PART] 两项，
//    邻件（承重件之外的车身件）顶凸点扎进人仔腿里完全查不到。现在把**候选附近的全部障碍件**
//    （带 conn/def）与整条组件的每个成员一起喂进引擎判据，成员↔邻件双向都查。
//
// ─────────────────── 组件模式（2026-11-10 新增） ───────────────────
// `component: { members: [{ key, part, pose, poseRequired, offset:[dx,dy,dz] }] }`：
//   · 成员 offset 是组件本地偏移，随候选 rot 一起绕 +y 旋转（与 core.rotXZ / viewer baseMatrix
//     同口径，本文件内 `rotateXZLocal` 与 core.rotXZ 由测试逐值对拍）；
//   · 每个成员的几何由注入的 `boxesFor(partNo, pose, at, rot)` 给出（core.partBoxes 即满足）；
//   · **不把站姿平移冒充屈腿**：成员声明 pose 时必须真的改变碰撞几何（posed ≠ standing），
//     否则整组件判 `pose-not-applied`；`poseRequired: true` 的成员没写 pose 判 `standing-pose`；
//     pose 未在 part-pose.js 注册 / 用错零件判 `bad-pose`。整链的 chainTopOffset 由**实际盒**
//     反解（不再依赖调用方手填的 17.34 常数）。
//   · 关闭车顶：`clearance.roofIds` 列出的车顶件必须出现在 obstacles 里，缺一即**全部候选**
//     被 `missing-roof` 拒绝（不许把车顶拿掉再求解）；候选逐个算 `roofClearance`（车顶盒底面 −
//     组件最高点），并在 obstacles 里做真实盒碰撞。
//
// 刻意不做的事：不判定「稳定」、不产生支撑边、不重分类质量代理（那是 rest-support.js
// 与质量证据的职责）。本求解器只回答「几何上有没有一个放得下、不穿模、不顶凸点、
// 方向正确、不撞车顶、姿态是真的」的搁置位——把「几何是否有解」与「质量估算是否可信」分开。
//
// 可供 builder 接入的纯函数：
//   solveRestContacts({...})                     → { candidates, rejected, config }
//   buildComponentProbe(component, {boxesFor, connectorsFor})  → 组件探针（纯）
//   toRestSupportDeclaration(candidate, {id})    → 可直接写进 model.restSupports 的声明
//   serializeRestSupportPlan(candidates, opts)   → 去重择优后的 restSupports 数组（纯 JSON）

import { computeContact, CONTACT_FACE_TOL, CONTACT_PATCH_EPS } from './rest-support.js';
import { normalizePose, STANDING_POSE, poseForPart } from './part-pose.js';

const r4 = (v) => Math.round(v * 1e4) / 1e4 || 0;
const r6 = (v) => Math.round(v * 1e6) / 1e6 || 0;
const r3 = (v) => Math.round(v * 1000) / 1000 || 0;

/** AABB 正体积相交（返回相交格子描述或 null）。与 core.js boxesCollide 同口径。 */
function boxesHit(a, b, tol = { x: 0.04, y: 0.1, z: 0.04 }) {
  for (const A of a) for (const B of b) {
    const dx = Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0);
    const dy = Math.min(A.y1, B.y1) - Math.max(A.y0, B.y0);
    const dz = Math.min(A.z1, B.z1) - Math.max(A.z0, B.z0);
    if (dx > tol.x && dy > tol.y && dz > tol.z) {
      return [r4(Math.max(A.x0, B.x0)), r4(Math.max(A.y0, B.y0)), r4(Math.max(A.z0, B.z0))];
    }
  }
  return null;
}

const union = (boxes) => (boxes.length ? {
  x0: Math.min(...boxes.map((b) => b.x0)), x1: Math.max(...boxes.map((b) => b.x1)),
  y0: Math.min(...boxes.map((b) => b.y0)), y1: Math.max(...boxes.map((b) => b.y1)),
  z0: Math.min(...boxes.map((b) => b.z0)), z1: Math.max(...boxes.map((b) => b.z1)),
} : null);

/** 两簇盒在 x/z 平面上的最近间距（格；用于邻件凸点侵入的预筛）。 */
function planGap(a, b) {
  let best = Infinity;
  for (const A of a) for (const B of b) {
    const gx = Math.max(0, A.x0 - B.x1, B.x0 - A.x1);
    const gz = Math.max(0, A.z0 - B.z1, B.z0 - A.z1);
    best = Math.min(best, Math.hypot(gx, gz));
  }
  return best;
}

/** 绕竖直轴 +y 旋转（俯视逆时针）。**必须与 core.rotXZ 逐值一致**（测试对拍）。 */
export function rotateXZLocal(x, z, rot) {
  const t = (rot * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t);
  return [r6(x * c + z * s), r6(-x * s + z * c)];
}

const boxSig = (b) => [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].map(r6).join(',');
const boxesSig = (boxes) => boxes.map(boxSig).sort().join(';');

/**
 * 把「组件声明」编译成与单件模式同一形状的探针（纯函数，不读文件）。
 *
 * @param {object} component { id?, members: [{ key, part, pose?, poseRequired?, offset? }] }
 * @param {object} inject    { boxesFor(partNo,pose,at,rot), connectorsFor?(partNo,pose,at,rot),
 *                             defFor?(partNo) }
 *   defFor 供 studIntrusionFindings 判定「两件是否已真实扣合」：**必须给**，否则组件内部
 *   本来扣合的一对（如头顶凸点 ↔ 帽底孔）会被当成「未扣合的侵入」误报。缺省时组件成员
 *   只喂 `def: null`，引擎的 partsConnected 无法成立，故内部对会被误判——这是刻意暴露
 *   给调用方的集成前置（见 docs 集成步骤），不在模块内假装能推断。
 * @returns {{ members, boxesAt, connectorsAt, byMemberAt, poseEvidence, poseFatal, defs, topOffsetAt }}
 */
export function buildComponentProbe(component, { boxesFor, connectorsFor, defFor } = {}) {
  if (!component || !Array.isArray(component.members) || component.members.length === 0) {
    throw new Error('buildComponentProbe: component.members 必须是非空数组');
  }
  if (typeof boxesFor !== 'function') {
    throw new Error('buildComponentProbe: 需要注入 boxesFor(partNo, pose, at, rot)');
  }
  const seen = new Set();
  const members = component.members.map((m, i) => {
    if (!m || typeof m !== 'object') throw new Error(`buildComponentProbe: 第 ${i} 个成员不是对象`);
    const key = String(m.key ?? m.id ?? `m${i}`);
    if (seen.has(key)) throw new Error(`buildComponentProbe: 成员 key 重复：${key}`);
    seen.add(key);
    if (!m.part) throw new Error(`buildComponentProbe: 成员 ${key} 缺 part`);
    const off = m.offset ?? [0, 0, 0];
    if (!Array.isArray(off) || off.length !== 3 || !off.every(Number.isFinite)) {
      throw new Error(`buildComponentProbe: 成员 ${key} 的 offset 必须是 3 个有限数`);
    }
    return {
      key, part: String(m.part), pose: m.pose,
      poseRequired: m.poseRequired === true, offset: off.slice(),
    };
  });
  // 组件内部扣合链：显式链接，或按成员声明顺序串成一条链（最小区间）
  const links = Array.isArray(component.links) && component.links.length
    ? component.links.map((l) => (Array.isArray(l) ? { a: String(l[0]), b: String(l[1]) } : { a: String(l.a), b: String(l.b) }))
    : members.slice(1).map((m, i) => ({ a: members[i].key, b: m.key }));

  // 成员世界坐标：**刚体绕 +y 旋转必须按「盒足迹中心」做基准换算，不能直接把 at（min-corner）当点转**。
  // 90°/270° 下 at 的 min-corner 会映射成 max-corner（[1,2]×[1,2] 转 270° 后包住 [-2,-1]×[1,2]，
  // 原 min-corner (1,1) 的像 (-1,1) 已是 x 方向最大角），直接转 at 会整整错 1 格，链内凸点↔底孔随之
  // 错位（本会话实测：错位后 torso↔head / head↔cap 在 rot=270 断开）。
  //
  // 推导（一阶，逐一可复核）：partBoxes 的世界盒 = at + L(rot)，L(rot) 是 at=0 时的本地盒集。
  // 整体绕组件原点刚体旋转 R 后：R(at + L(0)) = R(at) + R(L(0))；而 L(rot) = R(L(0)) + t。
  // 用盒足迹中心 c(rot) 表示：at_R + c(R) = R(at_0 + c(0))  ⇒  at_R = R(at_0 + c(0)) − c(R)。
  // 即「把（组件本地偏移 + rot=0 足迹中心）当点旋转，再减去 rot 下的足迹中心」。
  const centerCache = new Map();   // `${key}|${rot}` -> [cx, cz]（at=0 时盒集足迹中心）
  const localCenter = (m, rot) => {
    const k = `${m.key}|${rot}`;
    if (centerCache.has(k)) return centerCache.get(k);
    const bx = boxesFor(m.part, m.pose, [0, 0, 0], rot) || [];
    const c = bx.length
      ? [(Math.min(...bx.map((b) => b.x0)) + Math.max(...bx.map((b) => b.x1))) / 2,
         (Math.min(...bx.map((b) => b.z0)) + Math.max(...bx.map((b) => b.z1))) / 2]
      : [0, 0];
    centerCache.set(k, c);
    return c;
  };
  const memberAt = (m, at, rot) => {
    const c0 = localCenter(m, 0);
    const cR = localCenter(m, rot);
    const [rx, rz] = rotateXZLocal(m.offset[0] + c0[0], m.offset[2] + c0[1], rot);
    return [r4(at[0] + rx - cR[0]), r4(at[1] + m.offset[1]), r4(at[2] + rz - cR[1])];
  };
  const byMemberAt = (at, rot) => {
    const map = new Map();
    for (const m of members) {
      const boxes = boxesFor(m.part, m.pose, memberAt(m, at, rot), rot) || [];
      for (const b of boxes) b._owner = m.key;
      map.set(m.key, boxes);
    }
    return map;
  };
  const boxesAt = (at, rot) => {
    const out = [];
    for (const boxes of byMemberAt(at, rot).values()) out.push(...boxes);
    return out;
  };
  const connectorsAt = (at, rot) => {
    const out = [];
    for (const m of members) {
      const conn = typeof connectorsFor === 'function'
        ? (connectorsFor(m.part, m.pose, memberAt(m, at, rot), rot) || { studs: [], receptors: [] })
        : { studs: [], receptors: [] };
      out.push({ key: m.key, conn });
    }
    return out;
  };

  // ── 姿态证据（一次性，与 at/rot 无关）：pose 必须真的改变碰撞几何 ──
  const poseEvidence = {};
  let poseFatal = null;
  for (const m of members) {
    const ev = { key: m.key, part: m.part, pose: m.pose ?? null, poseId: STANDING_POSE, standing: true, applicable: false, moved: null, maxShift: 0, error: null };
    poseEvidence[m.key] = ev;
    if (m.pose === undefined || m.pose === null) {
      if (m.poseRequired) { poseFatal = { reason: 'standing-pose', member: m.key }; }
      continue;
    }
    let id;
    try { id = normalizePose(m.pose); } catch (e) { ev.error = e.message; poseFatal = { reason: 'bad-pose', member: m.key, msg: e.message }; continue; }
    ev.poseId = id;
    if (id === STANDING_POSE) {
      if (m.poseRequired) poseFatal = poseFatal || { reason: 'standing-pose', member: m.key };
      continue;
    }
    try { poseForPart(m.part, id); ev.applicable = true; } catch (e) { ev.error = e.message; poseFatal = poseFatal || { reason: 'bad-pose', member: m.key, msg: e.message }; continue; }
    // 「站姿平移冒充屈腿」守卫：注入的 boxesFor 必须真的按 pose 改变了盒（否则就是把站姿整体平移）
    let posed, standing;
    try {
      posed = boxesFor(m.part, id, [0, 0, 0], 0) || [];
      standing = boxesFor(m.part, undefined, [0, 0, 0], 0) || [];
    } catch (e) {
      ev.error = e.message; poseFatal = poseFatal || { reason: 'bad-pose', member: m.key, msg: e.message };
      continue;
    }
    ev.moved = boxesSig(posed) !== boxesSig(standing);
    let shift = 0;
    if (ev.moved && posed.length === standing.length) {
      const p = posed.map(boxSig).sort(), s = standing.map(boxSig).sort();
      // 逐盒比较角点位移（仅诊断幅度，不参与判定）
      for (let i = 0; i < p.length; i++) {
        const a = p[i].split(',').map(Number), b = s[i].split(',').map(Number);
        for (let k = 0; k < 6; k++) shift = Math.max(shift, Math.abs(a[k] - b[k]));
      }
    }
    ev.maxShift = r3(shift);
    if (!ev.moved) poseFatal = poseFatal || { reason: 'pose-not-applied', member: m.key };
  }

  return {
    members, links, boxesAt, connectorsAt, byMemberAt, poseEvidence, poseFatal,
    defs: new Map(members.map((m) => [m.key, typeof defFor === 'function' ? (defFor(m.part) ?? null) : null])),
    topOffsetAt: (at, rot) => {
      const boxes = boxesAt(at, rot);
      return boxes.length ? r4(Math.max(...boxes.map((b) => b.y1)) - at[1]) : null;
    },
  };
}

/** 单件模式的探针（向后兼容：调用方直接给 partBoxesAt / connectorsAt）。 */
function legacyProbe(partBoxesAt, connectorsAt, partDef) {
  if (typeof partBoxesAt !== 'function') throw new Error('solveRestContacts: 需要 partBoxesAt，或改用 component + boxesFor');
  const byMemberAt = (at, rot) => {
    const boxes = partBoxesAt(at, rot) || [];
    for (const b of boxes) b._owner = 'REST_PART';
    return new Map([['REST_PART', boxes]]);
  };
  return {
    members: [{ key: 'REST_PART', part: null, pose: null, offset: [0, 0, 0] }],
    links: [],
    boxesAt: (at, rot) => byMemberAt(at, rot).get('REST_PART'),
    byMemberAt,
    connectorsAt: (at, rot) => [{ key: 'REST_PART', conn: (typeof connectorsAt === 'function' ? connectorsAt(at, rot) : null) || { studs: [], receptors: [] } }],
    poseEvidence: {},
    poseFatal: null,
    defs: new Map([['REST_PART', partDef || null]]),
    topOffsetAt: (at, rot) => {
      const boxes = byMemberAt(at, rot).get('REST_PART');
      return boxes.length ? r4(Math.max(...boxes.map((b) => b.y1)) - at[1]) : null;
    },
  };
}

/**
 * 求所有几何可行的搁置接触候选。
 *
 * @param {object} p
 * @param {fn}   p.partBoxesAt     [单件模式] (at, rot) => 世界多盒数组
 * @param {fn}   p.connectorsAt    [单件模式] (at, rot) => {studs,receptors}
 * @param {object} p.component     [组件模式] { members:[{key,part,pose,poseRequired,offset}] }
 * @param {fn}   p.boxesFor        [组件模式] (partNo, pose, at, rot) => 世界多盒（如 core.partBoxes 包装）
 * @param {fn}   p.connectorsFor   [组件模式] (partNo, pose, at, rot) => 连接器
 * @param {fn}   p.defFor          (partNo) => 目录 def（组件内部扣合判定必需；缺省则内部对会被误报侵入）
 * @param {fn}   p.partsConnected  引擎真实扣合判据（组件链逐 rot 复核对必需；缺省则跳过链审计并如实报告）
 * @param {object} p.partDef       [单件模式] 该件的目录 def（同上，缺省则与承重件的合法扣合判不出来）
 * @param {object[]} p.bearings    承重面 [{ id, top, patch?, boxes, def?, conn? }]
 *                                 top 必须是该件某个盒的 y1（否则整条承重面被 `bearing-top-not-a-face` 拒绝）
 * @param {object[]} p.obstacles   全车障碍盒 [{ id, boxes, def?, conn? }]（含车身与**关闭的车顶**）
 * @param {object} p.containment   { x:[min,max], z:[min,max] } 容纳范围（整组件 footprint 必须落内）
 * @param {object} p.clearance     { solidCeiling?:number|null, chainTopOffset?:number, roofIds?:string[] }
 * @param {fn}   p.studIntrusionFindings 引擎凸点侵入判据 ({entries,connMap}) => findings
 * @param {object} p.opts          { rots, step, faceTol, neighborGap }
 * @returns { candidates, rejected, config }
 */
export function solveRestContacts({
  partBoxesAt, connectorsAt, partDef, component, boxesFor, connectorsFor, defFor, partsConnected,
  bearings = [], obstacles = [], containment, clearance = {},
  studIntrusionFindings, opts = {},
}) {
  const rots = opts.rots || [0, 90, 180, 270];
  const step = opts.step ?? 0.5;
  const faceTol = opts.faceTol ?? CONTACT_FACE_TOL;
  const neighborGap = opts.neighborGap ?? 0.6;   // 格：邻件凸点只可能从这么近的地方扎进来
  const candidates = [];
  const rejected = {};
  const bump = (k) => { rejected[k] = (rejected[k] || 0) + 1; };

  if (!containment || !Array.isArray(containment.x) || !Array.isArray(containment.z)) {
    throw new Error('solveRestContacts: 需要 containment.x / containment.z（座舱容纳范围），不接受「无边界」枚举');
  }
  if (!Array.isArray(bearings)) throw new Error('solveRestContacts: bearings 必须是数组');
  if (!Array.isArray(obstacles)) throw new Error('solveRestContacts: obstacles 必须是数组');

  const mode = component ? 'component' : 'single';
  const probe = component
    ? buildComponentProbe(component, { boxesFor, connectorsFor, defFor })
    : legacyProbe(partBoxesAt, connectorsAt, partDef);
  const memberKeys = new Set(probe.members.map((m) => m.key));

  const config = {
    mode, rots, step, faceTol, bearings: bearings.length, obstacles: obstacles.length,
    members: probe.members.map((m) => ({ key: m.key, part: m.part, pose: m.pose ?? null, offset: m.offset })),
    poseEvidence: probe.poseEvidence, roofIds: clearance.roofIds || null,
    studCoverage: { neighboursTotal: 0, neighboursWithConnectors: 0, neighboursMissingConnectors: 0, entries: 0, withConnectors: 0, skipped: 0, defsProvided: 0, evaluated: 0 },
    contactImpl: 'rest-support.computeContact（逐盒真实面交集，共享实现）',
  };

  // ── 组件级致命前置（与候选位置无关）──
  if (probe.poseFatal) {
    bump(probe.poseFatal.reason);
    config.fatal = probe.poseFatal;
    config.msg = probe.poseFatal.reason === 'standing-pose'
      ? `组件成员 ${probe.poseFatal.member} 要求真实姿态但没写 pose（或写成站姿）——站姿平移不能冒充屈腿`
      : probe.poseFatal.reason === 'pose-not-applied'
        ? `组件成员 ${probe.poseFatal.member} 声明了 pose，但注入的 boxesFor 返回的碰撞盒与站姿逐盒相同——这是「网格坐了、盒还站着」的假姿态，拒绝求解`
        : `组件成员 ${probe.poseFatal.member} 的 pose 不合法：${probe.poseFatal.msg}`;
    return { candidates, rejected, config };
  }

  // ── 承重面合法性：top 必须是真实盒顶面（拒绝调用方编造的扁平高度）──
  const goodBearings = [];
  for (const be of bearings) {
    const boxes = be.boxes || [];
    if (!boxes.length) { bump('bearing-empty'); continue; }
    if (typeof be.top !== 'number' || !Number.isFinite(be.top)) { bump('bearing-top-not-a-face'); continue; }
    const tops = boxes.map((b) => b.y1);
    if (!tops.some((y) => Math.abs(y - be.top) <= faceTol)) { bump('bearing-top-not-a-face'); continue; }
    goodBearings.push(be);
  }

  // ── 障碍/承重件合并成一张碰撞表：**承重件自身不再被跳过**（漏洞 ②）──
  const collisionMap = new Map();   // id -> 盒数组
  const addBoxes = (id, boxes) => {
    if (!Array.isArray(boxes) || !boxes.length) return;
    if (!collisionMap.has(id)) collisionMap.set(id, []);
    collisionMap.get(id).push(...boxes);
  };
  for (const ob of obstacles) {
    if (!ob || typeof ob.id !== 'string' || memberKeys.has(ob.id)) continue;  // 组件成员自身不与自己碰
    addBoxes(ob.id, ob.boxes);
  }
  for (const be of goodBearings) addBoxes(be.id, be.boxes);
  const collisionEntries = [...collisionMap.entries()];

  // 车顶：必须真的在障碍里（不许拿掉车顶再求解）
  const roofIds = Array.isArray(clearance.roofIds) ? clearance.roofIds.filter((x) => typeof x === 'string') : [];
  if (roofIds.length) {
    const missing = roofIds.filter((id) => !collisionMap.has(id));
    if (missing.length) {
      bump('missing-roof');
      config.fatal = { reason: 'missing-roof', missing };
      config.msg = `缺关闭车顶：obstacles 里没有 ${missing.join(', ')}，拒绝在「车顶被拿掉」的几何上求解搁置位`;
      return { candidates, rejected, config };
    }
  }

  // 邻件（凸点侵入用）：障碍 + 承重件，带 conn/def，按 id 合并
  const studEntries = new Map();   // id -> {id, def, boxes, conn}
  const addStud = (o) => {
    if (!o || typeof o.id !== 'string' || memberKeys.has(o.id)) return;
    const prev = studEntries.get(o.id);
    if (!prev) studEntries.set(o.id, { id: o.id, def: o.def, boxes: [...(o.boxes || [])], conn: o.conn });
    else {
      if (!prev.def && o.def) prev.def = o.def;
      if (!prev.conn && o.conn) prev.conn = o.conn;
      if (Array.isArray(o.boxes)) prev.boxes.push(...o.boxes);
    }
  };
  for (const ob of obstacles) addStud(ob);
  for (const be of goodBearings) addStud(be);
  const studCandidates = [...studEntries.values()].filter((x) => x.conn);
  config.studCoverage = {
    // 分母是**可能**有凸点的邻件数；entries/withConnectors 是单个候选实际喂进判据的峰值。
    neighboursTotal: studEntries.size,
    neighboursWithConnectors: studCandidates.length,
    neighboursMissingConnectors: studEntries.size - studCandidates.length,
    entries: 0, withConnectors: 0, skipped: 0, defsProvided: 0, evaluated: 0,
  };

  for (const be of goodBearings) {
    for (const rot of rots) {
      // ① y 自动反解：以 at=[0,0,0] 的整组件盒求「相对 at.y 的最低底面偏移」
      const refBoxes = probe.boxesAt([0, 0, 0], rot);
      if (!refBoxes.length) { bump('empty-boxes'); continue; }
      const localBottom = Math.min(...refBoxes.map((b) => b.y0));
      const localFootprint = union(refBoxes);
      const atY = r4(be.top - localBottom);

      // ⓪ 组件链在该 rot 下必须真的扣合（非对称偏移的成员在 90/270 会错位，见 auditComponentChain）。
      //    只在 rot=0 校一次就沿用四向结论 = 未察觉的假连接。
      if (probe.links.length && typeof partsConnected === 'function') {
        const chain = auditComponentChain({ probe, rot, atY, links: probe.links, partsConnected });
        (config.chainAudit ||= {})[rot] = chain;
        if (!chain.connected) {
          bump('chain-broken@rot' + rot);
          if (!config.chainBroken) config.chainBroken = {};
          config.chainBroken[rot] = chain.broken;
          continue;
        }
      }

      // ② x/z 枚举：整组件 footprint 落在容纳范围内
      const atXs = [], atZs = [];
      for (let x = containment.x[0] - localFootprint.x0;
           x <= containment.x[1] - localFootprint.x1 + 1e-9; x += step) atXs.push(r4(x));
      for (let z = containment.z[0] - localFootprint.z0;
           z <= containment.z[1] - localFootprint.z1 + 1e-9; z += step) atZs.push(r4(z));

      for (const atX of atXs) for (const atZ of atZs) {
        const at = [atX, atY, atZ];
        const byMember = probe.byMemberAt(at, rot);
        const boxes = [];
        for (const arr of byMember.values()) boxes.push(...arr);
        if (!boxes.length) { bump('empty-boxes'); continue; }
        const u = union(boxes);

        // ③ 真实面交集（共享 computeContact，逐盒）：不再用 union 外框判假接触
        const contact = computeContact(be.boxes || [], boxes);
        if (!contact.ok) {
          if (contact.reason === 'not-adjacent') bump('not-adjacent');
          else bump('no-face-contact');
          continue;
        }
        // 刚体不可能同时贴住两个不同高度的面：多点异高接触不是合法重力搁置
        if (contact.multiPlane) { bump('multi-plane-contact'); continue; }
        if (Math.abs(contact.planeY - be.top) > faceTol) { bump('no-face-contact'); continue; }
        // 接触面必须就是本件最低面（否则「中间某个盒贴着承重面、更低的部分却穿过去」）
        if (u.y0 < contact.planeY - faceTol) { bump('no-face-contact'); continue; }
        // 容纳范围
        const cx = Math.min(u.x0 - containment.x[0], containment.x[1] - u.x1);
        const cz = Math.min(u.z0 - containment.z[0], containment.z[1] - u.z1);
        if (cx < -1e-6 || cz < -1e-6) { bump('outside-containment'); continue; }

        // ④ 方向：承重件整体最低面不高于本件最低面（on 在下）
        const onLow = Math.min(...(be.boxes || []).map((b) => b.y0));
        if (onLow > u.y0 + faceTol) { bump('wrong-direction'); continue; }

        // ⑤ 车顶净高：chainTop 由**实际盒**反解；solidCeiling 只是可选的扁平天花板补充判据
        const chainTopOffset = probe.topOffsetAt(at, rot);
        const effectiveTopOffset = clearance.chainTopOffset != null
          ? Math.max(chainTopOffset ?? 0, clearance.chainTopOffset)
          : (chainTopOffset ?? 0);
        const chainTop = r4(atY + effectiveTopOffset);
        if (clearance.solidCeiling != null && chainTop > clearance.solidCeiling + faceTol) {
          bump('solid-ceiling'); continue;
        }

        // ⑥ 零 3D 穿模：障碍 **+ 承重件自身**（漏洞 ②）
        let penetration = null;
        for (const [id, obs] of collisionEntries) {
          const hit = boxesHit(obs, boxes);
          if (hit) { penetration = { with: id, at: hit }; break; }
        }
        if (penetration) { bump('penetration:' + penetration.with); continue; }

        // ⑦ 零未接凸点侵入：组件每个成员 ↔ 附近每个邻件（漏洞 ③），双向
        let intrusions = 0;
        if (studIntrusionFindings) {
          const connMap = new Map();
          const entries = [];
          for (const c of probe.connectorsAt(at, rot)) {
            const arr = byMember.get(c.key) || [];
            connMap.set(c.key, c.conn);
            // def 必须交给引擎：组件内部本来扣合的一对要靠它经 partsConnected 排除误报
            entries.push({ id: c.key, def: probe.defs.get(c.key) || null, boxes: arr });
          }
          let withConn = 0;
          for (const [, ob] of studEntries) {
            if (!ob.conn) continue;
            if (planGap(ob.boxes, boxes) > neighborGap) continue;
            connMap.set(ob.id, ob.conn);
            entries.push({ id: ob.id, def: ob.def, boxes: ob.boxes });
            withConn++;
          }
          config.studCoverage.entries = Math.max(config.studCoverage.entries, entries.length);
          config.studCoverage.withConnectors = Math.max(config.studCoverage.withConnectors, withConn);
          config.studCoverage.skipped = Math.max(config.studCoverage.skipped, studEntries.size - withConn);
          config.studCoverage.defsProvided = Math.max(config.studCoverage.defsProvided, [...probe.defs.values()].filter(Boolean).length);
          if (entries.length > 1) {
            config.studCoverage.evaluated++;
            const findings = studIntrusionFindings({ entries, connMap });
            intrusions = findings.filter((f) => memberKeys.has(f.studOwner) || memberKeys.has(f.intruder)).length;
          }
        }
        if (intrusions) { bump('stud-intrusion'); continue; }

        // ⑧ 逐成员面接触（序列化用）：只有「接触盒全部属于同一成员」才能写成一条 restSupports
        const planeY = contact.planeY;
        const owners = new Set();
        for (const m of probe.members) {
          for (const b of byMember.get(m.key) || []) {
            if (Math.abs(b.y0 - planeY) > faceTol) continue;
            for (const ob of be.boxes || []) {
              if (Math.abs(ob.y1 - planeY) > faceTol) continue;
              const ox = Math.min(ob.x1, b.x1) - Math.max(ob.x0, b.x0);
              const oz = Math.min(ob.z1, b.z1) - Math.max(ob.z0, b.z0);
              if (ox > CONTACT_PATCH_EPS && oz > CONTACT_PATCH_EPS) owners.add(m.key);
            }
          }
        }
        const contactMember = owners.size === 1 ? [...owners][0] : null;
        const blockers = [];
        if (!contactMember) blockers.push(owners.size ? 'multi-member-contact' : 'no-contact-owner');
        let memberContact = null;
        if (contactMember) {
          memberContact = computeContact(be.boxes || [], byMember.get(contactMember) || []);
          if (!memberContact.ok || Math.abs(memberContact.planeY - planeY) > faceTol) {
            blockers.push('member-contact-mismatch');
          }
        }

        // ⑨ 车顶净高余量（诊断）：车顶盒底面 − 组件最高点（仅统计平面投影重叠的盒）
        let roofMargin = null;
        if (roofIds.length) {
          for (const id of roofIds) {
            for (const rb of collisionMap.get(id) || []) {
              const ox = Math.min(rb.x1, u.x1) - Math.max(rb.x0, u.x0);
              const oz = Math.min(rb.z1, u.z1) - Math.max(rb.z0, u.z0);
              if (ox <= 0 || oz <= 0) continue;
              const gap = r4(rb.y0 - chainTop);
              roofMargin = roofMargin === null ? gap : Math.min(roofMargin, gap);
            }
          }
        }

        candidates.push({
          bearing: be.id, at, rot, planeY,
          localBottom, patch: contact.patch, patches: contact.patches,
          footprint: { x: [r4(u.x0), r4(u.x1)], z: [r4(u.z0), r4(u.z1)] },
          margins: {
            contact: r4(Math.min(contact.patch[1] - contact.patch[0], contact.patch[3] - contact.patch[2])),
            containmentX: r4(cx), containmentZ: r4(cz),
            roof: roofMargin,
            faceY: r4(Math.abs(contact.planeY - be.top)),
          },
          faceContact: true, clutch: false, rigid: false, massProxyReliable: null,
          contactMember,
          memberContact: memberContact && memberContact.ok ? { planeY: memberContact.planeY, patch: memberContact.patch } : null,
          serializable: blockers.length === 0,
          serializationBlockers: blockers,
          chainTop, chainTopOffset: r4(effectiveTopOffset),
          roofClearance: roofMargin,
          bearerCollisionChecked: true,
        });
      }
    }
  }
  return { candidates, rejected, config };
}

/** 两簇盒的最小间隙（格；3D 距离，用于组件内部链的几何诊断）。 */
function boxGap(a, b) {
  let best = Infinity;
  for (const A of a) for (const B of b) {
    const gx = Math.max(0, A.x0 - B.x1, B.x0 - A.x1);
    const gy = Math.max(0, A.y0 - B.y1, B.y0 - A.y1);
    const gz = Math.max(0, A.z0 - B.z1, B.z0 - A.z1);
    best = Math.min(best, Math.max(gx, gy, gz));
  }
  return best;
}

/**
 * 组件内部扣合链审计（逐 rot）：每条声明的成员对必须真的扣合。
 *
 * 为什么必须逐 rot 查：成员的本地偏移是**非对称**的（60239 人仔链 head/cap 偏移是 [1,·,1]，
 * 而帽 11303 只有一个角上的底孔），绕 +y 旋转 90/270 后，同一个「底孔 ↔ 凸点」会落到不同角。
 * 实测：73200→76382→3626b→11303 四件链在 rot=0/180 成立、rot=90/270 断裂（cap 底孔转走后
 * 不在头凸点下方）。若只在 rot=0 校一次就沿用四向结论，就是一个**未被察觉的假连接**。
 *
 * @param {object} p { probe, rot, atY, links, partsConnected, defFor, connAt }
 * @returns {{ connected:boolean, links:[{a,b,connected}], broken:[string] }}
 */
export function auditComponentChain({ probe, rot, atY, links, partsConnected, connAt }) {
  const boxesAt = (key) => probe.byMemberAt([0, atY, 0], rot).get(key) || [];
  const connOf = (key) => {
    const c = (connAt || probe.connectorsAt)([0, atY, 0], rot).find((x) => x.key === key);
    return c ? c.conn : { studs: [], receptors: [] };
  };
  const posOf = (key) => {
    const m = probe.members.find((x) => x.key === key);
    const [rx, rz] = rotateXZLocal(m.offset[0], m.offset[2], rot);
    return [r4(rx), r4(atY + m.offset[1]), r4(rz)];
  };
  const out = [];
  for (const l of links) {
    const a = probe.members.find((x) => x.key === l.a);
    const b = probe.members.find((x) => x.key === l.b);
    if (!a || !b) { out.push({ a: l.a, b: l.b, connected: false, reason: 'unknown-member' }); continue; }
    const pa = { id: l.a, part: a.part, at: posOf(l.a), rot, pose: a.pose };
    const pb = { id: l.b, part: b.part, at: posOf(l.b), rot, pose: b.pose };
    let connected = false;
    try {
      connected = partsConnected(pa, probe.defs.get(l.a) || null, pb, probe.defs.get(l.b) || null, connOf(l.a), connOf(l.b)) === true;
    } catch { connected = false; }
    // 几何兜底：即使目录 def 缺失，也把两件的盒是否贴住记录下来（诊断，不作为扣合证据）
    out.push({ a: l.a, b: l.b, connected, faceGap: r3(boxGap(boxesAt(l.a), boxesAt(l.b))) });
  }
  const broken = out.filter((x) => !x.connected).map((x) => `${x.a}↔${x.b}`);
  return { connected: broken.length === 0, links: out, broken };
}

/**
 * 把一个候选序列化成可直接写进 `model.restSupports` 的声明（纯函数）。
 * contact 用**该承重成员单独复核过**的 planeY/patch（与 applyRestSupports 的 computeContact
 * 同输入同实现），因此写回模型后不会被 `rest-support-contact-forged` 推翻。
 *
 * @param {object} c      solveRestContacts 的候选
 * @param {object} o      { id?, part?, on? }  默认取 c.contactMember / c.bearing
 * @returns {{id?,part,on,face,contact:{planeY,patch}}}
 */
export function toRestSupportDeclaration(c, o = {}) {
  if (!c || !c.faceContact) throw new Error('toRestSupportDeclaration: 需要 faceContact 候选');
  const part = o.part ?? c.contactMember;
  const on = o.on ?? c.bearing;
  if (!part || !on) throw new Error('toRestSupportDeclaration: 候选缺少 contactMember/bearing，且未显式给 part/on（多成员接触不可序列化）');
  if (c.serializable === false) {
    throw new Error(`toRestSupportDeclaration: 该候选不可序列化为单条 restSupports（${(c.serializationBlockers || []).join(', ')}）`);
  }
  const mc = c.memberContact;
  if (!mc) throw new Error('toRestSupportDeclaration: 候选缺 memberContact（承重成员单独复核结果）');
  const decl = {
    part, on, face: '+y',
    contact: { planeY: r3(mc.planeY), patch: mc.patch.map(r3) },
  };
  if (o.id != null) decl.id = String(o.id);
  return decl;
}

/**
 * 从候选集合去重择优，输出 `model.restSupports` 数组（纯 JSON，可直接落盘）。
 * 每个 (承重成员, 承重件) 只保留 contact margin 最大的一处；排序稳定。
 *
 * @param {object[]} candidates
 * @param {object} o { idPrefix?, max?, minContact? }
 */
export function serializeRestSupportPlan(candidates, o = {}) {
  const minContact = o.minContact ?? 0.25;
  const best = new Map();
  for (const c of candidates || []) {
    if (!c || c.faceContact !== true || c.serializable === false || !c.contactMember || !c.memberContact) continue;
    if ((c.margins?.contact ?? 0) < minContact) continue;
    const key = `${c.contactMember}|${c.bearing}`;
    const prev = best.get(key);
    if (!prev
      || c.margins.contact > prev.margins.contact
      || (c.margins.contact === prev.margins.contact && (c.margins.containmentX + c.margins.containmentZ) > (prev.margins.containmentX + prev.margins.containmentZ))
      || (c.margins.contact === prev.margins.contact && (c.margins.containmentX + c.margins.containmentZ) === (prev.margins.containmentX + prev.margins.containmentZ) && c.rot < prev.rot)) {
      best.set(key, c);
    }
  }
  const rows = [...best.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const prefix = o.idPrefix ?? 'rest';
  const out = rows.slice(0, o.max ?? rows.length).map(([key, c]) => {
    const [member, bearing] = key.split('|');
    return toRestSupportDeclaration(c, { id: `${prefix}-${member}-on-${bearing}`.replace(/\s+/g, '_') });
  });
  return {
    restSupports: out,
    stats: { candidates: (candidates || []).length, groups: best.size, emitted: out.length, minContact },
  };
}
