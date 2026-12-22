#!/usr/bin/env node
/**
 * Phase 47D：独立实物真值的双人盲录清点准入（只读）。
 *
 * 只查公开 dev 元数据与两份人工盲录，不读照片字节、不读正式留出内容或账本、不写模型/清单。
 * 两份记录必须在同一公开 dev 对象/实物批次上独立清点；只有清单已经通过既有独立证据闸门、
 * 两份记录逐件/颜色多重集与分层声明完全一致，才允许把确认真值与另外显式生成的预测 cases
 * 合并，并委托 tools/structure-collection.mjs#scoreCollection 评分（不复制任何指标公式）。
 *
 * 命令：
 *   node tools/structure-intake.mjs template
 *   node tools/structure-intake.mjs inspect --dataset <dev.json>
 *   node tools/structure-intake.mjs audit --dataset <dev.json> --record-a <a.json> --record-b <b.json> \
 *       [--predictions <predicted-cases.json>] [--expected-model-sha <sha256>] [--fixture]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { detectGroupLeakage, objectSplitOf, validateDataset } from '../src/core/optimize/dataset.js';
import { buildEvidenceReport } from '../src/core/optimize/dataset-evidence.js';
import { scoreCollection } from './structure-collection.mjs';
import { loadDefaultCatalog } from './eval-gt.mjs';

const INTAKE_SCHEMA = 'brickkit-structure-intake/1';
const INSPECT_SCHEMA = 'brickkit-structure-intake-inspect/1';
const AUDIT_SCHEMA = 'brickkit-structure-intake-audit/1';
const CASES_SCHEMA = 'brickkit-structure-parts-cases/1';
const FIXTURE_TRUTH_SOURCE = 'protocol-fixture-manual-labels';
const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_ALIAS = /^[A-Za-z0-9_-]{1,32}$/;
const SAFE_META = /^[A-Za-z0-9._-]{1,128}$/;
const isUnsafeMetadata = (v) => typeof v === 'string'
  && (v.length > 256 || v.includes('/') || v.includes('\\') || v.includes(':') || v.includes('..') || /%2f|%5c/i.test(v));
const safeMeta = (v) => (typeof v === 'string' && SAFE_META.test(v) && !v.includes('..') ? v : null);
const safeText = (v) => (typeof v === 'string' && !isUnsafeMetadata(v) && v.length <= 256 ? v : null);
const MAX_ITEMS = 500;
const MAX_COUNT = 1000;
const MAX_INSTANCES = 1000;
const MAX_REFS = 50;
const MAX_CONFLICTS = 20;

const POSE_EVIDENCE_SOURCES = Object.freeze([
  'manual-pose-from-physical-object',
  'physical-pose-measurement',
  'manual-build-verified-pose',
  'disassembly-pose-check',
  '实物逐件位姿实测',
  '拆解逐件位姿核对',
  '人工拼搭位姿验证',
]);
const MODEL_DERIVED_RE = /(?:synthetic|render(?:ed|ing)?|reconstruct(?:ed|ion)?|known[-_\s]*model|from[-_\s]*model|model[-_\s]*derived|derived[-_\s]*from[-_\s]*model|reverse[-_\s]*engineer|合成|渲染|重建|反推|模型推导|模型反推|据模型|从模型)/i;

const POLICY = Object.freeze({
  readsPhotos: false,
  readsHoldout: false,
  writesFiles: false,
  noZeroWithoutTruth: true,
  fixtureIsNotPhysicalEvidence: true,
  predictionCannotBuildTruth: true,
  hashIsInternalBindingOnly: 'evidence.digest 只绑定本记录的公开照片 id/字节摘要与对象身份；哈希自洽不证明外部真实性，独立实物证据仍由公开清单闸门与两名清点者共同承担。',
  bindingIsInternalOnly: 'predictionDigest 只证明 cases 内部绑定未被改动；没有外部信任锚时不证明模型/候选真实，不冒充防伪。',
});

const NEXT = Object.freeze({
  independent: '按 docs/eval-dataset-collection-checklist.md §4.1/§9.2 从实物清点件号/颜色/数量，truth.level 升到 part-bom 并把 truth.source 写成显式正向实物来源；模型导出/重建/外观不算。',
  mask: '按 docs/eval-dataset-collection-checklist.md §3 逐张确认主体框、背景、细件与标尺，四项都过才把 maskReviewed 置 true，禁止未审改写。',
  scale: '按 docs/eval-dataset-collection-checklist.md §2 补同框 1×2 标尺照或人工实测三轴，写明已完成的实物来源，合成推导不算。',
  blind: '按 docs/phase47-intake.md 让两名匿名清点者分别填写空白表，不能共用 recordId / counterAlias / evidence.digest，也不能互相看对方结果。',
  layers: '连接图与实物拼搭按 docs/eval-dataset-collection-checklist.md §4.2/§4.3 单独采集；位姿另需 physical-build 与独立人工位姿证据。',
});

const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const hasOwn = (v, key) => isRecord(v) && Object.prototype.hasOwnProperty.call(v, key);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const issue = (code, msg, extra = {}) => ({ code, msg, ...extra });
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (isRecord(v)) return Object.fromEntries(Object.keys(v).sort(byString).map((key) => [key, canonical(v[key])]));
  return v;
}
const stableJson = (v) => JSON.stringify(canonical(v));
const digestOf = (v) => sha256(Buffer.from(stableJson(v), 'utf8'));

function isValidDate(v) {
  if (typeof v !== 'string') return false;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** 公开照片 id + 清单登记摘要 + 对象/批次身份的确定性摘要，供两录独立性与录入校验使用。 */
export function computeEvidenceDigest({ objectId, batchId, refs } = {}) {
  if (!nonEmpty(objectId) || !nonEmpty(batchId) || !Array.isArray(refs)) return null;
  const normalized = refs
    .filter((ref) => isRecord(ref) && nonEmpty(ref.photoId) && typeof ref.sha256 === 'string' && HEX64.test(ref.sha256))
    .map((ref) => ({ photoId: ref.photoId, sha256: ref.sha256 }))
    .sort((a, b) => byString(a.photoId, b.photoId));
  if (normalized.length === 0 || new Set(normalized.map((ref) => ref.photoId)).size !== normalized.length) return null;
  return digestOf({ objectId, batchId, refs: normalized });
}

/** 单份盲录空表；CLI 与 bench/fixtures/structure-intake.template.json 内容一致。 */
export function createIntakeTemplate() {
  return {
    schema: INTAKE_SCHEMA,
    _instructions: [
      'record.schema 必须逐字为 brickkit-structure-intake/1；缺失或错误版本一律拒绝。',
      '每名清点者单独复制一份；两份记录不得共用 recordId、counterAlias 或 evidence.digest，且不得互相查看。',
      'recordId/counterAlias/objectId/batchId 只允许安全标识符（字母/数字/点/下划线/连字符）；路径、盘符、冒号、.. 等不安全元数据拒绝且不会回显。',
      'counterAlias 只能用匿名别名（1..32 位字母/数字/下划线/连字符），不要写真实姓名。',
      'objectId 必须是公开 dev 清单中的对象；batchId 必须是同一实物的 familyId；留出对象一律禁止。',
      'evidence.refs 填公开清单登记的 photoId + sha256（不读照片字节）；digest 用 computeEvidenceDigest 计算；独立性按 SHA-256 字节集判定，仅换 photoId/重排/重复不算独立，哈希自洽不等于外部真实性。',
      'items 逐件/逐色清点：partNo 必须在 catalog/parts.json，color 必须在色表，count 为 1..1000 整数；同件号同色只写一行并用 count 合并。',
      'truth.level/source 必须与公开清单逐字一致；来源必须是实物清点正向约定，模型导出、重建、外观、夹具一律不能升级。',
      'layers 与 poseVerified/poseEvidence 只有真的有连接图/拼搭/独立人工位姿证据时才写 true，否则保持 false。',
      '声明 poseVerified=true 时每一件都必须给逐件 pose（at/rot/up，可选 snot），两份盲录必须逐字段一致；count>1 或同键多行不能携带不同 pose，未支持的逐件位姿情况失败关闭，预测不支持 pose。',
      '本表没有预写真值；items 为空或来源不合法时审计只给出空集与缺口，不给 0 分。',
    ],
    recordId: '<unique-record-id>',
    counterAlias: '<anonymous-counter-alias>',
    objectId: '<public-dev-objectId>',
    batchId: '<physical-familyId>',
    source: 'manual-count-from-physical-object',
    evidence: { refs: [], digest: '<sha256-of-objectId-batchId-refs>' },
    truth: {
      level: 'part-bom',
      annotatedAt: '<YYYY-MM-DD>',
      poseVerified: false,
      poseEvidence: null,
      items: [],
    },
    layers: { connection: false, physicalBuild: false },
  };
}

function datasetGate(manifest) {
  const validation = validateDataset(manifest);
  const leakage = detectGroupLeakage(manifest);
  const errors = [
    ...validation.errors.map((e) => issue(`dataset:${e.code}`, '公开 dev 清单校验未通过')),
    ...leakage.leaks.map((e) => issue(`dataset:${e.code}`, '公开 dev 清单分组泄漏检查未通过')),
  ];
  return { ok: validation.ok && leakage.ok, errors, validation, leakage };
}

function gap(code, label, nextStep) {
  return { code, label, nextStep };
}

function recordSummary(side, record, digest, itemCount, instanceCount, refCount) {
  return {
    side,
    recordId: safeMeta(record?.recordId),
    counterAlias: safeMeta(record?.counterAlias),
    evidenceRefCount: refCount,
    evidenceDigest: digest,
    itemRows: itemCount,
    instances: instanceCount,
  };
}

function validatePose(truth, level, supported, side, errors) {
  const before = errors.length;
  if (truth?.poseVerified !== true) {
    return { ok: true, declared: false, normalized: null };
  }
  if (level !== 'physical-build') errors.push(issue('pose-tier-insufficient', '位姿只能在 physical-build 等级声明', { side }));
  if (!supported?.physicalBuild) errors.push(issue('pose-tier-unsupported', '公开清单不支持 physical-build，不能声明实物位姿', { side }));
  const evidence = truth?.poseEvidence;
  if (!isRecord(evidence)) {
    errors.push(issue('pose-evidence-missing', 'poseVerified=true 必须给出独立人工位姿证据', { side }));
    return { ok: false, declared: true, normalized: null };
  }
  if (evidence.verified !== true) errors.push(issue('pose-evidence-unverified', '位姿证据 verified 必须严格为 true', { side }));
  if (typeof evidence.source !== 'string' || !POSE_EVIDENCE_SOURCES.includes(evidence.source) || MODEL_DERIVED_RE.test(evidence.source)) {
    errors.push(issue('pose-evidence-source-invalid', '位姿证据来源必须是独立人工实物验证白名单来源', { side }));
  }
  if (!nonEmpty(evidence.annotator) || !SAFE_ALIAS.test(evidence.annotator)) errors.push(issue('pose-annotator-invalid', '位姿证据 annotator 必须是非空匿名标识', { side }));
  if (!isValidDate(evidence.annotatedAt)) errors.push(issue('pose-annotated-at-invalid', '位姿证据 annotatedAt 必须是 YYYY-MM-DD', { side }));
  return {
    ok: errors.length === before,
    declared: true,
    normalized: {
      verified: evidence.verified === true,
      source: typeof evidence.source === 'string' ? evidence.source : null,
      annotator: nonEmpty(evidence.annotator) ? evidence.annotator : null,
      annotatedAt: isValidDate(evidence.annotatedAt) ? evidence.annotatedAt : null,
    },
  };
}

function validPoseShape(pose) {
  return isRecord(pose)
    && Array.isArray(pose.at) && pose.at.length === 3 && pose.at.every((v) => typeof v === 'number' && Number.isFinite(v))
    && typeof pose.rot === 'number' && Number.isFinite(pose.rot)
    && ['+y', '-y', '+z', '-z', '+x', '-x'].includes(pose.up)
    && (pose.snot === undefined || Number.isInteger(pose.snot));
}

function normalizePose(pose) {
  return {
    at: [...pose.at],
    rot: pose.rot,
    up: pose.up,
    ...(pose.snot === undefined ? {} : { snot: pose.snot }),
  };
}

function validateItems(rawItems, catalog, side, errors) {
  const fallback = { map: new Map(), instanceCount: 0, poseComplete: false };
  if (!Array.isArray(rawItems)) {
    errors.push(issue('items-not-array', 'truth.items 必须是数组', { side }));
    return fallback;
  }
  if (rawItems.length === 0) {
    errors.push(issue('items-empty', '双人清点表不能为空；无真值时保留空集且不评分', { side }));
    return fallback;
  }
  if (rawItems.length > MAX_ITEMS) {
    errors.push(issue('items-too-many', `单份记录最多 ${MAX_ITEMS} 行，展开前拒绝`, { side, count: rawItems.length }));
    return fallback;
  }
  const map = new Map();
  let instanceCount = 0;
  let poseComplete = true;
  rawItems.forEach((item, index) => {
    if (!isRecord(item)) {
      errors.push(issue('item-invalid', 'truth.items[] 必须是对象', { side, index }));
      poseComplete = false;
      return;
    }
    const { partNo, color, count = 1, pose } = item;
    if (typeof partNo !== 'string' || !nonEmpty(partNo) || !hasOwn(catalog.parts, partNo)) {
      errors.push(issue('part-no-invalid', 'partNo 必须是目录中存在的非空字符串件号', { side, index }));
      poseComplete = false;
      return;
    }
    if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) {
      errors.push(issue('count-invalid', `count 必须是 1..${MAX_COUNT} 的整数`, { side, index }));
      poseComplete = false;
      return;
    }
    if (!Number.isInteger(color) || !hasOwn(catalog.colors, String(color))) {
      errors.push(issue('color-invalid', 'color 必须是色表中存在的整数 LDraw 色号', { side, index }));
      poseComplete = false;
      return;
    }
    const key = `${partNo}\u0000${color}`;
    if (map.has(key)) {
      errors.push(issue('item-key-duplicate', '同件号同色只能写一行并用 count 合并；逐件 pose 不同时需要逐件列出且当前协议不支持', { side, index }));
      poseComplete = false;
      return;
    }
    let normalizedPose = null;
    if (pose !== undefined && pose !== null) {
      if (count !== 1 || !validPoseShape(pose)) {
        errors.push(issue('item-pose-invalid', '逐件 pose 只允许 count=1 且形状合法；重复件不能共用一个 pose', { side, index }));
        poseComplete = false;
      } else {
        normalizedPose = normalizePose(pose);
      }
    } else {
      poseComplete = false;
    }
    map.set(key, { count, pose: normalizedPose });
    instanceCount += count;
  });
  if (instanceCount > MAX_INSTANCES) {
    errors.push(issue('instances-too-many', `单份记录实例总数最多 ${MAX_INSTANCES}，展开前拒绝`, { side, count: instanceCount }));
    return { map: new Map(), instanceCount, poseComplete: false };
  }
  return { map, instanceCount, poseComplete: poseComplete && map.size > 0 };
}

function validateEvidenceRefs(record, object, side, errors) {
  const refs = record?.evidence?.refs;
  const fallback = { refs: [], digest: null, refCount: 0 };
  if (!Array.isArray(refs) || refs.length === 0) {
    errors.push(issue('evidence-refs-missing', '每份盲录必须给出独立证据引用', { side }));
    return fallback;
  }
  if (refs.length > MAX_REFS) {
    errors.push(issue('evidence-refs-too-many', `每份盲录最多 ${MAX_REFS} 条证据引用`, { side, count: refs.length }));
    return fallback;
  }
  const declared = new Map();
  for (const photo of (Array.isArray(object?.photos) ? object.photos : [])) {
    if (isRecord(photo) && nonEmpty(photo.id) && typeof photo.sha256 === 'string' && HEX64.test(photo.sha256)) {
      declared.set(photo.id, photo.sha256);
    }
  }
  const seen = new Set();
  const seenSha = new Set();
  const normalized = [];
  for (const ref of refs) {
    if (!isRecord(ref) || !nonEmpty(ref.photoId) || typeof ref.sha256 !== 'string' || !HEX64.test(ref.sha256)
        || isUnsafeMetadata(ref.photoId) || !SAFE_META.test(ref.photoId)) {
      errors.push(issue('evidence-ref-invalid', '证据引用必须是安全 photoId + 64 位小写 sha256', { side }));
      continue;
    }
    if (seen.has(ref.photoId)) {
      errors.push(issue('evidence-ref-duplicate', '同一记录内证据 photoId 不能重复', { side }));
      continue;
    }
    if (seenSha.has(ref.sha256)) {
      errors.push(issue('evidence-sha-duplicate', '同一记录内相同字节 SHA 不能靠换 photoId 制造独立证据', { side }));
      continue;
    }
    seen.add(ref.photoId);
    seenSha.add(ref.sha256);
    if (!declared.has(ref.photoId) || declared.get(ref.photoId) !== ref.sha256) {
      errors.push(issue('evidence-ref-unverifiable', '证据引用与公开 dev 清单登记的 photoId/sha256 不一致', { side }));
      continue;
    }
    normalized.push({ photoId: ref.photoId, sha256: ref.sha256 });
  }
  if (normalized.length === 0) return fallback;
  const expected = computeEvidenceDigest({ objectId: record.objectId, batchId: record.batchId, refs: normalized });
  if (typeof record.evidence?.digest !== 'string' || !HEX64.test(record.evidence.digest)) {
    errors.push(issue('evidence-digest-invalid', 'evidence.digest 必须是 64 位小写 SHA-256', { side }));
  } else if (expected !== record.evidence.digest) {
    errors.push(issue('evidence-digest-mismatch', 'evidence.digest 与公开引用重算结果不一致', { side }));
  }
  return { refs: normalized, digest: expected, refCount: normalized.length };
}

function normalizeRecord({ raw, side, object, expectedSource, expectedLevel, catalog, errors }) {
  const norm = {
    side,
    raw,
    recordId: nonEmpty(raw?.recordId) ? raw.recordId : null,
    counterAlias: nonEmpty(raw?.counterAlias) ? raw.counterAlias : null,
    objectId: nonEmpty(raw?.objectId) ? raw.objectId : null,
    batchId: nonEmpty(raw?.batchId) ? raw.batchId : null,
    source: nonEmpty(raw?.source) ? raw.source : null,
    level: raw?.truth?.level ?? null,
    annotatedAt: raw?.truth?.annotatedAt ?? null,
    layers: raw?.layers ?? null,
    poseVerified: raw?.truth?.poseVerified === true,
    items: new Map(),
    instanceCount: 0,
    poseComplete: false,
    summary: null,
  };
  if (!isRecord(raw)) {
    errors.push(issue('record-invalid', '盲录必须是 JSON 对象', { side }));
    return norm;
  }
  if (raw.schema !== INTAKE_SCHEMA) {
    errors.push(issue('record-schema-invalid', '盲录 schema 必须逐字为 brickkit-structure-intake/1', { side }));
  }
  if (!norm.recordId || !norm.counterAlias || !norm.objectId || !norm.batchId || !norm.source) {
    errors.push(issue('record-fields-missing', 'recordId/counterAlias/objectId/batchId/source 必填', { side }));
  }
  for (const [field, value] of [
    ['recordId', norm.recordId], ['counterAlias', norm.counterAlias],
    ['objectId', norm.objectId], ['batchId', norm.batchId],
  ]) {
    if (typeof value === 'string' && (isUnsafeMetadata(value) || !SAFE_META.test(value))) {
      errors.push(issue('unsafe-record-metadata', `盲录 ${field} 含不安全路径/分隔符，拒绝且不回显`, { side, field }));
    }
  }
  if (typeof norm.source === 'string' && isUnsafeMetadata(norm.source)) {
    errors.push(issue('unsafe-record-metadata', '盲录 source 含不安全路径/分隔符，拒绝且不回显', { side, field: 'source' }));
  }
  if (norm.counterAlias && !SAFE_ALIAS.test(norm.counterAlias)) {
    errors.push(issue('counter-alias-invalid', 'counterAlias 必须是匿名别名（字母/数字/下划线/连字符）', { side }));
  }
  if (MODEL_DERIVED_RE.test(norm.source || '')) {
    errors.push(issue('model-derived-source', '清点来源含模型导出/重建/渲染语义，不能升级为独立实物', { side }));
  }
  if (norm.source !== expectedSource) {
    errors.push(issue('truth-source-mismatch', '盲录来源必须与公开清单登记来源逐字一致', { side }));
  }
  if (!['part-bom', 'connection-graph', 'physical-build'].includes(norm.level)) {
    errors.push(issue('truth-level-invalid', 'truth.level 必须是 part-bom 及以上的合法等级', { side }));
  } else if (norm.level !== expectedLevel) {
    errors.push(issue('truth-level-mismatch', '盲录等级必须与公开清单登记等级逐字一致', { side }));
  }
  if (!isValidDate(norm.annotatedAt)) {
    errors.push(issue('annotated-at-invalid', '两份盲录必须填写真实 YYYY-MM-DD 复核日期', { side }));
  }
  if (isRecord(object) && norm.batchId !== object.familyId) {
    errors.push(issue('batch-id-mismatch', 'batchId 必须等于公开清单的 familyId（同一实物批次）', { side }));
  }
  if (!isRecord(raw?.layers)) {
    errors.push(issue('layers-invalid', 'layers 必须显式给出 connection/physicalBuild 布尔值', { side }));
  } else {
    for (const key of ['connection', 'physicalBuild']) {
      if (typeof raw.layers[key] !== 'boolean') errors.push(issue('layers-invalid', `layers.${key} 必须是布尔值`, { side }));
    }
  }
  const evidence = validateEvidenceRefs(raw, object, side, errors);
  const items = validateItems(raw?.truth?.items, catalog, side, errors);
  norm.items = items.map;
  norm.instanceCount = items.instanceCount;
  norm.poseComplete = items.poseComplete;
  norm.summary = recordSummary(side, norm, evidence.digest, items.map.size, items.instanceCount, evidence.refCount);
  norm.evidence = evidence;
  norm.pose = validatePose(raw?.truth, norm.level, object?.supportedMetrics, side, errors);
  if (norm.poseVerified && !norm.poseComplete) {
    errors.push(issue('truth-pose-missing', 'poseVerified=true 时每一件都必须给出合法逐件 pose', { side }));
  }
  if (!norm.poseVerified && [...norm.items.values()].some((entry) => entry.pose)) {
    errors.push(issue('pose-field-without-declaration', '存在逐件 pose 字段但 poseVerified 未声明，不能静默忽略', { side }));
  }
  if (raw?.layers?.connection === true
      && (norm.level === 'part-bom' || object?.supportedMetrics?.connection !== true)) {
    errors.push(issue('connection-tier-insufficient', '连接图需要 connection-graph 及以上等级与公开证据支持', { side }));
  }
  if (raw?.layers?.physicalBuild === true
      && (norm.level !== 'physical-build' || object?.supportedMetrics?.physicalBuild !== true)) {
    errors.push(issue('physical-build-tier-insufficient', '实物拼搭需要 physical-build 等级与公开证据支持', { side }));
  }
  return norm;
}

function compareRecords(a, b, errors, disagreements) {
  const add = (code, label) => {
    if (disagreements.length < MAX_CONFLICTS) disagreements.push({ code, label, sides: ['A', 'B'] });
    errors.push(issue(code, label));
  };
  if (a.recordId && a.recordId === b.recordId) add('record-id-reuse', '两份盲录 recordId 相同，身份复用');
  if (a.counterAlias && a.counterAlias === b.counterAlias) add('counter-alias-reuse', '两份盲录使用同一匿名清点者');
  if (a.summary?.evidenceDigest && a.summary.evidenceDigest === b.summary?.evidenceDigest) {
    add('evidence-not-independent', '两份盲录证据摘要相同，不构成独立取证');
  }
  const aRefs = new Set((a.evidence?.refs || []).map((ref) => ref.photoId));
  const bRefs = new Set((b.evidence?.refs || []).map((ref) => ref.photoId));
  const aUnique = [...aRefs].some((id) => !bRefs.has(id));
  const bUnique = [...bRefs].some((id) => !aRefs.has(id));
  if (!aUnique || !bUnique) add('evidence-not-independent', '两份盲录必须各自包含至少一条对方没有的公开证据引用');
  const aShas = new Set((a.evidence?.refs || []).map((ref) => ref.sha256));
  const bShas = new Set((b.evidence?.refs || []).map((ref) => ref.sha256));
  const aShaUnique = [...aShas].some((sha) => !bShas.has(sha));
  const bShaUnique = [...bShas].some((sha) => !aShas.has(sha));
  if (!aShaUnique || !bShaUnique) add('evidence-bytes-not-independent', '两份盲录必须各自包含至少一条对方没有的独立 SHA-256 字节证据；换 photoId/重排/重复不算');
  for (const field of ['objectId', 'batchId', 'source', 'level', 'annotatedAt']) {
    if (a[field] !== b[field]) add('blind-metadata-conflict', `两份盲录的 ${field} 不一致`);
  }
  for (const field of ['connection', 'physicalBuild']) {
    if (a.raw?.layers?.[field] !== b.raw?.layers?.[field]) add('layer-conflict', `两份盲录的 layers.${field} 不一致`);
  }
  if (a.poseVerified !== b.poseVerified || stableJson(a.pose?.normalized) !== stableJson(b.pose?.normalized)) {
    add('pose-conflict', '两份盲录的位姿声明或证据不一致');
  }
  const keys = new Set([...a.items.keys(), ...b.items.keys()]);
  for (const key of [...keys].sort()) {
    const av = a.items.get(key);
    const bv = b.items.get(key);
    const avCount = av?.count || 0;
    const bvCount = bv?.count || 0;
    if (avCount !== bvCount) {
      if (disagreements.length < MAX_CONFLICTS) {
        const [partNo, color] = key.split('\u0000');
        disagreements.push({ code: 'items-disagree', partNo, color: Number(color), countA: avCount, countB: bvCount });
      }
      errors.push(issue('items-disagree', '两份盲录的逐件/颜色多重集不一致'));
      continue;
    }
    if (avCount > 0 && stableJson(av?.pose ?? null) !== stableJson(bv?.pose ?? null)) {
      if (disagreements.length < MAX_CONFLICTS) {
        const [partNo, color] = key.split('\u0000');
        disagreements.push({ code: 'items-pose-disagree', partNo, color: Number(color) });
      }
      errors.push(issue('items-pose-disagree', '两份盲录同一件号的逐件位姿不一致或一侧缺失'));
    }
  }
}

function buildConfirmedTruth(a, b, declared) {
  const items = [...a.items.entries()].map(([key, entry]) => {
    const [partNo, color] = key.split('\u0000');
    return {
      partNo,
      color: Number(color),
      count: entry.count,
      ...(entry.pose ? { pose: structuredClone(entry.pose) } : {}),
    };
  }).sort((x, y) => byString(x.partNo, y.partNo) || x.color - y.color);
  const confirmed = {
    level: a.level,
    source: a.source,
    items,
    annotatedAt: a.annotatedAt,
    poseVerified: a.poseVerified,
    poseEvidence: a.pose?.normalized ?? null,
  };
  const derivedAnnotator = `double-blind:${[safeMeta(a.counterAlias), safeMeta(b.counterAlias)].filter(Boolean).sort(byString).join('+')}`;
  if (declared && nonEmpty(declared.annotator) && declared.annotator !== derivedAnnotator) {
    return { confirmed, derivedAnnotator, annotatorConflict: true };
  }
  confirmed.annotator = declared && nonEmpty(declared.annotator) ? declared.annotator : derivedAnnotator;
  return { confirmed, derivedAnnotator, annotatorConflict: false };
}

function validatePredictions(predictions, objectId, truthSource, errors) {
  const fallback = { ok: false, bindingDigest: null, predictionDigest: null };
  const before = errors.length;
  if (!isRecord(predictions) || predictions.schema !== CASES_SCHEMA || !Array.isArray(predictions.cases)
      || predictions.cases.length !== 1 || !isRecord(predictions.cases[0])) {
    errors.push(issue('predictions-schema-invalid', '预测 cases 必须是结构件 cases schema 且恰好一个 case'));
    return fallback;
  }
  const first = predictions.cases[0];
  if (first.objectId !== objectId) {
    errors.push(issue('prediction-object-mismatch', '预测 cases 的 objectId 必须与双录对象一致'));
  }
  if (!isRecord(first.prediction) || !Array.isArray(first.prediction.items)
      || first.prediction.derivedFromTruth !== false || !nonEmpty(first.prediction.source)) {
    errors.push(issue('prediction-shape-invalid', '预测必须保留原 prediction 结构与 derivedFromTruth:false'));
  }
  if (isRecord(first.truth) && Array.isArray(first.truth.items) && first.truth.items.length > 0) {
    errors.push(issue('prediction-truth-pollution', '预测 cases 不得携带已填写真值；预测不能参与构造真值'));
  }
  if (!isRecord(predictions._binding) || !isRecord(first.prediction?.provenance)) {
    errors.push(issue('prediction-binding-missing', '预测 cases 必须保留生成工具的双绑定'));
  }
  if (first.prediction?.source === truthSource) {
    errors.push(issue('prediction-source-conflict', '预测来源不得与实物真值来源相同'));
  }
  return {
    ok: errors.length === before,
    first,
    bindingDigest: digestOf(predictions._binding),
    predictionDigest: digestOf(first.prediction),
  };
}

function mergeWithPredictions({ manifest, predictions, objectId, truth, fixtureMode, expectedModelSha, errors, warnings }) {
  const checked = validatePredictions(predictions, objectId, truth.source, errors);
  if (!checked.ok) return null;
  const cases = {
    schema: CASES_SCHEMA,
    ...(Array.isArray(predictions._instructions) ? { _instructions: predictions._instructions } : {}),
    _binding: structuredClone(predictions._binding),
    cases: [{
      objectId,
      scope: nonEmpty(checked.first.scope) ? checked.first.scope : 'whole',
      truth: structuredClone(truth),
      prediction: structuredClone(checked.first.prediction),
    }],
  };
  const afterBinding = digestOf(cases._binding);
  const afterPrediction = digestOf(cases.cases[0].prediction);
  if (afterBinding !== checked.bindingDigest || afterPrediction !== checked.predictionDigest) {
    errors.push(issue('prediction-binding-altered', '合并时不得改动原预测绑定或预测项'));
    return null;
  }
  const report = scoreCollection({ manifest, cases, fixtureMode, expectedModelSha });
  for (const error of report.errors || []) errors.push(issue(error.code, error.msg));
  if (!report.ok) {
    return {
      ok: false,
      bindingPreserved: true,
      bindingDigest: checked.bindingDigest,
      predictionDigest: checked.predictionDigest,
      errors: (report.errors || []).map((error) => ({ code: error.code, msg: error.msg })),
    };
  }
  warnings.push({ code: 'delegated-scoring', msg: '评分由既有 scoreCollection/evaluateStructureParts 完成；本工具不复制指标公式。' });
  return {
    ok: true,
    bindingPreserved: true,
    bindingDigest: checked.bindingDigest,
    predictionDigest: checked.predictionDigest,
    report,
  };
}

/** 公开 dev 元数据就绪度；没有任何合格实物记录时 availableSamples 必须为空。 */
export function inspectIntake({ manifest } = {}) {
  const gate = datasetGate(manifest);
  if (!gate.ok) {
    return {
      schema: INSPECT_SCHEMA,
      ok: false,
      errors: gate.errors,
      dataset: { id: isRecord(manifest) ? manifest.id ?? null : null, validationOk: gate.validation.ok, leakageOk: gate.leakage.ok },
      availableSamples: [],
      policy: POLICY,
    };
  }
  const evidence = buildEvidenceReport(manifest);
  const byId = new Map((manifest.objects || []).filter(isRecord).map((object) => [object.objectId, object]));
  const availableSamples = [];
  const unavailable = [];
  for (const entry of evidence.objects) {
    const physicalScale = entry.scaleAnchor.valid && entry.scaleAnchor.sourceKind === 'physical-measure';
    const qualified = entry.evidenceClass === 'independent-evidence' && entry.maskReview.complete && physicalScale;
    const row = {
      objectId: entry.objectId,
      sourceType: entry.sourceType,
      evidenceClass: entry.evidenceClass,
      truthLevel: entry.truth.level,
      maskReviewed: entry.maskReview.complete,
      physicalScale,
      gapCodes: entry.gapCodes,
      gaps: entry.gaps,
    };
    if (qualified) availableSamples.push(row);
    else unavailable.push(row);
  }
  return {
    schema: INSPECT_SCHEMA,
    ok: true,
    errors: [],
    dataset: {
      id: manifest.id ?? null,
      schema: manifest.schema ?? null,
      validationOk: true,
      leakageOk: true,
      devObjects: evidence.summary.devObjects,
      holdoutObjectsExcluded: evidence.summary.holdoutObjectsExcluded,
    },
    summary: {
      ...evidence.summary,
      qualifiedRealSamples: availableSamples.length,
      independentPhysicalBomObjects: evidence.summary.byEvidenceClass['independent-evidence'],
    },
    availableSamples,
    unavailable,
    status: availableSamples.length === 0
      ? '公开 dev 无合格独立实物双录样本；不报告件级 0 分，按 gaps 采集'
      : '公开 dev 存在证据合格对象；仍需两份独立盲录通过 audit 才能确认真值',
    policy: POLICY,
  };
}

/**
 * 双人盲录审计 + 可选委托评分。纯函数，不读写文件、不读照片、不触碰留出内容。
 */
export function auditIntake({ manifest, recordA, recordB, predictions = null, fixtureMode = false, expectedModelSha = null } = {}) {
  const errors = [];
  const warnings = [];
  const disagreements = [];
  const gate = datasetGate(manifest);
  errors.push(...gate.errors);
  const evidence = gate.ok ? buildEvidenceReport(manifest) : null;
  const allObjects = isRecord(manifest) && Array.isArray(manifest.objects) ? manifest.objects.filter(isRecord) : [];
  const byId = new Map(allObjects.map((object) => [object.objectId, object]));
  const evidenceById = new Map((evidence?.objects || []).map((entry) => [entry.objectId, entry]));
  const catalog = loadDefaultCatalog();

  const objectIdA = nonEmpty(recordA?.objectId) ? recordA.objectId : null;
  const objectIdB = nonEmpty(recordB?.objectId) ? recordB.objectId : null;
  const objectIdAgreed = objectIdA && objectIdA === objectIdB ? objectIdA : null;
  if (!objectIdAgreed) errors.push(issue('blind-object-conflict', '两份盲录必须指向同一个公开 dev 对象'));
  const rawObject = objectIdAgreed ? byId.get(objectIdAgreed) : null;
  if (objectIdAgreed && !rawObject) {
    errors.push(issue('object-not-in-dataset', '双录对象必须在公开 dev 清单中登记'));
  }
  if (rawObject && objectSplitOf(rawObject) === 'holdout') {
    errors.push(issue('holdout-not-allowed', '留出对象不进入双录准入，本工具不读取留出内容'));
  }
  const usableObject = rawObject && objectSplitOf(rawObject) === 'dev' ? rawObject : null;
  const entry = usableObject ? evidenceById.get(usableObject.objectId) : null;
  const supported = entry?.supportedMetrics || {};
  const reportObject = usableObject && entry ? {
    objectId: safeMeta(usableObject.objectId),
    familyId: safeMeta(usableObject.familyId),
    sourceType: usableObject.sourceType ?? null,
    evidenceClass: entry.evidenceClass,
    truthLevel: entry.truth.level,
    truthSource: safeText(entry.truth.source),
  } : null;

  const sourceType = usableObject?.sourceType ?? null;
  if (fixtureMode) {
    if (sourceType !== 'constructed-fixture' || (usableObject?.truth?.source ?? null) !== FIXTURE_TRUTH_SOURCE) {
      errors.push(issue('fixture-source-not-allowed', '--fixture 只允许 constructed-fixture 协议对象与固定真值来源'));
    }
  } else if (sourceType === 'constructed-fixture') {
    errors.push(issue('fixture-flag-required', '构造夹具必须显式加 --fixture，且分数只验协议'));
  } else if (!['real-photo', 'real-manual'].includes(sourceType)) {
    errors.push(issue('physical-source-required', '双录只接受公开 dev 的实物来源对象，合成/重建/外观不能升级'));
  } else if (!entry || entry.evidenceClass !== 'independent-evidence') {
    errors.push(issue('independent-evidence-missing', '公开清单未通过既有独立实物证据闸门'));
  }

  if (entry && !entry.maskReview.complete) errors.push(issue('mask-review-incomplete', '公开清单的逐张掩膜复核未完成'));
  if (entry && !(entry.scaleAnchor.valid && entry.scaleAnchor.sourceKind === 'physical-measure')) {
    errors.push(issue('scale-source-not-physical', '公开清单缺合法 expectedDims 或实物尺度来源'));
  }
  if (expectedModelSha !== null && !(typeof expectedModelSha === 'string' && /^[0-9a-f]{64}$/.test(expectedModelSha))) {
    errors.push(issue('model-sha-invalid', '--expected-model-sha 必须是 64 位小写 SHA-256'));
  }

  // 证据条目不携带 photos/familyId；把公开 dev 对象的这些只读字段与证据等级合并成校验上下文。
  const context = usableObject && entry ? { ...usableObject, supportedMetrics: supported, truth: entry.truth } : null;
  const expectedSource = fixtureMode ? FIXTURE_TRUTH_SOURCE : (usableObject?.truth?.source ?? null);
  const expectedLevel = usableObject?.truth?.level ?? 'part-bom';
  const a = normalizeRecord({ raw: recordA, side: 'A', object: context, expectedSource, expectedLevel, catalog, errors });
  const b = normalizeRecord({ raw: recordB, side: 'B', object: context, expectedSource, expectedLevel, catalog, errors });
  if (usableObject && a.batchId !== b.batchId) errors.push(issue('batch-conflict', '两份盲录的实物批次不一致'));
  compareRecords(a, b, errors, disagreements);

  const declared = usableObject?.truth ?? null;
  const confirmed = buildConfirmedTruth(a, b, declared);
  if (confirmed.annotatorConflict) {
    errors.push(issue('annotator-declaration-conflict', '双录匿名别名与清单登记的 annotator 不一致，不能私自改写'));
  }
  if ((a.pose?.declared || b.pose?.declared) && predictions !== null) {
    errors.push(issue('pose-prediction-unavailable', '模型预测不含逐件位姿，不能用预测消除位姿分歧或生成位姿真值'));
  }

  const gaps = [...(entry?.gaps || [])];
  if (fixtureMode && !gaps.some((g) => g.code === 'real-photo-evidence-missing')) {
    gaps.push(gap('real-photo-evidence-missing', '构造夹具不是独立实物证据', NEXT.independent));
  }
  if (!fixtureMode && evidence && evidence.summary.byEvidenceClass['independent-evidence'] === 0) {
    gaps.push(gap('no-qualified-physical-record', '公开 dev 当前没有合格独立实物记录', NEXT.independent));
  }
  if (!a.pose?.declared && !b.pose?.declared) gaps.push(gap('pose-truth-not-declared', '未声明独立人工位姿真值', NEXT.layers));

  const poseConsensus = Boolean(
    a.poseVerified && b.poseVerified
    && a.pose?.declared && b.pose?.declared && a.pose.ok && b.pose.ok
    && a.poseComplete && b.poseComplete
    && stableJson(a.pose?.normalized) === stableJson(b.pose?.normalized)
    && !errors.some((e) => ['items-pose-disagree', 'pose-conflict', 'truth-pose-missing', 'item-pose-invalid'].includes(e.code)),
  );
  const eligibility = {
    independentPhysicalBom: !fixtureMode && entry?.evidenceClass === 'independent-evidence' && entry.truth.independent,
    partNo: errors.length === 0,
    color: errors.length === 0 && a.items.size > 0,
    maskReviewed: Boolean(entry?.maskReview.complete),
    physicalScale: Boolean(entry?.scaleAnchor.valid && entry.scaleAnchor.sourceKind === 'physical-measure'),
    connection: Boolean(a.raw?.layers?.connection === true && b.raw?.layers?.connection === true && supported.connection),
    physicalBuild: Boolean(a.raw?.layers?.physicalBuild === true && b.raw?.layers?.physicalBuild === true && supported.physicalBuild),
    pose: Boolean(poseConsensus && errors.length === 0 && a.level === 'physical-build' && b.level === 'physical-build'
      && a.raw?.layers?.physicalBuild === true && b.raw?.layers?.physicalBuild === true && supported.physicalBuild),
    realPhotoRestoration: !fixtureMode && Boolean(supported.realPhotoRestoration),
    scoreEligible: errors.length === 0,
  };
  const admission = {
    eligible: errors.length === 0 && Boolean(reportObject),
    fixtureMode,
    realEvidence: errors.length === 0 && !fixtureMode,
    reason: errors.length === 0 ? (fixtureMode ? '协议夹具通过；不能作为独立实物证据' : '双录一致且公开证据闸门通过') : '存在错误或缺口，未准入',
  };

  let confirmedTruth = null;
  let scoring = null;
  let metrics = { partNo: null, partNoColor: null, pose: null };
  let prediction = { mode: predictions === null ? 'absent' : 'pending', bindingPreserved: null, bindingDigest: null, predictionDigest: null };
  if (admission.eligible) confirmedTruth = confirmed.confirmed;
  if (admission.eligible && predictions !== null) {
    const merged = mergeWithPredictions({
      manifest, predictions, objectId: objectIdAgreed, truth: confirmed.confirmed, fixtureMode, expectedModelSha, errors, warnings,
    });
    if (merged) {
      prediction = {
        mode: 'delegated',
        bindingPreserved: merged.bindingPreserved,
        bindingDigest: merged.bindingDigest,
        predictionDigest: merged.predictionDigest,
      };
      if (merged.ok) {
        scoring = merged.report;
        const metric = merged.report.caseMetrics?.[0]?.metrics ?? null;
        metrics = metric ? { partNo: metric.partNo, partNoColor: metric.partNoColor, pose: metric.pose } : metrics;
      }
    } else {
      prediction.mode = 'rejected';
    }
  } else if (predictions !== null) {
    prediction.mode = 'rejected';
    if (admission.eligible === false) warnings.push({ code: 'prediction-not-used', msg: '双录未准入时预测不参与真值构造，也不评分。' });
  }
  if (admission.eligible && predictions === null) {
    warnings.push({ code: 'truth-confirmed-without-prediction', msg: '双录已确认真值但未给预测；本次不评分，指标保持 null。' });
  }

  return {
    schema: AUDIT_SCHEMA,
    ok: errors.length === 0,
    errors,
    warnings,
    dataset: {
      id: isRecord(manifest) ? manifest.id ?? null : null,
      schema: isRecord(manifest) ? manifest.schema ?? null : null,
      validationOk: gate.validation.ok,
      leakageOk: gate.leakage.ok,
      devObjects: evidence?.summary.devObjects ?? null,
      holdoutObjectsExcluded: evidence?.summary.holdoutObjectsExcluded ?? null,
    },
    object: reportObject,
    admission,
    eligibility,
    channels: entry ? {
      maskReview: {
        status: entry.maskReview.complete ? 'complete' : 'incomplete',
        scoringPhotos: entry.maskReview.scoringPhotos,
        reviewed: entry.maskReview.reviewed,
        unreviewed: entry.maskReview.unreviewed,
      },
      scale: { status: entry.scaleAnchor.valid ? entry.scaleAnchor.sourceKind : 'missing-or-invalid', expectedDims: entry.scaleAnchor.expectedDims },
      connection: { status: supported.connection ? 'declared' : 'missing' },
      pose: { status: supported.physicalBuild ? 'physical-build-declared' : 'not-declared' },
    } : null,
    blind: [a.summary, b.summary],
    consensus: {
      itemRows: a.items.size,
      instances: a.instanceCount,
      matched: !errors.some((e) => [
        'items-disagree', 'items-pose-disagree', 'pose-conflict', 'blind-metadata-conflict',
        'layer-conflict', 'evidence-not-independent', 'evidence-bytes-not-independent',
      ].includes(e.code)),
      disagreements,
    },
    gaps: gaps.slice(0, MAX_CONFLICTS),
    confirmedTruth,
    prediction,
    scoring,
    metrics,
    policy: POLICY,
  };
}

const USAGE = `用法：
  node tools/structure-intake.mjs template
  node tools/structure-intake.mjs inspect --dataset <dev.json>
  node tools/structure-intake.mjs audit --dataset <dev.json> --record-a <a.json> --record-b <b.json> [--predictions <predicted-cases.json>] [--expected-model-sha <sha256>] [--fixture]

只读：不读照片字节、不读正式留出、不写文件；--fixture 只验构造协议，不升级为独立实物。`;

function parse(argv) {
  const [command, ...rest] = argv;
  const options = { command: command || 'help', dataset: null, recordA: null, recordB: null, predictions: null, expectedModelSha: null, fixture: false, unknown: [], duplicate: [] };
  const valueFlags = new Set(['--dataset', '--record-a', '--record-b', '--predictions', '--expected-model-sha']);
  const seen = new Set();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (valueFlags.has(arg)) {
      if (seen.has(arg)) options.duplicate.push(arg);
      seen.add(arg);
      const value = rest[++i];
      if (!value || value.startsWith('--')) {
        options.unknown.push(arg);
        continue;
      }
      if (arg === '--dataset') options.dataset = value;
      else if (arg === '--record-a') options.recordA = value;
      else if (arg === '--record-b') options.recordB = value;
      else if (arg === '--predictions') options.predictions = value;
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

function rejectDisallowed(options, allowed) {
  const flags = { dataset: '--dataset', recordA: '--record-a', recordB: '--record-b', predictions: '--predictions', expectedModelSha: '--expected-model-sha', fixture: '--fixture' };
  const bad = Object.entries(flags)
    .filter(([key]) => !allowed.includes(key) && (key === 'fixture' ? options.fixture : options[key] !== null))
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

function readJson(file) {
  return JSON.parse(fs.readFileSync(path.resolve(process.cwd(), file), 'utf8'));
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
    console.log(JSON.stringify(createIntakeTemplate(), null, 2));
    return 0;
  }
  if (options.command === 'inspect') {
    const rejected = rejectDisallowed(options, ['dataset']);
    if (rejected !== null) return rejected;
    if (!options.dataset) return usageError('inspect 需要 --dataset');
    try {
      return output(inspectIntake({ manifest: readJson(options.dataset) }));
    } catch {
      return output({ schema: INSPECT_SCHEMA, ok: false, errors: [issue('input-unreadable', '输入 JSON 无法读取或解析（不回显本地路径）')], availableSamples: [], policy: POLICY });
    }
  }
  if (options.command === 'audit') {
    const rejected = rejectDisallowed(options, ['dataset', 'recordA', 'recordB', 'predictions', 'expectedModelSha', 'fixture']);
    if (rejected !== null) return rejected;
    if (!options.dataset || !options.recordA || !options.recordB) return usageError('audit 需要 --dataset --record-a --record-b');
    try {
      const manifest = readJson(options.dataset);
      const recordA = readJson(options.recordA);
      const recordB = readJson(options.recordB);
      const predictions = options.predictions ? readJson(options.predictions) : null;
      return output(auditIntake({
        manifest, recordA, recordB, predictions,
        fixtureMode: options.fixture, expectedModelSha: options.expectedModelSha,
      }));
    } catch {
      return output({ schema: AUDIT_SCHEMA, ok: false, errors: [issue('input-unreadable', '输入 JSON 无法读取或解析（不回显本地路径）')], metrics: { partNo: null, partNoColor: null, pose: null }, policy: POLICY });
    }
  }
  return usageError(`未知命令：${options.command}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main();
}
