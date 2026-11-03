// 门销/销座接口区的三态残余判定（代理层，纯函数，由报告层注入 validate）。
//
// 规范见 audit/mech-groups-20261102/NEXT-door-interface-design.md（v2）第二节：
//   残余 = { (P ∩ F*) \ A ,  D ∩ F* }
//     P  = 授权销圆柱（r=0.15 格）
//     F* = 门框梁实心盒 F 扣掉孔腔 H（H: r=0.125 格，轴向区间来自 primitive）
//     A  = 允许过盈补偿：以孔轴为心、半径 ∈ [rHole, rAllowed] 且轴向覆盖孔深的环带 ∩ P
//     D  = 门板/窗格/把手等其余代理（不享受 A）
//
// 判据真相：**0.075 是长度**，不能用体积或布尔命中相减。所以这里对「盒 × 圆柱」做区间细分，
// 只产出三种结论：'empty'（残余为空，可放行）/ 'volume'（有体积残余，必须报穿透）/ 'undecided'
// （细到上限仍未定，**不得静默通过**，由调用方作为 incomplete/undecided 报出）。
//
// 数值口径：eps 是**显式声明的数值容差**（不是第二个物理容差）。格子细到 < eps 时按「边界带视为允许」定案，
// 因此正常几何不会留在 undecided；depth 上限只是防病态输入死循环。

const EPS = 1e-3;          // 数值容差（格）
const MAX_DEPTH = 24;      // 防死循环上限（正常会在格子 < eps 时提前定案）

/** 点到轴对齐矩形的最近距离（点在矩形内为 0） */
function distToRect(cx, cz, r) {
  const dx = Math.max(r.x0 - cx, 0, cx - r.x1);
  const dz = Math.max(r.z0 - cz, 0, cz - r.z1);
  return Math.hypot(dx, dz);
}

/** 点到轴对齐矩形的最远距离（四角之一） */
function farToRect(cx, cz, r) {
  let m = 0;
  for (const x of [r.x0, r.x1]) for (const z of [r.z0, r.z1]) m = Math.max(m, Math.hypot(x - cx, z - cz));
  return m;
}

const yOverlap = (a, b, eps = EPS) => Math.min(a.y1, b.y1) > Math.max(a.y0, b.y0) + eps;
const yInside = (inner, outer, eps = EPS) => inner.y0 >= outer.y0 - eps && inner.y1 <= outer.y1 + eps;

/**
 * 单个盒相对「销 / 孔 / 允许环带」的三态判定：'volume' | 'clear' | 'undecided'
 */
export function boxState(box, opts) {
  const { hole, pin, rAllowed, eps = EPS, depth = 0 } = opts;
  const pinY = { y0: pin.y0, y1: pin.y1 };
  // 与销在轴向上没有实质交集 → 该盒与销无关
  if (!yOverlap(box, pinY, eps)) return 'clear';

  const rect = { x0: box.x0, x1: box.x1, z0: box.z0, z1: box.z1 };
  // 盒内没有任何点落在销圆盘内 → 与销无关
  if (distToRect(pin.x, pin.z, rect) > pin.r + eps) return 'clear';

  const maxR = farToRect(hole.x, hole.z, rect);          // 盒内离孔轴最远
  const minR = distToRect(hole.x, hole.z, rect);         // 盒内离孔轴最近
  const holeY = { y0: hole.y0, y1: hole.y1 };
  const insideHoleY = yInside(box, holeY, eps);

  // ① 整块都在允许环带内且在孔深内 → 无残余（0.075 补偿正是这样被「用掉」的）
  if (insideHoleY && maxR <= rAllowed + eps) return 'clear';
  // ② 整块都在允许半径之外 → 只要它与销圆盘相交，就是残余
  if (minR > rAllowed + eps) return 'volume';
  // ③ 轴向越界：孔深之外没有任何许可；该盒在销圆盘内且确有孔深外的实体段 → 残余
  if (!insideHoleY && minR <= rAllowed + eps) {
    const overY = { y0: Math.max(box.y0, pinY.y0, holeY.y1), y1: Math.min(box.y1, pinY.y1) };
    if (overY.y1 - overY.y0 > eps) return 'volume';
    const underY = { y0: Math.max(box.y0, pinY.y0), y1: Math.min(box.y1, pinY.y1, holeY.y0) };
    if (underY.y1 - underY.y0 > eps) return 'volume';
  }

  // ④ 夹在允许边界上的格子：细到 < eps 就按「边界带允许」定案，避免永远 undecided
  const w = Math.max(rect.x1 - rect.x0, rect.z1 - rect.z0);
  if (w <= eps) return 'clear';
  if (depth >= MAX_DEPTH) return 'undecided';

  const mx = (rect.x0 + rect.x1) / 2, mz = (rect.z0 + rect.z1) / 2;
  const kids = [
    { x0: rect.x0, x1: mx, z0: rect.z0, z1: mz },
    { x0: mx, x1: rect.x1, z0: rect.z0, z1: mz },
    { x0: rect.x0, x1: mx, z0: mz, z1: rect.z1 },
    { x0: mx, x1: rect.x1, z0: mz, z1: rect.z1 },
  ];
  let anyUndecided = false;
  for (const k of kids) {
    const st = boxState({ ...box, ...k }, { ...opts, depth: depth + 1 });
    if (st === 'volume') return 'volume';
    if (st === 'undecided') anyUndecided = true;
  }
  return anyUndecided ? 'undecided' : 'clear';
}

/**
 * 一个接口对的残余判定：frameBoxes 是**梁实心盒**（未扣孔），otherBoxes 是其余代理盒（门板/窗格/把手）。
 * 返回 { state: 'empty' | 'volume' | 'undecided', witness }。
 */
export function interfaceResidual({ hole, pin, frameBoxes = [], otherBoxes = [], rHole, rAllowed, eps = EPS }) {
  const opts = { hole, pin, rHole, rAllowed, eps };
  // 解析快捷路径（不改判据结论，只省细分）：
  //   ① 销圆盘整体落在允许环带内、且轴向不越孔深 → 必然 empty（0.075 的补偿正好覆盖实测偏心）；
  //   ② 销圆盘整体落在允许半径之外 → 必然 volume。
  // 只有轴向越界时才必须走细分（梁可能在那个高度没有实体）。
  const radial = Math.hypot(pin.x - hole.x, pin.z - hole.z);
  const yExceeds = pin.y0 < hole.y0 - eps || pin.y1 > hole.y1 + eps;
  let undecided = false;
  // ① 销自身：轴向不越界时可用解析结论，省掉细分；否则逐盒细分。
  let pinState = 'empty';
  if (!yExceeds) {
    if (radial + pin.r <= rAllowed + eps) pinState = 'empty';
    else if (radial - pin.r > rAllowed + eps) return { state: 'volume', witness: { kind: 'pin-outside-allowed', radial: +radial.toFixed(4) } };
    else pinState = 'undecided';
  } else {
    pinState = 'undecided';   // 轴向越界：许可只到孔深为止，必须逐盒细分确认梁在那高度是否真有实体
  }
  if (pinState !== 'empty') {
    for (const b of frameBoxes) {
      const st = boxState(b, opts);
      if (st === 'volume') return { state: 'volume', witness: { kind: 'pin-outside-allowed', box: b } };
      if (st === 'undecided') undecided = true;
    }
  }
  // 其余代理（门板/窗格/把手）不享受任何补偿：残余 = b ∩ F*，其中 F* 是梁实心盒扣掉孔腔。
  // 实现上不显式构造 F*，而是取 b 与梁盒的交集 o：o 若**整块**落在孔腔内 → 属真空腔，放行；
  // 否则只要 o 有厚度，就是真实穿透（这正是「同一对零件里门板撞竖框」的负例）。
  for (const b of otherBoxes) {
    for (const f of frameBoxes) {
      const o = {
        x0: Math.max(b.x0, f.x0) + eps, x1: Math.min(b.x1, f.x1) - eps,
        z0: Math.max(b.z0, f.z0) + eps, z1: Math.min(b.z1, f.z1) - eps,
        y0: Math.max(b.y0, f.y0) + eps, y1: Math.min(b.y1, f.y1) - eps,
      };
      if (o.x1 <= o.x0 || o.z1 <= o.z0 || o.y1 <= o.y0) continue;
      // o 的最远点若都没超出孔半径，且轴向也在孔深内 → 整块都在真空腔里
      const farR = farToRect(hole.x, hole.z, { x0: o.x0, x1: o.x1, z0: o.z0, z1: o.z1 });
      if (farR <= rHole - eps && yInside(o, { y0: hole.y0, y1: hole.y1 }, eps)) continue;
      return { state: 'volume', witness: { kind: 'other-part-vs-frame', overlap: o, box: b, frame: f } };
    }
  }
  return { state: undecided ? 'undecided' : 'empty' };
}
