// 门销接口的**报告层**：给定模型 + 目录 + 接口证据文件，逐门/框对算残余。
//
// CLI 经 opts.doorReport 注入 validate；本层先核验本地来源和接口参数，再计算逐销结论。
// 证据核验依赖 Node 文件系统；查看器与纯 core 不导入本层。
//
// 性能：先做**保守粗筛**（销圆柱的 AABB 与梁盒 AABB 距离 > 销半径 + 余量即跳过），
// 粗筛只剔除「已证明不相交」的盒，不减少必要姿态、不降精度。
import { partBoxes, rotateAboutPivot } from './core.js';
import { buildInterface } from './door-interface-check.mjs';
import { interfaceResidual } from './interface-residual.mjs';
import { verifyDoorInterfaceEvidence } from './door-interface-evidence.mjs';

const R_ALLOWED = 0.200;      // 环带上限（= 孔半径 0.125 + 最大侵入 0.075）
const AXIS_TOL = 0.15;        // 与 mech-axis 同一工程容差

const aabbDist = (a, b) => {
  const dx = Math.max(a.x0 - b.x1, 0, b.x0 - a.x1);
  const dy = Math.max(a.y0 - b.y1, 0, b.y0 - a.y1);
  const dz = Math.max(a.z0 - b.z1, 0, b.z0 - a.z1);
  return Math.hypot(dx, dy, dz);
};

const cylinderBox = (c) => ({ x0: c.x - c.r, x1: c.x + c.r, y0: c.y0, y1: c.y1, z0: c.z - c.r, z1: c.z + c.r });

/** 粗筛：只保留可能与销相交的梁盒（距离 ≤ 销半径 + 余量） */
export function nearFrameBoxes(pin, frameBoxes, margin = 0.02) {
  const pb = cylinderBox(pin);
  return frameBoxes.filter((b) => aabbDist(pb, b) <= pin.r + margin);
}

/**
 * 逐门/框对报告。返回 [{ doorId, frameId, pinIndex, state, reason?, witness? }]
 * state ∈ 'empty' | 'volume' | 'undecided'（undecided 含 reason，调用方不得当作通过）
 */
/** 采样姿态：与 sweepCollision 同一口径（8~72 个角度，步长 ≤5°） */
export function samplePoses(range) {
  if (!Array.isArray(range) || range.length !== 2) return [0];
  const [lo, hi] = range;
  if (!(hi > lo)) return [0];
  const n = Math.max(8, Math.min(72, Math.ceil((hi - lo) / 5)));
  const out = [];
  for (let k = 0; k <= n; k++) out.push(+(lo + ((hi - lo) * k) / n).toFixed(4));
  return out;
}

export function doorInterfaceReport(model, cat, ifaceFile, opts = {}) {
  const findings = [];
  const parts = model.parts || [];
  const evidenceCheck = verifyDoorInterfaceEvidence(ifaceFile);
  const ifaceOf = (id) => ifaceFile?.parts?.[id];
  for (const p of parts) {
    const def = cat.parts?.[p.part];
    if (!def || def.kind !== 'door') continue;
    const frame = parts.find((q) => q.id === p.mount);
    const frameDef = frame && cat.parts?.[frame.part];
    if (!frameDef) { findings.push({ doorId: p.id, state: 'undecided', reason: 'no-frame' }); continue; }

    const dIf = ifaceOf(p.part), fIf = ifaceOf(frame.part);
    if (!dIf || !fIf) { findings.push({ doorId: p.id, frameId: frame.id, state: 'undecided', reason: 'missing-feature' }); continue; }
    if (!evidenceCheck.ok) {
      findings.push({ doorId: p.id, frameId: frame.id, state: 'undecided', reason: evidenceCheck.reason });
      continue;
    }

    const pins = buildInterface(p, { ...def, interfaces: dIf.interfaces, interfaceEvidence: dIf.evidence }, dIf.evidence);
    const holes = buildInterface(frame, { ...frameDef, interfaces: fIf.interfaces, interfaceEvidence: fIf.evidence }, fIf.evidence);
    if (!pins.ok) { findings.push({ doorId: p.id, frameId: frame.id, state: 'undecided', reason: pins.reason }); continue; }
    if (!holes.ok) { findings.push({ doorId: p.id, frameId: frame.id, state: 'undecided', reason: holes.reason }); continue; }

    const frameBoxes = partBoxes(frame, frameDef);
    const doorBoxes = partBoxes(p, def);          // D：门板/窗格/把手等其余代理
    const mech = (model.mechanisms || []).find((mm) => mm.type === 'hinge'
      && Array.isArray(mm.range) && (mm.parts || []).includes(p.id)
      && Array.isArray(mm.pivot) && Array.isArray(mm.axis));
    // The residual solver represents only vertical cylinders. Rotating their centers alone
    // cannot certify a tilted cylinder or preserve its axial interval.
    if (mech && (mech.axis.length !== 3 || !mech.axis.every(Number.isFinite)
      || mech.axis[0] !== 0 || mech.axis[2] !== 0 || mech.axis[1] === 0)) {
      findings.push({ doorId: p.id, frameId: frame.id, state: 'undecided', reason: 'unsupported-motion-axis' });
      continue;
    }
    pins.cylinders.forEach((pin, i) => {
      // 轴向就近配孔，并核对是否同一轴线（偏轴超过容差即 undecided，不猜）
      let best = null;
      for (const [holeIndex, c] of holes.cylinders.entries()) {
        const d = Math.hypot(c.x - pin.x, c.z - pin.z) + Math.abs((c.y0 + c.y1) / 2 - (pin.y0 + pin.y1) / 2);
        if (!best || d < best.d) best = { c, d, holeIndex };
      }
      // 配对错误/超限属于「穿透 error」，不是「证据不足」：undecided 只留给缺特征、哈希不符、
      // 朝向不支持这类无法判定的情形（规范 v2 第四节：配对错误、超限 → 穿透 error）。
      if (!best) { findings.push({ doorId: p.id, frameId: frame.id, pinIndex: i, state: 'volume', reason: 'no-mating-hole' }); return; }
      const radial = Math.hypot(best.c.x - pin.x, best.c.z - pin.z);
      if (radial > AXIS_TOL) {
        findings.push({ doorId: p.id, frameId: frame.id, pinIndex: i, state: 'volume', reason: 'axis-mismatch', radial: +radial.toFixed(4) });
        return;
      }
      // 不碰梁实体只证明没有残余，不能证明销已扣进孔。先锁定安装孔深，
      // 再做碰撞判定；数值边界误差与残余求解器的 EPS 保持一致。
      if (pin.y0 < best.c.y0 - 1e-3 || pin.y1 > best.c.y1 + 1e-3) {
        findings.push({
          doorId: p.id, frameId: frame.id, pinIndex: i, state: 'volume', reason: 'axial-mismatch',
          radial: +radial.toFixed(4),
          witness: { kind: 'pin-outside-hole-depth',
            pin: { y0: pin.y0, y1: pin.y1 }, hole: { y0: best.c.y0, y1: best.c.y1 } },
        });
        return;
      }
      // —— 姿态扫掠：销绕机关转轴旋转后逐角度求残余 ——
      //
      // 只扫**销/孔这一对**：门板/窗格那侧的扫掠仍由既有 sweepCollision（OBB vs AABB）负责，
      // 这里不重复发明第二套扫掠（规范 v2：不许把接口区做成万能豁免，也不许另开一套判据）。
      // 因此 otherBoxes 只在单姿态（无机关）时参与，多姿态时交给 sweepCollision。
      const poses = mech ? samplePoses(mech.range) : [0];
      const otherBoxes = poses.length > 1 ? [] : doorBoxes;

      let worst = 'empty';
      let worstAt = null;
      let witness = null;
      for (const deg of poses) {
        const moved = mech
          ? (() => {
            const pt = rotateAboutPivot(mech.pivot, mech.axis, deg, [pin.x, (pin.y0 + pin.y1) / 2, pin.z]);
            return { ...pin, x: +pt[0].toFixed(6), z: +pt[2].toFixed(6) };
          })()
          : pin;
        const near = nearFrameBoxes(moved, frameBoxes);
        if (!near.length) continue;
        const res = interfaceResidual({ hole: best.c, pin: moved, frameBoxes: near, otherBoxes, rHole: best.c.r, rAllowed: R_ALLOWED, ...opts });
        if (res.state === 'volume') { worst = 'volume'; worstAt = deg; witness = res.witness; break; }
        if (res.state === 'undecided') { worst = 'undecided'; worstAt = deg; witness = res.witness; }
      }
      findings.push({
        doorId: p.id, frameId: frame.id, pinIndex: i, state: worst,
        holeIndex: best.holeIndex,
        radial: +radial.toFixed(4), poses: poses.length, worstAngle: worstAt, witness,
      });
    });
  }
  // A socket belongs to one pin of one instance. Mark every claimant, rather than
  // letting model enumeration order choose a winner and retain a false empty result.
  const claims = new Map();
  for (const f of findings) {
    if (!Number.isInteger(f.holeIndex)) continue;
    const key = JSON.stringify([f.frameId, f.holeIndex]);
    if (!claims.has(key)) claims.set(key, []);
    claims.get(key).push(f);
  }
  for (const group of claims.values()) {
    if (group.length < 2) continue;
    for (const f of group) {
      f.state = 'volume';
      f.reason = 'hole-already-used';
      f.witness = { kind: 'duplicate-hole-claim', frameId: f.frameId, holeIndex: f.holeIndex,
        pins: group.map((g) => ({ doorId: g.doorId, pinIndex: g.pinIndex })) };
    }
  }
  return findings;
}
