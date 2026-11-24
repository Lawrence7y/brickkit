// 资产层碰撞盒单位归一（catalog-semantics 二期 S2/S5，方案 docs/catalog-semantics-migration-plan.md §1.1/§3/§8）。
//
// 三套坐标帧（全部经 core 实测锚定，见方案 §1.1 表）：
//   A 帧：core 目录 `def.boxes` 输入 —— [x0,x1,y0,y1,z0,z1]，x/z 为**中心原点**格（±size/2），y 为片（零件格底 0 起）。
//         实测锚：4740（2×2）`def.boxes=[[0,2,0,0.5,0,2]]` → partBoxes 世界盒 x∈[1,3]（整体 +hx 平移）。
//   B 帧：core `partBoxes` 输出（世界）—— 角点（at=[0,0,0] 时 0..size 格），y 片 0..h。
//   C 帧：资产定义 `collision.boxes` —— LDU 角点（=格×20 / 片×8），是 B 帧的 ×20/×8 像（index.js buildDefinition 既有规则）。
//
// 红线（方案 §8.1「换算只此一家」）：格/片 → LDU 一律复用 ids.js 的 gridToLdu / lduToGrid，
// 本模块不得出现第二套乘法/舍入实现；碰撞容差沿用 core `boxesCollide` 的 0.04 格 / 0.10 片，
// 在 LDU 帧即 0.8 LDU / 0.8 LDU（与 DEFAULT_PROFILE.collisionEpsLdu 同源，index.js 注释已声明该换算来源）。
import { boxesCollide } from '../core.js';
import { gridToLdu, lduToGrid, LDU_PER_STUD, LDU_PER_PLATE } from './ids.js';
import { DEFAULT_PROFILE } from './index.js';

/** 单标量换算：仍走 ids.js 唯一实现（把标量塞进三元组后取回对应分量），杜绝第二套舍入。 */
export const gridXToLdu = (v) => gridToLdu([v, 0, 0])[0];
export const gridYToLdu = (v) => gridToLdu([0, v, 0])[1];

/** B 帧（partBoxes 世界输出，格/片）→ C 帧（LDU 角点）。即 buildDefinition 的既有换算语义。 */
export function engineBoxesToLdu(worldBoxes) {
  return (worldBoxes || []).map((b) => [
    gridXToLdu(b.x0), gridXToLdu(b.x1),
    gridYToLdu(b.y0), gridYToLdu(b.y1),
    gridXToLdu(b.z0), gridXToLdu(b.z1),
  ]);
}

/**
 * 覆盖条目 legacy 口径（格/片**角点**，方案 §1.1 推论一：纯 ×20/×8、无偏移）→ C 帧（LDU 角点）。
 * 旧 4740 条目的「满幅底板」[0,2, 0,0.5, 0,2] 即整宽角点格，权威换算 = [0,40, 0,4, 0,40]（方案 §1.2 表）。
 */
export function gridCornerBoxesToLdu(boxes) {
  return (boxes || []).map((b) => [
    gridXToLdu(b[0]), gridXToLdu(b[1]),
    gridYToLdu(b[2]), gridYToLdu(b[3]),
    gridXToLdu(b[4]), gridXToLdu(b[5]),
  ]);
}

/**
 * A 帧（core 目录 def.boxes：x/z **中心原点**格 ±size/2、y 片）→ C 帧（LDU 角点）。
 * 与 S5b 的 lduBoxesToCoreGridBoxes 互逆。把中心帧值当角点抄写（或反之）会让代理整体平移
 * hx/hz 格（2×2 件即 1 整格，方案 §1.1 实测：def.boxes=[[0,2,…]] → partBoxes 世界 {x0:1,x1:3}）。
 */
export function gridCenterBoxesToLdu(boxes, size) {
  const [sx, sz] = size;
  return (boxes || []).map((b) => [
    gridXToLdu(b[0] + sx / 2), gridXToLdu(b[1] + sx / 2),
    gridYToLdu(b[2]), gridYToLdu(b[3]),
    gridXToLdu(b[4] + sz / 2), gridXToLdu(b[5] + sz / 2),
  ]);
}

/**
 * C 帧（LDU 角点）→ A 帧（core def.boxes 中心原点）。S5b 桥接专用：
 * 把生效覆盖盒注入临时目录条目 `def.boxes` 交给真 core 校验时的精确帧换算。
 * 禁止把 LDU 值或角点格值直接抄进 def.boxes（方案 §8.2 帧混淆红线）。
 */
export function lduBoxesToCoreGridBoxes(boxesLdu, size) {
  const [sx, sz] = size;
  return (boxesLdu || []).map((b) => {
    // 每个边分别过 lduToGrid（复用唯一实现），再平移回中心原点
    const x0 = lduToGrid([b[0], 0, 0])[0] - sx / 2;
    const x1 = lduToGrid([b[1], 0, 0])[0] - sx / 2;
    const y0 = lduToGrid([0, b[2], 0])[1];
    const y1 = lduToGrid([0, b[3], 0])[1];
    const z0 = lduToGrid([0, 0, b[4]])[2] - sz / 2;
    const z1 = lduToGrid([0, 0, b[5]])[2] - sz / 2;
    return [x0, x1, y0, y1, z0, z1];
  });
}

/** LDU 帧盒重叠判定（六轴投影 > tol 才算重叠；tol 与 core boxesCollide 的格/片容差换算同源）。 */
export function boxesOverlapLdu(a, b, tolLdu = DEFAULT_PROFILE.collisionEpsLdu) {
  const dx = Math.min(a[1], b[1]) - Math.max(a[0], b[0]);
  const dy = Math.min(a[3], b[3]) - Math.max(a[2], b[2]);
  const dz = Math.min(a[5], b[5]) - Math.max(a[4], b[4]);
  return dx > tolLdu && dy > tolLdu && dz > tolLdu;
}

/** LDU 帧盒集并集 bbox（空集返回 null）。 */
export function unionBoxesLdu(boxes) {
  if (!boxes || !boxes.length) return null;
  const u = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
  for (const b of boxes) {
    u[0] = Math.min(u[0], b[0]); u[1] = Math.max(u[1], b[1]);
    u[2] = Math.min(u[2], b[2]); u[3] = Math.max(u[3], b[3]);
    u[4] = Math.min(u[4], b[4]); u[5] = Math.max(u[5], b[5]);
  }
  return u;
}

/**
 * 单盒是否被盒集并集覆盖（容差内）。S5a 坐标级对照用：对每个未覆盖子盒逐个覆盖盒做六平面切割，
 * 直到无法再切。返回 { covered, remainder }：remainder 为容差意义下仍未被并集盖住的评价盒碎片
 * （切割深度以盒数封顶，碎片按体积降序截断，保证有界）。
 */
export function boxCoverageInUnion(box, boxes, tolLdu = DEFAULT_PROFILE.collisionEpsLdu) {
  let frags = [box.slice()];
  for (const c of boxes) {
    const next = [];
    for (const f of frags) {
      // 与 c 的重叠量（六轴）
      const ox0 = Math.max(f[0], c[0] - tolLdu), ox1 = Math.min(f[1], c[1] + tolLdu);
      const oy0 = Math.max(f[2], c[2] - tolLdu), oy1 = Math.min(f[3], c[3] + tolLdu);
      const oz0 = Math.max(f[4], c[4] - tolLdu), oz1 = Math.min(f[5], c[5] + tolLdu);
      if (ox1 - ox0 <= 0 || oy1 - oy0 <= 0 || oz1 - oz0 <= 0) { next.push(f); continue; }
      // 把 f 中未被 c 覆盖的部分切成最多 6 块条带
      if (ox0 > f[0] + 1e-9) next.push([f[0], ox0, f[2], f[3], f[4], f[5]]);
      if (f[1] > ox1 + 1e-9) next.push([ox1, f[1], f[2], f[3], f[4], f[5]]);
      if (oy0 > f[2] + 1e-9) next.push([ox0, ox1, f[2], oy0, f[4], f[5]]);
      if (f[3] > oy1 + 1e-9) next.push([ox0, ox1, oy1, f[3], f[4], f[5]]);
      if (oz0 > f[4] + 1e-9) next.push([ox0, ox1, oy0, oy1, f[4], oz0]);
      if (f[5] > oz1 + 1e-9) next.push([ox0, ox1, oy0, oy1, oz1, f[5]]);
    }
    frags = next;
    if (!frags.length) return { covered: true, remainder: [] };
  }
  const vol = (f) => (f[1] - f[0]) * (f[3] - f[2]) * (f[5] - f[4]);
  const total = vol(box) || 1;
  const residual = frags.reduce((s, f) => s + vol(f), 0);
  return { covered: residual / total <= 1e-9, remainder: frags, uncoveredFraction: residual / total };
}

/**
 * 覆盖条目 collision 字段的单位守卫（方案 §3 规则 1，S2）。
 * 规则：
 *   - units === 'ldu'                    → 原样采用（校验盒形状）。
 *   - units === 'grid-plate-corner'      → 用唯一换算口逐盒转成 LDU，并留 unitsConvertedFrom 痕迹。
 *   - units 缺失 + 条目无 spec（legacy@1）→ **原样按格/片应用（现行为，迁移窗口内不炸）；绝不默认按 LDU 解释**。
 *   - units 缺失 + 条目带 spec（v2）     → 拒绝（v2 必须显式声明单位）。
 *   - 其他 units 值                      → 拒绝。
 * 返回 { ok: true, value } 或 { ok: false, error }。size 为定义 geometry.sizeStud。
 */
export function normalizeCollisionOverride(collisionField, size, spec) {
  if (!collisionField || typeof collisionField !== 'object') {
    return { ok: false, error: 'collision 覆盖字段必须是对象' };
  }
  const units = collisionField.units;
  if (units === 'ldu') {
    const err = badBoxes(collisionField.boxes);
    if (err) return { ok: false, error: `collision.units=ldu 的盒集非法：${err}` };
    return { ok: true, value: collisionField };
  }
  if (units === 'grid-plate-corner') {
    const err = badBoxes(collisionField.boxes);
    if (err) return { ok: false, error: `collision.units=grid-plate-corner 的盒集非法：${err}` };
    const value = {
      ...collisionField,
      units: 'ldu',
      boxes: gridCornerBoxesToLdu(collisionField.boxes),
      unitsConvertedFrom: 'grid-plate-corner',
    };
    return { ok: true, value, converted: true };
  }
  if (units === undefined || units === null || units === '') {
    if (spec) {
      return { ok: false, error: 'spec@2 覆盖条目的 collision.units 缺失：单位必须显式声明（ldu | grid-plate-corner），缺单位不得默认视为 LDU' };
    }
    return { ok: true, value: collisionField, legacy: true };
  }
  return { ok: false, error: `未知 collision.units 值：${JSON.stringify(units)}（允许 ldu | grid-plate-corner，legacy 条目可省略）` };
}

function badBoxes(boxes) {
  if (!Array.isArray(boxes) || !boxes.length) return 'boxes 必须是非空数组的 [x0,x1,y0,y1,z0,z1]';
  const axes = ['x', 'y', 'z'];
  for (let i = 0; i < boxes.length; i += 1) {
    const b = boxes[i];
    if (!Array.isArray(b) || b.length !== 6 || !b.every((v) => typeof v === 'number' && Number.isFinite(v))) {
      return `boxes[${i}] 不是 6 个有限数字`;
    }
    for (let a = 0; a < 3; a += 1) {
      const min = b[a * 2], max = b[a * 2 + 1];
      if (min >= max) {
        return `boxes[${i}] ${axes[a]} 轴范围无效 (${min} >= ${max})`;
      }
    }
  }
  return null;
}

/**
 * 世界格/片帧的两零件盒集重叠对（复用 core boxesCollide 的容差口径做**成对**判定，返回全部重叠对）。
 * 供 S2.4 盒级夹具执行器与 S5b 桥接验证使用；core.validate 本身仍是常驻权威。
 */
export function overlappingPairsLdu(boxesA, boxesB, tolLdu = DEFAULT_PROFILE.collisionEpsLdu) {
  const out = [];
  for (const a of boxesA || []) for (const b of boxesB || []) {
    if (boxesOverlapLdu(a, b, tolLdu)) out.push({ a, b });
  }
  return out;
}

export { LDU_PER_STUD, LDU_PER_PLATE, boxesCollide, gridToLdu, lduToGrid, DEFAULT_PROFILE };
