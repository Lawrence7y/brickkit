/**
 * @fileoverview 照片前景掩膜的**质量证据**：这份掩膜能不能当真实轮廓用，为什么不能，怎么补。
 *
 * 为什么需要这一层：`degraded` 原本只是一个布尔值，作用是在 `overall` 均值里降权 0.3、
 * 并且跳过 `structuralGate`。于是同一条报告里会出现两种互相矛盾的读法：
 *   - 「降权了，所以分数仍然算数」—— 可 `ellipse-fallback` 的中心椭圆根本不是实拍轮廓，
 *     拿椭圆的 IoU 去讲「模型对不对」是**捏造**；
 *   - 「门禁跳过了，所以只是没量到」—— 但报告里没有任何字段说明**为什么**退化、
 *     退化到哪一步、下次该怎么补拍，等于把「关键视角其实没作数」这件事**掩盖**掉。
 *
 * 本模块把这条链路做成可复核的证据：
 *   - `code`   机器可读的退化类别（`ok` / `ellipse-fallback` / `border-marginal` / `subject-marginal` …）；
 *   - `reason` 中文说明（哪条背景通道失败、边界吸收率/背景占比/主体占比是多少、门槛是多少）；
 *   - `hint`   补拍或修清单的具体动作（给 `subject` 主体框 / 留出背景 / 用已审查外部掩膜）；
 *   - `usable` 这份分数能不能当「模型 ↔ 实拍轮廓」的度量（`false` 时仍会打一个降权分数，
 *              但报告明确标为不可用，不允许被当成通过证据）。
 *
 * 纯函数：只读掩膜对象上的既有字段（`maskPath` / `degraded` / `maskConfidence` / `degradeReason` /
 * `fgComponents` / `subjectIgnored`），不重算掩膜、不改打分口径。
 */

/** degraded 照片在 overall 均值里的权重（与 diff.js 的 wOf 同源，报告要能自证权重）。 */
export const DEGRADED_MEAN_WEIGHT = 0.3;

/** 逐掩膜路径的静态说明。 */
const PATH_INFO = Object.freeze({
  'subject-flood': { usable: true, label: '主体框内洪泛成功' },
  'subject-flood-marginal': { usable: false, label: '主体框内洪泛边缘结果' },
  'single-bg-flood': { usable: true, label: '四边单基准洪泛成功' },
  'single-bg-flood-marginal': { usable: false, label: '四边单基准边缘结果' },
  'multi-bg-flood': { usable: true, label: '外带多基准救援成功' },
  'white-bg-rescue': { usable: true, label: '白底救援成功' },
  'ellipse-fallback': { usable: false, label: '中心椭圆保底（不是实拍轮廓）' },
  'external-mask-png': { usable: true, label: '显式外部二值掩膜' },
  'near-white-flood': { usable: true, label: '说明书页近白洪泛' },
  'uniform-bg-flood': { usable: true, label: '说明书页统一底色洪泛' },
  'photo-sweep-fallback': { usable: true, label: '说明书页退回实拍容差扫描' },
});

const SUBJECT_HINT = '在清单该条写 `subject: [x,y,w,h]`（归一化主体框，见 docs/拍摄规范.md）';

/** 由结果对象上的既有字段推断「这一步为什么失败」。 */
function explainCode(A) {
  const d = A?.degradeReason ?? null;
  const path = A?.maskPath ?? null;
  if (path === 'ellipse-fallback') {
    // 只报**实际不成立**的那一条：把 0.922 < 0.85 这种没发生的比较写进报告，等于用错误的理由
    // 支撑一个正确的结论（结论对、理由错，复核者会照错的门槛去调参）。
    const bits = [];
    if (d && Number.isFinite(d.border) && Number.isFinite(d.borderFloor) && d.border < d.borderFloor) {
      bits.push(`四边背景吸收率 ${round(d.border)} < ${round(d.borderFloor)}`);
    }
    if (d && Number.isFinite(d.bgRatio) && Number.isFinite(d.bgMax) && d.bgRatio > d.bgMax) {
      bits.push(`背景占比 ${round(d.bgRatio)} > ${round(d.bgMax)}（背景已吞掉模型）`);
    }
    return {
      code: 'ellipse-fallback',
      reason: `背景基准不成立${bits.length ? `（${bits.join('，')}）` : ''}，退回中心椭圆保底：该掩膜不是实拍轮廓，`
        + '与它的 IoU 只作降级诊断，不能作为「模型对不对」的证据',
      hint: `${SUBJECT_HINT}；或让模型四周留出干净背景重拍；或提供已逐图审查的外部掩膜（photos[].foregroundMask.reviewed）`,
    };
  }
  if (path === 'subject-flood-marginal') {
    const bits = [];
    if (d && Number.isFinite(d.mainRatio) && Number.isFinite(d.minMain) && d.mainRatio < d.minMain) {
      bits.push(`最大前景连通块占比 ${round(d.mainRatio)} < ${round(d.minMain)}`);
    }
    return {
      code: 'subject-marginal',
      reason: `主体框内的洪泛只是边缘结果${bits.length ? `（${bits.join('，')}）` : ''}：模型被拆成了碎块或容差过松啃掉了一部分，`
        + '掩膜仍是真实轮廓但不完整，分数不可当通过证据',
      hint: '收紧/放宽 photos[].subject 主体框，让框刚好套住模型；或用外部掩膜',
    };
  }
  if (path === 'single-bg-flood-marginal') {
    const bits = [];
    if (d && Number.isFinite(d.border) && Number.isFinite(d.borderOk) && d.border < d.borderOk) {
      bits.push(`四边背景吸收率 ${round(d.border)} < ${round(d.borderOk)}`);
    }
    return {
      code: 'border-marginal',
      reason: `四边单基准洪泛只是边缘结果${bits.length ? `（${bits.join('，')}）` : ''}：掩膜边界混着没剥干净的背景，`
        + '轮廓仍是真实轮廓但不完整，分数不可当通过证据',
      hint: `${SUBJECT_HINT}；或换干净背景重拍；或加 --white-rescue（白底白件场景）`,
    };
  }
  if (A?.subjectIgnored?.code) {
    return {
      code: 'subject-unusable',
      reason: `清单给的 subject 主体框不可用（${A.subjectIgnored.reason}），已退回四边通道；该路径未必代表真实背景`,
      hint: '把 subject 改成刚好套住模型的框（不要用 [0,0,1,1] 全幅框）',
    };
  }
  return {
    code: 'degraded-unknown',
    reason: `掩膜被标为降级（maskPath=${path ?? 'null'}）但未记录退化原因，分数不可当通过证据`,
    hint: '复核 photos[].subject / 背景 / 外部掩膜，并重跑 diff 让报告记录退化原因',
  };
}

const round = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null);

/**
 * 一条掩膜的质量证据。
 *
 * @param {object|null} A 照片掩膜对象（`extractPhotoMask` / `extractManualMask` 的返回值）
 * @param {{kind?:string|null, frameClipped?:string[]|null}} [opts]
 * @returns {{
 *   usable:boolean, code:string, path:string|null, label:string|null, reason:string, hint:string|null,
 *   degraded:boolean, confidence:number|null, frameClipped:string[]|null,
 *   components:{count?:number,main?:number,major?:number}|null,
 *   meanWeight:number, evidence:object|null
 * }}
 */
export function classifyMaskEvidence(A, opts = {}) {
  const path = A?.maskPath ?? null;
  // degraded 以**该视角最终采用的判定**为准（照片掩膜 ∨ 渲染掩膜，见 runDiff 的 row.degraded）：
  // 否则会出现「行上 degraded=true、meanWeight=1」的自相矛盾，overall 的加权就无法复算。
  const degraded = opts.degraded === true || Boolean(A?.degraded);
  const renderOnlyDegraded = degraded && !A?.degraded;
  const info = path ? PATH_INFO[path] : null;
  const frameClipped = Array.isArray(opts.frameClipped) ? [...opts.frameClipped] : null;
  const components = A?.fgComponents ? { ...A.fgComponents } : null;
  const confidence = round(A?.maskConfidence);
  const base = {
    path,
    label: info?.label ?? null,
    degraded,
    confidence,
    frameClipped,
    components,
    meanWeight: degraded ? DEGRADED_MEAN_WEIGHT : 1,
    evidence: A?.degradeReason ?? null,
  };
  if (!A || !path) {
    return {
      ...base, usable: false, code: 'no-mask',
      reason: '没有掩膜诊断信息（该视角未走照片掩膜通道）',
      hint: null,
    };
  }
  if (renderOnlyDegraded) {
    return {
      ...base, usable: false, code: 'render-mask-degraded',
      reason: '照片掩膜本身可用，但渲染帧掩膜被标为降级：该视角的分数不可用（渲染掩膜异常，先查几何/渲染会话）',
      hint: '重跑 diff 并检查 render 警告与 LDraw 几何是否完整',
    };
  }
  // manual（说明书页）掩膜永不降级：白底渲染图的轮廓本身就是权威轮廓。
  if (opts.kind === 'manual' || path === 'near-white-flood' || path === 'uniform-bg-flood') {
    return {
      ...base, usable: true, code: 'ok',
      reason: info
        ? `说明书页掩膜（${info.label}），跳过椭圆保底与降权，可直接用于对账打分`
        : '说明书页掩膜通道，可直接用于对账打分',
      hint: null,
    };
  }
  if (degraded) {
    const ex = explainCode(A);
    return { ...base, usable: false, code: ex.code, reason: ex.reason, hint: ex.hint };
  }
  // 未降级但贴到画面边界：轮廓本身可信，但长宽比/尺度罚分反映的是取景。
  if (frameClipped) {
    return {
      ...base, usable: true, code: 'frame-clipped',
      reason: `${info?.label ?? path} 掩膜可信，但主体贴到画面边界（${frameClipped.join('/')}）：`
        + '长宽比与比例罚分反映的是取景，不是几何；应先补拍再据此改模型',
      hint: '重拍时把模型完整放进画面（四周留 5% 以上背景）',
    };
  }
  return {
    ...base, usable: true, code: 'ok',
    reason: info ? `掩膜走通 ${path}（${info.label}），可直接用于对账打分` : `掩膜走通 ${path}`,
    hint: null,
  };
}

/**
 * `report.overall.maskQuality`：把降级从「静默降权 0.3」变成逐条记账的汇总。
 *
 * @param {Array<{id?:string, score?:number|null, maskEvidence?:ReturnType<typeof classifyMaskEvidence>|null}>} rows
 */
export function summarizeMaskEvidence(rows) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && typeof r === 'object') : [];
  const withEvidence = list.map((r) => ({ row: r, ev: r.maskEvidence ?? null })).filter((x) => x.ev);
  const unusable = withEvidence.filter((x) => x.ev.usable === false);
  const usable = withEvidence.filter((x) => x.ev.usable !== false);
  const byCode = {};
  for (const x of withEvidence) byCode[x.ev.code] = (byCode[x.ev.code] ?? 0) + 1;
  return {
    total: withEvidence.length,
    usable: usable.length,
    unusable: unusable.length,
    byCode,
    degradedWeight: DEGRADED_MEAN_WEIGHT,
    unusableViews: unusable.map((x) => ({
      id: x.row.id ?? null,
      kind: x.row.kind ?? null,
      code: x.ev.code,
      path: x.ev.path,
      score: typeof x.row.score === 'number' ? +x.row.score.toFixed(4) : null,
      weight: x.ev.meanWeight,
      reason: x.ev.reason,
      hint: x.ev.hint,
    })),
    note: unusable.length
      ? `有 ${unusable.length} 张照片的掩膜不可用（${Object.entries(byCode).filter(([c]) => c !== 'ok' && c !== 'frame-clipped').map(([c, n]) => `${c}×${n}`).join(', ')}）：`
        + `它们仍按权重 ${DEGRADED_MEAN_WEIGHT} 计入了 overall 均值（口径未改），但分数不代表真实轮廓匹配，`
        + '不得作为「模型通过」的证据；按 unusableViews[].hint 补拍或修清单后重跑'
      : '所有视角的掩膜都可用',
  };
}
