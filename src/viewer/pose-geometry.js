// src/viewer/pose-geometry.js
// 查看器 / 说明书共用的「实例级姿态几何」解析与失败口径。
//
// 背景：`window.__LDRAW_GEOM__.data` 的键是 poseGeometryKey(part, color, pose)——
//   站姿 = `part|color`，非站姿 = `part|color|pose=<id>`。
// 因此只要查表时**丢掉 pose**，非站姿件就会拿到站姿网格：几何看着正常、姿态是错的，
// 这正是 docs/60239-single-pass-policy.md §6「booklet 缓存键 part|color 丢失 pose」那条缺口。
//
// 本模块把这些判断收成纯函数，浏览器与 Node 都能 import（不依赖 THREE / DOM / fs）：
//   · poseKeyOf(p)                  → 查表键（唯一口径，viewer 与 booklet 都用它）
//   · resolvePoseGeometry(...)      → 命中 / 明确失败（绝不回退站姿网格）
//   · poseGeometryReport(...)       → 渲染前一次性统计「哪些实例缺姿态几何」
//
// 失败口径（对应任务书「viewer 缺姿态几何明确失败」）：
//   非站姿件查不到自己的键 → `{ ok:false, code:'pose-geometry-missing' }`。
//   调用方必须把它当错误：查看器写致命提示并拒绝渲染该实例，booklet 抛错终止生成。
//   **不允许**退到 `part|color` 的站姿几何——那就是「静默退站姿」。
//   站姿件查不到键时仍走既有的参数化回退（`fallback`），因为那是几何来源问题、不是姿态问题。

import * as THREE from 'three';
import { normalizePose, STANDING_POSE, poseGeometryKey } from '../core/part-pose.js';

/**
 * 探测用最小几何壳：真 BufferGeometry（THREE.Mesh 要求真几何），但不含任何官方 .dat 数据。
 * edges 必须是**空的** BufferGeometry：Booklet.makeGroup 会把它塞进 LineSegmentsGeometry，
 * 若给三角形位置会得到 NaN 半径并打印警告（探测本身仍正确，但会把噪声带进日志）。
 */
export function probeShell(tag = '') {
  const tri = () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    g.computeBoundingBox();
    return g;
  };
  const empty = () => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([], 3));
    return g;
  };
  const main = tri();
  return { main, edges: empty(), extras: [], bbox: main.boundingBox, fromLdraw: false, tag };
}

/** 查表键。未知 pose 原样拼进键（不抛错），由 validate 负责报未登记姿态。 */
export function poseKeyOf(p) {
  if (!p || typeof p !== 'object') throw new Error('poseKeyOf: 需要零件实例对象');
  let id;
  try { id = normalizePose(p.pose); } catch { id = String(p.pose); }
  return id === STANDING_POSE ? `${p.part}|${p.color}` : `${p.part}|${p.color}|pose=${id}`;
}

/** 实例是否声明了非站姿姿态（未知 pose 也算 declared：它同样不能拿站姿几何）。 */
export function isPosedInstance(p) {
  if (!p || p.pose === undefined || p.pose === null) return false;
  try { return normalizePose(p.pose) !== STANDING_POSE; } catch { return true; }
}

/** 规范化后的 pose id（站姿 → 'stand-v1'）。未知 pose 抛牌中文错，与 core 同口径。 */
export function poseIdOf(p) {
  return normalizePose(p && p.pose);
}

/**
 * 解析一个实例的烘焙几何。
 * @param {object} p            零件实例（需 part/color/pose）
 * @param {object} opts
 *   · data        baked.data（键 = poseGeometryKey）
 *   · build(key)  可选：从 baked[key] 构造 THREE 几何；返回 falsy 视为构建失败
 *   · standingFallback(p) 可选：站姿件的参数化回退（仅站姿会调用）
 * 返回：
 *   { ok:true, key, geometry, source:'ldraw' }
 *   { ok:true, key, geometry, source:'param-fallback' }         站姿参数化回退（既有行为）
 *   { ok:false, code:'pose-geometry-missing', key, pose, part, color, reason }
 *   { ok:false, code:'pose-geometry-unbuildable', ... }          键存在但构建失败（同样不许退站姿）
 */
export function resolvePoseGeometry(p, { data = null, build = null, standingFallback = null } = {}) {
  const key = poseKeyOf(p);
  const posed = isPosedInstance(p);
  const pose = posed ? poseIdOf(p) : STANDING_POSE;
  const baked = data ? data[key] : undefined;
  if (baked) {
    const geometry = build ? build(key, baked) : baked;
    if (geometry) return { ok: true, key, pose, geometry, source: 'ldraw' };
    return {
      ok: false, code: 'pose-geometry-unbuildable', key, pose, part: p.part, color: p.color,
      reason: `烘焙条目存在但无法构造 THREE 几何：${key}`,
    };
  }
  if (posed) {
    return {
      ok: false, code: 'pose-geometry-missing', key, pose, part: p.part, color: p.color,
      reason: `缺少姿态几何 ${key}（派生 .dat 未烘焙或缺失）；拒绝用站姿网格冒充姿态件`,
    };
  }
  if (typeof standingFallback === 'function') {
    const geometry = standingFallback(p);
    if (geometry) return { ok: true, key, pose, geometry, source: 'param-fallback' };
  }
  return {
    ok: false, code: 'pose-geometry-missing', key, pose, part: p.part, color: p.color,
    reason: `缺少站姿几何 ${key}，且没有可用的参数化回退`,
  };
}

/**
 * 渲染前体检：逐实例解析，归集姿态缺口。
 * 返回 { ok, posedCount, resolved, failures:[...], missingPoses:[{part,pose,key,instances[]}] }
 * `ok=false` 只由**非站姿**缺口导致（站姿参数化回退仍算 ok，保持既有行为）。
 */
export function poseGeometryReport(model, { data = null, probe = null } = {}) {
  const parts = (model && model.parts) || [];
  const failures = [];
  const missing = new Map();
  let posedCount = 0;
  for (const p of parts) {
    if (!p || p.part === undefined) continue;
    if (!isPosedInstance(p)) continue;
    posedCount++;
    const key = poseKeyOf(p);
    const hit = probe ? probe(p, key) : Boolean(data && data[key]);
    if (hit) continue;
    const pose = (() => { try { return poseIdOf(p); } catch { return String(p.pose); } })();
    failures.push({ id: p.id ?? null, part: p.part, color: p.color, pose, key, code: 'pose-geometry-missing' });
    const k = `${p.part}|${pose}`;
    if (!missing.has(k)) missing.set(k, { part: p.part, pose, key, instances: [] });
    missing.get(k).instances.push(p.id ?? null);
  }
  return {
    ok: failures.length === 0,
    posedCount,
    resolved: posedCount - failures.length,
    failures,
    missingPoses: [...missing.values()],
    method: '逐非站姿实例按 poseGeometryKey 查表；缺一即 ok:false（不允许回退站姿几何）',
  };
}

/**
 * 提供器是否真的「区分姿态」：对同一 (part,color) 分别以 pose 与站姿各取一次几何，
 * 返回同一个对象 = 提供器忽略了 pose（典型的 `(part) => partGeometry(part)` 参数化回退）。
 * 仅凭「返回值非空」判通过是不够的：参数化几何按件号缓存，姿态件会静默拿到站姿网格。
 */
export function providerDistinguishesPose(provider, { part, color, pose }) {
  if (typeof provider !== 'function') return { ok: false, reason: 'geometryFor 不是函数' };
  let withPose, standing;
  try {
    withPose = provider(part, color, pose);
    standing = provider(part, color, null);
  } catch (e) {
    return { ok: false, reason: `geometryFor 抛错：${e.message}` };
  }
  if (!withPose) return { ok: false, reason: `geometryFor(${part}, ${color}, ${pose}) 返回空` };
  if (withPose === standing) {
    return {
      ok: false,
      reason: `geometryFor 对 ${part}/${pose} 与站姿返回同一份几何（提供器忽略 pose）`,
      sameGeometry: true,
    };
  }
  return { ok: true, sameGeometry: false };
}

/**
 * booklet 姿态能力的**运行时**探测（替代 runner 里对源码做正则的 probeBookletPoseSupport）。
 *
 * 判据不是「源码里出现了 pose 字样」，而是真的建一遍几何组：
 *   对每个非站姿 (part,color,pose) 调 BookletClass 实例的 makeGroup(part,color,pose)，
 *   与 makeGroup(part,color,null) 比较 mesh.geometry 是否为**不同对象**。
 *   相同 → 缓存键丢了 pose（旧实现），如实判 unsupported；抛错同样判 unsupported。
 * 探针几何壳只需满足 Booklet.makeGroup 的最小读取面（edges.getAttribute / bbox），
 * 不构造真 THREE 几何，因此可在无 WebGL 的 Node 环境里运行。
 *
 * @param {object} o
 *   · BookletClass  必填，src/viewer/booklet.js 的 Booklet
 *   · model         必填，本轮模型（有 pose 件才有意义）
 *   · geometryFor   可选；默认按 (part,color,pose) 造可区分的假几何壳（不读盘）
 * 返回 { supported, required, posed, checked:[{part,pose,key,distinct}], reason, method }
 * 显式说明局限：它验证的是「booklet 侧缓存键与几何提供器是否按 pose 分开」，
 * 不验证美术效果；渲染结果仍需实跑 booklet。
 */
export function probeBookletPoseCapability({ BookletClass, model, geometryFor = null }) {
  const posed = [];
  for (const p of (model && model.parts) || []) {
    if (!p || !isPosedInstance(p)) continue;
    posed.push({ part: p.part, color: p.color, pose: (() => { try { return poseIdOf(p); } catch { return String(p.pose); } })(), key: poseKeyOf(p) });
  }
  if (!posed.length) {
    return { supported: true, required: false, posed: [], checked: [], reason: null, method: '模型无非站姿件，booklet 不需要姿态几何' };
  }
  if (typeof BookletClass !== 'function') {
    return { supported: false, required: true, posed, checked: [], reason: '未提供 Booklet 类', method: '运行时探测（缺 BookletClass）' };
  }
  const provider = geometryFor || ((part, color, pose) => probeShell(`${part}|${color}|${pose ?? 'stand'}`));
  const b = new BookletClass();
  // makeGroup 只需要材质表 / 线几何缓存，不需要 WebGL 上下文（与 test/v1-booklet-parity 同法）
  Object.assign(b, { mats: new Map(), lineMats: [], lineGeo: new WeakMap(), geometryCache: new Map() });
  b.geometryFor = provider;
  b.thumbs = new Map();
  const checked = [];
  let ok = true;
  for (const x of posed) {
    let distinct = false, error = null;
    try {
      const posedGroup = b.makeGroup(x.part, x.color, x.pose);
      const standGroup = b.makeGroup(x.part, x.color, null);
      distinct = posedGroup.mesh.geometry !== standGroup.mesh.geometry;
    } catch (e) { error = e.message; }
    if (!distinct) ok = false;
    checked.push({ part: x.part, pose: x.pose, key: x.key, distinct, error });
  }
  return {
    supported: ok && checked.every((c) => !c.error),
    required: true,
    posed,
    checked,
    reason: ok ? null : 'booklet 对姿态件与站姿返回同一网格（缓存键/提供器未区分 pose）',
    method: '运行时：Booklet.makeGroup(pose) 与 makeGroup(站姿) 的 mesh.geometry 必须是不同对象',
  };
}

export { poseGeometryKey, normalizePose, STANDING_POSE };
