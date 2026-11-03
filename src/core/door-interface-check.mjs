// 门销接口的契约层（由报告层经 opts.doorReport 注入 validate）。
//
// 为什么先做这一层（外部意见 gpt-6.1-sol, 2026-11-03）：在生成生产数据前，必须先把
// 「什么算合法、什么算侵入、什么算证据不足」钉成可执行断言，否则批量生成会把错误固化。
//
// 契约：
//   · 合法姿态 → 残余 empty；
//   · 偏心 0.10 / 轴向越界 / 门板撞框 / 第三件侵入 → volume；
//   · 朝向不受支持 / 证据哈希不符 / 特征缺失 → **显式 undecided**（不得静默通过）；
//   · 接线后映射：empty → 通过；volume → error；undecided → 未决（不得通过）。
//
// 铁律：本模块**不接收** connMap/adj/rigidAdj，也不接收 exempt 回调——连接关系不能用来
// 排除碰撞；豁免只能由 interfaceResidual 的环带语义产生，且只属于授权销。
import { rotateLocalVec } from './core.js';

const SUPPORTED_ROTS = new Set([0, 90, 180, 270]);

/**
 * 把目录里的接口特征（局部：x/z 与 def.boxes 同框、y 为片、从零件底面起算）变换到世界圆柱。
 * 返回 { ok:true, kind, cylinders:[{x,z,r,y0,y1}] } 或 { ok:false, reason }。
 */
export function buildInterface(part, def, evidence = {}) {
  const list = def?.interfaces;
  if (!Array.isArray(list) || !list.length) {
    // 合并时被丢弃的实测接口 ≠ 「这件没有接口」：必须显式 undecided，不能回退成通过
    if (def?.interfacesDroppedFromMeasured) return { ok: false, reason: 'evidence-dropped-in-merge' };
    return { ok: false, reason: 'missing-feature' };
  }
  const up = part.up || '+y';
  const rot = ((part.rot || 0) % 360 + 360) % 360;
  if (up !== '+y' || !SUPPORTED_ROTS.has(rot)) return { ok: false, reason: 'unsupported-orientation' };
  // 这里只比较调用方提供的两个摘要；不能独立认证来源。
  // 生产报告层还须通过 verifyDoorInterfaceEvidence 校验实际 .dat 和复算参数。
  const expected = def.interfaceEvidence?.sha256;
  if (!expected) return { ok: false, reason: 'evidence-missing' };
  if (evidence.sha256 !== expected) return { ok: false, reason: 'evidence-mismatch' };

  const [sx, sz] = def.size;
  const cylinders = [];
  for (const f of list) {
    if (!Array.isArray(f.c) || !(f.r > 0) || !(f.h > 0)) return { ok: false, reason: 'malformed-feature' };
    // rotateLocalVec 返回 [wx, wy, wz]（y 通道这里不用：圆柱轴向按 up 限定为 +y）
    const [wx, , wz] = rotateLocalVec(f.c[0], 0, f.c[2], rot, up);
    cylinders.push({
      kind: f.kind,
      x: +(part.at[0] + sx / 2 + wx).toFixed(6),
      z: +(part.at[2] + sz / 2 + wz).toFixed(6),
      r: f.r,
      y0: +(part.at[1] + f.c[1]).toFixed(6),
      y1: +(part.at[1] + f.c[1] + f.h).toFixed(6),
    });
  }
  return { ok: true, kind: list[0].kind, mate: list[0].mate, cylinders };
}

