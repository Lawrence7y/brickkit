// 独立评测数据框架（PRD S03）：清单字段校验、开发/留出分组、分组泄漏检查、
// 覆盖率统计，以及「优化器能看到什么」的可见范围裁剪。
//
// 四条不可让步的产品语义（docs/PRD-照片精确还原与自动闭环-20261117.md §S03）：
//   1) 留出（holdout）照片与真值细节不进入优化器 —— 见 optimizerView / assertNoHoldoutLeak；
//   2) 同一实物的外观/拆解/说明书属于同一数据组，换颜色/换机位不得跨集合 —— 见 detectGroupLeakage；
//   3) 合成基准不得标成真实照片 —— 见 validateDataset 的 synthetic-labeled-real-photo；
//   4) 真实数据不足时明确输出 real-data-pending，不假装有数据 —— 见 summarizeCoverage。
//
// 字段规范：docs/eval-dataset-schema.md
// 人工采集清单：docs/eval-dataset-collection-checklist.md
// 默认开发夹具：bench/fixtures/dataset.dev.v1.json
// 本模块只做纯数据判定：不读文件、不联网、不抛异常，全部返回结构化结果。

/** 清单 schema 版本号；不匹配即拒绝，避免新旧字段语义混用 */
export const DATASET_SCHEMA = 'brickkit-eval-dataset/1';

/** 四类数据来源；彼此不能冒充（合成基准不能标成 real-photo） */
export const SOURCE_TYPES = Object.freeze(['real-photo', 'real-manual', 'synthetic-render', 'constructed-fixture']);

/** 两个数据集合；同一实物只能整体落在一个集合里 */
export const SPLITS = Object.freeze(['dev', 'holdout']);

/** 真值等级，从「无真值」到「实物拼搭验证」逐级增强 */
export const TRUTH_LEVELS = Object.freeze(['none', 'appearance-only', 'part-bom', 'connection-graph', 'physical-build']);

/** 照片角色：外观 / 拆解 / 说明书 / 细节；只有 appearance 对优化器可见 */
export const PHOTO_ROLES = Object.freeze(['appearance', 'exploded', 'manual', 'detail']);

/** 参与打分判定的照片 kind：这些照片掩膜未审核会直接污染分数，必须报警 */
const SCORING_PHOTO_KINDS = Object.freeze(['exterior', 'bottom', 'detail', 'manual']);

/** 「实拍」字样探测词，大小写不敏感；合成基准里出现任意一个即视为冒充真实照片 */
const REAL_PHOTO_HINTS = Object.freeze(['real-photo', 'real photo', 'real_photo', '实拍']);

const SHA256_RE = /^[0-9a-f]{64}$/i;

/** 优化器可见照片只透出这些字段：刻意不含 note / truthPath 等真值线索 */
const PHOTO_VIEW_FIELDS = Object.freeze(['id', 'file', 'kind', 'azimuth', 'elevation', 'roll', 'poseSource', 'sha256']);

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

/** `expectedDims` 的三轴字段名（与 src/core/convert/scale-gate.js 的 AXES 同口径）。 */
export const EXPECTED_DIMS_AXES = Object.freeze(['xStuds', 'zStuds', 'yPlates']);

/**
 * `expectedDims` 的**严格**形状判定：三轴都必须是「数值且 > 0」。
 *
 * 为什么不用 `normalizeDims` 一个函数包办：那个函数为了让 CLI / 照片反解这类来源可用，
 * 内部会 `Number(v)`，于是 `"10"` 也会被接受。清单是**长期的真值台账**，字符串尺寸是录入错误
 * （人工/脚本拼接、导出再导入时类型漂移），必须当场报 error，不能靠类型转换把它洗成合法值。
 *
 * @returns {boolean} true 表示三轴齐全、都是正数
 */
export function isValidExpectedDims(dims) {
  if (!isPlainObject(dims)) return false;
  return EXPECTED_DIMS_AXES.every((key) => isFiniteNumber(dims[key]) && dims[key] > 0);
}

const describe = (v) => {
  if (v === null) return 'null';
  if (v === undefined) return '缺失';
  if (Array.isArray(v)) return '数组';
  if (typeof v === 'object') return '对象';
  if (typeof v === 'string') return v === '' ? '空字符串' : `「${v.length > 24 ? `${v.slice(0, 24)}…` : v}」`;
  return String(v);
};

const zeroBuckets = (keys) => {
  const out = {};
  for (const key of keys) out[key] = { objects: 0, photos: 0 };
  return out;
};

const bucketOf = (map, key) => {
  const k = isNonEmptyString(key) ? key : 'unknown';
  if (!map[k]) map[k] = { objects: 0, photos: 0 };
  return map[k];
};

const objectsOf = (manifest) => {
  if (!isPlainObject(manifest) || !Array.isArray(manifest.objects)) return [];
  return manifest.objects.filter(isPlainObject);
};

const photosOf = (object) => (Array.isArray(object.photos) ? object.photos.filter(isPlainObject) : []);

const photoIdOf = (photo) => (isNonEmptyString(photo.id) ? photo.id : '(无 id)');
const objectIdOf = (object) => (isNonEmptyString(object.objectId) ? object.objectId : '(无 objectId)');

/** 对象级分组；非法或缺失返回 null（由 validateDataset 报 split-invalid） */
export function objectSplitOf(object) {
  return isPlainObject(object) && SPLITS.includes(object.split) ? object.split : null;
}

/** 照片的有效分组：照片级 split 覆盖对象级默认；非法覆盖值退回对象级 */
export function photoSplitOf(object, photo) {
  if (isPlainObject(photo) && SPLITS.includes(photo.split)) return photo.split;
  return objectSplitOf(object);
}

/**
 * 校验评测清单结构。
 * @returns {{ok: boolean, errors: Array<{code: string, msg: string, path: string}>,
 *            warnings: Array<{code: string, msg: string, path: string}>,
 *            stats: {objects: number, photos: number, bySplit: object, bySourceType: object}}}
 */
export function validateDataset(manifest) {
  const errors = [];
  const warnings = [];
  const err = (code, msg, path) => errors.push({ code, msg, path });
  const warn = (code, msg, path) => warnings.push({ code, msg, path });

  const stats = {
    objects: 0,
    photos: 0,
    bySplit: zeroBuckets(SPLITS),
    bySourceType: zeroBuckets(SOURCE_TYPES),
  };

  if (!isPlainObject(manifest)) {
    err('schema-missing', `清单必须是 JSON 对象（收到 ${describe(manifest)}）`, '');
    return { ok: false, errors, warnings, stats };
  }

  if (!isNonEmptyString(manifest.schema)) {
    err('schema-missing', `缺少 schema 字段，应为「${DATASET_SCHEMA}」`, 'schema');
  } else if (manifest.schema !== DATASET_SCHEMA) {
    err('schema-unsupported', `不支持的 schema「${manifest.schema}」，本框架只认「${DATASET_SCHEMA}」`, 'schema');
  }

  if (manifest.objects === undefined || manifest.objects === null) {
    err('objects-missing', '缺少 objects 数组：清单至少要登记一个对象', 'objects');
    return { ok: false, errors, warnings, stats };
  }
  if (!Array.isArray(manifest.objects)) {
    err('object-not-array', `objects 必须是数组（收到 ${describe(manifest.objects)}）`, 'objects');
    return { ok: false, errors, warnings, stats };
  }

  const seenObjectIds = new Map();
  const familySplits = new Map();

  manifest.objects.forEach((object, i) => {
    const op = `objects[${i}]`;
    if (!isPlainObject(object)) {
      err('object-not-array', `${op} 必须是对象（收到 ${describe(object)}）`, op);
      return;
    }
    stats.objects += 1;

    const objectId = isNonEmptyString(object.objectId) ? object.objectId : null;
    if (!objectId) {
      err('object-id-missing', `${op} 缺少 objectId：对象唯一标识是固定评测分母的锚点`, `${op}.objectId`);
    } else if (seenObjectIds.has(objectId)) {
      err('object-id-duplicate', `objectId「${objectId}」重复登记（首次出现于 objects[${seenObjectIds.get(objectId)}]）：同一对象只能登记一次`, `${op}.objectId`);
    } else {
      seenObjectIds.set(objectId, i);
    }

    if (!isNonEmptyString(object.familyId)) {
      err('family-id-missing', `${op} 缺少 familyId：同一实物的外观/拆解/说明书/换色重拍必须共用 familyId，否则泄漏检查失效`, `${op}.familyId`);
    }

    const sourceTypeValid = SOURCE_TYPES.includes(object.sourceType);
    if (!sourceTypeValid) {
      err('source-type-invalid', `${op}.sourceType 必须是 ${SOURCE_TYPES.join(' / ')} 之一（收到 ${describe(object.sourceType)}）`, `${op}.sourceType`);
    }

    const objectSplit = objectSplitOf(object);
    if (!objectSplit) {
      err('split-invalid', `${op}.split 必须是 ${SPLITS.join(' / ')} 之一（收到 ${describe(object.split)}）`, `${op}.split`);
    }

    const truth = isPlainObject(object.truth) ? object.truth : null;
    if (!truth) {
      err('truth-level-invalid', `${op} 缺少 truth.level：没有真值也必须显式写 { "level": "none", "source": "无逐件真值（待采集）" }`, `${op}.truth`);
      err('truth-source-missing', `${op} 缺少 truth.source：真值来源（含「无真值」的理由）必填`, `${op}.truth.source`);
    } else {
      if (!TRUTH_LEVELS.includes(truth.level)) {
        err('truth-level-invalid', `${op}.truth.level 必须是 ${TRUTH_LEVELS.join(' / ')} 之一（收到 ${describe(truth.level)}）`, `${op}.truth.level`);
      }
      if (!isNonEmptyString(truth.source)) {
        err('truth-source-missing', `${op}.truth.source 必填：真值来源或「无真值」的说明都要写明`, `${op}.truth.source`);
      }
    }

    // 绝对尺度锚（可选）：只做「形状是否可被 scale gate 消费」的校验，不猜尺寸。
    // 缺失是允许的（真值对象可能尚未量尺），但一旦写了就必须三轴齐全且 > 0——
    // 半截锚点会让 evaluateScaleGate 静默 skipped，被读成「尺度没问题」。
    // 「有没有写明来源」不在这里升级成 warning（那会改变既有清单的 warnings 集合），
    // 由 summarizeScaleAnchors 的 provenance 字段如实标出。
    if (object.expectedDims !== undefined && object.expectedDims !== null) {
      if (!isValidExpectedDims(object.expectedDims)) {
        err('expected-dims-invalid', `${op}.expectedDims 必须是 {xStuds,zStuds,yPlates} 且每轴为正数（收到 ${describe(object.expectedDims)}）`, `${op}.expectedDims`);
      }
    }

    // 合成基准冒充真实照片：扫 truth.source / note / familyId 三个字段里的「实拍」字样
    if (object.sourceType === 'synthetic-render') {
      const probes = [
        ['truth.source', truth ? truth.source : undefined],
        ['note', object.note],
        ['familyId', object.familyId],
      ];
      const hits = probes
        .filter(([, value]) => typeof value === 'string' && REAL_PHOTO_HINTS.some((hint) => value.toLowerCase().includes(hint)))
        .map(([field]) => field);
      if (hits.length > 0) {
        err('synthetic-labeled-real-photo', `${op} 标为 synthetic-render，但 ${hits.join('、')} 里出现 real-photo / real photo / 实拍 字样：合成基准必须标 synthetic-render，不能冒充真实照片`, op);
      }
    }

    const photos = Array.isArray(object.photos) ? object.photos : null;
    if (!photos || photos.length === 0) {
      err('photos-empty', `${op}.photos 必须是非空数组：没有照片的对象不能当评测样本登记`, `${op}.photos`);
    } else {
      const seenPhotoIds = new Set();
      photos.forEach((photo, j) => {
        const pp = `${op}.photos[${j}]`;
        if (!isPlainObject(photo)) {
          err('photo-file-missing', `${pp} 必须是对象且必须给 file（收到 ${describe(photo)}）`, `${pp}.file`);
          return;
        }
        stats.photos += 1;

        if (isNonEmptyString(photo.id)) {
          if (seenPhotoIds.has(photo.id)) {
            err('photo-id-duplicate', `${pp}.id「${photo.id}」在同一对象内重复：照片 id 必须在同一实物内唯一`, `${pp}.id`);
          } else {
            seenPhotoIds.add(photo.id);
          }
        }

        if (!isNonEmptyString(photo.file)) {
          err('photo-file-missing', `${pp}.file 为空：必须登记照片文件路径（相对仓库根）`, `${pp}.file`);
        }

        if (!isFiniteNumber(photo.azimuth) || !isFiniteNumber(photo.elevation)) {
          err('photo-pose-missing', `${pp} 机位不可用：azimuth/elevation 必须是有限数（收到 azimuth=${describe(photo.azimuth)}、elevation=${describe(photo.elevation)}）`, `${pp}.azimuth`);
        }

        if (photo.sha256 !== undefined && photo.sha256 !== null && !SHA256_RE.test(String(photo.sha256))) {
          err('photo-sha256-invalid', `${pp}.sha256 必须是 64 位十六进制串（收到 ${describe(photo.sha256)}）`, `${pp}.sha256`);
        }

        // 诚实告警（不是 error：缺字段不阻断登记，但结论强度会因此下降，必须显式说出来）：
        //   · 缺 kind → 「这张照片是否参与打分/姿态判定」不明确，下游只能猜默认值；
        //   · 缺 sha256 → 跨 split 的同图泄漏检查（duplicate-photo-hash-across-splits）对这张图失效。
        if (!isNonEmptyString(photo.kind)) {
          warn('photo-kind-missing', `${pp}（${photoIdOf(photo)}）缺少 kind：是否参与打分/姿态判定将不明确`, `${pp}.kind`);
        }
        if (photo.sha256 === undefined || photo.sha256 === null || photo.sha256 === '') {
          warn('leakage-check-weakened', `${pp}（${photoIdOf(photo)}）缺少 sha256：跨 split 图片泄漏检查对这张图失效`, `${pp}.sha256`);
        }

        if (photo.split !== undefined && !SPLITS.includes(photo.split)) {
          err('split-invalid', `${pp}.split 覆盖值必须是 ${SPLITS.join(' / ')} 之一（收到 ${describe(photo.split)}）`, `${pp}.split`);
        }

        if (photo.maskReviewed !== true && SCORING_PHOTO_KINDS.includes(photo.kind)) {
          warn('mask-not-reviewed', `${pp}（${photoIdOf(photo)}）kind=${photo.kind} 参与打分，但 maskReviewed 不是 true：未人工审核的掩膜会把静默失败变成假分数`, `${pp}.maskReviewed`);
        }

        const photoSplit = photoSplitOf(object, photo);
        bucketOf(stats.bySplit, photoSplit || 'unknown').photos += 1;
        bucketOf(stats.bySourceType, sourceTypeValid ? object.sourceType : 'unknown').photos += 1;
      });
    }

    if (objectSplit === 'holdout' && truth && truth.level === 'none') {
      warn('holdout-without-truth', `${op} 是留出对象却没有真值（truth.level 为 none）：留出集至少要能报外观指标，否则无法判定优化器是否过拟合`, `${op}.truth.level`);
    }

    bucketOf(stats.bySplit, objectSplit || 'unknown').objects += 1;
    bucketOf(stats.bySourceType, sourceTypeValid ? object.sourceType : 'unknown').objects += 1;

    if (isNonEmptyString(object.familyId) && objectSplit) {
      if (!familySplits.has(object.familyId)) familySplits.set(object.familyId, new Map());
      const bySplit = familySplits.get(object.familyId);
      if (!bySplit.has(objectSplit)) bySplit.set(objectSplit, []);
      bySplit.get(objectSplit).push(objectId || `objects[${i}]`);
    }
  });

  for (const [familyId, bySplit] of familySplits) {
    if (bySplit.size < 2) continue;
    const involved = [...bySplit.values()].flat();
    warn('dev-holdout-same-family', `familyId「${familyId}」的对象同时出现在 ${[...bySplit.keys()].join(' 与 ')}（${involved.join('、')}）：同一实物的外观/拆解/说明书必须只进一个集合，这已经是泄漏`, `familyId:${familyId}`);
  }

  return { ok: errors.length === 0, errors, warnings, stats };
}

/**
 * 分组泄漏检查：同一实物跨集合、同一张图跨集合、对象级与照片级分组冲突、
 * 留出真值文件被 dev 侧引用。
 * @returns {{leaks: Array<{code: string, objectId: string, groups: string[], detail: string}>, ok: boolean}}
 */
export function detectGroupLeakage(manifest) {
  const leaks = [];
  const objects = objectsOf(manifest);

  // 1) 同一 familyId 跨 dev/holdout
  const familySplits = new Map();
  for (const object of objects) {
    const split = objectSplitOf(object);
    if (!isNonEmptyString(object.familyId) || !split) continue;
    if (!familySplits.has(object.familyId)) familySplits.set(object.familyId, new Map());
    const bySplit = familySplits.get(object.familyId);
    if (!bySplit.has(split)) bySplit.set(split, []);
    bySplit.get(split).push(objectIdOf(object));
  }
  for (const [familyId, bySplit] of familySplits) {
    if (bySplit.size < 2) continue;
    const devIds = bySplit.get('dev') || [];
    const holdoutIds = bySplit.get('holdout') || [];
    leaks.push({
      code: 'family-split-leak',
      objectId: holdoutIds[0] || devIds[0] || '(无 objectId)',
      groups: [...devIds, ...holdoutIds],
      detail: `familyId「${familyId}」同时出现在 ${[...bySplit.keys()].join(' / ')}：同一实物的外观、拆解、说明书、换颜色/换机位重拍都属于同一数据组，必须整体进同一集合（dev：${devIds.join('、') || '空'}；holdout：${holdoutIds.join('、') || '空'}）`,
    });
  }

  // 2) 同一 sha256（同一张图）跨集合
  const byHash = new Map();
  for (const object of objects) {
    for (const photo of photosOf(object)) {
      if (!isNonEmptyString(photo.sha256)) continue;
      const key = photo.sha256.trim().toLowerCase();
      if (!byHash.has(key)) byHash.set(key, []);
      byHash.get(key).push({ objectId: objectIdOf(object), photoId: photoIdOf(photo), split: photoSplitOf(object, photo) || 'unknown' });
    }
  }
  for (const [hash, refs] of byHash) {
    const splits = new Set(refs.map((r) => r.split));
    if (splits.size < 2) continue;
    const cross = refs.filter((r) => r.split !== refs[0].split);
    leaks.push({
      code: 'duplicate-photo-hash-across-splits',
      objectId: cross[0].objectId,
      groups: refs.map((r) => `${r.objectId}/${r.photoId}`),
      detail: `照片字节完全相同（sha256 ${hash.slice(0, 12)}…）却分布在 ${[...splits].join(' / ')}：同一张图既当开发素材又当留出题，等于把答案提前交给优化器`,
    });
  }

  // 3a) 同一 objectId 被登记到两个集合
  const idSplits = new Map();
  for (const object of objects) {
    const split = objectSplitOf(object);
    if (!isNonEmptyString(object.objectId) || !split) continue;
    if (!idSplits.has(object.objectId)) idSplits.set(object.objectId, new Set());
    idSplits.get(object.objectId).add(split);
  }
  for (const [objectId, splits] of idSplits) {
    if (splits.size < 2) continue;
    leaks.push({
      code: 'object-split-conflict',
      objectId,
      groups: [...splits],
      detail: `objectId「${objectId}」被登记到 ${[...splits].join(' / ')} 两个集合：对象级分组自相矛盾`,
    });
  }

  // 3b) 对象级 split 与照片级 split 冲突
  for (const object of objects) {
    const objectSplit = objectSplitOf(object);
    if (!objectSplit) continue;
    const conflicts = photosOf(object).filter((photo) => SPLITS.includes(photo.split) && photo.split !== objectSplit);
    if (conflicts.length === 0) continue;
    const conflictSplits = [...new Set(conflicts.map((photo) => photo.split))];
    leaks.push({
      code: 'object-split-conflict',
      objectId: objectIdOf(object),
      groups: [objectSplit, ...conflictSplits],
      detail: `对象级 split 为 ${objectSplit}，但照片 ${conflicts.map(photoIdOf).join('、')} 被单独标成 ${conflictSplits.join(' / ')}：同一实物的照片不能跨集合`,
    });
  }

  // 4) 留出对象的真值文件同时被 dev 侧引用
  const devRefs = new Set();
  const holdoutRefs = new Map();
  for (const object of objects) {
    const split = objectSplitOf(object);
    if (!split) continue;
    const truth = isPlainObject(object.truth) ? object.truth : null;
    const modelPath = truth && isNonEmptyString(truth.modelPath) ? truth.modelPath.trim() : null;
    if (split === 'dev') {
      if (modelPath) devRefs.add(modelPath);
      for (const photo of photosOf(object)) {
        if (isNonEmptyString(photo.file)) devRefs.add(photo.file.trim());
      }
    } else if (modelPath && !holdoutRefs.has(modelPath)) {
      holdoutRefs.set(modelPath, objectIdOf(object));
    }
  }
  for (const [modelPath, objectId] of holdoutRefs) {
    if (!devRefs.has(modelPath)) continue;
    leaks.push({
      code: 'truth-in-holdout-exposed',
      objectId,
      groups: [modelPath],
      detail: `留出对象「${objectId}」的真值文件「${modelPath}」同时也被 dev 对象引用：若 dev 侧就是同一份模型，留出真值等于已经泄漏给优化器，需人工确认两者是否真的同一份数据`,
    });
  }

  return { leaks, ok: leaks.length === 0 };
}

const pickPhotoView = (photo, split) => {
  const out = {};
  for (const field of PHOTO_VIEW_FIELDS) {
    if (photo[field] !== undefined) out[field] = photo[field];
  }
  out.split = split;
  out.role = photo.role;
  return out;
};

const truthPreview = (object, split) => {
  if (split !== 'dev') return null;
  const truth = isPlainObject(object.truth) ? object.truth : null;
  if (!truth || !TRUTH_LEVELS.includes(truth.level) || truth.level === 'none') return null;
  return { level: truth.level, source: isNonEmptyString(truth.source) ? truth.source : '' };
};

/**
 * 优化器可见范围：只给「dev 对象的 appearance 照片」和精简真值。
 * 留出对象一律拒绝（不能被以 dev 身份拿到），留出/无真值时 truth 为 null。
 * @returns {{ok: boolean, photos: object[], withheld: {count: number, ids: string[]},
 *            truth: null|{level: string, source: string}, reasons: string[]}}
 */
export function optimizerView(manifest, options = {}) {
  const objectId = isPlainObject(options) ? options.objectId : undefined;
  const split = isPlainObject(options) && SPLITS.includes(options.split) ? options.split : 'dev';
  const build = (photos, withheldIds, truth, reasons, ok) => ({
    ok,
    photos,
    withheld: { count: withheldIds.length, ids: withheldIds },
    truth,
    reasons,
  });

  const object = objectsOf(manifest).find((candidate) => isNonEmptyString(candidate.objectId) && candidate.objectId === objectId);
  if (!object) return build([], [], null, ['object-not-found'], false);

  const objectSplit = objectSplitOf(object);
  const allIds = photosOf(object).map(photoIdOf);

  // 留出对象一律不对外：请求 dev 时算分组不符，请求 holdout 时算留出不可见
  if (objectSplit === 'holdout') {
    return build([], allIds, null, [split === 'holdout' ? 'holdout-not-exposed' : 'split-mismatch'], false);
  }
  if (objectSplit !== split) return build([], allIds, null, ['split-mismatch'], false);

  const photos = [];
  const withheldIds = [];
  for (const photo of photosOf(object)) {
    const photoSplit = photoSplitOf(object, photo);
    if (photo.role === 'appearance' && photoSplit === 'dev') {
      photos.push(pickPhotoView(photo, photoSplit));
    } else {
      withheldIds.push(photoIdOf(photo));
    }
  }

  const reasons = photos.length === 0 ? ['no-appearance-photos'] : [];
  return build(photos, withheldIds, truthPreview(object, split), reasons, true);
}

/**
 * 覆盖率统计：按来源、集合、真值等级分别统计对象数与照片数，并给出 real-data-pending 结论。
 * @returns {{bySourceType: object, bySplit: object, byTruthLevel: object, objects: number, photos: number,
 *            holdoutObjects: number, realDataPending: boolean, realDataPendingReasons: string[]}}
 */
export function summarizeCoverage(manifest) {
  const bySourceType = zeroBuckets(SOURCE_TYPES);
  const bySplit = zeroBuckets(SPLITS);
  const byTruthLevel = zeroBuckets(TRUTH_LEVELS);
  let objects = 0;
  let photos = 0;
  let holdoutObjects = 0;
  let realPhotoObjects = 0;
  let realManualObjects = 0;

  for (const object of objectsOf(manifest)) {
    objects += 1;
    const split = objectSplitOf(object) || 'unknown';
    const sourceType = SOURCE_TYPES.includes(object.sourceType) ? object.sourceType : 'unknown';
    const truth = isPlainObject(object.truth) ? object.truth : null;
    const level = truth && TRUTH_LEVELS.includes(truth.level) ? truth.level : 'unknown';
    const photoCount = photosOf(object).length;
    photos += photoCount;

    for (const map of [bySourceType, bySplit, byTruthLevel]) {
      const key = map === bySourceType ? sourceType : map === bySplit ? split : level;
      bucketOf(map, key).objects += 1;
      bucketOf(map, key).photos += photoCount;
    }

    if (split === 'holdout') holdoutObjects += 1;
    if (object.sourceType === 'real-photo') realPhotoObjects += 1;
    if (object.sourceType === 'real-manual') realManualObjects += 1;
  }

  const realDataPending = realPhotoObjects === 0;
  const realDataPendingReasons = [];
  if (realDataPending) {
    realDataPendingReasons.push('缺少真实实拍对象（sourceType 为 real-photo）：当前清单只有合成渲染或构造夹具，不能证明真实照片还原能力');
  }
  if (realManualObjects === 0) {
    realDataPendingReasons.push('缺少真实说明书对象（sourceType 为 real-manual）：没有以真实说明书页为输入的样本');
  }
  if (holdoutObjects === 0) {
    realDataPendingReasons.push('缺少留出（holdout）对象：所有对象都在 dev，无法判断优化器是否只是对开发集过拟合');
  }
  if (byTruthLevel['physical-build'].objects === 0) {
    realDataPendingReasons.push('缺少 physical-build 级真值（人工实际拼搭验证）：无法验证结构、机关在实物上可复现');
  }
  const perPartObjects = byTruthLevel['part-bom'].objects + byTruthLevel['connection-graph'].objects + byTruthLevel['physical-build'].objects;
  if (perPartObjects === 0) {
    realDataPendingReasons.push('缺少逐件真值（part-bom 及以上）：只能报外观与过程指标，不能报件号/数量/连接正确率');
  }

  return { bySourceType, bySplit, byTruthLevel, objects, photos, holdoutObjects, realDataPending, realDataPendingReasons };
}

/**
 * 断言给定的一组照片 id 里没有留出照片。
 * 用于「优化器/调参链路实际吃进去的输入」的兜底拦截，比口头约定可靠。
 * @returns {{ok: boolean, violations: Array<{code: string, photoId: string}>}}
 */
export function assertNoHoldoutLeak(manifest, exposedPhotoIds) {
  const holdoutPhotoIds = new Set();
  for (const object of objectsOf(manifest)) {
    for (const photo of photosOf(object)) {
      if (photoSplitOf(object, photo) === 'holdout' && isNonEmptyString(photo.id)) holdoutPhotoIds.add(photo.id);
    }
  }

  const violations = [];
  const uniqueExposed = new Set(Array.isArray(exposedPhotoIds) ? exposedPhotoIds : []);
  for (const photoId of uniqueExposed) {
    if (holdoutPhotoIds.has(photoId)) violations.push({ code: 'holdout-photo-exposed', photoId });
  }

  return { ok: violations.length === 0, violations };
}

/**
 * AC-11 优化器留出泄漏硬拦截：
 *   校验即将喂给优化器/脚本的 objectId、photoId 与 modelPath 列表：
 *   1) 任一 objectId / photoId 属于 holdout → 拒绝（holdout-object-exposed / holdout-photo-exposed）
 *   2) 任一 modelPath 与 holdout 对象的 truth.modelPath 重合 → 拒绝（holdout-model-exposed）
 *   3) 清单自身存在跨 split 的同 familyId 泄漏 → 拒绝（family-split-leakage）
 */
export function assertOptimizerInputSplit(manifest, { objectIds = [], photoIds = [], modelPaths = [] } = {}) {
  const violations = [];
  const leakage = detectGroupLeakage(manifest);
  if (!leakage.ok) {
    for (const l of leakage.leaks) {
      violations.push({ code: l.code || 'family-split-leakage', target: l.objectId, detail: l.detail });
    }
  }

  const holdoutObjects = new Set();
  const holdoutModelPaths = new Set();
  const norm = (p) => String(p || '').replace(/\\/g, '/').trim();

  for (const obj of objectsOf(manifest)) {
    const sp = objectSplitOf(obj);
    if (sp === 'holdout') {
      if (isNonEmptyString(obj.objectId)) holdoutObjects.add(obj.objectId);
      const mp = norm(obj.truth?.modelPath);
      if (mp) holdoutModelPaths.add(mp);
    }
  }

  for (const oid of Array.isArray(objectIds) ? objectIds : []) {
    if (holdoutObjects.has(oid)) {
      violations.push({ code: 'holdout-object-exposed', target: oid, detail: `对象「${oid}」属于 holdout 留出集，禁止进入优化器` });
    }
  }

  const photoRes = assertNoHoldoutLeak(manifest, photoIds);
  for (const v of photoRes.violations) {
    violations.push({ code: v.code, target: v.photoId, detail: `照片「${v.photoId}」属于 holdout 留出集，禁止进入优化器` });
  }

  for (const mp of Array.isArray(modelPaths) ? modelPaths : []) {
    const n = norm(mp);
    if (n && holdoutModelPaths.has(n)) {
      violations.push({ code: 'holdout-model-exposed', target: n, detail: `模型路径「${n}」属于 holdout 真值，禁止进入优化器` });
    }
  }

  return { ok: violations.length === 0, violations };
}
