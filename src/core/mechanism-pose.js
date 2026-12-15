// 机关「默认姿态」的唯一口径：查看器、编辑器、图纸宿主与 CLI 渲染共用。
//
// 取值优先级（两段，不要在任何调用点再复制一遍）：
//   initialJointValue(mech) = pose > homeJointValue(mech)
//   homeJointValue(mech)    = default > restAngle > range 下界
//
// 为什么 restAngle 必须排在这条链里：
//   core.validate 不是按「装配态」判几何的。带 restAngle 的 mechanisms[].parts 会先被搬到
//   restAngle 姿态（src/core/geom/angled-subassembly.js 的 transformBoxesToObbs /
//   transformConnectors 与 core.js 的 _restObbs / _restConnectors），再做零穿模与扣合判定。
//   也就是说「校验通过的几何」= restAngle 下的姿态。显示层若在没有显式 pose/default 时
//   退回 range[0]，屏幕上的模型就与校验通过的几何差一个角度：
//   · 实测样本 out/astra-ab/kit/model.brick.json（四翼机甲，default 与 restAngle 同为 ±44°）：
//     把 default 删掉后 validate 仍报 ok（按 ±44° 判），而查看器/编辑器显示 ±50° / 0°，
//     翼面位置与实拍、图纸、--az/--el 渲染全部错位。
//
// 为什么不会「二次旋转」：
//   本模块只给出一个角度值，由既有的**单次** mechMatrix(m, v) 施加到装配态矩阵上。
//   静态斜装的 subassemblies[].restAngle 是另一条路径（model-scene 的 _subRestMap 只收
//   subassemblies，不含 mechanisms），所以只会转一次；调用方不得再额外补一次 restAngle。
//
// 为什么排除 pose 的 homeJointValue 单独导出：
//   「恢复初始姿态」与「姿态卡死后的逃生基准」要的是模型声明的初始值，不是用户当前保存的
//   pose。若那里也读 pose，home 会等于当前姿态本身，判据会自己短路掉（document-store 曾如此）。

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

/** 关节区间（removable 不写 range，语义固定为 0=在位 / 1=移开；与 jointRange / mechRange 同口径）。 */
function rangeOf(mech) {
  if (mech.type === 'removable') return [0, 1];
  const r = Array.isArray(mech.range) ? mech.range : null;
  if (!r || r.length !== 2 || !isNum(r[0])) return [0, 0];
  return [r[0], isNum(r[1]) ? r[1] : r[0]];
}

/**
 * 模型声明的初始（复位）姿态：显式 default > restAngle > range 下界。
 * 不含 pose —— pose 是「当前保存的姿态」，复位/逃生基准必须排除它。
 *
 * @param {object} mech 模型里的 mechanisms[] 条目
 * @returns {number} 有限数字（模型缺字段时退到 range 下界，最终兜底 0）
 */
export function homeJointValue(mech) {
  if (!mech || typeof mech !== 'object') return 0;
  if (isNum(mech.default)) return mech.default;
  // restAngle 为 0 也要采用：0 是「静态斜装角为零」的显式声明，与 range 下界不一定是同一个值
  //（例如 range [-50, 50] 的铰链，restAngle 0 表示收起，range[0] 却是完全展开）。
  if (isNum(mech.restAngle)) return mech.restAngle;
  return rangeOf(mech)[0];
}

/**
 * 载入/渲染时应采用的姿态：显式 pose > homeJointValue(mech)。
 * 查看器的 savedPoseOf、编辑器的初始显示与姿态会话都走这里，保证「屏幕 = 几何校验」。
 *
 * @param {object} mech 模型里的 mechanisms[] 条目
 * @returns {number} 有限数字
 */
export function initialJointValue(mech) {
  if (!mech || typeof mech !== 'object') return 0;
  if (isNum(mech.pose)) return mech.pose;
  return homeJointValue(mech);
}
