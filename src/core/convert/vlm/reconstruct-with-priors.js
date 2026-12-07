/**
 * @fileoverview observations v2 → 软先验 → `partAccurate` 照片拟合的显式闭环（Phase 5 包 D）。
 *
 * ## 为什么需要这个文件
 *
 * 到 2026-12-06 为止，仓库里有两条互不相接的通路：
 *
 * · `live-adapter.js` 的 `runVlmReconstructionPipeline`：照片 → 线上 VLM → observations v2 →
 *   `proposeParts` → `synthesizeModules` → `validate`。**它不是拟合**：没有 `dims`、
 *   没有 Visual Hull 雕刻、没有 `partAccurate`，产出的是「候选提议拼出来的一小撮件」，
 *   不能拿它当无 BOM 的 Part F1 对照。
 * · `vh-diagnose.js` / `part-accurate-fitter.js`：照片 → Visual Hull → `partAccurate` 拟合，
 *   并且**已经**支持 `opts.observations` / `opts.observationPriors` 软先验（Phase 4B）。
 *   但它没有任何线上 VLM 入口，observations 只能由人手写。
 *
 * 本模块把两段接起来，并且只做「接」这一件事：
 *
 * ```text
 * photos → createHttpVlmAdapter（或注入 adapter）
 *        → validate observations v2
 *        → compileObservationPriors(observations, { catalog, dims })
 *        → diagnoseConversion(..., { dims, partAccurate: true, observationPriors })
 *        → validate(seamAudit, motionAudit)
 *        → 可选 eval-gt + part-f1-gate
 * ```
 *
 * ## 铁律（与 `live-adapter.js` 完全同口径，任何改动不得放宽）
 *
 * 1. **默认零网络**：没有 `enabled: true` + 可调用的 adapter 时返回 `pending-live-llm-api`，
 *    `ok: false`，且**不会**发起任何 HTTP 请求（`fetchImpl` 一次都不被调用）。
 * 2. **fail-closed 到底**：空 `photoSet` / 零照片 / 越界照片路径（**读盘之前**拒绝）/
 *    `catalog: null` 或空目录 / 缺 `dims` / v1 observations / schema 不过 / HTTP 非 2xx /
 *    超时 / 非法 JSON —— 每一种都返回具名 status 且 `ok: false`，绝不返回半成品模型。
 * 3. **不伪造分数**：没有真值就没有 F1 字段；有真值但没上界就是 `ceiling-missing`，
 *    不允许写成「达标」。
 * 4. **先验是软约束，不是 BOM**：`compileObservationPriors` 的产物是加权提示/空腔盒，
 *    拟合器仍可拒绝某条 cavity（`cavityRejections` 会如实带出），绝不会因为「观察里写了」
 *    就强行放行一个违反硬不变量的模型。
 *
 * 仅使用 Node 内置能力；不新增依赖、不读环境变量、不碰任何凭证。
 */

import path from 'node:path';
import crypto from 'node:crypto';
import { validate } from '../../core.js';
import { diagnoseConversion } from '../../photo-convert.js';
import { parseDimsOverride } from '../scale-gate.js';
import { compileObservationPriors } from './observation-priors.js';
import { validateObservationSet } from './observation-schema.js';
import { runLiveVlm, loadPhotoImages, PENDING_STATUS, STRUCTURAL_WARNING_CODES } from './live-adapter.js';

/**
 * 「6 项结构审计码」——验收口径里被单独点名的那六个。
 *
 * 与 `STRUCTURAL_WARNING_CODES` 的区别：后者还含 `scattered-parts` / `collision-incomplete` /
 * `gravity-topple`，是管线「结构告警必须为零」的更严口径。本模块两套都报：
 * `auditCodes` 是六项的明细，`structuralWarnings` 是更严的集合。
 */
export const PRIORS_AUDIT_CODES = Object.freeze([
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
  'hinge-overconstrained',
  'mech-collision',
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function failure(stage, status, message, extra = {}) {
  return {
    ok: false,
    status,
    stage,
    verdict: { ok: false, code: status, message },
    ...extra,
  };
}

/** 目录里到底有没有可用零件（`catalog.parts` 非空）。没有目录就无法拟合，任何「成功」都是假的。 */
function hasCatalogParts(catalog) {
  return isRecord(catalog) && isRecord(catalog.parts) && Object.keys(catalog.parts).length > 0;
}

/**
 * 把 `dims` 归一成 `{ xStuds, yPlates, zStuds }`。接受 `'10x10x36'` 字符串或同形对象。
 *
 * 为什么这一步是**硬门禁**而不是可选：`partAccurate` 拟合器按网格尺寸铺件，没有显式 `dims`
 * 时 `diagnoseConversion` 会退回照片反解值——实拍灯笼实测解出 `2x2x2`（4 张照片里 3 张是侧视/斜视，
 * 正交覆盖不足），拟合出 3 件「模型」。那不是一个更差的模型，那是一份**假的**模型。
 * A/B 实验的协议也要求两组用同一个 `dims`，所以缺 `dims` 直接拒收。
 */
export function normalizeFitDims(dims) {
  if (isRecord(dims)) {
    const x = Number(dims.xStuds);
    const y = Number(dims.yPlates);
    const z = Number(dims.zStuds);
    if (![x, y, z].every((v) => Number.isInteger(v) && v >= 2)) return null;
    return { xStuds: x, yPlates: y, zStuds: z };
  }
  if (typeof dims === 'string' && dims.trim()) return parseDimsOverride(dims);
  return null;
}

/**
 * 照片 → 拟合（**不含 VLM**）。A 组与 B 组共用这一份实现，保证「唯一变量是 observations」。
 *
 * @param {object} input
 * @param {object} input.photoSet    照片清单对象（已解析）或路径字符串
 * @param {string} input.photoDir    照片目录
 * @param {object} input.catalog     合并目录
 * @param {object|string} input.dims 绝对尺寸（`'10x10x36'` 或 `{xStuds,yPlates,zStuds}`）
 * @param {object|null} [input.observations]  observations v2（null = A 组基线）
 * @param {object|null} [input.baseModel]     喂给 `diagnoseConversion` 的基准模型（默认空 parts）
 * @param {boolean} [input.noRender=true]
 * @param {number} [input.bands=5]
 * @param {string|null} [input.modelKey]
 * @returns {Promise<object>} `{ ok, status, stage, ... , model, validation, priors, fitStats }`
 */
export async function fitPhotosWithPriors({
  photoSet = null,
  photoDir = null,
  catalog = null,
  dims = null,
  observations = null,
  baseModel = null,
  noRender = true,
  bands = 5,
  modelKey = null,
} = {}) {
  const gridDims = normalizeFitDims(dims);
  if (!gridDims) {
    return failure('dims', 'pipeline-dims-missing',
      '缺少有效的绝对尺寸 dims（形如 10x10x36，每轴 ≥ 2 格）：没有 dims 时拟合器会退回照片反解尺寸，'
      + '实测会把灯笼解成 2x2x2 并「拟合」出 3 件，因此拒绝产出模型');
  }
  if (!hasCatalogParts(catalog)) {
    return failure('catalog', 'pipeline-catalog-missing',
      '缺少可用零件目录（catalog.parts 为空）：无法执行真实几何拟合，拒绝产出空模型');
  }

  const photos = loadPhotoImages({ photoSet, photoDir });
  if (!photos.ok) return failure('photos', photos.status, photos.message, { photoWarnings: photos.warnings });

  // 先验编译放在**拟合之前**，且显式传 `dims`：让完全越界 / 全负数的 region 在消费前就被跳过
  // 并留 `obs-region-out-of-bounds` warning（与 `part-accurate-fitter` 内部的口径一致）。
  const priors = observations
    ? compileObservationPriors(observations, { catalog, dims: gridDims })
    : null;

  const name = modelKey || photos.set?.model || 'vlm-priors-fit';
  const model = isRecord(baseModel)
    ? baseModel
    : { format: 'brickbuild', version: '0.3', meta: { name, front: '+z' }, parts: [] };

  let diag;
  try {
    diag = await diagnoseConversion(model, catalog, photos.set, photoDir, {
      dims: { ...gridDims },
      partAccurate: true,
      noRender,
      bands,
      ...(priors && priors.usable ? { observationPriors: priors } : {}),
    });
  } catch (error) {
    return failure('fit', 'pipeline-fit-error', `照片拟合抛出异常：${String(error?.message || error)}`, {
      priors, photoWarnings: photos.warnings,
    });
  }

  const visualHull = diag?.visualHull || null;
  const parts = Array.isArray(visualHull?.parts) ? visualHull.parts : [];
  if (!parts.length) {
    return failure('fit', 'pipeline-fit-empty',
      `Visual Hull 拟合没有产出任何零件（reason=${visualHull?.reason ?? 'unknown'}）：拒绝把空模型当成功`,
      { priors, visualHull, photoWarnings: photos.warnings, diagnosis: diag });
  }

  const fittedModel = { meta: { name, front: '+z' }, parts };
  const validation = validate(fittedModel, catalog, { seamAudit: true, motionAudit: true });
  const auditWarnings = validation.warnings.filter((w) => PRIORS_AUDIT_CODES.includes(w.code));
  const structuralWarnings = validation.warnings.filter((w) => STRUCTURAL_WARNING_CODES.includes(w.code));
  const spanInvariant = visualHull?.fitStats?.spanInvariant ?? null;
  const components = validation.stats?.connectedComponents ?? null;
  const priorsStats = visualHull?.fitStats?.partAccurate?.observationPriors ?? null;

  const gates = {
    validateErrors: validation.errors.length,
    auditCodes: Object.fromEntries(PRIORS_AUDIT_CODES.map((code) => [
      code, validation.warnings.filter((w) => w.code === code).length,
    ])),
    auditCodesTotal: auditWarnings.length,
    structuralWarnings: structuralWarnings.map((w) => w.code),
    connectedComponents: components,
    spanGate: spanInvariant ? { ok: spanInvariant.ok === true, reasons: spanInvariant.reasons || [], built: spanInvariant.built, target: spanInvariant.target } : null,
  };
  const structuralOk = validation.errors.length === 0
    && auditWarnings.length === 0
    && structuralWarnings.length === 0
    && parts.length > 0
    && components === 1
    && gates.spanGate?.ok === true;

  const payload = {
    ok: structuralOk,
    status: structuralOk ? 'complete' : 'pipeline-invalid-model',
    stage: structuralOk ? null : 'validate',
    model: fittedModel,
    validation: {
      ok: validation.errors.length === 0,
      errors: validation.errors,
      warnings: validation.warnings,
      stats: validation.stats,
    },
    gates,
    priors,
    priorsStats,
    visualHull,
    photoWarnings: photos.warnings,
    photos: { imageCount: photos.images.length, warnings: photos.warnings },
    dims: gridDims,
  };
  if (!structuralOk) {
    const codes = [
      ...validation.errors.map((e) => e.code),
      ...structuralWarnings.map((w) => w.code),
      ...(components !== 1 ? ['not-single-component'] : []),
      ...(gates.spanGate && !gates.spanGate.ok ? ['span-gate-failed'] : []),
    ];
    return {
      ...payload,
      verdict: {
        ok: false,
        code: 'pipeline-invalid-model',
        message: `拟合模型未通过结构门禁（错误 ${validation.errors.length} / 结构告警 ${structuralWarnings.length} / 连通块 ${components ?? '?'}）`,
        codes,
      },
    };
  }
  return { ...payload, verdict: { ok: true, code: 'vlm-priors-fit-complete' } };
}

/**
 * 完整闭环：照片 → VLM（线上或注入 adapter）→ observations v2 → 先验 → `partAccurate` 拟合 → 结构门禁
 * → 可选真值评测 + Part F1 门禁。
 *
 * 与 `runVlmReconstructionPipeline` 的关系：那条管线**一字未改**（默认行为 100% 向后兼容），
 * 本函数是它的显式替代路径，专门用于「observations 要真的进拟合器」的场合。
 */
export async function runVlmPriorsFitPipeline({
  photoSet = null,
  photoDir = null,
  catalog = null,
  adapter = null,
  enabled = false,
  dims = null,
  truthModel = null,
  ceilings = null,
  modelKey = null,
  prompt = null,
  system = null,
  maxTokens = 4096,
  noRender = true,
  bands = 5,
  baseModel = null,
} = {}) {
  const stages = {};

  const isEnabled = enabled === true && typeof adapter === 'function';
  // 未启用时**连照片都不读**：既有 `runVlmReconstructionPipeline` 的 pending 语义就是
  // 「没有真数就没有真数」，这里保持一致，且顺带保证零读盘零网络。
  const photos = (!isEnabled && !photoSet)
    ? { ok: true, images: [], warnings: [], set: null }
    : loadPhotoImages({ photoSet, photoDir });
  if (!photos.ok) {
    return failure('photos', photos.status, photos.message, { photoWarnings: photos.warnings, stages });
  }
  stages.photos = { ok: true, imageCount: photos.images.length, warnings: photos.warnings };

  if (isEnabled && photos.images.length === 0) {
    stages.photos = { ok: false, imageCount: 0, warnings: photos.warnings };
    return failure('photos', 'pipeline-photos-empty',
      '启用线上 VLM 调用时必须至少有一张可读图片，已拒绝调用 adapter',
      { photoWarnings: photos.warnings, stages });
  }

  // 目录与 dims 在**调用 adapter 之前**就校验：不该为一份注定拟合不了的模型去烧一次线上请求。
  if (!hasCatalogParts(catalog)) {
    stages.catalog = { ok: false, parts: 0 };
    return failure('catalog', 'pipeline-catalog-missing',
      '缺少可用零件目录（catalog.parts 为空）：无法执行真实几何拟合，拒绝调用 adapter 与产出空模型',
      { photoWarnings: photos.warnings, stages });
  }
  stages.catalog = { ok: true, parts: Object.keys(catalog.parts).length };
  const gridDims = normalizeFitDims(dims);
  if (!gridDims) {
    stages.dims = { ok: false, dims: dims ?? null };
    return failure('dims', 'pipeline-dims-missing',
      '缺少有效的绝对尺寸 dims（形如 10x10x36，每轴 ≥ 2 格）：A/B 协议要求两组用同一 dims，拒绝继续',
      { photoWarnings: photos.warnings, stages });
  }
  stages.dims = { ok: true, ...gridDims };

  const live = await runLiveVlm(
    {
      prompt: prompt || null,
      system: system || null,
      images: photos.images,
      maxTokens,
      photoSet: photos.set,
    },
    { enabled, adapter },
  );
  stages.liveVlm = { status: live.status, ok: live.verdict?.ok === true, code: live.verdict?.code ?? null };
  if (!live.verdict || live.verdict.ok !== true || live.status !== 'complete') {
    const status = live.status === PENDING_STATUS ? PENDING_STATUS : (live.status || 'adapter-error');
    return failure('live-vlm', status, live.verdict?.message || '线上 VLM 环节未产出可用结果', {
      verdict: { ok: false, code: status, ...(live.verdict?.reason ? { reason: live.verdict.reason } : {}) },
      liveResult: live,
      photoWarnings: photos.warnings,
      stages,
    });
  }

  const observations = live.observations;
  const rawObsReport = validateObservationSet(observations);
  const isObsV2 = typeof rawObsReport.version === 'number' && rawObsReport.version >= 2;
  const obsErrors = [...(rawObsReport.errors || [])];
  if (rawObsReport.ok && !isObsV2) {
    obsErrors.push({
      code: 'obs-version-v2-required',
      msg: `先验闭环必须接收 observations v2（收到 version ${rawObsReport.version ?? 'unknown'}）`,
    });
  }
  const obsOk = rawObsReport.ok && isObsV2;
  const observationReport = obsOk ? rawObsReport : { ...rawObsReport, ok: false, errors: obsErrors };
  stages.observations = {
    ok: obsOk,
    version: rawObsReport.version,
    errors: obsErrors.length,
    warnings: (rawObsReport.warnings || []).length,
  };
  if (!obsOk) {
    return failure('observations', 'pipeline-invalid-observations',
      isObsV2
        ? '模型返回的 observations 未通过 schema 校验'
        : `模型返回的 observations 版本低于 v2（收到 version ${rawObsReport.version ?? 'unknown'}）`,
      { observations, observationReport, liveResult: live, photoWarnings: photos.warnings, stages });
  }

  const fit = await fitPhotosWithPriors({
    photoSet: photos.set,
    photoDir,
    catalog,
    dims: gridDims,
    observations,
    baseModel,
    noRender,
    bands,
    modelKey,
  });
  stages.priors = {
    ok: fit.priors ? fit.priors.ok === true : false,
    usable: fit.priors ? fit.priors.usable === true : false,
    surfaceHints: fit.priors?.surfaceHints?.length ?? 0,
    cavityBoxes: fit.priors?.cavityBoxes?.length ?? 0,
    snotHints: fit.priors?.snotHints?.length ?? 0,
    inventoryHints: fit.priors?.inventoryHints?.length ?? 0,
    warnings: fit.priors?.warnings?.length ?? 0,
  };
  stages.fit = fit.ok
    ? { ok: true, parts: fit.model?.parts?.length ?? 0 }
    : { ok: false, status: fit.status, codes: fit.verdict?.codes ?? [] };

  if (!fit.ok) {
    return {
      ...fit,
      observations,
      observationReport,
      liveResult: live,
      stages,
      ...(fit.priors ? { priors: fit.priors } : {}),
    };
  }

  const baseExtra = {
    observations,
    observationReport,
    liveResult: live,
    model: fit.model,
    validation: fit.validation,
    gates: fit.gates,
    priors: fit.priors?.usable !== false ? fit.priors : null,
    priorsStats: fit.priorsStats ?? null,
    visualHull: fit.visualHull,
    photoWarnings: photos.warnings,
    stages,
  };

  let gtReport = null;
  let partF1Gate = null;
  if (truthModel) {
    const [{ evaluateAgainstGroundTruth }, { evaluatePartF1Gate }] = await Promise.all([
      import('../../../../tools/eval-gt.mjs'),
      import('../../../../tools/part-f1-gate.mjs'),
    ]);
    gtReport = evaluateAgainstGroundTruth(fit.model, truthModel, catalog, {});
    partF1Gate = evaluatePartF1Gate({ gtReport, ceilings });
    stages.groundTruth = { ok: partF1Gate.ok, code: partF1Gate.code };
  }

  if (partF1Gate && !partF1Gate.ok) {
    return {
      ok: false,
      status: 'part-f1-gate-failed',
      stage: 'part-f1-gate',
      verdict: {
        ok: false,
        code: partF1Gate.code || 'part-f1-gate-failed',
        message: '重建结果未达到 Part 级 F1 门禁（门禁不过就是不过，不做四舍五入）',
        codes: [partF1Gate.code].filter(Boolean),
      },
      ...baseExtra,
      gtReport,
      partF1Gate,
    };
  }

  return {
    ok: true,
    status: 'complete',
    verdict: { ok: true, code: partF1Gate ? 'vlm-priors-complete' : 'vlm-priors-structural-only' },
    ...baseExtra,
    ...(gtReport ? { gtReport, partF1Gate } : {}),
  };
}

export const runVlmPriorsPipeline = runVlmPriorsFitPipeline;

/** 照片集里声明的照片 id（用于 prompt 模板与 evidence 对账）。越界/非法条目直接过滤掉。 */
export function photoIdsOf(photoSet) {
  const photos = Array.isArray(photoSet?.photos) ? photoSet.photos : [];
  const ids = [];
  for (const photo of photos) {
    const id = isRecord(photo) ? (photo.id ?? photo.file ?? null) : (typeof photo === 'string' ? photo : null);
    if (typeof id === 'string' && id.trim()) ids.push(id);
  }
  return ids;
}

/**
 * 供 A/B 报告用的照片字节指纹（sha256）。
 *
 * 用 `node:crypto` 而不是 `globalThis.crypto.subtle`：后者只有异步 API，而这里要在
 * 同步的报告构造里逐张算哈希。`opts.createHash` 只为注入替身，默认走 node:crypto。
 */
export function hashPhotoImages(images, { createHash } = {}) {
  const hash = createHash || ((buffer) => crypto.createHash('sha256').update(buffer).digest('hex'));
  const out = [];
  for (const image of Array.isArray(images) ? images : []) {
    const bytes = typeof image?.base64 === 'string' ? image.base64 : '';
    const buffer = bytes ? Buffer.from(bytes, 'base64') : null;
    out.push({
      id: image?.id ?? null,
      file: image?.file ?? null,
      mediaType: image?.mediaType ?? null,
      bytes: buffer ? buffer.length : 0,
      sha256: buffer ? hash(buffer) : null,
    });
  }
  return out;
}

export { loadPhotoImages, PENDING_STATUS };
