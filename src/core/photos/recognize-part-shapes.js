/**
 * Phase 50A: 从已登记照片识别草稿中外形错误的零件，并按多视角证据给出件号候选。
 *
 * 接口（.tmp/orca50/contract.md）：
 *   recognizePartShapes(model, catalog, contexts, options = {}) → 同步
 *   { ok, errors:[{code,msg}], truncated:boolean, rows:[...], identityAccepted:false, applied:0, ... }
 *
 * 每个草稿实例一行：
 *   { partId, decision:'review-candidate'|'ambiguous'|'insufficient'|'keep', candidate:string|null,
 *     supportGroups:number, reasons:string[], ...紧凑诊断 }
 *   仅 review-candidate 有非 null 的 candidate（件号字符串）。ok:true 且无证据时弃权。
 *
 * 做法：
 *   1. 复用 correction-evidence.prepareContexts / validateModel 做入参、配准、独立视角组校验
 *      （固定相机，SHA-256 + ≤20° 球面方向归并），并复用 validate(STRICT_OPTS) 做候选的物理检查。
 *   2. 复用 fine-part 真实 DAT 三角面：以「精细基线整机光栅 vs 照片 mask」逐视图计算误差，
 *      再按 8 邻域邻接的基线唯一归属像素归因到实例（photo-extra / model-extra），得到可疑实例。
 *   3. 对每个可疑实例召回合法候选件号：同底面族（candidatePartNumbers，保持其 familyScore 顺序）
 *      + 有界数量的跨底面补充（partBoxes 几何距离最近）。候选先做单视图精细预筛（不消耗 trial
 *      预算，仅排序），按 maxCandidatesPerTarget 取前若干进入全视图正式评估。
 *   4. 正式评估：evaluateCandidateShape（recognize-shape-evidence）在固定基准相机下把候选整机
 *      替换后的真实 DAT 三角面投影与照片 mask 对比；只有可唯一归属到被改实例、不在边界不确定带
 *      的轮廓变化计为支持/回退；独立组内取最差代表，重复方向绝不加票。
 *   5. 候选需通过物理检查（validate(STRICT_OPTS) 不引入新的结构错误/警告），且通过
 *      collectHypothesisLocks / validateFreshReview / candidatePartNumbers / hypothesisGeometrySupported；
 *      被锁/受保护/字段声明不可搜索的实例绝不输出 review-candidate，candidate 恒为 null。
 *
 * 预算与披露：
 *   · options.maxTrials 为正整数，默认 24（全局预算：一次候选件号「固定相机全视图精细评估 + 物理校验」= 1 trial）。
 *     预算耗尽后未评估的候选不评估（row.truncated=true），整体 truncated 如实置 true。
 *   · 每实例最多 maxCandidatesPerTarget（默认 6）个召回候选；单视图预筛 Limited 到 maxScreenCandidates
 *     （默认 200）个候选；召回按影响排序，超出不扩大并如实计入 candidatesOmittedByCap。
 *   · 不受支持的目录件（缺 DAT / 非刚体 / 不占位）不进入候选；未覆盖类见 RECOGNIZE_PART_SHAPES_LIMITATIONS。
 *   · 全部失败关闭；不写盘、不修改输入，identityAccepted 恒 false、applied 恒 0。
 */

import { partBoxes, validate } from '../core.js';
import { STRICT_OPTS, extras } from '../convert/trial-substitutions.js';
import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  createIssueSink,
  prepareContexts,
  resolveCatalogPartsMap,
  validateModel,
} from '../repair/correction-evidence.js';
import {
  candidatePartNumbers,
  collectHypothesisLocks,
  hypothesisGeometrySupported,
  validateFreshReview,
} from '../repair/part-hypotheses-candidates.js';
import { createFieldGuard } from '../repair/field-guard.js';
import { parseFieldConstraints } from '../repair/field-constraints.js';
import { autoFamilySupported } from '../repair/part-hypotheses-candidates.js';
import { byString } from '../repair/group-geometry.js';
import { unsupportedPoseReasons, FINE_GEOMETRY_LIMITS } from './fine-part-geometry.js';
import { prepareShapeViews, evaluateCandidateShape, attributeFineBaselineError } from './recognize-shape-evidence.js';

export const RECOGNIZE_PART_SHAPES_FORMAT = 'brickkit-recognize-part-shapes/1';

export const RECOGNIZE_SHAPE_THRESHOLDS = Object.freeze({
  /** 全局预算：一次（候选件号 × 全部可用视角精细评估 + 物理/锁校验）计 1 trial。 */
  defaultMaxTrials: 24,
  hardMaxTrials: CORRECTION_EVIDENCE_THRESHOLDS.maxTrials,
  /** 每个可疑实例最多召回的候选件号数（超出部分不评估、如实计入未覆盖）。 */
  maxCandidatesPerTarget: 6,
  /** 单视图精细预筛的候选数上限（不消耗 trial 预算，只用于召回排序）。 */
  maxScreenCandidates: 200,
  /** 跨底面召回上限（同底面合法域由 candidatePartNumbers 给出）。 */
  maxCrossFootprint: 32,
  /** 一个实例成为「轮廓可疑」所需的独立组数（与既有口径一致）。 */
  minIndependentViews: CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews,
  /** 成为候选所需的最少支持独立组数（一票回退否决）。 */
  minSupportGroups: CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews,
  /** 唯一胜者需在支持组相同的前提下，净改善像素领先次优候选的最小余量（否则近似并列 → ambiguous）。 */
  minUniqueNetPixelsMargin: 8,
  /** 单实例达到可疑的最小轮廓误差像素占比（相对其可见前景）与绝对像素下限。 */
  suspectMinErrorPixels: 6,
  suspectMinErrorRatio: 0.02,
  suspectMinVisiblePixels: CORRECTION_EVIDENCE_THRESHOLDS.minCandidateVisiblePixels,
  /** 紧凑输出上限。 */
  maxReasons: 12,
  maxBlocked: 64,
  maxText: 200,
});

export const RECOGNIZE_PART_SHAPES_LIMITATIONS = Object.freeze([
  '固定正交相机与已登记配准：只比较基准模型固定取景下的二值前景轮廓，不重拟合相机、不建模透视畸变或阴影。',
  '只读轮廓：不读取照片颜色，不依据零件名称/件号顺序贴标签，不修改模型、锁或照片；identityAccepted 恒为 false、applied 恒为 0。',
  '精细真实 DAT 三角面仅作为影子对照：候选整机用同一 provider 替换该实例后重新光栅化，基线三角面来自官方/派生 DAT；同形异件（相同三角面或相同外轮廓）只能标记并弃权。',
  '召回有界：同底面合法族（candidatePartNumbers）+ 有界跨底面补充 → 单视图精细预筛取前 maxCandidatesPerTarget 个进入全视图正式评估；限额外的未覆盖候选计入 candidatesOmittedByCap / recall-capped，绝不声称全目录穷尽。',
  '物理检查复用 validate(STRICT_OPTS)：候选替换后整模型不得引入新的结构错误/警告，否则不进入证据（计入 candidatesRejectedPhysical）；不建模真实受力或公差。',
  '不可见或遮挡：只认可唯一归属到被改实例、且在照片与基线边界不确定带之外的轮廓变化；并列深度、隐藏、裁切、弱可见（<4 唯一前景像素）一律不猜。',
  '独立组：重复 SHA-256 与夹角 ≤20° 的同向视角合并为一票，组内取最差代表（回退优先），不因多拍同方向而提高支持。',
  '锁定/受保护/字段声明不可搜索（search 为空）的实例或父件不输出候选，只在诊断中列出理由；锁与新鲜复核校验失败关闭。',
  '未覆盖类别：纯颜色差异、内部结构/连接钉/凸点数量差异、内部侧面纹饰、被完全遮挡的件、非刚体/运动件姿态、目录外或未载 DAT 的件。',
]);

const HEX64 = /^[0-9a-f]{64}$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const round6 = (v) => { const r = Math.round(v * 1e6) / 1e6; return Object.is(r, -0) ? 0 : r; };
const clip = (v, max = RECOGNIZE_SHAPE_THRESHOLDS.maxText) => {
  const s = typeof v === 'string' ? v : '';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

function emptyStats(maxTrials) {
  return {
    format: RECOGNIZE_PART_SHAPES_FORMAT,
    maxTrials,
    trialsUsed: 0,
    partialTrial: false,
    instances: 0,
    suspectInstances: 0,
    evaluatedCandidates: 0,
    screenedCandidates: 0,
    recalledCandidates: 0,
    candidatesOmittedByCap: 0,
    candidatesUnsupported: 0,
    candidatesLocked: 0,
    candidatesRejectedPhysical: 0,
    usableViews: 0,
    independentGroups: 0,
    duplicateShaViews: 0,
    noEvidence: false,
    truncated: false,
  };
}

function fail(errors, stats, warnings = []) {
  return {
    format: RECOGNIZE_PART_SHAPES_FORMAT,
    ok: false,
    errors,
    warnings,
    truncated: false,
    rows: [],
    reasons: ['invalid-input'],
    stats: { ...stats, truncated: false },
    limitations: [...RECOGNIZE_PART_SHAPES_LIMITATIONS],
    identityAccepted: false,
    applied: 0,
  };
}

/** 格式与选项校验；返回 {errors, options}。 */
function parseOptions(options) {
  const errors = [];
  if (options === undefined || options === null) options = {};
  if (!isObj(options)) {
    errors.push({ code: 'options-invalid', msg: 'options 必须是对象或省略' });
    return { errors, opts: {} };
  }
  const opts = options;
  if (opts.maxTrials !== undefined) {
    if (!Number.isInteger(opts.maxTrials) || opts.maxTrials < 1 || opts.maxTrials > RECOGNIZE_SHAPE_THRESHOLDS.hardMaxTrials) {
      errors.push({ code: 'max-trials-invalid', msg: `options.maxTrials 必须是 1..${RECOGNIZE_SHAPE_THRESHOLDS.hardMaxTrials} 的正整数` });
    }
  }
  if (opts.maxCandidatesPerTarget !== undefined
    && (!Number.isInteger(opts.maxCandidatesPerTarget) || opts.maxCandidatesPerTarget < 1 || opts.maxCandidatesPerTarget > 32)) {
    errors.push({ code: 'max-candidates-invalid', msg: 'options.maxCandidatesPerTarget 必须是 1..32 的整数' });
  }
  if (opts.modelSha256 !== undefined && !(typeof opts.modelSha256 === 'string' && HEX64.test(opts.modelSha256))) {
    errors.push({ code: 'model-sha256-invalid', msg: 'modelSha256 必须是 64 位十六进制字符串' });
  }
  if (opts.observations !== undefined && !isObj(opts.observations)) {
    errors.push({ code: 'observations-invalid', msg: 'options.observations 必须是对象' });
  }
  if (opts.review !== undefined && !isObj(opts.review)) {
    errors.push({ code: 'review-invalid', msg: 'options.review 必须是对象' });
  }
  if (opts.fieldConstraints !== undefined && !isObj(opts.fieldConstraints)) {
    errors.push({ code: 'field-constraints-invalid', msg: 'options.fieldConstraints 必须是对象' });
  }
  return { errors, opts };
}

/** 结构校验：复用 validateModel/prepareContexts 之前先做轻量形状校验。 */
export function validateRecognizeInputs(model, catalog, contexts) {
  const errors = [];
  if (!isObj(model) || !Array.isArray(model.parts)) errors.push({ code: 'model-invalid', msg: 'model 必须是含 parts 数组的对象' });
  if (!isObj(catalog) || !isObj(catalog.parts)) errors.push({ code: 'catalog-invalid', msg: 'catalog 必须含 parts 表' });
  if (!Array.isArray(contexts)) errors.push({ code: 'contexts-invalid', msg: 'contexts 必须是 { frame, registration } 数组' });
  return errors;
}

/**
 * 有界候选召回：构造该实例的候选件号列表。
 * 合法候选域（复用既有实现，不发明规则）：
 *   · 目录中与该实例底面相同（size 相同）且 hypothesisGeometrySupported 的件号（candidatePartNumbers 排序）；
 *   · 加上有界数量的跨底面容许件（autoFamilySupported，按体积/面积接近度稳定排序，截断到 maxCrossFootprint）。
 * 被详细物理检查否决的候选在此不重复实现——评估入口统一调用 candidatePartNumbers/hypothesisGeometrySupported。
 */
export function recallShapeCandidates(model, catalog, catalogMap, target, baseDef, options = {}) {
  const th = RECOGNIZE_SHAPE_THRESHOLDS;
  const maxCross = Number.isInteger(options.maxCrossFootprint) ? options.maxCrossFootprint : th.maxCrossFootprint;
  const blocked = new Map();
  let sameFootprint = [];
  try {
    sameFootprint = candidatePartNumbers(catalog, target, baseDef, undefined, blocked, { maxPartNumbers: 4096, maxOptionsPerTarget: 4096, perKindCap: 4096 });
  } catch {
    sameFootprint = [];
  }
  const seen = new Set([String(target.part ?? '')]);
  // 同底面合法候选：保留 candidatePartNumbers 的 familyScore 顺序（越切合越前）。
  const samePool = [];
  for (const d of Array.isArray(sameFootprint) ? sameFootprint : []) {
    const part = isObj(d) && typeof d.part === 'string' ? d.part : null;
    if (!part || seen.has(part)) continue;
    seen.add(part);
    samePool.push(part);
  }
  // 跨底面补充候选：按与基线实例的 partBoxes 几何距离（越接近越优先），截断到 maxCrossFootprint。
  const baselineBoxes = options.baselineBoxes || null;
  const crossScored = [];
  for (const partNo of Object.keys(catalog.parts).sort(byString)) {
    if (seen.has(partNo)) continue;
    const def = catalog.parts[partNo];
    if (!isObj(def) || !autoFamilySupported(baseDef, def)) continue;
    if (!hypothesisGeometrySupported({ ...target, part: partNo }, def)) continue;
    crossScored.push({ partNo, distance: boxDistance({ ...target, part: partNo }, def, baselineBoxes) });
  }
  crossScored.sort((a, b) => (a.distance - b.distance) || byString(a.partNo, b.partNo));
  const crossPool = crossScored.slice(0, maxCross).map((e) => e.partNo);
  return { samePool, crossPool };
}

/**
 * 几何相距度（免费排序键，仅用于把有限预算先花在最可能的候选上）：
 * 候选与基线实例的 partBoxes 世界盒差异（规范化盒边界差绝对值之和）——越小越接近。
 * 只用实体盒近似做排序，不做判定。
 */
function boxDistance(after, def, baselineBoxes) {
  if (!Array.isArray(baselineBoxes)) return Infinity;
  let boxes;
  try { boxes = partBoxes(after, def); } catch { return Infinity; }
  if (!Array.isArray(boxes) || !boxes.length) return Infinity;
  const canon = (list) => list
    .map((b) => [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1])
    .sort((a, b) => (a[0] - b[0]) || (a[2] - b[2]) || (a[4] - b[4]) || (a[1] - b[1]) || (a[3] - b[3]) || (a[5] - b[5]));
  const A = canon(boxes);
  const B = canon(baselineBoxes);
  let d = Math.abs(A.length - B.length) * 8;
  const n = Math.min(A.length, B.length);
  for (let i = 0; i < n; i += 1) {
    for (let k = 0; k < 6; k += 1) d += Math.abs(A[i][k] - B[i][k]);
  }
  return d;
}

/**
 * 最终判定（单实例，基于组级精细证据）。
 * @param {Array<{partNo, ev}>} evaluated 通过物理/锁校验且证据可用的候选
 * @returns {{decision, candidate, reasons, supportGroups}}
 */
function decideInstance(evaluated, th) {
  const usable = evaluated.filter((e) => e.ev && e.ev.ok === true);
  const qualified = usable.filter((e) => e.ev.supportGroups >= th.minSupportGroups && e.ev.regressGroups === 0);
  if (qualified.length === 0) {
    // 没有任何候选能在多视图上解释这个误差：不是本实例的问题（或证据不足），保持原样。
    if (usable.some((e) => e.ev.regressGroups > 0)) {
      return { decision: 'keep', candidate: null, supportGroups: 0, reasons: ['no-candidate-explains-error'] };
    }
    return { decision: 'keep', candidate: null, supportGroups: 0, reasons: ['no-candidate-supported'] };
  }
  qualified.sort((a, b) => (b.ev.supportGroups - a.ev.supportGroups)
    || (b.ev.netPixels - a.ev.netPixels)
    || (b.ev.gainedPixels - a.ev.gainedPixels)
    || byString(a.partNo, b.partNo));
  const best = qualified[0];
  if (qualified.length > 1) {
    const second = qualified[1];
    // 并列或近似不可区分：支持组相同且净像素相同/未严格领先边界不确定余量
    //（minMargin 取绝对下限与最佳候选变化像素 1% 的较大值）→ ambiguous，不声称唯一。
    const margin = Math.max(th.minUniqueNetPixelsMargin, Math.ceil(best.ev.changedPixels * 0.01));
    if (second.ev.supportGroups === best.ev.supportGroups
      && second.ev.netPixels >= best.ev.netPixels - margin) {
      return {
        decision: 'ambiguous',
        candidate: null,
        supportGroups: best.ev.supportGroups,
        reasons: ['top-candidates-not-unique', `tied:${best.partNo}`, `tied:${second.partNo}`],
      };
    }
  }
  return {
    decision: 'review-candidate',
    candidate: best.partNo,
    supportGroups: best.ev.supportGroups,
    reasons: ['multi-view-shape-evidence'],
  };
}

/* ───────────────────────── main entry ───────────────────────── */

/**
 * 从已登记照片识别草稿中外形错误的零件并按多视角证据给出件号候选。
 *
 * @param {object} model 只读草稿模型
 * @param {object} catalog 只读目录 `{ parts, ... }`
 * @param {Array<{frame:object, registration:object}>} contexts loadFreshCorrectionContext 原始 contexts
 * @param {{maxTrials?:number, maxCandidatesPerTarget?:number, review?:object, observations?:object,
 *   fieldConstraints?:object, modelSha256?:string}} [options]
 * @returns {object} 确定性、有界、紧凑的只读报告
 */
export function recognizePartShapes(model, catalog, contexts, options = {}) {
  const th = RECOGNIZE_SHAPE_THRESHOLDS;
  const parsed = parseOptions(options);
  const opts = parsed.opts;
  const maxTrials = Number.isInteger(opts.maxTrials) ? opts.maxTrials : th.defaultMaxTrials;
  const maxCand = Number.isInteger(opts.maxCandidatesPerTarget) ? opts.maxCandidatesPerTarget : th.maxCandidatesPerTarget;
  const stats = emptyStats(maxTrials);
  const warnings = [];
  let errors = validateRecognizeInputs(model, catalog, contexts);
  for (const e of parsed.errors) if (!errors.some((x) => x.code === e.code)) errors.push(e);
  if (errors.length) return fail(errors, stats);

  const fieldGuard = createFieldGuard(model, catalog, {
    ...(Object.prototype.hasOwnProperty.call(opts, 'fieldConstraints') ? { fieldConstraints: opts.fieldConstraints } : {}),
    ...(Object.prototype.hasOwnProperty.call(opts, 'observations') ? { observations: opts.observations } : {}),
    ...(Object.prototype.hasOwnProperty.call(opts, 'modelSha256') ? { modelSha256: opts.modelSha256 } : {}),
  });
  if (fieldGuard.active) {
    for (const w of fieldGuard.warnings || []) warnings.push(w);
    if (fieldGuard.ok !== true) {
      for (const e of fieldGuard.errors || []) errors.push(e);
      return fail(errors, stats, warnings);
    }
  }

  // 锁与新鲜复核校验：空选也必须验证（与 select-review-targets 一致）。
  const freshReview = validateFreshReview(opts.review, model);
  if (freshReview.ok !== true) {
    for (const e of freshReview.errors || []) errors.push(e);
    return fail(errors, stats, warnings);
  }
  const lockResult = collectHypothesisLocks(model, opts.review, opts.observations);
  if (lockResult.ok !== true) {
    for (const e of lockResult.errors || []) errors.push(e);
    return fail(errors, stats, warnings);
  }
  const locks = lockResult.locked;
  const nonSearchable = new Map();
  if (fieldGuard.active) {
    for (const part of model.parts) {
      if (!isObj(part) || typeof part.id !== 'string' || !part.id) continue;
      const reason = fieldGuard.lockedReason(part.id);
      if (reason && !locks.has(part.id)) locks.set(part.id, reason);
    }
    let parsedFields = null;
    try {
      parsedFields = parseFieldConstraints(model, opts.fieldConstraints, opts.modelSha256);
    } catch {
      parsedFields = null;
    }
    if (!isObj(parsedFields) || parsedFields.ok !== true || !Array.isArray(parsedFields.entries)) {
      return fail([{ code: 'field-constraints-parse-invalid', msg: '字段声明校验通过后无法复读搜索边界，拒绝继续' }], stats, warnings);
    }
    for (const entry of parsedFields.entries) {
      if (isObj(entry) && typeof entry.partId === 'string'
        && Array.isArray(entry.search) && entry.search.length === 0) {
        nonSearchable.set(entry.partId, 'search 为空（没有任何允许搜索的字段）');
      }
    }
  }

  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) return fail([{ code: 'catalog-invalid', msg: 'catalog.parts 必须是件号到定义的映射' }], stats, warnings);
  const sink = createIssueSink();
  const modelInfo = validateModel(model, catalogMap, sink);
  if (!modelInfo.valid || sink.errors.length) {
    for (const e of sink.errors) errors.push(e);
    if (!errors.length) errors.push({ code: 'model-invalid', msg: '模型几何无法完成整机栅格化' });
    return fail(errors, stats, warnings);
  }
  const poseReasons = unsupportedPoseReasons(model);
  if (poseReasons.length) {
    return fail([{ code: 'unsupported-pose', msg: `模型含无法正确变换三角面的姿态: ${poseReasons.join(', ')}` }], stats, warnings);
  }
  if (model.parts.length > FINE_GEOMETRY_LIMITS.maxParts) {
    return fail([{ code: 'parts-budget-exceeded', msg: `模型零件数 ${model.parts.length} 超出上限 ${FINE_GEOMETRY_LIMITS.maxParts}` }], stats, warnings);
  }

  // 独立组与固定相机校验（复用 correction-evidence，失败关闭）。
  const ctxSink = createIssueSink();
  const prepared = prepareContexts(model, catalog, catalogMap, contexts, CORRECTION_EVIDENCE_THRESHOLDS, ctxSink);
  if (ctxSink.errors.length) {
    for (const e of ctxSink.errors) errors.push({ code: e.code, msg: e.msg });
    return fail(errors, stats, warnings);
  }
  for (const w of ctxSink.warnings) warnings.push(w);
  const usableViews = prepared.prepared.filter((c) => c.usable);
  stats.usableViews = usableViews.length;
  stats.independentGroups = prepared.independentViewGroups ?? 0;
  stats.duplicateShaViews = prepared.duplicateShaViews ?? 0;

  // 基线模型严格校验（供候选物理检查对比“新引入错误/警告”）。
  let baselineValidation = { errors: [], warnings: [] };
  try {
    const baseReport = validate(model, catalog, STRICT_OPTS);
    baselineValidation = { errors: baseReport.errors || [], warnings: baseReport.warnings || [] };
  } catch {
    baselineValidation = { errors: [], warnings: [] };
  }

  // 精细基线投影（失败关闭：缺 DAT 等直接整体失败）。
  const prep = prepareShapeViews(model, catalog, contexts);
  if (prep.ok !== true) {
    for (const e of prep.errors || []) errors.push(e);
    return fail(errors, stats, warnings);
  }
  // 注意：prepareShapeViews 与 prepareContexts 可能产生不同的 usable 视图（同一组校验），
  // 以精细准备的视图为准（它包含同一批 usable 上下文）。
  stats.usableViews = prep.views.length;
  stats.independentGroups = prep.independentGroups;

  const rows = [];
  const blocked = [];
  const pushBlocked = (entry) => { if (blocked.length < th.maxBlocked) blocked.push(entry); };

  if (prep.views.length === 0 || prep.independentGroups < th.minIndependentViews) {
    // 无可用视角/独立方向不足：全部实例保持 keep？—— 没有证伪则 keep；但没有任何证据时按契约弃权（insufficient）。
    for (const part of model.parts) {
      rows.push({
        partId: part.id,
        decision: 'insufficient',
        candidate: null,
        supportGroups: 0,
        reasons: prep.views.length === 0 ? ['no-usable-views'] : ['insufficient-independent-views'],
        basePart: String(part.part ?? ''),
        recalled: 0,
      });
    }
    stats.noEvidence = true;
    return {
      format: RECOGNIZE_PART_SHAPES_FORMAT,
      ok: true,
      errors: [],
      warnings: warnings.slice(0, 24),
      truncated: false,
      rows,
      blocked,
      reasons: prep.views.length === 0 ? ['no-usable-views'] : ['insufficient-independent-views'],
      stats,
      limitations: [...RECOGNIZE_PART_SHAPES_LIMITATIONS],
      identityAccepted: false,
      applied: 0,
    };
  }

  // 逐实例：先用精细基线轮廓误差做「可疑」筛选（只归因到可解释误差的实例，不受候选影响）。
  const attribution = attributeFineBaselineError(prep);
  const attrById = new Map(attribution.suspects.map((s) => [s.partId, s]));
  stats.noisePixels = attribution.noisePixels;
  stats.ambiguousPixels = attribution.ambiguousPixels;
  stats.tiedPixels = attribution.tiedPixels;
  const instanceInfo = [];
  for (let idx = 0; idx < model.parts.length; idx += 1) {
    const part = model.parts[idx];
    if (!isObj(part) || typeof part.id !== 'string' || !part.id) continue;
    const baseDef = catalogMap.get(String(part.part ?? ''));
    let baselineBoxes = null;
    if (baseDef) {
      try { baselineBoxes = partBoxes(part, baseDef); } catch { baselineBoxes = null; }
    }
    const attr = attrById.get(part.id) || null;
    instanceInfo.push({ idx, part, baseDef, baselineBoxes, attr });
  }
  stats.instances = instanceInfo.length;

  const suspect = instanceInfo.filter((i) => i.attr !== null);
  stats.suspectInstances = suspect.length;

  // 先对全部实例给默认行（保持 model.parts 顺序）；可疑实例逐一覆盖。
  const rowById = new Map();
  for (const info of instanceInfo) {
    const part = info.part;
    const lockedReason = locks.get(part.id) || null;
    const nonSearchableReason = nonSearchable.get(part.id) || null;
    const errRatio = info.attr && info.attr.visible > 0 ? info.attr.pixels / info.attr.visible : 0;
    const baseRow = {
      partId: part.id,
      decision: 'keep',
      candidate: null,
      supportGroups: 0,
      reasons: info.attr ? [] : ['no-attributable-silhouette-error'],
      basePart: String(part.part ?? ''),
      visiblePixels: info.attr ? info.attr.visible : 0,
      errorPixels: info.attr ? info.attr.pixels : 0,
      errorRatio: round6(errRatio),
      independentGroups: info.attr ? info.attr.groups : 0,
      trials: 0,
      truncated: false,
    };
    if (lockedReason) baseRow.locked = true;
    if (nonSearchableReason) baseRow.nonSearchable = true;
    rowById.set(part.id, baseRow);
  }

  // 每个可疑实例真正评估（可疑实例总在独立组 ≥ minIndependentViews 下才进入此列表）。
  for (const info of suspect) {
    const part = info.part;
    const row = rowById.get(part.id);
    const lockedReason = locks.get(part.id) || null;
    const nonSearchableReason = nonSearchable.get(part.id) || null;
    if (lockedReason || nonSearchableReason) {
      row.decision = 'keep';
      row.candidate = null;
      row.reasons = [lockedReason ? 'locked' : 'field-search-empty'];
      if (lockedReason) row.locked = true;
      if (nonSearchableReason) row.nonSearchable = true;
      pushBlocked({
        code: lockedReason ? 'target-locked' : 'field-search-empty',
        partId: part.id,
        msg: clip(lockedReason || nonSearchableReason, 120),
      });
      continue;
    }
    if (!info.baseDef) {
      row.decision = 'insufficient';
      row.reasons = ['base-def-missing'];
      continue;
    }
    // 候选召回层：
    //  1) 合法候选池 = 同底面（candidatePartNumbers 原顺序）+ 跨底面补充（box 距离有界）；
    //  2) 单视图精细预筛（不消耗 trial 预算）：取该实例误差最大的一个可用视图，对池内可生成
    //     精细三角面的候选算一次 evaluateCandidateShape（该视图），按支持组/net 排序；
    //     预筛限 maxScreenCandidates 个候选（有界），超过则只按原顺序截断。
    //  3) 按预筛排序取前 maxCand 个进入全视图正式评估（每个消耗 1 trial）。
    const recall = recallShapeCandidates(model, catalog, catalogMap, part, info.baseDef, {
      baselineBoxes: info.baselineBoxes,
    });
    const supportable = (partNo) => {
      const def = catalogMap.get(partNo);
      if (!def || def.occupies === false || !hypothesisGeometrySupported({ ...part, part: partNo }, def)) return false;
      // 快速淘汰：不能生成精细三角面的候选不进入评估（不消耗 trial）。
      return Boolean(prep.provider.worldTrianglesFor({ ...part, part: partNo }).triangles);
    };
    const orderedPool = [...recall.samePool, ...recall.crossPool];
    let unsupported = 0;
    const screenable = [];
    for (const partNo of orderedPool) {
      if (!supportable(partNo)) { unsupported += 1; continue; }
      screenable.push(partNo);
    }
    // 选误差最大的可用视图作预筛视角（仅排序用，不作为证据）。
    let screenView = null;
    for (const v of prep.views) {
      if (!screenView || v.baseErrIn > screenView.baseErrIn) screenView = v;
    }
    let screenOrder = screenable;
    if (screenView && screenable.length > 1) {
      const screenPrep = { ...prep, views: [screenView] };
      const limit = Math.min(screenable.length, th.maxScreenCandidates);
      const screened = screenable.slice(0, limit).map((partNo, order) => {
        const r = evaluateCandidateShape(screenPrep, { ...part, part: partNo }, partNo);
        return { partNo, order, sg: r.ok ? r.supportGroups : 0, rg: r.ok ? r.regressGroups : 0, net: r.ok ? r.netPixels : -Infinity };
      });
      screened.sort((a, b) => (b.sg - a.sg) || (a.rg - b.rg) || (b.net - a.net) || (a.order - b.order));
      const rest = screenable.slice(limit);
      screenOrder = [...screened.map((e) => e.partNo), ...rest];
      stats.screenedCandidates += screened.length;
    }
    stats.candidatesUnsupported += unsupported;
    const recalled = screenOrder.slice(0, maxCand);
    const totalPool = orderedPool.length;
    stats.recalledCandidates += recalled.length;
    stats.candidatesOmittedByCap += Math.max(0, totalPool - recalled.length);
    row.recalled = totalPool;
    row.capped = totalPool > recalled.length;
    if (row.capped) row.reasons = [...new Set([...row.reasons, 'recall-capped'])].slice(0, th.maxReasons);

    const evaluated = [];
    let skippedByBudget = 0;
    for (const partNo of recalled) {
      if (stats.trialsUsed >= maxTrials) {
        stats.truncated = true;
        row.truncated = true;
        skippedByBudget += 1;
        continue;
      }
      stats.trialsUsed += 1;
      const def = catalogMap.get(partNo);
      if (!def || def.occupies === false || !hypothesisGeometrySupported({ ...part, part: partNo }, def)) {
        stats.candidatesUnsupported += 1;
        continue;
      }
      // 物理检查（复用既有 validate 严格口径）：候选替换后的整模型不得引入新的结构错误/警告，
      // 否则视为物理不合法，不进入证据（不当作可排除，只计 unsupported）。
      try {
        const replaced = { ...model, parts: model.parts.map((p) => (p.id === part.id ? { ...p, part: partNo } : p)) };
        const report = validate(replaced, catalog, STRICT_OPTS);
        const newErrors = extras(report.errors, baselineValidation.errors);
        const newWarnings = extras(report.warnings, baselineValidation.warnings);
        if (!report.ok && (newErrors.length > 0 || report.errors.length > 0)) {
          stats.candidatesUnsupported += 1;
          stats.candidatesRejectedPhysical += 1;
          continue;
        }
        if (newErrors.length > 0 || newWarnings.length > 0) {
          stats.candidatesUnsupported += 1;
          stats.candidatesRejectedPhysical += 1;
          continue;
        }
      } catch {
        stats.candidatesUnsupported += 1;
        stats.candidatesRejectedPhysical += 1;
        continue;
      }
      const candPart = { ...part, part: partNo };
      const ev = evaluateCandidateShape(prep, candPart, partNo);
      if (ev.ok !== true) {
        stats.candidatesUnsupported += 1;
        evaluated.push({ partNo, ev: { ok: false, reason: ev.reason } });
        continue;
      }
      evaluated.push({ partNo, ev });
      stats.evaluatedCandidates += 1;
    }
    row.trials = evaluated.length;
    if (skippedByBudget > 0) row.budgetSkipped = skippedByBudget;
    const decided = decideInstance(evaluated, th);
    row.decision = decided.decision;
    row.candidate = decided.decision === 'review-candidate' ? decided.candidate : null;
    row.supportGroups = decided.supportGroups;
    row.reasons = [...new Set([
      ...decided.reasons,
      ...(row.truncated ? ['trial-budget-exhausted'] : []),
      ...(row.capped ? ['recall-capped'] : []),
    ])].slice(0, th.maxReasons);
    if (row.decision === 'review-candidate') {
      row.candidateEvidence = summarizeEvidence(evaluated, row.candidate);
    }
    if (evaluated.length > 0) {
      row.candidates = rankEvaluated(evaluated, th);
    }
  }

  // 平坦输出：每个实例一行，保持 model.parts 顺序。
  for (const info of instanceInfo) {
    const row = rowById.get(info.part.id);
    if (row) rows.push(row);
  }

  const anyReview = rows.some((r) => r.decision === 'review-candidate');
  const truncated = stats.truncated === true;
  stats.truncated = truncated;
  stats.noEvidence = !anyReview && rows.every((r) => r.decision === 'keep');
  const reasons = [];
  if (truncated) reasons.push('trial-budget-truncated');
  if (stats.candidatesOmittedByCap > 0) reasons.push('recall-capped');
  if (anyReview) reasons.push('shape-candidates-found');
  else if (rows.some((r) => r.decision === 'ambiguous')) reasons.push('ambiguous-candidates');
  else if (stats.suspectInstances > 0) reasons.push('no-supported-candidate');
  else reasons.push('no-suspicious-silhouette');

  return {
    format: RECOGNIZE_PART_SHAPES_FORMAT,
    ok: true,
    errors: [],
    warnings: warnings.slice(0, 24),
    truncated,
    rows,
    blocked,
    reasons,
    stats,
    limitations: [...RECOGNIZE_PART_SHAPES_LIMITATIONS],
    identityAccepted: false,
    applied: 0,
  };
}

function summarizeEvidence(evaluated, candidate) {
  const e = evaluated.find((x) => x.partNo === candidate);
  if (!e || !e.ev || e.ev.ok !== true) return null;
  return {
    supportGroups: e.ev.supportGroups,
    regressGroups: e.ev.regressGroups,
    neutralGroups: e.ev.neutralGroups,
    netPixels: e.ev.netPixels,
    gainedPixels: e.ev.gainedPixels,
    lostPixels: e.ev.lostPixels,
  };
}

function rankEvaluated(evaluated, th) {
  return evaluated
    .filter((e) => e.ev && e.ev.ok === true)
    .sort((a, b) => (b.ev.supportGroups - a.ev.supportGroups) || (b.ev.netPixels - a.ev.netPixels) || byString(a.partNo, b.partNo))
    .slice(0, th.maxCandidatesPerTarget)
    .map((e) => ({ part: e.partNo, supportGroups: e.ev.supportGroups, regressGroups: e.ev.regressGroups, netPixels: e.ev.netPixels }));
}

export default recognizePartShapes;
