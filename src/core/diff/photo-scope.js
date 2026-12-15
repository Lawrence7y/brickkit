/**
 * @fileoverview photos.json 条目的**对账范围**判定：整机视角 / 局部拆解视角 / 无关 kind。
 *
 * 为什么需要这一层：`diff` 的均分与 `structuralGate` 是**整机验收**口径，而 photos.json 里
 * 往往同时躺着整机外观照和局部拆解照（`detail` 特写、`interior` 内部、`module` 拆下的部件、
 * `layer` 分层、`exploded` 爆炸图）。把特写的掩膜拿去量整机轮廓，得到的分数
 * 既不能证明模型对、也不能证明模型错——它只是一次**错主体**的比较：
 *
 *   - 特写的取景是「贴着某几件零件」，长宽比与整机毫无关系，`bboxAspectSim` / `structureSim`
 *     会给出一个与几何无关的数；
 *   - 这类照片常在桌面/手上拍，背景不受控，掩膜极易退化成中心椭圆（实拍 A/B 对照的 6 张
 *     拆解照里 6 张都是 `ellipse-fallback`）。椭圆与整机轮廓的 IoU 是**捏造**出来的分数，
 *     却被 `degraded` 降权 0.3 后混进 `overall.score`——既污染了总分，又掩盖了真正失配的整机视角
 *     （降权不等于剔除，报告里只列 `degradedPhotos` 的 id，看不出「这 6 张根本不是整机视角」）。
 *
 * 因此默认**只把整机视角纳入整机对账**：
 *   - 整机视角：`exterior`（外观）/ `top`（俯视）/ `bottom`（仰视）/ `manual`（说明书页）
 *   - 局部拆解：`detail` / `interior` / `module` / `layer` / `exploded`
 *   - 其他 kind（拼错的、编辑器内部的、未来新增的）不算视角，按「无关」忽略但要留痕
 *
 * 三种**显式**放行路径（保证「明确单图诊断」不被误伤）：
 *   ① `diff --photo <id>`（`explicitIds`）：用户点名要看这张，那就是一张诊断图，照常打分；
 *   ② 清单该条写 `"includeInDiff": true`：逐图显式纳入；
 *   ③ 调用方传 `opts.includePartialViews`（工具/回归测试用）。
 * 局部视角被放行时行上带 `scope: "partial"`，`structuralGate` 不会拿它当整机判据。
 *
 * 本模块是纯函数（不读文件、不渲染、不碰打分权重），便于单测与报告复算。
 */

/** 整机视角 kind：这些条目始终参与整机对账（不因默认范围策略被排除）。 */
export const WHOLE_MODEL_KINDS = Object.freeze(['exterior', 'top', 'bottom', 'manual']);

/** 局部拆解视角 kind：默认排除在整机对账之外，只在显式放行时单独诊断。 */
export const PARTIAL_VIEW_KINDS = Object.freeze(['detail', 'interior', 'module', 'layer', 'exploded']);

/** 局部视角被默认排除时的 `skipped[].code`。 */
export const PARTIAL_VIEW_EXCLUSION_CODE = 'partial-view-excluded';

/** 局部视角被默认排除时的逐 kind 理由（写进 `report.skipped[]` 与 `report.photoScope`）。 */
export const PARTIAL_VIEW_REASONS = Object.freeze({
  detail: 'detail 是局部特写：拍的是几件小零件/侧面拼装处，与整机轮廓不是同一主体，'
    + '并入整机均值等于用特写掩膜去量整机轮廓（A/B 对照实测这 6 张全部退化为椭圆保底掩膜）',
  interior: 'interior 是内部/拆解视角：模型已打开或已取下部件，与闭合整机的投影不可比',
  module: 'module 是拆下的子模块：渲染的是子模型或整机都不是实物那一步的状态',
  layer: 'layer 是分层拆解图：只覆盖某一层，整机投影必然比它高得多',
  exploded: 'exploded 是爆炸图：零件在空间上被拉开，与闭合整机的轮廓不可比',
});

const DEFAULT_PARTIAL_REASON = '局部拆解/特写视角：与闭合整机的投影不可比，默认不并入整机 diff 均值';

/** 放行说明（写进报告，让人一眼看出「这张为什么进来了」）。 */
export function partialAdmitReason(kind) {
  const base = PARTIAL_VIEW_REASONS[kind] ?? DEFAULT_PARTIAL_REASON;
  return `${base}；本次已按显式请求放行，仅作单图诊断，不计作整机视角`;
}

/** kind → 对账范围。未知 kind 归 'unknown'（不是视角，忽略但留痕）。 */
export function photoScopeOf(kind) {
  const k = String(kind ?? '').trim().toLowerCase();
  if (WHOLE_MODEL_KINDS.includes(k)) return 'whole-model';
  if (PARTIAL_VIEW_KINDS.includes(k)) return 'partial';
  return 'unknown';
}

/**
 * 单条 photos.json 条目的范围判定。
 *
 * @param {{id?:string, kind?:string, includeInDiff?:boolean}|null} entry
 * @param {{explicitIds?:string[]|null, allowPartialViews?:boolean}} [opts]
 *   explicitIds：调用方点名的照片 id（`diff --photo`）；null/空表示没点名。
 *   allowPartialViews：整体放行局部视角（工具/回归测试通道）。
 * @returns {{
 *   accepted:boolean,
 *   scope:'whole-model'|'partial'|'unknown',
 *   kind:string,
 *   code:string,
 *   reason:string|null,
 *   explicit:boolean
 * }}
 *   accepted=false 的两种情形用 code 区分：
 *     `partial-view-excluded` —— 局部视角，默认排除（skipped，报告给出理由）；
 *     `unknown-kind`          —— 不是对账认可的视角类型（ignored，报告给出理由）。
 */
export function classifyPhotoScope(entry, opts = {}) {
  const kind = String(entry?.kind ?? '');
  const scope = photoScopeOf(kind);
  const explicitIds = Array.isArray(opts.explicitIds) ? opts.explicitIds : null;
  const explicit = Boolean((explicitIds && explicitIds.includes(entry?.id)) || entry?.includeInDiff === true);
  if (scope === 'whole-model') {
    return { accepted: true, scope, kind, code: 'whole-model-view', reason: null, explicit: false };
  }
  if (scope === 'unknown') {
    return {
      accepted: false,
      scope,
      kind,
      code: 'unknown-kind',
      reason: `kind「${kind || '(空)'}」不是对账认可的视角类型（整机视角：${WHOLE_MODEL_KINDS.join('/')}；`
        + `局部拆解：${PARTIAL_VIEW_KINDS.join('/')}），未参与对账`,
      explicit,
    };
  }
  if (opts.allowPartialViews === true) {
    return { accepted: true, scope, kind, code: 'partial-view-opt-in', reason: partialAdmitReason(kind), explicit: false };
  }
  if (explicit) {
    return { accepted: true, scope, kind, code: 'partial-view-explicit', reason: partialAdmitReason(kind), explicit: true };
  }
  return {
    accepted: false,
    scope,
    kind,
    code: PARTIAL_VIEW_EXCLUSION_CODE,
    reason: `${PARTIAL_VIEW_REASONS[kind] ?? DEFAULT_PARTIAL_REASON}。`
      + '默认整机 diff 不评它：需要看这张时用 `diff --photo '
      + `${entry?.id ?? '<id>'}` + '`，或在清单该条写 `"includeInDiff": true` 显式纳入',
    explicit: false,
  };
}

/**
 * 把逐条范围判定汇总成 `report.photoScope`（报告必须能自证「这份分数由哪些视角算出」）。
 *
 * @param {Array<{id?:string, kind?:string, classification:ReturnType<typeof classifyPhotoScope>}>} decisions
 * @param {{allowPartialViews?:boolean, photoFilter?:string[]|null}} [opts]
 */
export function summarizePhotoScope(decisions, opts = {}) {
  const rows = Array.isArray(decisions) ? decisions : [];
  const wholeModel = [];
  const includedPartial = [];
  const excludedPartial = [];
  const ignoredKinds = [];
  for (const d of rows) {
    const id = d?.id ?? null;
    const c = d?.classification ?? null;
    if (!c) continue;
    if (c.accepted && c.scope === 'whole-model') wholeModel.push(id);
    else if (c.accepted && c.scope === 'partial') includedPartial.push({ id, kind: c.kind, code: c.code });
    else if (c.code === PARTIAL_VIEW_EXCLUSION_CODE) excludedPartial.push({ id, kind: c.kind, code: c.code, reason: c.reason });
    else ignoredKinds.push({ id, kind: c.kind, code: c.code, reason: c.reason });
  }
  const note = excludedPartial.length
    ? `默认整机 diff 只评整机视角（${WHOLE_MODEL_KINDS.join(' / ')}）：本次排除了 ${excludedPartial.length} 张局部拆解/特写图`
      + `（${excludedPartial.map((x) => x.id ?? '(未命名)').join(', ')}），它们不计入 overall 均值与 structuralGate；`
      + '单图诊断请用 `diff --photo <id>`'
    : `默认整机 diff 只评整机视角（${WHOLE_MODEL_KINDS.join(' / ')}）：本次没有局部拆解/特写图被排除`;
  return {
    defaultScope: 'whole-model',
    wholeModelKinds: [...WHOLE_MODEL_KINDS],
    partialViewKinds: [...PARTIAL_VIEW_KINDS],
    allowPartialViews: Boolean(opts.allowPartialViews),
    ...(Array.isArray(opts.photoFilter) && opts.photoFilter.length ? { photoFilter: [...opts.photoFilter] } : {}),
    wholeModel,
    includedPartial,
    excludedPartial,
    ignoredKinds,
    note,
  };
}
