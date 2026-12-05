/**
 * @fileoverview Visual Hull 尺度候选策略（纯函数，零 I/O、零随机）。
 *
 * 为什么需要它：`carveVisualHull` 的 `minVoteRatio` 默认值是 `(n-0.5)/n`，接近「全票」——
 * 只要有一张照片的像素比其它视角错开半格，整条机翼/悬臂就会被削掉。实测（mecha 5 视角）
 * 严格票选把声明 `12×6×29` 的模型解成 `4×6×17`，而 `diff` 的掩膜面积归一又会给这种
 * 「均匀偏小」的产物高分，于是尺度错误一路无人拦截。
 *
 * 正确做法是**按确定性顺序放宽票选、逐轮雕刻**，再用一组与体素数无关的判据挑候选：
 *   1. 先看 validate errors —— 结构不合法的一律不能靠"尺度更准"翻盘；
 *   2. 再看结构审计 warning 数 —— 放宽票选会引入虚假体积，通常在 seam/悬臂上先炸；
 *   3. 最后才比尺度误差。
 *
 * **禁止按体素数挑选候选**：放宽票选一定让体积单调变大，按体素数选等于总是选最松的那档，
 * 那正是"体积膨胀假阳性"。本模块不读 `voxelCount`（除随候选原样带出供诊断外）。
 */

/** 逐档放宽的票选序列：`null` = 用 `carveVisualHull` 的默认严格值（约等于全票）。 */
export const VH_VOTE_SEQUENCE = Object.freeze([null, 0.8, 0.6]);

/** 提前收敛容差：产物 span 与雕刻目标的逐轴最大相对误差 ≤ 5% 时不必再放宽。
 *  取值依据：拟合吃掉的零散边角（斜坡/外挑）实测 ≤ 5%（cottage 5 视角声明 30 片 → 产物 29 片，3.4%），
 *  再往下收紧只会把正常的铺砖取整判成尺度错误。 */
export const VH_SPAN_EARLY_EXIT_TOLERANCE = 0.05;

const AXES = [
  { key: 'xStuds', label: 'X 宽(格)' },
  { key: 'zStuds', label: 'Z 深(格)' },
  { key: 'yPlates', label: 'Y 高(片)' },
];

function positive(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * spanScaleError：产物 span 与目标尺寸的**逐轴最大相对误差**（0..1+）。
 *
 * 取最大而不是均值：绝对尺度缺陷的特征往往是「某一轴被整条削掉」（mecha 的 X 12→4），
 * 均值会被另外两轴的准确掩盖掉（(0.67+0+0.41)/3 = 0.36，看起来只偏三成）。
 *
 * @param {{xStuds:number,zStuds:number,yPlates:number}|null} span 实测（`computeModelSpan`）
 * @param {{xStuds:number,zStuds:number,yPlates:number}|null} target 雕刻目标网格尺寸
 * @returns {number} 最大相对误差；任一输入缺轴时返回 `Infinity`（调用方须显式处理，
 *   不能让「测不出尺度」逐位比较时排到第一）
 */
export function spanScaleError(span, target) {
  if (!span || !target) return Number.POSITIVE_INFINITY;
  let worst = 0;
  for (const { key } of AXES) {
    const s = positive(span[key]);
    const t = positive(target[key]);
    if (s == null || t == null) return Number.POSITIVE_INFINITY;
    const rel = Math.abs(s - t) / t;
    if (!Number.isFinite(rel)) return Number.POSITIVE_INFINITY;
    if (rel > worst) worst = rel;
  }
  return worst;
}

function structuralOf(candidate) {
  const v = candidate?.validation || {};
  const errors = Number(v.errors);
  const warnings = Number(v.structuralTotal);
  return {
    errors: Number.isFinite(errors) && errors > 0 ? errors : 0,
    warnings: Number.isFinite(warnings) && warnings > 0 ? warnings : 0,
  };
}

function isUsable(candidate) {
  if (!candidate || candidate.error) return false;
  return positive(candidate.span?.xStuds) != null
    && positive(candidate.span?.zStuds) != null
    && positive(candidate.span?.yPlates) != null;
}

/**
 * chooseVisualHullCandidate：从多档票选的雕刻/拟合结果里挑一个。
 *
 * 排序键（严格字典序，全部并列时按 `order` 升序 = 更严格的票选优先，保证确定性）：
 *   1. validate errors 少者优先；
 *   2. 结构审计 warning（seam/通缝/悬臂/凸点侵占）少者优先；
 *   3. `spanScaleError` 小者优先；
 *   4. `order` 小者优先。
 *
 * `candidates[]` 每项约定：`{ order, voteRatio, voxelCount, span, fitResult, validation: { errors, structuralTotal }, error? }`。
 * 拟合抛错（`error` 非空）或缺 span 的候选直接被排除；全部不可用时返回 `null`，
 * 由调用方决定降级（不得用"最不坏"的候选冒充成功）。
 *
 * @param {Array<object>} candidates
 * @param {{xStuds:number,zStuds:number,yPlates:number}|null} target
 * @returns {object|null} 原候选对象（同一引用，便于调用方读 `fitResult`）
 */
export function chooseVisualHullCandidate(candidates, target) {
  const valid = (Array.isArray(candidates) ? candidates : []).filter(isUsable);
  if (!valid.length) return null;
  let best = null;
  let bestKey = null;
  for (const c of valid) {
    const { errors, warnings } = structuralOf(c);
    const key = [errors, warnings, spanScaleError(c.span, target), Number(c.order) || 0];
    if (!bestKey || compareKeys(key, bestKey) < 0) {
      best = c;
      bestKey = key;
    }
  }
  return best;
}

function compareKeys(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

/**
 * shouldStopCarving：当前候选是否已经「结构干净 + 尺度够准」，无需再放宽票选。
 *
 * 与 `chooseVisualHullCandidate` 分开是有意的：选择是"在所有候选里挑最好的"，
 * 提前收敛是"已经够好就别再花一轮雕刻/拟合/validate"。两者判据一致（errors 0、
 * 结构 warning 0、尺度误差 ≤ 容差），但不共用一个函数，避免以后有人只改一处。
 *
 * @param {object|null} candidate
 * @param {object|null} target
 * @param {{tolerance?:number}} [opts]
 */
export function shouldStopCarving(candidate, target, { tolerance = VH_SPAN_EARLY_EXIT_TOLERANCE } = {}) {
  if (!isUsable(candidate)) return false;
  const { errors, warnings } = structuralOf(candidate);
  if (errors !== 0 || warnings !== 0) return false;
  return spanScaleError(candidate.span, target) <= tolerance + 1e-9;
}
