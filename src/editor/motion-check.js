// 运动检查（共享）：预览、拖动、滑块、键盘、提交同一条路径都走这里。
//
// 为什么单独成模块：
//   · 「每个请求姿态先算后显示/提交」需要一个**唯一**入口，否则预览用一套、提交用另一套，
//     就会出现「预览穿过实体、提交后才报错」或「只查端点、中途穿模被放过」；
//   · qa 脚本与运行时要能对同一份模型得到同一个结论（tools/qa-rigs.mjs 直接 import 本模块）。
//
// 三条口径（不要在别处重复实现）：
//   1. partBoxes 的结果**已经是世界坐标**（core.localToWorld 已含 at），调用方不得再加一次 at。
//   2. 世界盒单位：x/z = 格，y = 片。旋转必须把 y 乘 PLATE 进入米制（core.rotateAboutPivot 就是这个口径）。
//      幻灯片位移 axis 与世界盒同单位：x/z 直接加，y 分量按片直接加，不得再乘 PLATE。
//   3. 多级关节：子关节的轴要随父关节一起变换。等价做法是**从子到父**依次作用矩阵
//      （world = M_parent · M_child · rest），所以遍历顺序是 mech 列表的**逆序**。
//
// 这是**近似检查**，不代替实物验证：
//   · 采样是离散的（记录 step / 容差 / 采样点数），不声称连续网格物理；
//   · 碰撞代理是 AABB / 圆柱代理，不是真实网格；「没报」不等于「一定不碰」；
//   · 轮件（def.wheel）用圆柱代理（绕自身轴旋转不变），避免 AABB 绕轴旋转产生的假碰撞。

import {
  partBoxes, boxesCollide, wheelCylinder, wheelBoxesCollide, rotateAboutPivot, partConnectors,
  connectorPairMatches, mechCandidates, matchMechAxis, PLATE,
} from '../core/core.js';
import { initialJointValue } from '../core/mechanism-pose.js';
import { axisForPart, groupAngle, jointForPart, validGroupAxes } from '../core/group-axes.js';
import { sweepGroupCollision, _obbOfBox, _obbHit, _rotMat } from '../core/collision/sweep.js';

/** 采样容差：分离余量（格）。与 core.MECH_MOTION_TOL 同量级，避免贴合面浮点误报。 */
export const MOTION_TOL = 0.06;
/** 采样步长上限：角度（度）/ 位移（格）。路径越长采样越密，但有上限，避免卡顿。 */
export const SAMPLE_STEP = { hinge: 5, slide: 0.05 };
const MAX_SAMPLES = 96;

const AXIS_IDX = { x: 0, y: 1, z: 2 };
const r6 = (v) => Math.round(v * 1e6) / 1e6 || 0;

/** 错误信息里回显收到的值：null / '45' / true / [] 与数字看起来不一样，用户要能看出区别。 */
function describeValue(v) {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'number') return String(v);
  try { return `${typeof v} ${JSON.stringify(v)}`; } catch { return typeof v; }
}

/** 世界盒 → 角点（[x格, y片, z格]） */
function corners(b) {
  const out = [];
  for (const x of [b.x0, b.x1]) for (const y of [b.y0, b.y1]) for (const z of [b.z0, b.z1]) out.push([x, y, z]);
  return out;
}
function boxOf(points) {
  return {
    x0: Math.min(...points.map((p) => p[0])), x1: Math.max(...points.map((p) => p[0])),
    y0: Math.min(...points.map((p) => p[1])), y1: Math.max(...points.map((p) => p[1])),
    z0: Math.min(...points.map((p) => p[2])), z1: Math.max(...points.map((p) => p[2])),
  };
}

/** 关节在取值 v 时对一个世界点（[x格,y片,z格]）的变换。口径见文件头第 2 条。 */
export function transformPoint(mech, v, pt) {
  if (mech.type === 'slide') return [pt[0] + mech.axis[0] * v, pt[1] + mech.axis[1] * v, pt[2] + mech.axis[2] * v];
  if (mech.type === 'hinge') return rotateAboutPivot(mech.pivot, mech.axis, groupAngle(mech.range, mech.travel, v), pt);
  if (mech.type === 'removable' && Array.isArray(mech.offset)) {
    return [pt[0] + mech.offset[0] * v, pt[1] + mech.offset[1] * v, pt[2] + mech.offset[2] * v];
  }
  return pt.slice();
}

/** 沿一条（父→子排序的）关节链作用到一个点上：从最内层开始往外套。 */
function transformChain(chain, values, pt) {
  let q = pt;
  for (let i = chain.length - 1; i >= 0; i--) q = transformPoint(chain[i], values[chain[i].id] ?? 0, q);
  return q;
}

/** 关节值的默认区间（removable 没有 range 字段，语义固定为 0=在位 / 1=移开）。 */
export function jointRange(mech) {
  if (!mech) return [0, 0];
  if (mech.type === 'removable') return [0, 1];
  const r = Array.isArray(mech.range) ? mech.range : null;
  return r && r.length === 2 && r.every((v) => Number.isFinite(v)) ? [r[0], r[1]] : [0, 0];
}

/**
 * 某个零件在「关节值集合 values」下的世界盒。chain 为该件参与的 mech，**必须按父→子排序**
 * （buildMotionContext 的 jointChain 已保证；见文件头第 3 条）。
 */
export function posedBoxes(part, def, chain, values) {
  const base = partBoxes(part, def);
  if (!base.length) return [];
  if (!chain.length) return base;
  // 逆序作用：先子后父（world = M_parent · M_child · rest）
  const ordered = chain.slice().reverse();
  return base.map((b) => boxOf(corners(b).map((c) => {
    let pt = c;
    for (const mech of ordered) pt = transformPoint(mech, values[mech.id] ?? 0, pt);
    return [r6(pt[0]), r6(pt[1]), r6(pt[2])];
  })));
}

// A rotated plate can clear a lamp even when the enclosing world AABB overlaps it.
// Use the same rigid boxes and axis convention as the CLI for the narrow phase.
function posedObbs(ctx, id, values) {
  const chain = ctx.jointChain(id);
  return (ctx.boxes.get(id) || []).map(box => {
    const obb = _obbOfBox(box);
    if (!chain.length) return obb;
    const [x, y, z] = obb.c;
    const center = transformChain(chain, values, [x, y / PLATE, z]);
    obb.c = [center[0], center[1] * PLATE, center[2]];
    for (let i = chain.length - 1; i >= 0; i--) {
      const joint = chain[i];
      if (joint.type !== 'hinge') continue;
      const rotation = _rotMat(joint.axis, groupAngle(joint.range, joint.travel, values[joint.id] ?? 0));
      if (rotation) obb.axes = obb.axes.map(axis => rotation.map(row =>
        row[0] * axis[0] + row[1] * axis[1] + row[2] * axis[2]));
    }
    return obb;
  });
}

/** 采样点：包含起点、终点，步长 ≤ step，样本数 ≤ MAX_SAMPLES。返回 { values:[...], step, n } */
export function samplePath(from, to, type) {
  const span = Math.abs(to - from);
  const step = SAMPLE_STEP[type] ?? 0.05;
  const n = Math.max(1, Math.min(MAX_SAMPLES, Math.ceil(span / step)));
  const values = [];
  for (let k = 0; k <= n; k++) values.push(from + ((to - from) * k) / n);
  return { values, step: span / n, n };
}

/**
 * 把一组关节按「父→子」排序（父在前）。顺序由 parent 拓扑决定，与 mechanisms 的数组下标无关。
 * 渲染（model-scene.compose）与运动检查（posedBoxes）**必须**用同一个顺序，
 * 否则同一份模型在屏幕上和在判定里的姿态不同：子代理 A 实测把 mechanisms 两条记录对调后，
 * 准入判定用拓扑序、显示仍用数组序，末端位姿差 2.03 格，且能绕过障碍碰撞。
 */
export function orderJointsTopDown(mechs) {
  const byId = new Map();
  for (const m of mechs) if (m && m.id) byId.set(m.id, m);
  const depth = new Map();
  const depthOf = (m, seen = new Set()) => {
    if (!m) return Infinity;
    if (depth.has(m.id)) return depth.get(m.id);
    if (seen.has(m.id)) return Infinity;
    seen.add(m.id);
    const parent = m.parent ? byId.get(m.parent) : null;
    const d = m.parent ? (parent ? depthOf(parent, seen) + 1 : Infinity) : 0;
    seen.delete(m.id);
    if (!Number.isFinite(d)) return Infinity;
    depth.set(m.id, d);
    return d;
  };
  return mechs.slice().sort((a, b) => (depthOf(a) - depthOf(b)) || String(a?.id).localeCompare(String(b?.id)));
}

/**
 * 运动链构建：每件参与的 mech + 每件的世界盒 + 静态件列表。
 * 只读模型，不写。调用方负责在模型变化后重建。
 *
 * `jointChain(partId)` 返回该件参与的关节，**按父→子排序**（见 orderJointsTopDown）：
 * 顺序由 mechanisms[].parent 拓扑决定，而不是数组下标——「把两条记录换个位置」不得改变语义。
 * 同一零件被两个无父子关系的关节同时声明属于歧义拓扑，admitJointRequest 会拒绝；
 * 这里仍给一个确定性的兜底顺序（按 id），保证渲染不会因为输入顺序而抖。
 */
// ─────────────────────────────── 运动上下文按 revision 缓存
//
// 为什么：buildMotionContext 会为**全部**零件算一遍世界盒（partBoxes）。调用方却常在一帧里
// 反复要同一个模型的上下文——关节面板每个关节问一次 getJointMotion、主会话每次 requestJointValue
// 再来一次、document-store 提交前还要复核一次。修复前每问一次就整套重算。
//
// 键仍是「模型对象身份」= revision：document-store 每笔事务/撤销/重做都 clone() 出新对象，
// 从不就地改已装上的模型，所以同对象⇔同内容，不存在读到过期上下文的可能。
const motionCtxCache = new WeakMap();   // modelObject -> { cat, ctx }
export const motionStats = {
  ctxCalls: 0, ctxBuilds: 0, ctxHits: 0, ms: { ctx: 0 },
  reset() { this.ctxCalls = 0; this.ctxBuilds = 0; this.ctxHits = 0; this.ms.ctx = 0; },
};

export function buildMotionContext(model, cat) {
  motionStats.ctxCalls += 1;
  if (model && typeof model === 'object') {
    const hit = motionCtxCache.get(model);
    if (hit && hit.cat === cat) { motionStats.ctxHits += 1; return hit.ctx; }
  }
  const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : 0;
  const ctx = buildMotionContextUncached(model, cat);
  if (t0) motionStats.ms.ctx += ((typeof performance !== 'undefined' && performance.now) ? performance.now() : 0) - t0;
  motionStats.ctxBuilds += 1;
  if (model && typeof model === 'object') motionCtxCache.set(model, { cat, ctx });
  return ctx;
}

function buildMotionContextUncached(model, cat) {
  const parts = (model.parts || []).filter((p) => cat.parts[p.part]);
  const byId = new Map(parts.map((p) => [p.id, p]));
  const mechs = new Map((model.mechanisms || []).filter((m) => m && m.id).map((m) => [m.id, m]));
  const conn = new Map();       // partId → mech[]（模型声明顺序，仅用于归属查询）
  for (const mech of model.mechanisms || []) {
    if (!mech || !mech.parts) continue;
    for (const id of mech.parts) if (!conn.has(id)) conn.set(id, []);
    for (const id of mech.parts) conn.get(id).push(jointForPart(mech, id));
  }
  const boxes = new Map();
  for (const p of parts) {
    try { boxes.set(p.id, partBoxes(p, cat.parts[p.part])); } catch { boxes.set(p.id, []); }
  }
  // 重复关节 id：两条记录共用 id 时，渲染会把两段变换都叠加到同一件上（25° 摆成 50°），
  // 而 getJointMotion / admitJointRequest 只看到其中一条（Map 后写覆盖），
  // 于是「API 说 25°、屏幕上是 50°」。这里先记下来，供 inspectJoint 拒绝。
  const dupIds = new Set();
  {
    const seen = new Set();
    for (const m of model.mechanisms || []) {
      if (!m || !m.id) continue;
      if (seen.has(m.id)) dupIds.add(m.id);
      seen.add(m.id);
    }
  }

  // 拓扑深度：depth(root)=0，depth(child)=depth(parent)+1；环 → Infinity
  const depthMemo = new Map();
  const depthOf = (m, seen = new Set()) => {
    if (!m) return Infinity;
    if (depthMemo.has(m.id)) return depthMemo.get(m.id);
    if (seen.has(m.id)) return Infinity;
    seen.add(m.id);
    const d = m.parent ? (mechs.has(m.parent) ? depthOf(mechs.get(m.parent), seen) + 1 : Infinity) : 0;
    seen.delete(m.id);
    if (!Number.isFinite(d)) return Infinity;
    depthMemo.set(m.id, d);
    return d;
  };
  const chainCache = new Map();
  const jointChain = (partId) => {
    if (chainCache.has(partId)) return chainCache.get(partId);
    const list = orderJointsTopDown(conn.get(partId) || []);
    chainCache.set(partId, list);
    return list;
  };
  return { model, cat, parts, byId, conn, boxes, mechs, jointChain, depthOf, dupIds };
}

if (typeof window !== 'undefined') window.__wbMotionStats = motionStats;

/** 当前保存的姿态值：模型 mechanisms[].pose 优先，其次 default / restAngle / range[0]（唯一口径见 core/mechanism-pose.js）。 */
export function poseValues(model) {
  const out = {};
  for (const mech of model.mechanisms || []) {
    if (!mech || !mech.id) continue;
    out[mech.id] = initialJointValue(mech);
  }
  return out;
}

/** 轮件用圆柱代理：绕自身轴旋转时形状不变，AABB 会假碰撞。 */
function wheelOf(part, def) {
  try { return def && def.wheel ? wheelCylinder(part, def) : null; } catch { return null; }
}
/** 圆柱代理的中心/半径按零件姿态变换（wheelCylinder 内部已用 localToWorld，含 at；这里只补关节变换）。 */
function moveCylinder(cyl, chain, values) {
  if (!cyl) return null;
  const ordered = chain.slice().reverse();
  let c = cyl.center.slice();
  for (const mech of ordered) c = transformPoint(mech, values[mech.id] ?? 0, c);
  return { ...cyl, center: c };
}

/**
 * 检查「从 from 到 to」这一整段路径上的碰撞。
 *
 * 判据（每条都有明确来源，不是拍脑袋）：
 *   · 动件之间的碰撞：同一关节组内的件不互相检查（它们本来就贴在一起）；
 *   · 动件 vs 静件：命中即阻断，除非该对属于**声明约束的配偶对**
 *     （hinge 的真实铰接轴上一对 / slide 的真杆↔夹口或轴↔轴孔），
 *     这与 core.validate 的 mech-clearance 豁免口径一致，不扩大范围；
 *   · 轮件：圆柱代理（只沿自身轴旋转不变），避免 AABB 假报。
 *
 * `opts.values` 可覆盖**其它关节**的姿态基准（默认取模型里已保存的 pose）。
 * 运行时必须传当前**显示**姿态：多次未提交预览时，下一次检查要从屏幕上真实的样子出发，
 * 而不是从上次提交的 pose 出发（否则预览之间会互相"穿越"）。
 *
 * @returns {{ ok:boolean, blockedAt?:number, hits:Array, sampled:number, step:number, tol:number }}
 */
export function checkMotionPath(ctx, jointId, from, to, opts = {}) {
  const mech = ctx.mechs.get(jointId);
  if (!mech) return { ok: false, reason: '模型里没有这个关节', hits: [], sampled: 0, step: 0, tol: MOTION_TOL };
  const moving = new Set(mech.parts || []);
  const values0 = { ...poseValues(ctx.model), ...(opts.values || {}) };
  const sample = samplePath(from, to, mech.type);
  const exempt = exemptPairs(ctx, mech);
  const statics = ctx.parts.filter((p) => !moving.has(p.id));
  let lastOk = from;
  if (mech.groupAxes && validGroupAxes(mech) && from !== to && !mech.parent) {
    const groups = mech.groups.map((ids, i) => ({
      pivot: mech.groupAxes[i].pivot, axis: mech.groupAxes[i].axis, travel: mech.groupAxes[i].travel,
      items: ids.map(id => ({ id, boxes: ctx.boxes.get(id) || [] })),
    }));
    // Use the same oriented boxes as the CLI. Axis-aligned envelopes of the two
    // moving stepped faces overlap before the actual faces come into contact.
    const fixed = statics.map(p => ({ id: p.id, boxes: posedBoxes(p, ctx.cat.parts[p.part], ctx.jointChain(p.id), values0) }));
    const hits = sweepGroupCollision({ ...mech, motionRange: mech.range, range: [Math.min(from, to), Math.max(from, to)] }, groups, fixed,
      (a, b) => exempt.has(`${a}|${b}`));
    if (!hits.length) return { ok: true, lastOk: to, hits: [], sampled: sample.n + 1, step: sample.step, tol: MOTION_TOL };
    const hit = hits.sort((a, b) => Math.abs(a.v - from) - Math.abs(b.v - from))[0];
    for (const v of sample.values) if (Math.abs(v - from) < Math.abs(hit.v - from)) lastOk = v;
    return { ok: false, blockedAt: hit.v, lastOk, hits: [{ ...hit, at: hit.v }], sampled: sample.n + 1,
      step: sample.step, tol: MOTION_TOL, reason: `${hit.a} 与 ${hit.b} 相撞` };
  }

  const fixedPoses = new Map(statics.map(p => {
    const chain = ctx.jointChain(p.id);
    return [p.id, chain.length ? posedBoxes(p, ctx.cat.parts[p.part], chain, values0) : ctx.boxes.get(p.id) || []];
  }));
  for (const v of sample.values) {
    const values = { ...values0, [jointId]: v };
    const movingBoxes = [];
    for (const id of moving) {
      const p = ctx.byId.get(id);
      if (!p) continue;
      const def = ctx.cat.parts[p.part];
      const chain = ctx.jointChain ? ctx.jointChain(id) : (ctx.conn.get(id) || []);
      const cyl = wheelOf(p, def);
      if (cyl) { movingBoxes.push({ id, cyl: moveCylinder(cyl, chain, values), boxes: [] }); continue; }
      movingBoxes.push({ id, cyl: null, boxes: posedBoxes(p, def, chain, values) });
    }
    for (const mv of movingBoxes) {
      for (const st of statics) {
        if (exempt.has(`${mv.id}|${st.id}`)) continue;
        const sBoxes = fixedPoses.get(st.id);
        if (!sBoxes.length && !mv.cyl) continue;
        let hit = null;
        if (mv.cyl && sBoxes.length) hit = wheelBoxesCollide(mv.cyl, sBoxes);
        if (!hit && mv.boxes.length && sBoxes.length) hit = boxesCollide(mv.boxes, sBoxes);
        if (hit && !mv.cyl && (mech.type === 'hinge' || ctx.jointChain(st.id).some(j => j.type === 'hinge'))) {
          const stationary = posedObbs(ctx, st.id, values0);
          if (!posedObbs(ctx, mv.id, values).some(a => stationary.some(b => _obbHit(a, b, 1e-7)))) continue;
        }
        if (hit) {
          return {
            ok: false, blockedAt: v, lastOk, hits: [{ a: mv.id, b: st.id, at: v, point: hit }],
            sampled: sample.n + 1, step: sample.step, tol: MOTION_TOL,
            reason: `与 ${st.id}（${st.part}）相撞`,
          };
        }
      }
    }
    lastOk = v;
  }
  return { ok: true, lastOk: to, hits: [], sampled: sample.n + 1, step: sample.step, tol: MOTION_TOL };
}

/**
 * 约束配偶对（运动中可以互相贴住的唯一零件对）。范围严格限定在声明约束上：
 *   · hinge：真实铰接轴上的一对（pin↔hole / bar↔clip / pin↔axle，且轴与声明转轴平行）；
 *     validate 里由 core 自己算；这里给运行时用，判据与 core 一致（靠 connectorPairMatches）。
 *   · slide：约束里显式声明的 rod↔collar 一对。
 */
function exemptPairs(ctx, mech) {
  const out = new Set();
  const add = (a, b) => { out.add(`${a}|${b}`); out.add(`${b}|${a}`); };
  if (mech.type === 'slide' && mech.constraint && mech.constraint.rod && mech.constraint.collar) {
    add(String(mech.constraint.rod.partId), String(mech.constraint.collar.partId));
  }
  if (mech.type === 'hinge' && Array.isArray(mech.axis) && Array.isArray(mech.pivot)) {
    const moving = new Set(mech.parts || []);
    for (const a of mech.parts || []) {
      const joint = jointForPart(mech, a);
      const u = axisUnit(joint.axis);
      const pa = ctx.byId.get(a);
      if (!pa) continue;
      for (const b of ctx.parts) {
        if (moving.has(b.id)) continue;
        if (axlePairOnAxis(pa, ctx.cat.parts[pa.part], b, ctx.cat.parts[b.part], joint, u)) add(a, b.id);
      }
    }
  }
  return out;
}

function axisUnit(axis) {
  const v = [axis[0], axis[1] * PLATE, axis[2]];
  const n = Math.hypot(...v);
  return n > 1e-12 ? v.map((x) => x / n) : null;
}

/**
 * 该零件对是否存在「落在声明转轴上」的真实轴类扣合。
 * 判据与 core.validate / partsConnected 同源：类型匹配 + 位置重合 + 轴同向 + 轴与转轴平行。
 */
function axlePairOnAxis(pa, defA, pb, defB, mech, u) {
  if (!u) return false;
  let ca, cb;
  try {
    ca = partConnectorsCached(pa, defA);
    cb = partConnectorsCached(pb, defB);
  } catch { return false; }
  if (!ca || !cb) return false;
  const close = (p, q) => Math.abs(p[0] - q[0]) <= 0.08 && Math.abs(p[1] - q[1]) <= 0.20 && Math.abs(p[2] - q[2]) <= 0.08;
  const consider = (s, r) => {
    if (!pairMatches(s, r)) return false;
    const ax = s.axis || r.axis;
    if (!ax) return false;
    if (s.axis && r.axis && s.axis !== r.axis) return false;
    const i = AXIS_IDX[ax];
    if (i === undefined) return false;
    // 轴与声明转轴平行：转轴在该轴上的分量≈1
    const unit = [0, 0, 0]; unit[i] = 1;
    const metric = [unit[0], unit[1] * PLATE, unit[2]];
    const n = Math.hypot(...metric);
    const d = Math.abs((u[0] * metric[0] + u[1] * metric[1] + u[2] * metric[2]) / n);
    if (d < 0.995) return false;
    // The clip may be offset along a rod. pairMatches has checked its measured
    // span already. Keep the perpendicular and declared-pivot tests below.
    if (!(s.kind === 'bar' && r.kind === 'clip' && Number.isFinite(s.span)) && !close(s.pos, r.pos)) return false;
    // 连接点必须落在转轴上：点到转轴线的距离 ≤ 0.15 格
    const pv = [mech.pivot[0], mech.pivot[1] * PLATE, mech.pivot[2]];
    const pt = [s.pos[0], s.pos[1] * PLATE, s.pos[2]];
    const w = [pt[0] - pv[0], pt[1] - pv[1], pt[2] - pv[2]];
    const dot = w[0] * u[0] + w[1] * u[1] + w[2] * u[2];
    const perp = [w[0] - u[0] * dot, w[1] - u[1] * dot, w[2] - u[2] * dot];
    return Math.hypot(...perp) <= 0.15;
  };
  for (const s of ca.studs) for (const r of cb.receptors) if (consider(s, r)) return true;
  for (const s of cb.studs) for (const r of ca.receptors) if (consider(s, r)) return true;
  return false;
}

let _connCache = new WeakMap();
function partConnectorsCached(p, def) {
  const key = `${p.id}|${p.part}|${p.rot}|${p.up}|${p.snot}|${p.at.join(',')}`;
  const bucket = _connCache.get(def) || new Map();
  _connCache.set(def, bucket);
  if (bucket.has(key)) return bucket.get(key);
  const val = partConnectors(p, def);
  bucket.set(key, val);
  return val;
}
const partConnectorsImpl = (p, def) => partConnectorsCached(p, def);

/** 扣合类型判据：与 core.connectorPairMatches 同一份规则（手写一份会漂移）。 */
const pairMatches = (s, r) => connectorPairMatches(s, r);

/**
 * 持续约束检查（滑动副）。普通板扣在凸点上再平移会在中间位置脱扣，
 * 那不是滑轨；真实滑轨的判据是「运动前后始终被约束」，而不是「每个中间位置 stud↔antistud 重合」。
 *
 * 支持的约束语义（都要求零件有独立几何/接口依据）：
 *   rod-through-collar：杆（bar/axle 公头，有轴向与跨度）始终穿在夹口/轴孔（collar 受体）里。
 *     · 杆轴与夹口轴平行；
 *     · 杆心到夹口轴的垂直偏移 ≤ 0.10 格（同轴）；
 *     · 夹口的轴向坐标在**每个采样点**都落在杆的轴向跨度内（穿在环里，没跑出去）。
 *
 * @returns {{ ok:boolean, reason?:string, checked:number, detail?:object }}
 */
export function checkSlideConstraint(ctx, mech, from, to, opts = {}) {
  const c = mech.constraint;
  if (!c || c.kind !== 'rod-through-collar') {
    return { ok: false, reason: '滑动关节没有声明持续约束（constraint），不能作为真实滑轨验收', checked: 0 };
  }
  const rodId = String(c.rod?.partId ?? '');
  const collarId = String(c.collar?.partId ?? '');
  const rodP = ctx.byId.get(rodId);
  const collarP = ctx.byId.get(collarId);
  if (!rodP || !collarP) return { ok: false, reason: `约束引用了不存在的零件（rod=${rodId} collar=${collarId}）`, checked: 0 };
  if (!(mech.parts || []).includes(rodId)) return { ok: false, reason: `滑动副的动件 ${rodId} 不在 parts 里`, checked: 0 };
  if ((mech.parts || []).includes(collarId)) return { ok: false, reason: `夹口 ${collarId} 不该随动（它是固定端）`, checked: 0 };

  const rodDef = ctx.cat.parts[rodP.part], colDef = ctx.cat.parts[collarP.part];
  const rodChain = ctx.jointChain ? ctx.jointChain(rodId) : (ctx.conn.get(rodId) || []);
  const sample = samplePath(from, to, 'slide');
  const values0 = { ...poseValues(ctx.model), ...(opts.values || {}) };

  let checked = 0;
  for (const v of sample.values) {
    const values = { ...values0, [mech.id]: v };
    // 杆侧：读出该件的杆公头（bar 或 axle），按姿态变换
    let rc, cc;
    try { rc = partConnectorsImpl(rodP, rodDef); cc = partConnectorsImpl(collarP, colDef); } catch { return { ok: false, reason: '连接器生成失败', checked }; }
    const rodMales = rc.studs.filter((s) => s.kind === (c.rod.kind || 'bar'));
    const collars = cc.receptors.filter((r) => r.kind === (c.collar.kind || 'clip'));
    if (!rodMales.length) return { ok: false, reason: `${rodId}（${rodP.part}）没有 ${c.rod.kind || 'bar'} 公头`, checked };
    if (!collars.length) return { ok: false, reason: `${collarId}（${collarP.part}）没有 ${c.collar.kind || 'clip'} 受体`, checked };
    const collar = collars[0];
    // 杆的跨度：把该件的全部同类公头按同一条链（含父关节）变换后取轴向区间——
    // 只变换当前关节会漏掉"父关节已经把杆转走"的情形。
    const moved = rodMales.map((s) => ({ ...s, pos: transformChain(rodChain, values, s.pos) }));
    const ax = collar.axis;
    const i = AXIS_IDX[ax];
    if (i === undefined) return { ok: false, reason: '夹口没有轴向（无法判定是否穿在环里）', checked };
    if (moved[0].axis !== ax) return { ok: false, reason: `杆轴 ${moved[0].axis} 与夹口轴 ${ax} 不平行`, checked };
    const perp = [0, 1, 2].filter((k) => k !== i);
    const perpDist = Math.min(...moved.map((s) => Math.hypot(...perp.map((k) => s.pos[k] - collar.pos[k]))));
    if (perpDist > 0.10) return { ok: false, reason: `v=${v.toFixed(2)} 时杆偏离夹口轴 ${perpDist.toFixed(3)} 格（>0.10，脱出夹口）`, checked, detail: { v, perpDist } };
    const axial = moved.map((s) => s.pos[i]);
    const lo = Math.min(...axial), hi = Math.max(...axial);
    if (collar.pos[i] < lo - 0.1 || collar.pos[i] > hi + 0.1) {
      return { ok: false, reason: `v=${v.toFixed(2)} 时夹口已不在杆的跨度内（夹口 ${collar.pos[i].toFixed(2)}，杆 [${lo.toFixed(2)}, ${hi.toFixed(2)}]）`, checked, detail: { v, span: [lo, hi], collar: collar.pos[i] } };
    }
    checked += 1;
  }
  return { ok: true, checked, step: sample.step };
}

/* ─────────────────────────── 关节合法性（存在 axis/range 不等于有效关节） ───────────────────────────
 *
 * 背景：`mechanisms[]` 是**可验证声明**，不是「写了就算」。上一轮发现运行时只有
 * checkMotionPath（碰撞）与 range 夹值，于是「声明了 axis 但不落在任何真实铰接上」、
 * 「零轴」、「同一零件被无父子关系的两个关节同时驱动」、「子关节的 parent 成环」都能动作。
 * 这里把「关节能不能动」和「这一帧路不路径得过」拆开：先判**关节本身合法**，再判**路径**。
 *
 * 判据（每条都对应一个可复现的负例，见 test/editor-motion-rigs.test.mjs）：
 *   hinge：① axis 非零；② pivot+axis 与某个真实铰接候选重合（connector bar↔clip /
 *          pin↔hole / pin↔axle，或目录 hinge 基准），容差 MECH_AXIS_TOL=0.15 格；
 *          ③ 动件与固定端的真实扣合里不许有刚性的（stud↔antistud 等）——那等于把活动端焊在固定端；
 *          ④ 声明自由度之外不许另有轴类扣合（第二处固定）。
 *   slide：① axis 非零；② 必须声明 constraint（rod-through-collar），否则不是滑轨；
 *          ③ 约束引用的杆/夹口必须存在、杆在动件里、夹口在固定端里，且整段行程持续成立。
 *   removable：offset 非零即可（拆装不是运动，不需要真实铰接）。
 *
 * 拓扑（对所有类型）：parent 必须存在、不许成环；同一零件不许属于两个**无父子关系**的关节
 *（那会让合成顺序变成「按数组排列」，改一下 mechanisms 顺序就换了含义）。
 */

export const MECH_AXIS_TOL = 0.15;   // 格：与 core.validate 的 MECH_AXIS_TOL 同一口径
const AXLE_KINDS = new Set(['bar', 'pin', 'clip', 'hole', 'axle']);

/** 世界坐标轴向量是否与连接器轴名平行（y 分量按片→格换算，与 core 同口径）。 */
function axisParallelToName(axis, name) {
  const i = AXIS_IDX[name];
  if (i === undefined) return false;
  const n = Math.hypot(axis[0], axis[1] * PLATE, axis[2]);
  if (!(n > 1e-12)) return false;
  const metric = [0, 0, 0];
  metric[i] = i === 1 ? PLATE : 1;
  const m = Math.hypot(...metric);
  return Math.abs((axis[0] * metric[0] + axis[1] * metric[1] + axis[2] * metric[2]) / (n * m)) >= 0.995;
}

/**
 * 两件之间的真实扣合清单：{ axle, onAxis, kinds, pos }。
 * onAxis 只在给了 hinge mech 时才有意义：接口必须与声明转轴平行、离轴 ≤ 0.15 格。
 *
 * 轮胎↔轮毂不算 connectorPairMatches 的一对（core 在 partsConnected 里另有同心判据），
 * 这里必须复用同一判据，否则「轮毂+轮胎」的动件组会被误判成互不连通。
 */
function pairsBetween(ctx, pa, pb, mech) {
  let ca, cb;
  try {
    ca = partConnectorsImpl(pa, ctx.cat.parts[pa.part]);
    cb = partConnectorsImpl(pb, ctx.cat.parts[pb.part]);
  } catch { return []; }
  const out = [];
  const hinge = mech && mech.type === 'hinge' && Array.isArray(mech.pivot) && Array.isArray(mech.axis) ? mech : null;
  const onAxisOf = (axisName, pos) => {
    if (!hinge) return null;
    const parallel = axisName ? axisParallelToName(hinge.axis, axisName) : false;
    const e = matchMechAxis(hinge.pivot, hinge.axis, { pivot: pos, axis: axisName || 'x' });
    return Boolean(parallel && Number.isFinite(e.dist) && e.dist <= MECH_AXIS_TOL);
  };
  const push = (s, r) => {
    if (!connectorPairMatches(s, r)) return;
    const axle = AXLE_KINDS.has(s.kind) && AXLE_KINDS.has(r.kind);
    out.push({ axle, onAxis: onAxisOf(s.axis || r.axis, s.pos), kinds: `${s.kind}~${r.kind}`, pos: s.pos });
  };
  for (const s of ca.studs) for (const r of cb.receptors) push(s, r);
  for (const s of cb.studs) for (const r of ca.receptors) push(s, r);
  // 轮胎套轮毂：与 core.partsConnected 的 tyreRim 同一判据（同心 + bore ≤ outer ≤ tyre.outer）
  const tyreRimPair = (tyre, rim) => {
    if (!tyre || !rim) return null;
    const ax = tyre.axis || rim.axis;
    const i = AXIS_IDX[ax];
    if (i === undefined) return null;
    for (const j of [0, 1, 2]) if (j !== i && Math.abs(tyre.pos[j] - rim.pos[j]) > 0.08) return null;
    const bore = typeof tyre.bore === 'number' ? tyre.bore : null;
    const outer = typeof rim.outer === 'number' ? rim.outer : null;
    if (bore === null || outer === null) return null;
    if (!(bore <= outer + 0.12 && outer <= (typeof tyre.outer === 'number' ? tyre.outer : Infinity) + 0.12)) return null;
    return { axle: true, onAxis: onAxisOf(ax, rim.pos), kinds: 'rim~tyre', pos: rim.pos };
  };
  for (const s of ca.studs) {
    if (s.kind !== 'rim') continue;
    for (const r of cb.receptors) {
      if (r.kind !== 'tyre') continue;
      const pr = tyreRimPair(r, s);
      if (pr) out.push(pr);
    }
  }
  for (const s of cb.studs) {
    if (s.kind !== 'rim') continue;
    for (const r of ca.receptors) {
      if (r.kind !== 'tyre') continue;
      const pr = tyreRimPair(r, s);
      if (pr) out.push(pr);
    }
  }
  return out;
}

/** aId 是否是 bId 的祖先关节（沿 parent 链上溯；成环时提前退出）。 */
function isAncestor(ctx, aId, bId) {
  let cur = ctx.mechs.get(bId);
  const seen = new Set();
  while (cur && cur.parent) {
    if (cur.parent === aId) return true;
    if (seen.has(cur.parent)) return false;
    seen.add(cur.parent);
    cur = ctx.mechs.get(cur.parent);
  }
  return false;
}

/**
 * 单个关节的合法性判定（不含路径碰撞、不含取值）。纯只读，运行与 QA 共用。
 *
 * @returns {{ supported:boolean, code:string, reason:string, details:object }}
 *   code: 'ok' | 'no-joint' | 'unknown-type' | 'zero-axis' | 'bad-range' | 'no-constraint'
 *         | 'constraint-broken' | 'no-real-hinge' | 'rigid-to-fixed' | 'double-fixed'
 *         | 'bad-parent' | 'parent-cycle' | 'shared-part' | 'empty-parts' | 'missing-parts'
 *         | 'loose-parts'
 */
export function inspectJoint(ctx, jointId) {
  const mech = ctx.mechs.get(jointId);
  if (!mech) return { supported: false, code: 'no-joint', reason: `模型里没有关节 ${jointId}`, details: {} };
  // 重复 id：渲染会把两条记录的变换都叠在同一件上，而准入只看得到一条（Map 覆盖），
  // 于是「API 报 25°、屏幕上是 50°」。这种模型必须在动之前就拒绝。
  if (ctx.dupIds && ctx.dupIds.has(jointId)) {
    return {
      supported: false, code: 'dup-joint-id',
      reason: `关节 id ${jointId} 在模型里出现了多次——姿态会被叠加到同一批零件上，无法确定「当前值」`,
      details: { jointId },
    };
  }
  const tag = mech.label || mech.id;
  const type = mech.type;
  if (!validGroupAxes(mech)) return { supported: false, code: 'bad-group-axes', reason: `${tag}：分组转轴无效`, details: {} };
  const parts = (mech.parts || []).map(String);
  if (!parts.length) return { supported: false, code: 'empty-parts', reason: `${tag}：没有声明活动零件`, details: {} };
  const missing = parts.filter((id) => !ctx.byId.has(id));
  if (missing.length) return { supported: false, code: 'missing-parts', reason: `${tag}：活动零件不在模型里（${missing.join('、')}）`, details: { missing } };

  // —— 拓扑：parent 有效且不成环 ——
  const seenChain = new Set([mech.id]);
  let cur = mech;
  while (cur && cur.parent) {
    if (seenChain.has(cur.parent)) {
      return { supported: false, code: 'parent-cycle', reason: `${tag}：关节父链成环（${[...seenChain].join(' → ')} → ${cur.parent}）`, details: {} };
    }
    const p = ctx.mechs.get(cur.parent);
    if (!p) return { supported: false, code: 'bad-parent', reason: `${tag}：父关节 ${cur.parent} 不在模型里`, details: {} };
    seenChain.add(cur.parent);
    cur = p;
  }
  // —— 拓扑：同一零件属于两个无父子关系的关节 → 合成含义不确定 ——
  for (const id of parts) {
    for (const o of (ctx.conn.get(id) || [])) {
      if (!o || !o.id || o.id === mech.id) continue;
      if (isAncestor(ctx, o.id, mech.id) || isAncestor(ctx, mech.id, o.id)) continue;
      return {
        supported: false, code: 'shared-part',
        reason: `${tag}：零件 ${id} 同时属于 ${mech.id} 与 ${o.id}，但两者没有父子关系——合成顺序只能靠数组排列，含义不确定`,
        details: { partId: id, joints: [mech.id, o.id] },
      };
    }
  }

  const [lo, hi] = jointRange(mech);
  if (type === 'hinge' || type === 'slide') {
    if (!Array.isArray(mech.range) || mech.range.length !== 2 || !mech.range.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return { supported: false, code: 'bad-range', reason: `${tag}：行程范围未确认（range 必须是 2 个有限数字）`, details: {} };
    }
    if (!(mech.range[1] > mech.range[0])) {
      return { supported: false, code: 'bad-range', reason: `${tag}：行程范围倒置或为 0（${lo}～${hi}）`, details: {} };
    }
  }
  const vec3 = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

  if (type === 'removable') {
    if (!vec3(mech.offset)) return { supported: false, code: 'zero-axis', reason: `${tag}：可拆卸缺少有效 offset`, details: {} };
    if (!mech.offset.some((v) => Math.abs(v) > 1e-9)) {
      return { supported: false, code: 'zero-axis', reason: `${tag}：可拆卸 offset 是零向量（拆了不会动，等于没拆）`, details: {} };
    }
    return { supported: true, code: 'ok', reason: '', details: { range: [lo, hi], parts: parts.length } };
  }
  if (type !== 'hinge' && type !== 'slide') {
    return { supported: false, code: 'unknown-type', reason: `${tag}：关节类型 ${type} 没有求解器，不能用任意旋转代替`, details: {} };
  }

  // —— 轴必须存在且非零 ——
  if (!vec3(mech.axis)) return { supported: false, code: 'zero-axis', reason: `${tag}：${type === 'hinge' ? '转' : '滑动'}轴未定义（axis 不是 3 个有限数字）`, details: {} };
  if (!mech.axis.some((v) => Math.abs(v) > 1e-9)) {
    return { supported: false, code: 'zero-axis', reason: `${tag}：${type === 'hinge' ? '转' : '滑动'}轴是零向量，方向未定义`, details: {} };
  }

  const groups = type === 'hinge' && mech.groups !== undefined ? mech.groups : [parts];
  if (!Array.isArray(groups) || !groups.every(g=>Array.isArray(g)&&g.length) ||
      groups.flat().length!==parts.length || new Set(groups.flat()).size!==parts.length ||
      groups.some(g=>g.some(id=>!parts.includes(id)))) {
    return {supported:false,code:'bad-groups',reason:`${tag}：活动组必须无重复地覆盖全部活动件`,details:{}};
  }
  if (type === 'hinge') {
    if (!vec3(mech.pivot)) return { supported: false, code: 'no-real-hinge', reason: `${tag}：缺少有效 pivot，无法确定转轴位置`, details: {} };
    // ① 转轴必须落在真实铰接上
    const movingParts = parts.map((id) => ctx.byId.get(id));
    const fixedParts = ctx.parts.filter((p) => !parts.includes(p.id));
    let cands = [];
    try { cands = mechCandidates(movingParts, fixedParts, (p) => ctx.cat.parts[p.part]); } catch { cands = []; }
    const matched = cands.filter((c) => {
      const { pivot, axis } = axisForPart(mech, c.moving);
      const e = matchMechAxis(pivot, axis, c);
      return e.parallel && Number.isFinite(e.dist) && e.dist <= MECH_AXIS_TOL;
    });
    if (groups.length>1 && groups.some(ids => !matched.some(c => ids.includes(c.moving)))) {
      return { supported: false, code: 'no-real-hinge', reason: `${tag}：至少一组没有匹配的铰接`, details: {} };
    }
    if (!matched.length) {
      const near = cands
        .map((c) => ({ c, e: matchMechAxis(mech.pivot, mech.axis, c) }))
        .sort((a, b) => a.e.dist - b.e.dist)[0];
      let hint = near
        ? `最接近的真实铰接是 ${near.c.moving}↔${near.c.fixed || '(目录铰接基准)'}（${near.c.source === 'connector' ? near.c.kinds : 'catalog hinge'}，轴 ${near.c.axis}），偏离 ${near.e.dist.toFixed(2)} 格${near.e.parallel ? '' : '且轴向不平行'}`
        : '活动件与固定端之间没有任何真实铰接连接器（bar↔clip / pin↔hole / pin↔axle），也没有目录铰接基准';
      // 诊断提示：活动端里混进了固定端时，铰接对会跑到「组内」，这段补充比只报「没有铰接」有用得多
      const dragged = [];
      for (const id of parts) {
        const pa = ctx.byId.get(id);
        if (!(ctx.boxes.get(id) || []).length) continue;
        for (const pb of fixedParts) {
          if (!(ctx.boxes.get(pb.id) || []).length) continue;
          for (const pr of pairsBetween(ctx, pa, pb, null)) {
            if (!pr.axle) dragged.push(`${id}↔${pb.id}（${pr.kinds}）`);
          }
        }
      }
      if (dragged.length) {
        hint += `；另外活动端与固定端之间还有 ${dragged.length} 处刚性扣合（${dragged.slice(0, 2).join('；')}${dragged.length > 2 ? ' 等' : ''}）——固定端可能被错误写进了 parts`;
      }
      return { supported: false, code: 'no-real-hinge', reason: `${tag}：转轴没有落在真实铰接上——${hint}`, details: { candidates: cands.length, matched: 0, dragged } };
    }
  }

  if (type === 'slide') {
    const c = mech.constraint;
    if (!c || c.kind !== 'rod-through-collar') {
      return {
        supported: false, code: 'no-constraint',
        reason: `${tag}：滑动关节没有声明持续约束（constraint: rod-through-collar）——板扣在凸点上再平移会在中途脱扣，不是真实滑轨`,
        details: {},
      };
    }
    const check = checkSlideConstraint(ctx, mech, lo, hi);
    if (!check.ok) {
      return { supported: false, code: 'constraint-broken', reason: `${tag}：持续约束不成立——${check.reason}`, details: { checked: check.checked } };
    }
  }

  // ② 动件↔固定端：不许有刚性（非轴类）扣合；声明自由度之外不许另有轴类扣合
  //
  //    例外只在**合成网格**上：凸点/底孔网格（top~antistud / side~antistud）是按矩形足迹
  //    铺出来的占位，对 occupies:false 的非实体件（门板/玻璃/门框）会凭空生成整片底孔。
  //    这类件自身没有碰撞几何，拿占位网格当「刚性扣合」的证据不成立，故只在这类一对里
  //    要求双方都有实体盒；bar/pin/hole 等实测接口不受影响。
  const movable = new Set(parts);
  const solidOf = (id) => (ctx.boxes.get(id) || []).length > 0;
  const fixedParts = ctx.parts.filter((p) => !movable.has(p.id));
  const rigidToFixed = [];
  const axleOffAxis = [];
  const slideC = type === 'slide' ? mech.constraint : null;
  for (const id of parts) {
    const pa = ctx.byId.get(id);
    for (const pb of fixedParts) {
      for (const pr of pairsBetween(ctx, pa, pb, type === 'hinge' ? jointForPart(mech, id) : null)) {
        if (!pr.axle) {
          const synthetic = pr.kinds.endsWith('~antistud');
          if (synthetic && !(solidOf(id) && solidOf(pb.id))) continue;
          rigidToFixed.push(`${id}↔${pb.id}（${pr.kinds}）`);
          continue;
        }
        if (type === 'hinge') {
          if (pr.onAxis === false) axleOffAxis.push(`${id}↔${pb.id}（${pr.kinds}，离声明转轴）`);
          continue;
        }
        const allowed = slideC && ((String(slideC.rod?.partId) === id && String(slideC.collar?.partId) === pb.id)
          || (String(slideC.rod?.partId) === pb.id && String(slideC.collar?.partId) === id));
        if (!allowed) axleOffAxis.push(`${id}↔${pb.id}（${pr.kinds}，不是声明的杆↔夹口）`);
      }
    }
  }
  if (rigidToFixed.length) {
    return {
      supported: false, code: 'rigid-to-fixed',
      reason: `${tag}：活动端与固定端之间还有 ${rigidToFixed.length} 处刚性扣合（${rigidToFixed.slice(0, 3).join('；')}${rigidToFixed.length > 3 ? ' 等' : ''}），强行运动会把零件拽开`,
      details: { pairs: rigidToFixed.slice(0, 8) },
    };
  }
  if (axleOffAxis.length) {
    return {
      supported: false, code: 'double-fixed',
      reason: `${tag}：活动端在声明自由度之外还有 ${axleOffAxis.length} 处轴类扣合（${axleOffAxis.slice(0, 3).join('；')}${axleOffAxis.length > 3 ? ' 等' : ''}），等于第二处固定`,
      details: { pairs: axleOffAxis.slice(0, 8) },
    };
  }

  // ③ 动件组内必须刚性连通（多个零件时）；单个零件天然连通
  for (const parts of groups) {
    if (parts.length < 2) continue;
    const adj = new Map(parts.map((id) => [id, []]));
    for (let i = 0; i < parts.length; i++) {
      for (let j = i + 1; j < parts.length; j++) {
        if (pairsBetween(ctx, ctx.byId.get(parts[i]), ctx.byId.get(parts[j]), null).length) {
          adj.get(parts[i]).push(parts[j]); adj.get(parts[j]).push(parts[i]);
        }
      }
    }
    const reach = new Set([parts[0]]);
    const q = [parts[0]];
    while (q.length) {
      const c = q.pop();
      for (const n of adj.get(c)) if (!reach.has(n)) { reach.add(n); q.push(n); }
    }
    const loose = parts.filter((id) => !reach.has(id));
    if (loose.length) {
      return {
        supported: false, code: 'loose-parts',
        reason: `${tag}：活动端不是一个整体——${loose.join('、')} 与主体之间没有真实扣合，却会被同一关节一起带走`,
        details: { loose },
      };
    }
  }

  return { supported: true, code: 'ok', reason: '', details: { range: [lo, hi], parts: parts.length } };
}

/**
 * 运动准入的**唯一**入口：运行时的预览/拖动/滑块/键盘/提交与 CLI QA 都调这一个函数。
 *
 * 顺序固定（前一步不过就不做下一步，错误原因保留原始语义，不统一改写成「被挡住」）：
 *   1. 关节存在、拓扑有效、关节本身合法（inspectJoint：轴/范围/真实铰接/持续约束/多处固定）；
 *   2. 取值必须是有限数字，按 range 夹到端点（PRD §7「到范围限位停止」）；
 *   3. 从 `base`（当前**显示**姿态）到请求值的整段路径采样碰撞；
 *   4. 滑动副在每个采样点还要满足持续约束（杆始终穿在夹口里）。
 *
 * 任何一步失败都返回 ok:false + code + reason，**不产生任何副作用**：
 * 调用方不得写历史、不得改 pose、不得扣库存。预览失败由调用方把显示退回 base。
 *
 * `base`/`values` 必须传当前**显示**姿态（含未提交预览），否则连续多次预览会各算各的路径。
 *
 * @param {object} ctx  buildMotionContext 的结果
 * @param {string} jointId
 * @param {number} value 请求值
 * @param {object} opts {
 *   values?: object,   // 其它关节的当前显示值（预览中间态）；缺省用模型保存的 pose
 *   base?: number,     // 本关节的当前显示值；缺省用 values 里的值
 *   clamp?: boolean,   // 越界是否夹到端点（默认 true；false 时越界即拒绝）
 * }
 * @returns {{ ok:boolean, code:string, reason:string, value?:number, clamped?:boolean,
 *             requested?:number, blockedAt?:number, lastOk?:number, sampled?:number,
 *             step?:number, tol?:number, hits?:Array, legality?:object }}
 */
export function admitJointRequest(ctx, jointId, value, opts = {}) {
  const legality = inspectJoint(ctx, jointId);
  if (!legality.supported) {
    return { ok: false, code: legality.code, reason: legality.reason, legality };
  }
  const mech = ctx.mechs.get(jointId);
  const [lo, hi] = jointRange(mech);
  // 只接受真正的 number：Number(null)===0、Number('45')===45、Number(true)===1、Number([])===0，
  // 于是「传 null 把关节从 30 拉到 0 并落盘」曾是一条真实可用的绕过（子代理 A 复现）。
  // 字符串数字也不放行——调用方（滑块/键盘/外部脚本）必须自己转成数字，免得 UI 与 API 口径分叉。
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return { ok: false, code: 'nan', reason: `关节 ${jointId} 的值必须是有限数字（收到 ${describeValue(value)}）`, legality };
  }
  const raw = value;
  let v = raw;
  let clamped = false;
  if (raw < lo || raw > hi) {
    if (opts.clamp === false) {
      return { ok: false, code: 'out-of-range', reason: `关节 ${jointId} 的范围是 ${lo}～${hi}，不接受 ${raw}`, legality, requested: raw };
    }
    v = Math.min(hi, Math.max(lo, raw));
    clamped = true;
  }
  const values = { ...poseValues(ctx.model), ...(opts.values || {}) };
  const base = Number.isFinite(opts.base) ? opts.base : (Number.isFinite(values[jointId]) ? values[jointId] : lo);

  const slideCheck = (a, b) => (mech.type === 'slide' ? checkSlideConstraint(ctx, mech, a, b, { values }) : null);

  if (Math.abs(base - v) < 1e-9) {
    const slide = slideCheck(base, v);
    if (slide && !slide.ok) return { ok: false, code: 'constraint', reason: slide.reason, legality, value: v, clamped, requested: raw };
    return { ok: true, code: 'unchanged', reason: '', value: v, clamped, requested: raw, unchanged: true, legality };
  }

  const path = checkMotionPath(ctx, jointId, base, v, { values });
  if (!path.ok) {
    return {
      ok: false, code: 'collision', reason: path.reason, hits: path.hits,
      blockedAt: path.blockedAt, lastOk: path.lastOk, sampled: path.sampled, step: path.step, tol: path.tol,
      value: v, clamped, requested: raw, legality,
    };
  }
  const slide = slideCheck(base, v);
  if (slide && !slide.ok) {
    return {
      ok: false, code: 'constraint', reason: slide.reason, value: v, clamped, requested: raw, legality,
      blockedAt: slide.detail?.v, lastOk: base,
    };
  }
  return {
    ok: true, code: 'ok', reason: '', value: v, clamped, requested: raw,
    sampled: path.sampled, step: path.step, tol: path.tol, legality,
  };
}

/**
 * 全模型运动体检：逐个关节跑一次准入（从当前姿态到两个端点），返回问题清单。
 * 供「检查」面板与 CLI 共用；不改模型。
 */
export function auditModelMotion(ctx) {
  const out = [];
  const saved = poseValues(ctx.model);
  for (const mech of ctx.mechs.values()) {
    const legality = inspectJoint(ctx, mech.id);
    const [lo, hi] = jointRange(mech);
    const cur = saved[mech.id];
    const row = { id: mech.id, type: mech.type, legality, reach: null };
    if (legality.supported && Number.isFinite(cur)) {
      const a = admitJointRequest(ctx, mech.id, hi, { base: cur });
      const b = admitJointRequest(ctx, mech.id, lo, { base: cur });
      row.reach = {
        toHi: { ok: a.ok, code: a.code, lastOk: a.lastOk, reason: a.reason },
        toLo: { ok: b.ok, code: b.code, lastOk: b.lastOk, reason: b.reason },
      };
    }
    out.push(row);
  }
  return out;
}
