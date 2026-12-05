// 最小 Holdout 盲测框架的纯判定层（PRD S03 留出集的「可机器判定的声明」部分）。
//
// 为什么需要独立模块而不是塞进 dataset.js：
//   dataset/1 的 `objects` 必填约束不能改（spec §3 非目标），而「已声明但尚未采集」的 holdout
//   在 dataset 里根本**没有对象可写**。若不给出合法的 pending 形式，唯一的替代就是伪造一条
//   holdout 对象（改 split、抄 dev 的照片），那正是本框架要禁止的事。因此：
//     · `brickkit-holdout-plan/1` 独立表达「计划采集哪些 family、由谁封存」；
//     · dataset 只负责「已经采集到的对象」；
//     · 两者通过 `holdoutReadiness` 合并成一个只能读、不能造的状态。
//
// 四条不可让步的语义：
//   1) `pending ≠ pass`：只要方案仍是 `declared`、或没有真实 holdout 对象，结论**永远**是
//      `holdout-not-collected`。存在一份 plan 文件本身不构成任何通过证据。
//   2) `collected` 必须能被 dataset 交叉验证：plan 声明的 familyId 若已出现在 dev（同实物既当
//      开发素材又当留出题），或 dataset 里出现计划外的 holdout 对象，状态一律降级为 `invalid`，
//      而不是乐观地报 `collected`。
//   3) 优化器只能看到 dev（`optimizerView`）；holdout 只能经 `evaluationView` 且必须持
//      `{ oneShot: true, runId }` 凭据才能消费。两条路径互不重叠。
//   4) holdout 的照片/真值模型不得同时出现在已公开基准（bench manifest）里 —— 见
//      `linkBenchManifest`，由 `tools/eval-holdout.mjs` 在评估前逐份核对。
//
// 本模块只做纯数据判定：不读文件、不联网、不抛异常，全部返回结构化结果。
// 运行协议见 docs/holdout-run-protocol.md；字段规范见 docs/eval-dataset-schema.md。

import {
  DATASET_SCHEMA, SOURCE_TYPES, TRUTH_LEVELS, detectGroupLeakage, objectSplitOf,
} from './dataset.js';
import { normalizeDims } from '../convert/scale-gate.js';

/** 独立方案 schema 版本号；与 dataset/1 解耦，互不启用对方的必填约束。 */
export const HOLDOUT_PLAN_SCHEMA = 'brickkit-holdout-plan/1';

/** 两种方案状态：declared=已规划未采集；collected=已采集（必须能被 dataset 交叉验证）。 */
export const HOLDOUT_PLAN_STATUSES = Object.freeze(['declared', 'collected']);

/** holdout 可达的结论集合。`holdout-ready` 只能由「方案 collected 且 dataset 交叉验证一致」产生。 */
export const HOLDOUT_VERDICTS = Object.freeze(['holdout-not-collected', 'holdout-ready']);

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const objectsOf = (manifest) => (isObj(manifest) && Array.isArray(manifest.objects) ? manifest.objects.filter(isObj) : []);
const objectIdOf = (object) => (nonEmpty(object.objectId) ? object.objectId.trim() : null);
const normPath = (p) => String(p || '').replace(/\\/g, '/').replace(/^\.\//, '').trim();

/**
 * 校验 holdout 方案结构。
 * @returns {{ok: boolean, errors: Array<{code: string, msg: string, path: string}>}}
 */
export function validateHoldoutPlan(plan) {
  const errors = [];
  const err = (code, msg, path) => errors.push({ code, msg, path });

  if (!isObj(plan)) {
    err('holdout-plan-missing', `holdout 方案必须是 JSON 对象（收到 ${plan === null ? 'null' : typeof plan}）`, '');
    return { ok: false, errors };
  }
  if (plan.schema !== HOLDOUT_PLAN_SCHEMA) {
    err('holdout-plan-schema-unsupported', `schema 必须是「${HOLDOUT_PLAN_SCHEMA}」（收到 ${JSON.stringify(plan.schema ?? null)}）`, 'schema');
  }
  if (!HOLDOUT_PLAN_STATUSES.includes(plan.status)) {
    err('holdout-plan-status-invalid', `status 必须是 ${HOLDOUT_PLAN_STATUSES.join(' / ')} 之一：declared=已规划未采集，collected=已采集`, 'status');
  }
  if (!Array.isArray(plan.families)) {
    err('holdout-plan-families-missing', 'families 必须是数组（尚未采集时用空数组 [] 诚实表达 pending）', 'families');
    return { ok: errors.length === 0, errors };
  }

  const seenFamilies = new Map();
  const seenObjects = new Map();
  plan.families.forEach((family, i) => {
    const p = `families[${i}]`;
    if (!isObj(family)) {
      err('holdout-plan-family-invalid', `${p} 必须是对象`, p);
      return;
    }
    if (!nonEmpty(family.familyId)) {
      err('holdout-plan-family-id-missing', `${p} 缺少 familyId：留出集的消耗单位是 family，不能只写 objectId`, `${p}.familyId`);
    } else if (seenFamilies.has(family.familyId)) {
      err('holdout-plan-family-duplicate', `familyId「${family.familyId}」重复登记（首次出现于 families[${seenFamilies.get(family.familyId)}]）`, `${p}.familyId`);
    } else {
      seenFamilies.set(family.familyId, i);
    }
    if (!Array.isArray(family.plannedObjectIds) || family.plannedObjectIds.length === 0 || !family.plannedObjectIds.every(nonEmpty)) {
      err('holdout-plan-objects-invalid', `${p}.plannedObjectIds 必须是非空字符串数组：没有对象 id 就无法把采集结果与方案对上`, `${p}.plannedObjectIds`);
    } else {
      for (const planned of family.plannedObjectIds) {
        if (seenObjects.has(planned)) {
          err('holdout-plan-object-duplicate', `plannedObjectIds 里的「${planned}」重复出现在 families[${seenObjects.get(planned)}] 与 ${p}`, `${p}.plannedObjectIds`);
        } else {
          seenObjects.set(planned, i);
        }
      }
    }
    if (!SOURCE_TYPES.includes(family.plannedSourceType)) {
      err('holdout-plan-source-invalid', `${p}.plannedSourceType 必须是 ${SOURCE_TYPES.join(' / ')} 之一`, `${p}.plannedSourceType`);
    }
    if (!TRUTH_LEVELS.includes(family.plannedTruthLevel)) {
      err('holdout-plan-truth-invalid', `${p}.plannedTruthLevel 必须是 ${TRUTH_LEVELS.join(' / ')} 之一`, `${p}.plannedTruthLevel`);
    }
    if (!nonEmpty(family.sealedBy) || !nonEmpty(family.sealedAt)) {
      err('holdout-plan-seal-missing', `${p} 必须写明 sealedBy / sealedAt：谁在什么时候封存了这批留出数据`, p);
    }
  });

  return { ok: errors.length === 0, errors };
}

/**
 * 尺度锚统计：逐对象登记「有没有可被 scale gate 消费的 expectedDims」。
 * 只统计，不判定 —— 缺锚不等于不通过，但任何「尺度已核验」的结论都不许在没有锚时给出。
 */
export function summarizeScaleAnchors(manifest) {
  const rows = objectsOf(manifest).map((object) => {
    const dims = normalizeDims(object.expectedDims);
    const note = nonEmpty(object.scaleReferenceNote) ? object.scaleReferenceNote.trim() : null;
    return {
      objectId: objectIdOf(object),
      split: objectSplitOf(object),
      dims,
      hasExpectedDims: Boolean(dims),
      scaleReferenceNote: note,
      // 有锚却没有任何来源说明 → 只能当「未注明来源的声明」，采集清单要求补说明。
      provenance: !dims ? 'missing' : (note ? 'documented' : 'undocumented'),
    };
  });
  return {
    total: rows.length,
    withExpectedDims: rows.filter((r) => r.hasExpectedDims).length,
    withoutExpectedDims: rows.filter((r) => !r.hasExpectedDims).length,
    undocumented: rows.filter((r) => r.provenance === 'undocumented').length,
    objects: rows,
  };
}

/**
 * 留出就绪判定：把 dataset + plan 合成为一个**只能读**的状态。
 *
 * 关键取舍（别改）：
 *   `plan.status === 'collected'` **只是必要条件**，不是充分条件。下列任一情形都会把状态压成
 *   `invalid`，而不是乐观地报 `collected`：
 *     · plan 声明的 familyId 已经出现在 dev（同一实物既当开发素材又当留出题）；
 *     · dataset 里的 holdout 对象没有出现在 plan 的 plannedObjectIds 里（计划外数据）；
 *     · dataset 里压根没有 holdout 对象；
 *     · plan 自身不合法 / dataset schema 不符 / 存在分组泄漏。
 *   `verdict === 'holdout-ready'` 只在 `state === 'collected'` 时给出，因此「有一份 plan 文件」
 *   永远不够。
 *
 * @returns {{state: 'absent'|'declared'|'collected'|'invalid', verdict: string,
 *   families: object[], holdoutObjects: number, holdoutObjectIds: string[],
 *   datasetId: string|null, planStatus: string|null, scaleAnchors: object,
 *   scoringCapabilities: object, reasons: string[], errors: object[]}}
 */
export function holdoutReadiness(manifest, plan) {
  const planValidation = validateHoldoutPlan(plan);
  const datasetOk = isObj(manifest) && manifest.schema === DATASET_SCHEMA;
  const leakage = detectGroupLeakage(manifest);
  const holdoutObjects = objectsOf(manifest).filter((object) => objectSplitOf(object) === 'holdout');
  const devObjects = objectsOf(manifest).filter((object) => objectSplitOf(object) === 'dev');
  const holdoutIds = holdoutObjects.map(objectIdOf).filter(Boolean);

  const reasons = [];
  for (const e of planValidation.errors) reasons.push(`${e.path}:${e.code}`);
  if (!datasetOk) reasons.push('dataset-schema-invalid');
  if (!leakage.ok) for (const leak of leakage.leaks) reasons.push(`${leak.code}:${leak.objectId}`);

  const planStatus = isObj(plan) && nonEmpty(plan.status) ? plan.status : null;
  const families = isObj(plan) && Array.isArray(plan.families) ? plan.families : [];
  const plannedObjectIds = new Set(families.flatMap((f) => (Array.isArray(f?.plannedObjectIds) ? f.plannedObjectIds : [])).filter(nonEmpty));
  const plannedFamilyIds = new Set(families.map((f) => f?.familyId).filter(nonEmpty));
  const devFamilyIds = new Set(devObjects.map((object) => (nonEmpty(object.familyId) ? object.familyId.trim() : null)).filter(Boolean));

  // plan 里已声明的 family 若早就进过 dev，是一颗定时炸弹：即便此刻状态还是 declared，
  // 也必须如实点出来（采集时要把这条 family 换掉，不能把它当成「还没泄漏」）。
  const familyInDev = [...plannedFamilyIds].filter((fid) => devFamilyIds.has(fid));
  if (familyInDev.length > 0 && planStatus !== 'collected') {
    for (const fid of familyInDev) reasons.push(`holdout-plan-family-already-in-dev:${fid}`);
  }

  let collectedBlocking = false;
  if (planStatus === 'collected') {
    // 只有在 plan 结构合法时才做交叉验证，否则 families 内容本身不可信。
    if (!planValidation.ok) {
      collectedBlocking = true;
    } else {
      if (holdoutObjects.length === 0) {
        reasons.push('holdout-objects-empty');
        collectedBlocking = true;
      }
      for (const object of holdoutObjects) {
        const oid = objectIdOf(object);
        if (oid && !plannedObjectIds.has(oid)) {
          reasons.push(`holdout-object-not-planned:${oid}`);
          collectedBlocking = true;
        }
      }
      for (const fid of plannedFamilyIds) {
        if (devFamilyIds.has(fid)) {
          reasons.push(`holdout-plan-family-in-dev:${fid}`);
          collectedBlocking = true;
        }
      }
      if (holdoutObjects.length > 0 && plannedObjectIds.size > 0) {
        for (const planned of plannedObjectIds) {
          if (!holdoutObjects.some((object) => objectIdOf(object) === planned)) {
            reasons.push(`holdout-planned-object-missing:${planned}`);
            collectedBlocking = true;
          }
        }
      }
    }
  } else if (holdoutObjects.length === 0) {
    reasons.push('holdout-objects-empty');
  }

  // 仍未被判定为阻断时，把「状态还是 declared」作为 pending 说明留给报告。
  if (planStatus !== 'collected') reasons.push('holdout-plan-status-declared');

  const invalid = !planValidation.ok || !datasetOk || !leakage.ok || collectedBlocking;
  const state = !isObj(plan)
    ? 'absent'
    : invalid
      ? 'invalid'
      : (planStatus === 'collected' ? 'collected' : 'declared');
  // 只能用 HOLDOUT_VERDICTS 里的两值之一：ready 与 not-collected 之间没有第三态，
  // 也没有「部分通过」。加一个值就等于给下游开了一个新的、没人校验过的读法。
  const verdict = state === 'collected' ? HOLDOUT_VERDICTS[1] : HOLDOUT_VERDICTS[0];

  const levels = new Set(holdoutObjects.map((object) => (isObj(object.truth) ? object.truth.level : undefined)).filter(Boolean));
  return {
    state,
    verdict,
    datasetId: isObj(manifest) && nonEmpty(manifest.id) ? manifest.id : null,
    planId: isObj(plan) && nonEmpty(plan.id) ? plan.id : null,
    planStatus,
    families,
    holdoutObjects: holdoutObjects.length,
    holdoutObjectIds: holdoutIds,
    plannedObjectIds: [...plannedObjectIds],
    scaleAnchors: summarizeScaleAnchors(manifest),
    scoringCapabilities: {
      // 外观指标：有 holdout 对象才有照片可比
      appearance: holdoutObjects.length > 0,
      // 逐件指标：必须有 part-bom 及以上真值，否则只能报外观/过程指标
      perPart: levels.has('part-bom') || levels.has('connection-graph') || levels.has('physical-build'),
      connectionGraph: levels.has('connection-graph') || levels.has('physical-build'),
      physicalBuild: levels.has('physical-build'),
      // 绝对尺度：holdout 对象里有 expectedDims 才能判 scale-passed
      scale: holdoutObjects.some((object) => Boolean(normalizeDims(object.expectedDims))),
    },
    reasons,
    errors: planValidation.errors,
  };
}

/**
 * 受控评测视图：holdout 对象**唯一**的消费入口。
 *
 * 与 `optimizerView` 对称：优化器永远看不到 holdout；评测必须显式持
 * `attestation: { oneShot: true, runId }`。凭据缺失/形状不对、对象不是 holdout、对象不存在
 * 一律拒绝，绝不「没有凭据就给个降级视图」——那会把一次性盲测变成可反复偷看的调参样本。
 *
 * @returns {{ok: boolean, objectId: string|undefined, runId?: string, photos: object[],
 *   truth: object|null, expectedDims: object|null, reasons: string[]}}
 */
export function evaluationView(manifest, { objectId, attestation } = {}) {
  const deny = (reasons) => ({ ok: false, objectId, photos: [], truth: null, expectedDims: null, reasons });
  const object = objectsOf(manifest).find((candidate) => nonEmpty(candidate.objectId) && candidate.objectId === objectId);
  if (!object) return deny(['object-not-found']);
  if (objectSplitOf(object) !== 'holdout') return deny(['not-holdout']);
  if (!isObj(attestation) || attestation.oneShot !== true || !nonEmpty(attestation.runId)) {
    return deny(['attestation-required']);
  }
  const runId = attestation.runId.trim();
  return {
    ok: true,
    objectId,
    runId,
    photos: Array.isArray(object.photos) ? object.photos : [],
    // 评测要完整真值（含 modelPath）：这是与 optimizerView 的唯一实质差异，由凭据把关。
    truth: isObj(object.truth) ? object.truth : null,
    expectedDims: normalizeDims(object.expectedDims),
    reasons: [],
  };
}

/**
 * 跨基准泄漏检查：holdout 对象的照片文件 / 真值模型，是否同时被已公开的 bench manifest 引用。
 * 只比对路径（不读字节）：一旦某张留出照片进了冻结基准，那份基准的每一次公开运行都在泄漏答案。
 *
 * @returns {{ok: boolean, leaks: Array<{code: string, target: string}>}}
 */
export function linkBenchManifest(manifest, benchManifest) {
  const holdoutPhotos = new Set();
  const holdoutModels = new Set();
  for (const object of objectsOf(manifest)) {
    if (objectSplitOf(object) !== 'holdout') continue;
    for (const photo of Array.isArray(object.photos) ? object.photos : []) {
      if (isObj(photo) && nonEmpty(photo.file)) holdoutPhotos.add(normPath(photo.file));
    }
    const modelPath = isObj(object.truth) ? object.truth.modelPath : null;
    if (nonEmpty(modelPath)) holdoutModels.add(normPath(modelPath));
  }

  const benchPhotos = new Set();
  for (const file of (Array.isArray(benchManifest?.photos?.files) ? benchManifest.photos.files : [])) {
    const p = isObj(file) ? file.path : file;
    if (nonEmpty(p)) benchPhotos.add(normPath(p));
  }
  const benchManifestFile = benchManifest?.photos?.manifest?.path;
  if (nonEmpty(benchManifestFile)) benchPhotos.add(normPath(benchManifestFile));
  const benchModels = new Set();
  for (const candidate of [benchManifest?.model?.path, benchManifest?.gt?.path, benchManifest?.truth?.path]) {
    if (nonEmpty(candidate)) benchModels.add(normPath(candidate));
  }

  const leaks = [];
  for (const p of holdoutPhotos) if (benchPhotos.has(p)) leaks.push({ code: 'holdout-photo-in-bench', target: p });
  for (const m of holdoutModels) if (benchModels.has(m)) leaks.push({ code: 'holdout-model-in-bench', target: m });
  return { ok: leaks.length === 0, leaks };
}
