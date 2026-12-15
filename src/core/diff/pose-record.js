/**
 * @fileoverview 滚转决策的证据留档（`photos[].poseDecision.rollDecision`）构造。
 *
 * 抽出来的原因只有一个：`src/core/diff.js` 是门面，行数有硬预算（`test/m4-optimizations.test.mjs`
 * 的 F22-1 把上限锁在 570 行，导出符号数锁在 60）。这里整段是**纯数据整形**——输入全是已经
 * 算好的值（粗扫判定、正式渲染用的滚转角、全局共识角），输出是一个对象，没有渲染、没有 IO、
 * 不改任何打分口径。
 *
 * 边界（必须守住）：`poseDecision` 里的机位三元组、`poseReason`、`poseCandidates` **不在这里**，
 * 它们留在 `src/core/diff.js` 原位——那是第九轮的机位证据契约，`test/pose-provenance-rendered.test.mjs`
 * 的 M9.1~M9.3 按源码文本钉住 `rendered.{az,el,roll}` / `poseReason` 必须出现在 diff.js 里
 * （抽走它们等于把「留档绑定真正渲染值」这条证据从门面上抹掉，即便数值仍然正确）。
 *
 * 语义要点（历史坑，搬动时一并保留）：
 *   · `rollDecision.requestedRoll` 是粗扫/择优**想用**的角（已过证据门槛）；`appliedRoll` 才是
 *     正式打分真正交给 `rotatePrepared` 的角。两者不同时必须写明是谁否决的，
 *     否则「报告说想转 270、实际按 0 打分」又是一笔说不清的账（见 diff/roll-evidence.js）。
 */

/**
 * @param {{
 *   mode:string, lockedRoll:number|null, rollDecisionSource:object|null,
 *   shotRoll:number|null, explicitRoll?:boolean, topDown?:boolean, globalRoll?:number
 * }} input
 * @returns {object|null} `photos[].poseDecision.rollDecision`
 *   （无 4 向判定来源时返回 null，与旧报告字段缺省一致）
 */
export function buildRollDecision({
  mode,
  lockedRoll = null,
  rollDecisionSource = null,
  shotRoll = null,
  explicitRoll = false,
  topDown = false,
  globalRoll = 0,
} = {}) {
  const baseRollDecision = rollDecisionSource ?? null;
  if (!baseRollDecision) return null;
  const appliedRoll = shotRoll ?? null;
  const appliedSource = lockedRoll != null
    ? 'locked'
    : (explicitRoll ? 'explicit' : (mode === 'joint' && !topDown ? 'global-consensus' : 'coarse-evidence'));
  return {
    ...baseRollDecision,
    // baseRollDecision.roll = 粗扫/择优**想用**的角（证据门槛已裁决过），roll 字段同义保留；
    // appliedRoll 才是正式打分真正交给 rotatePrepared 的角。
    requestedRoll: baseRollDecision.roll,
    appliedRoll,
    appliedSource,
    globalRoll: mode === 'joint' ? globalRoll : null,
    ...(appliedRoll !== baseRollDecision.roll ? {
      overriddenReason: appliedSource === 'global-consensus'
        ? `粗扫候选 roll=${baseRollDecision.roll}° 未被全局滚转共识采纳（joint 全局 roll=${globalRoll}）：`
          + '单张照片的滚转不作数，整组照片没有 ≥2/3 有效票认同该角，正式打分按全局角'
        : `正式打分按 ${appliedSource} 使用 roll=${appliedRoll}°，与粗扫候选 ${baseRollDecision.roll}° 不同`,
    } : {}),
  };
}
