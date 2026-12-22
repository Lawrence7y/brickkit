/**
 * @fileoverview Phase 42 A: bounded whole-model geometric attribution that selects
 * at most one review target for `review-part-hypotheses --auto-targets`.
 *
 * 只做纯几何归因：吃 `loadFreshCorrectionContext` 已登记的 `{ frame, registration }[]`，
 * 通过 correction-evidence 的 `prepareContexts` 逐像素复现已登记基准轮廓与唯一零件归属
 * （`registration.owners` / `registration.ids` / `frame.mask`），再按独立视角组（sha256 +
 * 单位球面视向）合并两类轮廓误差：
 *   · `photo-foreground-extra`：照片前景多出、模型背景缺失的区域。只按**邻接模型轮廓的
 *     唯一可见实例边界**归因；邻接多个实例、落在并列深度（owner = -2）或邻接弱可见实例时
 *     一律弃权，不猜测。
 *   · `model-foreground-extra`：模型前景多出、照片背景缺失的区域。只在像素归属唯一
 *     （owner ≥ 0）时直接归因到该实例；并列深度像素丢弃。
 *
 * 硬约束：
 *   · 不读照片颜色、不拿零件名称或件号顺序当标签；只用二值轮廓 mask 与像素归属。
 *   · 孤立噪点：小于 `minComponentPixels` 的误差连通块不计入任何实例。
 *   · 遮挡/弱可见：单视角可见像素少于 `minVisiblePixels` 的实例不参与归因。
 *   · 至少 `minIndependentViews`（2）个独立方向才成为疑点；同 SHA 或同向（≤20°）合并计票。
 *   · 复用 41B 锁与 field-guard：锁、机构、观测 user-confirmed 锁、冻结或受保护实例即使
 *     最可疑也不可选，只进入 `blocked`；字段声明通过校验后，显式列出且 `search` 为空的实例
 *     标记不可搜索（未列出、`entries:[]`、部分字段允许保持原语义）；未选到目标时同样完成
 *     锁与字段约束校验（空选也验证）。
 *   · 目标选择在完整疑点集合上按稳定排序进行（先选最高分可用疑点），再按上限输出，且保证
 *     已选目标出现在报告的 suspects 名单里并写明截断；不扩大报告。
 *   · 只输出紧凑元数据（partId、分数、视角数、原因码），不含帧、掩膜、像素归属、路径或缓冲。
 *   · identityAccepted 恒为 false、applied 恒为 0；任何输入/协议/约束错误都失败关闭。
 *
 * 已知限制见 `SELECT_REVIEW_TARGETS_LIMITATIONS`。
 */

import {
  CORRECTION_EVIDENCE_THRESHOLDS,
  createIssueSink,
  prepareContexts,
  resolveCatalogPartsMap,
  validateModel,
} from '../repair/correction-evidence.js';
import { collectHypothesisLocks, validateFreshReview } from '../repair/part-hypotheses-candidates.js';
import { createFieldGuard } from '../repair/field-guard.js';
import { parseFieldConstraints } from '../repair/field-constraints.js';
import { resolveOcclusionAttribution, OCCLUSION_ATTRIBUTION_LIMITATIONS } from './occlusion-attribution.js';
import {
  verifySelectionGeometry,
  VERIFY_SELECTION_GEOMETRY_LIMITATIONS,
} from './verify-selection-geometry.js';

export const SELECT_REVIEW_TARGETS_FORMAT = 'brickkit-select-review-targets/1';

export const SELECT_REVIEW_TARGETS_THRESHOLDS = Object.freeze({
  /** Minimum independent view groups (sha256 + ≤20° direction) carrying evidence for a suspect. */
  minIndependentViews: CORRECTION_EVIDENCE_THRESHOLDS.minIndependentSupportViews,
  /** Error connected components smaller than this are treated as isolated noise. */
  minComponentPixels: 6,
  /** Per-view attributed pixels for one instance must reach this floor to count as evidence. */
  minPartErrorPixels: 8,
  /** ...and cover at least this fraction of the instance's own uniquely visible pixels. */
  minPartErrorRatio: 0.02,
  /** Instance must show this many uniquely owned pixels in the view (anti-occlusion). */
  minVisiblePixels: CORRECTION_EVIDENCE_THRESHOLDS.minCandidateVisiblePixels,
  /** Bounded output collections. */
  maxSuspects: 32,
  maxBlocked: 32,
  maxReasons: 16,
  maxText: 200,
});

export const SELECT_REVIEW_TARGETS_LIMITATIONS = Object.freeze([
  '固定正交相机残差：只使用 Phase 35 已登记视角的基准轮廓与像素归属，不重新拟合相机，不建模透视畸变。',
  '纯几何轮廓：不读取照片颜色，不依据零件名称或件号贴标签；同形件或纯表面差异可能无法区分。',
  '缺少区域只能按邻接唯一可见实例边界定位；邻接多个实例、并列深度、弱可见或孤立噪点一律弃权不猜。',
  '至少两个独立方向（同 sha 或 ≤20° 同向合并计票）才成为疑点；本选择只是人工复核线索，不确认身份、不改动模型、照片或锁。',
  '每轮最多选择最可疑的一个实例作为复核目标，其余疑点保留在 suspects 供人工查看，不拼成联合请求。',
  '字段声明中显式列出且 search 为空的实例不可搜索、不作为自动目标（未列出、entries:[] 与部分字段允许保持原语义）；多疑点先按完整名单选首个可用目标，再按上限输出并写明截断。',
]);

const HEX64 = /^[0-9a-fA-F]{64}$/;
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const clipText = (v, max = SELECT_REVIEW_TARGETS_THRESHOLDS.maxText) => {
  const s = typeof v === 'string' ? v : '';
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
};

/**
 * Pure target-selection step over the complete, already-sorted suspect list.
 *
 * 先按稳定排序在**完整**疑点集合上选首个可用目标（锁/机构/观测锁/冻结/受保护与字段声明
 * 空 search 均不可选），再按 `maxSuspects` 上限输出；若选中目标不在前 `maxSuspects` 个里，
 * 用最后一个名额把它补进报告名单，并如实返回截断计数（不扩大报告）。
 *
 * @param {Array<{partId:string,score:number,views:number,reasons:string[]}>} suspectRows sorted full list
 * @param {{locks?:Map<string,string>, nonSearchable?:Map<string,string>, maxSuspects?:number, maxBlocked?:number}} [options]
 */
export function pickReviewTargets(suspectRows, options = {}) {
  const rows = Array.isArray(suspectRows) ? suspectRows : [];
  const locks = options.locks instanceof Map ? options.locks : new Map();
  const nonSearchable = options.nonSearchable instanceof Map ? options.nonSearchable : new Map();
  const maxSuspects = Number.isInteger(options.maxSuspects) && options.maxSuspects > 0
    ? options.maxSuspects : SELECT_REVIEW_TARGETS_THRESHOLDS.maxSuspects;
  const maxBlocked = Number.isInteger(options.maxBlocked) && options.maxBlocked > 0
    ? options.maxBlocked : SELECT_REVIEW_TARGETS_THRESHOLDS.maxBlocked;

  const selectedPartIds = [];
  let selectedRow = null;
  const allBlocked = [];
  let lockedCount = 0;
  let nonSearchableCount = 0;
  for (const row of rows) {
    if (!isObj(row) || typeof row.partId !== 'string') continue;
    const lockReason = locks.get(row.partId) || null;
    if (lockReason) {
      lockedCount += 1;
      allBlocked.push({
        code: 'target-locked',
        partId: row.partId,
        msg: `实例 ${row.partId} 被锁定/保护，不可作为自动复核目标：${clipText(lockReason, 120)}`,
      });
      continue;
    }
    const fieldReason = nonSearchable.get(row.partId) || null;
    if (fieldReason) {
      nonSearchableCount += 1;
      allBlocked.push({
        code: 'field-search-empty',
        partId: row.partId,
        msg: `实例 ${row.partId} 在字段声明中被显式列出但 search 为空，全部字段不可搜索，不作为自动复核目标：${clipText(fieldReason, 120)}`,
      });
      continue;
    }
    if (!selectedRow) {
      selectedRow = row;
      selectedPartIds.push(row.partId);
    }
  }

  const top = rows.slice(0, maxSuspects);
  let reportedSuspects = top;
  let selectedPulledIn = false;
  if (selectedRow && !top.includes(selectedRow)) {
    selectedPulledIn = true;
    reportedSuspects = rows.slice(0, Math.max(0, maxSuspects - 1));
    reportedSuspects.push(selectedRow);
  }

  return {
    selectedPartIds,
    selectedRow,
    reportedSuspects,
    totalSuspects: rows.length,
    reportedCount: reportedSuspects.length,
    truncated: rows.length > reportedSuspects.length,
    selectedPulledIn,
    lockedCount,
    nonSearchableCount,
    blocked: allBlocked.slice(0, maxBlocked),
    blockedOmitted: Math.max(0, allBlocked.length - maxBlocked),
  };
}

/**
 * Label 8-connected components of a binary mask; components smaller than `minSize`
 * are counted as isolated noise instead of evidence.
 */
function maskComponents(mask, w, h, minSize) {
  const n = w * h;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  const components = [];
  let smallComponents = 0;
  let smallPixels = 0;
  for (let start = 0; start < n; start += 1) {
    if (mask[start] !== 1 || seen[start] === 1) continue;
    let sp = 0;
    stack[sp++] = start;
    seen[start] = 1;
    const pixels = [];
    while (sp > 0) {
      const p = stack[--sp];
      pixels.push(p);
      const x = p % w;
      const y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const q = ny * w + nx;
          if (mask[q] === 1 && seen[q] === 0) {
            seen[q] = 1;
            stack[sp++] = q;
          }
        }
      }
    }
    if (pixels.length >= minSize) components.push(pixels);
    else {
      smallComponents += 1;
      smallPixels += pixels.length;
    }
  }
  return { components, smallComponents, smallPixels };
}

/** Attribute one usable prepared context to instance-level evidence rows. */
export function analyzeView(view, th, collectDetails = false) {
  const { w, h, photoMask, baseMask, baseOwners, baseIds } = view;
  const n = w * h;
  const visible = new Int32Array(baseIds.length);
  for (let p = 0; p < n; p += 1) {
    const o = baseOwners[p];
    if (o >= 0 && o < baseIds.length) visible[o] += 1;
  }

  const surplusMask = new Uint8Array(n); // model foreground where the photo says background
  const missingMask = new Uint8Array(n); // photo foreground not explained by the model
  for (let p = 0; p < n; p += 1) {
    const bm = baseMask[p] === 1;
    const pm = photoMask[p] === 1;
    if (bm && !pm) surplusMask[p] = 1;
    else if (!bm && pm) missingMask[p] = 1;
  }
  const surplus = maskComponents(surplusMask, w, h, th.minComponentPixels);
  const missing = maskComponents(missingMask, w, h, th.minComponentPixels);

  // Direct owner attribution for model-surplus pixels (owner >= 0 is unique; -2 is a tie).
  const direct = new Map();
  let tiedPixels = 0;
  for (const pixels of surplus.components) {
    for (const p of pixels) {
      const o = baseOwners[p];
      if (o >= 0 && o < baseIds.length) direct.set(o, (direct.get(o) || 0) + 1);
      else if (o === -2) tiedPixels += 1;
    }
  }

  // Missing-region attribution only through a unique, visible instance boundary.
  const missingByOwner = new Map();
  const adjacency = { tie: 0, multi: 0, weak: 0, detached: 0 };
  const ambiguousRegions = []; // Phase 43B: candidate occluders per ambiguous component
  let ambiguousPixels = 0;
  for (const pixels of missing.components) {
    const owners = new Set();
    let tie = 0;
    let weak = 0;
    for (const p of pixels) {
      const x = p % w;
      const y = (p - x) / w;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const q = ny * w + nx;
          if (baseMask[q] !== 1) continue;
          const o = baseOwners[q];
          if (o === -2) tie += 1;
          else if (o >= 0 && o < baseIds.length) {
            if (visible[o] >= th.minVisiblePixels) owners.add(o);
            else weak += 1;
          }
        }
      }
    }
    const isAmbiguous = tie > 0 || weak > 0 || owners.size !== 1;
    if (collectDetails && isAmbiguous) {
      ambiguousRegions.push({
        candidates: [...owners].sort((a, b) => a - b).map((idx) => baseIds[idx]),
        pixels: pixels.length,
        tie: tie > 0,
        weak: weak > 0,
      });
    }
    if (tie > 0) { adjacency.tie += 1; ambiguousPixels += pixels.length; continue; }
    if (weak > 0) { adjacency.weak += 1; ambiguousPixels += pixels.length; continue; }
    if (owners.size === 1) {
      const idx = owners.values().next().value;
      missingByOwner.set(idx, (missingByOwner.get(idx) || 0) + pixels.length);
    } else if (owners.size > 1) { adjacency.multi += 1; ambiguousPixels += pixels.length; }
    else { adjacency.detached += 1; ambiguousPixels += pixels.length; }
  }

  const perPart = new Map();
  const accumulate = (idx, pixels, kind) => {
    if (!Number.isInteger(idx) || idx < 0 || idx >= baseIds.length || pixels <= 0) return;
    if (visible[idx] < th.minVisiblePixels) return;
    const partId = baseIds[idx];
    if (typeof partId !== 'string' || !partId) return;
    let row = perPart.get(partId);
    if (!row) {
      row = { partId, pixels: 0, visible: visible[idx], kinds: new Set() };
      perPart.set(partId, row);
    }
    row.pixels += pixels;
    row.kinds.add(kind);
  };
  for (const [idx, pixels] of direct) accumulate(idx, pixels, 'model-foreground-extra');
  for (const [idx, pixels] of missingByOwner) accumulate(idx, pixels, 'photo-foreground-extra');

  const evidence = [];
  for (const row of perPart.values()) {
    if (row.pixels < th.minPartErrorPixels) continue;
    if (row.visible <= 0 || row.pixels / row.visible < th.minPartErrorRatio) continue;
    evidence.push({ partId: row.partId, pixels: row.pixels, kinds: [...row.kinds].sort(byString) });
  }
  evidence.sort((a, b) => byString(a.partId, b.partId));

  // Phase 43B: pure photo-foreground-extra evidence, independently gated by the
  // same area / ratio / unique-visibility checks.  Never borrows pixels from the
  // opposite-direction model-foreground-extra (direct surplus) rows above.
  const photoExtraByPart = new Map();
  for (const [idx, pixels] of missingByOwner) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= baseIds.length || pixels <= 0) continue;
    if (visible[idx] < th.minVisiblePixels) continue;
    const partId = baseIds[idx];
    if (typeof partId !== 'string' || !partId) continue;
    photoExtraByPart.set(partId, { pixels, visible: visible[idx] });
  }
  const photoExtraEvidence = [];
  for (const [partId, row] of photoExtraByPart) {
    if (row.pixels < th.minPartErrorPixels) continue;
    if (row.visible <= 0 || row.pixels / row.visible < th.minPartErrorRatio) continue;
    photoExtraEvidence.push({ partId, pixels: row.pixels, kinds: ['photo-foreground-extra'] });
  }
  photoExtraEvidence.sort((a, b) => byString(a.partId, b.partId));

  return {
    evidence,
    ...(collectDetails ? { ambiguousRegions, photoExtraEvidence } : {}),
    noiseComponents: surplus.smallComponents + missing.smallComponents,
    noisePixels: surplus.smallPixels + missing.smallPixels,
    tiedPixels,
    ambiguousComponents: adjacency.tie + adjacency.multi + adjacency.weak + adjacency.detached,
    ambiguousPixels,
    adjacency,
  };
}

/**
 * Phase 43B: collect pure `photo-foreground-extra` unique-boundary evidence with
 * independence-group dedup.  Uses only `analysis.photoExtraEvidence` (never the
 * Phase42 mixed `evidence`), so opposite-direction surplus cannot donate pixels.
 * For a given partId + independenceGroup the maximum per-view pixel count is kept
 * (never summed), so repeated SHA / near-duplicate directions cannot inflate the
 * corroboration score.  Pure function; no mutation of inputs.
 *
 * @param {Array<object>} views usable prepared views (parallel to analyses)
 * @param {Array<object>} analyses results of analyzeView(view, th, true)
 * @returns {{uniqueGroups:Map<string,Set<number>>, uniquePixelsByGroup:Map<string,Map<number,number>>, uniquePixels:Map<string,number>}}
 */
export function collectPhotoExtraEvidence(views, analyses) {
  const viewList = Array.isArray(views) ? views : [];
  const analysisList = Array.isArray(analyses) ? analyses : [];
  const uniqueGroups = new Map();
  const uniquePixelsByGroup = new Map();
  for (let i = 0; i < viewList.length && i < analysisList.length; i += 1) {
    const view = viewList[i];
    const analysis = analysisList[i];
    const group = isObj(view) && Number.isInteger(view.independenceGroup) ? view.independenceGroup : null;
    if (group === null || !isObj(analysis) || !Array.isArray(analysis.photoExtraEvidence)) continue;
    for (const row of analysis.photoExtraEvidence) {
      if (!isObj(row) || typeof row.partId !== 'string' || !row.partId) continue;
      if (!Array.isArray(row.kinds) || !row.kinds.includes('photo-foreground-extra')) continue;
      if (!Number.isInteger(row.pixels) || row.pixels <= 0) continue;
      let groups = uniqueGroups.get(row.partId);
      if (!groups) { groups = new Set(); uniqueGroups.set(row.partId, groups); }
      groups.add(group);
      let byGroup = uniquePixelsByGroup.get(row.partId);
      if (!byGroup) { byGroup = new Map(); uniquePixelsByGroup.set(row.partId, byGroup); }
      // Same part + same independence group: only the max counts, never a sum.
      byGroup.set(group, Math.max(byGroup.get(group) || 0, row.pixels));
    }
  }
  // Legacy flat map kept for resolveOcclusionAttribution compatibility: sum of per-group maxima.
  const uniquePixels = new Map();
  for (const [partId, byGroup] of uniquePixelsByGroup) {
    let total = 0;
    for (const px of byGroup.values()) total += px;
    uniquePixels.set(partId, total);
  }
  return { uniqueGroups, uniquePixelsByGroup, uniquePixels };
}

function failure(errors, warnings, stats, disambiguate = false) {
  return {
    format: SELECT_REVIEW_TARGETS_FORMAT,
    ok: false,
    errors,
    warnings,
    selectedPartIds: [],
    suspects: [],
    ...(disambiguate ? { ambiguities: [] } : {}),
    blocked: [],
    reasons: ['selection-failed'],
    stats,
    limitations: disambiguate
      ? [...SELECT_REVIEW_TARGETS_LIMITATIONS, ...OCCLUSION_ATTRIBUTION_LIMITATIONS, ...VERIFY_SELECTION_GEOMETRY_LIMITATIONS]
      : [...SELECT_REVIEW_TARGETS_LIMITATIONS],
    identityAccepted: false,
    applied: 0,
  };
}

/**
 * Bounded whole-model geometric attribution → at most one review target.
 *
 * @param {object} model read-only model
 * @param {object} catalog read-only merged catalog
 * @param {Array<{frame:object, registration:object}>} contexts registered fresh contexts
 * @param {{review:object, observations?:object, fieldConstraints?:object, modelSha256?:string, disambiguate?:boolean}} [options]
 * @returns {object} deterministic, compact selection report (never writes, never confirms identity)
 */
export function selectReviewTargets(model, catalog, contexts, options = {}) {
  const th = SELECT_REVIEW_TARGETS_THRESHOLDS;
  const errors = [];
  const warnings = [];
  const opts = isObj(options) ? options : {};
  const disambiguate = opts.disambiguate === true;
  const stats = {
    format: SELECT_REVIEW_TARGETS_FORMAT,
    contexts: Array.isArray(contexts) ? contexts.length : 0,
    usableViews: 0,
    independenceGroups: 0,
    suspects: 0,
    selected: 0,
    noisePixels: 0,
    ambiguousPixels: 0,
    tiedPixels: 0,
    trials: 0,
  };

  if (!isObj(model) || !Array.isArray(model.parts)) {
    errors.push({ code: 'model-invalid', msg: 'model 必须是含 parts 数组的对象' });
  }
  if (!isObj(catalog) || !isObj(catalog.parts)) {
    errors.push({ code: 'catalog-invalid', msg: 'catalog 必须含 parts 表' });
  }
  if (!Array.isArray(contexts)) {
    errors.push({ code: 'contexts-invalid', msg: 'contexts 必须是 { frame, registration } 数组' });
  }
  if (!isObj(options)) {
    errors.push({ code: 'options-invalid', msg: 'options 必须是对象或省略' });
  }
  if (opts.modelSha256 !== undefined && !(typeof opts.modelSha256 === 'string' && HEX64.test(opts.modelSha256))) {
    errors.push({ code: 'model-sha-invalid', msg: 'modelSha256 必须是 64 位十六进制字符串' });
  }
  if (opts.disambiguate !== undefined && typeof opts.disambiguate !== 'boolean') {
    errors.push({ code: 'disambiguate-invalid', msg: 'disambiguate 必须是布尔值' });
  }
  if (errors.length) return failure(errors, warnings, stats, disambiguate);

  // 锁与冻结校验先行：空选也必须验证；review 不新鲜或缺席一律失败关闭。
  const freshReview = validateFreshReview(opts.review, model);
  if (freshReview.ok !== true) {
    for (const issue of freshReview.errors) errors.push(issue);
    return failure(errors, warnings, stats, disambiguate);
  }
  const lockResult = collectHypothesisLocks(model, opts.review, opts.observations);
  if (lockResult.ok !== true) {
    for (const issue of lockResult.errors) errors.push(issue);
    return failure(errors, warnings, stats, disambiguate);
  }
  const locks = lockResult.locked;

  // field-guard 仅在提供 fieldConstraints 时激活；解析失败/非法声明同样失败关闭（空选也验证）。
  const guardOptions = {};
  if (Object.prototype.hasOwnProperty.call(opts, 'fieldConstraints')) guardOptions.fieldConstraints = opts.fieldConstraints;
  if (Object.prototype.hasOwnProperty.call(opts, 'observations')) guardOptions.observations = opts.observations;
  if (Object.prototype.hasOwnProperty.call(opts, 'modelSha256')) guardOptions.modelSha256 = opts.modelSha256;
  const fieldGuard = createFieldGuard(model, catalog, guardOptions);
  const nonSearchable = new Map();
  if (fieldGuard.active) {
    for (const w of fieldGuard.warnings) warnings.push(w);
    if (fieldGuard.ok !== true) {
      for (const e of fieldGuard.errors) errors.push(e);
      return failure(errors, warnings, stats, disambiguate);
    }
    for (const part of model.parts) {
      if (!isObj(part) || typeof part.id !== 'string' || !part.id) continue;
      const reason = fieldGuard.lockedReason(part.id);
      if (reason && !locks.has(part.id)) locks.set(part.id, reason);
    }
    // 校验通过后再复读字段声明：显式列出且 search 为空的实例不可搜索。
    // 未列出、entries:[]、部分字段允许（如 search:["identity"]）都保持原语义；不放宽已有锁。
    let parsedFields = null;
    try {
      parsedFields = parseFieldConstraints(model, opts.fieldConstraints, opts.modelSha256);
    } catch {
      parsedFields = null;
    }
    if (!isObj(parsedFields) || parsedFields.ok !== true || !Array.isArray(parsedFields.entries)) {
      errors.push({ code: 'field-constraints-parse-invalid', msg: '字段声明校验通过后无法复读搜索边界，拒绝继续自动选择目标' });
      return failure(errors, warnings, stats, disambiguate);
    }
    for (const entry of parsedFields.entries) {
      if (isObj(entry) && typeof entry.partId === 'string'
        && Array.isArray(entry.search) && entry.search.length === 0) {
        nonSearchable.set(entry.partId, 'search 为空（没有任何允许搜索的字段）');
      }
    }
  }

  const catalogMap = resolveCatalogPartsMap(catalog);
  if (!catalogMap) {
    errors.push({ code: 'catalog-invalid', msg: 'catalog.parts 必须是件号到定义的映射' });
    return failure(errors, warnings, stats, disambiguate);
  }
  const sink = createIssueSink();
  const modelCheck = validateModel(model, catalogMap, sink);
  if (!modelCheck.valid || sink.errors.length) {
    for (const e of sink.errors) errors.push(e);
    if (!errors.length) errors.push({ code: 'model-invalid', msg: '模型几何无法完成整模栅格化' });
    return failure(errors, warnings, stats, disambiguate);
  }
  const prep = prepareContexts(model, catalog, catalogMap, contexts, CORRECTION_EVIDENCE_THRESHOLDS, sink);
  for (const w of sink.warnings) warnings.push(w);
  if (sink.errors.length) {
    for (const e of sink.errors) errors.push(e);
    return failure(errors, warnings, stats, disambiguate);
  }
  const usableViews = prep.prepared.filter((row) => row.usable === true);
  stats.usableViews = usableViews.length;
  stats.independenceGroups = Number.isInteger(prep.independentViewGroups) ? prep.independentViewGroups : 0;

  const blocked = [];
  let blockedOmitted = 0;
  const pushBlocked = (entry) => {
    if (blocked.length < th.maxBlocked) blocked.push(entry);
    else blockedOmitted += 1;
  };

  // 逐视角归因，再按独立视角组（sha256 + ≤20° 方向）合并同一实例的误差证据。
  const byPart = new Map();
  const viewAnalyses = [];
  const adjacencyTotal = { tie: 0, multi: 0, weak: 0, detached: 0 };
  let noiseComponents = 0;
  for (let vi = 0; vi < usableViews.length; vi += 1) {
    const view = usableViews[vi];
    const analysis = analyzeView(view, th, disambiguate);
    viewAnalyses.push(analysis);
    stats.noisePixels += analysis.noisePixels;
    stats.ambiguousPixels += analysis.ambiguousPixels;
    stats.tiedPixels += analysis.tiedPixels;
    noiseComponents += analysis.noiseComponents;
    adjacencyTotal.tie += analysis.adjacency.tie;
    adjacencyTotal.multi += analysis.adjacency.multi;
    adjacencyTotal.weak += analysis.adjacency.weak;
    adjacencyTotal.detached += analysis.adjacency.detached;
    const group = Number.isInteger(view.independenceGroup) ? view.independenceGroup : null;
    if (group === null) continue;
    for (const row of analysis.evidence) {
      let acc = byPart.get(row.partId);
      if (!acc) {
        acc = { partId: row.partId, kinds: new Set(), groups: new Map(), directViewIndices: new Set() };
        byPart.set(row.partId, acc);
      }
      for (const kind of row.kinds) acc.kinds.add(kind);
      if (row.kinds.includes('model-foreground-extra')) acc.directViewIndices.add(vi);
      acc.groups.set(group, Math.max(acc.groups.get(group) || 0, row.pixels));
    }
  }

  const suspectRows = [];
  const weakRows = [];
  for (const acc of byPart.values()) {
    const views = acc.groups.size;
    let score = 0;
    for (const pixels of acc.groups.values()) score += pixels;
    if (views >= th.minIndependentViews) {
      const reasons = [...acc.kinds].sort(byString);
      if (!reasons.includes('multi-view-consistent')) reasons.push('multi-view-consistent');
      suspectRows.push({ partId: acc.partId, score, views, reasons });
    } else {
      weakRows.push({ partId: acc.partId, views, score });
    }
  }
  suspectRows.sort((a, b) => (b.score - a.score) || (b.views - a.views) || byString(a.partId, b.partId));
  weakRows.sort((a, b) => byString(a.partId, b.partId));

  // Phase 43B: conservative occlusion disambiguation, only when explicitly enabled.
  // Original criteria, thresholds and every existing suspect row above are untouched;
  // disambiguation can only ADD a conservative suspect that also has unique-boundary support.
  let ambiguities = [];
  let geometryVeto = false;
  if (disambiguate) {
    // Phase 43B independent corroboration: use ONLY pure photo-foreground-extra
    // evidence with its own area/ratio/unique-boundary gates.  Never reuse the
    // Phase42 mixed `evidence` (which can borrow opposite-direction surplus), and
    // dedupe by partId + independenceGroup taking max instead of summing frames.
    const collected = collectPhotoExtraEvidence(usableViews, viewAnalyses);
    const protectedIds = new Set([...locks.keys(), ...nonSearchable.keys()]);
    const resolved = resolveOcclusionAttribution({
      views: usableViews,
      analyses: viewAnalyses,
      uniqueGroups: collected.uniqueGroups,
      uniquePixels: collected.uniquePixels,
      uniquePixelsByGroup: collected.uniquePixelsByGroup,
      protected: protectedIds,
    });
    for (const w of resolved.warnings) warnings.push(w);
    stats.occlusion = resolved.stats;
    ambiguities = resolved.ambiguities;
    const existing = new Set(suspectRows.map((row) => row.partId));
    for (const row of resolved.suspects) {
      if (existing.has(row.partId)) continue;
      suspectRows.push(row);
      existing.add(row.partId);
    }
    suspectRows.sort((a, b) => (b.score - a.score) || (b.views - a.views) || byString(a.partId, b.partId));
    for (const row of resolved.suspects) {
      const idx = weakRows.findIndex((w) => w.partId === row.partId);
      if (idx >= 0) weakRows.splice(idx, 1);
    }

    // Phase 43B 最终集成：在高可信精细基线已充分解释全部可信原始照片轮廓时，
    // 否决盒投影近似产生的疑点与歧义线索。只否决、不确认身份；任何证据不足
    // （缺 DAT / 裁切 / 不支持姿态 / 预算 / 独立方向不足 / 任一视角显著残差）
    // 都保留上面的旧判断并如实告警。
    let verifiedViewResults = null;
    const verification = verifySelectionGeometry(model, catalog, usableViews, {
      ...(typeof opts.resolve === 'function' ? { resolve: opts.resolve } : {}),
      onViewResults: (rows) => { verifiedViewResults = rows; },
    });
    stats.fineGeometryVerification = verification.stats;
    for (const w of verification.warnings) warnings.push(w);
    if (verification.available === true && verification.explainsAllSilhouettes === true) {
      geometryVeto = true;
      suspectRows.length = 0;
      ambiguities = [];
      weakRows.length = 0;
      warnings.push({
        code: 'fine-geometry-silhouette-explained',
        views: verification.stats.views,
        groups: verification.stats.groups,
        msg: `高可信精细基线在 ${verification.stats.views} 个已登记视角 / ${verification.stats.groups} 个独立方向下解释了全部照片轮廓（残差在保守量化噪声内），盒投影疑点按近似伪影否决；不确认零件身份`,
      });
      pushBlocked({
        code: 'fine-geometry-box-artifact',
        msg: '所有已登记可信视角在给定机位与固定取景下与真实 DAT 精细基线轮廓一致；原方盒投影疑点属近似伪影，已否决（不代表身份确认）',
        views: verification.stats.views,
        groups: verification.stats.groups,
      });
    } else {
      warnings.push({
        code: 'fine-geometry-verification-unavailable',
        reasons: verification.reasonCodes,
        msg: `精细几何复核未通过（${verification.reasonCodes.join(', ') || 'no-evidence'}），保留原几何归因判断；不降低任何门槛`,
      });
      // 多疑点且精细几何已核验全部视角时：若首位仅获间接邻接缺失证据（无剔除凸点/盒伪影后的多方向直接所有者证据），
      // 而存在唯一疑点同时具备 >=minIndependentViews 个非伪影独立直接所有者支持、邻接缺失证据且视角覆盖更广，则优先该唯一疑点；
      // 原分值、阈值与锁定/字段过滤语义不变。
      if (Array.isArray(verifiedViewResults) && verifiedViewResults.length === usableViews.length && suspectRows.length > 1) {
        const groupAnyPassed = new Set();
        for (let vi = 0; vi < usableViews.length; vi += 1) {
          const g = usableViews[vi]?.independenceGroup;
          if (verifiedViewResults[vi]?.passed === true && Number.isInteger(g)) groupAnyPassed.add(g);
        }
        const directNonArtifactGroups = (partId) => {
          const acc = byPart.get(partId);
          if (!acc) return 0;
          const groups = new Set();
          for (const vi of acc.directViewIndices) {
            const g = usableViews[vi]?.independenceGroup;
            if (verifiedViewResults[vi]?.passed === false && Number.isInteger(g) && !groupAnyPassed.has(g)) {
              groups.add(g);
            }
          }
          return groups.size;
        };
        if (directNonArtifactGroups(suspectRows[0].partId) === 0) {
          const indirectRows = suspectRows.filter((row) => directNonArtifactGroups(row.partId) < th.minIndependentViews);
          const maxIndirectViews = indirectRows.reduce((m, row) => Math.max(m, row.views), 0);
          const qualifying = suspectRows.filter((row) => directNonArtifactGroups(row.partId) >= th.minIndependentViews
            && Array.isArray(row.reasons) && row.reasons.includes('photo-foreground-extra')
            && row.views > maxIndirectViews);
          if (qualifying.length === 1) {
            const winner = qualifying[0];
            const rest = suspectRows.filter((row) => row !== winner);
            suspectRows.splice(0, suspectRows.length, winner, ...rest);
          }
        }
      }
    }
  }

  // 先在完整疑点集合（稳定排序）上选首个可用目标（未锁、且不在空 search 字段声明中），
  // 再按上限输出；已选目标始终保留在报告名单里，截断如实写明且不扩大报告。
  const pick = pickReviewTargets(suspectRows, {
    locks,
    nonSearchable,
    maxSuspects: th.maxSuspects,
    maxBlocked: th.maxBlocked,
  });
  const { selectedPartIds, reportedSuspects } = pick;
  for (const entry of pick.blocked) pushBlocked(entry);
  blockedOmitted += pick.blockedOmitted;
  if (pick.totalSuspects > th.maxSuspects) {
    warnings.push({
      code: 'suspects-truncated',
      totalSuspects: pick.totalSuspects,
      reportedSuspects: pick.reportedCount,
      selectedPulledIn: pick.selectedPulledIn,
      msg: `疑点数 ${pick.totalSuspects} 超过上限 ${th.maxSuspects}，仅按稳定排序保留 ${pick.reportedCount} 个`
        + (pick.selectedPulledIn
          ? `；已选目标 ${pick.selectedRow.partId} 经跳过高分不可选疑点后补入报告名单`
          : ''),
    });
  }
  for (const row of weakRows) {
    pushBlocked({
      code: 'insufficient-independent-views',
      partId: row.partId,
      views: row.views,
      msg: `实例 ${row.partId} 仅有 ${row.views} 个独立方向（<${th.minIndependentViews}）的几何误差证据，不足以选为复核目标`,
    });
  }

  if (stats.noisePixels > 0 || noiseComponents > 0) {
    pushBlocked({
      code: 'isolated-noise',
      msg: `忽略低于 ${th.minComponentPixels} 像素的孤立误差连通块`,
      components: noiseComponents,
      pixels: stats.noisePixels,
    });
  }
  if (stats.tiedPixels > 0) {
    pushBlocked({
      code: 'tied-owner-pixels',
      msg: '部分模型前景误差像素处于并列归属（owner=-2），未归因到任何实例',
      pixels: stats.tiedPixels,
    });
  }
  if (stats.ambiguousPixels > 0 || (adjacencyTotal.tie + adjacencyTotal.multi + adjacencyTotal.weak + adjacencyTotal.detached) > 0) {
    pushBlocked({
      code: 'ambiguous-foreground-boundary',
      msg: '照片多出的前景区域未能通过邻接唯一可见实例边界定位',
      components: stats.ambiguousPixels > 0 ? (adjacencyTotal.tie + adjacencyTotal.multi + adjacencyTotal.weak + adjacencyTotal.detached) : 0,
      pixels: stats.ambiguousPixels,
      tie: adjacencyTotal.tie,
      multi: adjacencyTotal.multi,
      weak: adjacencyTotal.weak,
      detached: adjacencyTotal.detached,
    });
  }
  if (usableViews.length === 0) {
    pushBlocked({
      code: 'no-usable-views',
      msg: '没有通过登记与配准的新鲜整机视角，未进行几何归因',
    });
  }
  if (blockedOmitted > 0) {
    warnings.push({
      code: 'selection-blocked-truncated',
      omitted: blockedOmitted,
      msg: `blocked 条目超过上限 ${th.maxBlocked}，另有 ${blockedOmitted} 条未列出（不影响目标与 suspects 的选择）`,
    });
  }

  const totalSuspects = pick.totalSuspects;
  let reasons;
  if (geometryVeto) reasons = ['fine-baseline-explains-all-views'];
  else if (usableViews.length === 0) reasons = ['no-usable-views'];
  else if (totalSuspects === 0 && weakRows.length > 0) reasons = ['insufficient-independent-views'];
  else if (totalSuspects === 0) reasons = ['no-suspects'];
  else if (selectedPartIds.length === 0 && pick.lockedCount === totalSuspects) reasons = ['all-suspects-locked'];
  else if (selectedPartIds.length === 0 && pick.nonSearchableCount === totalSuspects) reasons = ['all-suspects-not-searchable'];
  else if (selectedPartIds.length === 0) reasons = ['no-selectable-suspects'];
  else {
    reasons = ['most-suspect-selected'];
    if (totalSuspects > 1) reasons.push('other-suspects-retained');
  }

  stats.suspects = pick.reportedCount;
  stats.suspectsTotal = totalSuspects;
  stats.suspectsTruncated = pick.truncated;
  stats.selected = selectedPartIds.length;
  stats.blockedOmitted = blockedOmitted;
  stats.geometryVeto = geometryVeto;
  if (disambiguate) {
    stats.ambiguities = ambiguities.length;
    stats.ambiguitiesTotal = geometryVeto ? 0 : (stats.occlusion ? stats.occlusion.actionableRegions : 0);
    stats.ambiguitiesTruncated = !geometryVeto && stats.occlusion ? stats.occlusion.ambiguitiesOmitted > 0 : false;
  }

  return {
    format: SELECT_REVIEW_TARGETS_FORMAT,
    ok: true,
    errors: [],
    warnings: warnings.slice(0, 24),
    selectedPartIds,
    suspects: reportedSuspects,
    ...(disambiguate ? { ambiguities } : {}),
    blocked: blocked.slice(0, th.maxBlocked),
    reasons: reasons.slice(0, th.maxReasons),
    truncated: pick.truncated,
    stats,
    limitations: disambiguate
      ? [...SELECT_REVIEW_TARGETS_LIMITATIONS, ...OCCLUSION_ATTRIBUTION_LIMITATIONS, ...VERIFY_SELECTION_GEOMETRY_LIMITATIONS]
      : [...SELECT_REVIEW_TARGETS_LIMITATIONS],
    identityAccepted: false,
    applied: 0,
  };
}

export default selectReviewTargets;
