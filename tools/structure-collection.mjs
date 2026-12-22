#!/usr/bin/env node
/**
 * Phase 46D：从「独立实物采集校验」到「逐件评分」的只读开发集工作流 CLI。
 *
 * 只查公开 dev 元数据；不读用户照片，不读正式留出/账本，不写模型或清单。
 * 评分直接委托 tools/eval-structure-parts.mjs#evaluateStructureParts，不复制任何指标公式。
 *
 * 命令：
 *   node tools/structure-collection.mjs template
 *   node tools/structure-collection.mjs inspect --dataset <dev.json>
 *   node tools/structure-collection.mjs predict --dataset <dev.json> --object <id> \
 *       --model <model.json> --model-sha <sha256> [--review <review.json> --candidate <id>]
 *   node tools/structure-collection.mjs score --dataset <dev.json> --cases <cases.json> \
 *       [--fixture] [--expected-model-sha <sha256>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { detectGroupLeakage, objectSplitOf, validateDataset } from '../src/core/optimize/dataset.js';
import { buildEvidenceReport } from '../src/core/optimize/dataset-evidence.js';
import { STRICT_OPTS } from '../src/core/convert/trial-substitutions.js';
import { validate } from '../src/core/core.js';
import { replayStructureHypothesis } from '../src/core/repair/structure-search.js';
import { collectBaselineContext } from '../src/core/repair/part-hypotheses-evaluate.js';
import { collectHypothesisLocks, validateFreshReview } from '../src/core/repair/part-hypotheses-candidates.js';
import { createFieldGuard } from '../src/core/repair/field-guard.js';
import { analyzeBaselineStructure, evaluateStructureCandidate } from '../src/core/repair/structure-search-evaluate.js';
import { collectionTemplate, evaluateStructureParts } from './eval-structure-parts.mjs';
import { loadDefaultCatalog } from './eval-gt.mjs';

const CASES_SCHEMA = 'brickkit-structure-parts-cases/1';
const INSPECT_SCHEMA = 'brickkit-structure-collection-inspect/1';
const SCORE_SCHEMA = 'brickkit-structure-collection-score/1';
const REVIEW_FORMAT = 'brickkit-review-structure/1';
const BINDING_METHOD = 'structure-search.js#replayStructureHypothesis + core.validate(STRICT_OPTS)';
const PREDICTION_SOURCE = Object.freeze({
  'baseline-model': 'structure-collection-model-replay',
  'review-structure-candidate': 'structure-collection-review-candidate',
});
const BINDING_NOTE = '一致性校验只证明本次 cases 内部绑定自洽；没有任何外部信任锚时不证明模型、候选或预测真实，不冒充防伪。';
const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_ID = /^[\w-]+$/;
const KINDS = new Set(['add', 'remove', 'rebuild']);
const DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'keep']);

const DENOMINATOR_NOTE = '件号精度分母=prediction 实例数，召回分母=truth 实例数；颜色与位姿按各自通道的 truth/prediction 分母。公开 dev 清单不登记逐件 items，分母未知时指标必须是 null，不能写成 0。';
const COLOR_NEXT = '按 docs/eval-dataset-collection-checklist.md §4.1 从实物清点件号/颜色/数量，在人工 sidecar 的 truth.items[] 逐件填 color 并用 node cli/brickkit.mjs colors 核对；公开清单只登记真值等级/来源，不能代替逐件颜色。';
const POSE_NEXT = '只有 truth.level=physical-build + poseVerified:true + poseEvidence(verified/source/annotator/annotatedAt) + 逐件 pose 才评位姿；按 §4.3 真的拼过并核对位姿，模型 replay 的 pose 不能当实物证据。';
const MODEL_POSE_LIMIT = '模型或 review 候选 replay 只生成预测件号/颜色；pose、连接、真值均不从模型生成，也不自动确认身份。';

const isRecord = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value) && !ArrayBuffer.isView(value);
const nonEmpty = (value) => typeof value === 'string' && value.trim() !== '';
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const hasOwn = (value, key) => isRecord(value) && Object.prototype.hasOwnProperty.call(value, key);
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (isRecord(value)) {
    return Object.fromEntries(Object.keys(value).sort(byString).map((key) => [key, canonical(value[key])]));
  }
  return value;
}
const stableJson = (value) => JSON.stringify(canonical(value));
function digestPayload(binding, items) {
  return {
    kind: binding?.kind ?? null,
    objectId: binding?.objectId ?? null,
    datasetId: binding?.datasetId ?? null,
    modelSha256: binding?.modelSha256 ?? null,
    candidateId: binding?.candidateId ?? null,
    reviewSha256: binding?.reviewSha256 ?? null,
    reviewDecision: binding?.reviewDecision ?? null,
    ranking: binding?.ranking ?? null,
    replay: binding?.replay ?? null,
    applied: binding?.applied ?? null,
    identityAccepted: binding?.identityAccepted ?? null,
    predictionSource: binding?.predictionSource ?? null,
    items: Array.isArray(items) ? items : [],
  };
}
/** 只覆盖预测项与模型/候选绑定，绝不覆盖人工填写的 truth。 */
function predictionDigest(binding, items) {
  return sha256(Buffer.from(stableJson(digestPayload(binding, items)), 'utf8'));
}
const issue = (code, msg, extra = {}) => ({ code, msg, ...extra });
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const readJson = (file) => JSON.parse(fs.readFileSync(path.resolve(process.cwd(), file), 'utf8'));

function manifestGate(manifest) {
  const validation = validateDataset(manifest);
  const leakage = detectGroupLeakage(manifest);
  return {
    validation,
    leakage,
    ok: validation.ok && leakage.ok,
    errors: [
      ...validation.errors.map((item) => issue(`dataset:${item.code}`, item.msg, { path: item.path })),
      ...leakage.leaks.map((item) => issue(`dataset:${item.code}`, item.detail, { objectId: item.objectId })),
    ],
  };
}

/** 公开 dev 的按对象采集就绪度；只读清单字段，不读照片/真值文件。 */
export function inspectCollection({ manifest } = {}) {
  const gate = manifestGate(manifest);
  if (!gate.ok) {
    return {
      schema: INSPECT_SCHEMA,
      ok: false,
      errors: gate.errors,
      dataset: { id: isRecord(manifest) ? manifest.id ?? null : null, validationOk: gate.validation.ok, leakageOk: gate.leakage.ok },
      policy: { devOnly: true, readsPhotos: false, readsTruthItems: false, missingMetricsAreNull: true },
      objects: [],
      gaps: [],
    };
  }

  const evidence = buildEvidenceReport(manifest);
  const byId = new Map((manifest.objects || []).filter(isRecord).map((object) => [object.objectId, object]));
  const allGaps = [];
  const objects = evidence.objects.map((entry) => {
    const object = byId.get(entry.objectId) || {};
    const truth = isRecord(object.truth) ? object.truth : {};
    const level = entry.truth.level;
    const perPartClaimed = ['part-bom', 'connection-graph', 'physical-build'].includes(level);
    const publicColorItems = Array.isArray(truth.items) && truth.items.length > 0
      && truth.items.every((item) => isRecord(item) && Number.isInteger(item.color));
    const independentBom = entry.evidenceClass === 'independent-evidence' && perPartClaimed;
    const mask = entry.maskReview;
    const scale = entry.scaleAnchor;

    const gaps = [...entry.gaps];
    const seenCodes = new Set(gaps.map((gap) => gap.code));
    if (perPartClaimed && !publicColorItems && !seenCodes.has('color-truth-not-publicly-declared')) {
      gaps.push({ code: 'color-truth-not-publicly-declared', label: '公开清单未登记逐件颜色', nextStep: COLOR_NEXT });
      seenCodes.add('color-truth-not-publicly-declared');
    }
    if (!entry.supportedMetrics.physicalBuild && !seenCodes.has('pose-truth-not-declared')) {
      gaps.push({ code: 'pose-truth-not-declared', label: '缺独立实物位姿证据', nextStep: POSE_NEXT });
      seenCodes.add('pose-truth-not-declared');
    }
    for (const gap of gaps) allGaps.push({ objectId: entry.objectId, ...gap });

    return {
      objectId: entry.objectId,
      familyId: nonEmpty(object.familyId) ? object.familyId : null,
      sourceType: entry.sourceType,
      evidenceClass: entry.evidenceClass,
      evidenceClassLabel: entry.evidenceClassLabel,
      split: 'dev',
      channels: {
        independentPhysicalBom: {
          status: independentBom ? 'present' : 'missing',
          truthLevel: level,
          truthSource: entry.truth.source || null,
          independentSource: entry.truth.independent,
          modelPathReferenced: entry.truth.modelPathReferenced,
          note: 'modelPath/重建模型不构成独立实物 BOM；必须实物清点并命中 dataset-evidence.js 的正向来源约定。',
        },
        color: {
          status: publicColorItems ? 'declared-in-public-dev' : 'not-declared-in-public-dev',
          nextStep: COLOR_NEXT,
        },
        maskReview: {
          status: mask.complete ? 'complete' : 'incomplete',
          scoringPhotos: mask.scoringPhotos,
          reviewed: mask.reviewed,
          unreviewed: mask.unreviewed,
          reviewedPhotoIds: mask.reviewedPhotoIds,
          unreviewedPhotoIds: mask.unreviewedPhotoIds,
        },
        scale: {
          status: scale.valid ? (scale.sourceKind === 'physical-measure' ? 'physical-measure' : scale.sourceKind) : 'missing-or-invalid',
          expectedDims: scale.expectedDims,
          scaleReferenceNote: scale.scaleReferenceNote,
          documented: scale.documented,
          sourceKind: scale.sourceKind,
        },
        connection: {
          status: entry.supportedMetrics.connection ? 'declared' : 'missing',
          nextStep: '按 docs/eval-dataset-collection-checklist.md §4.2 补 edges/subAssembly/movable；连接评分另走 eval-gt。',
        },
        pose: {
          status: entry.supportedMetrics.physicalBuild ? 'physical-build-declared' : 'not-declared',
          nextStep: POSE_NEXT,
        },
      },
      supportedMetricsInPrinciple: entry.supportedMetrics,
      supportedMetricsNote: '这里只说明证据等级「原则上」可支撑的通道；本命令不评分，perPart 对合成参考仅代表几何回归。',
      metrics: { partNo: null, partNoColor: null, pose: null },
      denominators: {
        truthInstances: null,
        predictionInstances: null,
        note: DENOMINATOR_NOTE,
      },
      gaps,
    };
  });

  return {
    schema: INSPECT_SCHEMA,
    ok: true,
    errors: [],
    dataset: {
      id: manifest.id ?? null,
      schema: manifest.schema ?? null,
      validationOk: gate.validation.ok,
      leakageOk: gate.leakage.ok,
      devObjects: evidence.summary.devObjects,
      holdoutObjectsExcluded: evidence.summary.holdoutObjectsExcluded,
    },
    policy: {
      devOnly: true,
      readsPhotos: false,
      readsTruthItems: false,
      missingMetricsAreNull: true,
      holdoutContentExcluded: true,
    },
    objects,
    summary: {
      ...evidence.summary,
      independentPhysicalBomObjects: objects.filter((item) => item.channels.independentPhysicalBom.status === 'present').length,
      colorDeclaredInPublicDev: objects.filter((item) => item.channels.color.status === 'declared-in-public-dev').length,
      maskCompleteObjects: evidence.summary.maskReview.objectsComplete,
      physicalScaleObjects: objects.filter((item) => item.channels.scale.status === 'physical-measure').length,
      connectionTruthObjects: evidence.summary.supportedMetrics.connection,
      poseTruthObjects: evidence.summary.supportedMetrics.physicalBuild,
      realIndependentPerPartScorable: objects.filter((item) => item.channels.independentPhysicalBom.status === 'present'
        && item.supportedMetricsInPrinciple.perPart).length,
    },
    gaps: allGaps,
    denominatorNote: DENOMINATOR_NOTE,
    status: evidence.summary.byEvidenceClass['independent-evidence'] > 0
      ? '当前存在独立实物证据；仍需人工 sidecar 才能评分'
      : '当前公开 dev 无独立实物逐件真值；不能报真实照片件级 F1',
  };
}

function validateCandidate(hypothesis, modelParts, candidateId, errors) {
  if (!isRecord(hypothesis)) {
    errors.push(issue('candidate-invalid', '候选必须是 review 报告 hypotheses 中的对象'));
    return false;
  }
  if (nonEmpty(hypothesis.id) && hypothesis.id !== candidateId) {
    errors.push(issue('candidate-id-mismatch', '候选 id 与显式指定的 id 不一致'));
  }
  const kind = hypothesis.kind;
  if (!KINDS.has(kind)) {
    errors.push(issue('candidate-kind-invalid', '候选 kind 只能是 add / remove / rebuild'));
    return false;
  }
  const removeIds = Array.isArray(hypothesis.removeIds) ? hypothesis.removeIds : null;
  const addParts = Array.isArray(hypothesis.addParts) ? hypothesis.addParts : null;
  if (!removeIds || !addParts) {
    errors.push(issue('candidate-shape-invalid', '候选 removeIds/addParts 必须是数组'));
    return false;
  }
  if (removeIds.some((id) => !nonEmpty(id)) || new Set(removeIds).size !== removeIds.length) {
    errors.push(issue('candidate-remove-ids-invalid', '候选 removeIds 必须是无重复的非空字符串数组'));
    return false;
  }
  const modelIds = new Set(modelParts.filter(isRecord).map((part) => part.id));
  if (removeIds.some((id) => !modelIds.has(id))) {
    errors.push(issue('candidate-remove-id-unknown', '候选 removeIds 含基线模型中不存在的 id（对象或模型错配）'));
    return false;
  }
  const seenAdd = new Set();
  for (const part of addParts) {
    if (!isRecord(part) || !nonEmpty(part.id) || !nonEmpty(part.part)
        || !Number.isInteger(part.color) || !Array.isArray(part.at) || part.at.length !== 3
        || !part.at.every((value) => typeof value === 'number' && Number.isFinite(value))) {
      errors.push(issue('candidate-add-part-invalid', '候选 addParts 必须是含 id/part/color/at 的完整目录零件对象'));
      return false;
    }
    if (seenAdd.has(part.id) || (modelIds.has(part.id) && !removeIds.includes(part.id))) {
      errors.push(issue('candidate-add-id-conflict', '候选新增件 id 重复或与未删除的基线件冲突'));
      return false;
    }
    seenAdd.add(part.id);
  }
  const countsOk = (kind === 'add' && removeIds.length === 0 && addParts.length > 0)
    || (kind === 'remove' && removeIds.length > 0 && addParts.length === 0)
    || (kind === 'rebuild' && removeIds.length > 0 && addParts.length > 0);
  if (!countsOk) {
    errors.push(issue('candidate-kind-count-mismatch', '候选 kind 与增删数量不符'));
    return false;
  }
  return true;
}

/**
 * 生产候选卫生 + 锁保护的最小入口：锁只从模型可重建字段导出（中性 review 全为 false），
 * 外部 review 的手写锁定/确认字段一律不采信。evidence 只是 solver gate 的非空 token，
 * 不代表照片证据或实物确认。
 */
function productionCandidateGuard(model, catalog, hypothesis) {
  const neutralReview = {
    ok: true,
    errors: [],
    warnings: [],
    parts: model.parts.filter(isRecord).map((part) => ({
      partId: part.id,
      part: part.part,
      locked: false, protected: false, confirmedLock: false,
      effectiveLocked: false, identityAccepted: false,
    })),
  };
  const fresh = validateFreshReview(neutralReview, model);
  if (!fresh.ok) return { ok: false, code: 'model-lock-scan-failed', msg: '无法从模型重建锁约束' };
  const fieldGuard = createFieldGuard(model, catalog, {});
  if (fieldGuard.active || fieldGuard.bailed) {
    return { ok: false, code: 'field-guard-unverified', msg: '字段守卫激活，不能独立核验结构候选' };
  }
  let baselineReport;
  let baselineContext;
  let baselineStructure;
  try {
    baselineReport = validate(structuredClone(model), catalog, STRICT_OPTS);
    baselineContext = collectBaselineContext(model, catalog);
    baselineStructure = analyzeBaselineStructure(model, catalog);
  } catch (error) {
    return { ok: false, code: 'production-guard-exception', msg: `生产候选守卫异常：${error?.code || error?.message || 'unknown'}` };
  }
  if (!baselineReport.ok || baselineContext.recompError || baselineContext.failures?.size > 0) {
    return { ok: false, code: 'baseline-not-strict', msg: '基线未通过生产严格校验，拒绝外部候选' };
  }
  try {
    return evaluateStructureCandidate({
      model, catalog, baselineReport, baselineContext, baselineStructure,
      candidate: {
        ...hypothesis,
        evidence: [{ source: 'external-review-hypothesis', candidateId: hypothesis.id }],
      },
      locks: fresh.locked,
      fieldGuard,
    });
  } catch (error) {
    return { ok: false, code: 'production-guard-exception', msg: `生产候选守卫异常：${error?.code || error?.message || 'unknown'}` };
  }
}

/**
 * 把「显式指定的模型/候选」经严格物理回放转成预测 cases；truth 留空，不能当真值。
 * 规则：modelSha256 必须绑定输入模型字节，候选必须来自已校验 review 报告的 hypotheses；
 * 绝不读取 ranking.bestId 自动选榜首，也不设置 applied/identityAccepted。
 */
export function buildPredictionCases({
  manifest, objectId, model, modelSha256, review = null, reviewSha256 = null,
  candidateId = null, catalog,
} = {}) {
  const errors = [];
  const gate = manifestGate(manifest);
  if (!gate.ok) errors.push(...gate.errors);
  if (!isRecord(model) || !Array.isArray(model.parts)) {
    errors.push(issue('model-invalid', 'model 必须是含 parts 数组的对象'));
  }
  if (typeof modelSha256 !== 'string' || !HEX64.test(modelSha256)) {
    errors.push(issue('model-sha-invalid', 'model-sha 必须是 64 位小写十六进制 SHA-256'));
  }
  if (!isRecord(catalog) || !isRecord(catalog.parts)) {
    errors.push(issue('catalog-invalid', '默认目录不可用，无法做严格回放'));
  }
  const object = (manifest?.objects || []).filter(isRecord).find((item) => item.objectId === objectId);
  if (!object) {
    errors.push(issue('object-not-in-dataset', 'objectId 必须在公开 dev 清单中登记'));
  } else if (objectSplitOf(object) === 'holdout') {
    errors.push(issue('holdout-not-allowed', '留出对象不参与本工具，不读取留出内容'));
  } else if (objectSplitOf(object) !== 'dev') {
    errors.push(issue('dev-object-required', '只允许公开 dev 对象'));
  }
  if (review !== null && !isRecord(review)) {
    errors.push(issue('review-report-invalid', 'review 必须是 review-structure 报告对象'));
  }
  if (review === null && candidateId !== null) {
    errors.push(issue('candidate-without-review', '指定候选必须同时提供 review 报告，不能凭 id 猜候选'));
  }
  if (review !== null && !nonEmpty(candidateId)) {
    errors.push(issue('candidate-required', '提供 review 报告时必须显式指定 candidate；绝不自动选择 bestId'));
  }
  if (errors.length) {
    return { schema: CASES_SCHEMA, ok: false, errors, cases: [] };
  }

  let hypothesis = null;
  let rankingInfo = { included: false, rank: null, decision: null, autoTopNotUsed: true };
  let productionGuard = null;
  if (review) {
    if (review.format !== REVIEW_FORMAT) errors.push(issue('review-format-invalid', 'review 报告格式不是 brickkit-review-structure/1'));
    if (review.ok !== true) errors.push(issue('review-report-unverified', 'review 报告 ok 不为 true，不能作为已验证候选来源'));
    if (review.applied !== 0 || review.identityAccepted !== false) {
      errors.push(issue('review-writeback-detected', 'review 报告声称已写回或已确认身份，拒绝取用'));
    }
    const reviewSha = typeof review.modelSha256 === 'string' ? review.modelSha256.toLowerCase() : '';
    if (!HEX64.test(reviewSha) || reviewSha !== modelSha256) {
      errors.push(issue('review-model-sha-mismatch', 'review 报告的 modelSha256 与输入模型字节 SHA 不一致（错配或篡改）'));
    }
    const decision = review.decision ?? review.ranking?.decision ?? null;
    if (decision !== null && !DECISIONS.has(decision)) {
      errors.push(issue('review-decision-invalid', 'review 报告 decision 枚举非法'));
    }
    const hypotheses = Array.isArray(review.hypotheses) ? review.hypotheses : [];
    const matches = hypotheses.filter((item) => isRecord(item) && item.id === candidateId);
    if (matches.length !== 1) {
      errors.push(issue(matches.length > 1 ? 'candidate-id-duplicate' : 'candidate-unknown',
        matches.length > 1 ? 'review 报告中候选 id 重复' : '显式指定的候选不在 review 报告 hypotheses 中'));
    } else {
      hypothesis = matches[0];
    }
    const ranked = Array.isArray(review.ranking?.ranked) ? review.ranking.ranked : [];
    const row = ranked.find((item) => isRecord(item) && item.id === candidateId);
    rankingInfo = {
      included: Boolean(row),
      rank: row && Number.isInteger(row.rank) ? row.rank : null,
      decision: review.ranking?.decision ?? null,
      autoTopNotUsed: true,
    };
    if (errors.length) return { schema: CASES_SCHEMA, ok: false, errors, cases: [] };
    if (!validateCandidate(hypothesis, model.parts, candidateId, errors)) {
      return { schema: CASES_SCHEMA, ok: false, errors, cases: [] };
    }
    productionGuard = productionCandidateGuard(model, catalog, hypothesis);
    if (!productionGuard.ok) {
      return {
        schema: CASES_SCHEMA,
        ok: false,
        errors: [issue(`production-${productionGuard.code}`, productionGuard.msg,
          productionGuard.partId ? { partId: productionGuard.partId } : {})],
        cases: [],
      };
    }
  } else {
    hypothesis = { id: 'baseline-model', kind: 'replay', removeIds: [], addParts: [] };
  }

  let replayed;
  try {
    replayed = replayStructureHypothesis(model, hypothesis, catalog);
  } catch (error) {
    return { schema: CASES_SCHEMA, ok: false, errors: [issue('strict-replay-failed', `严格物理回放异常：${error?.code || error?.message || 'unknown'}`)], cases: [] };
  }
  let check;
  try {
    check = validate(replayed, catalog, STRICT_OPTS);
  } catch (error) {
    return { schema: CASES_SCHEMA, ok: false, errors: [issue('strict-validation-failed', `严格校验异常：${error?.code || error?.message || 'unknown'}`)], cases: [] };
  }
  if (!check || check.ok !== true || (Array.isArray(check.errors) && check.errors.length > 0)) {
    return {
      schema: CASES_SCHEMA,
      ok: false,
      errors: [issue('strict-replay-invalid', '回放模型未通过生产 recompute + strict validate；拒绝生成预测')],
      cases: [],
    };
  }

  const baseIds = new Set(model.parts.filter(isRecord).map((part) => part.id));
  const removed = new Set(hypothesis.removeIds || []);
  const added = new Set((hypothesis.addParts || []).map((part) => part.id));
  const expectedIds = new Set([...baseIds].filter((id) => !removed.has(id)).concat([...added]));
  const actualIds = replayed.parts.filter(isRecord).map((part) => part.id);
  if (actualIds.length !== expectedIds.size || actualIds.some((id) => !expectedIds.has(id))) {
    return {
      schema: CASES_SCHEMA,
      ok: false,
      errors: [issue('replay-delta-mismatch', '回放后的零件 id 集合与候选声明的增删不一致')],
      cases: [],
    };
  }

  const buckets = new Map();
  for (const part of replayed.parts.filter(isRecord)) {
    const color = Number.isInteger(part.color) ? part.color : null;
    const key = `${part.part}\u0000${color}`;
    buckets.set(key, (buckets.get(key) || 0) + 1);
  }
  const items = [...buckets.entries()]
    .map(([key, count]) => {
      const [partNo, colorValue] = key.split('\u0000');
      return colorValue === 'null'
        ? { partNo, count }
        : { partNo, color: Number(colorValue), count };
    })
    .sort((a, b) => a.partNo.localeCompare(b.partNo) || (a.color ?? -1) - (b.color ?? -1));

  const bindingBase = {
    kind: review ? 'review-structure-candidate' : 'baseline-model',
    objectId,
    datasetId: manifest.id ?? null,
    modelSha256,
    candidateId: review ? candidateId : null,
    reviewSha256: review && typeof reviewSha256 === 'string' ? reviewSha256 : null,
    reviewDecision: review ? (review.decision ?? review.ranking?.decision ?? null) : null,
    ranking: rankingInfo,
    replay: {
      ok: true,
      method: BINDING_METHOD,
      removedIds: [...removed].sort(byString),
      addedIds: [...added].sort(byString),
      replayedParts: actualIds.length,
      strictErrors: check.errors.length,
      strictWarnings: check.warnings.length,
    },
    productionGuard: productionGuard ? {
      ok: true,
      source: 'structure-search-evaluate.js#evaluateStructureCandidate',
      lockSource: 'model-reconstructed-neutral-review',
      photoEvidence: false,
    } : null,
    applied: 0,
    identityAccepted: false,
  };
  const sourceBoundBase = { ...bindingBase, predictionSource: PREDICTION_SOURCE[bindingBase.kind] };
  const binding = {
    ...sourceBoundBase,
    predictionDigest: predictionDigest(sourceBoundBase, items),
  };
  const template = collectionTemplate();
  const predictionSource = PREDICTION_SOURCE[binding.kind];
  return {
    schema: CASES_SCHEMA,
    ok: true,
    errors: [],
    _instructions: [
      ...template._instructions,
      '本 cases 的 truth 是空白人工模板：真值必须从实物清点填写，绝不能由模型或候选 replay 生成。',
      'prediction.provenance 绑定 objectId / modelSha256 / candidateId；score 会核对内部绑定，错配即拒绝。',
      'predictionDigest 覆盖预测项与模型/候选绑定，不覆盖 truth；一致性校验无外部信任锚，不证明真实性。',
      MODEL_POSE_LIMIT,
    ],
    _binding: binding,
    cases: [{
      objectId,
      scope: 'whole',
      truth: template.cases[0].truth,
      prediction: {
        source: predictionSource,
        derivedFromTruth: false,
        items,
        provenance: binding,
      },
    }],
  };
}

/** 评分来源闸门 + 严格绑定校验 + 委托既有 evaluateStructureParts；不复制任何评测公式。 */
export function scoreCollection({ manifest, cases, fixtureMode = false, expectedModelSha = null } = {}) {
  const sourceGate = { fixtureMode, bindingMode: null, generatedSourceDeclared: false, caseSources: [], errors: [] };
  const gateErrors = sourceGate.errors;
  const datasetGate = manifestGate(manifest);
  if (!datasetGate.ok) gateErrors.push(...datasetGate.errors);
  if (!isRecord(cases) || cases.schema !== CASES_SCHEMA || !Array.isArray(cases.cases)) {
    gateErrors.push(issue('cases-schema-invalid', `cases 必须是 {schema:"${CASES_SCHEMA}",cases:[...]}`));
  }
  if (expectedModelSha !== null && !(typeof expectedModelSha === 'string' && HEX64.test(expectedModelSha))) {
    gateErrors.push(issue('model-sha-invalid', '--expected-model-sha 必须是 64 位小写十六进制 SHA-256'));
  }
  const rawCases = isRecord(cases) && Array.isArray(cases.cases) ? cases.cases : [];
  const hasTopBinding = hasOwn(cases, '_binding');
  const hasAnyProvenance = rawCases.some((raw) => hasOwn(raw?.prediction, 'provenance'));
  const generatedSources = Object.values(PREDICTION_SOURCE);
  const hasGeneratedSource = rawCases.some((raw) => {
    const source = raw?.prediction?.source;
    return typeof source === 'string' && generatedSources.includes(source.trim());
  });
  sourceGate.generatedSourceDeclared = hasGeneratedSource;
  const bindingRequired = hasTopBinding || hasAnyProvenance || expectedModelSha !== null || hasGeneratedSource;

  if (!bindingRequired) {
    // 明确的手填 external case：没有 _binding/provenance/生成来源，也没有 --expected-model-sha 时保持原流程。
    sourceGate.bindingMode = 'external-unbound';
  } else {
    sourceGate.bindingMode = 'generated-binding';
    const top = cases._binding;
    if (!isRecord(top)) {
      gateErrors.push(issue('binding-top-level-missing', '出现 provenance、本工具生成来源或显式 --expected-model-sha 时必须有有效 _binding；删除绑定不能降级评分'));
    } else if (rawCases.length !== 1) {
      gateErrors.push(issue('binding-case-count-invalid', '带 _binding 的预测 cases 必须恰好包含一个 case，避免绑定错配'));
    } else {
      const raw = rawCases[0];
      const provenance = raw?.prediction?.provenance;
      if (!isRecord(provenance)) {
        gateErrors.push(issue('binding-required', '带 _binding 的每个 case 都必须保留逐 case provenance；删除不能降级评分'));
      } else if (stableJson(top) !== stableJson(provenance)) {
        gateErrors.push(issue('binding-conflict', '_binding 与 prediction.provenance 不一致，不能取其一放行'));
      }
      const addBindingIssue = (code, msg, extra = {}) => {
        if (!gateErrors.some((entry) => entry.code === code && entry.msg === msg)) {
          gateErrors.push(issue(code, msg, extra));
        }
      };
      const bindingsToCheck = stableJson(top) === stableJson(provenance) ? [top] : [top, provenance].filter(isRecord);
      for (const b of bindingsToCheck) {
        if (!Object.prototype.hasOwnProperty.call(PREDICTION_SOURCE, b.kind)) {
          addBindingIssue('binding-kind-invalid', '_binding.kind 只能是 baseline-model 或 review-structure-candidate');
        }
        if (!nonEmpty(b.objectId) || b.objectId !== raw?.objectId) {
          addBindingIssue('prediction-binding-mismatch', '_binding.objectId 必须与 case.objectId 一致', { objectId: raw?.objectId ?? null });
        }
        if (b.datasetId !== manifest?.id) {
          addBindingIssue('binding-dataset-id-mismatch', '_binding.datasetId 必须与 manifest.id 一致');
        }
        if (typeof b.modelSha256 !== 'string' || !HEX64.test(b.modelSha256)) {
          addBindingIssue('model-sha-invalid', '_binding.modelSha256 必须是 64 位小写十六进制 SHA-256');
        } else if (expectedModelSha !== null && b.modelSha256 !== expectedModelSha) {
          addBindingIssue('model-sha-mismatch', '_binding.modelSha256 与 --expected-model-sha 不一致');
        }
        if (b.applied !== 0 || b.identityAccepted !== false) {
          addBindingIssue('read-only-semantics-invalid', '绑定必须保持 applied=0、identityAccepted=false；不允许写回或身份确认');
        }
        if (raw?.prediction?.derivedFromTruth !== false) {
          addBindingIssue('prediction-derived-flag-invalid', '预测必须显式 derivedFromTruth:false');
        }
        const expectedSource = PREDICTION_SOURCE[b.kind];
        if (!expectedSource || b.predictionSource !== expectedSource || raw?.prediction?.source !== expectedSource) {
          addBindingIssue('prediction-source-kind-mismatch', 'prediction.source 必须与绑定 kind 严格对应');
        }
        if (b.kind === 'baseline-model') {
          if (b.candidateId !== null || b.reviewSha256 !== null) {
            addBindingIssue('baseline-fake-candidate', 'baseline-model 不允许伪候选或 reviewSha256');
          }
        } else if (b.kind === 'review-structure-candidate') {
          if (!nonEmpty(b.candidateId) || !SAFE_ID.test(b.candidateId)) {
            addBindingIssue('candidate-binding-missing', 'review 候选必须有非空合法 candidateId');
          }
          if (typeof b.reviewSha256 !== 'string' || !HEX64.test(b.reviewSha256)) {
            addBindingIssue('review-sha-invalid', 'review 候选必须有 64 位小写十六进制 reviewSha256');
          }
          if (b.ranking?.autoTopNotUsed !== true) {
            addBindingIssue('auto-top-not-declared', '候选绑定必须声明 autoTopNotUsed:true，不能自动选榜首');
          }
        }
        const replay = b.replay;
        if (!isRecord(replay) || replay.ok !== true || replay.strictErrors !== 0
            || !Number.isInteger(replay.replayedParts) || replay.replayedParts <= 0
            || !Array.isArray(replay.removedIds) || !Array.isArray(replay.addedIds)
            || replay.method !== BINDING_METHOD) {
          addBindingIssue('replay-binding-invalid', '重放绑定必须为成功、零严格错误且含增删 id 与重放件数');
        }
        const items = Array.isArray(raw?.prediction?.items) ? raw.prediction.items : [];
        const instanceCount = items.reduce((sum, item) => sum + (Number.isInteger(item?.count) ? item.count : 1), 0);
        if (isRecord(replay) && instanceCount !== replay.replayedParts) {
          addBindingIssue('replay-count-mismatch', '预测展开实例数必须等于 replay.replayedParts；单独改 count/件数不能放行');
        }
        if (typeof b.predictionDigest !== 'string' || !HEX64.test(b.predictionDigest)) {
          addBindingIssue('prediction-digest-missing', '绑定缺少合法 predictionDigest');
        } else if (predictionDigest(b, items) !== b.predictionDigest) {
          addBindingIssue('prediction-digest-mismatch', '预测项或模型/候选绑定被改动；predictionDigest 不匹配');
        }
      }
    }
  }

  const byId = new Map((isRecord(manifest) && Array.isArray(manifest.objects) ? manifest.objects : []).filter(isRecord)
    .map((object) => [object.objectId, object]));
  for (const raw of rawCases) {
    const objectId = isRecord(raw) ? raw.objectId : null;
    const object = byId.get(objectId);
    const sourceType = object?.sourceType ?? null;
    sourceGate.caseSources.push({ objectId, sourceType, split: object ? objectSplitOf(object) : null });
    if (object && objectSplitOf(object) === 'holdout') {
      gateErrors.push(issue('holdout-not-allowed', '留出对象不进入 dev 评分', { objectId }));
    }
    if (object && fixtureMode && sourceType !== 'constructed-fixture') {
      gateErrors.push(issue('fixture-source-mismatch', '--fixture 只允许 constructed-fixture 协议回归对象', { objectId }));
    }
    if (object && !fixtureMode && sourceType === 'constructed-fixture') {
      gateErrors.push(issue('fixture-flag-required', 'constructed-fixture 必须显式加 --fixture，且分数只能验协议', { objectId }));
    }
  }
  if (gateErrors.length) {
    return {
      schema: SCORE_SCHEMA,
      ok: false,
      errors: gateErrors,
      sourceGate,
      bindingPolicy: { mode: sourceGate.bindingMode, externalTrustAnchor: expectedModelSha, note: BINDING_NOTE },
      delegation: 'tools/eval-structure-parts.mjs#evaluateStructureParts',
      cases: [],
    };
  }

  const report = evaluateStructureParts({ manifest, cases, fixtureMode });
  const caseMetrics = report.cases.map((item, index) => ({
    index,
    objectId: item.objectId ?? null,
    ok: item.ok === true,
    metrics: item.metrics ?? null,
    errors: (item.errors || []).map((error) => error.code),
  }));
  const allErrors = [
    ...gateErrors,
    ...report.errors.map((error) => issue(error.code, error.msg, { caseIndex: error.caseIndex })),
  ];
  const scored = report.summary?.scoredCases ?? 0;
  return {
    schema: SCORE_SCHEMA,
    ok: report.ok,
    errors: allErrors,
    sourceGate,
    bindingPolicy: { mode: sourceGate.bindingMode, externalTrustAnchor: expectedModelSha, note: BINDING_NOTE },
    delegation: 'tools/eval-structure-parts.mjs#evaluateStructureParts（指标公式未复制）',
    mode: report.mode,
    dataset: report.dataset,
    summary: report.summary,
    missingEvidenceCodes: [...new Set(report.errors.map((error) => error.code))],
    metricsUnavailable: scored > 0 ? null : {
      partNo: null,
      partNoColor: null,
      pose: null,
      reason: '没有可评分 case；缺真值/证据不足不是 0 分。',
    },
    denominatorNote: DENOMINATOR_NOTE,
    emptySetPolicy: report.emptySetPolicy,
    caseMetrics,
    evaluation: report,
  };
}
const USAGE = `用法：
  node tools/structure-collection.mjs template
  node tools/structure-collection.mjs inspect --dataset <dev.json>
  node tools/structure-collection.mjs predict --dataset <dev.json> --object <id> --model <model.json> --model-sha <sha256> [--review <review.json> --candidate <id>]
  node tools/structure-collection.mjs score --dataset <dev.json> --cases <cases.json> [--fixture] [--expected-model-sha <sha256>]

只读：不读照片、不写模型/清单，不碰留出和账本；predict 只产出预测 cases，truth 留空。
带 _binding/provenance、任一生成来源（structure-collection-model-replay / structure-collection-review-candidate）或显式 --expected-model-sha 的输入必须逐 case 严格校验绑定；无绑定的手填 external case 保持原流程。`;

function parse(argv) {
  const [command, ...rest] = argv;
  const options = { command: command || 'help', dataset: null, objectId: null, model: null, modelSha: null, review: null, candidate: null, cases: null, fixture: false, expectedModelSha: null, unknown: [], duplicate: [] };
  const seen = new Set();
  const flagValue = new Set(['--dataset', '--object', '--model', '--model-sha', '--review', '--candidate', '--cases', '--expected-model-sha']);
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (flagValue.has(arg)) {
      if (seen.has(arg)) options.duplicate.push(arg);
      seen.add(arg);
      const value = rest[++i];
      if (value === undefined || value === '' || value.startsWith('--')) {
        options.unknown.push(arg);
        continue;
      }
      if (arg === '--dataset') options.dataset = value;
      else if (arg === '--object') options.objectId = value;
      else if (arg === '--model') options.model = value;
      else if (arg === '--model-sha') options.modelSha = value.toLowerCase();
      else if (arg === '--review') options.review = value;
      else if (arg === '--candidate') options.candidate = value;
      else if (arg === '--cases') options.cases = value;
      else if (arg === '--expected-model-sha') options.expectedModelSha = value.toLowerCase();
    } else if (arg === '--fixture') {
      if (seen.has(arg)) options.duplicate.push(arg);
      seen.add(arg);
      options.fixture = true;
    } else {
      options.unknown.push(arg);
    }
  }
  return options;
}

const FLAGS_BY_KEY = Object.freeze({
  dataset: '--dataset', objectId: '--object', model: '--model', modelSha: '--model-sha',
  review: '--review', candidate: '--candidate', cases: '--cases',
  fixture: '--fixture', expectedModelSha: '--expected-model-sha',
});

function rejectDisallowed(options, allowedKeys) {
  const bad = Object.entries(FLAGS_BY_KEY)
    .filter(([key, flag]) => !allowedKeys.includes(key) && (key === 'fixture' ? options.fixture === true : options[key] !== null))
    .map(([, flag]) => flag);
  return bad.length ? usageError(`${options.command} 不接受参数：${bad.join(' ')}`) : null;
}

function usageError(msg) {
  console.error(`${msg}\n${USAGE}`);
  return 2;
}

function output(value) {
  console.log(JSON.stringify(value, null, 2));
  return value.ok === false ? 2 : 0;
}

function main() {
  const options = parse(process.argv.slice(2));
  if (options.command === 'help' || options.command === '--help') {
    console.log(USAGE);
    return 0;
  }
  if (options.unknown.length || options.duplicate.length) {
    return usageError(`未知或重复参数：${[...options.unknown, ...options.duplicate].join(' ')}`);
  }
  if (options.command === 'template') {
    const rejected = rejectDisallowed(options, []);
    if (rejected !== null) return rejected;
    console.log(JSON.stringify(collectionTemplate(), null, 2));
    return 0;
  }
  if (options.command === 'inspect') {
    const rejected = rejectDisallowed(options, ['dataset']);
    if (rejected !== null) return rejected;
    if (!options.dataset) return usageError('inspect 需要 --dataset');
    try {
      return output(inspectCollection({ manifest: readJson(options.dataset) }));
    } catch {
      return output({ schema: INSPECT_SCHEMA, ok: false, errors: [issue('input-unreadable', '输入 JSON 无法读取或解析（不回显本地路径）')], objects: [] });
    }
  }
  if (options.command === 'predict') {
    const rejected = rejectDisallowed(options, ['dataset', 'objectId', 'model', 'modelSha', 'review', 'candidate']);
    if (rejected !== null) return rejected;
    if (!options.dataset || !options.objectId || !options.model || !options.modelSha) {
      return usageError('predict 需要 --dataset --object --model --model-sha');
    }
    try {
      // 只读取显式给出的模型/报告字节并校验 SHA；review 的解析与哈希必须来自同一份字节。
      const modelBuffer = fs.readFileSync(path.resolve(process.cwd(), options.model));
      const actualSha = sha256(modelBuffer);
      const manifest = readJson(options.dataset);
      const model = JSON.parse(modelBuffer.toString('utf8'));
      const reviewBuffer = options.review ? fs.readFileSync(path.resolve(process.cwd(), options.review)) : null;
      const review = reviewBuffer ? JSON.parse(reviewBuffer.toString('utf8')) : null;
      const computed = buildPredictionCases({
        manifest,
        objectId: options.objectId,
        model,
        modelSha256: actualSha,
        review,
        reviewSha256: reviewBuffer ? sha256(reviewBuffer) : null,
        candidateId: options.candidate,
        catalog: loadCatalogRef(),
      });
      if (computed.ok && options.modelSha !== actualSha) {
        return output({ schema: CASES_SCHEMA, ok: false, errors: [issue('model-sha-mismatch', '声明的 --model-sha 与模型字节 SHA-256 不一致')], cases: [] });
      }
      return output(computed);
    } catch {
      return output({ schema: CASES_SCHEMA, ok: false, errors: [issue('input-unreadable', '输入 JSON 无法读取或解析（不回显本地路径）')], cases: [] });
    }
  }
  if (options.command === 'score') {
    const rejected = rejectDisallowed(options, ['dataset', 'cases', 'fixture', 'expectedModelSha']);
    if (rejected !== null) return rejected;
    if (!options.dataset || !options.cases) return usageError('score 需要 --dataset --cases');
    try {
      const manifest = readJson(options.dataset);
      const cases = readJson(options.cases);
      return output(scoreCollection({ manifest, cases, fixtureMode: options.fixture, expectedModelSha: options.expectedModelSha }));
    } catch {
      return output({ schema: SCORE_SCHEMA, ok: false, errors: [issue('input-unreadable', '输入 JSON 无法读取或解析（不回显本地路径）')], cases: [] });
    }
  }
  return usageError(`未知命令：${options.command}`);
}

function loadCatalogRef() {
  return loadDefaultCatalog();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
