/**
 * @fileoverview Phase 18-F1 / F4 —— 局部砖缝与参考结构的独立一致性评估 + 砖缝像素判据 PR/F1。
 *
 * ── 它回答两个互相独立的问题 ────────────────────────────────────────────────
 *  1. **结构一致性（F4）**：某单一配置下所有物理有效 `split` 候选所声称的「新增 / 消失」砖缝，
 *     与**参考几何**（纯事后标注）是否一致。逐条候选给出 `newStatus` / `goneStatus` /
 *     `changeStatus`，并给出「每条独立新增缝是否真的在某张照片上几何可见」（`visibleNew`）。
 *  2. **像素判据 PR/F1（F1）**：把 `measureSeamProfile`（B2，已冻结）当成被判定的检测器，
 *     在**候选观察窗口**上统计 TP / FP / TN / FN。参考标签只用于事后判定，
 *     绝不回流进检测器（本模块不参与任何阈值调参）。
 *
 * ── 接口（固定同步签名）─────────────────────────────────────────────────────
 * ```js
 * evaluateLocalSeams({ entries, grid, labelUnit, measureSeamProfile? })
 * ```
 *  · `entries`：单一配置下**所有物理有效** `split` 的 `[{ id, inspection }]`；
 *    `inspection` 是 `inspectCandidateSeams`（`tools/seam-visibility.mjs`）的原始返回
 *    `{ reason, groups: [{ key, change: 'new'|'gone', observations: [{ unit, face, photoId,
 *    state, why, frame, ... }] }] }`。注意同一 `unit` 会在不同视角下重复出现。
 *  · `grid`：原始网格，只用 `grid.colorViews`（按 `photoId` 找图）与 `photoId` 存在性；
 *    本模块不读 `src/`、不重算几何、不调用 `projectVoxelToView`。
 *  · `labelUnit({ unit, grid })`：**注入**的参考几何标注函数，返回
 *    `{ label: 'seam'|'solid'|'void'|'unknown', reason, visibleIn: [photoId], segments: [{ photoId, face, p0, p1, cross? }] }`。
 *    它是纯事后标注（参考几何 / 参考结构投影），不读本模块的输出。
 *  · `measureSeamProfile`：可选注入，默认 `tools/seam-profile.mjs` 的实现；仅供测试替换。
 *
 * ── 标签 → 判据（结构层）────────────────────────────────────────────────────
 *  · `seam`：参考几何在这一格里两侧是**不同实体**（真实存在的砖缝）。
 *  · `solid`：参考几何里这里是**连续实心**（同件跨过 / 同层同件连成一片）。
 *  · `void`：参考几何在这一格**双方都没有实体**——局部缺实体矛盾，与候选方向无关一律 `mismatch`。
 *  · `unknown`：参考无法判定（遮挡 / 超出参考模型 / 无可比视图），保留为 `unknown`，不空通过。
 *  · 新增缝要求 `seam`，消失缝要求 `solid`；`void` 两个方向都是 `mismatch`。
 *  · 一类变化下没有任何单位 → `none`（空类，不是通过）；`changeStatus` 只在**该类全部单位匹配**
 *    时为 `match`，任何已知冲突优先 `mismatch`，其余一律 `unknown`。
 *  · 入口级异常（`inspection` 缺失 / `reason !== 'ok'` / 分组或单位形状非法）一律把该行
 *    `changeStatus` 判为 `unknown`：异常绝不被当成「没有变化所以通过」。
 *
 * ── 像素层口径（F1，写死在这里，输出里的 `contract.pixel` 也带同一段）────────────
 *  · 视图只从 `grid.colorViews` 按 `photoId` 取；测量只用 `measureSeamProfile({ view, frame })`。
 *  · 可靠窄缝 = `state === 'seam' && score >= 0.5`（与 `tools/seam-selection.mjs` 同一可靠线）。
 *  · 测量单位 = `(axis, x, y, z, photoId, face)`，**跨候选只去重一次**：同一观测绝不重复计数，
 *    重复出现只累计 `metrics.duplicates`。
 *  · 正例（`label === 'seam'`）要求：B1 有效窗口（`state !== 'unusable'` 且 `frame` 合法）、
 *    参考可判定、且 `photoId ∈ visibleIn` **并**有一条同 `photoId` **同 `face`** 的参考 `segments`。
 *  · 负例（`label === 'solid'`）口径相同：`F2` 必须对同位置的 solid 也给出 `segments`，
 *    负例同样要按 `photoId` **和** `face` 确认可见（否则这条观察不是「这块实心面在照片里看得见」）。
 *  · 测量窗口取 B1 观测的 `frame`；该观测没有窗口时退到参考段自带的 `frame` 或 `p0/p1/cross`。
 *    两者都没有 → `no-window` 排除（负例绝不因「没测到窄缝」而被记成真阴性）。
 *  · **真实 B1 的不可测观测没有 `face`**：`tools/seam-visibility.mjs` 的 inspect 只在 `frame` 非空时
 *    并入 `face`，不可测时只回 `{ unit, photoId, dir, state:'unusable', why, frame:null }`。
 *    这类**合法不可测**观测保留单位结构标签，按 `unit + photoId` 去重，只计入像素排除并记
 *    `unusable-<why>`（grazing / occluded / mask-edge / no-face …）：既不虚构 `face`，也**不**
 *    用参考段补票，更不污染 `changeStatus`（它是 B1 的可测性事实，不是参考与候选的结构冲突）。
 *  · 仍然拒绝的只有契约破坏：缺 `photoId`、或 `state !== 'unusable'`（可测）却缺 `face` ——
 *    一律 `anomaly = 'invalid-observation'` 且该行 `changeStatus = 'unknown'`。
 *  · 判定：检测器给可靠 `seam` → 预测为「有缝」；给 `flat` → 预测为「无缝」。据此
 *    正例×有缝 = tp，正例×无缝 = fn，负例×有缝 = fp，负例×无缝 = tn。
 *  · `unclear`：检测器明确表示「说不清」，两个方向都**排除**（既不冒充 tp/fn，也不冒充 tn/fp），
 *    计入 `metrics.excluded.byReason['detector-unclear']` 与 `excluded.positives/negatives`。
 *  · 缺窗口 / 缺视图 / `unusable`（含像素数据非法）：同样**排除并记原因**，绝不当真阴性。
 *  · 分母为 0 时 `precision` / `recall` / `f1` 一律 `null`，不写 0 / 1 冒充。
 *  · 指标**只覆盖候选观察窗口**：不能当作全图召回率，也不能外推到未被候选触碰的区域。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *  · 同步、纯函数：不读文件、不联网、无随机、无全局可变状态、**不修改任何入参**、结果可 JSON 序列化。
 *  · 只复用 `tools/seam-profile.mjs` 的 `measureSeamProfile`；不导入任何同事新模块、不碰 `src/`。
 *  · 每行输出只有 id / 状态 / 逐单位标签与可见机位；不含图像、网格、模型或像素。
 *  · `metrics.states` 只统计真正跑过 `measureSeamProfile` 的状态；被 B1 判为不可测的观测从没测量，
 *    只出现在 `metrics.excluded.byReason['unusable-*']` 里。
 */
import { measureSeamProfile as defaultMeasure } from './seam-profile.mjs';

/** 与 `tools/seam-selection.mjs` 同一个可靠线：分数不过半不算「可靠窄缝」。 */
const RELIABLE_SCORE = 0.5;
const LABELS = new Set(['seam', 'solid', 'void', 'unknown']);
const CHANGES = new Set(['new', 'gone']);
const OBS_STATES = new Set(['strong', 'flat', 'unclear', 'unusable']);
const PROFILE_STATES = new Set(['seam', 'flat', 'unclear', 'unusable']);
const AXES = new Set(['x', 'y', 'z']);

/** 输出里的口径说明：随结果一起返回，避免指标被读成「全图召回率」。 */
const CONTRACT = Object.freeze({
  unit: '单位按 (axis,x,y,z) 去重，change 语义保留（同一格可同时作为 new 与 gone 出现）',
  status: 'new 要求 seam、gone 要求 solid；void 两个方向都算 mismatch；unknown 保留；空类为 none',
  drive: 'changeStatus 只有该类全部单位 match 才 match，已知冲突优先 mismatch，异常/缺 inspection 一律 unknown',
  visibleNew: '每条独立新增缝（group）至少有一个 label=seam 的单位，其参考 segments 里存在 photoId ∈ visibleIn 的可投影段',
  pixel: '可靠窄缝 = state=seam 且 score>=0.5；单位 (axis,x,y,z,photoId,face) 跨候选只测一次；'
    + '正例与负例都要求同一 photoId 且同一 face 在参考几何里确实可见；unclear/缺窗口/缺视图/unusable 一律排除并记原因，不当真阴性',
  b1Unusable: '真实 B1 不可测观测没有 face：保留单位标签、按 unit+photoId 去重、只记 excluded 的 unusable-<why>，'
    + '不算异常、不虚构 face、不借参考段补票、不影响 changeStatus；缺 photoId 或可测却缺 face 仍判 invalid-observation',
  scope: 'tp/fp/tn/fn 只覆盖候选观察窗口，不能宣称全图召回',
});

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const num = (v) => typeof v === 'number' && Number.isFinite(v);
const isVec2 = (v) => Array.isArray(v) && v.length >= 2 && num(v[0]) && num(v[1]);

/** 像素窗口：两段端点 + 非零横跨向量（与 `seam-selection` 的 `frameOk` 同口径）。 */
function frameOk(frame) {
  if (!isObj(frame)) return false;
  for (const point of [frame.p0, frame.p1, frame.cross]) {
    if (!isVec2(point)) return false;
  }
  return Math.hypot(frame.cross[0], frame.cross[1]) > 1e-9;
}

/** 合法单位：轴名 + 三个整数格坐标；`plane` 只作为附加诊断保留。 */
function unitOk(unit) {
  if (!isObj(unit) || !AXES.has(unit.axis)) return false;
  return [unit.x, unit.y, unit.z].every((v) => Number.isSafeInteger(v) && v >= 0);
}

/** B1 的不可测原因码：只接受短标识符，其它一律折成 `unspecified`（防止任意串进输出）。 */
function cleanWhy(why) {
  return typeof why === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(why) ? why : 'unspecified';
}

const unitKey = (unit) => `${unit.axis}|${unit.x}|${unit.y}|${unit.z}`;
const caseKey = (unit, photoId, face) => `${unitKey(unit)}|${photoId}|${face}`;

function uniquePhotoIds(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  for (const v of list) {
    if (typeof v === 'string' && v.trim() && !out.includes(v)) out.push(v);
  }
  return out;
}

/** 参考段：`{ photoId, face, p0, p1 }` 必需；`cross`（或整段 `frame`）可选，供负例/兜底取窗口。 */
function readSegment(raw) {
  if (!isObj(raw)) return null;
  const { photoId, face } = raw;
  if (typeof photoId !== 'string' || !photoId.trim()) return null;
  if (typeof face !== 'string' || !face.trim()) return null;
  const p0 = isVec2(raw.p0) ? [raw.p0[0], raw.p0[1]] : null;
  const p1 = isVec2(raw.p1) ? [raw.p1[0], raw.p1[1]] : null;
  const cross = isVec2(raw.cross) ? [raw.cross[0], raw.cross[1]] : null;
  const frame = frameOk(raw.frame) ? raw.frame : null;
  if (!p0 || !p1) return frame ? { photoId, face, p0: null, p1: null, cross: null, frame } : null;
  return { photoId, face, p0, p1, cross, frame };
}

/** 注入标注 → 规范化。任何形状问题都退化为 `unknown`（无法判定 ≠ 通过），不伪造标签。 */
function readLabel(raw) {
  if (!isObj(raw)) return { label: 'unknown', reason: 'label-invalid', visibleIn: [], segments: [] };
  const label = LABELS.has(raw.label) ? raw.label : 'unknown';
  const reason = typeof raw.reason === 'string' && raw.reason
    ? raw.reason
    : (LABELS.has(raw.label) ? 'ok' : 'label-invalid');
  const segments = Array.isArray(raw.segments)
    ? raw.segments.map(readSegment).filter(Boolean)
    : [];
  return { label, reason, visibleIn: uniquePhotoIds(raw.visibleIn), segments };
}

/** 参考几何是否在「这张照片 + 这个面」上可见：visibleIn 命中且存在同 photoId 同 face 的段。 */
function visibleInReference(label, photoId, face) {
  if (!label.visibleIn.includes(photoId)) return false;
  return label.segments.some((s) => s.photoId === photoId && s.face === face);
}

/** 参考是否至少投影出一个可见段（`visibleNew` 用：只看几何可投影，不看 B1 是否给了窗口）。 */
function projected(label) {
  return label.segments.some((s) => label.visibleIn.includes(s.photoId));
}

/** 相机视图表：与 `seam-visibility` 的 `colorViews` 同口径校验，按 photoId 去重取第一张。 */
function indexViews(grid) {
  const views = new Map();
  if (!Array.isArray(grid?.colorViews)) return views;
  for (const view of grid.colorViews) {
    if (!isObj(view)) continue;
    const { photoId, w, h, mask, colorImg } = view;
    if (typeof photoId !== 'string' || !photoId.trim() || views.has(photoId)) continue;
    if (![w, h].every((n) => Number.isInteger(n) && n >= 8)) continue;
    if (!mask || mask.length !== w * h) continue;
    if (!colorImg || (colorImg.length !== 3 * w * h && colorImg.length !== 4 * w * h)) continue;
    views.set(photoId, view);
  }
  return views;
}

const STATUS_OF = {
  new: { match: ['seam'], mismatch: ['solid', 'void'] },
  gone: { match: ['solid'], mismatch: ['seam', 'void'] },
};

const EMPTY_STATUS = 'none';
const UNKNOWN_STATUS = 'unknown';

function classStatus(unitRows) {
  if (!unitRows.length) return EMPTY_STATUS;
  if (unitRows.some((u) => u.status === 'mismatch')) return 'mismatch';
  if (unitRows.some((u) => u.status === 'unknown')) return UNKNOWN_STATUS;
  return 'match';
}

function changeStatus(statuses, anomaly) {
  if (statuses.includes('mismatch')) return 'mismatch';
  // 异常（缺 inspection / 非法分组或观测）绝不被当成「没变化所以通过」。
  if (anomaly) return UNKNOWN_STATUS;
  const known = statuses.filter((s) => s !== EMPTY_STATUS);
  if (!known.length) return EMPTY_STATUS;
  if (known.includes(UNKNOWN_STATUS)) return UNKNOWN_STATUS;
  return 'match';
}

function emptyCounts() {
  return { tp: 0, fp: 0, tn: 0, fn: 0 };
}

function finishMetrics(counts, state) {
  const { tp, fp, tn, fn } = counts;
  const precision = tp + fp > 0 ? tp / (tp + fp) : null;
  const recall = tp + fn > 0 ? tp / (tp + fn) : null;
  const f1 = precision === null || recall === null
    ? null
    : (precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall));
  return { tp, fp, tn, fn, precision, recall, f1, ...state };
}

function addCount(map, key) {
  map[key] = (map[key] ?? 0) + 1;
}

/**
 * 独立评估局部砖缝与参考结构的一致性，并在候选观察窗口上给出砖缝像素判据的 PR/F1。
 *
 * @param {object} input
 * @param {Array<{id: string, inspection: object}>} input.entries  单一配置下所有物理有效 split 的原始诊断
 * @param {object} input.grid  带 `colorViews` 的原始网格（只按 `photoId` 取图，其余字段不读）
 * @param {(input: {unit: object, grid: object}) => object} input.labelUnit  注入的参考几何事后标注
 * @param {(input: {view: object, frame: object}) => object} [input.measureSeamProfile]  可选注入，供测试替换
 * @returns {{rows: Array, metrics: object, cases: Array, contract: object}}
 */
export function evaluateLocalSeams(input = {}) {
  const { entries, grid, labelUnit } = input ?? {};
  if (!Array.isArray(entries)) throw new TypeError('entries 必须是数组 (input-invalid)');
  if (typeof labelUnit !== 'function') throw new TypeError('缺少注入的参考标注函数 labelUnit (input-invalid)');
  const measure = typeof input.measureSeamProfile === 'function'
    ? input.measureSeamProfile
    : defaultMeasure;

  const views = indexViews(grid);
  const labels = new Map();
  const cases = [];
  const seen = new Set();
  const counts = emptyCounts();
  const excludedByReason = {};
  const excludedByLabel = { seam: 0, solid: 0, void: 0, unknown: 0 };
  const states = { seam: 0, flat: 0, unclear: 0, unusable: 0 };
  const labelCounts = { seam: 0, solid: 0, void: 0, unknown: 0 };
  let duplicates = 0;

  /** 参考标注只按单位缓存一次：同一单位跨候选、跨视角只有一个参考结论。 */
  const labelOf = (unit) => {
    const key = unitKey(unit);
    if (labels.has(key)) return labels.get(key);
    let label;
    try {
      // 传副本：标注函数拿不到入参引用，也就改不动调用方的数据。
      label = readLabel(labelUnit({ unit: { ...unit }, grid }));
    } catch {
      label = { label: 'unknown', reason: 'label-threw', visibleIn: [], segments: [] };
    }
    labels.set(key, label);
    return label;
  };

  const rows = entries.map((entry, index) => {
    const rowId = typeof entry?.id === 'string' && entry.id.trim() ? entry.id : `candidate-${index + 1}`;
    let anomaly = !(typeof entry?.id === 'string' && entry.id.trim()) ? 'invalid-id' : null;
    const inspection = isObj(entry?.inspection) ? entry.inspection : null;
    let inspectionReason = 'no-inspection';
    let groups = [];
    if (inspection) {
      inspectionReason = typeof inspection.reason === 'string' && inspection.reason
        ? inspection.reason
        : 'invalid-diagnosis';
      groups = Array.isArray(inspection.groups) ? inspection.groups : [];
      if (!Array.isArray(inspection.groups)) anomaly ??= 'no-groups';
      if (inspectionReason !== 'ok') anomaly ??= `inspect-${inspectionReason}`;
    } else {
      anomaly ??= 'no-inspection';
    }

    const units = [];
    const newGroupVisible = [];

    for (const group of groups) {
      if (!isObj(group) || !CHANGES.has(group.change) || !Array.isArray(group.observations)) {
        anomaly ??= 'invalid-group';
        continue;
      }
      const groupUnits = [];
      for (const observation of group.observations) {
        if (!isObj(observation) || !unitOk(observation.unit)) {
          anomaly ??= 'invalid-observation';
          continue;
        }
        const unit = observation.unit;
        const label = labelOf(unit);
        const key = `${group.change}|${unitKey(unit)}`;
        let row = units.find((u) => u.key === key);
        if (!row) {
          row = {
            key,
            axis: unit.axis,
            x: unit.x,
            y: unit.y,
            z: unit.z,
            plane: Number.isSafeInteger(unit.plane) ? unit.plane : null,
            change: group.change,
            label: label.label,
            labelReason: label.reason,
            visibleIn: [...label.visibleIn],
            status: STATUS_OF[group.change].match.includes(label.label)
              ? 'match'
              : (STATUS_OF[group.change].mismatch.includes(label.label) ? 'mismatch' : 'unknown'),
          };
          units.push(row);
        }
        if (!groupUnits.includes(row)) groupUnits.push(row);

        // ── 像素层：只对 (unit, photoId, face) 首次出现的观测测量 ──
        // 真实 B1 在不可测时只回 { unit, photoId, dir, state:'unusable', why, frame:null }，
        // **没有 face**（`tools/seam-visibility.mjs` 的 inspect 只在 frame 非空时并入 `face`）。
        // 因此 face 缺失分两种：合法不可测（保留单位标签，只记像素排除）与契约破坏（拒绝）。
        const { photoId, face, state } = observation;
        if (typeof photoId !== 'string' || !photoId.trim()) {
          anomaly ??= 'invalid-observation';
          continue;
        }
        const observed = OBS_STATES.has(state) ? state : 'unusable';
        const faceName = typeof face === 'string' && face.trim() ? face : '';
        if (!faceName && observed !== 'unusable') {
          // 可测却缺 face：B1 契约被破坏，无从定位到具体外露面——拒绝，不猜面。
          anomaly ??= 'invalid-observation';
          continue;
        }
        const key6 = caseKey(unit, photoId, faceName);
        if (seen.has(key6)) { duplicates++; continue; }
        seen.add(key6);

        const observationFrame = observed !== 'unusable' && frameOk(observation.frame) ? observation.frame : null;
        const segment = faceName ? label.segments.find((s) => s.photoId === photoId && s.face === faceName) : null;
        const segmentFrame = segment && (segment.frame || (segment.p0 && segment.cross
          ? { p0: segment.p0, p1: segment.p1, cross: segment.cross }
          : null));
        const frame = observationFrame ?? (frameOk(segmentFrame) ? segmentFrame : null);
        const view = views.get(photoId);

        const record = {
          axis: unit.axis, x: unit.x, y: unit.y, z: unit.z, photoId, face: faceName || null,
          change: group.change, label: label.label, outcome: 'excluded', reason: '',
          state: null, score: null, reliable: false,
        };

        let outcome;
        let reason;
        if (label.label !== 'seam' && label.label !== 'solid') {
          outcome = 'excluded';
          reason = `label-${label.label}`;
        } else if (!faceName) {
          // 合法不可测：B1 说这条单位在这个机位测不了（grazing / occluded / mask-edge / no-face …），
          // 既没有 face 也没有窗口。只记像素排除与原因，不虚构 face、不拿参考段补票、不污染 changeStatus。
          outcome = 'excluded';
          reason = `unusable-${cleanWhy(observation.why)}`;
        } else if (!visibleInReference(label, photoId, faceName)) {
          // 参考几何没有确认「这张照片 + 这个面」确实看得见这块地方：不可测，不当真阳性/真阴性。
          outcome = 'excluded';
          reason = 'not-visible-in-reference';
        } else if (!frame) {
          outcome = 'excluded';
          reason = 'no-window';
        } else if (!view) {
          outcome = 'excluded';
          reason = 'no-view';
        } else {
          const measured = readProfile(measure, view, frame);
          if (!measured) {
            outcome = 'excluded';
            reason = 'detector-invalid';
          } else {
            record.state = measured.state;
            record.score = measured.score;
            states[measured.state] += 1;
            if (measured.state === 'unusable') {
              outcome = 'excluded';
              reason = 'detector-unusable';
            } else if (measured.state === 'unclear') {
              // 检测器说「说不清」：既不算检出也不算漏检，更不算真阴性。
              outcome = 'excluded';
              reason = 'detector-unclear';
            } else if (measured.state === 'seam' && measured.score >= RELIABLE_SCORE) {
              record.reliable = true;
              outcome = label.label === 'seam' ? 'tp' : 'fp';
              reason = 'reliable-seam';
            } else if (label.label === 'seam') {
              outcome = 'fn';
              reason = measured.state === 'seam' ? 'low-score-seam' : 'flat-on-seam';
            } else {
              outcome = 'tn';
              reason = measured.state === 'seam' ? 'low-score-seam' : 'flat-on-solid';
            }
          }
        }

        record.outcome = outcome;
        record.reason = reason;
        if (outcome in counts) counts[outcome] += 1;
        else {
          addCount(excludedByReason, reason);
          addCount(excludedByLabel, label.label);
        }
        cases.push(record);
      }

      if (group.change === 'new') {
        newGroupVisible.push(groupUnits.some((u) => u.label === 'seam'
          && projected(labelOf(u))));
      }
    }

    const newUnits = units.filter((u) => u.change === 'new');
    const goneUnits = units.filter((u) => u.change === 'gone');
    const newStatus = classStatus(newUnits);
    const goneStatus = classStatus(goneUnits);
    const statuses = [newStatus, goneStatus];
    for (const label of Object.keys(labelCounts)) {
      labelCounts[label] += units.filter((u) => u.label === label).length;
    }
    return {
      id: rowId,
      inspectionReason,
      newStatus,
      goneStatus,
      changeStatus: changeStatus(statuses, Boolean(anomaly)),
      visibleNew: newGroupVisible.length > 0 && newGroupVisible.every(Boolean),
      anomaly: anomaly ?? null,
      units: units.map(({ key, ...unit }) => unit),
    };
  });

  const excludedTotal = Object.values(excludedByReason).reduce((sum, n) => sum + n, 0);
  const metrics = finishMetrics(counts, {
    excluded: {
      total: excludedTotal,
      positives: excludedByLabel.seam,
      negatives: excludedByLabel.solid,
      byReason: excludedByReason,
      byLabel: { ...excludedByLabel },
    },
    denominators: {
      predictedPositive: counts.tp + counts.fp,
      actualPositive: counts.tp + counts.fn,
      measurable: counts.tp + counts.fp + counts.tn + counts.fn,
      excluded: excludedTotal,
    },
    states: { ...states },
    labelCounts: { ...labelCounts },
    duplicates,
  });

  return { rows, metrics, cases, contract: { ...CONTRACT } };
}

/** 新测量：形状不合法、抛错或分数越界都退化成 `null`（无法作为任何一侧证据）。 */
function readProfile(measure, view, frame) {
  try {
    const p = measure({ view, frame });
    if (!isObj(p) || !PROFILE_STATES.has(p.state)) return null;
    if (!num(p.score) || p.score < 0 || p.score > 1) return null;
    return { state: p.state, score: p.score, reason: typeof p.reason === 'string' ? p.reason : '' };
  } catch {
    return null;
  }
}
