/**
 * @fileoverview 机构运动扫掠碰撞、近邻空间候选与统一穿模入口（partsCollide / sweepCollision / wheelCylinder）。
 */
import { PLATE, r6, partCenter, rotateLocalVec, localToWorld, localDirToWorld } from '../geom/transforms.js';
import {
  isAngledRestSpec,
  buildPartToRestMap,
  transformBoxesToObbs,
  transformConnectors,
  toMetric3,
} from '../geom/angled-subassembly.js';
import { partBoxes, boxesCollide, unionBox } from './boxes.js';
import { partConnectors, connectorPairMatches, rimTyreMatches, doorHingeMatches, partsConnected } from '../connectors/matching.js';

/* ───────────────── 可开合机构：铰接几何推导与行程扫掠碰撞 ─────────────────
 *
 * 背景：`mechanisms[]` 过去只做字段存在性检查（pivot/axis 是不是 3 个数字），
 * 于是「把转轴挪到 9999 格之外」与「axis 写成零向量」都能零错误通过——
 * 查看器照样绕一个不存在的轴旋转，图纸也照样画。这里补上两类几何事实的核对：
 *
 *   ① 转轴必须落在真实铰接几何上：动件与静件之间要么有真实的轴类连接器
 *      （bar↔clip / pin↔hole / pin↔axle），要么该动件在本目录里带铰接基准 `hinge`。
 *   ② 行程内扫掠不得撞进静件：按查看器同一约定（y×PLATE 进米制）逐角度采样，
 *      把动件的包围盒转成 OBB 与静件 AABB 做分离轴测试；真实铰接在一起的两件豁免
 *      （合页本来就互相扣住）。
 */

/**
 * 可开合机构的检查**是近似检查**，不是运动合法性证明。已知局限（不要让「check 通过」被读成
 * 「实物能动」）：
 *
 *   1. 行程采样是离散的（8~72 个角度取值，步长 ≤5°）。恰好落在两个采样点之间的
 *      薄片擦碰可能漏检；反向也可能因采样点落在临界位置而多报。
 *   2. 碰撞代理是 AABB / 由 AABB 旋转得到的 OBB，不是零件的真实网格。圆件、斜件、
 *      夹口内部空腔都会高估体积——保守方向（宁可多报），但「不报」不等于「不碰」。
 *   3. 只豁免**连接器落在声明转轴上**的那一对零件（合页两半本来就互相扣住）。
 *      其它任何零件对都不豁免，包括动件与箱体之间的第二处连接——那正是真实碰撞的来源。
 *   4. 「转轴落在真实铰接上」的判定容差为 0.15 格（1.2mm）。这是工程容差，
 *      不是对实物间隙的测量。
 *   5. 实测接口换轴（size 的 x/z 互换时绕竖直轴转 90°）只保证**尺寸约定一致**，
 *      不保证每个件的接口朝向都逐件核对过。逐件核对仍需实物/照片。
 *
 * 因此「mech-* 无报错」只说明：声明转轴与某个真实铰接轴线重合、行程采样点内
 * 未发现 AABB 级碰撞、动件组内部连通。复拼验证仍需人工。
 */
export const MECH_AXIS_TOL = 0.15;   // 格：声明转轴偏离真实铰接轴线的允许值（1 格 = 8mm）
const MECH_MOTION_TOL = 0.06; // 格：扫掠分离余量，避免贴合面因浮点误差误报
const AXLE_KINDS = new Set(['bar', 'pin', 'clip', 'hole', 'axle', 'ball', 'socket']);
// 连接器轴是不带符号的 'x'|'y'|'z'（轴线无正负），目录 hinge.axis 与 mechanisms.axis 走 ± 形式
export const AXIS_VEC = {
  x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1],
  '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1],
};

const _dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const _sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const _cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const _unit3 = (v) => { const n = Math.hypot(v[0], v[1], v[2]); return n > 1e-12 ? [v[0] / n, v[1] / n, v[2] / n] : null; };
/** 世界坐标 [x 格, y 片, z 格] → 米制格向量（y 乘 PLATE）。与查看器 mechMatrix 同一口径。 */
export const _metric3 = (pt) => [pt[0], pt[1] * PLATE, pt[2]];

const _boxCorners = (b) => {
  const out = [];
  for (const x of [b.x0, b.x1]) for (const y of [b.y0, b.y1]) for (const z of [b.z0, b.z1]) out.push([x, y, z]);
  return out;
};

/** 绕世界转轴旋转一点（pivot/axis/pt 均为 [x 格, y 片, z 格]），返回同单位坐标 */
export function rotateAboutPivot(pivot, axis, deg, pt) {
  const pv = _metric3(pivot), ax = _metric3(axis);
  const u = _unit3(ax);
  if (!u) return pt.slice();
  const v = _sub3(_metric3(pt), pv);
  const c = Math.cos((deg * Math.PI) / 180), s = Math.sin((deg * Math.PI) / 180);
  const d = _dot3(u, v), cr = _cross3(u, v);
  return [
    r6(pv[0] + v[0] * c + cr[0] * s + u[0] * d * (1 - c)),
    r6((pv[1] + v[1] * c + cr[1] * s + u[1] * d * (1 - c)) / PLATE),
    r6(pv[2] + v[2] * c + cr[2] * s + u[2] * d * (1 - c)),
  ];
}

/** 旋转矩阵（轴为米制单位向量），返回按列存储的 3×3 数组 */
export function _rotMat(axis, deg) {
  const u = _unit3(_metric3(axis));
  if (!u) return null;
  const c = Math.cos((deg * Math.PI) / 180), s = Math.sin((deg * Math.PI) / 180), t = 1 - c;
  const [x, y, z] = u;
  return [
    [t * x * x + c, t * x * y - s * z, t * x * z + s * y],
    [t * x * y + s * z, t * y * y + c, t * y * z - s * x],
    [t * x * z - s * y, t * y * z + s * x, t * z * z + c],
  ];
}

/** 分离轴测试：OBB { c, axes:[3], h:[3] } 与同结构 OBB 是否相交（tol 为分离余量） */
export function _obbHit(a, b, tol = MECH_MOTION_TOL) {
  const R = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) R[i][j] = _dot3(a.axes[i], b.axes[j]);
  const A = R.map((row) => row.map((v) => Math.abs(v) + 1e-9));
  const d = _sub3(b.c, a.c);
  const t = [0, 1, 2].map((i) => _dot3(d, a.axes[i]));
  for (let i = 0; i < 3; i++) {
    const rb = b.h[0] * A[i][0] + b.h[1] * A[i][1] + b.h[2] * A[i][2];
    if (Math.abs(t[i]) > a.h[i] + rb - tol) return false;
  }
  for (let j = 0; j < 3; j++) {
    const ra = a.h[0] * A[0][j] + a.h[1] * A[1][j] + a.h[2] * A[2][j];
    if (Math.abs(_dot3(d, b.axes[j])) > ra + b.h[j] - tol) return false;
  }
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    const ra = a.h[(i + 1) % 3] * A[(i + 2) % 3][j] + a.h[(i + 2) % 3] * A[(i + 1) % 3][j];
    const rb = b.h[(j + 1) % 3] * A[i][(j + 2) % 3] + b.h[(j + 2) % 3] * A[i][(j + 1) % 3];
    // 平行/共轴时交叉轴长度趋于 0，投影恒为 0；此时再减容差会让右侧变负而误判分离，
    // 因此半径不足一个容差量级的轴直接跳过
    if (ra + rb <= tol) continue;
    const tij = Math.abs(t[(i + 2) % 3] * R[(i + 1) % 3][j] - t[(i + 1) % 3] * R[(i + 2) % 3][j]);
    if (tij > ra + rb - tol) return false;
  }
  return true;
}

/** 世界 AABB 盒（x/z 格、y 片）→ 米制 OBB（单位轴，即静止姿态） */
export const _obbOfBox = (b) => ({
  c: [(b.x0 + b.x1) / 2, ((b.y0 + b.y1) / 2) * PLATE, (b.z0 + b.z1) / 2],
  axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
  h: [(b.x1 - b.x0) / 2, ((b.y1 - b.y0) / 2) * PLATE, (b.z1 - b.z0) / 2],
});

/**
 * 推导一个合页的真实转轴候选（世界坐标）。
 * 只从「动件 ↔ 静件」的实际配对里找，不看 mechanisms 里声明的 pivot/axis：
 *   - source:'connector'：真实轴类连接器（bar↔clip / pin↔hole / pin↔axle）共轴
 *   - source:'catalog'  ：动件在本目录带铰接基准（def.hinge），按该件姿态变换到世界
 * 返回 [{ source, pivot:[x格,y片,z格], axis:'+x'|…, moving, fixed, kinds? }]
 */
export function mechCandidates(movingParts, fixedParts, defOf, connOf = null) {
  const out = [];
  const conn = (p) => connOf ? connOf(p.id) : partConnectors(p, defOf(p));
  // connOf 是外部传入的 id→连接器表（validate 里只覆盖"结构合格"的零件）。零件若因别的原因
  // 没进那张表，connOf 会返回 undefined——只捕获抛错不够，必须把 undefined 也当成"没有连接器"，
  // 否则机关核对会在 `cp.studs` 上崩掉，把一个数据问题变成整条 validate 不可用。
  const safe = (p) => { try { const c = conn(p); return c && c.studs && c.receptors ? c : { studs: [], receptors: [] }; } catch { return { studs: [], receptors: [] }; } };

  for (const p of movingParts) {
    const def = defOf(p);
    if (!def || !def.hinge || !Array.isArray(def.hinge.pivot) || !Array.isArray(def.hinge.axis)) continue;
    const [hx, hy, hz] = def.hinge.pivot, [ax, ay, az] = def.hinge.axis;
    out.push({
      source: 'catalog',
      pivot: localToWorld(p, def, hx, hy * PLATE, hz),
      axis: localDirToWorld(ax, ay, az, p.rot || 0, p.up || '+y'),
      moving: p.id, fixed: null,
    });
  }

  const close = (a, b) => Math.abs(a[0] - b[0]) <= 0.08 && Math.abs(a[1] - b[1]) <= 0.20 && Math.abs(a[2] - b[2]) <= 0.08;
  for (const p of movingParts) {
    const cp = safe(p);
    for (const q of fixedParts) {
      const cq = safe(q);
      const pairs = [];
      for (const s of cp.studs) for (const r of cq.receptors) pairs.push([s, r]);
      for (const s of cq.studs) for (const r of cp.receptors) pairs.push([s, r]);
      for (const [s, r] of pairs) {
        if (!AXLE_KINDS.has(s.kind) || !AXLE_KINDS.has(r.kind)) continue;
        if (!connectorPairMatches(s, r)) continue;
        if (s.kind === 'ball' && r.kind === 'socket') {
          out.push({ source: 'connector', pivot: s.pos, axis: null, spherical: true, moving: p.id, fixed: q.id, kinds: 'ball↔socket' });
          continue;
        }
        const axis = s.axis || r.axis;
        if (!axis || (s.axis && r.axis && s.axis !== r.axis)) continue;
        out.push({ source: 'connector', pivot: s.pos, axis, moving: p.id, fixed: q.id, kinds: `${s.kind}↔${r.kind}` });
      }
    }
  }
  return out;
}

/** 声明的 pivot/axis 是否落在某个候选轴线上。返回 { parallel, dist }（dist 单位为格） */
export function matchMechAxis(pivot, axis, cand) {
  const u = _unit3(_metric3(axis));
  if (!u) return { parallel: false, dist: Infinity };
  const dist = Math.hypot(..._cross3(_sub3(_metric3(pivot), _metric3(cand.pivot)), u));
  if (cand.spherical || cand.axis == null) {
    return { parallel: true, dist };
  }
  const w = AXIS_VEC[cand.axis];
  if (!w) return { parallel: false, dist: Infinity };
  const parallel = Math.abs(_dot3(u, _unit3(_metric3(w)) ?? [0, 0, 0])) >= 0.995;
  return { parallel, dist };
}

/**
 * 行程扫掠**姿态采样器**（hinge / slide / removable 共用）。
 *
 * 返回 { box, steps:[{ v, obbs:[{id, c, axes, h}] }] }，box 是全部姿态的并集 AABB（粗筛用）。
 * 三种运动语义：
 *   · hinge     ：绕 pivot/axis 旋转，v = 角度（度），采样 8~72 个点（步长 ≤5°）；
 *   · slide     ：沿 axis·v 平移，v 在 range 内；
 *   · removable ：沿 offset·t 平移，t ∈ [0.1, 1.0]，**刻意从 0.1 起**——
 *                 t=0 是装配态，此刻零件本来就与邻件贴合；只有离开装配面之后的行程才谈得上「拔不出来」。
 *
 * 坐标系：x/z 单位为格、y 单位为片。offset/axis 的 y 分量同样按片解释（与 m.range 的历史口径一致），
 * 进米制时统一 ×PLATE（与查看器 mechMatrix 同一约定）。
 */
import { groupAngle } from '../group-axes.js';

function _sweepPoses(m, movingItems) {
  if (!m || !['hinge', 'slide', 'removable'].includes(m.type)) return null;
  const items = (movingItems || []).filter((it) => Array.isArray(it.boxes) && it.boxes.length);
  if (!items.length) return null;

  const params = [];
  let translate = null;      // (v) => [dx 格, dy 片, dz 格]
  let rotate = null;         // (v) => 3×3（米制，列向量为旋转后的基）
  if (m.type === 'removable') {
    const off = m.offset;
    if (!Array.isArray(off) || off.length !== 3 || !off.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
    if (!off.some((v) => Math.abs(v) > 1e-9)) return null;   // 零位移 = 没有拆卸路径可查
    for (let k = 1; k <= 10; k++) params.push(k / 10);
    translate = (v) => [off[0] * v, off[1] * v, off[2] * v];
  } else {
    if (!Array.isArray(m.range) || m.range.length !== 2 || !m.range.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
    const [lo, hi] = m.range;
    if (!(hi > lo)) return null;
    const n = Math.max(8, Math.min(72, Math.ceil((hi - lo) / 5)));
    for (let k = 0; k <= n; k++) params.push(lo + ((hi - lo) * k) / n);
    // Keep all groups on the same samples, including every start/end of travel.
    if (Array.isArray(m.groupAxes)) {
      for (const entry of m.groupAxes) {
        const path = entry?.travel;
        if (!Array.isArray(path)) continue;
        for (const mark of path) {
          const t = Array.isArray(mark) ? mark[0] : mark;
          if (Number.isFinite(t) && t > lo && t < hi && !params.includes(t)) params.push(t);
        }
      }
      params.sort((a, b) => a - b);
      // Fast movement can span many degrees in a short slider interval.
      // Subdivide for the fastest group so their sweeps retain identical timestamps.
      if (m.groupAxes.some(g => Array.isArray(g?.travel?.[0]))) {
        const marks = params.splice(0);
        params.push(lo);
        for (let i = 1; i < marks.length; i++) {
          const a = marks[i - 1], b = marks[i];
          let divisions = 1;
          for (const g of m.groupAxes) {
            const at = t => groupAngle(m.motionRange || m.range, g?.travel, t);
            divisions = Math.max(divisions, Math.ceil(Math.abs(at(b) - at(a)) / 2));
          }
          for (let j = 1; j < divisions; j++) params.push(a + (b - a) * j / divisions);
          params.push(b);
        }
      }
    }
    if (m.type === 'slide') {
      if (!Array.isArray(m.axis) || m.axis.length !== 3) return null;
      translate = (v) => [m.axis[0] * v, m.axis[1] * v, m.axis[2] * v];
    } else {
      if (!Array.isArray(m.pivot) || !Array.isArray(m.axis)) return null;
      if (!m.axis.some((v) => Math.abs(v) > 1e-9)) return null;
      rotate = (v) => _rotMat(m.axis, groupAngle(m.motionRange || m.range, m.travel, v));
    }
  }

  const pv = m.type === 'hinge' ? _metric3(m.pivot) : null;
  const steps = [];
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const v of params) {
    const obbs = [];
    let R = null, axes = null;
    if (rotate) {
      R = rotate(v);
      if (!R) return null;
      axes = [[R[0][0], R[1][0], R[2][0]], [R[0][1], R[1][1], R[2][1]], [R[0][2], R[1][2], R[2][2]]];
    }
    for (const { id, boxes } of items) {
      for (const b of boxes) {
        const rest = _obbOfBox(b);
        let c;
        if (rotate) {
          const rel = _sub3(rest.c, pv);
          c = [0, 1, 2].map((i) => pv[i] + axes[0][i] * rel[0] + axes[1][i] * rel[1] + axes[2][i] * rel[2]);
        } else {
          const dv = _metric3(translate(v));
          c = [rest.c[0] + dv[0], rest.c[1] + dv[1], rest.c[2] + dv[2]];
        }
        obbs.push({ id, c, axes: rotate ? axes : rest.axes, h: rest.h });
        const ext = rotate ? Math.hypot(rest.h[0], rest.h[1], rest.h[2]) : 0;
        if (rotate) {
          x0 = Math.min(x0, c[0] - ext); x1 = Math.max(x1, c[0] + ext);
          y0 = Math.min(y0, (c[1] - ext) / PLATE); y1 = Math.max(y1, (c[1] + ext) / PLATE);
          z0 = Math.min(z0, c[2] - ext); z1 = Math.max(z1, c[2] + ext);
        } else {
          // 平移：AABB 形状不变，直接用原盒加位移（b.y* 与 translate(v)[1] 同为片单位，不可再除以 PLATE）
          const [dx, dy, dz] = translate(v);
          x0 = Math.min(x0, b.x0 + dx); x1 = Math.max(x1, b.x1 + dx);
          y0 = Math.min(y0, b.y0 + dy); y1 = Math.max(y1, b.y1 + dy);
          z0 = Math.min(z0, b.z0 + dz); z1 = Math.max(z1, b.z1 + dz);
        }
      }
    }
    steps.push({ v, obbs });
  }
  if (!Number.isFinite(x0)) return null;
  return { box: { x0, x1, y0, y1, z0, z1 }, steps };
}

/**
 * 行程内扫掠碰撞：按查看器同一约定逐角度采样，动件 OBB 撞静件 AABB 即记录。
 * exempt(aId, bId) 为真的零件对跳过（真实铰接在一起的两件在运动中本来就互相扣住）。
 * 支持 hinge（绕轴转）、slide（沿轴平移）、removable（沿 offset 拔出）。
 * 返回 [{ deg, v, a, b }]（去重后最多保留前若干条）。
 */
export function sweepCollision(m, movingItems, staticItems, exempt = () => false) {
  const poses = _sweepPoses(m, movingItems);
  if (!poses) return [];
  const box = poses.box;
  // 粗筛：与扫掠包围盒不相交的静件直接排除
  const near = (staticItems || []).filter(({ boxes }) => Array.isArray(boxes) && boxes.some((b) => b.x0 <= box.x1 && b.x1 >= box.x0 && b.y1 >= box.y0 && b.y0 <= box.y1 && b.z0 <= box.z1 && b.z1 >= box.z0));
  if (!near.length) return [];

  const hits = [], seen = new Set();
  for (const { v, obbs } of poses.steps) {
    for (const a of obbs) for (const { id: sid, boxes } of near) {
      if (exempt(a.id, sid)) continue;
      for (const qb of boxes) {
        if (!_obbHit(a, _obbOfBox(qb))) continue;
        const key = `${Math.round(v)}°|${a.id}|${sid}`;
        if (!seen.has(key)) { seen.add(key); hits.push({ deg: Math.round(v), v, a: a.id, b: sid }); }
      }
    }
  }
  return hits;
}

/**
 * 多刚体同步运动时的**互撞**检查：groups 里的每一组是独立刚体。
 *
 * 为什么必须单独查：旧实现只查「动件 vs 静件」。两组都在动时彼此都不是「静件」，
 * 于是「两组在行程中互相撞上」这类缺陷完全没有检查。
 *
 * **几何事实（写在这里，避免把这条检查当成万能）**：若所有组共用同一个 pivot/axis 与同一组行程参数，
 * 那么一次刚性旋转保持任意两点间距离不变 —— 组间相对位姿恒定，除「装配态就已经相交」外不可能产生新碰撞。
 * 真正会互撞的是**绕不同轴线的两组同步运动**（对开双门：左扇绕左框轴、右扇绕右框轴，
 * 在数据上就是一个 mechanism 里两组各自带轴线）。因此每个 group 允许覆盖自己的 `pivot`/`axis`：
 *   groups: [{ key, items, pivot?, axis? }]
 * 缺省时回退到 mechanism 的 pivot/axis（此时退化为上面的不变情形，检查仍然跑，只是不会误报）。
 *
 * 返回 [{ deg, v, groupA, groupB, a, b }]（groupB = -1 表示「组内件撞静件」）。
 */
export function sweepGroupCollision(m, groups, staticItems, exempt = () => false) {
  if (!Array.isArray(groups) || groups.length < 2) return [];
  const gmech = (g) => (g && Array.isArray(g.pivot) && Array.isArray(g.axis))
    ? { ...m, pivot: g.pivot, axis: g.axis, travel: g.travel }
    : m;
  const near = (staticItems || []);
  const hits = [], seen = new Set();
  // 组间：逐组用自己的姿态采样，再两两比对同一采样序号（各组共享同一 v 序列：range 相同）
  const poses = groups.map((g) => _sweepPoses(gmech(g), g.items || []));
  if (poses.every((p) => p)) {
    const n = Math.min(...poses.map((p) => p.steps.length));
    for (let k = 0; k < n; k++) {
      for (let i = 0; i < groups.length; i++) {
        for (let j = i + 1; j < groups.length; j++) {
          // 各自采样序列的 v 必须一致，否则「同一时刻」没有物理意义
          if (Math.abs(poses[i].steps[k].v - poses[j].steps[k].v) > 1e-9) continue;
          const v = poses[i].steps[k].v;
          for (const oa of poses[i].steps[k].obbs) {
            for (const ob of poses[j].steps[k].obbs) {
              if (oa.id === ob.id) continue;
              if (exempt(oa.id, ob.id)) continue;
              if (!_obbHit(oa, ob, m.groupAxes ? 1e-7 : MECH_MOTION_TOL)) continue;
              const key = `${Math.round(v)}°|${oa.id}|${ob.id}`;
              if (!seen.has(key)) { seen.add(key); hits.push({ deg: Math.round(v), v, groupA: i, groupB: j, a: oa.id, b: ob.id }); }
            }
          }
        }
      }
    }
  }
  // 组内件撞静件：groups 拆开后 sweepCollision 每次只看到一个组，这里补上「每组 vs 静件」
  groups.forEach((g, gi) => {
    for (const h of sweepCollision(gmech(g), g.items || [], near, exempt)) {
      const key = `${Math.round(h.deg)}°|${h.a}|${h.b}`;
      if (!seen.has(key)) { seen.add(key); hits.push({ ...h, groupA: gi, groupB: -1 }); }
    }
  });
  return hits;
}

/**
 * O(n²) 配对裁剪（CP-02）：给每个零件的世界 AABB 建立跨 x/z 的均匀栅格，返回
 * near[i] = 与第 i 件「各自外扩后仍相交」的全部 j > i（升序数组）。
 *
 * 每件的外扩量取**该件自己的连接器外悬**（连接器位置超出自身 AABB 的最大距离，x/z 与 y 分开测）
 * 再加连接判定容差（水平 0.08 格、竖直 0.20 片）与少量余量。于是裁剪是保守超集：
 *   - 任何真实穿模对（盒相交）必然保留（外扩只增不减）；
 *   - 任何可连接对：连接器 a、b 位置重合（±容差），a 距 A 盒 ≤ marginA，b 距 B 盒 ≤ marginB，
 *     故两盒距离 ≤ marginA + marginB，即彼此外扩后必相交，必然保留。
 * near[i] 升序、外层 i 升序 → 与朴素 i<j 双重循环的幸存对**顺序完全一致**，
 * 因此 validate 的错误/连接落盘顺序、支撑图邻接表插入顺序都不变。
 * AABB 为 null 的零件（无碰撞盒 / partBoxes 抛错）不参与裁剪：与所有 j>i 配成候选。
 */
export function nearPairCandidates(aabbs) {
  const n = aabbs.length;
  const out = new Array(n);
  const indexed = [], open = [];
  for (let i = 0; i < n; i++) {
    out[i] = [];
    if (aabbs[i]) indexed.push(i); else open.push(i);
  }
  if (indexed.length) {
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (const i of indexed) {
      const b = aabbs[i];
      // 轮件轴向 ±∞ 薄板不参与栅格边界（cellsOf 会把 ±∞ 裁剪进有限格范围）
      if (b.x0 < minX && b.x0 > -Infinity) minX = b.x0; if (b.x1 > maxX && b.x1 < Infinity) maxX = b.x1;
      if (b.z0 < minZ && b.z0 > -Infinity) minZ = b.z0; if (b.z1 > maxZ && b.z1 < Infinity) maxZ = b.z1;
    }
    if (!Number.isFinite(minX)) minX = 0; if (!Number.isFinite(maxX)) maxX = 0;
    if (!Number.isFinite(minZ)) minZ = 0; if (!Number.isFinite(maxZ)) maxZ = 0;
    const CELL = 2;   // 栅格边长（格）；凸点间距 0.8 格，2 格保证通常每件只占 1~4 格
    const gw = Math.max(1, Math.ceil((maxX - minX) / CELL) + 1);
    const gd = Math.max(1, Math.ceil((maxZ - minZ) / CELL) + 1);
    const cellOf = (v, lo, cap) => Math.min(cap, Math.max(0, Math.floor((v - lo) / CELL)));
    const grid = new Map();
    const cellsOf = (b) => {
      const x0 = cellOf(b.x0 - b.mx, minX, gw - 1), x1 = cellOf(b.x1 + b.mx, minX, gw - 1);
      const z0 = cellOf(b.z0 - b.mx, minZ, gd - 1), z1 = cellOf(b.z1 + b.mx, minZ, gd - 1);
      return [x0, x1, z0, z1];
    };
    for (const i of indexed) {
      const [x0, x1, z0, z1] = cellsOf(aabbs[i]);
      for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
        const k = x * gd + z;
        const list = grid.get(k);
        if (list) list.push(i); else grid.set(k, [i]);
      }
    }
    for (const i of indexed) {
      const a = aabbs[i];
      const [x0, x1, z0, z1] = cellsOf(a);
      const cand = new Set();
      for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
        const list = grid.get(x * gd + z);
        if (!list) continue;
        for (const j of list) {
          if (j <= i || cand.has(j)) continue;
          const b = aabbs[j];
          if (a.x0 - a.mx > b.x1 + b.mx || b.x0 - b.mx > a.x1 + a.mx) continue;
          if (a.z0 - a.mx > b.z1 + b.mx || b.z0 - b.mx > a.z1 + a.mx) continue;
          if (a.y0 - a.my > b.y1 + b.my || b.y0 - b.my > a.y1 + a.my) continue;
          cand.add(j);
        }
      }
      out[i] = [...cand].sort((p, q) => p - q);
    }
  }
  // 无盒件不参与裁剪：它们既可能被穿模也可能被连接，与所有更高下标互为候选
  for (const i of open) {
    const all = [];
    for (let j = i + 1; j < n; j++) all.push(j);
    out[i] = all;
    for (let j = 0; j < i; j++) if (aabbs[j]) out[j].push(i);
  }
  for (let i = 0; i < n; i++) if (aabbs[i]) out[i].sort((p, q) => p - q);
  return out;
}

/** 计算单个零件的世界 AABB 与「连接器外悬」外扩量（x/z 格、y 片）。无盒返回 null。 */
export function partAabbWithMargin(p, def, conn = null, precomputedBoxes = null) {
  let boxes = precomputedBoxes;
  if (!boxes) {
    try { boxes = partBoxes(p, def); } catch { return null; }
  }
  if (!Array.isArray(boxes) || !boxes.length) return null;
  const u = unionBox(boxes);
  if (!u) return null;
  let x0 = u.x0, y0 = u.y0, z0 = u.z0, x1 = u.x1, y1 = u.y1, z1 = u.z1;
  // 连接器外悬：实测本件全部连接器位置超出 AABB 的最大距离（partConnectors 抛错按 0 处理，
  // 只损失裁剪率不损失正确性）；再加判定容差（水平 0.08 格 / 竖直 0.20 片）与余量。
  let mx = 0.1, my = 0.25;
  if (conn) {
    for (const c of [...conn.studs, ...conn.receptors]) {
      const ox = Math.max(x0 - c.pos[0], c.pos[0] - x1, 0);
      const oz = Math.max(z0 - c.pos[2], c.pos[2] - z1, 0);
      const oy = Math.max(y0 - c.pos[1], c.pos[1] - y1, 0);
      if (ox > mx) mx = ox; if (oz > mx) mx = oz; if (oy > my) my = oy;
    }
    mx += 0.1; my += 0.25;
  }
  // 轮件轴向开放（行为保持的关键特例）：partsConnected 的 tyre↔rim 判据只要求
  // 「垂直于轮轴的横截面圆心重合（±0.08）」，沿轮轴方向**不设上限**（60239 的 11208 轮辋与
  // 11209 轮胎盒沿 z 相距数格仍判扣合）。因此带 wheel 字段的件沿其轮轴取 ±∞ 薄板，
  // 轮轴向不裁剪；轮件数量少，代价可忽略。
  if (def && def.wheel && typeof def.wheel.axis === 'string') {
    if (def.wheel.axis === 'x') { x0 = -Infinity; x1 = Infinity; }
    else if (def.wheel.axis === 'y') { y0 = -Infinity; y1 = Infinity; }
    else { z0 = -Infinity; z1 = Infinity; }
  }
  return { x0, x1, y0, y1, z0, z1, mx, my };
}

/**
 * 圆柱体零件（轮毂/轮胎/圆盘，目录条目带 wheel 字段）的碰撞代理。
 * 轮/胎是圆盘，用 AABB 判会把轮外圈的方角误判成撞进车体（真实圆盘只擦边）。
 * 返回 { center（世界 [x, y片, z]）, axis（'x'|'y'|'z'，**已按 p.rot / p.up 转到世界**）,
 *        r（半径格，取 wheel.outer）, halfT（半厚，单位与轴向分量一致：轴向 y → 片，轴向 x/z → 格）}。
 *
 * 2026-10 修正（CR-01 轮子链必需）：
 *   ① 轴向必须随零件姿态旋转。旧实现直接返回 def.wheel.axis（本地轴名），
 *      于是 11208 绕竖直轴转 90° 装到轮销上后，代理仍认为是 z 轴轮——
 *      轮子实际绕 x 转，代理却按 z 轴圆柱算，碰撞结论整个错位。
 *   ② 半厚必须与轴向分量同单位。旧实现一律取 def.h/2（片），而 x/z 分量是格（1 格 = 2.5 片），
 *      于是 11208（h=5 片、实际厚 1 格）被当成 2.5 格厚，厚了 5 倍。
 *      现在直接取该件真实包围盒沿世界轴的半跨度（与 wheelBoxesCollide 的比较口径完全一致）。
 */
export function wheelCylinder(p, def) {
  if (!def || !def.wheel) return null;
  const localAxis = def.wheel.axis || 'z';
  const [lx, ly, lz] = localAxis === 'x' ? [1, 0, 0] : localAxis === 'y' ? [0, 1, 0] : [0, 0, 1];
  const [wx, wy, wz] = rotateLocalVec(lx, ly, lz, p.rot || 0, p.up || '+y');
  const ax = Math.abs(wx);
  const ay = Math.abs(wy);
  const az = Math.abs(wz);
  const axis = ax >= ay && ax >= az ? 'x' : az >= ay ? 'z' : 'y';
  const cy = typeof def.wheel.cy === 'number' ? def.wheel.cy : def.h / 2;
  const center = localToWorld(p, def, 0, cy * PLATE, 0);
  // 半厚：优先用真实包围盒沿世界轴的跨度（口径与 wheelBoxesCollide 一致，不做单位换算猜测）
  let halfT = typeof def.wheel.thickness === 'number' ? def.wheel.thickness / 2 : def.h / 2;
  try {
    const boxes = partBoxes(p, def);
    if (boxes.length) {
      const lo = Math.min(...boxes.map((b) => (axis === 'x' ? b.x0 : axis === 'y' ? b.y0 : b.z0)));
      const hi = Math.max(...boxes.map((b) => (axis === 'x' ? b.x1 : axis === 'y' ? b.y1 : b.z1)));
      if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo) halfT = (hi - lo) / 2;
    }
  } catch { /* 包围盒不可用时回退到目录厚度 */ }
  return { center, axis, r: def.wheel.outer, halfT, localAxis };
}
/** 圆柱 vs AABB 数组：轴向区间重叠 + 垂直平面内圆心到矩形距离 < 半径 → 穿模。返回命中点或 null。 */
export function wheelBoxesCollide(cyl, boxes) {
  if (!cyl) return null;
  const i = { x: 0, y: 1, z: 2 }[cyl.axis];
  if (i === undefined) return null;
  const [a1, a2] = [0, 1, 2].filter((k) => k !== i);
  const lo = (b) => [b.x0, b.y0, b.z0];
  const hi = (b) => [b.x1, b.y1, b.z1];
  for (const b of boxes) {
    const off = Math.min(cyl.center[i] + cyl.halfT, hi(b)[i]) - Math.max(cyl.center[i] - cyl.halfT, lo(b)[i]);
    if (off <= (i === 1 ? 0.10 : 0.04)) continue;
    const clamp = (v, l, h) => Math.min(Math.max(v, l), h);
    const q1 = clamp(cyl.center[a1], lo(b)[a1], hi(b)[a1]);
    const q2 = clamp(cyl.center[a2], lo(b)[a2], hi(b)[a2]);
    const s1 = a1 === 1 ? PLATE : 1;
    const s2 = a2 === 1 ? PLATE : 1;
    if (Math.hypot((cyl.center[a1] - q1) * s1, (cyl.center[a2] - q2) * s2) < cyl.r - 0.04) {
      const hit = [0, 1, 2].map((k) => Math.floor(k === i ? Math.max(cyl.center[i] - cyl.halfT, lo(b)[i]) : cyl.center[k]));
      return hit;
    }
  }
  return null;
}
/** 两个零件是否穿模。
 *
 *  轮/胎件（目录带 wheel 字段）的处理原则：**用连接关系决定嵌套是否合法**，而不是整件豁免。
 *
 *  历史背景：早先这里是 `if (defA?.wheel || defB?.wheel) return null;`，
 *  本意是「轮胎是圆环、轮毂嵌在胎孔里，两者 AABB 必然相交，整盒判会把正常嵌轮误判成穿模」。
 *  问题在于整件豁免同时吞掉真实穿模：在 60239 上它正好隐藏了两处
 *  「2 格宽轮胎压进 8 格瓷砖」的实心相交（p088×p056、p090×p057，各深 2×1×1 格），
 *  而这两颗轮胎与瓷砖之间没有任何连接器，属于真实错位。
 *
 *  现在的判据：
 *    - 轮件与对方**真实扣合**（tyre↔rim / pin↔axleHole 等，由 partsConnected 判定）→ 嵌套合法，
 *      不报穿模（轮毂就该在胎孔里）。
 *    - 轮件与对方**没有连接**却 AABB 相交 → 报穿模（这才是真错位）。
 *  这样「合法的嵌轮」和「压进别的东西」被区分开，不再靠一刀切豁免。
 *
 *  需要更精细的圆盘代理时传 `{ wheelMode: 'cylindrical' }`，改用 wheelBoxesCollide。
 *  返回命中点或 null。
 */
/**
 * 计算单个连接器接口的世界空间包围盒包络（Envelope）
 * @param {object} conn 展开后的连接器对象 { kind, pos, dir, axis, ... }
 * @param {object} def 零件定义
 * @returns {{ x0: number, x1: number, y0: number, y1: number, z0: number, z1: number }}
 */
export function connectorInterfaceEnvelope(conn, def) {
  const [wx, wyPlates, wz] = conn.pos;
  const kind = conn.kind;

  if (kind === 'pin' || kind === 'hole' || kind === 'axle') {
    // 销/孔接口：以 pos 为中心，横向半宽 0.52 格，纵向半高 1.4 片，轴向跨度依实测 len/depth/span（未标定时按零件尺度在 1.0..1.6 间取实值）
    const axis = conn.axis || (conn.dir ? conn.dir.slice(1) : 'y');
    const radH = 0.52; // 格
    const radV = 1.4;  // 片 (约 0.56 格)
    const maxDim = def
      ? Math.max(def.size?.[0] || 0, def.size?.[1] || 0, (def.h || 0) * PLATE, 1.0)
      : 1.0;
    const rawSpan = typeof conn.span === 'number'
      ? conn.span
      : typeof conn.len === 'number'
        ? conn.len
        : typeof conn.depth === 'number'
          ? conn.depth
          : Math.min(1.6, Math.max(1.0, maxDim * 0.8));
    const axialSpan = Math.max(0.05, rawSpan) + 0.05;
    if (axis === 'y') {
      return {
        x0: wx - radH, x1: wx + radH,
        y0: wyPlates - axialSpan / PLATE, y1: wyPlates + axialSpan / PLATE,
        z0: wz - radH, z1: wz + radH,
      };
    } else if (axis === 'x') {
      return {
        x0: wx - axialSpan, x1: wx + axialSpan,
        y0: wyPlates - radV, y1: wyPlates + radV,
        z0: wz - radH, z1: wz + radH,
      };
    } else {
      return {
        x0: wx - radH, x1: wx + radH,
        y0: wyPlates - radV, y1: wyPlates + radV,
        z0: wz - axialSpan, z1: wz + axialSpan,
      };
    }
  }

  if (kind === 'rim' || kind === 'tyre') {
    // 轮毂/轮胎接口：基于外径与进深 (outer 为外半径)
    const rad = (def?.wheel?.outer || def?.outer || 1.5) + 0.15;
    const axis = conn.axis || def?.wheel?.axis || 'x';
    const halfDepth = 0.65;
    if (axis === 'x') {
      return {
        x0: wx - halfDepth, x1: wx + halfDepth,
        y0: wyPlates - rad / PLATE, y1: wyPlates + rad / PLATE,
        z0: wz - rad, z1: wz + rad,
      };
    } else if (axis === 'y') {
      return {
        x0: wx - rad, x1: wx + rad,
        y0: wyPlates - halfDepth / PLATE, y1: wyPlates + halfDepth / PLATE,
        z0: wz - rad, z1: wz + rad,
      };
    } else {
      return {
        x0: wx - rad, x1: wx + rad,
        y0: wyPlates - rad / PLATE, y1: wyPlates + rad / PLATE,
        z0: wz - halfDepth, z1: wz + halfDepth,
      };
    }
  }

  if (kind === 'bar' || kind === 'clip') {
    const span = (typeof conn.span === 'number' ? conn.span : 0) + 0.35;
    const axis = conn.axis || 'x';
    const r = 0.45;
    if (axis === 'y') {
      return {
        x0: wx - r, x1: wx + r,
        y0: wyPlates - span / PLATE, y1: wyPlates + span / PLATE,
        z0: wz - r, z1: wz + r,
      };
    }
    return {
      x0: wx - (axis === 'x' ? span : r), x1: wx + (axis === 'x' ? span : r),
      y0: wyPlates - r / PLATE, y1: wyPlates + r / PLATE,
      z0: wz - (axis === 'z' ? span : r), z1: wz + (axis === 'z' ? span : r),
    };
  }

  if (kind === 'door' || kind === 'doorframe') {
    return {
      x0: wx - 0.5, x1: wx + 0.5,
      y0: wyPlates - (def?.h || 6) / 2, y1: wyPlates + (def?.h || 6) / 2,
      z0: wz - 0.5, z1: wz + 0.5,
    };
  }

  return {
    x0: wx - 0.45, x1: wx + 0.45,
    y0: wyPlates - 1.2, y1: wyPlates + 1.2,
    z0: wz - 0.45, z1: wz + 0.45,
  };
}

export function partsCollide(a, defA, boxesA, b, defB, boxesB, opts = {}) {
  if (opts.wheelMode === 'cylindrical') {
    const cylA = wheelCylinder(a, defA);
    if (cylA) return wheelBoxesCollide(cylA, boxesB);
    const cylB = wheelCylinder(b, defB);
    if (cylB) return wheelBoxesCollide(cylB, boxesA);
  }

  if (!boxesA || !boxesB || !boxesA.length || !boxesB.length) return null;

  const unboxedWheelFallback = () => {
    if (opts.wheelMode === 'aabb') return null;
    const unboxedA = Boolean(defA?.wheel && !(Array.isArray(defA.boxes) && defA.boxes.length));
    const unboxedB = Boolean(defB?.wheel && !(Array.isArray(defB.boxes) && defB.boxes.length));
    if (!unboxedA && !unboxedB) return null;
    let connA = opts.connA;
    let connB = opts.connB;
    try {
      connA = connA || partConnectors(a, defA);
      connB = connB || partConnectors(b, defB);
    } catch {}
    if (connA && connB && partsConnected(a, defA, b, defB, connA, connB)) return null;
    if (unboxedA) {
      const hit = wheelBoxesCollide(wheelCylinder(a, defA), boxesB);
      if (hit) return hit;
    }
    if (unboxedB) {
      const hit = wheelBoxesCollide(wheelCylinder(b, defB), boxesA);
      if (hit) return hit;
    }
    return null;
  };

  // 1. 快速 AABB 粗筛：两组盒的全局并集 AABB 若不相交，绝无穿模可能（无盒轮件交由圆柱代理兜底）
  const uA = unionBox(boxesA);
  const uB = unionBox(boxesB);
  if (uA && uB) {
    if (Math.min(uA.x1, uB.x1) - Math.max(uA.x0, uB.x0) <= 0.04 ||
        Math.min(uA.y1, uB.y1) - Math.max(uA.y0, uB.y0) <= 0.10 ||
        Math.min(uA.z1, uB.z1) - Math.max(uA.z0, uB.z0) <= 0.04) {
      return unboxedWheelFallback();
    }
  }

  // 2. 空间裁剪：若盒数乘积较大，将双方裁剪至对方并集包围盒的交叠区域
  let fA = boxesA;
  let fB = boxesB;
  if (boxesA.length * boxesB.length > 64) {
    fA = boxesA.filter((box) =>
      Math.min(box.x1, uB.x1) - Math.max(box.x0, uB.x0) > 0.04 &&
      Math.min(box.y1, uB.y1) - Math.max(box.y0, uB.y0) > 0.10 &&
      Math.min(box.z1, uB.z1) - Math.max(box.z0, uB.z0) > 0.04
    );
    if (!fA.length) return unboxedWheelFallback();
    const fuA = unionBox(fA);
    fB = boxesB.filter((box) =>
      Math.min(fuA.x1, box.x1) - Math.max(fuA.x0, box.x0) > 0.04 &&
      Math.min(fuA.y1, box.y1) - Math.max(fuA.y0, box.y0) > 0.10 &&
      Math.min(fuA.z1, box.z1) - Math.max(fuA.z0, box.z0) > 0.04
    );
    if (!fB.length) return unboxedWheelFallback();
  }

  // 3. 快速穿模初筛：若裁剪后的盒之间没有任何重叠，则无论是否存在连接器豁免，结果必为 null
  const quickHit = boxesCollide(fA, fB);
  if (!quickHit) return unboxedWheelFallback();

  // 4. 局部连接器豁免包络收集
  const NESTED_CONNECTOR_KINDS = new Set([
    'pin', 'hole', 'axle', 'rim', 'tyre', 'bar', 'clip', 'door', 'doorframe', 'ball', 'socket', 'minifig'
  ]);
  const PIN_LIKE_KINDS = new Set(['pin', 'hole', 'axle']);
  const connectedEnvelopes = [];
  const intersectEnv = (e1, e2) => ({
    x0: Math.max(e1.x0, e2.x0), x1: Math.min(e1.x1, e2.x1),
    y0: Math.max(e1.y0, e2.y0), y1: Math.min(e1.y1, e2.y1),
    z0: Math.max(e1.z0, e2.z0), z1: Math.min(e1.z1, e2.z1),
  });
  const addMatchedEnvelope = (s, dS, r, dR) => {
    if (!NESTED_CONNECTOR_KINDS.has(s.kind) && !NESTED_CONNECTOR_KINDS.has(r.kind)) return;
    const env = intersectEnv(connectorInterfaceEnvelope(s, dS), connectorInterfaceEnvelope(r, dR));
    if (env.x0 > env.x1 || env.y0 > env.y1 || env.z0 > env.z1) return;
    if (PIN_LIKE_KINDS.has(s.kind) || PIN_LIKE_KINDS.has(r.kind)) {
      env._axis = s.axis || r.axis || 'y';
      env._pos = [(s.pos[0] + r.pos[0]) / 2, (s.pos[1] + r.pos[1]) / 2, (s.pos[2] + r.pos[2]) / 2];
      env._pinCoreRadius = 0.25;
    }
    connectedEnvelopes.push(env);
  };
  try {
    const connA = opts.connA || partConnectors(a, defA);
    const connB = opts.connB || partConnectors(b, defB);
    for (const s of connA.studs) for (const r of connB.receptors) {
      if ((s.kind === 'rim' && r.kind === 'tyre' && rimTyreMatches(s, defA, r, defB)) ||
          connectorPairMatches(s, r)) {
        addMatchedEnvelope(s, defA, r, defB);
      }
    }
    for (const s of connB.studs) for (const r of connA.receptors) {
      if ((s.kind === 'rim' && r.kind === 'tyre' && rimTyreMatches(s, defB, r, defA)) ||
          connectorPairMatches(s, r)) {
        addMatchedEnvelope(s, defB, r, defA);
      }
    }
    if (doorHingeMatches(a, defA, b, defB)) {
      connectedEnvelopes.push(connectorInterfaceEnvelope({ kind: 'door', pos: partCenter(a, defA) }, defA));
      connectedEnvelopes.push(connectorInterfaceEnvelope({ kind: 'doorframe', pos: partCenter(b, defB) }, defB));
    }
  } catch {}

  if (connectedEnvelopes.length === 0) {
    return quickHit;
  }

  const boxToAxisMetricDist = (ox0, ox1, oy0, oy1, oz0, oz1, pos, axis) => {
    const dx = Math.max(0, ox0 - pos[0], pos[0] - ox1);
    const dy = Math.max(0, oy0 - pos[1], pos[1] - oy1) * PLATE;
    const dz = Math.max(0, oz0 - pos[2], pos[2] - oz1);
    if (axis === 'x') return Math.hypot(dy, dz);
    if (axis === 'y') return Math.hypot(dx, dz);
    return Math.hypot(dx, dy);
  };

  // 5. 逐盒碰撞检测，过滤连接器包络（仅在裁剪后的 fA 与 fB 上做）
  for (const boxA of fA) {
    for (const boxB of fB) {
      const dx = Math.min(boxA.x1, boxB.x1) - Math.max(boxA.x0, boxB.x0);
      const dy = Math.min(boxA.y1, boxB.y1) - Math.max(boxA.y0, boxB.y0);
      const dz = Math.min(boxA.z1, boxB.z1) - Math.max(boxA.z0, boxB.z0);
      if (dx > 0.04 && dy > 0.10 && dz > 0.04) {
        const ox0 = Math.max(boxA.x0, boxB.x0);
        const ox1 = Math.min(boxA.x1, boxB.x1);
        const oy0 = Math.max(boxA.y0, boxB.y0);
        const oy1 = Math.min(boxA.y1, boxB.y1);
        const oz0 = Math.max(boxA.z0, boxB.z0);
        const oz1 = Math.min(boxA.z1, boxB.z1);

        let enclosed = false;
        for (const env of connectedEnvelopes) {
          if (ox0 >= env.x0 - 0.05 && ox1 <= env.x1 + 0.05 &&
              oy0 >= env.y0 - 0.12 && oy1 <= env.y1 + 0.12 &&
              oz0 >= env.z0 - 0.05 && oz1 <= env.z1 + 0.05) {
            if (env._pinCoreRadius !== undefined &&
                boxToAxisMetricDist(ox0, ox1, oy0, oy1, oz0, oz1, env._pos, env._axis) > env._pinCoreRadius) {
              continue;
            }
            enclosed = true;
            break;
          }
        }
        if (enclosed) continue;
        return [
          Math.floor((ox0 + ox1) / 2),
          Math.floor((oy0 + oy1) / 2),
          Math.floor((oz0 + oz1) / 2),
        ];
      }
    }
  }
  return null;
}

/**
 * 静态斜装姿态下的双件 OBB 穿模检测：
 * 当任一零件属于带有非零 restAngle 的 subassembly / hinge 时，
 * 使用旋转后的米制 OBB 与连接器（绕各自 pivot/axis 旋转 restAngle）做分离轴检测；
 * 双方都不在静态斜装组内（或属于同一斜装组）时退回标准 partsCollide（保持零回归）。
 */
export function restPosePartsCollide(a, defA, boxesA, specA, b, defB, boxesB, specB, opts = {}) {
  const actA = isAngledRestSpec(specA) ? specA : null;
  const actB = isAngledRestSpec(specB) ? specB : null;
  if ((!actA && !actB) || (actA && actB && actA === actB)) {
    return partsCollide(a, defA, boxesA, b, defB, boxesB, opts);
  }
  const obbsA = transformBoxesToObbs(boxesA, actA);
  const obbsB = transformBoxesToObbs(boxesB, actB);
  if (!obbsA.length || !obbsB.length) return null;

  let connected = false;
  try {
    const ca = transformConnectors(opts.connA || partConnectors(a, defA), actA);
    const cb = transformConnectors(opts.connB || partConnectors(b, defB), actB);
    connected = partsConnected(a, defA, b, defB, ca, cb);
  } catch {}

  const spec = actA || actB;
  const pv = spec && Array.isArray(spec.pivot) ? toMetric3(spec.pivot) : null;
  const boxDistToPivot = (box) => {
    if (!pv || !box) return Infinity;
    const cx = Math.max(box.x0, Math.min(box.x1, pv[0]));
    const cy = Math.max(box.y0 * PLATE, Math.min(box.y1 * PLATE, pv[1]));
    const cz = Math.max(box.z0, Math.min(box.z1, pv[2]));
    return Math.hypot(cx - pv[0], cy - pv[1], cz - pv[2]);
  };
  const tol = opts.tol ?? MECH_MOTION_TOL;
  for (let ia = 0; ia < obbsA.length; ia++) {
    for (let ib = 0; ib < obbsB.length; ib++) {
      if (_obbHit(obbsA[ia], obbsB[ib], tol)) {
        if (connected && boxDistToPivot(boxesA[ia]) <= 0.65 && boxDistToPivot(boxesB[ib]) <= 0.65) continue;
        const c = obbsA[ia].c;
        return [Math.floor(c[0]), Math.floor(c[1] / PLATE), Math.floor(c[2])];
      }
    }
  }
  return null;
}

/**
 * 扫描模型中所有静态斜装子组件（subassemblies[].restAngle / mechanisms[].restAngle）与主体或其他子组件的 OBB 穿模。
 * 返回 [{ a, b, subassembly, restAngle, at }]。
 */
export function checkAngledSubassemblyClearance(model, cat, opts = {}) {
  const parts = (model?.parts || []).filter((p) => p && cat.parts?.[p.part]);
  const partToSpec = buildPartToRestMap(model);
  if (!partToSpec.size) return [];
  const boxesMap = new Map();
  const connMap = new Map();
  for (const p of parts) {
    const def = cat.parts[p.part];
    try { boxesMap.set(p.id, partBoxes(p, def)); } catch { boxesMap.set(p.id, []); }
    try { connMap.set(p.id, partConnectors(p, def)); } catch { connMap.set(p.id, { studs: [], receptors: [] }); }
  }
  const hits = [];
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i];
    const specA = partToSpec.get(a.id) || null;
    for (let j = i + 1; j < parts.length; j++) {
      const b = parts[j];
      const specB = partToSpec.get(b.id) || null;
      if (!specA && !specB) continue;
      const hit = restPosePartsCollide(
        a, cat.parts[a.part], boxesMap.get(a.id), specA,
        b, cat.parts[b.part], boxesMap.get(b.id), specB,
        { connA: connMap.get(a.id), connB: connMap.get(b.id), tol: opts.tol },
      );
      if (hit) {
        const s = specA || specB;
        hits.push({ a: a.id, b: b.id, subassembly: s.id ?? null, restAngle: s.restAngle, at: hit });
      }
    }
  }
  return hits;
}
