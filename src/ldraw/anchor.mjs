// src/ldraw/anchor.mjs
// 目录锚点（ldrawOrigin）的**纯函数**层：无 fs / 无 DOM，浏览器与 Node 共用。
//
// 为什么单独成模块：
//   · src/ldraw/loader.mjs 需要在烘焙入口按官方 .dat 自身几何判定「目录锚点是否误加高度」；
//   · src/core/core.js 的 ldrawLine / toLDraw 需要在**没有 .dat 文本**的场合（浏览器导出、
//     CLI 导出）得到与烘焙完全相同的锚点，否则导出的 MPD 里这 7 件会整体抬高 2 片（0.8 格）。
//   两者必须共享同一判定与同一常量，不能各写一份（那正是 docs/ldraw-anchor-fidelity-fix.md §7
//   记录的「渲染对了、导出仍错」残留）。
//
// 判定（三条同时成立才动，缺一不可）：
//   ① 目录声明了正的高度锚点（declaredStuds > ANCHOR_EPS，即 assumed top-origin）；
//   ② 官方 DAT 的实体底面已经落在 y≈0（|rawMinY| ≤ ANCHOR_EPS —— bottom-origin 口径）；
//   ③ 实体确实向上延伸（rawMaxY > ANCHOR_EPS，排除退化面/纯线框）。
//   修正量 = -declaredStuds，即撤掉目录误加的那段高度，令底面回到 DAT 自己的 y=0。
//
// 导出侧没有 .dat 文本，用 BOTTOM_ORIGIN_DAT_PARTS **静态表**替代 ②③：
//   · 该表是逐件实测结果（本仓库 catalog/ldraw|ldraw-full 的官方 .dat），不是按品类猜的；
//   · test/ldraw-anchor-fidelity.test.mjs 用 loader 的实测路径重扫一遍，断言「静态表 === 实测集合」，
//     任何目录/DAT 漂移都会让测试变红，而不是让导出悄悄错位。
//
// 明确不动的情况（防「一律把 minY 归零 / 居中」把接口搞错）：
//   · rawMinY < -EPS：标准砖 / 带下挂销轴件（18677/2444/4081b 等），底面本就在原点之下；
//   · rawMinY 在 0 与 declaredStuds 之间：真实中间锚点（92946 等），未证实不动；
//   · x/z 一律不参与：47456/76382/11303 的非对称几何质心偏移是连接点锚定的结果，不是错误。

/** 1 片高度（格）。与 src/core/core.js 的 PLATE 同值；测试断言两者相等，防止常量分叉。 */
export const PLATE = 0.4;

export const ANCHOR_EPS = 0.06;   // 格 ≈ 1.2 LDU，容纳官方 DAT 的取整/倒角噪声

/** 纯判定：返回需要施加的 y 修正量（格），0 = 不修正。参数均为「格」单位。 */
export function anchorYCorrection(declaredStuds, rawMinY, rawMaxY) {
  if (!(declaredStuds > ANCHOR_EPS)) return 0;
  if (Math.abs(rawMinY) > ANCHOR_EPS) return 0;
  if (!(rawMaxY > ANCHOR_EPS)) return 0;
  return -declaredStuds;
}

/**
 * 导出侧静态表：官方 DAT 以「零件底面」为原点建模、而精选目录按凸点顶面写了 h 的零件。
 * 每项都必须能由 loader 实测复现（见 test/ldraw-anchor-fidelity.test.mjs），
 * 不允许为了让某件「看起来对」而手加编号。
 */
export const BOTTOM_ORIGIN_DAT_PARTS = Object.freeze([
  '54200',   // Slope 30 1×1×2/3（cheese）：DAT 底面 y=0，实体向 -y 延伸
  '85984',   // Slope 30 1×2×2/3
  '93273',   // Slope Curved 1×4 Double
  '29119',   // Slope Curved 2×1
  '29120',   // Slope Curved 2×1（对称手性）
  '11477',   // Slope Curved 2×1
  '15068',   // Slope Curved 2×2
]);

/** 目录声明的锚点高度（片）。缺 ldrawOrigin[1] 时退回 def.h（与 ldrawLine 旧口径一致）。 */
export function declaredOriginPlates(def) {
  const o = def && def.ldrawOrigin;
  const v = Array.isArray(o) ? Number(o[1]) : NaN;
  if (Number.isFinite(v)) return v;
  const h = Number(def && def.h);
  return Number.isFinite(h) ? h : 0;
}

/** 导出侧的锚点修正量（格）：静态表命中且目录声明了正高度时 = -declaredStuds。 */
export function exportAnchorCorrection(part, def) {
  if (!BOTTOM_ORIGIN_DAT_PARTS.includes(String(part))) return 0;
  const declaredStuds = declaredOriginPlates(def) * PLATE;
  if (!(declaredStuds > ANCHOR_EPS)) return 0;
  return -declaredStuds;
}

/**
 * 导出 / 挂装行实际使用的目录锚点（单位：片，形状与 def.ldrawOrigin 相同）：
 * 站姿标准件原样返回；静态表命中件把 y 分量撤到 0（= loader 烘焙后的同一框架）。
 * x/z 永不改动。
 */
export function effectiveLdrawOrigin(part, def) {
  const o = Array.isArray(def && def.ldrawOrigin) ? def.ldrawOrigin : [0, declaredOriginPlates(def), 0];
  const corr = exportAnchorCorrection(part, def);
  if (!corr) return o;
  return [o[0] || 0, (Number(o[1]) || 0) + corr / PLATE, o[2] || 0];
}
