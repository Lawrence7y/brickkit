/**
 * @fileoverview 静态非 90° 斜装子组件（subassemblies[].restAngle / mechanisms[].restAngle）纯几何变换核。
 * 提供统一的 3×3 旋转矩阵、世界坐标变换、OBB 包围盒变换、连接器位姿变换与 LDraw 矩阵导出变换。
 */
import { groupAngle, validGroupAxes } from '../group-axes.js';
import { PLATE, r6 } from './transforms.js';
import { copyConnectorOwner } from '../connectors/compatibility.js';

const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub3 = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross3 = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit3 = (v) => {
  const n = Math.hypot(v[0], v[1], v[2]);
  return n > 1e-12 ? [v[0] / n, v[1] / n, v[2] / n] : null;
};

const defaultFmt = (v) => {
  const n = Math.round(v * 1000) / 1000;
  return Object.is(n, -0) ? '0' : String(n);
};

/** 世界坐标 [x 格, y 片, z 格] → 米制格向量（y 乘 PLATE） */
export const toMetric3 = (pt) => [pt[0], pt[1] * PLATE, pt[2]];

/** 判定声明对象是否携带有效的非零静态旋转角 */
export function isAngledRestSpec(spec) {
  if (!spec || typeof spec !== 'object') return false;
  if (spec.type !== undefined && spec.type !== 'hinge' && spec.type !== 'subassembly') return false;
  if (typeof spec.restAngle !== 'number' || !Number.isFinite(spec.restAngle) || Math.abs(spec.restAngle) <= 1e-4) return false;
  if (!Array.isArray(spec.pivot) || spec.pivot.length !== 3 || !spec.pivot.every((v) => typeof v === 'number' && Number.isFinite(v))) return false;
  if (!Array.isArray(spec.axis) || spec.axis.length !== 3 || !spec.axis.every((v) => typeof v === 'number' && Number.isFinite(v))) return false;
  return spec.axis.some((v) => Math.abs(v) > 1e-9);
}

/** 收集模型里全部静态斜装声明（优先 mechanisms[].restAngle，随后 subassemblies[].restAngle） */
export function collectAngledSubassemblies(model) {
  const out = [];
  if (!model || typeof model !== 'object') return out;
  for (const m of model.mechanisms || []) {
    if (m && m.type === 'hinge' && isAngledRestSpec(m) && Array.isArray(m.parts) && m.parts.length) {
      const groups = m.groupAxes && validGroupAxes(m) ? m.groups : [m.parts];
      groups.forEach((parts, i) => {
        const { pivot, axis, travel } = groups === m.groups ? m.groupAxes[i] : m;
        const restAngle = groupAngle(m.range, travel, m.restAngle);
        if (Math.abs(restAngle) > 1e-4) out.push({ id: m.id ?? null, type: 'hinge', parts, pivot, axis, restAngle });
      });
    }
  }
  for (const s of model.subassemblies || []) {
    if (s && isAngledRestSpec(s) && Array.isArray(s.parts) && s.parts.length) {
      out.push({
        id: s.id ?? null,
        type: 'subassembly',
        parts: s.parts,
        pivot: s.pivot,
        axis: s.axis,
        restAngle: s.restAngle,
      });
    }
  }
  return out;
}

/** 构建 partId → 静态斜装声明映射表 */
export function buildPartToRestMap(model) {
  const map = new Map();
  for (const spec of collectAngledSubassemblies(model)) {
    for (const pid of spec.parts) {
      if (!map.has(pid)) map.set(pid, spec);
    }
  }
  return map;
}

/** 米制坐标系下的 3×3 右手旋转矩阵（行优先存储，det = +1） */
export function subassemblyRotationMatrix(axis, deg) {
  const u = unit3(toMetric3(axis));
  if (!u) return null;
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const t = 1 - c;
  const [x, y, z] = u;
  return [
    [t * x * x + c, t * x * y - s * z, t * x * z + s * y],
    [t * x * y + s * z, t * y * y + c, t * y * z - s * x],
    [t * x * z - s * y, t * y * z + s * x, t * z * z + c],
  ];
}

/** 3×3 矩阵乘以 3 维向量 */
export function rotateVec3(R, v) {
  return [
    R[0][0] * v[0] + R[0][1] * v[1] + R[0][2] * v[2],
    R[1][0] * v[0] + R[1][1] * v[1] + R[1][2] * v[2],
    R[2][0] * v[0] + R[2][1] * v[1] + R[2][2] * v[2],
  ];
}

/** 绕世界转轴旋转一点（[x 格, y 片, z 格]），返回同单位坐标 */
export function rotatePointAboutPivot(pivot, axis, deg, pt) {
  const pv = toMetric3(pivot);
  const ax = toMetric3(axis);
  const u = unit3(ax);
  if (!u) return pt.slice();
  const v = sub3(toMetric3(pt), pv);
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  const d = dot3(u, v);
  const cr = cross3(u, v);
  return [
    r6(pv[0] + v[0] * c + cr[0] * s + u[0] * d * (1 - c)),
    r6((pv[1] + v[1] * c + cr[1] * s + u[1] * d * (1 - c)) / PLATE),
    r6(pv[2] + v[2] * c + cr[2] * s + u[2] * d * (1 - c)),
  ];
}

/** 世界 AABB 盒（x/z 格、y 片）→ 米制 OBB */
export function boxToMetricObb(b) {
  return {
    c: [(b.x0 + b.x1) / 2, ((b.y0 + b.y1) / 2) * PLATE, (b.z0 + b.z1) / 2],
    axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
    h: [(b.x1 - b.x0) / 2, ((b.y1 - b.y0) / 2) * PLATE, (b.z1 - b.z0) / 2],
  };
}

/** 米制 OBB → 世界外接 AABB（x/z 格、y 片） */
export function obbToAabb(obb) {
  const ex = Math.abs(obb.axes[0][0]) * obb.h[0] + Math.abs(obb.axes[1][0]) * obb.h[1] + Math.abs(obb.axes[2][0]) * obb.h[2];
  const ey = Math.abs(obb.axes[0][1]) * obb.h[0] + Math.abs(obb.axes[1][1]) * obb.h[1] + Math.abs(obb.axes[2][1]) * obb.h[2];
  const ez = Math.abs(obb.axes[0][2]) * obb.h[0] + Math.abs(obb.axes[1][2]) * obb.h[1] + Math.abs(obb.axes[2][2]) * obb.h[2];
  return {
    x0: obb.c[0] - ex,
    x1: obb.c[0] + ex,
    y0: (obb.c[1] - ey) / PLATE,
    y1: (obb.c[1] + ey) / PLATE,
    z0: obb.c[2] - ez,
    z1: obb.c[2] + ez,
  };
}

/** 将零件世界包围盒按静态斜装声明变换到米制 OBB 数组 */
export function transformBoxesToObbs(boxes, spec) {
  const raw = Array.isArray(boxes) ? boxes : [];
  if (!isAngledRestSpec(spec)) return raw.map(boxToMetricObb);
  const pv = toMetric3(spec.pivot);
  const R = subassemblyRotationMatrix(spec.axis, spec.restAngle);
  if (!R) return raw.map(boxToMetricObb);
  const axes = [
    [R[0][0], R[1][0], R[2][0]],
    [R[0][1], R[1][1], R[2][1]],
    [R[0][2], R[1][2], R[2][2]],
  ];
  return raw.map((b) => {
    const rest = boxToMetricObb(b);
    const rel = sub3(rest.c, pv);
    const c = [
      pv[0] + axes[0][0] * rel[0] + axes[1][0] * rel[1] + axes[2][0] * rel[2],
      pv[1] + axes[0][1] * rel[0] + axes[1][1] * rel[1] + axes[2][1] * rel[2],
      pv[2] + axes[0][2] * rel[0] + axes[1][2] * rel[1] + axes[2][2] * rel[2],
    ];
    return { c, axes, h: rest.h };
  });
}

/** 将连接器世界位置按静态斜装声明旋转到静止角姿态（仅变换 pos，保持 dir/axis 与装配态同口径） */
export function transformConnectors(conn, spec) {
  if (!conn || !isAngledRestSpec(spec)) return conn;
  const pos = (pt) => rotatePointAboutPivot(spec.pivot, spec.axis, spec.restAngle, pt);
  return {
    studs: (conn.studs || []).map((s) => copyConnectorOwner(s, { ...s, pos: pos(s.pos) })),
    receptors: (conn.receptors || []).map((r) => copyConnectorOwner(r, { ...r, pos: pos(r.pos) })),
  };
}

/** 计算静态斜装声明在 LDraw 坐标系（LDU, +y 向下, +z 向后）下的 3×3 旋转矩阵与 LDU 枢轴 */
export function ldrawRestTransform(spec) {
  if (!isAngledRestSpec(spec)) return null;
  const R_metric = subassemblyRotationMatrix(spec.axis, spec.restAngle);
  if (!R_metric) return null;
  const R_ldr = [
    [R_metric[0][0], -R_metric[0][1], -R_metric[0][2]],
    [-R_metric[1][0], R_metric[1][1], R_metric[1][2]],
    [-R_metric[2][0], R_metric[2][1], R_metric[2][2]],
  ];
  const pv_ldr = [spec.pivot[0] * 20, -spec.pivot[1] * 8, -spec.pivot[2] * 20];
  return { R_metric, R_ldr, pv_ldr };
}

/** 把一条 LDraw type-1 零件行绕静态斜装声明的枢轴旋转 restAngle */
export function applyRestAngleToLdrawLine(line, spec, fmtFn = defaultFmt) {
  const xf = ldrawRestTransform(spec);
  if (!xf) return line;
  const t = String(line).trim().split(/\s+/);
  if (t.length < 15 || t[0] !== '1') return line;
  const px = Number(t[2]), py = Number(t[3]), pz = Number(t[4]);
  const mat = [
    [Number(t[5]), Number(t[6]), Number(t[7])],
    [Number(t[8]), Number(t[9]), Number(t[10])],
    [Number(t[11]), Number(t[12]), Number(t[13])],
  ];
  const rel = [px - xf.pv_ldr[0], py - xf.pv_ldr[1], pz - xf.pv_ldr[2]];
  const newPos = rotateVec3(xf.R_ldr, rel);
  t[2] = fmtFn(xf.pv_ldr[0] + newPos[0]);
  t[3] = fmtFn(xf.pv_ldr[1] + newPos[1]);
  t[4] = fmtFn(xf.pv_ldr[2] + newPos[2]);
  const newMat = [0, 1, 2].map((r) => [0, 1, 2].map((c) =>
    xf.R_ldr[r][0] * mat[0][c] + xf.R_ldr[r][1] * mat[1][c] + xf.R_ldr[r][2] * mat[2][c]
  ));
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) t[5 + r * 3 + c] = fmtFn(newMat[r][c]);
  }
  return t.join(' ');
}
