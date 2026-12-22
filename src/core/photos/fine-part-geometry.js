/**
 * Phase 42B: 精细 LDraw 三角面几何装载与世界坐标变换（真实官方 DAT，绝不用方盒冒充）。
 *
 * 本模块只负责「几何」这件事：
 *   · 通过 src/ldraw/loader.mjs 的 buildPart/createResolver 读取仓库内官方 .dat 实体三角面
 *     （含子文件递归、BFC/INVERTNEXT 绕组、anchor 修正与派生 pose .dat；缺 DAT 返回 null，
 *     绝不静默回退成站立网格或方盒）；
 *   · 把本地三角形顶点经 src/core/geom/transforms.js 的 partCenter + rotateLocalVec
 *     施加 at/rot/up/snot/侧装，得到世界坐标（x/z 格、y 片），y 再乘 PLATE 变成与
 *     `visibility.computeFrame` 完全一致的「米制格」单位；
 *   · 缓存的是**本地**几何（按 part|color|pose 键），世界变换按实例单独施加，
 *     避免把不同实例的 at/rot/up 混进缓存。
 *
 * 纯同步、确定性、零写盘、零网络。任何超出预算/无法解析的姿态都返回显式 reason，
 * 由上层判为不可用（fail closed），不产生半真半假的几何。
 */

import { createResolver, buildPart, LDRAW_ROOTS } from '../../ldraw/loader.mjs';
import { normalizePose } from '../part-pose.js';
import { localToWorld, partCenter, rotateLocalVec } from '../geom/transforms.js';
import { PLATE } from '../core.js';

export const FINE_GEOMETRY_LIMITS = Object.freeze({
  /** 单件三角面上限（真实官方库最大件远低于此，触界即视为预算截断）。 */
  maxTrianglesPerPart: 20_000,
  /** 整机（基线或候选）三角面总和上限。 */
  maxTrianglesPerModel: 200_000,
  /** 本地几何缓存条目上限（超出后不再新增缓存，但计算仍正确）。 */
  maxCachedLocalParts: 256,
  /** 参与投影的零件实例上限。 */
  maxParts: 256,
});

/**
 * buildPart 的错误计数一旦非零，说明 DAT 子文件缺失/循环/过深/行非法，几何不完整，
 * 绝不能当完整几何使用。返回的 reason 为**通用码**（不含文件名/路径），计数只报数字。
 */
const BUILD_ERROR_STATS = Object.freeze([
  ['missingFiles', 'ldraw-missing-subfiles'],
  ['cycles', 'ldraw-cycles'],
  ['tooDeep', 'ldraw-too-deep'],
  ['malformed', 'ldraw-malformed-lines'],
]);

/**
 * 保守校验 buildPart 结果：任一错误计数非零、或三角面坐标含非有限值/不完整一条，
 * 都返回显式 reason（失败关闭）。只输出数字计数与通用码，绝不携带 DAT 文件名/路径。
 * @returns {{ok:boolean, reason:string|null, counts:object}}
 */
function validateBuiltGeometry(built, maxTrianglesPerPart) {
  const stats = built && built.stats && typeof built.stats === 'object' ? built.stats : {};
  const counts = {};
  for (const [field, code] of BUILD_ERROR_STATS) {
    const v = stats[field];
    if (Number.isInteger(v) && v > 0) counts[field] = v;
    if (!Number.isInteger(v) || v < 0) {
      return { ok: false, reason: 'ldraw-invalid-stats', counts: {} };
    }
  }
  if (Object.keys(counts).length) {
    // 按固定优先级取第一个原因，确定性；不读取 built.notes（其中含文件名，会泄露路径信息）。
    const first = BUILD_ERROR_STATS.find(([f]) => counts[f] > 0);
    return { ok: false, reason: first ? first[1] : 'ldraw-incomplete-geometry', counts };
  }

  const groups = built && built.groups && typeof built.groups === 'object' ? built.groups : null;
  if (!groups) return { ok: false, reason: 'ldraw-no-groups', counts };
  let triangles = 0;
  for (const arr of Object.values(groups)) {
    if (!Array.isArray(arr) || arr.length === 0) continue;
    if (arr.length % 9 !== 0) return { ok: false, reason: 'ldraw-incomplete-coordinates', counts };
    for (let i = 0; i < arr.length; i++) {
      if (typeof arr[i] !== 'number' || !Number.isFinite(arr[i])) {
        return { ok: false, reason: 'ldraw-nonfinite-coordinates', counts };
      }
    }
    triangles += arr.length / 9;
  }
  if (triangles === 0) return { ok: false, reason: 'no-geometry', counts };
  if (!Number.isInteger(maxTrianglesPerPart) || maxTrianglesPerPart < 1) {
    return { ok: false, reason: 'invalid-triangle-budget', counts };
  }
  if (triangles > maxTrianglesPerPart) {
    return { ok: false, reason: 'triangles-budget-exceeded', counts: { ...counts, triangles } };
  }
  counts.triangles = triangles;
  if (Number.isInteger(stats.files) && stats.files > 0) counts.files = stats.files;
  return { ok: true, reason: null, counts };
}

const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

/**
 * 检测模型里无法用「每实例静态矩阵」正确表达的运动件姿态。
 * visibility.collectGeometry 对这类件走 OBB 外接 AABB（保守），但精细三角面必须逐面旋转，
 * 不能套用同一近似；凡是声明了非零 restAngle/angle 的机关/子组件一律判为不支持。
 * @returns {string[]} 人类可读原因（空数组=支持）
 */
export function unsupportedPoseReasons(model) {
  const reasons = [];
  if (!model || typeof model !== 'object') return ['invalid-model'];
  const checkList = (list, label) => {
    if (!Array.isArray(list)) return;
    for (const s of list) {
      if (!s || typeof s !== 'object') continue;
      const angle = s.restAngle ?? s.angle ?? 0;
      if (isFiniteNum(angle) && Math.abs(angle) > 1e-4) {
        reasons.push(`${label}-angle-unsupported`);
      }
    }
  };
  checkList(model.mechanisms, 'mechanism');
  checkList(model.subassemblies, 'subassembly');
  return [...new Set(reasons)];
}

/**
 * 创建一个本地 DAT 几何提供者。只读取仓库内官方/派生 DAT（经 createResolver），
 * 不联网、不写盘。缓存本地三角面，世界变换按实例施加。
 */
export function createFineGeometryProvider(catalog, opts = {}) {
  const resolve = opts.resolve || createResolver(opts.roots || LDRAW_ROOTS);
  const catalogParts = catalog && typeof catalog === 'object' && catalog.parts && typeof catalog.parts === 'object'
    ? catalog.parts
    : catalog;
  const limits = { ...FINE_GEOMETRY_LIMITS, ...(opts.limits || {}) };
  const cache = new Map();

  /** 取实例定义（目录件号 → def）。目录形状兼容 { parts } 与裸表。 */
  function defFor(part) {
    if (!catalogParts || typeof catalogParts !== 'object') return null;
    return catalogParts[String(part?.part ?? '')] || null;
  }

  /**
   * 本地三角面（扁平 9 浮点/三角形），键 = part|color|pose。
   * @returns {{triangles:Float64Array|null, reason:string|null, stats?:object}}
   */
  function localTrianglesFor(part) {
    const pose = normalizePose(part?.pose);
    const key = `${String(part?.part ?? '')}\u0000${String(part?.color ?? '')}\u0000${pose}`;
    if (cache.has(key)) return cache.get(key);

    let entry;
    const def = defFor(part);
    if (!def) {
      entry = { triangles: null, reason: 'missing-catalog-def' };
    } else if (def.occupies === false) {
      entry = { triangles: null, reason: 'no-geometry' };
    } else {
      try {
        const built = buildPart({
          partId: String(part.part),
          color: part.color,
          def,
          resolve,
          pose: part.pose,
        });
        if (!built) {
          entry = { triangles: null, reason: 'missing-dat' };
        } else {
          const check = validateBuiltGeometry(built, limits.maxTrianglesPerPart);
          if (!check.ok) {
            // 只携带通用 reason 码与数字计数；绝不把 built.notes（含 stud.dat 文件名）带入报告。
            entry = { triangles: null, reason: check.reason, stats: { ...check.counts, pose: built.pose || pose } };
          } else {
            const flat = [];
            for (const arr of Object.values(built.groups)) {
              for (let i = 0; i + 8 < arr.length; i += 9) {
                for (let k = 0; k < 9; k++) flat.push(arr[i + k]);
              }
            }
            entry = {
              triangles: Float64Array.from(flat),
              reason: null,
              stats: { ...check.counts, pose: built.pose || pose },
            };
          }
        }
      } catch (err) {
        entry = { triangles: null, reason: 'geometry-error' };
      }
    }
    if (cache.size < limits.maxCachedLocalParts) cache.set(key, entry);
    return entry;
  }

  /**
   * 实例的**世界**三角面（米制格：x/z 格、y = 世界片 × PLATE）。
   * @returns {{triangles:Float64Array|null, reason:string|null, stats?:object}}
   */
  function worldTrianglesFor(part) {
    const local = localTrianglesFor(part);
    if (!local.triangles) return { triangles: null, reason: local.reason, stats: local.stats };
    const def = defFor(part);
    if (!def) return { triangles: null, reason: 'missing-catalog-def' };
    const center = partCenter(part, def);
    const rot = part.rot ?? 0;
    const up = part.up || '+y';
    const src = local.triangles;
    const out = new Float64Array(src.length);
    for (let i = 0; i + 8 < src.length; i += 9) {
      for (let k = 0; k < 3; k++) {
        const lx = src[i + k * 3];
        const ly = src[i + k * 3 + 1];
        const lz = src[i + k * 3 + 2];
        const [wx, wyPlates, wz] = localToWorldFast(center, def, lx, ly, lz, rot, up);
        out[i + k * 3] = wx;
        out[i + k * 3 + 1] = wyPlates * PLATE;
        out[i + k * 3 + 2] = wz;
      }
    }
    return { triangles: out, reason: null, stats: local.stats };
  }

  return {
    defFor,
    localTrianglesFor,
    worldTrianglesFor,
    get cacheSize() { return cache.size; },
    limits,
  };
}

/** localToWorld 的等价快速版：预先算好 center，避免逐顶点重复解析 def/位姿。 */
function localToWorldFast(center, def, lx, ly, lz, rot, up) {
  const [wx, wy, wz] = rotateLocalVec(lx, ly, lz, rot, up);
  return [center[0] + wx, center[1] + wy / PLATE, center[2] + wz];
}

/* localToWorld 仅为文档/测试对照保留引用：世界坐标口径必须与 transforms.js 完全一致。 */
export { localToWorld };
