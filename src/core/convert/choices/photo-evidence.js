/** Phase 17-F 接口 A：`verifyPair` 的独立照片差异评分（同步、纯函数、可 JSON 序列化）。
 *
 * 只回答一件事：把「原方案 / 替换方案」两套真实几何分别投影回同一批证据机位，谁更贴合照片。
 * 几何全部按件族解析、凸点取零件自己的连接点数据：方件 = 长方体 + 顶凸点，圆件 = 同足迹内切圆柱
 * + 顶凸点（`partConnectors(p,def).studs`，所以圆砖 3941 / 圆板 4032 是四枚顶凸点、1×1 圆件一枚），
 * 光面板没有凸点。证据只用**两个方案说法不同的地方**——说法一样的位置对「换不换」不是证据。
 *
 *  1. 边缘曲线断言：方件竖角 / 水平缘（俯视看顶缘、仰视看底缘）、圆件顶圈 / 轮廓母线、凸点圈。
 *     `edge` = 本方案在这里有边；`none` = 本方案这里是平滑面。同一像素坐标下量一条横跨该边的
 *     CIELAB 剖面：中心窗口（±2 像素）的局部色差要压过剖面其余位置局部色差的中位数、且峰值落在
 *     ±1 像素内才算「边」，中心都平才算「平」，中间记含糊——细暗线 / 宽暗线 / 平滑曲面都不会误判。
 *  2. 足迹差异断言：两方案覆盖判定不同的足迹格点（圆 vs 方同占地时唯一真正分开的地方）断言
 *     `surface` / `empty`，由真实前景掩膜裁决；只在该点落在轮廓上（附近同时有前景与背景）、
 *     且纵深里没有**别的**实体时才判（候选自己在那里与否正是本题要判的东西，不当作「归属不明」）。
 *  3. 机位先自检：没有前景（全空掩膜）、前景只有一种量化颜色（无对比单色图）、或两方案的预测曲线
 *     投到图像上互相重合（正侧平视下同占地同凸点的圆方就是如此）→ 这张照片整张不算证据。
 *     同一采样点在不同机位读数相反 → 该点按含糊计；真正判「视角冲突」的是两个机位各自给出的
 *     增益方向相反，那时整题保守否决。
 *  4. **拆件与换截面同时发生时证据不得混用**：中间那条竖缝既可能来自「把一件拆成两件」，也可能
 *     来自「圆 / 方换截面」，而两者在正侧平视下投影不可区分。遇到件数不同**且**截面不同的候选，
 *     本模块改用**形状专用对照**：拿分件那一侧的布局（件数 / 位置 / 凸点 / 颜色 / 缝全部不动），
 *     只把截面翻过来比一次，绝不从接缝推断圆形。分件侧整侧截面不唯一、或足迹非方形（另一截面
 *     没有定义）→ `section-not-testable`；形状专用对照也分不开 → `indistinguishable`。
 *     该对照的 alternative 恒为「要换成的那一侧截面」，所以正增益就表示照片支持这次替换，
 *     双向互换严格对称。不可测一律 `gain:0`、两分数 0.5（既有读数不得冒充证据）。
 *
 * 硬约束：不读文件、不改入参、无随机、无全局可变状态；分数恒为 [0,1] 有限数，
 * `gain = alternativeScore - baselineScore`；不用选项顺序 / 模型置信度 / 文件名 / 零件偏好 /
 * 数据集先验 / 真值 / 测评结果作证据；只比较几何与像素，不声称证明还原精度。
 * 遮挡与纵深射线按「视线平行」近似（同一次雕刻的正交/bbox 相机口径），保守方向为「不可测」。
 */
import { PLATE } from '../../core.js';
import { partBoxes } from '../../collision/boxes.js';
import { partConnectors } from '../../connectors/matching.js';
import { srgbToLab } from '../parts/surface-color.js';

// ── 判据与预算（硬上限）──────────────────────────────────────────────────────
const STUD_R = 0.28;             // 顶凸点包络半径（格，项目口径）
const STUD_H = 0.45 * PLATE;     // 顶凸点包络高（世界单位 = 片高 × PLATE）
const MAX_VIEWS = 3;             // 参与测量的证据机位数上限
const ARC = 16;                  // 圆件顶圈采样数
const RIM_PER_SIDE = 4;          // 方件每条顶缘的采样数
const HEIGHTS = [0.3, 0.5, 0.7]; // 竖角 / 生成线上的采样高度（占件高比例）
const EDGE_TOL = 0.05;           // 「这里本来就有边」的世界距离容差（格）
const GRAZE = 0.06;              // |法线·视线| ≤ 它即视为外表面与视线平行（本方案自己的轮廓）
const MARGIN = 0.16;             // 「平滑表面」断言离本方案自己的边至少这么远（格），否则剖面会串到别的边上
const MAX_POINTS = 160;          // 每视角参与测量的曲线采样点上限（超出按步长抽样）
const LATTICE = 0.25;            // 足迹差异（圆 vs 方）的取样步长（格）
const MAX_REGION = 32;           // 足迹差异采样点上限
const NEAR_EDGE_PX = 4;          // 差异点必须离掩膜边界这么近（才可能真的在轮廓上）
const PROFILE = [-10, -9, -8, -7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]; // 横跨边缘的像素偏移
const EDGE_MIN = 6;              // 「边」判据（CIELAB ΔE）
const FLAT_MAX = 2.5;            // 「平」判据
const CONTROL_RATIO = 2;         // 中心窗口梯度须 ≥ 对照带（同尺度局部梯度）的这么多倍
const MIN_CLEAR = 4;             // 至少这么多个可判采样点才算「可测」
const MIN_POINTS = 8;            // 至少这么多个采样点参与过测量（低于此视为证据不足）
const RAY_STEP = 0.12;           // 遮挡射线步长（格）
const RAY_EPS = 0.04;            // 起点外推（格），避免命中自身表面
const WORK_BUDGET = 400000;      // 射线步数 + 像素取样总工作量
const GAIN_MIN = 0.15;           // 明确正增益下限
const SCORE_MIN = 0.6;           // 替换方案自身的绝对贴合度下限

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const fin = (v) => (Number.isFinite(v) ? v : 0);
const deltaE = (a, b) => Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (!n) return 0;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

// ── 结果骨架：任何返回路径字段一致 ────────────────────────────────────────────
function tally() {
  return { matched: 0, mismatched: 0, ambiguous: 0, unusable: 0 };
}
const pair = () => ({ base: tally(), alt: tally() });

function result(reason, extra = {}) {
  // 未测到就是中性（0.5 / 0.5）：没有证据时既不抬高也不压低任何一边。
  const baselineScore = fin(clamp01(extra.scores?.base ?? 0.5));
  const alternativeScore = fin(clamp01(extra.scores?.alt ?? 0.5));
  return {
    measurable: false,
    supported: false,
    baselineScore,
    alternativeScore,
    gain: fin(alternativeScore - baselineScore),
    views: 0,
    reason,
    diagnostics: {
      points: 0, claims: { edge: 0, none: 0, surface: 0, empty: 0, neutral: 0 },
      observations: { edge: 0, flat: 0, unclear: 0, unusable: 0 },
      flips: 0, conflicts: 0, viewStates: [], viewGains: [], whys: [],
      ...extra.diagnostics,
    },
  };
}

// ── 零件 → 解析形状 ─────────────────────────────────────────────────────────

/** 半开盒向内取整成整数体素格（与 `feasible.js` / `boundary-evidence.js` 同口径）。 */
function partCellIndices(part, def, grid) {
  if (!def) return null;
  const out = [];
  for (const b of partBoxes(part, def)) {
    if (![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) return null;
    if (b.x0 < -1e-6 || b.y0 < -1e-6 || b.z0 < -1e-6
      || b.x1 > grid.xStuds + 1e-6 || b.y1 > grid.yPlates + 1e-6 || b.z1 > grid.zStuds + 1e-6) return null;
    const x0 = Math.max(0, Math.ceil(b.x0 - 1e-6)), x1 = Math.min(grid.xStuds, Math.floor(b.x1 + 1e-6));
    const y0 = Math.max(0, Math.ceil(b.y0 - 1e-6)), y1 = Math.min(grid.yPlates, Math.floor(b.y1 + 1e-6));
    const z0 = Math.max(0, Math.ceil(b.z0 - 1e-6)), z1 = Math.min(grid.zStuds, Math.floor(b.z1 + 1e-6));
    for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) out.push(grid.idx(x, y, z));
  }
  return out.length ? out : null;
}

/** 一件普通件 → 解析形状（足迹 + 片高区间 + **真实顶凸点位置**）。不认识的件返回 null。 */
function shapeOf(part, def) {
  if (!part || typeof part !== 'object' || typeof part.part !== 'string' || !def) return null;
  const size = Array.isArray(def.size) ? def.size : null;
  if (!size || !(size[0] > 0) || !(size[1] > 0)) return null;
  const h = Number(def.h);
  if (!Number.isSafeInteger(h) || h < 1) return null;
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)) return null;
  const rot = Number(part.rot ?? 0);
  if (!Number.isFinite(rot) || Math.abs(rot % 90) > 1e-9) return null;
  if (!Number.isFinite(Number(part.color))) return null;
  const [sx, sz] = ((rot % 180) + 360) % 180 === 0 ? size : [size[1], size[0]];
  const x0 = part.at[0], z0 = part.at[2], y0 = part.at[1];
  const round = def.kind === 'round';
  // 凸点位置一律取零件自己的连接点数据（`partConnectors` 的 kind==='top'），
  // 不按件族猜：圆砖 3941 / 圆板 4032 实际都是四枚顶凸点，只有 1×1 圆件才是居中一枚。
  let connectors;
  try {
    connectors = partConnectors({ part: part.part, color: part.color, at: part.at, rot, ...(part.up ? { up: part.up } : {}) }, def);
  } catch {
    return null;
  }
  const studs = (connectors?.studs ?? [])
    .filter((c) => c?.kind === 'top' && Array.isArray(c.pos) && c.pos.every(Number.isFinite))
    .filter((c) => Math.abs(c.pos[1] - y0 - h) < 0.51) // 只取本件顶面那一层（多层内腔凸点不算顶面轮廓）
    .map((c) => ({ x: c.pos[0], z: c.pos[2], y: c.pos[1] }));
  return { id: part.id, round, x0, x1: x0 + sx, z0, z1: z0 + sz, y0, y1: y0 + h,
    cx: x0 + sx / 2, cz: z0 + sz / 2, r: Math.min(sx, sz) / 2, studs };
}

function shapesOf(parts, catalog) {
  if (!Array.isArray(parts) || !parts.length) return null;
  const shapes = [];
  for (const part of parts) {
    const def = catalog.parts?.[part?.part];
    const shape = shapeOf(part, def);
    if (!shape) return null;
    shapes.push(shape);
  }
  return shapes;
}

/** 两套方案是否几何完全相同（相同 = 无可见差异，直接不可测）。 */
function sameGeometry(a, b) {
  const key = (shapes) => shapes.map((s) => [
    s.round ? 'r' : 'b', s.x0, s.x1, s.z0, s.z1, s.y0, s.y1,
    s.studs.map((st) => `${st.x.toFixed(2)},${st.z.toFixed(2)}`).join(';'),
  ].join('/')).sort().join('|');
  return key(a) === key(b);
}

/** 可见性：该面法线与视线（指向相机）的点积。 */
const facing = (n, dir) => n[0] * dir[0] + n[1] * dir[1] + n[2] * dir[2];

const coversAny = (shapes, x, z) => shapes.some((s) => coversXZ(s, x, z));

const coversXZ = (s, x, z) => (s.round
  ? (x - s.cx) ** 2 + (z - s.cz) ** 2 <= (s.r + 1e-9) ** 2
  : x >= s.x0 - 1e-9 && x <= s.x1 + 1e-9 && z >= s.z0 - 1e-9 && z <= s.z1 + 1e-9);

/** 该世界点是否落在某方案的实体表面/内部（用来判定「这里本方案是一块平滑表面」）。
 * 高度上限取到凸点顶：光面板在别人凸点的位置本来就是一整块平滑顶面。 */
function onOwnSolid(shapes, p) {
  for (const s of shapes) {
    const y0w = s.y0 * PLATE, y1w = s.y1 * PLATE;
    if (p[1] >= y0w - EDGE_TOL && p[1] <= y1w + STUD_H + EDGE_TOL && coversXZ(s, p[0], p[2])) return true;
    for (const st of s.studs) {
      if (p[1] >= st.y * PLATE - EDGE_TOL && p[1] <= st.y * PLATE + STUD_H + EDGE_TOL
        && Math.hypot(p[0] - st.x, p[2] - st.z) <= STUD_R + EDGE_TOL) return true;
    }
  }
  return false;
}

/** 该世界点是否落在某方案自己的边缘曲线上（顶缘 / 方件竖角 / 圆柱母线 / 凸点圈）。 */
function nearOwnEdge(shapes, p, tol = EDGE_TOL) {
  for (const s of shapes) {
    const y0w = s.y0 * PLATE, y1w = s.y1 * PLATE;
    const yIn = p[1] >= y0w - tol && p[1] <= y1w + tol;
    if (s.round) {
      // 圆柱：只认顶圈 / 底圈；侧面母线是否成边取决于机位，交给 silhouetteAt 判。
      const d = Math.hypot(p[0] - s.cx, p[2] - s.cz);
      if (Math.abs(d - s.r) <= tol
        && (Math.abs(p[1] - y1w) <= tol || Math.abs(p[1] - y0w) <= tol)) return true;
    } else if (Math.abs(p[1] - y1w) <= tol || Math.abs(p[1] - y0w) <= tol) {
      const inX = p[0] >= s.x0 - tol && p[0] <= s.x1 + tol;
      const inZ = p[2] >= s.z0 - tol && p[2] <= s.z1 + tol;
      const onX = Math.abs(p[0] - s.x0) <= tol || Math.abs(p[0] - s.x1) <= tol;
      const onZ = Math.abs(p[2] - s.z0) <= tol || Math.abs(p[2] - s.z1) <= tol;
      if ((onX && inZ) || (onZ && inX)) return true;
    }
    if (!s.round && yIn) {
      for (const x of [s.x0, s.x1]) for (const z of [s.z0, s.z1]) {
        if (Math.hypot(p[0] - x, p[2] - z) <= tol) return true;
      }
    }
    for (const st of s.studs) {
      const studTop = st.y * PLATE + STUD_H;
      if (Math.abs(p[1] - studTop) <= tol
        && Math.abs(Math.hypot(p[0] - st.x, p[2] - st.z) - STUD_R) <= tol) return true;
    }
  }
  return false;
}

/** 该世界点是否落在某方案**自己在该机位上的轮廓**上（外表面与视线平行处一定看得见边）。 */
function silhouetteAt(shapes, p, dir, tol = EDGE_TOL) {
  for (const s of shapes) {
    const y0w = s.y0 * PLATE, y1w = s.y1 * PLATE;
    if ((Math.abs(p[1] - y1w) <= tol || Math.abs(p[1] - y0w) <= tol)
      && Math.abs(dir[1]) <= GRAZE && coversXZ(s, p[0], p[2])) return true;
    if (s.round) {
      const dx = p[0] - s.cx, dz = p[2] - s.cz, d = Math.hypot(dx, dz);
      if (d > 1e-9 && Math.abs(d - s.r) <= tol && Math.abs(facing([dx / d, 0, dz / d], dir)) <= GRAZE) return true;
    } else if (p[1] >= y0w - tol && p[1] <= y1w + tol) {
      if ((Math.abs(p[0] - s.x0) <= tol || Math.abs(p[0] - s.x1) <= tol) && Math.abs(dir[0]) <= GRAZE) return true;
      if ((Math.abs(p[2] - s.z0) <= tol || Math.abs(p[2] - s.z1) <= tol) && Math.abs(dir[2]) <= GRAZE) return true;
    }
  }
  return false;
}

/** 断言：本方案在这个像素上预测「有边」/「平滑表面」/ 什么都不说（中性）。 */
function ownClaim(shapes, p, dir) {
  if (nearOwnEdge(shapes, p) || silhouetteAt(shapes, p, dir)) return 'edge';
  if (!onOwnSolid(shapes, p)) return null;
  // 贴着本方案自己的边（或自己在机位上的轮廓）时不下「平滑」断言：剖面刃会串到那条边上。
  if (nearOwnEdge(shapes, p, MARGIN) || silhouetteAt(shapes, p, dir, MARGIN)) return null;
  return 'none';
}

// ── 足迹差异采样点（圆 / 方同占地时唯一真正分开的地方）──────────────────────

/** 两方案覆盖判定不同的足迹格点：断言 `surface`（本方实体在）/ `empty`（不在）。 */
function regionPoints(base, alt) {
  const all = [...base, ...alt];
  const x0 = Math.min(...all.map((s) => s.x0)), x1 = Math.max(...all.map((s) => s.x1));
  const z0 = Math.min(...all.map((s) => s.z0)), z1 = Math.max(...all.map((s) => s.z1));
  const yTop = Math.max(...all.map((s) => s.y1)) * PLATE;
  const out = [];
  for (let x = x0 + LATTICE / 2; x < x1; x += LATTICE) {
    for (let z = z0 + LATTICE / 2; z < z1; z += LATTICE) {
      const a = coversAny(base, x, z), b = coversAny(alt, x, z);
      if (a === b) continue;
      out.push({ kind: 'region', p: [x, yTop, z], tangent: [1, 0, 0],
        claims: [a ? 'surface' : 'empty', b ? 'surface' : 'empty'] });
    }
  }
  const stride = Math.max(1, Math.ceil(out.length / MAX_REGION));
  return out.filter((_, i) => i % stride === 0);
}

// ── 每个方案的预测边缘曲线采样点（世界坐标 + 边缘切线）──────────────────────

function curvePoints(shapes, dir) {
  const out = [];
  for (const [si, s] of shapes.entries()) {
    const y0w = s.y0 * PLATE, y1w = s.y1 * PLATE;
    const topUp = dir[1] > 0.02, topDown = dir[1] < -0.02;
    const push = (curve, p, tangent, extra = {}) => out.push({ curve: `${si}|${curve}`, p, tangent, ...extra });
    if (s.round) {
      // 顶面可见 → 看顶圈；仰视 → 看底圈（顶圈在那时根本看不见）。
      const rimY = dir[1] < -GRAZE ? y0w : y1w;
      for (let i = 0; i < ARC; i++) {
        const a = ((i + 0.5) / ARC) * 2 * Math.PI, ux = Math.cos(a), uz = Math.sin(a);
        // 水平视线下远侧那半圈被柱体自己挡住，不能拿来当证据。
        if (!(topUp || topDown) && facing([ux, 0, uz], dir) <= 0.02) continue;
        push('rim', [s.cx + s.r * ux, rimY, s.cz + s.r * uz], [-uz, 0, ux]);
      }
      // 圆柱的可见轮廓生成线：与相机水平视线垂直的两条母线（即两个切点）。
      // 近俯 / 仰视时竖直母线投影退化成一点，不构成可分辨的边，直接不预测。
      if (Math.abs(dir[1]) < 0.9) {
        const a0 = Math.atan2(-dir[0], dir[2]);
        for (const sign of [0, 1]) {
          const a = a0 + sign * Math.PI, ux = Math.cos(a), uz = Math.sin(a);
          for (const t of HEIGHTS) {
            push(`gen${sign}`, [s.cx + s.r * ux, y0w + (y1w - y0w) * t, s.cz + s.r * uz], [0, 1, 0]);
          }
        }
      }
    } else {
      // 方件：4 条（可见的）水平缘 + 4 条竖角边。俯视看顶缘、仰视看底缘——不可见的那条不给断言。
      const sides = [
        { n: [0, 0, -1], from: [s.x0, s.z0], to: [s.x1, s.z0] },
        { n: [0, 0, 1], from: [s.x1, s.z1], to: [s.x0, s.z1] },
        { n: [1, 0, 0], from: [s.x1, s.z0], to: [s.x1, s.z1] },
        { n: [-1, 0, 0], from: [s.x0, s.z1], to: [s.x0, s.z0] },
      ];
      const rimY = dir[1] < -GRAZE ? y0w : y1w;
      for (const [ci, side] of sides.entries()) {
        if (!(topUp || topDown) && facing(side.n, dir) <= 0.02) continue;
        // 端点也取：圆方「投影重合」的判定必须看到整条缘（含角点），否则会漏掉重合。
        for (let i = 0; i < RIM_PER_SIDE; i++) {
          const t = RIM_PER_SIDE > 1 ? i / (RIM_PER_SIDE - 1) : 0.5;
          push(`rim${ci}`, [
            side.from[0] + (side.to[0] - side.from[0]) * t, rimY,
            side.from[1] + (side.to[1] - side.from[1]) * t,
          ], [side.to[0] - side.from[0], 0, side.to[1] - side.from[1]]);
        }
      }
      for (const [x, sx] of [[s.x0, -1], [s.x1, 1]]) {
        for (const [z, sz] of [[s.z0, -1], [s.z1, 1]]) {
          if (facing([sx, 0, 0], dir) <= 0.02 && facing([0, 0, sz], dir) <= 0.02) continue; // 两个邻面都背向相机 → 看不到
          for (const t of HEIGHTS) {
            push(`corner${x},${z}`, [x, y0w + (y1w - y0w) * t, z], [0, 1, 0]);
          }
        }
      }
    }
    for (const [sti, st] of s.studs.entries()) {
      if (!(dir[1] > GRAZE)) continue; // 凸点圈只在俯视机位可分辨
      const studTop = st.y * PLATE + STUD_H;
      for (let i = 0; i < ARC / 2; i++) {
        const a = ((i + 0.5) / (ARC / 2)) * 2 * Math.PI, ux = Math.cos(a), uz = Math.sin(a);
        push(`stud${sti}`, [st.x + STUD_R * ux, studTop, st.z + STUD_R * uz], [-uz, 0, ux]);
      }
    }
  }
  return out;
}

// ── 图像取样 ────────────────────────────────────────────────────────────────

function usableView(view) {
  if (!view || typeof view !== 'object') return false;
  const { w, h, mask, colorImg, cam } = view;
  if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w < 8 || h < 8) return false;
  if (!mask || mask.length !== w * h) return false;
  if (!colorImg || (colorImg.length !== w * h * 3 && colorImg.length !== w * h * 4)) return false;
  return Array.isArray(cam?.dir) && cam.dir.length >= 3 && cam.dir.slice(0, 3).every(Number.isFinite);
}

function sampleLab(view, px, py, cache, work) {
  const { w, h, colorImg } = view;
  if (px < 0 || py < 0 || px >= w || py >= h) return null;
  const p = py * w + px;
  const hit = cache.get(p);
  if (hit) return hit;
  const stride = colorImg.length === w * h * 4 ? 4 : 3;
  const i = p * stride;
  if (stride === 4 && colorImg[i + 3] <= 0) return null;
  work.n++;
  const lab = srgbToLab(colorImg[i], colorImg[i + 1], colorImg[i + 2]);
  cache.set(p, lab);
  return lab;
}

/**
 * 机位本身有没有可用的画面内容：没有前景（全空掩膜）或前景只有一种量化颜色（无对比单色图）
 * 时，任何「边 / 平」读数都不是证据——这类机位整张丢弃，绝不当成「处处平滑」。
 */
function viewContent(view) {
  const { w, h, mask, colorImg } = view;
  const stride = colorImg.length === w * h * 4 ? 4 : 3;
  const seen = new Set();
  let foreground = 0;
  for (let py = 0; py < h; py += 2) {
    for (let px = 0; px < w; px += 2) {
      const p = py * w + px;
      if (!mask[p]) continue;
      const i = p * stride;
      if (stride === 4 && colorImg[i + 3] <= 0) continue;
      foreground++;
      seen.add(`${Math.round(colorImg[i] / 4)},${Math.round(colorImg[i + 1] / 4)},${Math.round(colorImg[i + 2] / 4)}`);
    }
  }
  return { foreground, colors: seen.size };
}

/** 该机位每格多少像素（用来把「可区分」判据换算成像素容差）。 */
function pxPerStud(ctx, shapes) {
  const s = shapes[0];
  const p = [s.cx, s.y1 * PLATE, s.cz];
  const q0 = ctx.project(p);
  const qx = ctx.project([p[0] + 1, p[1], p[2]]);
  const qz = ctx.project([p[0], p[1], p[2] + 1]);
  if (![...q0, ...qx, ...qz].every(Number.isFinite)) return 26;
  return Math.max(Math.hypot(qx[0] - q0[0], qx[1] - q0[1]), Math.hypot(qz[0] - q0[0], qz[1] - q0[1]), 1);
}

/**
 * 这个机位能不能把两个方案分开：把它们各自预测的边缘曲线投到图像上，
 * 若两套位置几乎重合（互相最近距离都在容差内），这张照片对「换不换」给不出差异证据。
 */
function discriminating(base, alt, ctx, dir) {
  const project = (shapes) => {
    const groups = new Map();
    for (const point of curvePoints(shapes, dir)) {
      const q = ctx.project(point.p);
      if (!q.every(Number.isFinite)) continue;
      const list = groups.get(point.curve) ?? [];
      list.push(q);
      groups.set(point.curve, list);
    }
    return [...groups.values()].filter((g) => g.length);
  };
  const toSegments = (groups) => groups.flatMap((g) => (g.length === 1
    ? [[g[0], g[0]]]
    : g.slice(1).map((q, i) => [g[i], q])));
  const a = project(base), b = project(alt);
  if (!a.length || !b.length) return true;
  const segsA = toSegments(a), segsB = toSegments(b);
  const distToSegments = (q, segs) => {
    let best = Infinity;
    for (const [s0, s1] of segs) {
      const dx = s1[0] - s0[0], dy = s1[1] - s0[1];
      const len2 = dx * dx + dy * dy;
      const t = len2 > 0 ? Math.max(0, Math.min(1, ((q[0] - s0[0]) * dx + (q[1] - s0[1]) * dy) / len2)) : 0;
      best = Math.min(best, Math.hypot(q[0] - (s0[0] + dx * t), q[1] - (s0[1] + dy * t)));
    }
    return best;
  };
  const tol = Math.max(2, 0.10 * pxPerStud(ctx, base));
  const hasFar = (groups, segs) => groups.some((g) => g.some((q) => distToSegments(q, segs) > tol));
  return hasFar(a, segsB) || hasFar(b, segsA);
}

// ── 遮挡 ────────────────────────────────────────────────────────────────────

/** 从世界点沿 ±dir 步进：撞到「不属于本候选方案」的实体体素即为真。 */
function gridBlocked(ctx, point, sign) {
  const { grid, owned, dir } = ctx;
  const span = grid.xStuds + grid.yPlates * PLATE + grid.zStuds;
  const steps = Math.ceil(span / RAY_STEP) + 4;
  for (let k = 0; k <= steps; k++) {
    if (ctx.work.n++ > WORK_BUDGET) return true; // 预算耗尽按被挡处理（保守）
    const t = RAY_EPS + RAY_STEP * k;
    const x = point[0] + dir[0] * sign * t;
    const y = point[1] + dir[1] * sign * t;
    const z = point[2] + dir[2] * sign * t;
    const cx = Math.floor(x), cy = Math.floor(y / PLATE), cz = Math.floor(z);
    if (cx < 0 || cy < 0 || cz < 0 || cx >= grid.xStuds || cy >= grid.yPlates || cz >= grid.zStuds) return false;
    if (grid.get(cx, cy, cz) && !owned.has(grid.idx(cx, cy, cz))) return true;
  }
  return false;
}

// ── 单点测量 ────────────────────────────────────────────────────────────────

/** 每像素沿「横跨边缘」方向的世界位移：切线投影到图像后取垂线，再用雅可比反解回世界。 */
function worldPerPixel(ctx, view, point, tangent) {
  const project = ctx.project;
  const q0 = project(point);
  const e = 0.25;
  const du = [view.cam.u_axis[0] * e, view.cam.u_axis[1] * e, view.cam.u_axis[2] * e];
  const dv = [view.cam.v_axis[0] * e, view.cam.v_axis[1] * e, view.cam.v_axis[2] * e];
  const qu = project([point[0] + du[0], point[1] + du[1], point[2] + du[2]]);
  const qv = project([point[0] + dv[0], point[1] + dv[1], point[2] + dv[2]]);
  if (![...q0, ...qu, ...qv].every(Number.isFinite)) return null;
  const jux = (qu[0] - q0[0]) / e, juy = (qu[1] - q0[1]) / e;
  const jvx = (qv[0] - q0[0]) / e, jvy = (qv[1] - q0[1]) / e;
  const det = jux * jvy - jvx * juy;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-9) return null;
  const qc = project([point[0] + tangent[0] * 0.2, point[1] + tangent[1] * 0.2, point[2] + tangent[2] * 0.2]);
  const tx = qc[0] - q0[0], ty = qc[1] - q0[1];
  const len = Math.hypot(tx, ty);
  if (!Number.isFinite(len) || len < 0.5) return null; // 切线在图像上退化（边正对相机）→ 不可测
  const nx = -ty / len, ny = tx / len; // 图像上垂直该边的方向
  const alpha = (jvy * nx - jvx * ny) / det;
  const beta = (-juy * nx + jux * ny) / det;
  const step = [view.cam.u_axis[0] * alpha + view.cam.v_axis[0] * beta,
    view.cam.u_axis[1] * alpha + view.cam.v_axis[1] * beta,
    view.cam.u_axis[2] * alpha + view.cam.v_axis[2] * beta];
  if (!step.every(Number.isFinite) || Math.hypot(...step) < 1e-6) return null;
  return step;
}

/**
 * 一个曲线采样点在一个机位上的观察：'edge' | 'flat' | 'unclear' | 'unusable'。
 * 剖面横跨预测边缘：中心窗口（±2 像素）的局部色差要压过两侧对照带（|k| 6..9）的局部色差
 * 才算「边」，中心窗口整体都平才算「平」——细暗线、宽暗线、单纯明暗过渡都不会被误判。
 */
function observe(ctx, view, point, tangent, cache) {
  if (gridBlocked(ctx, point, 1)) return { state: 'unusable', why: 'occluded' };
  const step = worldPerPixel(ctx, view, point, tangent);
  if (!step) return { state: 'unusable', why: 'projection-failed' };
  const labs = new Map();
  for (const o of PROFILE) {
    const q = ctx.project([point[0] + step[0] * o, point[1] + step[1] * o, point[2] + step[2] * o]);
    if (!q || !q.every(Number.isFinite)) return { state: 'unusable', why: 'projection-failed' };
    const lab = sampleLab(view, Math.round(q[0]), Math.round(q[1]), cache, ctx.work);
    if (!lab) return { state: 'unusable', why: 'out-of-frame' };
    labs.set(o, lab);
  }
  const grad = (k) => {
    const a = labs.get(k - 1), b = labs.get(k + 1);
    return a && b ? deltaE(a, b) : 0;
  };
  let edgeDelta = 0, peak = 0;
  for (const k of [-2, -1, 0, 1, 2]) {
    const g = grad(k);
    if (g > edgeDelta) { edgeDelta = g; peak = k; }
  }
  // 对照取「剖面其余位置的局部梯度中位数」：既避开邻近的另一条真边，又不会被平滑曲面骗过。
  const wing = [];
  for (let k = -9; k <= 9; k++) if (Math.abs(k) >= 3) wing.push(grad(k));
  const control = median(wing);
  if (!Number.isFinite(edgeDelta) || !Number.isFinite(control)) return { state: 'unusable', why: 'degenerate' };
  // 预测的边必须落在预测位置上（峰在 ±1 像素内）：旁边 2 像素外的另一条边不算这条边的证据。
  if (edgeDelta >= EDGE_MIN && edgeDelta >= CONTROL_RATIO * control && Math.abs(peak) <= 1) {
    return { state: 'edge', edgeDelta, control };
  }
  if (edgeDelta <= FLAT_MAX) return { state: 'flat', edgeDelta, control };
  return { state: 'unclear', edgeDelta, control };
}

/** 观察 × 断言 → 记分位置。 */
function judge(claim, observation) {
  if (observation === 'unusable') return 'unusable';
  if (observation === 'unclear') return 'ambiguous';
  if (claim === 'edge') return observation === 'edge' ? 'matched' : 'mismatched';
  return observation === 'flat' ? 'matched' : 'mismatched'; // claim === 'none'
}

/** 3×3 窗口的前景点数；越界返回 -1。 */
function maskWindow(view, px, py) {
  const { w, h, mask } = view;
  if (px < 1 || py < 1 || px >= w - 1 || py >= h - 1) return -1;
  let n = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) n += mask[(py + dy) * w + px + dx] ? 1 : 0;
  return n;
}

/** 该像素附近同时有前景和背景吗——只有落在轮廓上的差异点才谈得上「这里该不该有料」。 */
function nearMaskEdge(view, px, py, radius) {
  const { w, h, mask } = view;
  let fg = 0, bg = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const x = px + dx, y = py + dy;
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      if (mask[y * w + x]) fg++; else bg++;
    }
  }
  return fg > 0 && bg > 0;
}

/**
 * 足迹差异点的观察：这里的前景该不该有料。
 * 只有「落在轮廓上」且「视线前后都没有别的实体」时，掩膜才说得清归属；否则不可判。
 */
function observeRegion(ctx, view, point) {
  const q = ctx.project(point);
  if (!q.every(Number.isFinite)) return { state: 'unusable', why: 'projection-failed' };
  const px = Math.round(q[0]), py = Math.round(q[1]);
  const window = maskWindow(view, px, py);
  if (window < 0) return { state: 'unusable', why: 'out-of-frame' };
  if (gridBlocked(ctx, point, 1)) return { state: 'unusable', why: 'occluded' };
  if (!nearMaskEdge(view, px, py, NEAR_EDGE_PX)) return { state: 'unusable', why: 'off-contour' };
  if (window === 9) return { state: 'fg' };
  if (window === 0) return { state: 'bg' };
  return { state: 'mixed' };
}

/**
 * 差异点断言 × 掩膜观察 → 记分位置。
 * `surface` 被「背景」否证是无条件的（那里什么都没有，本方实体不可能在）；
 * `empty` 被「前景」否证则要排除「别的实体挡在那儿」的情况。
 */
function regionVerdict(claim, observed, behind) {
  if (observed.state === 'unusable') return 'unusable';
  if (observed.state === 'mixed') return 'ambiguous';
  if (claim === 'surface') return observed.state === 'fg' ? 'matched' : 'mismatched';
  if (observed.state === 'bg') return 'matched';
  return behind ? 'ambiguous' : 'mismatched';
}

// ── 主判据 ──────────────────────────────────────────────────────────────────

function evaluate(input) {
  const { grid, catalog, candidate } = input ?? {};
  if (!grid || typeof grid.get !== 'function' || typeof grid.idx !== 'function'
    || typeof grid.projectVoxelToView !== 'function' || !Array.isArray(grid.colorViews)
    || !Number.isSafeInteger(grid.xStuds) || !Number.isSafeInteger(grid.yPlates)
    || !Number.isSafeInteger(grid.zStuds) || grid.xStuds < 1 || grid.yPlates < 1 || grid.zStuds < 1) {
    return result('invalid-input');
  }
  if (!catalog || typeof catalog.parts !== 'object' || !catalog.parts) return result('invalid-input');
  if (!candidate || typeof candidate !== 'object') return result('invalid-candidate');
  const base = shapesOf(candidate.original?.parts, catalog);
  const alt = shapesOf(candidate.alternative?.parts, catalog);
  if (!base || !alt) return result('invalid-candidate');

  const baseCells = new Set();
  const altCells = new Set();
  for (const part of candidate.original.parts) {
    const cells = partCellIndices(part, catalog.parts[part.part], grid);
    if (!cells) return result('invalid-candidate');
    for (const i of cells) baseCells.add(i);
  }
  for (const part of candidate.alternative.parts) {
    const cells = partCellIndices(part, catalog.parts[part.part], grid);
    if (!cells) return result('invalid-candidate');
    for (const i of cells) altCells.add(i);
  }
  // 占据必须逐格相等：不是「同位置换方案」的候选，本模块无权重判它为「更像照片」。
  if (baseCells.size !== altCells.size || [...baseCells].some((i) => !altCells.has(i))) {
    return result('occupancy-mismatch');
  }
  if (sameGeometry(base, alt)) return result('no-geometric-difference');

  // 证据机位：以候选声明的顺序为准，只取真正带像素的。
  const wanted = Array.isArray(candidate.views) ? candidate.views : [];
  const ids = [];
  for (const view of wanted) {
    const id = typeof view?.photoId === 'string' ? view.photoId : null;
    if (!id || ids.includes(id)) continue;
    const found = grid.colorViews.find((v) => v?.photoId === id);
    if (found && usableView(found)) ids.push(id);
    if (ids.length >= MAX_VIEWS) break;
  }
  if (!ids.length) return result('no-view-data');
  const views = ids.map((id) => grid.colorViews.find((v) => v.photoId === id));

  const owned = new Set([...baseCells, ...altCells]);
  const plain = scoreShapes({ grid, owned, base, alt, views });
  // 件数与截面同时改变 = 证据混用：中间那条缝既能由「拆件」产生、又能由「圆方」产生，
  // 而两者在正侧平视下投影不可区分。这类候选只认**形状专用**对照：拿**分件那一侧**的布局
  // （缝 / 凸点 / 位置 / 颜色 / 件数全都不动），只把截面翻过来比一次，绝不用接缝去推断截面。
  const confound = sectionConfound(candidate, base, alt);
  if (!confound) return publish(plain);
  const layout = confound.multi === 'alt' ? alt : base;
  if (!sectionTestable(layout)) {
    // 分件布局本身没法定义「另一个截面」（非方形足迹 / 一件一个截面）：形状问题无从测起。
    return publish({ ...plain, measurable: false, supported: false, reason: 'section-not-testable' }, confound, plain);
  }
  const other = flipSection(layout);
  // 对照的 alternative 永远是「候选替换方案的截面」：正增益 = 照片更支持要换成的那个截面。
  const shapeOnly = confound.multi === 'alt'
    ? scoreShapes({ grid, owned, base: other, alt: layout, views })
    : scoreShapes({ grid, owned, base: layout, alt: other, views });
  return publish(shapeOnly, confound, plain);
}

/** 判定「既改件数又改截面」：件数不同，且两侧（唯一的）截面不同。 */
function sectionConfound(candidate, base, alt) {
  const countBase = candidate.original.parts.length;
  const countAlt = candidate.alternative.parts.length;
  if (countBase === countAlt) return null;
  const sig = (shapes) => [...new Set(shapes.map((s) => (s.round ? 'r' : 'b')))].sort().join('');
  const from = sig(base), to = sig(alt);
  if (from === to) return null;
  return { parts: [countBase, countAlt], sections: [from, to], multi: countAlt > countBase ? 'alt' : 'base' };
}

/** 分件布局必须件件方形足迹、且整侧只有一种截面，「换成另一截面」才有意义。 */
function sectionTestable(shapes) {
  if (!shapes.length) return false;
  if (new Set(shapes.map((s) => (s.round ? 'r' : 'b'))).size !== 1) return false;
  return shapes.every((s) => Math.abs((s.x1 - s.x0) - (s.z1 - s.z0)) < 1e-9);
}

/** 同一布局只把截面翻过来：凸点、位置、颜色、件数、缝都原样不变。 */
function flipSection(shapes) {
  return shapes.map((shape) => ({ ...shape, round: shape.round !== true }));
}

/** 内部评分结果 → 公开回包；不可测一律分数 0.5 / 增益 0（既有读数不得冒充证据）。 */
function publish(core, confound = null, confounded = null) {
  const diagnostics = confound
    ? { ...core.diagnostics, confound: { ...confound, shapeOnly: true, confoundedGain: fin(confounded?.gain ?? 0) } }
    : { ...core.diagnostics, confound: null };
  if (!core.measurable) return result(core.reason, { diagnostics });
  return {
    ...result(core.reason, { scores: core.scores, diagnostics }),
    measurable: true,
    supported: core.supported,
    views: core.usedViews,
  };
}

/** 核心评分：两个**已成形的**方案在同一批机位上的像素证据对比。 */
function scoreShapes({ grid, owned, base, alt, views }) {
  const state = {
    points: 0,
    claims: { edge: 0, none: 0, surface: 0, empty: 0, neutral: 0 },
    observations: { edge: 0, flat: 0, unclear: 0, unusable: 0 },
    flips: 0,
    measured: 0,
    whys: new Set(),
    viewStates: [],
    usedViews: 0,
  };
  // 每个 (方案, 采样点) 的跨机位票数；每个机位各自的记分（用来判「视角之间是否自相矛盾」）。
  const records = new Map();
  const perView = [];
  const regions = regionPoints(base, alt); // 与机位无关，整题只算一次

  for (const view of views) {
    const dir = view.cam.dir.slice(0, 3).map(Number);
    const noteView = (measured = 0) => state.viewStates.push({ photoId: view.photoId, measured });
    if (!dir.every(Number.isFinite)) { noteView(); continue; }
    // 画面本身没内容的机位一律不算证据：全空掩膜 / 单色无对比图。
    const content = viewContent(view);
    if (!content.foreground) { state.whys.add('no-foreground'); noteView(); continue; }
    if (content.colors <= 1) { state.whys.add('no-contrast'); noteView(); continue; }
    const ctx = { grid, owned, dir, project: (p) => grid.projectVoxelToView(p[0], p[1], p[2], view, (t) => t), work: { n: 0 } };
    if (!discriminating(base, alt, ctx, dir)) { state.whys.add('indistinguishable'); noteView(); continue; }
    const cache = new Map();
    const local = pair();
    let measured = 0;

    // 采样点：两个方案的预测曲线按「世界位置 + 边缘切线」合并去重，同一处保留两边的断言。
    const pooled = new Map();
    for (const [owner, shapes] of [[0, base], [1, alt]]) {
      const curves = curvePoints(shapes, dir);
      const stride = Math.max(1, Math.ceil(curves.length / (MAX_POINTS / 2)));
      for (let i = 0; i < curves.length; i += stride) {
        const point = curves[i];
        const key = `${point.p.map((v) => v.toFixed(3)).join(',')}|${point.tangent.map((v) => v.toFixed(1)).join(',')}`;
        const entry = pooled.get(key) ?? { p: point.p, tangent: point.tangent, claims: [null, null] };
        entry.claims[owner] = 'edge';
        pooled.set(key, entry);
      }
    }
    for (const entry of pooled.values()) {
      // 另一方案在同一像素上的断言：有边 / 平滑面 / 什么都不说（中性 = 中性票，不加分也不扣分）。
      for (const [side, shapes] of [[0, base], [1, alt]]) {
        if (!entry.claims[side]) entry.claims[side] = ownClaim(shapes, entry.p, dir);
      }
    }
    // 足迹差异（圆 vs 方同占地时唯一真正分开的地方）：断言「这里该不该有料」，由前景掩膜裁决。
    for (const point of regions) {
      const key = `region|${point.p.map((v) => v.toFixed(3)).join(',')}`;
      if (!pooled.has(key)) pooled.set(key, point);
    }

    for (const entry of pooled.values()) {
      // 只统计**两个方案说法不同**的位置：都断言同样东西的地方对「换不换」不构成证据，
      // 计进来只会按点数稀释真正的差异（圆方同占地时，绝大多数边恰好重合）。
      if (entry.claims[0] === entry.claims[1]) continue;
      state.points++;
      for (const claim of entry.claims) state.claims[claim ?? 'neutral'] = (state.claims[claim ?? 'neutral'] ?? 0) + 1;
      const observed = entry.kind === 'region'
        ? observeRegion(ctx, view, entry.p)
        : observe(ctx, view, entry.p, entry.tangent, cache);
      const observedState = entry.kind === 'region'
        ? (observed.state === 'fg' ? 'edge' : observed.state === 'bg' ? 'flat' : observed.state)
        : observed.state;
      state.observations[observedState] = (state.observations[observedState] ?? 0) + 1;
      if (observed.state === 'unusable') {
        if (observed.why) state.whys.add(observed.why);
        continue;
      }
      measured++;
      // 「empty 断言被前景否证」要先排除**不属于这两个候选方案**的实体挡在纵深里：
      // 候选自己在那里与否正是本题要判的东西，不能拿它当「归属不明」。
      const behind = entry.kind === 'region' && observed.state === 'fg' && gridBlocked(ctx, entry.p, -1);
      for (const [side, claim] of [['base', entry.claims[0]], ['alt', entry.claims[1]]]) {
        // 无断言 = 中性：这一处对两边都不构成证据，按 0.5 计入（两边同一起点，不会偏袒「断言更少」的一方）。
        const verdict = !claim ? 'ambiguous'
          : entry.kind === 'region' ? regionVerdict(claim, observed, behind) : judge(claim, observed.state);
        local[side][verdict]++;
        const key = `${side}|${entry.p.map((v) => v.toFixed(3)).join(',')}`;
        const rec = records.get(key) ?? { matched: 0, mismatched: 0, ambiguous: 0 };
        rec[verdict]++;
        records.set(key, rec);
      }
    }
    if (measured) state.usedViews++;
    state.measured += measured;
    noteView(measured);
    perView.push({ photoId: view.photoId, measured, base: local.base, alt: local.alt });
  }

  // 同一采样点在不同机位给出相反结论 → 该点本身不可信，整点按含糊计（既不采纳也不否决）。
  const score = pair();
  const perSide = { base: new Map(), alt: new Map() };
  for (const [key, rec] of records) {
    const side = key.startsWith('base|') ? 'base' : 'alt';
    const t = perSide[side];
    if (rec.matched > 0 && rec.mismatched > 0) {
      state.flips++;
      t.set('ambiguous', (t.get('ambiguous') ?? 0) + rec.matched + rec.mismatched + rec.ambiguous);
      continue;
    }
    for (const verdict of ['matched', 'mismatched', 'ambiguous']) {
      if (rec[verdict]) t.set(verdict, (t.get(verdict) ?? 0) + rec[verdict]);
    }
  }
  for (const side of ['base', 'alt']) {
    for (const verdict of ['matched', 'mismatched', 'ambiguous']) score[side][verdict] = perSide[side].get(verdict) ?? 0;
  }

  const rate = (t) => {
    const total = t.matched + t.mismatched + t.ambiguous;
    return total ? (t.matched + 0.5 * t.ambiguous) / total : 0.5;
  };
  const scores = { base: clamp01(rate(score.base)), alt: clamp01(rate(score.alt)) };
  const clear = score.base.matched + score.base.mismatched + score.alt.matched + score.alt.mismatched;
  const measurable = state.measured >= MIN_POINTS && clear >= MIN_CLEAR;

  // 视角冲突：有足够证据的两个机位对「哪边更像照片」给出相反方向（而不是某一点的读数抖动）。
  const judgements = perView
    .filter((v) => v.measured >= MIN_CLEAR
      && v.base.matched + v.base.mismatched >= 2 && v.alt.matched + v.alt.mismatched >= 2)
    .map((v) => ({ photoId: v.photoId, gain: rate(v.alt) - rate(v.base) }));
  let conflicts = 0;
  for (let i = 0; i < judgements.length; i++) {
    for (let j = i + 1; j < judgements.length; j++) {
      const floor = GAIN_MIN / 3; // 有实质方向的机位之间才谈得上「相反」
      if (judgements[i].gain * judgements[j].gain < 0
        && Math.abs(judgements[i].gain) >= floor && Math.abs(judgements[j].gain) >= floor) conflicts++;
    }
  }

  const diagnostics = {
    points: state.points,
    measured: state.measured,
    claims: state.claims,
    observations: state.observations,
    flips: state.flips,
    conflicts,
    viewStates: state.viewStates,
    viewGains: judgements.map((j) => ({ photoId: j.photoId, gain: fin(Number(j.gain.toFixed(4))) })),
    whys: [...state.whys].sort(),
  };
  const usedViews = state.usedViews;

  if (!measurable) {
    // 没有差异证据：机位本身没内容 / 两个方案的预测在这张照片上分不开 / 采样点全被挡住。
    const reason = state.whys.has('no-foreground') ? 'no-foreground'
      : state.whys.has('no-contrast') ? 'no-contrast'
        : state.whys.has('indistinguishable') ? 'indistinguishable'
          : state.whys.has('occluded') ? 'occluded'
            : state.whys.has('projection-failed') ? 'projection-failed' : 'insufficient-samples';
    return { measurable: false, supported: false, reason, scores, usedViews, diagnostics };
  }
  const gain = scores.alt - scores.base;
  const supported = conflicts === 0 && gain >= GAIN_MIN && scores.alt >= SCORE_MIN;
  const reason = conflicts > 0 ? 'view-conflict'
    : gain <= 0 ? 'no-gain'
      : !supported ? (gain < GAIN_MIN ? 'insufficient-contrast' : 'alternative-not-supported') : 'supported';
  return { measurable: true, supported, reason, scores, usedViews, diagnostics };
}

/**
 * 基于差异的独立照片证据评分。
 *
 * @param {object} input
 * @param {object} input.grid       获胜网格（`colorViews` + `projectVoxelToView`）
 * @param {object} input.catalog    MCP `cat`（只用 `parts` 的件族/尺寸/片高/凸点字段）
 * @param {object} input.candidate  `{ region, views, original:{kind,parts}, alternative:{kind,parts} }`
 * @returns {{measurable:boolean,supported:boolean,baselineScore:number,alternativeScore:number,
 *            gain:number,views:number,reason:string,diagnostics:object}}
 *          同步、可 JSON 序列化、分数恒为 [0,1] 的有限数；数据不足一律 `measurable:false`。
 */
export function scorePhotoEvidence(input = {}) {
  try {
    return evaluate(input ?? {});
  } catch (err) {
    return result('invalid-input', { diagnostics: { detail: String(err?.message ?? err).slice(0, 120) } });
  }
}
