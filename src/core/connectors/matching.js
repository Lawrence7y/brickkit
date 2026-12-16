/**
 * @fileoverview 零件连接器生成与扣合配对规则（partConnectors / connectorPairMatches / partsConnected / snapPart）。
 */
import { normalizePose, poseForPart, posePartConnectors, STANDING_POSE } from '../part-pose.js';
import { connectorFamilyCompatibility, isKnownHingePart, setConnectorOwner, getConnectorOwner, shaftProfileOf } from './compatibility.js';
import {
  PLATE,
  DIR_TO_VECTOR,
  UPS,
  r6,
  rotatedSize,
  partCenter,
  rotateLocalVec,
  localToWorld,
  localDirToWorld,
  studLevels,
  localCells,
} from '../geom/transforms.js';

// ───────────────────────── 科技轴向接口（销/轴 ↔ 销孔/轴孔）的物理口径 ─────────────────────────
//
// **通行性是双向不对称的**（官方 .dat 实测，几何依据见 docs/phase27-technic-pairs.md §2）：
//   · 圆销孔（peghole，内孔半径 6 LDU）↔ 十字轴（axlehol8，外接半径 6 LDU）：**能穿过**，
//     但只有「绕轴转动 + 沿轴滑动」2 个自由度，不锁死、不传扭——真实装配里这是合法配合；
//   · 十字轴孔（axlehole / axl5hol8 的 ± 形轮廓：臂侧壁 2 LDU、内接圆半径≈3.54 LDU）↔ 圆销（半径 6 LDU）：
//     **插不进去**，只有十字截面能通过（这才是扭矩链接）。
//
// 修复前的口径：`pin` 是万能男头，只要「轴线相同 + 世界坐标点重合」就算扣合。三个实测后果：
//   ① 4265a 轴衬这类只有一个孔口记录的件，孔腔退化成一个点，轴衬就不能沿轴停到别的位置
//      （真实装配里半轴衬可以停在这根轴的任意位置）→ 误拒；
//   ② 销/轴穿过孔之后的**真实插深**完全不参与判定，销尖只贴住孔口平面也算扣合 → 假扣合；
//   ③ 圆销端（3673/4459）能插进十字轴孔（4265a 的 axleHoles）→ 假扣合（± 形孔的内接半径只有≈3.54 LDU）。
//
// 现在的判据（都由零件自身几何与官方 .dat 证据推出）：
//   (a) 男头与女孔同轴（沿用旧规则）；
//   (b) 垂直于轴的横向偏移仍限 0.08 格 / 0.20 片（沿用旧规则，**未放大**）；
//   (c) 轴向真实啮合：同轴孔口记录聚合成孔腔区间 [lo, hi]（3700/3702 的前后两孔口、32017 第 5 孔
//       都是这种），然后
//         · 区间有长度 → 销/轴参考点落在孔腔内，或轴杆完整覆盖孔腔（含 0.06 舍入容差）；
//         · 单孔口记录（区间退化成一个点）→ 轴杆必须到达参考点，且在**孔腔朝的那一侧**
//           （零件本体那一侧，由 partCenter 判定）再覆盖 ≥ 0.25 格；参考点若在零件中面上则两侧都要。
//           这样「销尖只贴住孔口平面」（零插入）不算连上，「轴衬夹在轴端面」这类真实装配仍然通过。
//       轴杆半长取「该件沿轴的自身长度」：裸销/裸轴按整件长度（3705 4L→±2 格、3706 6L→±3 格、
//       3673/4459 2L→±1 格），复合件（砖/梁上长出来的销）按 ≤1 格保守取。单孔口只能证明孔口在哪、
//       不能证明孔深，宁可少放行。
//   (d) 截面族**只对十字轴孔**设闸：已核实的标准圆销端（compatibility.js 的 ROUND_PROFILE_PINS）
//       不得插 axle 轴孔；未核实的件（unknown）保持修复前行为，不统一当圆销、也不新增拒绝面。
//       圆销孔不做截面闸（半径 6 的圆孔对圆销与十字轴都通行）。
//       up/rot 显式给出时不被静默改写（见 snapPart 的姿态求解）；只给裸销/裸轴求解，复合件不替你转。
const BORE_AXIAL_SPAN = Symbol.for('brickkit.boreAxialSpan');       // { axis, lo, hi }（格，沿轴世界坐标）
const SHAFT_HALF_LENGTH = Symbol.for('brickkit.shaftHalfLength');   // 格
const AXIAL_STUD_KINDS = new Set(['pin']);
const AXIAL_BORE_KINDS = new Set(['hole', 'axle']);
const MIN_SHAFT_COVER = 0.25;   // 单孔口参考点两侧各需覆盖的轴杆长度（格）；0.5 格 = 最小的科技件半厚度
const AXIAL_REF_TOL = 0.06;     // 孔腔/参考点的舍入容差（格）

/** 世界坐标点沿指定轴的坐标，统一换算成「格」（y 分量存的是片） */
function axialCoordStuds(pos, axis) {
  if (axis === 'y') return r6(pos[1] * PLATE);
  return pos[axis === 'x' ? 0 : 2];
}

/** 零件沿世界轴的半长（格）：size/h 经 rot/up 的带符号置换映射，不读碰撞盒 */
function halfExtentAlongWorldAxis(def, rot, up, axis) {
  const a = AXIS_COMPONENT[axis];
  if (a === undefined) return null;
  const local = [def?.size?.[0], (def?.h || 0) * PLATE, def?.size?.[1]];
  const unit = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];
  for (let i = 0; i < 3; i++) {
    const v = rotateLocalVec(unit[i][0], unit[i][1], unit[i][2], rot, up);
    if (Math.abs(v[a]) > 0.99) return typeof local[i] === 'number' ? local[i] / 2 : null;
  }
  return null;
}

/** 垂直于轴的横向偏移（格，含 y 片→格换算）；横向容差与旧实现逐位一致 */
function perpendicularOffsetStuds(a, b, axis) {
  const ax = AXIS_COMPONENT[axis];
  if (ax === undefined) return Infinity;
  let worst = 0;
  for (const j of [0, 1, 2]) {
    if (j === ax) continue;
    const delta = a[j] - b[j];
    worst = Math.max(worst, Math.abs(j === 1 ? delta * PLATE : delta));
  }
  return worst;
}

/** 是否「裸销/裸轴」：这件除了销/轴自身没有别的男头（复合件的销长不能按整件长度算） */
function isBareShaft(studs) {
  return studs.length > 0 && studs.length <= 2 && studs.every((s) => s.kind === 'pin');
}

/**
 * 轴杆半长（格）：裸销/裸轴按整件沿轴长度取半（真实轴长，不截断——3706 是 6L，半长必须是 3），
 * 复合件（砖/梁上长出来的销，记录点在零件表面/外端）按 ≤1 格保守取，绝不把整件长度当销长。
 * 例外：目录/覆盖层显式给出 `len`（实测销杆长度，格）时以它为准——80477 的摩擦销只在
 * 正 x 端（约 0.9 格），负 x 端是球头，整件长度会把球头误当销杆。
 */
function shaftHalfLengthFor(p, def, shaft, bare) {
  if (typeof shaft.len === 'number' && Number.isFinite(shaft.len) && shaft.len > 0) {
    return r6(shaft.len / 2);
  }
  const half = halfExtentAlongWorldAxis(def, p.rot || 0, p.up || '+y', shaft.axis);
  if (!(typeof half === 'number' && half > 0)) return 1.0;
  if (bare) return Math.max(0.5, half);
  return Math.min(1, half);
}

/** 同轴同径：kind 与 axis 相同，且垂直于轴的两个分量都在横向容差内 */
function boreCoaxial(a, b) {
  return a.kind === b.kind && a.axis && a.axis === b.axis && perpendicularOffsetStuds(a.pos, b.pos, a.axis) <= 0.08 + 1e-9;
}

/**
 * 给连接器挂上轴向啮合所需的几何属性。**全部用非枚举 Symbol**：
 * JSON / deepEqual / 序列化 / 旧调用方逐字节不变（与 CONNECTOR_OWNER_PART 同一手法）。
 *
 * 孔腔区间 `{ axis, lo, hi, side }`：
 *   · lo/hi 是同轴同径孔口记录聚合出的轴向区间（格）；
 *   · side 只在单孔口（区间退化成点）时有意义：-1/+1 = 零件本体在参考点的那一侧（孔腔朝那一侧伸长），
 *     0 = 参考点就在零件轴向中面上（两侧都有孔腔）。它来自零件自身占地（partCenter），不是猜的。
 *   为什么要 side：4265a 轴衬只记录一个孔口（= 它的一个端面），孔腔从端面向零件内部伸；
 *   只有这个方向能区分「轴衬夹在轴端面」（真）与「销尖只贴住孔口平面」（零插入，假）。
 */
function annotateAxialGeometry(studs, receptors, p, def) {
  const bores = receptors.filter((c) => AXIAL_BORE_KINDS.has(c.kind) && c.axis);
  const groups = [];
  for (const c of bores) {
    let group = groups.find((g) => g.some((m) => boreCoaxial(m, c)));
    if (!group) { group = []; groups.push(group); }
    group.push(c);
  }
  for (const group of groups) {
    const axis = group[0].axis;
    let lo = Infinity, hi = -Infinity;
    for (const c of group) {
      const v = axialCoordStuds(c.pos, axis);
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    // 单孔口参考点在零件轴向中面上 → 两侧都有孔腔；否则孔腔朝向零件本体那一侧。
    // 注意：partCenter 在 up='+y' 时给的是**底面中心**，不是几何中面；这里取零件的几何中心
    // （本地参考点 + 半高），否则 32017 这类「孔心正好在零件中面」的件会被误判成单侧孔腔。
    const geoCenter = localToWorld(p, def, 0, ((def.h || 0) * PLATE) / 2, 0);
    const center = axialCoordStuds(geoCenter, axis);
    const side = Math.abs(center - lo) < 0.15 ? 0 : (center > lo ? 1 : -1);
    const span = { axis, lo: r6(lo), hi: r6(hi), side };
    for (const c of group) {
      Object.defineProperty(c, BORE_AXIAL_SPAN, { value: span, configurable: true, enumerable: false });
    }
  }
  const bare = isBareShaft(studs);
  for (const s of studs) {
    if (!AXIAL_STUD_KINDS.has(s.kind) || !s.axis) continue;
    Object.defineProperty(s, SHAFT_HALF_LENGTH, { value: r6(shaftHalfLengthFor(p, def, s, bare)), configurable: true, enumerable: false });
  }
}

/**
 * 轴向啮合（格单位）：孔腔区间 vs 轴杆区间。
 *   · 区间有长度（贯通孔两个孔口都有记录）→ 参考点落在孔腔内，或轴杆完整覆盖孔腔（含 AXIAL_REF_TOL 舍入容差）；
 *   · 单孔口（区间退化成一个点）→ 轴杆必须达到参考点，且在**孔腔朝的那一侧**（span.side）
 *     再覆盖 ≥ MIN_SHAFT_COVER；side=0（参考点在零件中面上）则两侧都要。
 *     这样「销尖只贴住孔口平面」（零插入）不算连上，而「轴衬夹在轴端面」这类真实装配仍然通过。
 */
function axialEngagementMatches(shaft, bore, axis) {
  const span = bore[BORE_AXIAL_SPAN];
  const half = typeof shaft[SHAFT_HALF_LENGTH] === 'number' ? shaft[SHAFT_HALF_LENGTH] : 1.0;
  const c = axialCoordStuds(shaft.pos, axis);
  const lo = span ? span.lo : axialCoordStuds(bore.pos, axis);
  const hi = span ? span.hi : axialCoordStuds(bore.pos, axis);
  const s0 = c - half, s1 = c + half;
  if (hi - lo <= 1e-6) {
    if (s0 > lo + AXIAL_REF_TOL || s1 < hi - AXIAL_REF_TOL) return false; // 轴杆根本没到孔口
    const plusOk = s1 >= hi + MIN_SHAFT_COVER - 1e-9;
    const minusOk = s0 <= lo - MIN_SHAFT_COVER + 1e-9;
    const side = span ? span.side : 0;
    if (side > 0) return plusOk;
    if (side < 0) return minusOk;
    return plusOk && minusOk;
  }
  if (c >= lo - AXIAL_REF_TOL && c <= hi + AXIAL_REF_TOL) return true;
  return s0 <= lo + AXIAL_REF_TOL && s1 >= hi - AXIAL_REF_TOL;
}

/**
 * 计算零件在世界空间中的全部连接点：
 * - studs: 输出连接点 [{ index, kind: 'top'|'side'|'bar'|'pin'|'rim'|'minifig', pos: [wx, wy_plates, wz], dir, label }]
 * - receptors: 输入插孔 [{ index, kind: 'antistud'|'clip'|'hole'|'axle'|'tyre'|'minifig', pos, dir, i, k }]
 */
// In 48336.dat the bar centre is 2 LDU below the stud plane. The clip6.dat
// primitive used by 63868 has the same datum. Preserve old files' nominal axes.
export function measuredHingeDefinition(id, def) {
  const field = id === '48336' ? 'bars' : ['63868','61252','6019'].includes(id) ? 'clips' : null;
  if (!field || !def[field]?.length) return def;
  return { ...def, [field]: def[field].map(([x, , z, ...rest]) => [x, (8 - 2) / 20, z, ...rest]) };
}

export function partConnectors(p, def) {
  if (p.connectorFrame === 'ldraw') def = measuredHingeDefinition(p.part, def);
  const [sx, sz] = def.size, hx = sx / 2, hz = sz / 2, H = def.h * PLATE;
  const rot = p.rot || 0, up = p.up || '+y';
  const studs = [], receptors = [];

  // 1. 顶面凸点 (Top Studs) —— 支持多高度凸点：studCells/centerStuds 第三位 ly（片，底面起算）可为内腔/分层凸点；
  //    无 ly 的旧条目一律按顶面 H 处理（原路径，validate 结果不变）。
  const topDir = localDirToWorld(0, 1, 0, rot, up);
  const levels = studLevels(def);
  const studYs = (key) => {
    const arr = levels.get(key);
    return arr ? arr.map((ly) => ly * PLATE) : [H];
  };
  if (!def.tile && !def.noTopStuds && def.studs !== 0) {
    if (def.centerStuds) {
      def.centerStuds.forEach(([cx, cz], idx) => {
        for (const y of studYs(`c${cx},${cz}`)) {
          studs.push({ index: studs.length, kind: 'top', pos: localToWorld(p, def, cx, y, cz), dir: topDir, label: `center-${idx}`, ly: r6(y / PLATE) });
        }
      });
    } else if ((def.kind === 'cone' || def.kind === 'dish') && !Array.isArray(def.studCells)) {
      studs.push({ index: studs.length, kind: 'top', pos: localToWorld(p, def, 0, H, 0), dir: topDir, label: 'top-0', ly: r6(H / PLATE) });
    } else {
      for (const c of localCells(def)) if (c.stud) {
        for (const y of studYs(`${c.i},${c.k}`)) {
          studs.push({ index: studs.length, kind: 'top', pos: localToWorld(p, def, c.lx, y, c.lz), dir: topDir, label: `top-${c.i},${c.k}`, ly: r6(y / PLATE) });
        }
      }
    }
  }

  // 2. SNOT 侧面凸点 & 支架侧面凸点/插孔（ext/auto 条目带显式 sideStuds 字段时以实测为准，走 2b）
  if ((def.kind === 'snot' || def.kind === 'bracket') && !Array.isArray(def.sideStuds)) {
    const zMax = def.kind === 'bracket' ? hz + 0.2 : (def.recessed ? hz - 0.2 : hz);
    const rows = def.sideRows || (def.h >= 5 ? [1.25, 3.75] : [1.75]);
    const faces = def.sideFaces || ['+z'];
    for (const face of faces) {
      if (face === '+z' || face === '-z') {
        const fz = face === '+z' ? zMax : -hz;
        const dir = localDirToWorld(0, 0, face === '+z' ? 1 : -1, rot, up);
        for (const r of rows) for (let i = 0; i < sx; i++) {
          const pos = localToWorld(p, def, i - hx + 0.5, r * PLATE, fz);
          studs.push({ index: studs.length, kind: 'side', pos, dir, label: `side(${face})-${i}@${r}` });
        }
      } else {
        const fx = face === '+x' ? hx : -hx;
        const dir = localDirToWorld(face === '+x' ? 1 : -1, 0, 0, rot, up);
        for (const r of rows) for (let k = 0; k < sz; k++) {
          studs.push({ index: studs.length, kind: 'side', pos: localToWorld(p, def, fx, r * PLATE, k - hz + 0.5), dir, label: `side(${face})-${k}@${r}` });
        }
      }
    }
  }

  // 2b. ext/auto 条目官方 .dat 实测连接字段（P1 连接语义自动提取；精选目录无这些字段，走原路径不受影响）
  //     条目格式：sideStuds/bars/pins/clips/holes/axleHoles = [[lx, ly, lz, 朝向或轴向], ...]
  //     lx/lz 为本地格坐标（中心原点），ly 同为格单位（1 格 = 2.5 片）；侧凸点/夹口存 '+x'…朝向，杆/销/孔存 'x'|'y'|'z' 轴向
  const axisOf = (d) => d.slice(1);
  const LOCAL_DIR = { '+x': [1, 0, 0], '-x': [-1, 0, 0], '+y': [0, 1, 0], '-y': [0, -1, 0], '+z': [0, 0, 1], '-z': [0, 0, -1] };
  const LOCAL_AXIS = { x: [1, 0, 0], y: [0, 1, 0], z: [0, 0, 1] };

  // 实测数组（sideStuds/bars/pins/clips/holes/axleHoles）来自扩展目录的局部坐标系，
  // 而 localToWorld 会再按零件的 up/rot 做一次轴映射。两者叠加时，**只补偿 size 约定差异**：
  // 精选目录若把 size 的 x/z 互换（*Frame='rotated'），实测坐标要绕竖直轴转 90° 才对应同一物理面。
  // 'mismatch' 表示两套目录对外形本身有分歧，坐标没有可信基准 —— 一律不生成，
  // 宁可报「装不上」，也不生成一个位置错误的接口让下游误以为可扣。
  //
  // 旋转方向由 60478「端头把柄」校核：ext 把柄在 x=1.5（size=[2,1] 端头外侧），
  // 精选 size=[1,2] 的端头在 z 方向，故 (x,z) → (-z,x) 使 x=1.5 落到 z=1.5。
  const FRAME_KEYS = ['sideStudsFrame', 'barsFrame', 'pinsFrame', 'clipsFrame', 'holesFrame', 'axleHolesFrame', 'ballsFrame', 'socketsFrame'];
  const connRotated = FRAME_KEYS.some((k) => def[k] === 'rotated');
  // 逐字段可信度：'mismatch' 只否定**那个字段**来自扩展目录的实测坐标，不能连坐整件。
  //
  // 反例 4081b：精选 size [1,1]、扩展 [1,2] → 合并时只给 sideStudsFrame 打了 'mismatch'
  // （扩展的 2 个侧凸点确实没可信基准，丢掉是对的）。但旧实现把它算成整件的 connUntrusted，
  // 于是精选目录**自己手写的** clips（[[0,0.4,1,"+z"]]，与扩展目录无关）也被一起挡掉，
  // 引擎输出 0 个夹口 —— 一个字段的坐标系分歧，吞掉了另一个字段的确定数据。
  //
  // 现在的口径：字段的 *Frame 是 'mismatch' 才跳过该字段；没有 *Frame 标记的字段
  // （即精选目录自有数据）照常生成。
  const fieldTrusted = (f) => def[f + 'Frame'] !== 'mismatch';
  const L = (x, y, z) => (connRotated ? [-z, y, x] : [x, y, z]);
  const LV = (v) => (connRotated ? [-v[2], v[1], v[0]] : v);
  const LA = (ax) => (connRotated ? ({ x: 'z', z: 'x' })[ax] || ax : ax);

  if (Array.isArray(def.sideStuds) && fieldTrusted('sideStuds')) {
    for (const [lx0, ly, lz0, face] of def.sideStuds) {
      const [lx, , lz] = L(lx0, ly, lz0);
      const v = LV(LOCAL_DIR[face] || LOCAL_DIR['+z']);
      studs.push({ index: studs.length, kind: 'side', pos: localToWorld(p, def, lx, ly, lz), dir: localDirToWorld(v[0], v[1], v[2], rot, up), label: `extside@${lx},${ly},${lz}` });
    }
  }
  if (Array.isArray(def.bars) && fieldTrusted('bars')) {
    for (const [lx0, ly, lz0, ax0, span] of def.bars) {
      const [lx, , lz] = L(lx0, ly, lz0);
      const a = LOCAL_AXIS[LA(ax0)] || LOCAL_AXIS.x;
      const axis = axisOf(localDirToWorld(a[0], a[1], a[2], rot, up));
      const s = { index: studs.length, kind: 'bar', pos: localToWorld(p, def, lx, ly, lz), dir: localDirToWorld(a[0], a[1], a[2], rot, up), axis, label: `extbar@${lx},${ly},${lz}` };
      if (typeof span === 'number') s.span = span;
      studs.push(s);
    }
  }
  if (Array.isArray(def.pins) && fieldTrusted('pins')) {
    for (const entry of def.pins) {
      const [lx0, ly, lz0, ax0, len0, span0] = Array.isArray(entry)
        ? entry
        : [entry.x ?? 0, entry.y ?? 0, entry.z ?? 0, entry.axis ?? 'x', entry.len, entry.span];
      const [lx, , lz] = L(lx0, ly, lz0);
      const a = LOCAL_AXIS[LA(ax0)] || LOCAL_AXIS.x;
      const axis = axisOf(localDirToWorld(a[0], a[1], a[2], rot, up));
      const s = { index: studs.length, kind: 'pin', pos: localToWorld(p, def, lx, ly, lz), dir: localDirToWorld(a[0], a[1], a[2], rot, up), axis, label: `extpin@${lx},${ly},${lz}` };
      if (typeof len0 === 'number') s.len = len0;
      if (typeof span0 === 'number') s.span = span0;
      studs.push(s);
    }
  }
  if (Array.isArray(def.balls) && fieldTrusted('balls')) {
    for (const [lx0, ly0, lz0, face] of def.balls) {
      const [lx, , lz] = L(lx0, ly0, lz0);
      const ly = typeof ly0 === 'number' ? ly0 * PLATE : H / 2;
      const v = LV(LOCAL_DIR[face] || LOCAL_DIR['+z']);
      studs.push({ index: studs.length, kind: 'ball', pos: localToWorld(p, def, lx, ly, lz), dir: localDirToWorld(v[0], v[1], v[2], rot, up), label: `ball@${lx},${ly0},${lz}` });
    }
  }

  // 3. 把柄 (Bars) —— 包含圆杆轴向 axis ('x'|'y'|'z')（axisOf 已在 2b 声明）
  //
  //   实测优先：条目若已从官方 .dat 提取出 bars 数组（第 5 步会逐个生成），这里就不按 kind
  //   再合成一遍。否则两套把柄会被**叠加**：48336 实测 2 根 + 合成 2 根 = 4 根，多出来的那两根
  //   位置是猜的，却会被当成真实接口参与扣合——「能看图、装不上」的典型来源。
  //
  //   坐标系不可信（`*Frame='mismatch'`，见 mergeCatalogParts 的 connCoordFrameOk）时，
  //   实测 bars 已被**主动丢弃**；此时绝不能退回按 kind 合成 —— 那等于用"猜的把柄"
  //   替换"知道位置但坐标系不对的把柄"，比不生成更糟（外观像能装、一装就错）。
  //   所以：mismatch 时明确跳过合成，宁可这件报"装不上"。
  const hasMeasuredBars = Array.isArray(def.bars) && def.bars.length > 0;
  if (def.kind === 'barplate' && !hasMeasuredBars && fieldTrusted('bars')) {
    const dir = localDirToWorld(0, 0, 1, rot, up);
    const axis = axisOf(localDirToWorld(1, 0, 0, rot, up));
    for (let i = 0; i < sx; i++) {
      studs.push({ index: studs.length, kind: 'bar', pos: localToWorld(p, def, i - hx + 0.5, H / 2, hz + 0.22), dir, axis, label: `bar-${i}` });
      if (def.bothEnds) {
        const dirBack = localDirToWorld(0, 0, -1, rot, up);
        studs.push({ index: studs.length, kind: 'bar', pos: localToWorld(p, def, i - hx + 0.5, H / 2, -hz - 0.22), dir: dirBack, axis, label: `bar-back-${i}` });
      }
    }
  } else if (def.kind === 'bar') {
    const axis = axisOf(topDir);
    for (let y = 0.5; y < def.h; y += 1) {
      studs.push({ index: studs.length, kind: 'bar', pos: localToWorld(p, def, 0, y * PLATE, 0), dir: topDir, axis, span: 0.5, label: `bar@${y}` });
    }
  }

  // 4. 底面反凸点 / 底孔 (Bottom Anti-studs) —— 支持第三位 ly（片，底面起算）表示内缩/抬高底孔（如挡泥板 50745、底盘 28324 前后桥）
  // ext/auto 条目带 antistudCells（官方 .dat 实测底孔格位）时按实测判定——空数组即底面无反孔
  // （科技梁/轴/轴衬等底面是实心的，禁用默认满格虚假受体）；无该字段（精选目录/常规砖板）走原满格路径。
  // antistudSource:'assumed' 是第三种口径（generator B 保守恢复）：官方 .dat 用 box 边沿建模底腔、
  // 不逐格建反孔图元，物理底孔确实存在（挡泥板 50745、异形砖 3937 等），按砖族默认满格处理。
  const antiLevels = new Map();
  if (Array.isArray(def.antistudCells)) {
    for (const [i, k, ly] of def.antistudCells) {
      const key = `${i},${k}`;
      const y = typeof ly === 'number' ? ly : 0;
      const arr = antiLevels.get(key);
      if (!arr) antiLevels.set(key, [y]);
      else if (!arr.includes(y)) arr.push(y);
    }
  }
  const antiCells = Array.isArray(def.antistudCells) ? antiLevels : null;
  const antiAssumed = def.antistudSource === 'assumed' && !Array.isArray(def.antistudCells);
  const poseIdForAnti = normalizePose(p.pose);
  const hasPoseSockets = poseIdForAnti !== STANDING_POSE && Array.isArray(def.minifig?.poseSockets?.[poseIdForAnti]);
  if (!hasPoseSockets) {
    for (const c of localCells(def)) {
      if (def.kind === 'islope' && !antiCells && c.k > 0) continue;
      if (antiCells && !antiAssumed) {
        const ys = antiCells.get(`${c.i},${c.k}`);
        if (!ys) continue;
        for (const ly of ys) {
          receptors.push({ index: receptors.length, kind: 'antistud', pos: localToWorld(p, def, c.lx, ly * PLATE, c.lz), dir: topDir, i: c.i, k: c.k, ly });
        }
        continue;
      }
      receptors.push({ index: receptors.length, kind: 'antistud', pos: localToWorld(p, def, c.lx, 0, c.lz), dir: topDir, i: c.i, k: c.k, ly: 0 });
    }
  }
  if (!hasPoseSockets && (!antiCells || antiAssumed) && sx >= 2 && sz >= 2 && def.kind !== 'corner' && def.kind !== 'wedge' && def.kind !== 'arch' && def.kind !== 'islope' && !Array.isArray(def.boxes)) {
    receptors.push({ index: receptors.length, kind: 'antistud', pos: localToWorld(p, def, 0, 0, 0), dir: topDir, i: -1, k: -1 });
  } else if (!hasPoseSockets && antiCells && def.antistudCenter) {
    receptors.push({ index: receptors.length, kind: 'antistud', pos: localToWorld(p, def, 0, 0, 0), dir: topDir, i: -1, k: -1 });
  }

  // 5. 夹子 (Clips) —— 包含夹口圆柱轴向 axis ('x'|'y'|'z')
  if (def.kind === 'clip' && !Array.isArray(def.clips)) {
    const clipDir = localDirToWorld(0, 0, 1, rot, up);
    const axis = axisOf(localDirToWorld(1, 0, 0, rot, up));
    const clipXs = !def.singleClip && sx >= 2 ? [-0.5, 0.5] : [0];
    for (const cx of clipXs) {
      receptors.push({ index: receptors.length, kind: 'clip', pos: localToWorld(p, def, cx, H / 2, hz + 0.22), dir: clipDir, axis, i: 0, k: 0 });
    }
  }

  // 5b. ext/auto 条目实测夹口（clip 族图元）与销孔/轴孔受体（P1：对齐精选 clip 范式的新受体类型）
  //     坐标换算（L/LV/LA、connRotated、逐字段 fieldTrusted）已在第 2b 段按同一份 *Frame 判据定义。
  if (Array.isArray(def.clips) && fieldTrusted('clips')) {
    for (const [lx0, ly, lz0, face, explicitAxis] of def.clips) {
      const [lx, , lz] = L(lx0, ly, lz0);
      const v = LV(LOCAL_DIR[face] || LOCAL_DIR['+z']);
      const aRaw = explicitAxis ? (LOCAL_AXIS[explicitAxis] || LOCAL_AXIS.x) : ((face === '+x' || face === '-x') ? LOCAL_AXIS.z : LOCAL_AXIS.x);
      const a = connRotated ? (explicitAxis ? LOCAL_AXIS[LA(explicitAxis)] : LOCAL_AXIS[LA(face === '+x' || face === '-x' ? 'z' : 'x')]) : aRaw;
      receptors.push({ index: receptors.length, kind: 'clip', pos: localToWorld(p, def, lx, ly, lz), dir: localDirToWorld(v[0], v[1], v[2], rot, up), axis: axisOf(localDirToWorld(a[0], a[1], a[2], rot, up)), i: 0, k: 0 });
    }
  }
  // holes / axleHoles 两种语义并存（见 mergeCatalogParts 的注释）：
  //   · 数组  = 实测到的每个孔口坐标与轴向外法线（官方 .dat 提取），逐个建受体；
  //   · 数字  = 精选目录里「这件有几个孔」（如 3700 holes: 1），只是数量声明。
  //     数量声明不足以定位，故不凭它编造坐标；若同条目带 *Measured，则用实测坐标。
  const holeList = Array.isArray(def.holes) ? def.holes : (Array.isArray(def.holesMeasured) ? def.holesMeasured : null);
  if (holeList && fieldTrusted('holes')) {
    for (const entry of holeList) {
      const [lx0, ly, lz0, ax0, depth0, span0] = Array.isArray(entry)
        ? entry
        : [entry.pos?.[0] ?? entry.x ?? 0, entry.pos?.[1] ?? entry.y ?? 0, entry.pos?.[2] ?? entry.z ?? 0, entry.axis ?? 'z', entry.depth, entry.span];
      const [lx, , lz] = L(lx0, ly, lz0);
      const a = LOCAL_AXIS[LA(ax0)] || LOCAL_AXIS.z;
      const axis = axisOf(localDirToWorld(a[0], a[1], a[2], rot, up));
      const r = { index: receptors.length, kind: 'hole', pos: localToWorld(p, def, lx, ly, lz), dir: localDirToWorld(a[0], a[1], a[2], rot, up), axis, i: 0, k: 0 };
      if (typeof depth0 === 'number') r.depth = depth0;
      if (typeof span0 === 'number') r.span = span0;
      receptors.push(r);
    }
  }
  const axleHoleList = Array.isArray(def.axleHoles) ? def.axleHoles : (Array.isArray(def.axleHolesMeasured) ? def.axleHolesMeasured : null);
  if (axleHoleList && fieldTrusted('axleHoles')) {
    for (const entry of axleHoleList) {
      const [lx0, ly, lz0, ax0, depth0, span0] = Array.isArray(entry)
        ? entry
        : [entry.pos?.[0] ?? entry.x ?? 0, entry.pos?.[1] ?? entry.y ?? 0, entry.pos?.[2] ?? entry.z ?? 0, entry.axis ?? 'z', entry.depth, entry.span];
      const [lx, , lz] = L(lx0, ly, lz0);
      const a = LOCAL_AXIS[LA(ax0)] || LOCAL_AXIS.z;
      const axis = axisOf(localDirToWorld(a[0], a[1], a[2], rot, up));
      const r = { index: receptors.length, kind: 'axle', pos: localToWorld(p, def, lx, ly, lz), dir: localDirToWorld(a[0], a[1], a[2], rot, up), axis, i: 0, k: 0 };
      if (typeof depth0 === 'number') r.depth = depth0;
      if (typeof span0 === 'number') r.span = span0;
      receptors.push(r);
    }
  }
  if (Array.isArray(def.sockets) && fieldTrusted('sockets')) {
    for (const [lx0, ly0, lz0, face] of def.sockets) {
      const [lx, , lz] = L(lx0, ly0, lz0);
      const ly = typeof ly0 === 'number' ? ly0 * PLATE : H / 2;
      const v = LV(LOCAL_DIR[face] || LOCAL_DIR['+z']);
      receptors.push({ index: receptors.length, kind: 'socket', pos: localToWorld(p, def, lx, ly, lz), dir: localDirToWorld(v[0], v[1], v[2], rot, up), label: `socket@${lx},${ly0},${lz}`, i: 0, k: 0 });
    }
  }

  // 5c. 车轮语义（生成器实测轮径/轮孔）：rim（轮毂）输出轮辋凸缘，tyre（轮胎）输出胎孔受体。
  //     两者轴向同心 + 半径匹配才构成 tyre↔rim 连接（见 partsConnected）；径向尺寸单位 = 格。
  if (def.wheel && (def.wheel.role === 'rim' || def.wheel.role === 'tyre')) {
    const ax = def.wheel.axis || 'z';
    const a = LOCAL_AXIS[ax] || LOCAL_AXIS.z;
    // 轮心高度取生成器实测的 cy（片）；旧条目无 cy 时退回 h/2（半高）
    const cy = typeof def.wheel.cy === 'number' ? def.wheel.cy : def.h / 2;
    const pos = localToWorld(p, def, 0, cy * PLATE, 0);
    const dir = localDirToWorld(a[0], a[1], a[2], rot, up);
    const entry = { index: 0, kind: def.wheel.role, role: def.wheel.role, pos, dir, axis: axisOf(dir), outer: def.wheel.outer, bore: def.wheel.bore, i: 0, k: 0 };
    if (def.wheel.role === 'rim') { entry.index = studs.length; studs.push(entry); }
    else { entry.index = receptors.length; receptors.push(entry); }
  }

  // 5d. 人仔标准接口（LEGO 人仔系统：腿↔胯↔躯干↔头↔帽）：
  //     minifig.pegs = [[lx, ly, lz]] 竖直插柱；minifig.sockets = [[lx, ly, lz]] 底部插孔。
  //     配对规则：peg↔socket 同轴上下对接；头部顶凸点（kind top）也可插进 socket（stud↔antistud 的人仔变体）。
  if (def.minifig) {
    const mk = (list, kind) => {
      for (const [lx, ly, lz] of list || []) {
        // 目录里 minifig.pegs/sockets 的 ly 单位是「片」（与 studCells 的 ly 同口径），localToWorld 要格 → ×PLATE
        const entry = { index: kind === 'peg' ? studs.length : receptors.length, kind: 'minifig', role: kind,
          pos: localToWorld(p, def, lx, ly * PLATE, lz), dir: topDir, axis: 'y', i: 0, k: 0 };
        if (kind === 'peg') studs.push(entry); else receptors.push(entry);
      }
    };
    mk(def.minifig.pegs, 'peg');
    mk(def.minifig.sockets, 'socket');
    if (hasPoseSockets) {
      mk(def.minifig.poseSockets[poseIdForAnti], 'socket');
    }
  }

  // 实例级姿态（pose）：与 partBoxes 同一条「姿态前置」——站姿恒等（下方返回原样）。
  // 姿势连接器必须和显示网格 / 碰撞盒共用 jointTransform；posePartConnectors 需要
  // 世界↔本地↔LDU-L 的坐标回调（由 core 自有原语组合，part-pose.js 保持零依赖）。
  // 当前 POSES 的 joint members.connectors 均为空（髋榫长在不转的胯件 3815 上），
  // posePartConnectors 在 anyTagged=false 时直接返回逐字段不变的原连接器——这是正确的
  // 物理结论，不是漏做。下面回调为「将来给臂/手登记 label 前缀」预置且数学正确。
  {
    const poseId = normalizePose(p.pose);
    if (poseId !== STANDING_POSE) {
      poseForPart(p.part, poseId);   // 与 partBoxes 同款严格前置（未知/用错件抛错）
      const c = partCenter(p, def);
      const rot = p.rot || 0, up = p.up || '+y';
      const top = (def.ldrawOrigin?.[1] ?? def.h) * 8;   // LDU-L 顶面高度
      // rotateLocalVec 是正交（带符号置换）矩阵：列 = 基向量像，逆 = 转置。
      const eX = rotateLocalVec(1, 0, 0, rot, up);
      const eY = rotateLocalVec(0, 1, 0, rot, up);
      const eZ = rotateLocalVec(0, 0, 1, rot, up);
      const worldToLocal = (pos) => {
        // pos=[wx格, wy片, wz格]；先减中心并把 y 片→格，得 M·l 中的 d（全格）。
        const d = [pos[0] - c[0], (pos[1] - c[1]) * PLATE, pos[2] - c[2]];
        return [eX[0] * d[0] + eY[0] * d[1] + eZ[0] * d[2],
                eX[1] * d[0] + eY[1] * d[1] + eZ[1] * d[2],
                eX[2] * d[0] + eY[2] * d[1] + eZ[2] * d[2]];
      };
      const localToW = (l) => localToWorld(p, def, l[0], l[1], l[2]);
      const toLdu = (l) => [l[0] * 20, top - l[1] * 20, -l[2] * 20];
      const fromLdu = (q) => [q[0] / 20, (top - q[1]) / 20, -q[2] / 20];
      const posed = posePartConnectors(studs, receptors, poseId, p.part,
        { worldToLocal, localToWorld: localToW, toLdu, fromLdu });
      // rotatedDirs：dir 由 applyM 后的本地方向向量经 localDirToWorld 重算（当前为空）。
      for (const rd of posed.rotatedDirs) {
        const entry = rd.kind === 'stud' ? posed.studs[rd.idx] : posed.receptors[rd.idx];
        entry.dir = localDirToWorld(rd.localDir[0], rd.localDir[1], rd.localDir[2], rot, up);
        entry.axis = entry.dir.endsWith('y') ? 'y' : entry.dir.endsWith('z') ? 'z' : 'x';
      }
      for (const c of [...posed.studs, ...posed.receptors]) setConnectorOwner(c, p.part);
      // 姿态后的连接器已整体变换到世界位，孔腔/轴杆长度按同一份几何重算
      annotateAxialGeometry(posed.studs, posed.receptors, p, def);
      return { studs: posed.studs, receptors: posed.receptors };
    }
  }

  // 孔腔区间 / 轴杆半长（轴向啮合判据用；非枚举 Symbol，公开记录形状不变）
  annotateAxialGeometry(studs, receptors, p, def);

  // Keep owner identity outside the public connector record shape.
  for (const c of [...studs, ...receptors]) setConnectorOwner(c, p.part);
  return { studs, receptors };
}

/**
 * 单个「公头 ↔ 受体」是否构成真实扣合。
 *
 * 这是**唯一**的配对规则实现：`partsConnected`（整件连通性）与机关运动豁免
 * （`mech-axle-pairs`）都必须用它。历史上两条路径各写一套判据——豁免那边的距离阈值
 * 比这里宽 6 倍、也不检查类型配对与受体轴向，于是「没真正扣上」的零件对也可能被豁免，
 * 那处真实碰撞就被整个放过了。
 *
 * 判据要点：
 *   - 类型必须配对（bar↔clip、pin↔hole、pin↔axle、top↔antistud…），不是「都属于轴类」就算；
 *   - 轴类连接还要求轴**同向**（`sameAxis`：任何一侧没有轴信息时视为不冲突）；
 *   - 位置容差：水平 0.08 格、竖直 0.20 片（= 0.08 格）。轴向（插入方向）**不再**要求点重合：
 *     孔腔区间与轴杆区间的真实啮合由 `axialEngagementMatches` 判（见文件头的三条判据）；
 *   - 十字轴（`shaftProfileOf === 'cross'`，官方 .dat 核实的 3705/3706）只能插轴孔（axle），
 *     插不进圆销孔（hole）；圆销两种孔都能插（摩擦配合），这是真实的科技接口差异。
 */
/**
 * 把柄↔夹口：夹口可以夹在**杆段上任意位置**，所以沿杆轴方向不是「点对点重合」而是「落在跨度内」。
 *
 * 旧实现只比点距（±0.08），于是 1×2 把柄板（48336）那根 1.4 格长的杆被提取成两端支撑环两个点，
 * 居中夹板（60470/63878 类）永远夹不上——机甲 11 项白名单错误就是这么来的。
 * 现在 bars 条目第 5 位带上沿轴半长，这里按「垂直方向 0.08/0.20 容差 + 沿轴落在 [pos±span] 内」判定；
 * span 缺省为 0，退化成旧的点判据，不改变任何未声明跨度的零件。
 */
export function barClipMatches(bar, clip) {
  if (bar.kind !== 'bar' || clip.kind !== 'clip') return false;
  if (!bar.axis || !clip.axis || bar.axis !== clip.axis) return false;
  const i = AXIS_COMPONENT[bar.axis];
  if (i === undefined) return false;
  const metricScale = (idx) => (idx === 1 ? PLATE : 1);
  for (const j of [0, 1, 2]) {
    if (j === i) continue;
    if (Math.abs(bar.pos[j] - clip.pos[j]) * metricScale(j) > 0.08 + 1e-9) return false;
  }
  const half = typeof bar.span === 'number' ? bar.span : 0;
  if (Math.abs(bar.pos[i] - clip.pos[i]) * metricScale(i) > half + 0.08 + 1e-9) return false;

  // F03: 检查 clip 开口朝向阻挡 (clip.dir)
  if (clip.dir) {
    const dirVec = DIR_TO_VECTOR[clip.dir];
    if (dirVec) {
      const rel = [bar.pos[0] - clip.pos[0], (bar.pos[1] - clip.pos[1]) * PLATE, bar.pos[2] - clip.pos[2]];
      const dot = rel[0] * dirVec[0] + rel[1] * dirVec[1] + rel[2] * dirVec[2];
      // 若杆落在夹子后方背面 (超出正常配合容差 dot < -0.15)，开口背对杆，无法扣入
      if (dot < -0.15) return false;
    }
  }

  return true;
}

export function connectorPairMatches(s, r) {
  const close = (p1, p2) => Math.abs(p1[0] - p2[0]) <= 0.08 && Math.abs(p1[1] - p2[1]) <= 0.20 && Math.abs(p1[2] - p2[2]) <= 0.08;
  const mechSameAxis = (a, b) => Boolean(a.axis && b.axis && a.axis === b.axis);
  if (s.kind === 'ball' && r.kind === 'socket') return close(s.pos, r.pos);
  if (s.kind === 'bar' && r.kind === 'clip') {
    const family = connectorFamilyCompatibility({ partNo: getConnectorOwner(s) || s.partNo }, { partNo: getConnectorOwner(r) || r.partNo });
    if (family.state === 'incompatible') return false;
    // A known locking interface must not be counted as a completed join to an unclassified jaw.
    // The caller's strict hinge audit can then retain the unresolved pair as a warning.
    if (family.state === 'unknown' && (isKnownHingePart(getConnectorOwner(s) || s.partNo) || isKnownHingePart(getConnectorOwner(r) || r.partNo))) return false;
    return barClipMatches(s, r);
  }

  // F03: 销深入深度 vs 腔体容纳深度校验（现用于「轴向真实啮合」，不是点重合）
  if (s.kind === 'pin' && (r.kind === 'hole' || r.kind === 'axle')) {
    if (!mechSameAxis(s, r)) return false;
    // 截面族闸门**只对十字轴孔（axle）**：已核实的标准圆销端（3673/4459 等，销杆半径 6 LDU）
    // 让不过 ± 形十字孔（内接圆半径≈3.54 LDU、臂侧壁 2 LDU）。圆销孔（hole）不做闸门：半径 6 的圆孔对
    // 圆销与十字轴都通行（十字轴穿过时只有转动+滑动，不传扭，但仍是合法装配）。
    // 未核实的件（unknown）不统一当圆销——保持修复前行为，见 compatibility.js 的说明。
    if (r.kind === 'axle' && shaftProfileOf(getConnectorOwner(s) || s.partNo) === 'round') return false;
    // 横向错位：与旧口径逐位一致（水平 0.08 格 / 竖直 0.20 片 = 0.08 格），未放大
    if (perpendicularOffsetStuds(s.pos, r.pos, s.axis) > 0.08 + 1e-9) return false;
    // 轴向啮合：孔腔区间 vs 轴杆区间（单点孔口、贯通孔腔两种口径）
    if (!axialEngagementMatches(s, r, s.axis)) return false;
    // 显式声明了销长与孔深时仍守「销长不得穿出盲孔底」；两个字段都显式给才生效，
    // 避免旧实现的默认值 1.0 把长轴/长销误判
    if (typeof s.len === 'number' && typeof r.depth === 'number' && s.len > r.depth + 0.05) {
      return false; // 销过长，穿透实心孔底
    }
    return true;
  }

  if (s.kind === 'minifig' && r.kind === 'minifig') return s.role === 'peg' && r.role === 'socket' && close(s.pos, r.pos);
  if (s.kind === 'top' && r.kind === 'minifig') return r.role === 'socket' && s.dir === r.dir && close(s.pos, r.pos);
  if (s.kind === 'top' && r.kind === 'antistud') return s.dir === r.dir && close(s.pos, r.pos);
  const PLAIN_STUD_KINDS = new Set(['top', 'side']);
  if (PLAIN_STUD_KINDS.has(s.kind) && r.kind === 'antistud') return s.dir === r.dir && close(s.pos, r.pos);
  return false;
}

/**
 * 两件之间的「平动锁死」离合器统计（**唯一实现**；validate 的 studPairCount 与
 * assembly 审计的 _studPairs 都从这里取数，保证同口径）。
 *
 * 物理口径（2026-11-08 人仔审计修正，证据与标定见 docs/minifig-audit-fix.md）：
 *   「抗弯扣合」的本质是**平动锁死的紧配合离合器**——凸点↔底孔（antistud）之外，
 *   人仔榫↔榫眼（minifig peg↔socket）同样是三轴平动全锁死的圆柱紧配合（仅保留绕柱轴
 *   的自转，而绕**竖直**轴的自转不产生重力矩，与悬臂/脱落的受力无关）。因此：
 *   · antistudPairs —— 旧口径：`(top|side 凸点 × antistud)` 配对数（adj/rigid 判定沿用）；
 *   · lockingClutches —— **每颗出向凸点实例去重**后「该凸点至少被一个锁死受体接住」的数量。
 *     锁死受体 = antistud，或 minifig socket（含 head 顶凸点插帽 socket 的 top↔minifig 变体）。
 *     bar↔clip（可滑）、pin↔hole（可转可滑）、ball↔socket（可转）照旧**不算**。
 *   为什么要去重：head↔hat 的同一颗顶凸点会同时匹配 antistud 与 minifig socket 两个受体条目，
 *   那是**同一处**物理紧配合，按 2 处计会虚增抗弯能力。
 */
export function lockingClutchStats(ca, cb) {
  const isStud = (c) => c.kind === 'top' || c.kind === 'side';
  let antistudPairs = 0;
  const oneWay = (studs, receptors) => {
    let clutches = 0;
    for (const s of studs || []) {
      let locked = false;
      for (const r of receptors || []) {
        if (!connectorPairMatches(s, r)) continue;
        if (isStud(s) && r.kind === 'antistud') { antistudPairs++; locked = true; }
        else if (r.kind === 'minifig' && r.role === 'socket' && (isStud(s) || (s.kind === 'minifig' && s.role === 'peg'))) locked = true;
      }
      if (locked) clutches++;
    }
    return clutches;
  };
  const lockingClutches = oneWay(ca?.studs, cb?.receptors) + oneWay(cb?.studs, ca?.receptors);
  return { antistudPairs, lockingClutches };
}

/** 轴名 → 分量下标 */
export const AXIS_COMPONENT = { x: 0, y: 1, z: 2 };

/** 零件沿指定轴的半跨度（格）：size 为 [x, z]；y 轴按片高换算。缺数据返回 null（不施加约束）。 */
export function halfSpanAlong(def, axis) {
  const i = AXIS_COMPONENT[axis];
  if (i === undefined || !def) return null;
  if (i === 1) return typeof def.h === 'number' && def.h > 0 ? (def.h * PLATE) / 2 : null;
  const v = Array.isArray(def.size) ? def.size[i === 0 ? 0 : 1] : null;
  return typeof v === 'number' && v > 0 ? v / 2 : null;
}

/**
 * 轮胎↔轮毂同心扣合（**唯一实现**；partsConnected 与 actions-v1/state.js 共用，禁止各写一套）。
 *
 * 判据三条：
 *   ① 轴向一致（两侧都有 axis 时必须相等）；
 *   ② 垂直于轮轴的横截面圆心重合（水平 0.08 / 竖直 0.20 片容差）；
 *   ③ **轴向搭接**：两件沿轮轴的半跨度之和必须覆盖轴向偏移，否则判为「隔空同心」。
 *   ④ 内孔 bore ≤ 轮毂外径 outer ≤ 轮胎外径。
 */
export function rimTyreMatches(rim, rimDef, tyre, tyreDef) {
  const axis = rim.axis || tyre.axis;
  const i = AXIS_COMPONENT[axis];
  if (i === undefined) return false;
  if (rim.axis && tyre.axis && rim.axis !== tyre.axis) return false;
  for (const j of [0, 1, 2]) if (j !== i && Math.abs(rim.pos[j] - tyre.pos[j]) > 0.08) return false;
  const bore = typeof tyre.bore === 'number' ? tyre.bore : null;
  const outer = typeof rim.outer === 'number' ? rim.outer : null;
  if (bore === null || outer === null) return false;
  if (!(bore <= outer + 0.12 && outer <= (typeof tyre.outer === 'number' ? tyre.outer : Infinity) + 0.12)) return false;
  const hr = halfSpanAlong(rimDef, axis), ht = halfSpanAlong(tyreDef, axis);
  const rBand = Array.isArray(rimDef?.wheel?.axialBand) ? rimDef.wheel.axialBand : null;
  const tBand = Array.isArray(tyreDef?.wheel?.axialBand) ? tyreDef.wheel.axialBand : null;
  const maxAxialOffset = (rBand && tBand)
    ? Math.max(0, Math.abs(tBand[1] - tBand[0]) - Math.abs(rBand[1] - rBand[0])) / 2 + 0.08
    : (hr != null && ht != null ? Math.abs(hr - ht) + 0.08 : null);
  if (maxAxialOffset != null && Math.abs(rim.pos[i] - tyre.pos[i]) > maxAxialOffset) return false;
  return true;
}

/**
 * 门扇 ↔ 门框同位铰接判据：朝向一致、底面中心重合、**且尺寸/高度匹配**。
 *
 * 【2026-11-01 连接层修复 C1】旧实现只比中心（注释写着「尺寸匹配」但代码里没有任何尺寸比较），
 * 于是 4×1×18 的门可以「装进」4×1×9 的门框：门高出 9 片、玻璃与门板全在框外，validate 却 0E/0W。
 * 目录里 door 35 种、doorframe 236 种，中心一旦重合就能互配，这条漏洞等于让门的铰接判据失效。
 *
 * 现在补两条硬约束（都只在成对时才生效，不改变非门件的行为）：
 *   ① 高度必须一致（±0.5 片容差，覆盖 1/2 片级别的目录噪声）；
 *   ② 门的占格不得超出门框（允许 rot 后转置：门与框 rot 相同，取两者各自 rotatedSize 的较小包含关系）。
 */
export function doorHingeMatches(a, defA, b, defB) {
  if (!defA || !defB) return false;
  const isPair = (defA.kind === 'door' && defB.kind === 'doorframe') || (defA.kind === 'doorframe' && defB.kind === 'door');
  if (!isPair) return false;
  if ((a.up || '+y') !== (b.up || '+y') || (a.rot || 0) !== (b.rot || 0)) return false;
  const doorDef = defA.kind === 'door' ? defA : defB, frameDef = defA.kind === 'doorframe' ? defA : defB;
  const doorPart = defA.kind === 'door' ? a : b, framePart = defA.kind === 'doorframe' ? a : b;
  if (typeof doorDef.h === 'number' && typeof frameDef.h === 'number' && Number.isFinite(doorDef.h) && Number.isFinite(frameDef.h)
    && Math.abs(doorDef.h - frameDef.h) > 0.5) return false;
  const ds = rotatedSize(doorDef, doorPart.rot || 0), fs = rotatedSize(frameDef, framePart.rot || 0);
  if (Array.isArray(ds) && Array.isArray(fs) && ds.length >= 2 && fs.length >= 2) {
    const fits = (ds[0] <= fs[0] + 1e-6 && ds[1] <= fs[1] + 1e-6) || (ds[0] <= fs[1] + 1e-6 && ds[1] <= fs[0] + 1e-6);
    if (!fits) return false;
  }
  const ca = partCenter(a, defA), cb = partCenter(b, defB);
  return Math.abs(ca[0] - cb[0]) <= 0.08 && Math.abs(ca[1] - cb[1]) <= 0.20 && Math.abs(ca[2] - cb[2]) <= 0.08;
}

/** 一对零件之间是否至少存在一处真实扣合（含轮胎套轮毂与门扇嵌门框判据） */
export function partsConnected(a, defA, b, defB, connA = partConnectors(a, defA), connB = partConnectors(b, defB)) {
  if (doorHingeMatches(a, defA, b, defB)) return true;
  for (const s of connA.studs) for (const r of connB.receptors) {
    if (s.kind === 'rim' && r.kind === 'tyre') { if (rimTyreMatches(s, defA, r, defB)) return true; continue; }
    if (connectorPairMatches(s, r)) return true;
  }
  for (const s of connB.studs) for (const r of connA.receptors) {
    if (s.kind === 'rim' && r.kind === 'tyre') { if (rimTyreMatches(s, defB, r, defA)) return true; continue; }
    if (connectorPairMatches(s, r)) return true;
  }
  return false;
}

/**
 * 给定父零件的某个凸点 studIndex，自动计算子零件以 receptorIndex 底孔扣合上去时的精确无穿模坐标 { at, up, rot, snot: 0 }
 * 防错加固：底孔编号越界直接抛中文错误（不再静默回退第 0 号）；算出坐标后用 partsConnected
 * 复核父子确实物理扣合，方向不匹配时抛出含双方 id、零件编号、凸点方向与底孔方向的中文错误。
 */
export function snapPart(parentPart, parentDef, studIndex, childPart, childDef, receptorIndex = 0, opts = {}) {
  const pConn = partConnectors(parentPart, parentDef);
  const under = Boolean(opts && opts.under);
  const pAnchor = under ? pConn.receptors[studIndex] : pConn.studs[studIndex];
  if (!pAnchor) {
    throw new Error(under ? `父零件 ${parentPart.id} 不存在底孔 #${studIndex}` : `父零件 ${parentPart.id} 不存在凸点 #${studIndex}`);
  }
  const isBallOrSocket = pAnchor.kind === 'ball' || pAnchor.kind === 'socket';
  const requestedUp = childPart.up || (isBallOrSocket ? '+y' : pAnchor.dir);
  const requestedRot = childPart.rot || 0;
  // 实例级姿态（pose）必须从**求解第一步**就参与：探针连接器若按站姿算，
  // 「求解用站姿、落位后按坐姿」会得到两套几何。当前唯一登记的 pose（73200 seated-v1）
  // 不改连接器位置（髋榫在不动的胯件上），所以今天结果逐位相同；但管线正确性不能依赖
  // 「恰好没改」。pose 缺省时该字段不写入，探针与旧实现逐字节一致。
  const probeFor = (up, rot) => ({ id: '_probe', part: childPart.part, connectorFrame: childPart.connectorFrame, at: [0, 0, 0], rot, up, snot: 0, ...(childPart.pose !== undefined ? { pose: childPart.pose } : {}) });
  const orientationAt = (up, rot) => {
    const conn = partConnectors(probeFor(up, rot), childDef);
    return { up, rot, cConn: conn, cAnchor: under ? conn.studs[receptorIndex] : conn.receptors[receptorIndex] };
  };
  let orient = orientationAt(requestedUp, requestedRot);
  // 轴向接口（销/轴 ↔ 销孔/轴孔）的朝向必须自己解出来：
  //   旧实现直接 `up = 父件接口朝向`，而孔/轴孔的 dir 是**孔口外法线**（3700 的孔 dir=+z），
  //   拿它当子件 up 会把 2L 销转成竖向，轴线 x≠z → 明明能插的销报「方向不匹配」。
  //   这里只在「双方都是轴向接口且当前姿态对不上」时枚举 (up, rot)，且**只认轴线与截面族**：
  //   探针连接器在 at=0 上算，垂直/轴向的真实啮合由后面落位后的 partsConnected 复核。
  //   调用方显式给出的 (rot, up) 若能直接连上，逐位保持不变。
  const shaftKindOf = (c) => (under ? c?.kind : pAnchor.kind);
  const boreKindOf = (c) => (under ? pAnchor.kind : c?.kind);
  const shaftsOf = (c) => (under ? c : pAnchor);
  const boresOf = (c) => (under ? pAnchor : c);
  // 姿态求解只看「轴线同向 + 接口类型配对」；截面族不在这里判——否则圆销插十字轴孔会在
  // 求解阶段就找不到姿态，最终报成「轴线不匹配」，掩盖真正的原因（截面族）。截面族由
  // connectorPairMatches 把关，落位后的 partsConnected 会把准确病因带出来。
  const axialOrientationOk = (c) => {
    const shaft = shaftsOf(c), bore = boresOf(c);
    if (!shaft || !bore) return false;
    if (!AXIAL_STUD_KINDS.has(shaft.kind) || !AXIAL_BORE_KINDS.has(bore.kind)) return false;
    return Boolean(shaft.axis && bore.axis && shaft.axis === bore.axis);
  };
  // 显式 intent 不被静默改写：`up` 给了就锁定；`rot` 只在非 0 时视为显式
  // （CLI `snap` 的 --rot 默认值就是 0，无法与「没给」区分；销/轴转 90° 是同一根对称轴杆，不影响物理）。
  const explicitUp = childPart.up !== undefined;
  const explicitRot = typeof childPart.rot === 'number' && childPart.rot !== 0;
  const isAxialPair = AXIAL_STUD_KINDS.has(shaftKindOf(orient.cAnchor)) && AXIAL_BORE_KINDS.has(boreKindOf(orient.cAnchor));
  // 只给「裸销/裸轴」求解姿态：复合件（砖上长出来的销）的 up/rot 决定零件本体朝向，不能替你转。
  const maleStuds = under ? orient.cConn.studs : pConn.studs;
  const maleIsBareShaft = isBareShaft(maleStuds);
  if (isAxialPair && !axialOrientationOk(orient.cAnchor) && maleIsBareShaft) {
    const ups = explicitUp ? [requestedUp] : [requestedUp, ...UPS.filter((u) => u !== requestedUp)];
    const rots = explicitRot ? [requestedRot] : [0, 90, 180, 270];
    let found = null;
    for (const up of ups) {
      for (const rot of rots) {
        if (up === requestedUp && rot === requestedRot) continue;
        const cand = orientationAt(up, rot);
        if (cand.cAnchor && axialOrientationOk(cand.cAnchor)) { found = cand; break; }
      }
      if (found) break;
    }
    if (found) orient = found;
  }
  const up = orient.up;
  const rot = orient.rot;
  const cConn = orient.cConn;
  const cAnchor = orient.cAnchor;
  if (!cAnchor) {
    const n = under ? cConn.studs.length : cConn.receptors.length;
    throw new Error(
      under
        ? `子零件 ${childPart.id || '(未命名)'}（零件 ${childPart.part}）没有第 ${receptorIndex} 号凸点：该零件共 ${n} 个凸点（编号 0~${n - 1}）`
        : `子零件 ${childPart.id || '(未命名)'}（零件 ${childPart.part}）没有第 ${receptorIndex} 号底孔：该零件共 ${n} 个底孔（编号 0~${n - 1}），不再静默回退到第 0 号`
    );
  }
  const stud = under ? cAnchor : pAnchor;
  const rec = under ? pAnchor : cAnchor;
  const childId = childPart.id || `(未命名 ${childPart.part})`;
  const snapped = {
    ...childPart,
    up,
    rot,
    snot: 0,
    at: [
      r6(pAnchor.pos[0] - cAnchor.pos[0]),
      r6(pAnchor.pos[1] - cAnchor.pos[1]),
      r6(pAnchor.pos[2] - cAnchor.pos[2]),
    ],
  };
  if (opts.along !== undefined) {
    if (!Number.isFinite(opts.along)) throw new Error('沿杆偏移 along 必须是有限数字（单位：格）');
    if (stud.kind !== 'bar' || rec.kind !== 'clip' || !stud.axis || stud.axis !== rec.axis) {
      throw new Error('沿杆偏移 along 仅适用于同轴的杆与夹口');
    }
    const axis = AXIS_COMPONENT[stud.axis || rec.axis];
    if (axis === undefined || !Number.isFinite(stud.span) || Math.abs(opts.along) > stud.span) {
      throw new Error(`沿杆偏移 along 超出实测杆段 span（${stud.span ?? '未提供'} 格）`);
    }
    snapped.at[axis] = r6(snapped.at[axis] + opts.along / (axis === 1 ? PLATE : 1));
  }
  if (!partsConnected(parentPart, parentDef, snapped, childDef, pConn, partConnectors(snapped, childDef))) {
    // 归因：把柄只能扣夹子、销只能插销孔/轴孔、轮毂对轮胎、人仔插柱对插孔（kind 不匹配）；kind 匹配时才是朝向问题
    const kindMatched = (stud.kind === 'ball' && rec.kind === 'socket')
      || (stud.kind === 'bar' && rec.kind === 'clip')
      || (stud.kind === 'pin' && (rec.kind === 'hole' || rec.kind === 'axle'))
      || (stud.kind === 'rim' && rec.kind === 'tyre')
      || (stud.kind === 'minifig' && rec.kind === 'minifig')
      || (stud.kind === 'top' && rec.kind === 'minifig')
      || (stud.kind !== 'bar' && stud.kind !== 'pin' && stud.kind !== 'minifig' && stud.kind !== 'ball' && rec.kind === 'antistud');
    const axialPair = (stud.kind === 'pin' && (rec.kind === 'hole' || rec.kind === 'axle'));
    const roundIntoAxleHole = axialPair && rec.kind === 'axle' && shaftProfileOf(getConnectorOwner(stud) || stud.partNo) === 'round';
    const reason = roundIntoAxleHole
      ? `接口类型不匹配：${getConnectorOwner(stud) || stud.partNo || '该件'} 是标准圆销端（销杆半径 6 LDU），十字轴孔（axle）的内接圆半径只有约 3.54 LDU（臂侧壁 2 LDU），圆销让不过去；只有十字截面（axlehol8 轴杆）能进十字轴孔`
      : !kindMatched
      ? `连接类型不匹配：${stud.label || stud.kind}（${stud.kind}）无法扣进 ${rec.kind}（球头只能对球窝，把柄只能扣夹子，凸点只能扣底孔，销只能插销孔/轴孔，轮毂只能对轮胎，人仔插柱只能插人仔插孔）`
      : axialPair && stud.axis && rec.axis && stud.axis !== rec.axis
        ? `轴线不匹配：销/轴轴线 ${stud.axis} 与孔轴线 ${rec.axis} 不同（插入方向是孔轴，孔口朝向不参与判定）；需要让子件转到轴线与孔同向`
        : `方向不匹配：凸点朝向 ${stud.dir} 与底孔朝向 ${rec.dir} 不一致`;
    throw new Error(
      `snap 结果不成立：父零件 ${parentPart.id}（零件 ${parentPart.part}）的${under ? '底孔' : '凸点'} #${studIndex}（朝向 ${pAnchor.dir}）` +
      `与子零件 ${childId}（零件 ${childPart.part}）的${under ? '凸点' : '底孔'} #${receptorIndex}（朝向 ${cAnchor.dir}）${reason}，不构成物理扣合；` +
      (axialPair
        ? `科技轴向接口要求轴线同向且真实啮合：请换到与孔轴同向的受体/姿态，或用 requireReceptorKinds 点名受体类型`
        : `请让子件 up 与凸点朝向一致，或改经 SNOT 侧凸点砖 / 倒顺支架 / 外挑托板转接`)
    );
  }
  return snapped;
}
