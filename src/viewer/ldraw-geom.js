// LDraw 烘焙几何 → THREE BufferGeometry（浏览器侧；纯解析在 src/ldraw/loader.mjs）。
// 输入是 render --geom ldraw 嵌入的 window.__LDRAW_GEOM__.data["part|color"]：
// { groups: {色码: [x,y,z,...]三角形}, lines: {色码: [...]线段} }，坐标为 brickkit 本地框架
// （占地中心原点、底面 y=0、未旋转；rot/up 由调用方 baseMatrix 施加——与 geom.js partGeometry 同一约定）。
import * as THREE from 'three';

/**
 * 几何缓存的**变换版本号**。
 *
 * 为什么需要它：本地几何的顶点坐标取决于「安装基准面」（哪个 LDraw y 映射到本地 y=0）。
 * 本轮把基准面从「包围盒最低点 / 照抄目录」改成由结构不变量推导（src/ldraw/datum.mjs），
 * 同一个 part|color 的顶点因此**整体平移了不同的量**。缓存若不跟着作废，
 * 同一页面内先建过的件会继续用旧坐标（改完代码、页面看着没变——正是最难查的那种"没生效"）。
 *
 * 规则：凡是改变「本地几何坐标怎么算」的改动，都要递增这个号。
 * v1 = 底座中心/最低点归零那套；v2 = 结构不变量基准面（2026-10-31）。
 */
export const GEOM_TRANSFORM_VERSION = 2;

const cache = new Map();   // "v{版本}|part|color|实例色" → { main, edges, extras, bbox }（几何共享，Mesh 逐实例创建）

/** 这个几何缓存条目属于哪个变换版本（QA/调试用，让"缓存是否随版本失效"可机器核对）。 */
export function geometryCacheKeyOf(key, partColor) {
  return `v${GEOM_TRANSFORM_VERSION}|${key}|${partColor}`;
}
/** 当前缓存的版本分布（发现混版即说明有路径没过版本号）。 */
export function geometryCacheStats() {
  const byVersion = new Map();
  for (const k of cache.keys()) {
    const v = k.slice(0, k.indexOf('|'));
    byVersion.set(v, (byVersion.get(v) || 0) + 1);
  }
  return { size: cache.size, current: `v${GEOM_TRANSFORM_VERSION}`, byVersion: Object.fromEntries(byVersion) };
}

function faceGeo(arr) {
  if (!arr || !arr.length) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
  g.computeVertexNormals();
  g.computeBoundingBox();
  return g;
}
function lineGeo(map) {
  const flat = [];
  for (const arr of Object.values(map || {})) for (const v of arr) flat.push(v);
  if (!flat.length) return null;
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(flat, 3));
  return g;
}
const vcount = (g) => g.attributes.position.count;

/**
 * 构建零件本地几何集。返回 { main, edges, extras:[{geo, code}], bbox, fromLdraw:true }；
 * 无实体面（纯线框文件等）返回 null → 调用方回退参数化几何。
 * main = 与实例主色一致的组（没有则顶点数最多的组），其余面组进 extras（各自材质，随淡化切换）。
 *
 * 缓存键带 `GEOM_TRANSFORM_VERSION`：变换口径一变，旧顶点坐标立即失效（见该常量注释）。
 */
export function ldrawLocalGeometry(key, baked, partColor) {
  const ck = geometryCacheKeyOf(key, partColor);
  if (cache.has(ck)) return cache.get(ck);
  const entries = Object.keys(baked.groups || {})
    .map((c) => [c, faceGeo(baked.groups[c])])
    .filter((e) => e[1]);
  if (!entries.length) return null;
  const prim = String(partColor);
  let primary = entries.find(([c]) => c === prim);
  if (!primary) primary = entries.reduce((a, b) => (vcount(a[1]) >= vcount(b[1]) ? a : b));
  const extras = entries.filter((e) => e !== primary).map(([code, geo]) => ({ geo, code }));
  const bbox = new THREE.Box3();
  for (const [, g] of entries) bbox.union(g.boundingBox);
  let edges = lineGeo(baked.lines);
  if ((!edges || edges.attributes.position.count === 0) && primary[1]) {
    try { edges = new THREE.EdgesGeometry(primary[1], 28); } catch { /* ignore */ }
  }
  const out = { main: primary[1], edges: edges || new THREE.BufferGeometry(), extras, bbox, fromLdraw: true, transformVersion: GEOM_TRANSFORM_VERSION };
  cache.set(ck, out);
  return out;
}
