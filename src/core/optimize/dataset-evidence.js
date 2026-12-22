// 开发集证据分级（40B）：把「有什么证据、能报什么指标、还缺什么」做成可机器判定的报告。
//
// 这是 dataset/1 之上的**只读判定层**，不改变任何清单字段，也不替代 holdout 门禁：
//   · 只统计 split=dev 的对象；holdout 的对象、照片路径、真值来源、尺度说明一律不读进报告，
//     汇总里只保留一个计数 holdoutObjectsExcluded。
//   · 不按模型名硬编码，也不凭 truth.modelPath 推断独立实物真值：modelPath 只是模型文件引用，
//     独立证据必须由 sourceType + truth.level + truth.source 的独立来源共同成立。
//   · 所有判定只用现有 schema 字段（sourceType / photos / truth / expectedDims / scaleReferenceNote）。
//
// 与 dataset.js / holdout.js 同风格：不读文件、不联网、不抛异常，全部返回结构化结果。

import { TRUTH_LEVELS, isValidExpectedDims, objectSplitOf, photoSplitOf } from './dataset.js';

/** 证据类别：合成参考 / 实拍仅外观 / 独立实物证据 / 构造夹具 / 未知（非法来源）。 */
export const EVIDENCE_CLASSES = Object.freeze([
  'synthetic-reference',
  'real-appearance-only',
  'independent-evidence',
  'constructed-fixture',
  'unknown',
]);

export const EVIDENCE_CLASS_LABELS = Object.freeze({
  'synthetic-reference': '合成参考（几何回归）',
  'real-appearance-only': '实拍仅外观（无逐件真值）',
  'independent-evidence': '独立实物证据',
  'constructed-fixture': '构造夹具（协议回归）',
  unknown: '来源未知',
});

export const EVIDENCE_METRIC_LABELS = Object.freeze({
  process: '过程',
  appearance: '外观',
  perPart: '逐件',
  connection: '连接',
  physicalBuild: '实物拼搭',
  scale: '尺度',
  realPhotoRestoration: '真实照片还原',
});

/** 与 dataset.js 的 SCORING_PHOTO_KINDS 同口径：这些 kind 未审掩膜会污染分数。 */
const SCORING_PHOTO_KINDS = new Set(['exterior', 'bottom', 'detail', 'manual']);

/**
 * 独立来源的**正向约定**：只允许下列显式前缀表达「从实物清点/实测/拆解/拼搭验证」。
 * 用锚定正则而不是宽泛 contains：'unverified' 里的 verified、'manual-photo-set-without-part-bom'
 * 里的 manual、'未经实物清点' 里的 实物清点 都不得升级成独立证据。
 */
const INDEPENDENT_SOURCE_PATTERNS = [
  /^manual[-_\s]+(?:count|bom|inventory|measure(?:ment)?|disassembl\w*|build(?:[-_]?verif\w*)?)\b/i,
  /^physical[-_\s]+(?:count|inventory|measure(?:ment)?|disassembl\w*|build(?:[-_]?verif\w*)?)\b/i,
  /^human[-_\s]+(?:count|measure(?:ment)?|verif\w*)\b/i,
  /^(?:counted|measured|disassembled|verified)[-_\s]+from[-_\s]+(?:physical|real)[-_\s]*(?:object|unit|model|brick)?\b/i,
  /^实物(?:清点|实测|拆解|核对|拼搭)/,
  /^人工(?:清点|实测|核对|拼搭)/,
  /^拆解(?:清点|核对|实测)/,
];

/** 显式重建 / 渲染 / 合成 / 模型推导语义：即使紧跟 manual-count / 人工清点 也不算独立实物来源。 */
const MODEL_DERIVED_EVIDENCE_RE = /(?:synthetic|render(?:ed|ing)?|reconstruct(?:ed|ion)?|known[-_\s]*model|from[-_\s]*model|model[-_\s]*derived|derived[-_\s]*from[-_\s]*model|reverse[-_\s]*engineer|合成|渲染|重建|反推|模型推导|模型反推|据模型|从模型)/i;

/** 否定/待办语义：命中即拒绝，即便同时含有正向词（如「未经实物清点」「尚未人工实测」）。 */
const NEGATIVE_EVIDENCE_RE = /(?:未经|尚未|待测|待实测|待人工|待核|未|无|缺)|(?:^|[^A-Za-z])(?:unverified|uncounted|unmeasured|unconfirmed|unsourced|not|without|no|pending|missing|to[-_]be)(?:$|[^A-Za-z])/i;

/** 尺度来源：同样用显式正则；合成模型推导与实物实测必须分开，未注明/不明不升级。 */
const SYNTHETIC_SCALE_RE = /(?:synthetic[-_\s]*(?:render|model)|render(?:ed)?[-_\s]*(?:of|from)[-_\s]*known[-_\s]*model|known[-_\s]*model|from[-_\s]*model|model[-_\s]*derived|derived[-_\s]*from[-_\s]*model|合成|渲染|模型推导)/i;
const PHYSICAL_SCALE_RE = /(?:1\s*[×x]\s*2\s*(?:标尺|砖)|标尺(?:同框|并排|实测|测量)|人工实测|实测三轴|量尺|caliper|tape\s*measure|measured\s+from\s+(?:physical|real)|physical\s+measure)/i;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const levelIndex = (level) => TRUTH_LEVELS.indexOf(level);
const rankAtLeast = (level, min) => levelIndex(level) >= 0 && levelIndex(level) >= levelIndex(min);

/** 缺失项字典：code → 中文标签与可执行的下一步（下一步只指文档与动作，不含任何留出内容）。 */
const GAP_LIBRARY = Object.freeze({
  'mask-review-incomplete': {
    label: '人工掩膜复核未完成',
    nextStep: '按 docs/eval-dataset-collection-checklist.md §3 逐张确认掩膜；四项都过才把 maskReviewed 置 true，禁止未审直接改写。',
  },
  'scale-anchor-missing': {
    label: '缺合法 expectedDims',
    nextStep: '补同框 1×2 标尺照或人工实测三轴，按 §3.4 写 expectedDims + scaleReferenceNote；未补前不得报 scale-passed。',
  },
  'scale-anchor-invalid': {
    label: 'expectedDims 形状非法',
    nextStep: '把三轴改成数值且 > 0（xStuds/zStuds/yPlates），不要写字符串尺寸；错误字段会报 expected-dims-invalid。',
  },
  'scale-anchor-undocumented': {
    label: '尺度锚来源未注明',
    nextStep: 'scaleReferenceNote 为空时该锚只能是「未注明声明」；按 §3.4 补同框 1×2 标尺照或人工实测三轴并写明实物来源，未写明前不得据此报 scale-passed。',
  },
  'scale-source-not-physical': {
    label: '尺度来源不是实物独立来源（合成推导 / 否定待测 / 未注明具体来源）',
    nextStep: 'scaleReferenceNote 命中合成推导、或含尚未/未经/待测等否定待测语义、或写得不明确；需补同框 1×2 标尺照或人工实测三轴并写明已完成的实物来源，否则不能报 scale / 真实照片还原。',
  },
  'truth-bom-missing': {
    label: '缺逐件 BOM 真值',
    nextStep: '按 §4.1 从实物清点件号/颜色/数量并在 truth.source 写明清点来源，再把 truth.level 升到 part-bom。',
  },
  'connection-truth-missing': {
    label: '缺连接图真值',
    nextStep: '按 §4.2 补 edges/subAssembly/movable 并在 truth.source 写明连接依据，再把 truth.level 升到 connection-graph。',
  },
  'physical-build-missing': {
    label: '缺实物拼搭验证',
    nextStep: '按 §4.3 真的按步骤拼过一遍并留记录，才把 truth.level 升到 physical-build。',
  },
  'independent-truth-source-missing': {
    label: '真值来源不足以证明独立实物证据',
    nextStep: 'truth.source 必须显式写成 manual-count-from-physical-object / physical-inventory / 实物清点 / 人工实测 这类正向约定；unverified、manual-photo-set-without-part-bom、未经实物清点、modelPath 或重建参考都不升级。',
  },
  'real-photo-evidence-missing': {
    label: '不能支撑真实照片还原结论',
    nextStep: '采集 real-photo 样本并补独立 BOM/连接/拼搭真值；合成参考只用于几何回归，不能外推到真实照片。',
  },
});

const gapOf = (code) => ({ code, label: GAP_LIBRARY[code].label, nextStep: GAP_LIBRARY[code].nextStep });

const photosOfDev = (object) => {
  if (!Array.isArray(object.photos)) return [];
  return object.photos.filter((photo) => isPlainObject(photo) && photoSplitOf(object, photo) === 'dev');
};

const photoIdOf = (photo) => (nonEmpty(photo.id) ? photo.id : '(无 id)');

/** 真值来源必须命中正向约定且不含否定语义；宽泛 contains 一律不采用。 */
const isIndependentSource = (truth) => {
  const source = nonEmpty(truth?.source) ? truth.source.trim() : '';
  if (!source) return false;
  if (NEGATIVE_EVIDENCE_RE.test(source)) return false;
  if (MODEL_DERIVED_EVIDENCE_RE.test(source)) return false;
  return INDEPENDENT_SOURCE_PATTERNS.some((pattern) => pattern.test(source));
};

/** 独立证据成立条件：真实来源 + 等级≥part-bom + 来源明确不是模型推导。modelPath 不参与。 */
const hasIndependentTruth = (object, level) => {
  if (!['real-photo', 'real-manual'].includes(object.sourceType)) return false;
  if (!rankAtLeast(level, 'part-bom')) return false;
  return isIndependentSource(object.truth);
};

const evidenceClassOf = (object, level) => {
  if (object.sourceType === 'synthetic-render') return 'synthetic-reference';
  if (object.sourceType === 'constructed-fixture') return 'constructed-fixture';
  if (object.sourceType === 'real-photo' || object.sourceType === 'real-manual') {
    return hasIndependentTruth(object, level) ? 'independent-evidence' : 'real-appearance-only';
  }
  return 'unknown';
};

const maskReviewOf = (photos) => {
  const scoring = photos.filter((photo) => SCORING_PHOTO_KINDS.has(photo.kind));
  const reviewedIds = scoring.filter((photo) => photo.maskReviewed === true).map(photoIdOf);
  const unreviewedIds = scoring.filter((photo) => photo.maskReviewed !== true).map(photoIdOf);
  return {
    scoringPhotos: scoring.length,
    reviewed: reviewedIds.length,
    unreviewed: unreviewedIds.length,
    reviewedPhotoIds: reviewedIds,
    unreviewedPhotoIds: unreviewedIds,
    complete: scoring.length > 0 && unreviewedIds.length === 0,
  };
};

const scaleAnchorOf = (object) => {
  const raw = object.expectedDims;
  const present = raw !== undefined && raw !== null;
  const valid = present && isValidExpectedDims(raw);
  const note = nonEmpty(object.scaleReferenceNote) ? object.scaleReferenceNote.trim() : '';
  // 尺度说明的否定/待测语义一票否决；模型推导仍归 synthetic-derived（本来就不能报真实尺度）。
  const blocked = NEGATIVE_EVIDENCE_RE.test(note);
  const sourceKind = !valid
    ? null
    : blocked
      ? 'unspecified'
      : SYNTHETIC_SCALE_RE.test(note)
        ? 'synthetic-derived'
        : PHYSICAL_SCALE_RE.test(note)
          ? 'physical-measure'
          : 'unspecified';
  return {
    present,
    valid,
    expectedDims: valid ? { ...raw } : null,
    scaleReferenceNote: note || null,
    provenance: !valid ? 'missing' : (note ? 'documented' : 'undocumented'),
    sourceKind,
    documented: valid && note !== '',
  };
};

const supportedMetricsOf = ({ level, evidenceClass, sourceType, photos, mask, scale }) => {
  const hasAppearance = photos.some((photo) => photo.role === 'appearance');
  const physicalScale = scale.sourceKind === 'physical-measure';
  return {
    process: photos.length > 0,
    appearance: rankAtLeast(level, 'appearance-only') && hasAppearance,
    perPart: rankAtLeast(level, 'part-bom'),
    connection: rankAtLeast(level, 'connection-graph'),
    physicalBuild: rankAtLeast(level, 'physical-build'),
    // 合成参考可以用已知模型推导尺度做几何回归；真实对象的尺度指标必须有实物来源。
    scale: scale.valid && (physicalScale || (evidenceClass === 'synthetic-reference' && scale.documented)),
    // 真实照片还原结论的门槛最高：独立实物真值 + 掩膜全审 + 明确实物尺度来源。
    realPhotoRestoration: evidenceClass === 'independent-evidence' && sourceType === 'real-photo'
      && mask.complete && physicalScale && hasAppearance,
  };
};

const gapsOf = ({ sourceType, evidenceClass, level, independent, mask, scale }) => {
  const gaps = [];
  if (mask.unreviewed > 0) gaps.push(gapOf('mask-review-incomplete'));
  if (!scale.present) gaps.push(gapOf('scale-anchor-missing'));
  else if (!scale.valid) gaps.push(gapOf('scale-anchor-invalid'));
  else if (!scale.scaleReferenceNote) gaps.push(gapOf('scale-anchor-undocumented'));
  else if (['real-photo', 'real-manual'].includes(sourceType) && scale.sourceKind !== 'physical-measure') {
    gaps.push(gapOf('scale-source-not-physical'));
  }

  if (!rankAtLeast(level, 'part-bom')) gaps.push(gapOf('truth-bom-missing'));
  else if (!rankAtLeast(level, 'connection-graph')) gaps.push(gapOf('connection-truth-missing'));
  else if (!rankAtLeast(level, 'physical-build')) gaps.push(gapOf('physical-build-missing'));

  if (['real-photo', 'real-manual'].includes(sourceType)
      && rankAtLeast(level, 'part-bom') && !independent) {
    gaps.push(gapOf('independent-truth-source-missing'));
  }
  if (evidenceClass === 'synthetic-reference' || evidenceClass === 'constructed-fixture' || evidenceClass === 'unknown') {
    gaps.push(gapOf('real-photo-evidence-missing'));
  }
  return gaps;
};

/**
 * 生成开发集证据报告。
 *
 * @returns {{objects: object[], summary: object}} 仅含 dev 对象；holdout 只以计数出现。
 */
export function buildEvidenceReport(manifest) {
  const all = isPlainObject(manifest) && Array.isArray(manifest.objects)
    ? manifest.objects.filter(isPlainObject)
    : [];
  const devObjects = all.filter((object) => objectSplitOf(object) === 'dev');
  const holdoutObjectsExcluded = all.filter((object) => objectSplitOf(object) === 'holdout').length;

  const byEvidenceClass = {};
  for (const key of EVIDENCE_CLASSES) byEvidenceClass[key] = 0;
  const truthLevels = {};
  for (const key of TRUTH_LEVELS) truthLevels[key] = 0;
  const summaryMetrics = {
    process: 0, appearance: 0, perPart: 0, connection: 0,
    physicalBuild: 0, scale: 0, realPhotoRestoration: 0,
  };
  const maskTotals = { scoringPhotos: 0, reviewed: 0, unreviewed: 0, objectsComplete: 0, objectsIncomplete: 0 };
  const scaleTotals = { valid: 0, invalid: 0, missing: 0, documented: 0, undocumented: 0 };
  const gapCounts = new Map();

  const objects = devObjects.map((object) => {
    const truth = isPlainObject(object.truth) ? object.truth : null;
    const level = TRUTH_LEVELS.includes(truth?.level) ? truth.level : 'none';
    const evidenceClass = evidenceClassOf(object, level);
    const independent = evidenceClass === 'independent-evidence';
    const photos = photosOfDev(object);
    const mask = maskReviewOf(photos);
    const scale = scaleAnchorOf(object);
    const metrics = supportedMetricsOf({ level, evidenceClass, sourceType: object.sourceType, photos, mask, scale });
    const gaps = gapsOf({ sourceType: object.sourceType, evidenceClass, level, independent, mask, scale });

    byEvidenceClass[evidenceClass] += 1;
    truthLevels[level] += 1;
    for (const key of Object.keys(summaryMetrics)) if (metrics[key]) summaryMetrics[key] += 1;
    maskTotals.scoringPhotos += mask.scoringPhotos;
    maskTotals.reviewed += mask.reviewed;
    maskTotals.unreviewed += mask.unreviewed;
    if (mask.complete) maskTotals.objectsComplete += 1;
    else maskTotals.objectsIncomplete += 1;
    if (!scale.present) scaleTotals.missing += 1;
    else if (!scale.valid) scaleTotals.invalid += 1;
    else if (scale.documented) scaleTotals.documented += 1;
    else scaleTotals.undocumented += 1;
    scaleTotals.valid += scale.valid ? 1 : 0;
    for (const gap of gaps) {
      if (!gapCounts.has(gap.code)) gapCounts.set(gap.code, { ...gap, count: 0 });
      gapCounts.get(gap.code).count += 1;
    }

    return {
      objectId: nonEmpty(object.objectId) ? object.objectId : '(无 objectId)',
      split: 'dev',
      sourceType: object.sourceType ?? null,
      evidenceClass,
      evidenceClassLabel: EVIDENCE_CLASS_LABELS[evidenceClass],
      truth: {
        level,
        source: nonEmpty(truth?.source) ? truth.source.trim() : '',
        independent,
        // 只输出「是否引用了 modelPath」，不输出路径本身，也不把它当证据。
        modelPathReferenced: nonEmpty(truth?.modelPath),
      },
      maskReview: mask,
      scaleAnchor: scale,
      supportedMetrics: metrics,
      gapCodes: gaps.map((gap) => gap.code),
      gaps,
    };
  });

  return {
    objects,
    summary: {
      devObjects: objects.length,
      holdoutObjectsExcluded,
      byEvidenceClass,
      truthLevels,
      maskReview: maskTotals,
      scaleAnchors: scaleTotals,
      supportedMetrics: summaryMetrics,
      gaps: [...gapCounts.values()].sort((a, b) => a.code.localeCompare(b.code)),
    },
  };
}
