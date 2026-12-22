#!/usr/bin/env node
/**
 * Phase 45D：独立实物采集就绪度与离线件级评测。
 *
 * 只读 CLI / 纯函数：不改清单、不写真值、不读照片、不访问留出账本、不联网。
 * 件号/颜色多重集指标直接复用 tools/eval-gt.mjs 的 evaluateAgainstGroundTruth，
 * 本文件只增加「缺件/多件/重复件配对/证据分层/来源防泄漏」的结构诊断。
 *
 * 用法：
 *   node tools/eval-structure-parts.mjs --dataset <dataset.json> --cases <cases.json> [--fixture]
 *   node tools/eval-structure-parts.mjs --template
 *
 * 退出码：0 = 输入合法且已产出报告；2 = 输入无效或被诚实规则拒绝。
 * --fixture 只允许 constructed-fixture 做协议回归；报告标 realEvidence=false，
 * 分数永远不能被当作独立实物证据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { DATASET_SCHEMA, TRUTH_LEVELS, detectGroupLeakage, objectSplitOf, validateDataset } from '../src/core/optimize/dataset.js';
import { buildEvidenceReport } from '../src/core/optimize/dataset-evidence.js';
import { evaluateAgainstGroundTruth, loadDefaultCatalog } from './eval-gt.mjs';

const CASES_SCHEMA = 'brickkit-structure-parts-cases/1';
const REPORT_SCHEMA = 'brickkit-structure-parts-report/1';
const FIXTURE_TRUTH_SOURCE = 'protocol-fixture-manual-labels';
const MAX_COUNT_PER_ITEM = 1000;
const MAX_ITEMS_PER_CASE = 500;
const MAX_INSTANCES_PER_CASE = 1000;

/**
 * 位姿是独立的人工验证通道，不能由 part-bom 清点或 poseVerified 布尔值升级。
 * 只用显式正向来源；任何模型推导/重建/渲染语义都拒绝。
 */
const POSE_EVIDENCE_SOURCES = Object.freeze([
  'manual-pose-from-physical-object',
  'physical-pose-measurement',
  'manual-build-verified-pose',
  'disassembly-pose-check',
  '实物逐件位姿实测',
  '拆解逐件位姿核对',
  '人工拼搭位姿验证',
]);
const MODEL_DERIVED_POSE_RE = /(?:synthetic|render(?:ed|ing)?|reconstruct(?:ed|ion)?|from[-_]?model|model[-_]?derived|derived[-_]?from|合成|渲染|重建|反推|模型推导|据模型|从模型)/i;

const EMPTY_SET_POLICY = Object.freeze({
  bothEmpty: 'truth=0 且 prediction=0：TP=FP=FN=0，precision=recall=F1=1（沿用 eval-gt 的空集口径）',
  truthEmptyOnly: 'truth=0 且 prediction>0：TP=0，FP=prediction，FN=0，precision=recall=F1=0',
  predictionEmptyOnly: 'prediction=0 且 truth>0：TP=0，FP=0，FN=truth，precision=recall=F1=0',
  denominator: 'precision 分母=prediction 实例数；recall 分母=truth 实例数；配对按件号多重集逐一消费，重复件不可复用。',
});

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);
const isInteger = (value) => isFiniteNumber(value) && Number.isInteger(value);
const isPlaceholder = (value) => typeof value === 'string' && /^<.*>$/.test(value.trim());
const rankOf = (level) => TRUTH_LEVELS.indexOf(level);
const canonicalSource = (value) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');
const sameSource = (a, b) => Boolean(canonicalSource(a)) && canonicalSource(a) === canonicalSource(b);

function pushError(target, code, msg, extra = {}) {
  target.push({ code, msg, ...extra });
}

const isValidAnnotator = (value) => isNonEmptyString(value) && !isPlaceholder(value);
const isValidAnnotatedAt = (value) => {
  if (typeof value !== 'string') return false;
  const matched = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!matched) return false;
  const [, year, month, day] = matched;
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  const parsed = new Date(Date.UTC(y, m - 1, d));
  return parsed.getUTCFullYear() === y && parsed.getUTCMonth() === m - 1 && parsed.getUTCDate() === d;
};

function declaredMeta(object, field) {
  const value = object?.truth?.[field] ?? object?.[field];
  return value === undefined ? null : value;
}

function checkAnnotationMetadata(rawCase, object, errors, cp, caseIndex, fixtureMode) {
  const truth = rawCase?.truth;
  if (!isPlainObject(truth)) return;
  for (const field of ['annotator', 'annotatedAt']) {
    const declared = declaredMeta(object, field);
    const sidecar = truth[field];
    const valid = field === 'annotator' ? isValidAnnotator : isValidAnnotatedAt;
    if (declared !== null) {
      if (!valid(declared) || !valid(sidecar)) {
        pushError(errors, 'annotation-metadata-invalid', `${cp}.truth.${field} 的格式无效：清单声明与 sidecar 都必须填写非占位标注人或真实 YYYY-MM-DD 日期`, { caseIndex, field });
      }
      if (declared !== sidecar) {
        pushError(errors, 'annotation-metadata-conflict', `${cp}.truth.${field} 与清单登记值冲突；不能 sidecar 私自改写`, { caseIndex, field });
      }
      continue;
    }
    if (!fixtureMode && !valid(sidecar)) {
      pushError(errors, field === 'annotator' ? 'annotator-missing' : 'annotated-at-invalid', `${cp}.truth.${field} 必须是${field === 'annotator' ? '真实标注人标识，不能用占位符' : '真实 YYYY-MM-DD 日期'}`, { caseIndex });
    }
  }
}

/** 位姿评分闸门：physical-build + 独立人工位姿证据 + 逐件位姿，缺一不可。 */
function validatePoseEvidence(rawCase, object, level, errors, cp, caseIndex, fixtureMode) {
  const truth = rawCase?.truth;
  if (truth?.poseVerified !== true) return null;
  if (level !== 'physical-build') {
    pushError(errors, 'pose-level-insufficient', `${cp}.truth.poseVerified=true 但 truth.level=${String(level)}；只有 physical-build 才能评位姿`, { caseIndex });
    return null;
  }
  const declaredVerified = declaredMeta(object, 'poseVerified');
  if (declaredVerified !== null && declaredVerified !== truth.poseVerified) {
    pushError(errors, 'pose-declaration-conflict', `${cp}.truth.poseVerified 与清单登记值冲突`, { caseIndex });
  }

  const evidence = truth.poseEvidence;
  if (!isPlainObject(evidence)) {
    pushError(errors, 'pose-evidence-missing', `${cp}.truth.poseEvidence 必须给出独立人工位姿证据，不能只写 poseVerified=true`, { caseIndex });
    return null;
  }
  if (evidence.verified !== true) {
    pushError(errors, 'pose-evidence-unverified', `${cp}.truth.poseEvidence.verified 必须严格为 true`, { caseIndex });
  }
  const source = evidence.source;
  if (isPlaceholder(source) || !isNonEmptyString(source)) {
    pushError(errors, 'pose-evidence-source-invalid', `${cp}.truth.poseEvidence.source 必须是显式实物验证来源`, { caseIndex });
  } else if (MODEL_DERIVED_POSE_RE.test(source)) {
    pushError(errors, 'pose-evidence-model-derived', `${cp}.truth.poseEvidence.source 含模型推导/重建/渲染语义，不能当实物位姿真值`, { caseIndex });
  } else if (fixtureMode) {
    if (source !== FIXTURE_TRUTH_SOURCE) {
      pushError(errors, 'pose-evidence-source-invalid', `${cp} 在 --fixture 模式下 poseEvidence.source 必须固定为 ${FIXTURE_TRUTH_SOURCE}`, { caseIndex });
    }
  } else if (!POSE_EVIDENCE_SOURCES.includes(source)) {
    pushError(errors, 'pose-evidence-source-not-independent', `${cp}.truth.poseEvidence.source 不在人工实物位姿证据白名单内`, { caseIndex });
  }
  if (!isValidAnnotator(evidence.annotator)) {
    pushError(errors, 'pose-annotator-missing', `${cp}.truth.poseEvidence.annotator 必填且不能是占位符`, { caseIndex });
  } else if (isNonEmptyString(truth.annotator) && evidence.annotator !== truth.annotator) {
    pushError(errors, 'pose-annotation-metadata-conflict', `${cp}.truth.poseEvidence.annotator 与 truth.annotator 冲突`, { caseIndex });
  }
  if (!isValidAnnotatedAt(evidence.annotatedAt)) {
    pushError(errors, 'pose-annotated-at-invalid', `${cp}.truth.poseEvidence.annotatedAt 必须是 YYYY-MM-DD`, { caseIndex });
  } else if (isValidAnnotatedAt(truth.annotatedAt) && evidence.annotatedAt !== truth.annotatedAt) {
    pushError(errors, 'pose-annotation-metadata-conflict', `${cp}.truth.poseEvidence.annotatedAt 与 truth.annotatedAt 冲突`, { caseIndex });
  }
  const declaredEvidence = object?.truth?.poseEvidence;
  if (isPlainObject(declaredEvidence)) {
    for (const field of ['source', 'annotator', 'annotatedAt', 'verified']) {
      if (declaredEvidence[field] !== undefined && declaredEvidence[field] !== evidence[field]) {
        pushError(errors, 'pose-evidence-conflict', `${cp}.truth.poseEvidence.${field} 与清单登记值冲突`, { caseIndex, field });
      }
    }
  }
  return {
    source,
    annotator: evidence.annotator,
    annotatedAt: evidence.annotatedAt,
    verified: evidence.verified === true,
  };
}

function estimateInstances(rawItems) {
  if (!Array.isArray(rawItems)) return 0;
  return rawItems.reduce((sum, item) => {
    if (!isPlainObject(item)) return sum + 1;
    const count = item.count;
    return sum + (isInteger(count) && count > 0 ? count : 1);
  }, 0);
}

function keyOf(partNo, color, withColor) {
  return withColor ? `${partNo}\u0000${color}` : String(partNo);
}

function keyLabel(key, withColor) {
  if (!withColor) return { partNo: key };
  const [partNo, color] = key.split('\u0000');
  return { partNo, color: Number(color) };
}

/** 把 BOM 条目展开成独立实例；count 只用于重复计数，不能让同一实例配对两次。 */
function expandItems(rawItems, prefix, errors, catalog) {
  if (!Array.isArray(rawItems)) {
    pushError(errors, 'items-not-array', `${prefix} 必须是数组`);
    return { items: [], completeColor: false, completePose: false };
  }
  if (rawItems.length > MAX_ITEMS_PER_CASE) {
    pushError(errors, 'items-too-many', `${prefix} 超过 ${MAX_ITEMS_PER_CASE} 条（收到 ${rawItems.length}）`);
    return { items: [], completeColor: false, completePose: false };
  }

  const items = [];
  const ids = new Set();
  let completeColor = true;
  let completePose = true;

  rawItems.forEach((raw, index) => {
    const p = `${prefix}[${index}]`;
    if (!isPlainObject(raw)) {
      pushError(errors, 'item-invalid', `${p} 必须是对象`);
      completeColor = false;
      return;
    }
    const { partNo, count = 1, color, pose, instanceId } = raw;
    if (!isNonEmptyString(partNo)) {
      pushError(errors, 'part-no-invalid', `${p}.partNo 必须是非空字符串`);
      completeColor = false;
      return;
    }
    if (!Object.prototype.hasOwnProperty.call(catalog.parts, partNo)) {
      pushError(errors, 'part-no-unknown', `${p}.partNo 不在当前目录中：${partNo}`);
      completeColor = false;
      return;
    }
    if (!isInteger(count) || count < 1 || count > MAX_COUNT_PER_ITEM) {
      pushError(errors, 'count-invalid', `${p}.count 必须是 1..${MAX_COUNT_PER_ITEM} 的整数（收到 ${String(count)}）`);
      completeColor = false;
      return;
    }
    if (color !== undefined && color !== null
        && (!isInteger(color) || !Object.prototype.hasOwnProperty.call(catalog.colors, String(color)))) {
      pushError(errors, 'color-invalid', `${p}.color 必须是色表中存在的整数 LDraw 色号（收到 ${String(color)}）`);
      completeColor = false;
      return;
    }
    if (color === undefined || color === null) completeColor = false;

    if (instanceId !== undefined && (!isNonEmptyString(instanceId) || count !== 1)) {
      pushError(errors, 'instance-id-invalid', `${p}.instanceId 只能是 count=1 的非空字符串；重复件必须用 count 展开`);
      return;
    }
    if (pose !== undefined) {
      if (count !== 1) {
        pushError(errors, 'pose-with-count-invalid', `${p} 同时给了 pose 与 count>1：请逐件列出不同位姿`);
        return;
      }
      if (!validPose(pose)) {
        pushError(errors, 'pose-invalid', `${p}.pose 必须是 {at:[x,层,z],rot,up,snot?} 且字段取值合法`);
        completePose = false;
        return;
      }
    } else {
      completePose = false;
    }

    for (let n = 0; n < count; n += 1) {
      const id = instanceId || `${prefix}[${index}]#${n}`;
      if (ids.has(id)) {
        pushError(errors, 'instance-id-duplicate', `${prefix} 中实例 id 重复：${id}`);
        continue;
      }
      ids.add(id);
      items.push({
        id,
        partNo,
        color: color === undefined || color === null ? null : color,
        pose: pose ? clonePose(pose) : null,
      });
    }
  });

  return { items, completeColor, completePose };
}

function validPose(pose) {
  if (!isPlainObject(pose)) return false;
  if (!Array.isArray(pose.at) || pose.at.length !== 3 || !pose.at.every(isFiniteNumber)) return false;
  if (!isFiniteNumber(pose.rot)) return false;
  if (!['+y', '-y', '+z', '-z', '+x', '-x'].includes(pose.up)) return false;
  if (pose.snot !== undefined && !isInteger(pose.snot)) return false;
  return true;
}

function clonePose(pose) {
  return {
    at: [...pose.at],
    rot: pose.rot,
    up: pose.up,
    ...(pose.snot === undefined ? {} : { snot: pose.snot }),
  };
}

function modelOf(items, idPrefix) {
  return {
    parts: items.map((item, index) => ({
      id: `${idPrefix}-${index}`,
      part: item.partNo,
      color: item.color,
      at: item.pose ? item.pose.at : [0, 0, 0],
      rot: item.pose ? item.pose.rot : 0,
      up: item.pose ? item.pose.up : '+y',
      ...(item.pose && item.pose.snot !== undefined ? { snot: item.pose.snot } : {}),
    })),
  };
}

function countsBy(items, withColor) {
  const counts = new Map();
  for (const item of items) {
    const key = keyOf(item.partNo, item.color, withColor);
    const bucket = counts.get(key) || { count: 0, ids: [] };
    bucket.count += 1;
    bucket.ids.push(item.id);
    counts.set(key, bucket);
  }
  return counts;
}

/** 诊断用多重集配对：每个 truth / prediction 实例最多消费一次；指标值仍取自 eval-gt。 */
function pairDiagnostics(predItems, truthItems, withColor) {
  const pred = countsBy(predItems, withColor);
  const gt = countsBy(truthItems, withColor);
  const matched = [];
  const missing = [];
  const extra = [];
  const duplicateKeys = [];
  const usedPred = new Set();
  const usedTruth = new Set();

  for (const key of new Set([...gt.keys(), ...pred.keys()])) {
    const g = gt.get(key) || { count: 0, ids: [] };
    const p = pred.get(key) || { count: 0, ids: [] };
    const paired = Math.min(g.count, p.count);
    for (let i = 0; i < paired; i += 1) {
      matched.push({ ...keyLabel(key, withColor), predId: p.ids[i], truthId: g.ids[i] });
      usedPred.add(p.ids[i]);
      usedTruth.add(g.ids[i]);
    }
    for (let i = paired; i < g.count; i += 1) missing.push({ ...keyLabel(key, withColor), truthId: g.ids[i] });
    for (let i = paired; i < p.count; i += 1) extra.push({ ...keyLabel(key, withColor), predId: p.ids[i] });
    if (g.count > 1 || p.count > 1) {
      duplicateKeys.push({ ...keyLabel(key, withColor), truthCount: g.count, predCount: p.count, paired });
    }
  }

  return {
    matched,
    missing,
    extra,
    integrity: {
      matchedInstances: matched.length,
      uniquePredIds: usedPred.size,
      uniqueTruthIds: usedTruth.size,
      noDuplicatePairing: usedPred.size === matched.length && usedTruth.size === matched.length,
      duplicateKeys,
    },
  };
}

function summarizeKeys(entries, withColor) {
  const buckets = new Map();
  for (const entry of entries) {
    const key = keyOf(entry.partNo, entry.color, withColor);
    buckets.set(key, (buckets.get(key) || 0) + 1);
  }
  return [...buckets.entries()]
    .map(([key, count]) => ({ ...keyLabel(key, withColor), count }))
    .sort((a, b) => a.partNo.localeCompare(b.partNo) || String(a.color ?? '').localeCompare(String(b.color ?? '')));
}

/** 结构错误诊断：候选替换只做提示，不改变多重集 TP/FP/FN。 */
function structureDiagnostics(strictPairs, partNoPairs, colorScoreable) {
  const missing = summarizeKeys(strictPairs.missing, colorScoreable);
  const extra = summarizeKeys(strictPairs.extra, colorScoreable);
  const missingByPartNo = summarizeKeys(partNoPairs.missing, false);
  const extraByPartNo = summarizeKeys(partNoPairs.extra, false);
  const missingCount = missing.reduce((sum, item) => sum + item.count, 0);
  const extraCount = extra.reduce((sum, item) => sum + item.count, 0);
  const colorOnlyMismatch = [];
  const substitutionCandidates = [];

  // 同件号错色先按 count 逐实例消费，避免一个 count>1 的键只 shift 一次。
  const missingByPart = new Map();
  const extraByPart = new Map();
  for (const item of missing) {
    if (item.color === undefined) continue;
    const list = missingByPart.get(item.partNo) || [];
    list.push({ color: item.color, remaining: item.count });
    missingByPart.set(item.partNo, list);
  }
  for (const item of extra) {
    if (item.color === undefined) continue;
    const list = extraByPart.get(item.partNo) || [];
    list.push({ color: item.color, remaining: item.count });
    extraByPart.set(item.partNo, list);
  }
  for (const partNo of new Set([...missingByPart.keys(), ...extraByPart.keys()])) {
    const mList = missingByPart.get(partNo) || [];
    const eList = extraByPart.get(partNo) || [];
    for (const m of mList) {
      for (const e of eList) {
        if (m.remaining <= 0 || e.remaining <= 0) continue;
        const count = Math.min(m.remaining, e.remaining);
        colorOnlyMismatch.push({
          partNo, truthColor: m.color, predColor: e.color, count,
          diagnosticOnly: true,
        });
        m.remaining -= count;
        e.remaining -= count;
      }
    }
  }

  const leftMissing = [];
  const leftExtra = [];
  if (colorScoreable) {
    for (const [partNo, list] of missingByPart) {
      for (const item of list) if (item.remaining > 0) leftMissing.push({ partNo, color: item.color, count: item.remaining });
    }
    for (const [partNo, list] of extraByPart) {
      for (const item of list) if (item.remaining > 0) leftExtra.push({ partNo, color: item.color, count: item.remaining });
    }
  } else {
    // 无色 BOM 也要保留缺件一侧：用件号级 leftover 做替换候选，不把 color 当真值。
    for (const item of missingByPartNo) leftMissing.push({ partNo: item.partNo, color: null, count: item.count });
    for (const item of extraByPartNo) leftExtra.push({ partNo: item.partNo, color: null, count: item.count });
  }
  leftMissing.sort((a, b) => a.partNo.localeCompare(b.partNo) || String(a.color ?? '').localeCompare(String(b.color ?? '')));
  leftExtra.sort((a, b) => a.partNo.localeCompare(b.partNo) || String(a.color ?? '').localeCompare(String(b.color ?? '')));

  // 跨件号替换候选只按守恒后的 leftover 计数对齐；不是身份确认，也不改 TP/FP/FN。
  for (const m of leftMissing) {
    for (const e of leftExtra) {
      if (m.count <= 0 || e.count <= 0 || m.partNo === e.partNo) continue;
      const count = Math.min(m.count, e.count);
      substitutionCandidates.push({
        missingPartNo: m.partNo, missingColor: m.color,
        extraPartNo: e.partNo, extraColor: e.color,
        missingCount: count, extraCount: count, pairedCount: count,
        diagnosticOnly: true,
      });
      m.count -= count;
      e.count -= count;
    }
  }
  for (const m of leftMissing) {
    if (m.count > 0) substitutionCandidates.push({
      missingPartNo: m.partNo, missingColor: m.color, extraPartNo: null, extraColor: null,
      missingCount: m.count, extraCount: 0, pairedCount: 0, diagnosticOnly: true,
    });
  }
  for (const e of leftExtra) {
    if (e.count > 0) substitutionCandidates.push({
      missingPartNo: null, missingColor: null, extraPartNo: e.partNo, extraColor: e.color,
      missingCount: 0, extraCount: e.count, pairedCount: 0, diagnosticOnly: true,
    });
  }

  const accountedMissing = colorOnlyMismatch.reduce((sum, item) => sum + item.count, 0)
    + substitutionCandidates.reduce((sum, item) => sum + item.missingCount, 0);
  const accountedExtra = colorOnlyMismatch.reduce((sum, item) => sum + item.count, 0)
    + substitutionCandidates.reduce((sum, item) => sum + item.extraCount, 0);

  return {
    missingCount,
    extraCount,
    missingByKey: missing,
    extraByKey: extra,
    missingByPartNo,
    extraByPartNo,
    colorOnlyMismatch,
    substitutionCandidates,
    diagnosticPairing: {
      policy: '同件号错色先按实例数守恒配对，剩余实例才进入跨件号替换候选；所有候选 diagnosticOnly，不代表确认身份。',
      conservation: {
        missingCount, accountedMissing, extraCount, accountedExtra,
        conserved: accountedMissing === missingCount && accountedExtra === extraCount,
      },
    },
    duplicatePairing: {
      strict: strictPairs.integrity,
      partNo: partNoPairs.integrity,
    },
    note: '诊断候选只用于定位缺件/多件/错色/替换，不改变 TP/FP/FN；不得写成已确认身份。',
  };
}

function checkMetricDiagnostics(metrics, pairs, errors, caseIndex) {
  const checks = [
    ['partNo', metrics.partNo, pairs.partNo],
    ['partNoColor', metrics.partNoColor, pairs.strict],
  ];
  for (const [label, metric, diagnostics] of checks) {
    if (!metric) continue;
    const tp = diagnostics.matched.length;
    const fp = diagnostics.extra.length;
    const fn = diagnostics.missing.length;
    if (metric.tp !== tp || metric.fp !== fp || metric.fn !== fn) {
      pushError(errors, 'metric-diagnostic-mismatch', `${label} 的 eval-gt 指标与逐实例配对不一致，已拒绝输出`, { caseIndex, channel: label });
    }
  }
}

function cloneMetrics(metric) {
  if (!metric) return null;
  const { predCount, gtCount, tp, fp, fn, precision, recall, f1 } = metric;
  return { predCount, gtCount, tp, fp, fn, precision, recall, f1 };
}

function scoreCase(rawCase, caseIndex, context) {
  const { catalog, manifestById, evidenceById, fixtureMode } = context;
  const errors = [];
  const warnings = [];
  const unscoreable = [];
  const cp = `cases[${caseIndex}]`;

  if (!isPlainObject(rawCase)) {
    pushError(errors, 'case-invalid', `${cp} 必须是对象`, { caseIndex });
    return { objectId: null, scope: null, ok: false, errors, warnings: [] };
  }
  const objectId = rawCase.objectId;
  const scope = rawCase.scope === undefined ? 'whole' : rawCase.scope;
  if (!isNonEmptyString(objectId)) {
    pushError(errors, 'object-id-missing', `${cp}.objectId 必须是非空字符串`, { caseIndex });
  }
  if (!isNonEmptyString(scope)) {
    pushError(errors, 'scope-invalid', `${cp}.scope 必须是非空字符串`, { caseIndex });
  }

  const object = objectId && manifestById.get(objectId);
  const evidence = objectId && evidenceById.get(objectId);
  if (!object) {
    pushError(errors, 'object-not-in-dataset', `${cp}.objectId 必须在 dev 清单中登记`, { caseIndex });
  } else if (objectSplitOf(object) === 'holdout') {
    pushError(errors, 'holdout-not-allowed', `${cp}.objectId 属于 holdout，本工具只读 dev 证据，不触碰留出与账本`, { caseIndex });
  } else if (!evidence) {
    pushError(errors, 'dev-evidence-missing', `${cp}.objectId 没有 dev 证据记录`, { caseIndex });
  }

  const truth = rawCase.truth;
  const prediction = rawCase.prediction;
  if (!isPlainObject(truth)) {
    pushError(errors, 'truth-invalid', `${cp}.truth 必须是对象`, { caseIndex });
  }
  if (!isPlainObject(prediction)) {
    pushError(errors, 'prediction-invalid', `${cp}.prediction 必须是对象`, { caseIndex });
  }

  let realEvidence = false;
  let evidenceClass = null;
  if (object && evidence) {
    evidenceClass = evidence.evidenceClass;
    if (fixtureMode) {
      if (object.sourceType !== 'constructed-fixture') {
        pushError(errors, 'fixture-source-required', `${cp} 在 --fixture 模式下，清单 sourceType 必须是 constructed-fixture`, { caseIndex });
      }
    } else {
      if (evidenceClass !== 'independent-evidence') {
        pushError(errors, 'independent-evidence-missing', `${cp}.objectId 不是独立实物证据：truth.level/source 或来源类型不满足，不能报件级分`, { caseIndex });
      }
      if (object.truth?.level !== truth?.level) {
        pushError(errors, 'truth-level-mismatch', `${cp}.truth.level 必须与清单对象登记值逐字一致`, { caseIndex });
      }
      if (truth?.source !== object.truth?.source) {
        pushError(errors, 'truth-source-mismatch', `${cp}.truth.source 必须与清单登记来源逐字一致，不能 sidecar 私自升级`, { caseIndex });
      }
      realEvidence = true;
    }
  }
  if (fixtureMode && truth?.source !== FIXTURE_TRUTH_SOURCE) {
    pushError(errors, 'fixture-truth-source-invalid', `${cp} 在 --fixture 模式下 truth.source 必须固定为 ${FIXTURE_TRUTH_SOURCE}`, { caseIndex });
  }
  checkAnnotationMetadata(rawCase, object, errors, cp, caseIndex, fixtureMode);
  if (!isNonEmptyString(prediction?.source)) {
    pushError(errors, 'prediction-source-missing', `${cp}.prediction.source 必填：候选来源不能缺省或空白`, { caseIndex });
  } else if (isPlaceholder(prediction.source)) {
    pushError(errors, 'prediction-source-placeholder', `${cp}.prediction.source 不能是占位符`, { caseIndex });
  } else if (sameSource(prediction.source, truth?.source)) {
    pushError(errors, 'same-source-leak-suspected', `${cp}.prediction.source 不能与 truth.source 相同（含首尾空白差异）`, { caseIndex });
  }
  if (prediction?.derivedFromTruth !== undefined && prediction.derivedFromTruth !== false) {
    pushError(errors, 'prediction-derived-flag-invalid', `${cp}.prediction.derivedFromTruth 只能省略或严格为 false；畸形值一律拒绝`, { caseIndex });
  }

  const level = truth?.level;
  if (!TRUTH_LEVELS.includes(level)) {
    pushError(errors, 'truth-level-invalid', `${cp}.truth.level 必须是 ${TRUTH_LEVELS.join(' / ')} 之一`, { caseIndex });
  } else if (rankOf(level) < rankOf('part-bom')) {
    pushError(errors, 'truth-per-part-missing', `${cp}.truth.level=${level} 没有逐件真值；外观或未清点样本不得报件级分`, { caseIndex });
  }

  const poseEvidence = validatePoseEvidence(rawCase, object, level, errors, cp, caseIndex, fixtureMode);

  const estimatedInstances = estimateInstances(truth?.items) + estimateInstances(prediction?.items);
  if (estimatedInstances > MAX_INSTANCES_PER_CASE) {
    pushError(errors, 'instances-per-case-too-many', `${cp} 真值+预测共 ${estimatedInstances} 个实例，超过 ${MAX_INSTANCES_PER_CASE}；展开前拒绝，避免构造巨大对象`, { caseIndex });
    return { objectId, scope, ok: false, errors, warnings: [] };
  }

  const truthExpanded = expandItems(truth?.items, `${cp}.truth.items`, errors, catalog);
  const predExpanded = expandItems(prediction?.items, `${cp}.prediction.items`, errors, catalog);
  if (truthExpanded.items.length === 0 && !fixtureMode) {
    pushError(errors, 'truth-items-empty', `${cp}.truth.items 为空：真实评测分母不能为空`, { caseIndex });
  }
  if (truthExpanded.items.length === 0 && fixtureMode) {
    warnings.push({ code: 'truth-items-empty-fixture', msg: `${cp} 使用空真值协议夹具；空集结论不能外推到实物`, caseIndex });
  }

  const colorTruth = truthExpanded.completeColor;
  const colorScoreable = Boolean(colorTruth) && rankOf(level) >= rankOf('part-bom');
  if (!colorTruth) {
    unscoreable.push({ code: 'color-truth-missing', reason: '真值未逐件给出全部颜色；只报件号，不报颜色分' });
  }
  if (colorTruth && !predExpanded.completeColor && predExpanded.items.length > 0) {
    pushError(errors, 'prediction-color-missing', `${cp} 真值有完整颜色，但预测缺色；不能把缺色当作"颜色不可评分"`, { caseIndex });
  }
  if (!colorTruth && predExpanded.items.some((item) => item.color !== null)) {
    warnings.push({ code: 'prediction-color-unscoreable', msg: `${cp} 预测颜色存在但真值无颜色，颜色字段不参与评分`, caseIndex });
  }

  const poseDeclared = truth?.poseVerified === true && Boolean(poseEvidence);
  let poseScoreable = false;
  if (poseDeclared) {
    if (!truthExpanded.completePose) {
      pushError(errors, 'truth-pose-missing', `${cp} poseVerified=true 但真值未逐件给出完整位姿`, { caseIndex });
    }
    if (predExpanded.items.length > 0 && !predExpanded.completePose) {
      pushError(errors, 'prediction-pose-missing', `${cp} poseVerified=true 但预测未逐件给出完整位姿`, { caseIndex });
    }
    poseScoreable = truthExpanded.completePose && (predExpanded.items.length === 0 || predExpanded.completePose);
  } else {
    unscoreable.push({
      code: truth?.poseVerified === true ? 'pose-evidence-insufficient' : 'pose-truth-not-declared',
      reason: truth?.poseVerified === true
        ? '虽然 poseVerified=true，但缺 physical-build 等级或独立人工位姿证据；位姿不参与评分'
        : '未声明 poseVerified=true；位姿不参与评分',
    });
    if (truthExpanded.items.some((item) => item.pose) || predExpanded.items.some((item) => item.pose)) {
      warnings.push({ code: 'pose-fields-ignored', msg: `${cp} 存在 pose 字段但 poseVerified 未声明，字段已忽略`, caseIndex });
    }
  }
  if (rankOf(level) < rankOf('connection-graph')) {
    unscoreable.push({ code: 'connection-truth-missing', reason: '本离线件级工具不评连接图；需要 connection-graph 及以上真值时请用 eval-gt' });
  }

  if (errors.length > 0) {
    return { objectId, scope, ok: false, errors, warnings: [] };
  }

  try {
    const predModel = modelOf(predExpanded.items, 'pred');
    const truthModel = modelOf(truthExpanded.items, 'gt');
    const emptyCatalog = { parts: {}, colors: {} };
    const identity = evaluateAgainstGroundTruth(predModel, truthModel, emptyCatalog);
    const partNoMetric = cloneMetrics(identity.partIdentity.partOnly);
    const colorMetric = colorScoreable ? cloneMetrics(identity.partIdentity.strict) : null;

    const partNoPairs = pairDiagnostics(predExpanded.items, truthExpanded.items, false);
    const strictPairs = colorScoreable
      ? pairDiagnostics(predExpanded.items, truthExpanded.items, true)
      : partNoPairs;
    checkMetricDiagnostics({ partNo: partNoMetric, partNoColor: colorMetric }, { partNo: partNoPairs, strict: strictPairs }, errors, caseIndex);
    if (errors.length > 0) return { objectId, scope, ok: false, errors, warnings: [] };

    const diagnostics = structureDiagnostics(strictPairs, partNoPairs, colorScoreable);
    if (diagnostics.diagnosticPairing.conservation.conserved !== true) {
      pushError(errors, 'diagnostic-conservation-failed', '结构诊断实例数不守恒，已拒绝输出', { caseIndex });
      return { objectId, scope, ok: false, errors, warnings: [] };
    }

    let poseMetric = null;
    if (poseScoreable) {
      const poseReport = evaluateAgainstGroundTruth(predModel, truthModel, catalog);
      const { predToGtId: _ignored, ...posePublic } = poseReport.poseAlignment;
      poseMetric = {
        source: 'tools/eval-gt.mjs#poseAlignment',
        antiCheatGlobalOnly: posePublic.antiCheatGlobalOnly,
        transform: posePublic.transform,
        matchedParts: posePublic.matchedParts,
        gtCount: posePublic.gtCount,
        predCount: posePublic.predCount,
        positionAccuracy: posePublic.positionAccuracy,
        exactPoseAccuracy: posePublic.exactPoseAccuracy,
        partAndColorPoseAccuracy: colorScoreable ? posePublic.partAndColorPoseAccuracy : null,
        orientationMatchRate: posePublic.orientationMatchRate,
        meanPositionErrorStuds: posePublic.meanPositionErrorStuds,
        denominator: 'gtCount（对齐只允许统一全局变换，不允许逐件独立对齐）',
      };
    }

    return {
      objectId,
      scope,
      ok: true,
      evidence: {
        evidenceClass: fixtureMode ? 'constructed-fixture' : evidenceClass,
        sourceType: object.sourceType,
        realEvidence,
        fixtureMode,
        truthLevel: level,
        declaredSource: truth.source,
        annotator: fixtureMode ? (truth.annotator ?? null) : truth.annotator,
        annotatedAt: fixtureMode ? (truth.annotatedAt ?? null) : truth.annotatedAt,
        poseEvidence,
      },
      scoreable: { partNo: true, color: colorScoreable, pose: poseScoreable },
      unscoreable,
      denominators: {
        truthInstances: truthExpanded.items.length,
        predictionInstances: predExpanded.items.length,
        partNo: { prediction: partNoMetric.predCount, truth: partNoMetric.gtCount },
        partNoColor: colorMetric ? { prediction: colorMetric.predCount, truth: colorMetric.gtCount } : null,
        pose: poseMetric ? { prediction: poseMetric.predCount, truth: poseMetric.gtCount } : null,
      },
      metrics: {
        partNo: { source: 'tools/eval-gt.mjs#partIdentity.partOnly', ...partNoMetric },
        partNoColor: colorMetric ? { source: 'tools/eval-gt.mjs#partIdentity.strict', ...colorMetric } : null,
        pose: poseMetric,
      },
      diagnostics,
      warnings,
    };
  } catch (error) {
    pushError(errors, 'case-evaluation-failed', `评测异常，已失败关闭：${error.message}`, { caseIndex });
    return { objectId, scope, ok: false, errors, warnings: [] };
  }
}

/** 纯函数入口：不读文件、不写文件。 */
export function evaluateStructureParts({ manifest, cases, fixtureMode = false } = {}) {
  const errors = [];
  if (!isPlainObject(manifest)) {
    pushError(errors, 'dataset-invalid', 'dataset 必须是 JSON 对象');
    return { schema: REPORT_SCHEMA, ok: false, errors, cases: [] };
  }
  if (!isPlainObject(cases) || cases.schema !== CASES_SCHEMA || !Array.isArray(cases.cases)) {
    pushError(errors, 'cases-schema-invalid', `cases 必须是 {schema:"${CASES_SCHEMA}",cases:[...]}`, { path: 'cases.schema' });
    return { schema: REPORT_SCHEMA, ok: false, errors, cases: [] };
  }

  const validation = validateDataset(manifest);
  const leakage = detectGroupLeakage(manifest);
  if (!validation.ok || !leakage.ok) {
    for (const item of validation.errors) pushError(errors, `dataset:${item.code}`, item.msg, { path: item.path });
    for (const leak of leakage.leaks) pushError(errors, `dataset:${leak.code}`, leak.detail, { objectId: leak.objectId });
    return {
      schema: REPORT_SCHEMA,
      ok: false,
      errors,
      dataset: { id: manifest.id ?? null, schema: manifest.schema ?? null, validationOk: validation.ok, leakageOk: leakage.ok },
      cases: [],
    };
  }

  const evidence = buildEvidenceReport(manifest);
  const manifestById = new Map(manifest.objects.map((object) => [object.objectId, object]));
  const evidenceById = new Map(evidence.objects.map((item) => [item.objectId, item]));
  const seen = new Set();
  const catalog = loadDefaultCatalog();

  const reports = cases.cases.map((rawCase, index) => {
    const duplicate = isPlainObject(rawCase) && isNonEmptyString(rawCase.objectId) && seen.has(rawCase.objectId);
    if (isPlainObject(rawCase) && isNonEmptyString(rawCase.objectId) && !duplicate) {
      seen.add(rawCase.objectId);
    }
    if (duplicate) {
      return {
        objectId: rawCase.objectId,
        scope: rawCase.scope ?? 'whole',
        ok: false,
        errors: [{ code: 'case-object-id-duplicate', msg: `cases[${index}].objectId 重复：${rawCase.objectId}`, caseIndex: index }],
        warnings: [],
      };
    }
    return scoreCase(rawCase, index, { catalog, manifestById, evidenceById, fixtureMode });
  });

  for (const report of reports) {
    for (const error of report.errors || []) {
      pushError(errors, error.code, error.msg, { ...(error.caseIndex === undefined ? {} : { caseIndex: error.caseIndex }) });
    }
  }

  const scored = reports.filter((item) => item.ok);
  const realCount = scored.filter((item) => item.evidence?.realEvidence).length;
  return {
    schema: REPORT_SCHEMA,
    ok: errors.length === 0,
    mode: {
      fixtureMode,
      policy: fixtureMode
        ? 'protocol-fixture-only：分数只能验协议，不能作为独立实物证据'
        : 'independent-evidence-only：只评 dev 中独立实物证据对象',
    },
    dataset: {
      id: manifest.id ?? null,
      schema: manifest.schema ?? null,
      validationOk: validation.ok,
      leakageOk: leakage.ok,
      devObjects: validation.stats.bySplit?.dev?.objects ?? evidence.summary.devObjects,
      holdoutObjectsExcluded: evidence.summary.holdoutObjectsExcluded,
    },
    emptySetPolicy: EMPTY_SET_POLICY,
    cases: reports,
    summary: {
      cases: reports.length,
      scoredCases: scored.length,
      rejectedCases: reports.length - scored.length,
      realEvidenceCases: realCount,
      fixtureCases: scored.length - realCount,
      totalTP: scored.reduce((sum, item) => sum + item.metrics.partNo.tp, 0),
      totalFP: scored.reduce((sum, item) => sum + item.metrics.partNo.fp, 0),
      totalFN: scored.reduce((sum, item) => sum + item.metrics.partNo.fn, 0),
    },
    errors,
  };
}

/** 只读采集记录模板；字段是待填占位，不含任何样例答案。 */
export function collectionTemplate() {
  return {
    schema: CASES_SCHEMA,
    _instructions: [
      'objectId 必须在同一份 dev 清单中登记；holdout 不得进入本模板。',
      '真实实物：truth.level/source 必须与清单登记一致；annotator/annotatedAt 可由 sidecar 提供，若清单也声明则必须逐字一致。',
      '位姿评分另需 truth.level=physical-build、poseVerified=true 和 poseEvidence（verified/source/annotator/annotatedAt），part-bom + 布尔值不升级。',
      'prediction.source 必填、不能是占位符，且不能与 truth.source 仅差首尾空白相同；derivedFromTruth 只能是 false 或省略。',
      '重复件用 count，不手写重复 instanceId；真值+预测总实例数上限 1000，超过则在展开前拒绝。',
      '协议回归请把清单 sourceType 写 constructed-fixture，并用 --fixture 运行；输出不算真实证据。',
    ],
    cases: [{
      objectId: '<dataset objectId>',
      scope: 'whole',
      truth: {
        level: 'part-bom',
        source: 'manual-count-from-physical-object',
        annotator: '<annotator>',
        annotatedAt: '<YYYY-MM-DD>',
        poseVerified: false,
        poseEvidence: null,
        items: [],
      },
      prediction: {
        source: '<candidate-source-not-equal-to-truth-source>',
        derivedFromTruth: false,
        items: [],
      },
    }],
  };
}

function parseArgs(argv) {
  const options = { dataset: null, cases: null, fixture: false, template: false, help: false, unknown: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dataset') options.dataset = argv[++i];
    else if (arg === '--cases') options.cases = argv[++i];
    else if (arg === '--fixture') options.fixture = true;
    else if (arg === '--template') options.template = true;
    else if (arg === '--help') options.help = true;
    else options.unknown.push(arg);
  }
  return options;
}

const USAGE = `用法：
  node tools/eval-structure-parts.mjs --dataset <dataset.json> --cases <cases.json> [--fixture]
  node tools/eval-structure-parts.mjs --template

--fixture 只用于 constructed-fixture 协议回归；报告标 realEvidence=false。
本工具只读：不写清单、不写真值、不读照片、不碰 holdout 账本。`;

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.resolve(process.cwd(), file), 'utf8'));
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  if (options.template) {
    console.log(JSON.stringify(collectionTemplate(), null, 2));
    return 0;
  }
  if (options.unknown.length > 0 || !options.dataset || !options.cases) {
    console.error(USAGE);
    return 2;
  }
  let manifest;
  let cases;
  try {
    manifest = readJson(options.dataset);
    cases = readJson(options.cases);
  } catch (error) {
    console.log(JSON.stringify({
      schema: REPORT_SCHEMA,
      ok: false,
      errors: [{ code: 'input-unreadable', msg: '输入 JSON 无法读取或解析（不回显本地路径）' }],
      cases: [],
    }, null, 2));
    return 2;
  }
  const report = evaluateStructureParts({ manifest, cases, fixtureMode: options.fixture });
  console.log(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
