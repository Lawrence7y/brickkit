/**
 * @fileoverview 自动滚转（0/90/180/270）的**证据门槛**：没有证据就不转，绝不拿择优噪声当机位。
 *
 * 为什么需要这一层：joint 粗扫与 sweep/fixed 的正式打分都是「同一次渲染的 4 个 90° 整数倍
 * 各打一遍分、取最高」。对一个四向对称或近似方正的模型，4 个滚转角的分数往往只差 0.003
 * （实拍 A/B 对照实测：机甲俯视照 roll=0 得 0.2861、roll=180 得 0.2896，差 0.0035；
 * 同一个模型的正视照在 CPU 快速投影下 4 个角**完全相同**）。这时「最高分」只是数值抖动，
 * 但被写进报告就成了「相机滚转 180°」这样一个不存在的机位事实，并且：
 *   - 分数被抖上去 0.003（捏造）；
 *   - `resolvePhotoRoll` 会把顶/底视的粗扫 roll 直接冻结成正式打分的滚转角（掩盖）；
 *   - 粗扫 roll 还会投票给全局 roll 共识，噪声票可以凑出 2/3 把整组照片转成横躺。
 *
 * 因此非零滚转必须带**证据**才能采纳：
 *   ① `diff --roll` 锁定角 —— 实验要求，最高优先；
 *   ② 清单显式 `photos[].roll` 标注 —— 拍摄者的机位事实；
 *   ③ 4 向实得分：最优角相对 roll=0 的增益 ≥ `ROLL_MIN_GAIN`（默认 0.02，约为噪声抖动的 6 倍）；
 *   ④ 四分之一转（90/270）额外要求**长宽比证据**：转角必须让 `bboxAspectSim` 变好（不降），
 *      且达到 `QUARTER_MIN_ASPECT`（0.70）。物理含义很直接——90° 滚转会把渲染包围盒的长宽互换，
 *      只有实拍本来就是「躺倒的模型」时，长宽比才会因此变匹配；长宽比没变好却涨分，
 *      只能是轮廓巧合，不是机位。
 *   ⑤ 降级掩膜（`degraded:true`，尤其椭圆保底）不参与任何滚转推断 —— 那不是实拍轮廓。
 *
 * 门槛不满足时**保持在 roll=0**（不转），并把候选角、增益、长宽比与拒绝理由写进报告
 * （`photos[].rollEvidence` / `poseDecision.rollDecision`）。这样「没转」也是可复核的结论，
 * 而不是悄悄丢掉一个更高分（不捏造、也不掩盖）。
 *
 * 纯函数：不渲染、不读文件、不改任何权重，可直接单测。
 */

/** 采纳非零滚转所需的最小增益（jointScore 口径）。实拍噪声抖动实测 ≤ 0.004，取 6 倍余量。 */
export const ROLL_MIN_GAIN = 0.02;
/** 四分之一转（90/270）要求的最优角包围盒长宽比相似度下限。 */
export const QUARTER_MIN_ASPECT = 0.70;
/** 四分之一转集合。 */
export const QUARTER_TURNS = Object.freeze([90, 270]);

const normRoll = (deg) => (((Math.round(Number(deg) / 90) * 90) % 360) + 360) % 360;
const finite = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** 归一化 4 向试验记录（容忍缺失字段：只有 roll/pick 也能判定）。 */
function normalizeTrials(trials) {
  return (Array.isArray(trials) ? trials : [])
    .map((t) => ({
      roll: normRoll(t?.roll ?? 0),
      pick: finite(t?.pick),
      bboxAspectSim: finite(t?.bboxAspectSim),
      silhouetteIoU: finite(t?.silhouetteIoU),
      chiralMismatch: t?.chiralMismatch === true,
    }))
    .filter((t) => t.pick !== null);
}

/**
 * 单张照片的滚转决策。
 *
 * @param {{
 *   trials?: Array<{roll:number, pick:number, bboxAspectSim?:number, silhouetteIoU?:number, chiralMismatch?:boolean}>|null,
 *   degraded?:boolean, explicitRoll?:number|null, lockedRoll?:number|null
 * }} input
 *   trials —— 同一 (az,el) 下 4 个 roll 的实得分（必须含 roll=0；缺 roll=0 时以最小角为基准）；
 *   degraded —— 该视角度量所用掩膜是否降级（`A.degraded || B.degraded`）；
 *   explicitRoll —— 清单里显式标注的 `photos[].roll`（逐照片优先）；
 *   lockedRoll —— `diff --roll` 锁定的角度（最高优先）。
 * @returns {{
 *   roll:number, adopted:boolean, requested:number|null, source:string,
 *   gain:number|null, baseAspect:number|null, bestAspect:number|null,
 *   minGain:number, quarterMinAspect:number,
 *   reason:string|null,
 *   trials:Array<{roll:number,pick:number,aspect:number|null,iou:number|null}>
 * }}
 *   roll —— 最终应使用的滚转角（拒绝采纳时恒为 0）；
 *   requested —— 实得分给出的候选角（即便未采纳也给出，报告要能解释「当时想转多少度」）；
 *   source —— locked / explicit / no-trials / upright-already-zero / degraded-mask /
 *             negligible-gain / aspect-not-improved / aspect-unsupported / evidenced-gain。
 */
export function decideRoll({ trials = null, degraded = false, explicitRoll = null, lockedRoll = null } = {}) {
  const list = normalizeTrials(trials);
  const asEvidence = list.map((t) => ({ roll: t.roll, pick: t.pick, aspect: t.bboxAspectSim, iou: t.silhouetteIoU }));
  const base = {
    gain: null, baseAspect: null, bestAspect: null, requested: null,
    minGain: ROLL_MIN_GAIN, quarterMinAspect: QUARTER_MIN_ASPECT, trials: asEvidence,
  };
  if (lockedRoll !== null && lockedRoll !== undefined) {
    return {
      ...base, roll: normRoll(lockedRoll), adopted: true, source: 'locked',
      reason: `滚转由 diff --roll 锁定为 ${normRoll(lockedRoll)}°（实验口径，跳过四向择优）`,
    };
  }
  if (explicitRoll !== null && explicitRoll !== undefined) {
    return {
      ...base, roll: normRoll(explicitRoll), adopted: true, source: 'explicit',
      reason: `滚转取清单显式标注 photos[].roll=${normRoll(explicitRoll)}°（拍摄机位事实，逐照片优先）`,
    };
  }
  if (!list.length) {
    return { ...base, roll: 0, adopted: false, source: 'no-trials', reason: '没有 4 向实得分记录，保持 roll=0' };
  }
  const zero = list.find((t) => t.roll === 0) ?? list.reduce((a, b) => (a.roll <= b.roll ? a : b));
  let best = list[0];
  for (const t of list) if (t.pick > best.pick + 1e-12) best = t;
  const gain = +(best.pick - zero.pick).toFixed(6);
  const baseAspect = zero.bboxAspectSim;
  const bestAspect = best.bboxAspectSim;
  const out = { ...base, gain, baseAspect, bestAspect, requested: best.roll, adopted: false };
  if (best.roll === 0) {
    return { ...out, roll: 0, source: 'upright-already-zero', reason: 'roll=0 即为 4 向最高分，无需滚转' };
  }
  if (degraded) {
    return {
      ...out, roll: 0, source: 'degraded-mask',
      reason: `掩膜已降级（轮廓不是实拍真实轮廓），其 4 向分差（roll=${best.roll}° 增益 ${gain}）不可作为滚转证据；`
        + '保持 roll=0，需要真实机位请在清单写 photos[].roll',
    };
  }
  if (!(gain >= ROLL_MIN_GAIN)) {
    return {
      ...out, roll: 0, source: 'negligible-gain',
      reason: `roll=${best.roll}° 相对 roll=0 只增益 ${gain} < ${ROLL_MIN_GAIN}（择优噪声量级），不构成滚转证据；保持 roll=0`,
    };
  }
  if (QUARTER_TURNS.includes(best.roll)) {
    if (baseAspect !== null && bestAspect !== null && bestAspect + 1e-9 < baseAspect) {
      return {
        ...out, roll: 0, source: 'aspect-not-improved',
        reason: `roll=${best.roll}° 虽增益 ${gain}，但包围盒长宽比相似度反而变差（${bestAspect} < ${baseAspect}）：`
          + '90°/270° 会把渲染长宽互换，长宽比没变好说明是轮廓巧合，不是相机躺倒；保持 roll=0',
      };
    }
    if (bestAspect !== null && bestAspect < QUARTER_MIN_ASPECT) {
      return {
        ...out, roll: 0, source: 'aspect-unsupported',
        reason: `roll=${best.roll}° 的长宽比相似度只有 ${bestAspect} < ${QUARTER_MIN_ASPECT}：`
          + '四分之一转缺少长宽比证据，不采纳；保持 roll=0',
      };
    }
  }
  return {
    ...out, roll: best.roll, adopted: true, source: 'evidenced-gain',
    reason: `roll=${best.roll}° 相对 roll=0 增益 ${gain} ≥ ${ROLL_MIN_GAIN}`
      + (QUARTER_TURNS.includes(best.roll) ? `，且长宽比相似度 ${bestAspect} ≥ ${QUARTER_MIN_ASPECT}（对角）` : '')
      + '，采纳该滚转',
  };
}
