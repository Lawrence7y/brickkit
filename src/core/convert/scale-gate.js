/**
 * @fileoverview 量纲/规模验收（绝对尺度 gate）。
 *
 * 为什么需要它：`diff.js` 的 `pairWith` 在打分前会按**掩膜面积比**把渲染掩膜缩放
 * （`rawScale = sqrt(areaA / areaB)`，`src/core/diff/attribution.js:296` 附近），
 * 这是为了消除「同一实物拍得远/近」的差异，本身是对的；副作用是**均匀偏小的模型**
 * 在缩放后轮廓几乎重合，`silhouetteIoU` / `overall.score` 照样能过 0.6。
 * 实测证据（2026-11-30，cottage 5 视角合成照片）：
 *   `scaffold --dims 10x10x30` 回包 `dimensions = 10x10x30`，
 *   但生成的脚本产出的模型实际只有 `4 x 4 x 15`（computeModelSpan），
 *   差 2.5 倍，而 diff 仍按面积归一给高分。
 *
 * 因此量纲验收必须是**独立于 IoU 的口径**：拿两个「本应相同的尺寸」直接比，
 * 不经过任何面积归一/缩放。可用的独立锚点有两类：
 *   1. 声明值 vs 产物实测值（`--dims 10x10x30` 声明 vs 脚本真正搭出来的 bbox）；
 *   2. 照片凸点周期估出的绝对格数（`dimensionSolver.studPitchEstimate`）vs 反解结果。
 *
 * 本模块只做纯计算：不改 diff 评分公式，也不改变任何历史 IoU 数值。
 */

/** 逐轴容差默认值：0.15 = ±15%。
 *  取值依据（实测）：
 *   · VH 拟合吃掉零散边角（protrusion/slope）的常见幅度 ≤ 5%（cottage 5 视角：声明 30 片→产物 29 片，3.4%）；
 *   · 而“绝对尺度没贯通”这类缺陷的量级是 ≥ 1.25×（灯笼：实物 10×10×36 vs 产物 8×10×31，X 偏差 20%；
 *     cottage 旧缺陷：声明 10×10×30 vs 产物 4×4×15）。
 *  0.15 足以区分两类，又不至于把正常拟合误差判为失败。
 *  这是一个人为判断，故意写成显式常量而不是散落的魔法数。 */
export const DEFAULT_SCALE_TOLERANCE = 0.15;
/** 体积比下限：三条轴都在 ±15% 内时体积比最坏约 0.61（0.85³），故 0.55 才能与逐轴口径自洽，
 *  同时仍能拦住“某一轴偏小 30% 以上”的产物（0.7×1×1 = 0.7 > 0.55，但那已被逐轴容差拦住）。 */
export const DEFAULT_MIN_VOLUME_RATIO = 0.55;

/** 逐轴「深度/跨度被截断」判据：任一轴实测/期望 < 此值即视为截断。
 *
 *  为什么不能只靠既有的 ±15% 容差：容差是**双向**的绝对值口径，它把「某一轴少了 20%」
 *  和「某一轴多了 20%」记成同一类，也无法区分「整体均匀偏小」与「单一轴被整段削掉」。
 *  单轴截断是低矮细长模型（车/船/翼）的典型失效：`60239` 六向控制图上
 *  `--dims 16x12x12` 曾把雕刻 Z 削到 `z=0..6`、产物 `spanZ=7`（0.58×），
 *  而 `validate` 报 0 error、`yPlates`/`xStuds` 都在容差内，整体体积比 0.72 也过了 0.55 下限。
 *  0.70 的取值依据：正常铺砖取整吃掉的是「零散边角」，逐层累计后单轴损失 ≤ 5%（cottage 实测 3.4%）；
 *  而真实的轴截断量级是 25%~45%（60239 Z 轴 0.58×，mecha 旧缺陷 X 轴 0.33×），两者之间有明确间隔。
 *  它与 `DEFAULT_SCALE_TOLERANCE` 互补而非替代：容差继续管双向偏差，本判据专门管单向收缩。 */
export const DEFAULT_TRUNCATION_RATIO = 0.70;

const AXES = [
  { key: 'xStuds', label: '宽(X, 格)' },
  { key: 'zStuds', label: '深(Z, 格)' },
  { key: 'yPlates', label: '高(Y, 片)' },
];

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 把 {xStuds,zStuds,yPlates} 归一化成可比较的数值；缺轴返回 null。 */
export function normalizeDims(dims) {
  if (!dims || typeof dims !== 'object') return null;
  const out = {};
  for (const { key } of AXES) {
    const v = num(dims[key]);
    if (v == null) return null;
    out[key] = +v.toFixed(2);
  }
  return out;
}

/**
 * evaluateScaleGate：量纲验收。
 *
 * @param {object} o
 * @param {object} o.reconstructed  实测/产出尺寸 {xStuds,zStuds,yPlates}
 * @param {object} o.expected       期望尺寸（声明值或独立锚点）
 * @param {string[]} [o.axes]       只比较这些轴（默认三轴）；例如凸点锚点只能证明 X/Z
 * @param {number} [o.tolerance]    逐轴相对误差上限，默认 0.2
 * @param {number} [o.minVolumeRatio] 体积比下限，默认 0.5（只按被比较的轴计算）
 * @param {number} [o.truncationRatio] 单轴收缩判据下限（实测/期望 < 此值即判截断），默认 0.70
 * @param {string} [o.label]        结果标签，便于在多层嵌套输出里定位
 * @returns {{ok:boolean, skipped?:string, label:string, tolerance:number,
 *   minVolumeRatio:number, reconstructed:object|null, expected:object|null,
 *   volumeRatio:number|null, tooSmall:boolean|null,
 *   axes:Array<{axis:string,label:string,reconstructed:number,expected:number,
 *     relError:number,pass:boolean,direction:'under'|'over'|'match'}>,
 *   axisSpanRatios:object|null, truncatedAxes:string[], depthTruncationWarning:boolean,
 *   reasons:string[]}}
 */
export function evaluateScaleGate({
  reconstructed = null,
  expected = null,
  axes = null,
  tolerance = DEFAULT_SCALE_TOLERANCE,
  minVolumeRatio = DEFAULT_MIN_VOLUME_RATIO,
  truncationRatio = DEFAULT_TRUNCATION_RATIO,
  label = 'scale',
} = {}) {
  const rec = normalizeDims(reconstructed);
  const exp = normalizeDims(expected);
  const tol = Number.isFinite(tolerance) && tolerance >= 0 ? tolerance : DEFAULT_SCALE_TOLERANCE;
  const minVol = Number.isFinite(minVolumeRatio) && minVolumeRatio >= 0 ? minVolumeRatio : DEFAULT_MIN_VOLUME_RATIO;
  const trunc = Number.isFinite(truncationRatio) && truncationRatio >= 0 ? truncationRatio : DEFAULT_TRUNCATION_RATIO;
  const reasons = [];

  if (!rec || !exp) {
    return {
      ok: false,
      skipped: !rec ? 'reconstructed-dims-missing' : 'expected-dims-missing',
      label, tolerance: tol, minVolumeRatio: minVol, truncationRatio: trunc,
      reconstructed: rec, expected: exp,
      volumeRatio: null, tooSmall: null, axes: [],
      // 诊断字段在任何返回分支都保持同一形状：下游不必按分支判 `undefined` vs `null`。
      axisSpanRatios: null, truncatedAxes: [], depthTruncationWarning: false,
      truncationReasons: [],
      reasons,
    };
  }

  const checked = axes && axes.length ? AXES.filter((a) => axes.includes(a.key)) : AXES;
  const rows = [];
  // 逐轴实测/期望比（单轴收缩诊断）。与 `relError` 的区别：后者是绝对值、双向；
  // 这里保留方向，`< truncationRatio` 才是「这一轴被整段削掉」的信号。
  const axisSpanRatios = {};
  const truncatedAxes = [];
  for (const a of checked) {
    const r = rec[a.key];
    const e = exp[a.key];
    const relError = +Math.abs(r - e) / e;
    const pass = relError <= tol + 1e-9;
    const direction = r < e * (1 - tol) ? 'under' : (r > e * (1 + tol) ? 'over' : 'match');
    const spanRatio = e > 0 ? +(r / e).toFixed(4) : null;
    if (spanRatio != null) axisSpanRatios[a.key] = spanRatio;
    if (spanRatio != null && spanRatio < trunc - 1e-9) truncatedAxes.push(a.key);
    rows.push({
      axis: a.key, label: a.label, reconstructed: r, expected: e,
      relError: +relError.toFixed(4), pass, direction, spanRatio,
    });
    if (!pass) {
      reasons.push(`${a.label} 实测 ${r} 与期望 ${e} 相差 ${(relError * 100).toFixed(1)}% > 容差 ${(tol * 100).toFixed(0)}%`);
    }
  }

  // ── 单轴收缩告警（`depthTruncationWarning`）───────────────────────────────
  // 只做**旁挂诊断**，绝不参与 `ok` 判定，也不写进 `reasons`：
  // 既有调用方（`evaluateScaleBundle` / photo-loop 门禁 / 上界工具 / 各基准）都以
  // `ok` 与 `reasons` 作为唯一口径，把新判据塞进去会改变它们的历史结论。
  // 这条告警的用途是「`ok:true` 时也能看见某一轴被整段削掉」——那正是本包修的失效模式：
  // `60239` 曾以 `spanZ=7/12`、`validate` 0 error 的姿态静默通过全部既有门禁。
  const depthTruncationWarning = truncatedAxes.length > 0;
  const truncationReasons = [];
  if (depthTruncationWarning) {
    const detail = truncatedAxes
      .map((k) => {
        const a = AXES.find((x) => x.key === k);
        return `${a.label} ${rec[k]}/${exp[k]} = ${(rec[k] / exp[k] * 100).toFixed(1)}%`;
      })
      .join('，');
    truncationReasons.push(
      `单轴截断告警：${detail} < ${(trunc * 100).toFixed(0)}%（该轴被整段削掉，`
      + '典型原因是多视角雕刻把主体锚框撑大或票选把外缘削掉；validate 仍可能报 0 error）',
    );
  }

  const recVol = checked.reduce((n, a) => n * rec[a.key], 1);
  const expVol = checked.reduce((n, a) => n * exp[a.key], 1);
  const volumeRatio = +(recVol / expVol).toFixed(4);
  const tooSmall = volumeRatio < 1;
  if (volumeRatio < minVol) {
    reasons.push(`体积比 ${volumeRatio} < 下限 ${minVol}（模型整体偏小）`);
  }

  return {
    ok: reasons.length === 0,
    label, tolerance: tol, minVolumeRatio: minVol, truncationRatio: trunc,
    reconstructed: rec, expected: exp,
    volumeRatio, tooSmall, axes: rows,
    axisSpanRatios: Object.keys(axisSpanRatios).length ? axisSpanRatios : null,
    truncatedAxes,
    depthTruncationWarning,
    // 旁挂告警文本（不进 `reasons`、不进 `ok`）：`reasons` 是「为什么没通过」的口径，
    // 截断告警恰恰是在**通过**时也要能看见的那一类，两者语义不同，不能混在一个数组里。
    ...(truncationReasons.length ? { truncationReasons } : { truncationReasons: [] }),
    ...(reasons.length ? { reasons } : { reasons: [] }),
  };
}

/**
 * parseDimsOverride：把 CLI `--dims 10x10x30` / MCP `dims` 解析成 {xStuds,zStuds,yPlates}。
 *
 * 接受对象或 `WxDxH` 字符串；非法/缺轴/任一轴 < 2 一律返回 null（由调用方报错），绝不猜默认值——
 * 一个悄悄回退的默认尺寸会把「用户声明的绝对尺度」变成又一个不可解释的隐含假设。
 */
export function parseDimsOverride(dims) {
  if (dims == null) return null;
  if (typeof dims === 'string') {
    const m = dims.match(/^(\d+)[xX×](\d+)[xX×](\d+)$/);
    if (!m) return null;
    const parsed = { xStuds: Number(m[1]), zStuds: Number(m[2]), yPlates: Number(m[3]) };
    return [parsed.xStuds, parsed.zStuds, parsed.yPlates].every((v) => v >= 2) ? parsed : null;
  }
  if (typeof dims !== 'object') return null;
  const xStuds = Number(dims.xStuds);
  const zStuds = Number(dims.zStuds);
  const yPlates = Number(dims.yPlates);
  if (![xStuds, zStuds, yPlates].every((v) => Number.isFinite(v) && v >= 2)) return null;
  return { xStuds, zStuds, yPlates };
}

/**
 * evaluateScaleBundle：**组合量纲门禁**——把「同一份产物尺寸」同时对齐多个独立锚点。
 *
 * 为什么要组合而不是让各入口各写一遍：CLI、photo-loop、优化快照、基准四处都要「产物 bbox
 * vs 声明/期望尺寸」，早先每个入口自己拼 `evaluateScaleGate`，措辞与「无锚怎么表达」各不相同
 * （有的把没有锚读成通过）。这里统一成一份纯函数：
 *   · `declared`（本入口自己声明的尺寸，如 CLI `--dims`）—— 只要声明了就能比，证明「声明与产物一致」；
 *   · `expected`（调用方已知的真实尺寸，如 `--expected-dims` / 基准真值）—— 更强，直接钉绝对尺度。
 *
 * 语义与 `evaluateScaleGate` 一致：**没有任何可比锚点时 `available:false` 且 `ok:true`**
 * （不阻断流程），但要显式带 `note` 说明「未执行量纲验收」，不得被读成「已通过」。
 * 一旦有锚点却因缺产物尺寸而 `skipped`，`ok` 就是 `false`——「没量到」不等于「量得过」。
 *
 * @param {object} o
 * @param {object|null} [o.built]      产物实测尺寸 {xStuds,zStuds,yPlates}
 * @param {object|null} [o.declared]   本入口声明的尺寸
 * @param {object|null} [o.expected]   外部已知的真实尺寸
 * @param {number} [o.tolerance]       逐轴相对误差上限（透传 evaluateScaleGate）
 * @param {number} [o.minVolumeRatio]  体积比下限（透传 evaluateScaleGate）
 * @param {number} [o.truncationRatio] 单轴收缩判据下限（透传 evaluateScaleGate）
 * @returns {{ok:boolean, available:boolean, built:object|null, declared:object|null,
 *   expected:object|null, checks:object[], reasons:string[],
 *   axisSpanRatios:object|null, truncatedAxes:string[], depthTruncationWarning:boolean,
 *   truncationReasons:string[], note?:string}}
 */
export function evaluateScaleBundle({
  built = null, declared = null, expected = null, tolerance, minVolumeRatio, truncationRatio,
} = {}) {
  const checks = [];
  const reasons = [];
  const run = (label, exp) => {
    if (!exp) return;
    const check = evaluateScaleGate({
      label, reconstructed: built, expected: exp, tolerance, minVolumeRatio, truncationRatio,
    });
    checks.push(check);
    if (check.skipped) reasons.push(`${label}：量纲验收未执行（${check.skipped}）`);
    else if (!check.ok) for (const reason of check.reasons) reasons.push(`${label}：${reason}`);
  };
  run('built-vs-declared', declared);
  run('built-vs-expected', expected);
  const available = checks.some((c) => !c.skipped);
  // 单轴截断诊断只做**汇总旁挂**：任一检查报截断即整体告警（按首个报告的检查取名，
  // 避免同一份产物的两条检查各写一遍同样的三段轴名）。
  const truncated = checks.filter((c) => c.depthTruncationWarning);
  const anyTruncated = truncated.length > 0;
  const worstRatios = {};
  for (const c of checks) {
    for (const [k, v] of Object.entries(c.axisSpanRatios || {})) {
      if (worstRatios[k] == null || v < worstRatios[k]) worstRatios[k] = v;
    }
  }
  const truncatedAxes = Object.keys(worstRatios)
    .filter((k) => worstRatios[k] < (checks[0]?.truncationRatio ?? DEFAULT_TRUNCATION_RATIO) - 1e-9);
  return {
    ok: reasons.length === 0,
    available,
    built: normalizeDims(built),
    declared: normalizeDims(declared),
    expected: normalizeDims(expected),
    // 阈值随结果一起回传：下游（photo-loop 状态、基准报告）不必再 import 默认值才能复述口径。
    tolerance: checks[0]?.tolerance ?? DEFAULT_SCALE_TOLERANCE,
    minVolumeRatio: checks[0]?.minVolumeRatio ?? DEFAULT_MIN_VOLUME_RATIO,
    truncationRatio: checks[0]?.truncationRatio ?? DEFAULT_TRUNCATION_RATIO,
    checks,
    reasons,
    // ── 单轴截断旁挂诊断（不参与 `ok`）──────────────────────────────────────
    axisSpanRatios: Object.keys(worstRatios).length ? worstRatios : null,
    truncatedAxes,
    depthTruncationWarning: anyTruncated,
    truncationReasons: truncated.flatMap((c) => c.truncationReasons || []),
    ...(anyTruncated
      ? {
        depthTruncationNote: '单轴截断只作诊断、不改变 ok：它标记「某一条轴被整段削掉」，'
          + '此时 validate 仍可能报 0 error，须回看多视角雕刻的主体锚框与票选阈值。',
      }
      : {}),
    ...(available ? {} : { note: '没有可比对的声明/期望尺寸：本次未执行量纲验收（不等于通过）' }),
  };
}

/**
 * evaluateSolvedDimsScale：诊断阶段的量纲自检 —— 「照片凸点周期（独立绝对尺度锚点）」vs「反解尺寸」。
 *
 * 只比 X/Z：凸点周期只直接给出平面格数，Y 由照片宽高比推导，拿它自比没有独立信息。
 * 锚点不可用时返回 `skipped`（明确登记「未执行」），不得冒充通过。
 */
export function evaluateSolvedDimsScale({ solvedDimensions = null, studPitchEstimate = null } = {}) {
  const pitch = studPitchEstimate;
  if (pitch && pitch.ok && Number.isFinite(pitch.xStuds) && Number.isFinite(pitch.zStuds) && solvedDimensions) {
    return evaluateScaleGate({
      label: 'stud-pitch-vs-solved',
      reconstructed: solvedDimensions,
      expected: { xStuds: pitch.xStuds, zStuds: pitch.zStuds, yPlates: solvedDimensions.yPlates },
      axes: ['xStuds', 'zStuds'],
    });
  }
  return {
    ok: false,
    skipped: pitch && pitch.reason ? `stud-pitch-unavailable:${pitch.reason}` : 'stud-pitch-unavailable',
    label: 'stud-pitch-vs-solved',
    reasons: [],
  };
}
