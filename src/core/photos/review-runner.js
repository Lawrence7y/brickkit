/**
 * Phase 34 — per-part visual evidence + physical hypothesis review.
 *
 * This module is intentionally orchestration-only: it composes the existing
 * local-evidence/appearance/integrity checks with the Phase 34 detail scan,
 * part review and hidden same-pose trial modules. It never edits a model,
 * never marks hypotheses confirmed, and never reaches the network/browser.
 */
import { auditLocalEvidence } from '../local-evidence.js';
import { compareLocalAppearance } from '../local-appearance.js';
import { verifyLocalPhotoFiles } from '../local-photo-files.js';
import { scanDetailPhotos } from './detail-scan.js';
import { buildPartReview } from './part-review.js';
import { trialSubstitutions } from '../convert/trial-substitutions.js';

export const REVIEW_FORMAT = 'brickkit-part-review/1';
export const PHYSICAL_FORMAT = 'brickkit-part-review-physical/1';
const DEFAULT_MAX_TRIALS = 24;
const DEFAULT_TOP_K = 5;
const LOCAL_KINDS = new Set(['detail', 'module', 'interior']);
// C copies upstream issues verbatim and tags them with `source`; those are not
// new review findings and must be counted once under their original stage.
const PROPAGATED_SOURCE_STAGES = new Set(['audit', 'scan', 'appearance']);

const LIMITATIONS = Object.freeze([
  '仅按单零件局部照片做细节估计，不外推为整机真实外观或全局打分。',
  '物理假设只在隐藏的同姿态下试换零件，不是真实装配运动/受力仿真。',
  '被接受的假设仍是假设，绝不改写为 confirmed，也不写回模型。',
  '关联/哈希/局部外观比对通过不等于三维几何确认；不改变 diff 或 validate 的任何判定。',
]);

const asArray = (value) => (Array.isArray(value) ? value : []);
const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function clone(value) {
  if (value === null || value === undefined) return value;
  if (typeof structuredClone === 'function') return structuredClone(value);
  return JSON.parse(JSON.stringify(value));
}

function reportOk(report) {
  return Boolean(report && report.ok !== false && asArray(report.errors).length === 0);
}

function issueKey(issue, severity) {
  const propagated = PROPAGATED_SOURCE_STAGES.has(issue.source);
  return JSON.stringify([
    severity,
    propagated ? null : (issue.source ?? null),
    issue.stage ?? null,
    issue.code ?? null,
    issue.msg ?? null,
    issue.partId ?? null,
    issue.photoId ?? null,
    issue.owner ?? null,
    issue.itemIndex ?? issue.inventoryIndex ?? null,
    issue.regionIndex ?? issue.region ?? null,
    issue.index ?? null,
    issue.priority ?? null,
  ]);
}

/**
 * Append issues with an explicit stage boundary. Issues propagated from audit/
 * scan/appearance into the review stage are remapped to their original stage
 * and deduplicated there; native review issues keep their own source and stage.
 */
function collectIssues(target, report, stage, seen) {
  const stats = {
    rawErrors: asArray(report?.errors).length,
    rawWarnings: asArray(report?.warnings).length,
    uniqueErrors: 0,
    uniqueWarnings: 0,
    propagatedErrors: 0,
    propagatedWarnings: 0,
    repeatedErrors: 0,
    repeatedWarnings: 0,
  };
  const groups = [
    { list: asArray(report?.errors), severity: 'error' },
    { list: asArray(report?.warnings), severity: 'warning' },
  ];
  for (const { list, severity } of groups) {
    for (const source of list) {
      const propagated = isRecord(source) && PROPAGATED_SOURCE_STAGES.has(source.source);
      const effectiveStage = propagated ? source.source : stage;
      const issue = { ...(isRecord(source) ? source : { msg: String(source) }), stage: effectiveStage };
      if (!isRecord(source)) issue.code = severity === 'error' ? 'non-object-error' : 'non-object-warning';
      if (propagated) stats[severity === 'error' ? 'propagatedErrors' : 'propagatedWarnings'] += 1;
      const key = `${severity}\u0000${issueKey(issue, severity)}`;
      if (seen.has(key)) {
        target.repeated += 1;
        stats[severity === 'error' ? 'repeatedErrors' : 'repeatedWarnings'] += 1;
        continue;
      }
      seen.add(key);
      if (severity === 'error') {
        target.errors.push(issue);
        stats.uniqueErrors += 1;
      } else {
        target.warnings.push(issue);
        stats.uniqueWarnings += 1;
      }
    }
  }
  return stats;
}

function skippedStage(name, reason, stageOk = false) {
  return {
    stage: name,
    status: 'skipped',
    ok: stageOk,
    rawErrors: 0,
    rawWarnings: 0,
    errors: 0,
    warnings: 0,
    propagatedErrors: 0,
    propagatedWarnings: 0,
    repeatedErrors: 0,
    repeatedWarnings: 0,
    reason: reason || '上游阶段失败，按 fail-closed 跳过',
  };
}

function executedStage(name, report, { status = 'passed', issueStats = null } = {}) {
  const rawErrors = asArray(report?.errors).length;
  const rawWarnings = asArray(report?.warnings).length;
  return {
    stage: name,
    status: rawErrors ? 'failed' : status,
    ok: reportOk(report),
    rawErrors,
    rawWarnings,
    errors: issueStats?.uniqueErrors ?? rawErrors,
    warnings: issueStats?.uniqueWarnings ?? rawWarnings,
    propagatedErrors: issueStats?.propagatedErrors ?? 0,
    propagatedWarnings: issueStats?.propagatedWarnings ?? 0,
    repeatedErrors: issueStats?.repeatedErrors ?? 0,
    repeatedWarnings: issueStats?.repeatedWarnings ?? 0,
    ...(isRecord(report?.stats) ? { stats: { ...report.stats } } : {}),
  };
}

function validateRegions(regions, model, photoSet) {
  const errors = [];
  const warnings = [];
  if (regions === null || regions === undefined) return { ok: true, errors, warnings };

  const modelParts = asArray(model?.parts);
  const photoRows = asArray(photoSet?.photos);
  const partIds = new Set(modelParts.filter((p) => isRecord(p) && typeof p.id === 'string').map((p) => p.id));
  const photosById = new Map();
  for (const photo of photoRows) {
    if (!isRecord(photo) || typeof photo.id !== 'string') continue;
    if (photosById.has(photo.id)) {
      errors.push({ code: 'region-photo-id-duplicate', msg: `照片 id 重复，无法可靠标注区域：${photo.id}`, photoId: photo.id });
      continue;
    }
    photosById.set(photo.id, photo);
  }

  if (!Array.isArray(regions)) {
    errors.push({ code: 'regions-invalid', msg: '--regions 必须是 JSON 数组。' });
    return { ok: false, errors, warnings };
  }
  if (!regions.length) {
    warnings.push({ code: 'regions-empty', msg: '--regions 为空数组，未执行局部外观比对。' });
  }

  for (let i = 0; i < regions.length; i += 1) {
    const region = regions[i];
    if (!isRecord(region)) {
      errors.push({ code: 'region-invalid', msg: `regions[${i}] 必须是对象。`, regionIndex: i });
      continue;
    }
    const { photoId, partId, rectNorm } = region;
    if (typeof photoId !== 'string' || !photoId.trim() || typeof partId !== 'string' || !partId.trim()) {
      errors.push({ code: 'region-invalid', msg: `regions[${i}] 需要非空字符串 photoId 与 partId。`, regionIndex: i });
      continue;
    }
    if (!photosById.has(photoId)) {
      errors.push({ code: 'region-photo-unknown', msg: `regions[${i}] 引用了不存在的照片 ${photoId}。`, regionIndex: i, photoId, partId });
      continue;
    }
    const photo = photosById.get(photoId);
    if (!LOCAL_KINDS.has(String(photo.kind || ''))) {
      errors.push({
        code: 'region-photo-kind-unsupported',
        msg: `regions[${i}] 的照片 ${photoId} 不是 detail/module/interior，不能用于局部外观比对。`,
        regionIndex: i, photoId, partId,
      });
      continue;
    }
    if (!partIds.has(partId)) {
      errors.push({ code: 'region-part-unknown', msg: `regions[${i}] 引用了不存在的零件 ${partId}。`, regionIndex: i, photoId, partId });
      continue;
    }
    if (!Array.isArray(rectNorm) || rectNorm.length !== 4 || rectNorm.some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)) {
      errors.push({ code: 'region-rect-invalid', msg: `regions[${i}] 的 rectNorm 必须是四个 [0,1] 有限数。`, regionIndex: i, photoId, partId });
      continue;
    }
    const [, , rw, rh] = rectNorm;
    if (!(rw > 0) || !(rh > 0) || rectNorm[0] + rw > 1 || rectNorm[1] + rh > 1) {
      errors.push({ code: 'region-rect-out-of-bounds', msg: `regions[${i}] 的 rectNorm 超出原图范围。`, regionIndex: i, photoId, partId });
    }
  }

  return { ok: errors.length === 0, errors, warnings };
}

function compactScanSummary(row) {
  if (!isRecord(row)) return null;
  const allCandidates = asArray(row.candidates).map((candidate) => (isRecord(candidate)
    ? {
      part: candidate.part ?? null,
      score: candidate.score ?? null,
      rank: candidate.rank ?? null,
      comparisonOnly: candidate.comparisonOnly === true,
    }
    : candidate));
  const allReasons = asArray(row.reasons);
  const candidateLimit = 12;
  const reasonLimit = 12;
  return {
    status: row.status ?? null,
    ok: row.ok ?? null,
    rectNorm: Array.isArray(row.rectNorm) ? row.rectNorm : null,
    topTieCount: Number.isFinite(row.topTieCount) ? row.topTieCount : null,
    reasons: allReasons.slice(0, reasonLimit),
    reasonsTruncated: Math.max(0, allReasons.length - reasonLimit),
    candidates: allCandidates.slice(0, candidateLimit),
    candidateCount: allCandidates.length,
    candidatesTruncated: Math.max(0, allCandidates.length - candidateLimit),
    comparisonOnlyCount: allCandidates.filter((candidate) => candidate && candidate.comparisonOnly === true).length,
    identityAccepted: false,
  };
}

/**
 * Join review hypothesis requests to B's trial verdicts by (partId, candidate part).
 * `part` in a trial is the candidate; the original model part comes from C's
 * review.parts or the request baseline, never from a bare request.id field.
 */
function buildPhysicalAssociations({ requests, parts, trials, physical }) {
  const evaluated = Number.isFinite(physical?.stats?.evaluated) ? physical.stats.evaluated : 0;
  const noTrialsEvaluated = evaluated === 0;
  const trialByKey = new Map();
  for (const trial of asArray(trials)) {
    if (!isRecord(trial) || typeof trial.partId !== 'string' || typeof trial.part !== 'string') continue;
    trialByKey.set(`${trial.partId}\u0000${trial.part}`, trial);
  }
  const originalByPartId = new Map();
  for (const part of asArray(parts)) {
    if (!isRecord(part)) continue;
    const partId = part.partId ?? part.id;
    if (typeof partId !== 'string') continue;
    originalByPartId.set(partId, part.part ?? part.baseline?.part ?? null);
  }

  const rows = [];
  const rowByPartId = new Map();
  const seenHypotheses = new Set();
  const addCandidate = (partId, candidatePart, originalPart, trial) => {
    if (typeof partId !== 'string' || !partId || typeof candidatePart !== 'string' || !candidatePart) return;
    const hypothesisKey = `${partId}\u0000${candidatePart}`;
    if (seenHypotheses.has(hypothesisKey)) return;
    seenHypotheses.add(hypothesisKey);
    if (!rowByPartId.has(partId)) {
      const row = {
        partId,
        part: originalPart ?? null,
        originalPart: originalPart ?? null,
        hypotheses: [],
      };
      rowByPartId.set(partId, row);
      rows.push(row);
    }
    const row = rowByPartId.get(partId);
    if (originalPart !== null && originalPart !== undefined) {
      row.part = originalPart;
      row.originalPart = originalPart;
    }
    const status = trial?.status ?? 'untested';
    const reasons = asArray(trial?.reasons);
    const verifiedStatus = noTrialsEvaluated && status === 'feasible' ? 'unverified' : status;
    row.hypotheses.push({
      part: candidatePart,
      candidate: candidatePart,
      originalPart: trial?.originalPart ?? row.originalPart,
      status: verifiedStatus,
      reasons: verifiedStatus === status
        ? (reasons.length ? reasons : ['no-trial-recorded: 本次未执行该候选的物理试换'])
        : ['no-trials-evaluated: 本次没有实际执行物理试换，不能视为通过'],
      trialStatus: trial?.status ?? null,
    });
  };

  for (const request of asArray(requests)) {
    if (!isRecord(request)) continue;
    const partId = request.partId ?? request.id;
    if (typeof partId !== 'string' || !partId) continue;
    const originalPart = originalByPartId.get(partId) ?? request.baseline?.part ?? request.part ?? null;
    for (const candidate of asArray(request.candidates)) {
      const candidatePart = typeof candidate === 'string' ? candidate : candidate?.part;
      const key = `${partId}\u0000${candidatePart}`;
      addCandidate(partId, candidatePart, originalPart, trialByKey.get(key));
    }
  }
  // Trial-only rows keep verdicts even if a request was trimmed by C's budget.
  for (const trial of asArray(trials)) {
    if (!isRecord(trial)) continue;
    const originalPart = originalByPartId.get(trial.partId) ?? trial.originalPart ?? null;
    addCandidate(trial.partId, trial.part, originalPart, trial);
  }
  return rows;
}

function buildStats(stages, stageReports, collector) {
  const errorsByStage = {};
  const warningsByStage = {};
  const rawErrorsByStage = {};
  const rawWarningsByStage = {};
  const propagatedErrorsByStage = {};
  const propagatedWarningsByStage = {};
  for (const [name, stage] of Object.entries(stages)) {
    errorsByStage[name] = stage.errors || 0;
    warningsByStage[name] = stage.warnings || 0;
    rawErrorsByStage[name] = stage.rawErrors || 0;
    rawWarningsByStage[name] = stage.rawWarnings || 0;
    propagatedErrorsByStage[name] = stage.propagatedErrors || 0;
    propagatedWarningsByStage[name] = stage.propagatedWarnings || 0;
  }
  const fileStats = stageReports.integrity?.stats ? { ...stageReports.integrity.stats } : {};
  return {
    errors: collector.errors.length,
    warnings: collector.warnings.length,
    repeatedIssuesSuppressed: collector.repeated,
    errorsByStage,
    warningsByStage,
    rawErrorsByStage,
    rawWarningsByStage,
    propagatedErrorsByStage,
    propagatedWarningsByStage,
    stages: Object.fromEntries(Object.entries(stages).map(([name, stage]) => [name, stage.status])),
    ...(stageReports.audit?.stats ? { audit: { ...stageReports.audit.stats } } : {}),
    ...(stageReports.appearance?.stats ? { appearance: { ...stageReports.appearance.stats } } : {}),
    ...(Object.keys(fileStats).length ? { fileIntegrity: fileStats } : {}),
    ...(stageReports.scan?.stats ? { scan: { ...stageReports.scan.stats } } : {}),
    ...(stageReports.review?.stats ? { review: { ...stageReports.review.stats } } : {}),
    ...(stageReports.physical?.stats ? { physical: { ...stageReports.physical.stats } } : {}),
    totalLocalPhotos: fileStats.localPhotos ?? 0,
    checkedLocalPhotos: stageReports.integrity?.checked ? (fileStats.verified ?? 0) : 0,
    verifiedLocalPhotos: fileStats.verified ?? 0,
    hashMismatchPhotos: fileStats.hashMismatches ?? 0,
    missingLocalPhotoFiles: fileStats.missingFiles ?? 0,
    pathEscapePhotos: fileStats.pathEscapes ?? 0,
    requestedActions: asArray(stageReports.review?.actions).length,
    appliedActions: 0,
    physicalTrials: asArray(stageReports.physical?.trials).length,
    physicalEvaluatedTrials: Number.isFinite(stageReports.physical?.stats?.evaluated) ? stageReports.physical.stats.evaluated : 0,
    noTrialsEvaluated: !(Number.isFinite(stageReports.physical?.stats?.evaluated) && stageReports.physical.stats.evaluated > 0),
  };
}

/**
 * Run the full staged review. All JSON inputs are cloned before being handed to
 * composition modules so a child module cannot mutate the caller's objects.
 */
export async function runPartReview(model, photoSet, options = {}) {
  const opts = isRecord(options) ? options : {};
  const collector = { errors: [], warnings: [], repeated: 0 };
  const seen = new Set();
  const stages = {};
  const stageReports = {};
  let blockedReason = null;

  const addIssue = (issue, stage) => {
    const row = { ...(isRecord(issue) ? issue : { msg: String(issue) }), stage };
    const key = `error\u0000${issueKey(row, 'error')}`;
    if (seen.has(key)) { collector.repeated += 1; return; }
    seen.add(key);
    collector.errors.push(row);
  };

  // ── Stage: inputs / usage semantics (CLI performs the process-exit usage checks) ──
  if (!isRecord(model) || !Array.isArray(model.parts)) {
    addIssue({ code: 'model-invalid', msg: 'model 必须是含 parts 数组的对象' }, 'inputs');
  }
  if (!isRecord(photoSet) || !Array.isArray(photoSet.photos)) {
    addIssue({ code: 'photos-invalid', msg: 'photos 必须是含 photos 数组的对象' }, 'inputs');
  }
  if (!isRecord(opts.catalog) || !isRecord(opts.catalog.parts)) {
    addIssue({ code: 'catalog-invalid', msg: 'catalog 必须含 parts 对象（CLI 会自动合并 --parts-dir）' }, 'inputs');
  }
  const dir = opts.dir;
  if (typeof dir !== 'string' || !dir.trim()) {
    addIssue({ code: 'dir-missing', msg: '必须提供 --dir <照片根目录> 才能做真实文件完整性检查' }, 'inputs');
  }
  const maxTrials = opts.maxTrials === undefined ? DEFAULT_MAX_TRIALS : opts.maxTrials;
  if (!Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > 100) {
    addIssue({ code: 'max-trials-invalid', msg: 'maxTrials 必须是 0..100 的整数' }, 'inputs');
  }
  const topK = opts.topK === undefined ? DEFAULT_TOP_K : opts.topK;
  if (!Number.isInteger(topK) || topK < 1 || topK > 100) {
    addIssue({ code: 'top-k-invalid', msg: 'topK 必须是 1..100 的整数' }, 'inputs');
  }
  const observations = opts.observations === undefined ? null : opts.observations;
  if (observations !== null && !isRecord(observations)) {
    addIssue({ code: 'observations-invalid', msg: 'observations 必须是 JSON 对象' }, 'inputs');
  }
  const regions = opts.regions === undefined ? null : opts.regions;
  const regionCheck = validateRegions(regions, model, photoSet);
  for (const issue of regionCheck.errors) addIssue(issue, 'regions');
  for (const warning of regionCheck.warnings) collector.warnings.push({ ...warning, stage: 'regions' });

  stages.inputs = {
    stage: 'inputs',
    status: collector.errors.length ? 'failed' : 'passed',
    ok: collector.errors.length === 0,
    rawErrors: collector.errors.length,
    rawWarnings: collector.warnings.length,
    errors: collector.errors.length,
    warnings: collector.warnings.length,
    propagatedErrors: 0,
    propagatedWarnings: 0,
    repeatedErrors: 0,
    repeatedWarnings: 0,
    maxTrials,
    topK,
    dirProvided: typeof dir === 'string' && Boolean(dir.trim()),
    regionsProvided: regions !== null,
  };
  blockedReason = collector.errors.length ? 'inputs' : null;

  const safeModel = clone(model);
  const safePhotoSet = clone(photoSet);
  const safeObservations = clone(observations);
  const safeRegions = clone(regions);
  const catalog = opts.catalog;

  // ── Stage: local photo file integrity ──
  if (!blockedReason) {
    const fileCheck = verifyLocalPhotoFiles(safePhotoSet, { dir });
    const integrityIssues = collectIssues(collector, fileCheck, 'integrity', seen);
    stageReports.integrity = fileCheck;
    stages.integrity = {
      ...executedStage('integrity', fileCheck, { issueStats: integrityIssues }),
      checked: fileCheck.checked === true,
      mode: fileCheck.mode ?? null,
    };
    if (!reportOk(fileCheck)) blockedReason = 'integrity';
  } else {
    stages.integrity = skippedStage('integrity', blockedReason);
  }

  // ── Stage: local evidence audit ──
  if (!blockedReason) {
    const audit = await auditLocalEvidence(safeModel, safePhotoSet, safeObservations);
    stageReports.audit = audit;
    const auditIssues = collectIssues(collector, audit, 'audit', seen);
    stageReports.audit = audit;
    stages.audit = executedStage('audit', audit, { issueStats: auditIssues });
    if (!reportOk(audit)) blockedReason = 'audit';
  } else {
    stages.audit = skippedStage('audit', blockedReason);
  }

  // ── Stage: optional user-declared local appearance regions ──
  if (!blockedReason && safeRegions !== null) {
    const appearance = await compareLocalAppearance(safeModel, safePhotoSet, safeRegions, { dir });
    stageReports.appearance = appearance;
    const appearanceIssues = collectIssues(collector, appearance, 'appearance', seen);
    stageReports.appearance = appearance;
    stages.appearance = executedStage('appearance', appearance, { issueStats: appearanceIssues });
    if (!reportOk(appearance)) blockedReason = 'appearance';
  } else if (!blockedReason) {
    stages.appearance = {
      stage: 'appearance', status: 'not-requested', ok: true,
      rawErrors: 0, rawWarnings: 0, errors: 0, warnings: 0,
      propagatedErrors: 0, propagatedWarnings: 0, repeatedErrors: 0, repeatedWarnings: 0,
      reason: '未提供 --regions，未执行局部外观比对',
    };
  } else {
    stages.appearance = skippedStage('appearance', blockedReason);
  }

  // ── Stage: per-detail-photo scan ──
  if (!blockedReason) {
    const scan = await scanDetailPhotos(safeModel, safePhotoSet, catalog, { dir, topK });
    stageReports.scan = scan;
    const scanIssues = collectIssues(collector, scan, 'scan', seen);
    stageReports.scan = scan;
    stages.scan = executedStage('scan', scan, { issueStats: scanIssues });
    if (!reportOk(scan)) blockedReason = 'scan';
  } else {
    stages.scan = skippedStage('scan', blockedReason);
  }

  // ── Stage: part-level hypothesis review (proposals only) ──
  if (!blockedReason) {
    const review = buildPartReview({
      model: safeModel,
      photoSet: safePhotoSet,
      catalog,
      audit: stageReports.audit,
      scan: stageReports.scan,
      observations: safeObservations,
      appearance: stageReports.appearance ?? null,
      maxTrials,
    });
    stageReports.review = review;
    const reviewIssues = collectIssues(collector, review, 'review', seen);
    stageReports.review = review;
    stages.review = executedStage('review', review, { issueStats: reviewIssues });
    if (!reportOk(review)) blockedReason = 'review';
  } else {
    stages.review = skippedStage('review', blockedReason);
  }

  // ── Stage: hidden same-pose physical trial report (separate, not a confirmation) ──
  if (!blockedReason) {
    const physical = trialSubstitutions(safeModel, catalog, asArray(stageReports.review?.requests), { maxTrials });
    stageReports.physical = physical;
    const physicalIssues = collectIssues(collector, physical, 'physical', seen);
    stageReports.physical = physical;
    stages.physical = executedStage('physical', physical, { issueStats: physicalIssues });
  } else {
    stages.physical = skippedStage('physical', blockedReason);
  }

  const fileCheck = stageReports.integrity ?? null;
  const fileById = fileCheck?.byId instanceof Map ? fileCheck.byId : new Map();
  const scanById = new Map();
  for (const row of asArray(stageReports.scan?.photos)) {
    if (isRecord(row) && typeof (row.id ?? row.photoId) === 'string') scanById.set(row.id ?? row.photoId, row);
  }
  const reviewPhotoById = new Map();
  for (const row of asArray(stageReports.review?.photos)) {
    if (isRecord(row) && typeof row.photoId === 'string') reviewPhotoById.set(row.photoId, row);
  }
  const photos = asArray(stageReports.audit?.photos).map((row) => {
    const id = row.id;
    const reviewPhoto = reviewPhotoById.get(id);
    const visible = reviewPhoto?.visibleEvidence;
    const scanSummary = compactScanSummary(scanById.get(id));
    const linkCount = Number.isFinite(reviewPhoto?.linkCount)
      ? reviewPhoto.linkCount
      : asArray(reviewPhoto?.linkedPartIds ?? row.partIds).length;
    return {
      id,
      kind: row.kind ?? reviewPhoto?.kind ?? null,
      partIds: asArray(row.partIds),
      fileIntegrity: fileById.get(id) ?? null,
      linkCount,
      linkedPartIds: asArray(reviewPhoto?.linkedPartIds ?? row.partIds),
      overbroad: reviewPhoto?.overbroad ?? { flagged: false, threshold: null, reason: null },
      flags: asArray(reviewPhoto?.flags),
      duplicateOf: reviewPhoto?.duplicateOf ?? null,
      duplicateCount: Number.isFinite(reviewPhoto?.duplicateCount) ? reviewPhoto.duplicateCount : null,
      visibleEvidence: isRecord(visible)
        ? {
          status: visible.status ?? scanSummary?.status ?? null,
          evidenceKind: visible.evidenceKind ?? null,
          rectNorm: visible.rectNorm ?? scanSummary?.rectNorm ?? null,
          candidateParts: asArray(visible.candidateParts).slice(0, 8),
          candidatePartsCount: asArray(visible.candidateParts).length,
          candidatePartsTruncated: Math.max(0, asArray(visible.candidateParts).length - 8),
          usableForIdentity: visible.usableForIdentity === true,
          regionContradiction: visible.regionContradiction === true,
          identityAccepted: false,
        }
        : null,
      scan: scanSummary,
      review: isRecord(reviewPhoto)
        ? {
          viewGroupId: reviewPhoto.viewGroupId ?? null,
          wholeFrame: reviewPhoto.wholeFrame === true,
          evidenceKind: visible?.evidenceKind ?? null,
          usableForIdentity: visible?.usableForIdentity === true,
          identityAccepted: false,
        }
        : null,
    };
  });

  const requests = asArray(stageReports.review?.requests);
  const trials = asArray(stageReports.physical?.trials);
  const evaluatedTrials = Number.isFinite(stageReports.physical?.stats?.evaluated) ? stageReports.physical.stats.evaluated : 0;
  const noTrialsEvaluated = evaluatedTrials === 0;
  const physicalReport = {
    ...(isRecord(stageReports.physical) ? stageReports.physical : {}),
    format: PHYSICAL_FORMAT,
    status: stages.physical.status,
    skippedReason: stages.physical.reason ?? null,
    trials,
    noTrialsEvaluated,
    noTrialsEvaluatedReason: noTrialsEvaluated ? 'no-trials-evaluated' : null,
    trialEvaluation: {
      noTrialsEvaluated,
      reasonCode: noTrialsEvaluated ? 'no-trials-evaluated' : null,
      reason: noTrialsEvaluated
        ? '本次没有实际执行任何物理试换；仅保留基线检查与不入试算的预检结论，不得把 feasible 当作通过证据。'
        : null,
      evaluated: evaluatedTrials,
      baseline: stageReports.physical?.stats?.baseline ?? null,
    },
    partHypotheses: buildPhysicalAssociations({
      requests,
      parts: asArray(stageReports.review?.parts),
      trials,
      physical: stageReports.physical,
    }),
    limitations: [
      '仅在隐藏的同姿态下试换零件，未做真实装配运动、受力或公差仿真。',
      'status=feasible 只表示假设在本次试换中未被拒绝；不表示假设已被确认。',
      'noTrialsEvaluated=true 时仅保留基线/预检结果，任何候选都不得视为已通过。',
      '不写回模型，不改变 diff/validate 结论。',
    ],
  };

  const physicalOk = stageReports.physical ? reportOk(stageReports.physical) : false;
  const ok = collector.errors.length === 0 && !blockedReason && physicalOk;
  return {
    format: REVIEW_FORMAT,
    ok,
    errors: collector.errors,
    warnings: collector.warnings,
    stats: buildStats(stages, stageReports, collector),
    stages,
    actions: asArray(stageReports.review?.actions),
    requests,
    photos,
    parts: asArray(stageReports.review?.parts).length ? stageReports.review.parts : asArray(stageReports.audit?.parts),
    scan: stageReports.scan
      ? { ...stageReports.scan, stage: 'scan', status: stages.scan.status }
      : { stage: 'scan', status: stages.scan.status, ok: false, errors: [], warnings: [], photos: [], stats: {} },
    physical: physicalReport,
    ...(stageReports.audit ? { audit: stageReports.audit } : {}),
    ...(stageReports.appearance ? { appearance: stageReports.appearance } : {}),
    fileIntegrity: fileCheck
      ? {
        mode: fileCheck.mode,
        dirProvided: fileCheck.dirProvided,
        checked: fileCheck.checked,
        ok: fileCheck.ok,
        allDeclaredHashesVerified: fileCheck.allDeclaredHashesVerified,
        stats: fileCheck.stats,
        errors: fileCheck.errors,
        warnings: fileCheck.warnings,
        photos: fileCheck.photos,
        note: fileCheck.note,
      }
      : { mode: 'not-run', dirProvided: typeof dir === 'string' && Boolean(dir.trim()), checked: false, ok: false },
    scopeAndLimitations: {
      auditOnly: true,
      proposalsNotMutations: true,
      actionsApplied: false,
      acceptedHypothesesNotConfirmed: true,
      noGlobalScoringChanges: true,
      noGeometryConfirmation: true,
      noBrowser: true,
      noNetwork: true,
      limitations: LIMITATIONS,
    },
    ...(blockedReason ? { blockedAt: blockedReason, dependentStagesSkipped: true } : {}),
  };
}

export default runPartReview;
export const reviewParts = runPartReview;
