// src/core/part-pose.js
// 人仔「实例级关节姿态」最小管线的纯函数层（不依赖 fs / DOM / THREE，可被 core.js 后续接线）。
//
// 设计铁律（对应 AGENTS.md 四大红线中「零穿模 / 不伪造扣合」与本次任务书）：
//  1. 坐姿腿的「显示网格」「碰撞多盒」「连接器位置」必须共享**同一个关节变换**，
//     绝不允许「只旋转显示网格、碰撞盒与连接器仍站姿」的假实现。
//     本模块只产出变换与变换后的数据；网格侧由 src/ldraw/part-pose.mjs 用同一
//     jointTransform() 序列化成派生 .dat 的 type-1 矩阵，两者由测试逐位比对。
//  2. 站姿（无 pose / pose='stand-v1'）是**恒等**的：盒子、连接器、缓存键逐字节不变。
//  3. 姿态按**实例**区分：同一 part 号不同 pose 绝不共享同一份网格（poseGeometryKey）。
//  4. 角度来自官方 DAT 几何与物理正交关系推导，不捏造（见 HIP_JOINT 注释）。
//
// ───────────────────────── 规范坐标帧（Canonical frame: LDU-L） ─────────────────────────
// 关节变换统一在 **LDraw 本地 LDU 帧** 中定义：x 向右、y 向下（LDraw 约定）、z 向后，
// 原点 = 该 .dat 自身的原点。3815c01.dat / 73200.dat 的子件实例矩阵就活在这个帧里，
// 因此把变换序列化成 type-1 行是「由定义正确」的。
//   · x/20, -y/20, -z/20 是 src/ldraw/loader.mjs:106 toLocal() 对官方 DAT 的换算。
//   · 目录碰撞盒 (def.boxes) 用「x/z 格、y 片、占地中心原点、y 向上」，与 LDU-L 的互换
//     见 catalogPlateBoxToLdu() / lduBoxToCatalogPlateBox()。
// 线性部分的映射是 diag(1,-1,-1)/20 = 缩放 × (绕 X 轴 180° 旋转)；绕 X 的旋转在与
// R_x(180) 共轭下角度不变，故 LDU-L 里的 R_x(-90) 在目录盒帧里仍是 R_x(-90)。
// 但为杜绝手算符号错误，posePartBoxes() 一律把盒角点先换算到 LDU-L、施加变换、再换算回来取 AABB。
//
// 纯函数清单（供 core.js / loader.mjs 接线，本阶段**不在 core.js 内接线**）：
//   · poseGeometryKey(part, color, pose)                 → 缓存键（站姿 = 旧键 `part|color`）
//   · normalizePose(pose)                               → 规范 pose id / 未知即抛错
//   · jointTransform(spec)                              → { M:[9], pivot:[3] }（LDU-L，唯一变换源）
//   · rotatePointLdu(t, p) / poseLduBox(t, box6)        → 点 / AABB 变换
//   · posePartBoxes(defBoxes, pose, partId, originPlates)→ 返回与 def.boxes 同形（y 片）的姿势盒
//   · posePartConnectors(studs, receptors, pose, ...)   → 返回 { studs, receptors }（同 partConnectors 形状）
//   · poseMeshMatrix(pose, member)                      → 派生 .dat 某子件行应写的 9 个矩阵数
//   · POSES / HIP_AXIS_LDU / SEATED_ANGLE_DEG / SHOULDER_PIVOT_LDU（臂，未完成，见下）

/** 站姿的规范名；pose 缺省 / 'stand-v1' / 'default' / null 都归到它（恒等）。 */
export const STANDING_POSE = 'stand-v1';
const STANDING_ALIASES = new Set([STANDING_POSE, 'stand', 'standing', 'default', '', 'none']);

// ───────────────────────── 官方几何证据（逐条可复核） ─────────────────────────
// 髋轴 = 过 (0,12,0) LDU、沿 X 的直线：
//   · catalog/ldraw/parts/3815c01.dat:24-26 —— 3815(胯)@单位阵、3816/3817(双腿)@(0,12,0) 单位阵；
//     y=12 正是腿子件的实例原点，且恰为髋轴高度。
//   · catalog/ldraw/parts/s/3815s01.dat:43 `1 16 -9.92 12 0 0 19.84 0 3 0 0 0 0 3 4-4cylc.dat`
//     —— 4-4cylc 原始轴向为 primitive Y，其矩阵把 primitive Y 映到世界 (19.84,0,0)=世界 X，
//     故圆柱轴 = 世界 X，平移 (-9.92,12,0)，横跨 x∈[-9.92,9.92]、y=12、z=0。
//   · catalog/ldraw/parts/s/3815s01.dat:29-30 `hipstud @ ±10,0,0` 是胯顶榫(minifig.pegs)，
//     不是腿枢轴；腿枢轴是上面 y=12 的圆柱。
/** 髋轴上的一点（LDU-L）。 */
export const HIP_AXIS_LDU = Object.freeze({ pivot: [0, 12, 0], axis: [1, 0, 0] });

// 屈腿角 = -90°，推导（非捏造）：
//   · LDraw +y 向下：catalog/ldraw/parts/3001.dat / s/3001s01.dat 凸点在 y=0/-4、砖体在
//     y=4..24；3816.dat / 3817.dat 的腿长轴即 LDraw +y（垂下方向，脚在 y=28 一侧）。
//   · 坐姿标准姿态 = 躯干竖直、大腿水平（物理正交），即把「垂下 +y」转成「水平」。
//   · 关于 X 轴 R_x(θ)：(0,1,0)→(0,cosθ,sinθ)。令其为水平前面的 (0,0,-1)（LDraw -z 是
//     人仔正面，见 assets-v1/definitions/73200.json canonicalFrame 注）→ cosθ=0, sinθ=-1 → θ=-90°。
//   · 60239 说明书 page-33 只画「掀顶→整只插入」箭头，未给屈腿角度数值；-90° 来自
//     正交几何，不是从说明书或实物猜的经验角。docs/60239-seated-minifig-plan.md:23,111 同述。
export const SEATED_ANGLE_DEG = -90;

// 手臂肩轴（来自官方 DAT，仅登记，**未装配成任何 pose**）：
//   · catalog/ldraw/parts/76382.dat:13-17 —— 3818/3819 双臂实例在 (±15.552, 9, 0)，
//     旋转矩阵 0.985/±0.17（绕 z 9.782° 贴合躯干斜度），3820 手跟随。
//   · catalog/ldraw/parts/3818.dat:8-13 / 3819.dat:8-13 —— !HELP 明确「绕 x 轴旋转给抬角
//     0/-45/-90/-135」是给 LDraw 建模者手工重排子文件的说明，不是运行时参数，也不是坐姿数值。
//   · arms-forward-v1 采用 HELP 中的 -90 预设，手随同侧肩轴刚性变换，躯干与颈榫不动。
//   · 这是已验证净空的抬臂姿态；不把说明书插图当成角度量测，也不声明手与方向盘扣合。
//   · 完整姿态实体盒从同一派生 DAT、同一渲染三角化重新测得，避免逐盒外包络填平空腔。
export const SHOULDER_PIVOT_LDU = Object.freeze([-15.552, 9, 0]); // 左臂；右臂 +15.552
// The -90 preset is documented by 3818/3819 !HELP. This is an articulated
// clearance pose, not a claim that the hands engage the steering wheel.

// ───────────────────────── 姿态注册表 ─────────────────────────
// 每个 joint 的 members 用「标签」把三类几何绑定到同一变换：
//   mesh: 派生 .dat 中被重排的子件文件名（对应 3815c01.dat 的一条 type-1 行）
//   boxes: def.boxes 的角色标签（见 boxRoles，按索引对齐）
//   connectors: 需要跟随该关节的连接器 label 前缀（73200  seated 为空 —— 髋榫在不动的胯件上）
/**
 * @typedef {{pivot:number[], axis:number[], angleDeg:number,
 *            members:{mesh:string[], boxes:string[], connectors:string[]}}} Joint
 */
export const POSES = Object.freeze({
  'arms-forward-v1': Object.freeze({
    part: '76382',
    source: 'catalog/ldraw/parts/76382.dat:14-17; 3818.dat/3819.dat !HELP -90 preset',
    angleBasis: 'Official arm preset -90 around the actual instance X axes; same-side hand follows rigidly. Steering grip is not asserted.',
    measuredBoxes: true,
    boxRoles: Object.freeze([]),
    joints: Object.freeze([
      Object.freeze({id:'left-shoulder',pivot:[-15.552,9,0],axis:[.985,.17,0],angleDeg:-90,members:{mesh:['3818.dat','3820.dat:-1'],boxes:[],connectors:[]}}),
      Object.freeze({id:'right-shoulder',pivot:[15.552,9,0],axis:[.985,-.17,0],angleDeg:-90,members:{mesh:['3819.dat','3820.dat:1'],boxes:[],connectors:[]}}),
    ]),
  }),
  'seated-v1': Object.freeze({
    part: '73200',
    source: 'catalog/ldraw/parts/3815c01.dat (+3815/3816/3817)',
    angleBasis: 'LDraw +y(down)→ -z(front) 正交屈腿；R_x(-90)，见 SEATED_ANGLE_DEG',
    // def.boxes 的角色（catalog/parts.json:5554-5571 两盒：腿 / 胯，顺序固定）
    boxRoles: Object.freeze(['legs', 'hip']),
    joints: Object.freeze([
      Object.freeze({
        id: 'hip-legs',
        pivot: HIP_AXIS_LDU.pivot,
        axis: HIP_AXIS_LDU.axis,
        angleDeg: SEATED_ANGLE_DEG,
        members: Object.freeze({
          mesh: Object.freeze(['3816.dat', '3817.dat']),
          boxes: Object.freeze(['legs']),
          connectors: Object.freeze([]),   // 髋榫 minifig.pegs 在胯(3815)上，胯不转 → 连接器不动
        }),
      }),
    ]),
  }),
});

// ───────────────────────── pose 规范化 / 缓存键 ─────────────────────────
/** 返回规范 pose id（站姿→STANDING_POSE）；未知 pose 抛中文错误，绝不静默退成站姿。 */
export function normalizePose(pose) {
  if (pose === undefined || pose === null) return STANDING_POSE;
  if (typeof pose === 'object') {
    if (pose.name !== undefined) return normalizePose(pose.name);
    throw new Error(`pose 对象缺 name 字段：${JSON.stringify(pose)}`);
  }
  const s = String(pose).trim();
  if (STANDING_ALIASES.has(s.toLowerCase()) || STANDING_ALIASES.has(s)) return STANDING_POSE;
  if (Object.prototype.hasOwnProperty.call(POSES, s)) return s;
  throw new Error(`未知 pose "${s}"；可用：${STANDING_POSE}, ${Object.keys(POSES).join(', ')}`);
}

export function isStanding(pose) { return normalizePose(pose) === STANDING_POSE; }

/**
 * 烘焙几何/显示网格的 cache key。
 *   · 站姿 → `part|color`（与 src/ldraw/loader.mjs:235 / viewer/main.js:182 旧键逐字节一致，
 *     保证默认行为完全不变）；
 *   · 非站姿 → `part|color|pose=<id>`，保证不同 pose 永不共享网格。
 */
export function poseGeometryKey(part, color, pose) {
  const base = `${part}|${color}`;
  const id = normalizePose(pose);
  return id === STANDING_POSE ? base : `${base}|pose=${id}`;
}

/** 校验 pose 是否可用于该零件（BOM 不变：只给登记的零件换姿态，不增/删件）。 */
export function poseForPart(part, pose) {
  const id = normalizePose(pose);
  if (id === STANDING_POSE) return null;
  const spec = POSES[id];
  if (spec.part !== String(part)) {
    throw new Error(`pose "${id}" 只适用于零件 ${spec.part}，不能用于 ${part}`);
  }
  return spec;
}

// ───────────────────────── 唯一关节变换源（LDU-L） ─────────────────────────
const r12 = (v) => Math.round(v * 1e12) / 1e12 || 0;

/** Rodrigues：绕任意单位轴 axis、过 pivot、转 angleDeg 的刚体变换。返回 { M:[9] 行主序, pivot:[3] }。 */
export function jointTransform({ pivot, axis, angleDeg }) {
  if (!Array.isArray(pivot) || pivot.length !== 3 || !pivot.every(Number.isFinite)) throw new Error('jointTransform: pivot 需 3 个有限数');
  if (!Array.isArray(axis) || axis.length !== 3 || !axis.every(Number.isFinite)) throw new Error('jointTransform: axis 需 3 个有限数');
  if (!Number.isFinite(angleDeg)) throw new Error('jointTransform: angleDeg 需有限数');
  const n = Math.hypot(...axis);
  if (n === 0) throw new Error('jointTransform: axis 不能是零向量');
  const [ux, uy, uz] = axis.map((v) => v / n);
  const t = (angleDeg * Math.PI) / 180, c = Math.cos(t), s = Math.sin(t), C = 1 - c;
  // R = cI + (1-c) u⊗u + s [u]_x
  const M = [
    c + ux * ux * C, ux * uy * C - uz * s, ux * uz * C + uy * s,
    uy * ux * C + uz * s, c + uy * uy * C, uy * uz * C - ux * s,
    uz * ux * C - uy * s, uz * uy * C + ux * s, c + uz * uz * C,
  ].map(r12);
  return { M, pivot: pivot.slice() };
}

const applyM = (M, v) => [
  M[0] * v[0] + M[1] * v[1] + M[2] * v[2],
  M[3] * v[0] + M[4] * v[1] + M[5] * v[2],
  M[6] * v[0] + M[7] * v[1] + M[8] * v[2],
];

/** 变换 LDU-L 中的一个点：p' = pivot + M·(p - pivot)。 */
export function rotatePointLdu(t, p) {
  const q = applyM(t.M, [p[0] - t.pivot[0], p[1] - t.pivot[1], p[2] - t.pivot[2]]);
  return [r12(q[0] + t.pivot[0]), r12(q[1] + t.pivot[1]), r12(q[2] + t.pivot[2])];
}

/** 变换 LDU-L 中的一个 AABB（8 角点 → 新 AABB）；box6 = [x0,x1,y0,y1,z0,z1]。 */
export function poseLduBox(t, box6) {
  const [x0, x1, y0, y1, z0, z1] = box6;
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const x of [x0, x1]) for (const y of [y0, y1]) for (const z of [z0, z1]) {
    const q = rotatePointLdu(t, [x, y, z]);
    for (let k = 0; k < 3; k++) { if (q[k] < mn[k]) mn[k] = q[k]; if (q[k] > mx[k]) mx[k] = q[k]; }
  }
  return [mn[0], mx[0], mn[1], mx[1], mn[2], mx[2]].map(r12);
}

// ───────────────────────── 目录盒帧 ↔ LDU-L ─────────────────────────
// 73200 ldrawOrigin[1] = 5 片 = 40 LDU（catalog/parts.json:5540）；DAT 原点在凸点顶面、
// 实体向 +y(LDraw) 延伸到 +40，故 LDU-L↔目录：y_ldu = 40 - 20·y_stud，y_stud = y_plate·PLATE。
// 一般件用 originPlates·8 = 顶面 LDU 高度（originPlates 由 def.ldrawOrigin[1] 传入）。
const PLATE = 0.4;

/**
 * originPlates 必须是有限数。**不接受缺省 / NaN**：NaN 经 r12 会静默归 0，把整件盒压成
 * 零高度退化盒（与 core.js 里 bracket 缺 vH 的 P0-b 守卫是同一种假阴性来源）。
 */
function requireOriginPlates(originPlates, fn) {
  if (typeof originPlates !== 'number' || !Number.isFinite(originPlates)) {
    throw new Error(`${fn}: originPlates 必须是有限数（= 目录 def.ldrawOrigin[1]，片）；收到 ${JSON.stringify(originPlates)}。缺它无法把目录盒帧换算到 LDU-L，拒绝产出退化盒`);
  }
  return originPlates;
}

export function catalogPlateBoxToLdu(box6, originPlates) {
  const origin = requireOriginPlates(originPlates, 'catalogPlateBoxToLdu');
  const [x0, x1, y0, y1, z0, z1] = box6;
  const top = origin * 8;
  const ly = (yp) => top - 20 * (yp * PLATE);     // 片 → LDU-L y
  const lx = (x) => x * 20, lz = (z) => -z * 20;  // 格 → LDU-L x / z（z 取反）
  return [lx(x0), lx(x1), ly(y1), ly(y0), lz(z1), lz(z0)].map(r12); // y/z 取反后需重排 min/max
}
export function lduBoxToCatalogPlateBox(box6, originPlates) {
  const origin = requireOriginPlates(originPlates, 'lduBoxToCatalogPlateBox');
  const [x0, x1, y0, y1, z0, z1] = box6;
  const top = origin * 8;
  const cy = (ly) => (top - ly) / (20 * PLATE);   // LDU-L y → 片
  const cx = (lx) => lx / 20, cz = (lz) => -lz / 20;
  return [cx(x0), cx(x1), cy(y1), cy(y0), cz(z1), cz(z0)].map(r12);
}

// ───────────────────────── 高层：给 partBoxes / partConnectors 接线用 ─────────────────────────
/** 取 pose 中所有 joint 的变换（按声明顺序）。 */
function jointTransforms(spec) { return spec.joints.map(jointTransform); }

/** 某盒角色属于哪个 joint（返回变换或 null=不动）。 */
function transformForRole(spec, role) {
  const ts = jointTransforms(spec);
  for (let i = 0; i < spec.joints.length; i++) if (spec.joints[i].members.boxes.includes(role)) return ts[i];
  return null;
}

/**
 * 【core.partBoxes 接线点】把站姿多盒 (def.boxes，y 片) 变成姿势多盒（同形、同单位）。
 * 站姿 → 原样返回（同一引用语义的浅拷贝，恒等）；非站姿 → 逐盒按 role 施加对应关节变换。
 * @param {number[][]} defBoxes catalog/parts.json 的 def.boxes（[x0,x1,y0,y1,z0,z1]，y 片）
 * @param {*} pose 实例 pose
 * @param {string} partId
 * @param {number} originPlates def.ldrawOrigin[1]（片）；73200 = 5
 */
export function posePartBoxes(defBoxes, pose, partId, originPlates, boxRolesOverride) {
  if (!Array.isArray(defBoxes)) throw new Error('posePartBoxes: defBoxes 需为数组');
  const copy = defBoxes.map((b) => b.slice());
  const spec = poseForPart(partId, pose);
  if (!spec) return copy;                                   // 站姿恒等
  const roles = Array.isArray(boxRolesOverride) ? boxRolesOverride : spec.boxRoles;
  if (copy.length !== roles.length) {
    throw new Error(`pose "${normalizePose(pose)}" 期望 ${roles.length} 个盒，实际 ${copy.length}`);
  }
  const origin = requireOriginPlates(originPlates, `posePartBoxes(${partId}/${normalizePose(pose)})`);
  return copy.map((b, i) => {
    const t = transformForRole(spec, roles[i]);
    if (!t) return b;                                      // 该盒不随任何关节（如胯）
    const ldu = catalogPlateBoxToLdu(b, origin);
    return lduBoxToCatalogPlateBox(poseLduBox(t, ldu), origin);
  });
}

/**
 * 【core.partConnectors 接线点】把站姿连接器变成姿势连接器。
 * 连接器 pos 是 partConnectors 产出的世界坐标 [wx(格), wy(片), wz(格)]；关节变换定义在
 * LDU-L 本地帧，故本函数需要 worldToLocal / localToWorld 两个回调（由调用方用 core 的
 * partCenter/rotateLocalVec/localToWorld 组合提供），保持本模块零 core 依赖、纯函数。
 *   · joint 的 members.connectors 是 label 前缀数组；命中的连接器才随关节动。
 *   · dir 用 localDirToWorld(applyM(M, dirVec)) 由调用方换算；本模块只给出旋转后的本地方向向量。
 * 返回 { studs, receptors, rotatedDirs }（rotatedDirs: index→本地方向向量，供调用方重算 dir 字符串）。
 * 对 73200/seated-v1：connectors 为空 → 全部连接器（髋榫）逐字段不变，rotatedDirs 为空。
 */
export function posePartConnectors(studs, receptors, pose, partId, { worldToLocal, localToWorld, toLdu, fromLdu } = {}) {
  const outStuds = (studs || []).map((s) => ({ ...s, pos: s.pos.slice() }));
  const outRecs = (receptors || []).map((r) => ({ ...r, pos: r.pos.slice() }));
  const rotatedDirs = [];
  const spec = poseForPart(partId, pose);
  if (!spec) return { studs: outStuds, receptors: outRecs, rotatedDirs };   // 站姿恒等
  const anyTagged = spec.joints.some((j) => j.members.connectors.length > 0);
  if (!anyTagged || !worldToLocal || !localToWorld || !toLdu || !fromLdu) {
    return { studs: outStuds, receptors: outRecs, rotatedDirs };            // 无命中：不变
  }
  const apply = (entry, kind, idx) => {
    for (const j of spec.joints) {
      if (!j.members.connectors.some((p) => String(entry.label || '').startsWith(p))) continue;
      const t = jointTransform(j);
      const local = worldToLocal(entry.pos);                // 世界 → 目录本地(格/片)
      const ldu = toLdu(local);                             // → LDU-L
      const q = rotatePointLdu(t, ldu);                    // 施加关节
      entry.pos = localToWorld(fromLdu(q));                // → 世界
      rotatedDirs.push({ kind, idx, localDir: applyM(t.M, [0, 0, 1]) });
      break;
    }
  };
  outStuds.forEach((s, i) => apply(s, 'stud', i));
  outRecs.forEach((r, i) => apply(r, 'receptor', i));
  return { studs: outStuds, receptors: outRecs, rotatedDirs };
}

/**
 * 【src/ldraw/part-pose.mjs 接线点】派生 .dat 中某子件行要写的 9 个矩阵数（行主序）。
 * 由于子件实例原点恰在髋轴上，type-1 行 = 位置 pivot + 矩阵 M（见 rotatePointLdu 的
 * pivot 平移与 LDraw 的 "先矩阵后平移" 组合一致：v' = M·v + pivot，而旋转中心正是 pivot）。
 * 未命中任何 mesh 成员 → 返回单位阵（不动）。
 */
/** Compose an articulated joint with the existing type-1 instance transform.
 * Side-qualified labels distinguish the two identical hand subfiles using the
 * actual shoulder-side sign of their original instance positions.
 */
export function poseMeshInstance(pose, file, pos, matrix) {
  const id = normalizePose(pose), spec = POSES[id];
  const j = spec?.joints.find(j => j.members.mesh.includes(file) || j.members.mesh.includes(`${file}:${Math.sign(pos[0])}`));
  if (!j) return {pos:pos.slice(),matrix:matrix.slice()};
  const t = jointTransform(j);
  const composed = Array.from({length:9},(_,i)=>[0,1,2].reduce((s,k)=>s+t.M[Math.floor(i/3)*3+k]*matrix[k*3+i%3],0));
  return {pos:rotatePointLdu(t,pos),matrix:composed.map(r12)};
}
export function poseMeshMatrix(pose, member) {
  const id = normalizePose(pose);
  if (id === STANDING_POSE) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const spec = POSES[id];
  for (const j of spec.joints) if (j.members.mesh.includes(member)) return jointTransform(j).M;
  return [1, 0, 0, 0, 1, 0, 0, 0, 1];
}
