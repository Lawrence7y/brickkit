// src/core/vehicle-contact.js — 轮件「真实接地」纯函数层（不 import core.js，避免循环依赖）。
//
// 背景（60239 L-03 四轮接地）：`gravityToppleFindings` 旧口径把**任何高度**的轮件都当
// 地面支撑——只要目录带 `wheel` 字段，就把它 AABB 的全部 8 个角点塞进支撑凸包。于是
// 「前轮比后轮高 1 片」「轮子悬在半空」这类真实缺陷在重力审计里完全看不出来：
// 支撑多边形被空中的轮子撑大，质心反而被「证明」在支撑内。
//
// 本模块只回答一个问题：**这颗轮子的圆柱面最低点落在哪个高度、接地斑块在哪**。
// 判定口径全部来自 core.wheelCylinder（由调用方注入）：
//   · wheelCylinder 返回 `{ center:[x格, y片, z格], axis:'x'|'y'|'z', r（格）, halfT（单位随轴） }`；
//   · 轴平放（axis = x | z）时，竖直方向垂直于轮轴，圆的最低点 = 轮心 y − r；
//     单位换算是 **格 → 片**（1 格 = 1/PLATE 片 = 2.5 片），即 `r / PLATE`；
//   · 轴竖直（axis = y）时，圆盘平躺，最低点 = 轮心 y − halfT（halfT 已是片）。
//     **这两种换算不能混用**：把 r 当片会让 1.32 格半径的轮胎抬高 2.5 倍（3.3 片 vs 1.32 片），
//     接地高度算到天上；把 halfT 当格又会让平躺件的接触面沉进地里。
//
// 接地斑块（patch）同样是几何事实，不是 AABB：
//   · 轴 x：轮胎只在一个 (y, z) 点接触地面，沿轴向有厚度 → 接触是一段沿 x 的线段；
//   · 轴 z：同理，沿 z 的线段；
//   · 轴 y：圆盘整个端面着地 → 半径 r 的圆（用 8 边形离散，朝外保守）。
// 旧口径用 AABB 四角会把半径方向的方角当成支撑，正是「轮子在空中也能撑住质心」的来源之一。
//
// 本模块刻意不做的事：
//   · 不判定倾覆（那是 gravityToppleFindings 的职责）；
//   · 不写任何连接边、不伪造扣合；
//   · 不改任何目录数据、不猜轮径——半径只用 wheelCylinder 给的实测值。

/** 默认接地容差（片）。1 片 = 3.2mm，0.05 片 ≈ 0.16mm，远小于任何真实装配落差。 */
export const DEFAULT_GROUND_TOL = 0.05;

const r4 = (v) => Math.round(v * 1e4) / 1e4 || 0;

/**
 * 单颗轮件的真实接地几何。
 *
 * @param {object} p    零件实例（at/rot/up/snot/pose…）
 * @param {object} def  目录条目（必须带 wheel 字段）
 * @param {{wheelCylinder:Function, PLATE:number}} deps 注入的引擎原语
 * @returns {null|{id,part,axis,center,rStuds,rPlates,halfT,contactY,mode,patchPoints,patch}}
 */
export function wheelContact(p, def, { wheelCylinder, PLATE }) {
  if (!def || !def.wheel) return null;
  if (typeof wheelCylinder !== 'function' || !Number.isFinite(PLATE) || PLATE <= 0) {
    throw new Error('wheelContact：需要注入 { wheelCylinder, PLATE }（单位换算是本模块的正确性前提）');
  }
  const cyl = wheelCylinder(p, def);
  if (!cyl) return null;
  const [cx, cy, cz] = cyl.center;
  const halfT = cyl.halfT;
  if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz) || !Number.isFinite(halfT)) return null;
  // 格 → 片：1 格 = 1/PLATE 片（PLATE = 0.4 → 2.5 片/格）
  const rPlates = cyl.r / PLATE;
  if (!Number.isFinite(rPlates) || rPlates <= 0) return null;
  const contactY = cyl.axis === 'y' ? cy - halfT : cy - rPlates;

  let patchPoints;
  if (cyl.axis === 'x') {
    // 轮轴沿 x：接地线沿 x 展开（半厚 halfT 与 x 同单位 = 格）
    patchPoints = [[r4(cx - halfT), r4(cz)], [r4(cx + halfT), r4(cz)]];
  } else if (cyl.axis === 'z') {
    patchPoints = [[r4(cx), r4(cz - halfT)], [r4(cx), r4(cz + halfT)]];
  } else {
    // 圆盘平躺：8 边形近似接地圆
    patchPoints = [];
    for (let i = 0; i < 8; i++) {
      const t = (i * Math.PI) / 4;
      patchPoints.push([r4(cx + cyl.r * Math.cos(t)), r4(cz + cyl.r * Math.sin(t))]);
    }
  }
  const xs = patchPoints.map((q) => q[0]), zs = patchPoints.map((q) => q[1]);
  return {
    id: p.id,
    part: p.part,
    role: def.wheel.role || null,
    axis: cyl.axis,
    center: [r4(cx), r4(cy), r4(cz)],
    rStuds: cyl.r,
    rPlates: r4(rPlates),
    halfT: r4(halfT),
    contactY: r4(contactY),
    mode: cyl.axis === 'y' ? 'disc' : 'tread-line',
    patchPoints,
    patch: {
      x0: r4(Math.min(...xs)), x1: r4(Math.max(...xs)),
      z0: r4(Math.min(...zs)), z1: r4(Math.max(...zs)),
    },
  };
}

/**
 * 把同心嵌套的轮件归成「轮组」：同一根轮轴上，只有**外径最大**的那件真正接地——
 * 轮辋的凸缘套在胎孔里，它的圆面永远在轮胎内。
 *
 * 这是几何事实而不是建模假设：目录里 `bore ≤ rim.outer ≤ tyre.outer`
 * （`rimTyreMatches` 的判据），所以同轴组内最大半径件的圆柱面必然最低。
 *
 * **归组两个条件缺一不可**（缺第二个会把车左/车右两个独立轮子并成一个）：
 *   ① 垂直平面内圆心重合（±tol，与连接器判据同量级）；
 *   ② **沿轮轴方向区间重叠**——轮胎 11209 的轴向半厚 0.625 格，60239 左右轮 z 相差 5.5 格，
 *      不重叠就是两根独立的轴，不是嵌套。
 * 只比 ① 会把「同一根前轴上左右两条轮胎」判成一条嵌套在另一条里，
 * 于是整车的接地轮数少一半、凸包退化成一条线。
 *
 * 不同半径的独立轮子沿同一轴线紧邻（轴向重叠但径向不是嵌合关系）时，本规则会把小的判为嵌套——
 * 它们沿轴挤在一起本来就只能外径大的先着地，不作为支撑是正确的。
 *
 * @param {object[]} contacts wheelContact 的输出
 * @param {number} tol 圆心重合容差（格/片，与连接器判据同量级）
 * @returns {{outermost:object[], nested:object[]}}
 */
export function groupWheelContacts(contacts, tol = 0.08) {
  const AX = { x: 0, y: 1, z: 2 };
  const list = (contacts || []).filter(Boolean).map((c, i) => ({ c, i }));
  // 并查集：先按「垂直平面圆心重合 + 轴向区间重叠」连边，再取每个连通分量的最大外径件
  const parent = list.map((x) => x.i);
  const findRoot = (k) => { while (parent[k] !== k) { parent[k] = parent[parent[k]]; k = parent[k]; } return k; };
  const union = (a, b) => { const ra = findRoot(a), rb = findRoot(b); if (ra !== rb) parent[ra] = rb; };
  const axialInterval = (c) => {
    const i = AX[c.axis];
    if (i === undefined) return null;
    // halfT 单位随轴：轴向 y → 片（直接可用）；轴向 x/z → 格（center 也是格，同单位）
    return [c.center[i] - c.halfT, c.center[i] + c.halfT];
  };
  for (let m = 0; m < list.length; m++) {
    for (let n = m + 1; n < list.length; n++) {
      const a = list[m].c, b = list[n].c;
      if (a.axis !== b.axis) continue;
      const perp = a.axis === 'x' ? [1, 2] : a.axis === 'y' ? [0, 2] : [0, 1];
      if (Math.abs(a.center[perp[0]] - b.center[perp[0]]) > tol) continue;
      if (Math.abs(a.center[perp[1]] - b.center[perp[1]]) > tol) continue;
      const ia = axialInterval(a), ib = axialInterval(b);
      if (!ia || !ib) continue;
      // 轴向区间必须真实重叠（闭合区间，允许贴面）
      if (ia[0] > ib[1] + 1e-6 || ib[0] > ia[1] + 1e-6) continue;
      union(list[m].i, list[n].i);
    }
  }
  const groups = new Map();
  for (const { c, i } of list) {
    const root = findRoot(i);
    const arr = groups.get(root) || [];
    arr.push(c);
    groups.set(root, arr);
  }
  const outermost = [], nested = [];
  for (const arr of groups.values()) {
    let best = arr[0];
    for (const c of arr) if (c.rStuds > best.rStuds + 1e-9) best = c;
    for (const c of arr) {
      if (c === best) outermost.push(c);
      else nested.push({ ...c, nestedIn: best.id, reason: 'nested-in-larger-wheel' });
    }
  }
  outermost.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  nested.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { outermost, nested };
}

/**
 * 轮胎共面 / 实际接地检查（纯函数）。
 *
 * 物理口径：轮式车辆正常停放时，**每个接地轮的圆柱最低点必须落在同一个水平面**（±tol）。
 * 一条轮胎比别的低 1 片，实物上就是三点着地、另一轮悬空——模型里看不出来，但摆到桌上会晃。
 *
 * 两个参考平面必须分开，混用会把两种不同缺陷报成同一条：
 *   · `wheelPlane`  = 所有**非嵌套**轮件接地高度的最小值。轮子自己定出的停车面；
 *     「前轮比后轮高 1 片」= 相对它的偏差（coplanar 判据）。
 *   · `chassisY`    = 非轮件的最低实体面（车壳/底盘/保险杠）。传 null 表示只按轮子定面。
 *     轮子的接触点**高于**它 = 车壳先着地、轮子悬空（`wheel-not-grounded`）。
 *     它**低于**轮子 = 车壳拖地（`chassis-drags`），同样说明轮子不是支撑。
 *
 * @param {object[]} wheels  [{ p, def }]（只需目录带 wheel 的件）
 * @param {number|null} chassisGroundY  非轮件的最低实体面（片）；null = 只按轮子自己定地面
 * @param {object} deps     { wheelCylinder, PLATE }
 * @param {object} [opts]   { tol = DEFAULT_GROUND_TOL, ignoreNested = true }
 * @returns {{
 *   wheelPlane:number, chassisY:number|null, groundY:number, tol:number,
 *   coplanar:boolean, maxSpread:number,
 *   contacts:object[], nested:object[], byId:Map<string,object>,
 *   findings:object[], groundedIds:string[], floatingIds:string[], belowIds:string[],
 *   chassisDrags:boolean
 * }}
 */
export function wheelGroundFindings(wheels, chassisGroundY, deps, opts = {}) {
  const tol = Number.isFinite(opts.tol) ? opts.tol : DEFAULT_GROUND_TOL;
  const ignoreNested = opts.ignoreNested !== false;
  const contacts = [];
  for (const w of wheels || []) {
    if (!w || !w.p || !w.def) continue;
    const c = wheelContact(w.p, w.def, deps);
    if (c) contacts.push(c);
  }
  const { outermost, nested } = groupWheelContacts(contacts);
  const support = ignoreNested ? outermost : contacts;
  const chassisY = Number.isFinite(chassisGroundY) ? chassisGroundY : null;

  // 轮子自己定出的停车面
  let wheelPlane = Infinity;
  for (const c of support) if (c.contactY < wheelPlane) wheelPlane = c.contactY;
  if (!Number.isFinite(wheelPlane)) wheelPlane = chassisY !== null ? chassisY : 0;
  // 全模型实际停放的平面 = 车壳与轮子中最低的那个（谁先着地谁定义地面）
  const groundY = chassisY !== null ? Math.min(chassisY, wheelPlane) : wheelPlane;
  const chassisDrags = chassisY !== null && chassisY < wheelPlane - tol;

  const findings = [];
  const byId = new Map();
  const groundedIds = [], floatingIds = [], belowIds = [];
  for (const c of support) {
    const vsWheel = r4(c.contactY - wheelPlane);     // >0 比别的轮子高；<0 比别的低
    const vsGround = r4(c.contactY - groundY);       // >tol = 根本没挨到地面
    const grounded = Math.abs(vsGround) <= tol;
    const row = {
      id: c.id, part: c.part, role: c.role, axis: c.axis,
      contactY: c.contactY,
      wheelPlane: r4(wheelPlane),
      chassisY: chassisY === null ? null : r4(chassisY),
      groundY: r4(groundY),
      deltaPlates: vsGround,           // 相对**实际地面**（兼容旧字段名）
      // 兼容旧字段：旧语义 delta 是相对 min(地面) 的；现在用 vsGround 同值。
      deltaVsWheelPlane: vsWheel,
      grounded, floating: vsGround > tol, belowGround: vsGround < -tol,
      patch: c.patch, patchPoints: c.patchPoints,
    };
    findings.push(row);
    byId.set(c.id, { ...c, ...row });
    if (grounded) groundedIds.push(c.id);
    else if (row.floating) floatingIds.push(c.id);
    else belowIds.push(c.id);
  }
  const ys = support.map((c) => c.contactY);
  const maxSpread = ys.length ? r4(Math.max(...ys) - Math.min(...ys)) : 0;
  return {
    wheelPlane: r4(wheelPlane),
    chassisY: chassisY === null ? null : r4(chassisY),
    groundY: r4(groundY),
    tol,
    coplanar: maxSpread <= tol,
    maxSpread,
    chassisDrags,
    contacts: support,
    nested,
    byId,
    findings,
    groundedIds,
    floatingIds,
    belowIds,
  };
}
