/**
 * @fileoverview `scaffold_generate` 的 observations v2 接入门禁（Phase 17 首包）。
 *
 * 三件事，全部 fail-closed 且**写盘之前**返回：
 * · `gateScaffoldObservations` —— 入参来源二选一、必须显式 `partAccurate:true`、拒绝 l4/noVisualHull、
 *   拒绝空/坏输入、v1、无效 v2、以及**不属于本照片集**的 photos id 或 evidence。
 * · `verifyScaffoldPriorsApplied` —— 拟合后核对「先验真被消耗 / 拟合真出零件 / 脚手架真用这份结果」。
 * · 返回给回包的是拟合器自己记录的实测统计，不补零、不推断、不伪造命中。
 *
 * 未开启 localSearch 时，无 `observations` / `observationsPath` 只返回 `{ ok:true, observations:null }`，下游行为逐字不变。
 * `expandToParts` 是 `localSearch` 的可选子开关：没有 `localSearch:true` 时一律具名拒绝（同一个原因码）。
 * `observationsPath` 由调用方注入的 `resolvePath` 解析，越界错误**原样上抛**（不改其它工具的安全语义）。
 *
 * 17-G 的 `structureSearch` 门禁（`gateScaffoldStructureSearch` / `verifyScaffoldStructureApplied`）也在这里：
 * 同样是 fail-closed、**写盘之前**返回，且只允许「纯照片 + 显式 dims + 显式 partAccurate」这一种组合。
 *
 * 17-H 的 `multiHypothesis` 门禁（`gateScaffoldHypotheses` / `verifyScaffoldHypothesesApplied`）同理：
 * 入口拦组合与开关类型，写盘前核对候选 id 与成品是否同一份模型、脚手架是否真的用了它。
 */

import { compileObservationPriors, normalizeObservationRegion } from '../core/convert/vlm/observation-priors.js';
import { localSurfaceObservations } from '../core/convert/parts/part-accurate-fitter.js';
import { parseDimsOverride } from '../core/convert/scale-gate.js';

/** 稳定拒绝原因码（**改字符串就是改契约**）。 */
export const SCAFFOLD_OBS_CODES = Object.freeze({
  sourceConflict: 'obs-source-conflict',
  requiresPartAccurate: 'obs-requires-part-accurate',
  modeUnsupported: 'obs-mode-unsupported',
  invalid: 'obs-invalid',
  empty: 'obs-empty',
  v1: 'obs-v1-unsupported',
  schemaInvalid: 'obs-schema-invalid',
  photoMismatch: 'obs-photo-mismatch',
  priorsUnusable: 'obs-priors-unusable',
  fitFailed: 'obs-fit-failed',
  notApplied: 'obs-not-applied',
  localSearchInvalid: 'obs-local-search-invalid',
});

/** 17-G `structureSearch` 的稳定拒绝原因码（**改字符串就是改契约**）。 */
export const SCAFFOLD_STRUCTURE_CODES = Object.freeze({
  invalid: 'structure-search-invalid',
  unavailable: 'structure-search-unavailable',
});

/** 17-H `multiHypothesis` 的稳定拒绝原因码（**改字符串就是改契约**）。 */
export const SCAFFOLD_HYPOTHESIS_CODES = Object.freeze({
  invalid: 'hypothesis-invalid',
  mismatch: 'hypothesis-mismatch',
  unavailable: 'hypothesis-unavailable',
});

/** 绑定 id 的格式：64 位小写十六进制内容摘要（原始像素/掩膜绝不进 JSON）。 */
const HYPOTHESIS_ID = /^[a-f0-9]{64}$/u;
const unitNumber = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const countNumber = (v) => Number.isSafeInteger(v) && v >= 0;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const nonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const provided = (args, key) => Object.hasOwn(args, key) && args[key] !== undefined;

function reject(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

/** 照片集里**真实存在**的照片 id（与 `photoIdsOf` 同口径：`id` 优先，退回 `file`）。 */
function realPhotoIds(photoSet) {
  const ids = new Set();
  for (const photo of Array.isArray(photoSet?.photos) ? photoSet.photos : []) {
    const id = typeof photo === 'string' ? photo : (isRecord(photo) ? (photo.id ?? photo.file ?? null) : null);
    if (nonEmptyString(id)) ids.add(id);
  }
  return ids;
}

/**
 * observations 声称用了哪些照片。归一化规则**与 `observation-schema.js` 的 `asArray` 逐字同口径**：
 * `photos` 不是数组时按单元素处理。这一点必须一致：schema 会把 `photos:{id}` 当成一张照片来对账，
 * 若这里把它视为空数组，跨集引用就会从这里绕过（实测复现的漏洞）。
 *
 * @returns {{ids:string[], invalid:string[]}} `invalid` 是无法核对的条目（缺字符串 id / 非字符串）
 */
function declaredPhotoIds(observations) {
  const raw = observations?.photos;
  if (raw === undefined || raw === null) return { ids: [], invalid: [] };
  const list = Array.isArray(raw) ? raw : [raw];
  const ids = [];
  const invalid = [];
  for (const [index, photo] of list.entries()) {
    if (typeof photo === 'string') {
      if (nonEmptyString(photo)) ids.push(photo);
      else invalid.push(`photos[${index}]`);
      continue;
    }
    if (isRecord(photo) && nonEmptyString(photo.id)) ids.push(photo.id);
    else invalid.push(`photos[${index}].id`);
  }
  return { ids, invalid };
}

function sectionCounts(observations) {
  const count = (value) => (Array.isArray(value) ? value.length : 0);
  return {
    surfaces: count(observations?.surfaces),
    cavities: count(observations?.cavities),
    assemblies: count(observations?.assemblies),
    inventory: count(observations?.inventory),
  };
}

// 检查原始清单。编译后的 hints 已排序、裁切、过滤，无法据此判定是否混入别的意图。
function localSearchProblem(args, observations, dims) {
  let local;
  try {
    local = localSurfaceObservations({ ...args, observations });
  } catch (error) {
    return error.message;
  }
  if (!local || !Array.isArray(local.surfaces) || !local.surfaces.length || local.surfaces.length > 12) {
    return 'localSearch 只接受 photo_choices 生成的 local-surfaces v2 清单，须有 1 至 12 条 surfaces';
  }
  const emptySections = ['inventory', 'cavities', 'assemblies', 'decisions'];
  const fields = ['format', 'version', 'scope', 'photos', 'surfaces'];
  if (Object.keys(local).some((k) => !fields.includes(k)
    && !(emptySections.includes(k) && Array.isArray(local[k]) && local[k].length === 0))) {
    return 'localSearch 只接受表面观察，不能同时指定库存、空腔、总成或其他意图';
  }
  const ids = new Set();
  const bounds = { x: dims.xStuds, y: dims.yPlates, z: dims.zStuds };
  for (const surface of local.surfaces) {
    if (!nonEmptyString(surface?.id) || /\s/u.test(surface.id) || ids.has(surface.id)) {
      return 'localSearch 每条 surface.id 必须是唯一、非空且不含空白的字符串';
    }
    ids.add(surface.id);
    if (Object.keys(surface).some((k) => !['id', 'kind', 'confidence', 'region', 'evidence'].includes(k))) {
      return 'localSearch 表面观察不能混入件号、颜色或其他意图';
    }
    const { box } = normalizeObservationRegion(surface.region) ?? {};
    if (!box || Object.keys(bounds).some((k) => box[`${k}0`] == null || box[`${k}0`] < 0 || box[`${k}1`] > bounds[k])) {
      return 'localSearch 的 region 须包含完整的 x、y、z 三轴且在 dims 网格内';
    }
    if (!Array.isArray(surface.evidence) || !surface.evidence.length || !surface.evidence.every(nonEmptyString)) {
      return 'localSearch 每条表面观察都需要非空 evidence 照片引用';
    }
    if (provided(surface, 'confidence') && !(Number.isFinite(surface.confidence) && surface.confidence >= 0.5 && surface.confidence <= 1)) {
      return 'localSearch 只接受 photo_choices 采纳的置信度范围 0.5 至 1';
    }
  }
  return null;
}

/**
 * 请求门禁：把入参收敛成「一份可以进拟合器的 v2 观察」或给出具名拒绝。
 *
 * `observations` / `observationsPath` 的**存在性**按 `Object.hasOwn` 判定：显式给了 `null`
 * 属于「给了坏输入」，不是「没给」，因此拒绝而不放行。
 *
 * @param {object} args MCP 工具入参
 * @param {object|null} photoSet 已读好的照片集（用于核对照片引用是否伪造）
 * @param {object} [opts]
 * @param {object|null} [opts.catalog] 目录（把件号翻成家族先验，用于判定 `usable`）
 * @param {{xStuds:number,yPlates:number,zStuds:number}|null} [opts.dims] 显式绝对尺寸（给了就先做网格交集门禁）
 * @param {(p:string)=>string} [opts.resolvePath] 路径解析（MCP 传 `resolveFile`）
 * @param {(abs:string)=>any} [opts.readJson] 安全读 JSON（MCP 传 `readJSON`）
 */
export function gateScaffoldObservations(args = {}, photoSet = null, opts = {}) {
  const code = SCAFFOLD_OBS_CODES.localSearchInvalid;
  // `expandToParts` 只是 `localSearch` 的子开关：逐区域搜索都没有跑，扩区无处应用。
  // 单独打开一律具名拒绝，且与其它 localSearch 拒绝一样在**写盘之前**返回。
  if (args.expandToParts === true && args.localSearch !== true) {
    return reject(code, 'expandToParts 只在 localSearch:true 时生效：它把提示直接命中的整件纳入逐区域试拼范围，没有 localSearch 就无处应用');
  }
  if (args.localSearch !== true) return checkObservations(args, photoSet, opts);
  if (args.partAccurate !== true || args.l4 || args.noVisualHull
    || ['bom', 'bomPath', 'observationPriors', 'surfaceHints', 'inventory', 'assemblies', 'cavities', 'decisions'].some((k) => provided(args, k))) {
    return reject(code, 'localSearch 必须显式 partAccurate:true，不能与 BOM、l4、noVisualHull 或其他先验组合');
  }
  // photo_choices 的答案不携带原始尺寸。必须沿用出题时的 dims，不能从照片猜测网格。
  const dims = parseDimsOverride(args.dims);
  if (!dims || !Object.values(dims).every((v) => Number.isSafeInteger(v) && v <= 256)
    || dims.xStuds * dims.yPlates * dims.zStuds > 131072) {
    return reject(code, 'localSearch 需要显式传入出题时的 dims，各轴 2 至 256，体素数至多 131072');
  }
  const checked = checkObservations(args, photoSet, { ...opts, dims });
  if (!checked.ok) return { ...checked, code };
  if (!checked.observations) return reject(code, 'localSearch 需要 observations 或 observationsPath 提供 local-surfaces v2 清单');
  return checked;
}

function checkObservations(args, photoSet, opts) {
  const inlineProvided = provided(args, 'observations');
  const pathProvided = provided(args, 'observationsPath');

  // 无新参数：这条通路完全不进入（不要求 partAccurate，也不碰照片集），既有行为逐字不变。
  if (!inlineProvided && !pathProvided) return { ok: true, observations: null, source: null, report: null };

  if (inlineProvided && pathProvided) {
    return reject(SCAFFOLD_OBS_CODES.sourceConflict, '同时给了 observations 与 observationsPath：两者只能二选一');
  }
  if (args.l4 === true) {
    return reject(SCAFFOLD_OBS_CODES.modeUnsupported,
      'observations v2 先验只能走 Visual Hull 拟合路径：l4:true 的分层重建不消费先验，请去掉 l4 或去掉 observations');
  }
  if (args.noVisualHull === true) {
    return reject(SCAFFOLD_OBS_CODES.modeUnsupported,
      'observations v2 先验只能走 Visual Hull 拟合路径：noVisualHull:true 会退回构型模板/色带骨架，先验无处生效，请去掉 noVisualHull 或去掉 observations');
  }
  if (args.partAccurate !== true) {
    // 既不替调用方偷偷打开默认值（那会改变这条工具对所有人的行为），也不放行：
    // 拟合器只在这条通道里消费先验，放行就是「传了先验却一句提示都没有地无效」。
    return reject(SCAFFOLD_OBS_CODES.requiresPartAccurate,
      '使用 observations v2 必须先显式传 partAccurate:true：软先验只由零件级精确拟合器消费，不开就是静默无效');
  }

  let observations = null;
  let source = null;
  if (inlineProvided) {
    if (!isRecord(args.observations)) {
      return reject(SCAFFOLD_OBS_CODES.invalid,
        `observations 必须是 JSON 对象（observations v2 清单），收到 ${args.observations === null ? 'null' : Array.isArray(args.observations) ? 'array' : typeof args.observations}`);
    }
    observations = args.observations;
    source = 'inline';
  } else {
    if (!nonEmptyString(args.observationsPath)) {
      return reject(SCAFFOLD_OBS_CODES.invalid,
        `observationsPath 必须是非空字符串路径，收到 ${args.observationsPath === null ? 'null' : typeof args.observationsPath}`);
    }
    if (typeof opts.resolvePath !== 'function' || typeof opts.readJson !== 'function') {
      throw new Error('gateScaffoldObservations 缺少 resolvePath / readJson 注入');
    }
    // 路径越界（`resolveFile` 抛的「路径越界：…」）原样上抛：与其它工具的既有安全语义逐字一致。
    const abs = opts.resolvePath(args.observationsPath);
    try {
      observations = opts.readJson(abs);
    } catch (error) {
      return reject(SCAFFOLD_OBS_CODES.invalid, `observationsPath 无法读取或不是合法 JSON：${String(error?.message || error)}`);
    }
    if (!isRecord(observations)) {
      return reject(SCAFFOLD_OBS_CODES.invalid, 'observationsPath 指向的内容不是 JSON 对象（observations v2 清单）');
    }
    source = 'path';
  }

  if (args.localSearch === true) {
    const problem = localSearchProblem(args, observations, opts.dims);
    if (problem) return reject(SCAFFOLD_OBS_CODES.localSearchInvalid, problem);
  }

  // 一次编译同时完成「schema 校验 + version 判定 + 网格交集 + 可用性」四件事：
  // `observation-priors.js` 的 fail-closed 语义（schema 不过 → 五数组全空）就是本入口的口径，
  // 不在这里重复一遍校验逻辑。此处只做**可用性预校验**，真正进拟合器时引擎会按实际网格再编译一次。
  const priors = compileObservationPriors(observations, {
    ...(opts.catalog ? { catalog: opts.catalog } : {}),
    ...(opts.dims ? { dims: opts.dims } : {}),
  });
  if (priors.ok !== true) {
    const errors = priors.errors || [];
    const detail = errors.slice(0, 5);
    const codes = [...new Set(errors.map((e) => e.code))].join(', ');
    if (errors.some((e) => e.code === 'obs-format')) {
      return reject(SCAFFOLD_OBS_CODES.invalid,
        '不是合法的观察清单：format 缺失或不是 brickbuild-observations', { detail });
    }
    return reject(SCAFFOLD_OBS_CODES.schemaInvalid,
      `observations 未通过 v2 schema 校验（${errors.length} 条 error：${codes}）`, { detail });
  }
  const version = typeof priors.sourceVersion === 'number' ? priors.sourceVersion : null;
  if (version == null || version < 2) {
    return reject(SCAFFOLD_OBS_CODES.v1,
      `本入口只接受 observations v2（收到 version ${version ?? 'unknown'}）：v1 没有 surfaces/cavities/assemblies 几何段，先验必然是空的`);
  }

  // 照片引用必须是**本照片集**的子集。两类都归到同一个稳定码 `obs-photo-mismatch`：
  //   · evidence 指向 observations.photos 没声明的照片（schema 的 `obs-evidence-unknown` warning，保留在 detail 里）；
  //   · observations.photos 声明的 id 不在本 photosPath 的照片集里（伪造引用 / 来自其它照片集的观察）。
  const evidenceUnknown = (priors.warnings || []).filter((w) => w.code === 'obs-evidence-unknown');
  const declared = declaredPhotoIds(observations);
  const unknownIds = [...new Set(declared.ids)].filter((id) => !realPhotoIds(photoSet).has(id));
  if (evidenceUnknown.length || declared.invalid.length || unknownIds.length) {
    const parts = [];
    if (unknownIds.length) parts.push(`照片 id 不在本照片集中：${unknownIds.join(', ')}`);
    if (declared.invalid.length) parts.push(`无法核对 id 的条目：${declared.invalid.join(', ')}`);
    if (evidenceUnknown.length) parts.push(`evidence 引用了未声明的照片：${evidenceUnknown.map((w) => w.photo).join(', ')}`);
    return reject(SCAFFOLD_OBS_CODES.photoMismatch,
      `observations 的照片引用与本次 photosPath 不一致（${parts.join('；')}）：伪造或跨照片集的引用一律拒绝`,
      { detail: evidenceUnknown.slice(0, 5), ...(unknownIds.length ? { unknown: unknownIds.slice(0, 10) } : {}) });
  }

  const sections = sectionCounts(observations);
  const sectionTotal = sections.surfaces + sections.cavities + sections.assemblies + sections.inventory;
  if (sectionTotal === 0) {
    return reject(SCAFFOLD_OBS_CODES.empty,
      'observations v2 合法但没有任何 surfaces / cavities / assemblies / inventory 段：先验是空的，等于没给');
  }

  if (priors.usable !== true) {
    const codes = [...new Set((priors.warnings || []).map((w) => w.code))];
    return reject(SCAFFOLD_OBS_CODES.priorsUnusable,
      `observations v2 没有编译出任何可用先验（${codes.join(', ') || '无 warning'}）：先验通道整体关闭，拒绝按「已使用先验」继续`,
      { detail: (priors.warnings || []).slice(0, 5) });
  }

  return {
    ok: true,
    observations,
    source,
    report: {
      version,
      source,
      sections,
      photos: declared.ids.length,
      priors: {
        surfaceHints: priors.surfaceHints.length,
        cavityBoxes: priors.cavityBoxes.length,
        snotHints: priors.snotHints.length,
        inventoryHints: priors.inventoryHints.length,
        warnings: (priors.warnings || []).map((w) => w.code),
      },
    },
  };
}

/**
 * 生效核对：先验传进去之后，引擎有没有真的用它、拟合有没有真的出零件、脚手架有没有真的采用这份结果。
 *
 * 判据（`scaffold-plan.js:728-735` 的 Visual Hull 分支）：`planInfo.visualHull.parts` 直接复用
 * `diagnosis.visualHull.parts`，故**同一非空数组**即证明脚手架没退回构型模板/色带骨架。
 *
 * @returns {{ok:true, stats:object}|{ok:false, code:string, error:string}} `stats` 直接用于回包
 */
export function verifyScaffoldPriorsApplied({ diag = null, planInfo = null, localSearch = false } = {}) {
  const vh = diag?.visualHull ?? null;
  if (!vh || vh.enabled !== true) {
    return reject(SCAFFOLD_OBS_CODES.fitFailed,
      `Visual Hull 没有被启用（reason=${vh?.reason ?? 'unknown'}）：没有几何拟合，先验不可能生效，拒绝产出「看起来用了先验」的脚手架`);
  }
  if (vh.fitFailed) {
    return reject(SCAFFOLD_OBS_CODES.fitFailed,
      `零件级拟合失败（${vh.fitFailed}）：先验没有可落地的载体，拒绝把模板骨架当成功结果`);
  }
  const fittedParts = Array.isArray(vh.parts) ? vh.parts : [];
  if (!fittedParts.length) {
    return reject(SCAFFOLD_OBS_CODES.fitFailed,
      `Visual Hull 拟合没有产出任何零件（voxels=${vh.count ?? vh.voxelCount ?? 0}）：先验无从生效，拒绝继续`);
  }
  const stats = vh.fitStats?.partAccurate?.observationPriors ?? null;
  if (!stats || stats.enabled !== true) {
    return reject(SCAFFOLD_OBS_CODES.notApplied,
      '先验没有被拟合器消费（fitStats.partAccurate.observationPriors.enabled !== true）：诊断走了不吃先验的通路，拒绝报成功');
  }
  if (localSearch && (!stats.search || stats.scope !== 'local-surfaces'
    || vh.model?.parts !== fittedParts || planInfo?.visualHull?.model !== vh.model)) {
    return reject(SCAFFOLD_OBS_CODES.notApplied, 'localSearch 缺少逐区域搜索记录或脚手架未使用最终拟合模型');
  }
  if (planInfo?.visualHull?.parts !== fittedParts) {
    return reject(SCAFFOLD_OBS_CODES.notApplied,
      '脚手架计划没有采用这份拟合结果（planInfo.visualHull.parts 与 diag.visualHull.parts 不是同一数组）：不允许把模板骨架当「已用先验」回包');
  }
  return { ok: true, stats };
}

/**
 * 17-G 入口门禁：`structureSearch:true` 只接受「纯照片 + 显式 dims + 显式 partAccurate」这一种组合。
 *
 * 冲突项、模式项、dims 与开关本身全部在这里**写盘之前**具名拒绝，且不发一次照片诊断；
 * 与 BOM / 参考模型路径的组合连文件都不会被读（调用方在读取冲突路径之前调用本函数）。
 * `structureSearch !== true` 时只返回 `{ ok:true, dims:null }`，既有行为逐字不变。
 *
 * @param {object} args MCP 工具入参
 * @returns {{ok:true, dims:object|null}|{ok:false, code:string, error:string}}
 */
export function gateScaffoldStructureSearch(args = {}) {
  if (args.structureSearch !== true) return { ok: true, dims: null };
  const code = SCAFFOLD_STRUCTURE_CODES.invalid;
  const conflicts = ['modelPath', 'bom', 'bomPath', 'observations', 'observationsPath', 'observationPriors',
    'surfaceHints', 'inventory', 'assemblies', 'cavities', 'decisions'].filter((k) => provided(args, k));
  if (conflicts.length) {
    return reject(code, `structureSearch 首版只做纯照片显式尺寸：不能与 ${conflicts.join('、')} 组合`);
  }
  const modes = ['l4', 'noVisualHull', 'localSearch', 'expandToParts'].filter((k) => args[k] === true);
  if (modes.length) {
    return reject(code, `structureSearch 不能与 ${modes.join('、')} 组合：它在无提示 Visual Hull 成品上做，与局部试拼互斥`);
  }
  if (args.partAccurate !== true) {
    return reject(code, '使用 structureSearch 必须先显式传 partAccurate:true：结构搜索只在零件级精确拟合的成品上运行，不开就是静默无效');
  }
  // 与 localSearch 同一套各轴上限：没有可靠的绝对尺寸就不能判定「离开原位置一格」是否合法。
  const dims = parseDimsOverride(args.dims);
  if (!dims || !Object.values(dims).every((v) => Number.isSafeInteger(v) && v <= 256)
    || dims.xStuds * dims.yPlates * dims.zStuds > 131072) {
    return reject(code, 'structureSearch 需要显式传入纯照片的 dims，各轴 2 至 256，体素数至多 131072');
  }
  return { ok: true, dims };
}

/**
 * 17-G 生效核对：结构搜索真的跑了、基线真的是无提示拟合、脚手架真的采用了这份成品。
 *
 * 缺失 grid / 拟合失败 / 降级 / 没跑出零件 / 没有 `structureSearch` 记录 / 计划用了另一份模型，
 * 任一条都以 `structure-search-unavailable` **写盘之前**失败——不把模板骨架或旧拟合冒充成结构搜索结果。
 *
 * @returns {{ok:true, stats:object}|{ok:false, code:string, error:string}} `stats` 直接用于回包
 */
export function verifyScaffoldStructureApplied({ diag = null, planInfo = null } = {}) {
  const code = SCAFFOLD_STRUCTURE_CODES.unavailable;
  const vh = diag?.visualHull ?? null;
  if (vh?.structureSearchFailed) return reject(code, `结构搜索不可用：${vh.structureSearchFailed.error}`);
  if (!vh || vh.enabled !== true) {
    return reject(code, `Visual Hull 没有被启用（reason=${vh?.reason ?? 'unknown'}）：没有无提示拟合基线，结构搜索无从执行`);
  }
  if (vh.degraded === true) {
    return reject(code, `Visual Hull 已降级（reason=${vh.reason ?? 'unknown'}）：降级基线不允许当作结构搜索的起点`);
  }
  if (vh.fitFailed) return reject(code, `零件级拟合失败（${vh.fitFailed}）：没有可搜索的基线成品`);
  if (!vh.grid) return reject(code, '缺少雕刻网格：结构搜索需要以照片雕刻网格为基线证据');
  const parts = Array.isArray(vh.parts) ? vh.parts : [];
  if (!parts.length) return reject(code, 'Visual Hull 没有产出任何零件：结构搜索没有基线');
  const stats = vh.fitStats?.partAccurate?.structureSearch ?? null;
  if (!stats) {
    return reject(code, '结构搜索没有记录（fitStats.partAccurate.structureSearch 缺失）：诊断没有真的跑结构搜索');
  }
  if (!planInfo?.visualHull || planInfo.visualHull.parts !== parts || planInfo.visualHull.model !== vh.model) {
    return reject(code, '脚手架计划没有采用这份结构搜索结果（parts/model 不是同一对象）：拒绝把别的骨架当成功结果');
  }
  return { ok: true, stats };
}

/**
 * 17-H 入口门禁：`multiHypothesis:true` 只接受「纯照片 + 显式 dims + 显式 partAccurate」这一种组合。
 *
 * 冲突项、模式项、开关类型、绑定 id 语法与 dims 全部在**读取任何冲突路径、写盘之前**具名拒绝，
 * 且不发一次照片诊断；与 BOM / 参考模型 / 观察先验 / 结构搜索的组合连文件都不会被读
 * （调用方在读取冲突路径之前调用本函数）。三个开关都没出现（`hypothesisImages:false` 视同缺省）时
 * 只返回 `{ ok:true, dims:null, hypothesisId:null }`，既有行为逐字不变。
 *
 * `hypothesisId` / `hypothesisImages` 是 `multiHypothesis` 的子开关：前者没有多假设就无候选可绑，
 * 后者没有多假设就无对照可画，单独打开一律具名拒绝（与 `expandToParts` 同一口径）。
 *
 * @param {object} args MCP 工具入参
 * @returns {{ok:true, dims:object|null, hypothesisId:string|null}|{ok:false, code:string, error:string}}
 */
export function gateScaffoldHypotheses(args = {}) {
  const code = SCAFFOLD_HYPOTHESIS_CODES.invalid;
  // 开关只认布尔：字符串 'true' / 1 / null 一律拒绝，绝不做隐式转换（写错的表达式不得静默生效）。
  // 类型判定必须先于「未启用就直接放行」：`multiHypothesis:'true'` 是写错，不是缺省。
  for (const key of ['multiHypothesis', 'hypothesisImages']) {
    if (provided(args, key) && typeof args[key] !== 'boolean') {
      return reject(code, `${key} 必须是布尔值，收到 ${args[key] === null ? 'null' : typeof args[key]}`);
    }
  }
  if (provided(args, 'hypothesisId') && typeof args.hypothesisId !== 'string') {
    return reject(code, `hypothesisId 必须是 64 位小写十六进制内容摘要，收到 ${args.hypothesisId === null ? 'null' : typeof args.hypothesisId}`);
  }
  const enabled = args.multiHypothesis === true;
  if (!enabled && args.hypothesisId === undefined && args.hypothesisImages !== true) {
    return { ok: true, dims: null, hypothesisId: null };
  }
  if (!enabled) {
    return reject(code, 'hypothesisId / hypothesisImages 只在 multiHypothesis:true 时生效：没有多假设选择就没有可绑定的候选或对照图');
  }
  // 语法错误在本层拒绝（`hypothesis-invalid`）；格式合法但不在本轮候选里由诊断侧拒绝（`hypothesis-mismatch`）。
  if (provided(args, 'hypothesisId') && !HYPOTHESIS_ID.test(args.hypothesisId)) {
    return reject(code, 'hypothesisId 必须是 64 位小写十六进制内容摘要（格式不符一律拒绝：合法 id 只由本轮候选产生）');
  }
  const conflicts = ['modelPath', 'bom', 'bomPath', 'observations', 'observationsPath', 'observationPriors',
    'surfaceHints', 'inventory', 'assemblies', 'cavities', 'decisions'].filter((k) => provided(args, k));
  if (conflicts.length) {
    return reject(code, `multiHypothesis 首版只做纯照片显式尺寸：不能与 ${conflicts.join('、')} 组合`);
  }
  const modes = ['l4', 'noVisualHull', 'localSearch', 'expandToParts', 'structureSearch'].filter((k) => args[k] === true);
  if (modes.length) {
    return reject(code, `multiHypothesis 不能与 ${modes.join('、')} 组合：它在无提示 Visual Hull 成品上比较，与先验/局部试拼/结构搜索互斥`);
  }
  if (args.partAccurate !== true) {
    return reject(code, '使用 multiHypothesis 必须先显式传 partAccurate:true：另一套骨架只在零件级精确拟合的成品上比较，不开就是静默无效');
  }
  // 与 localSearch / structureSearch 同一套各轴上限：比较「另一套完整骨架」必须先有可信的绝对尺寸。
  const dims = parseDimsOverride(args.dims);
  if (!dims || !Object.values(dims).every((v) => Number.isSafeInteger(v) && v <= 256)
    || dims.xStuds * dims.yPlates * dims.zStuds > 131072) {
    return reject(code, 'multiHypothesis 需要显式传入纯照片的 dims，各轴 2 至 256，体素数至多 131072');
  }
  return { ok: true, dims, hypothesisId: provided(args, 'hypothesisId') ? args.hypothesisId : null };
}

/**
 * 多假设 summary 的接口形态核对（只查形状与自洽，不评分：分数由 B、选择由 A 决定）。
 *
 * @returns {string|null} 不合约时返回最短原因，合约时返回 null
 */
function hypothesisSummaryProblem(summary) {
  if (!isRecord(summary)) return 'summary 必须是对象';
  if (!HYPOTHESIS_ID.test(summary.baselineId)) return 'baselineId 必须是 64 位小写十六进制摘要';
  if (!HYPOTHESIS_ID.test(summary.selectedId)) return 'selectedId 必须是 64 位小写十六进制摘要';
  if (!['baseline', 'auto', 'explicit'].includes(summary.selection)) return 'selection 只能是 baseline / auto / explicit';
  if (!countNumber(summary.tried)) return 'tried 必须是非负整数';
  if (!Array.isArray(summary.candidates) || !summary.candidates.length || summary.candidates.length > 3) {
    return 'candidates 必须是 1 至 3 条（含基线，最多 3 套）';
  }
  const ids = new Set();
  for (const candidate of summary.candidates) {
    if (!isRecord(candidate)) return 'candidates[*] 必须是对象';
    if (!HYPOTHESIS_ID.test(candidate.id)) return 'candidates[*].id 必须是 64 位小写十六进制摘要';
    if (ids.has(candidate.id)) return `candidates 里出现重复 id：${candidate.id}`;
    ids.add(candidate.id);
    if (!nonEmptyString(candidate.source)) return 'candidates[*].source 必须是非空字符串';
    if (!countNumber(candidate.parts)) return 'candidates[*].parts 必须是非负整数';
    if (!unitNumber(candidate.score)) return 'candidates[*].score 必须是 0 至 1 的有限数';
    if (!Array.isArray(candidate.views) || !candidate.views.length) return 'candidates[*].views 必须是非空数组';
    for (const view of candidate.views) {
      if (!isRecord(view)) return 'candidates[*].views[*] 必须是对象';
      if (typeof view.photoId !== 'string' && view.photoId !== null) return 'views[*].photoId 必须是字符串或 null';
      for (const key of ['iou', 'edge', 'score']) {
        if (!unitNumber(view[key])) return `views[*].${key} 必须是 0 至 1 的有限数`;
      }
    }
  }
  if (!ids.has(summary.baselineId)) return '基线必须留在 candidates 里（最多 3 套，包括基线）';
  if (summary.selection === 'baseline' && summary.selectedId !== summary.baselineId) {
    return 'selection=baseline 时 selectedId 必须等于 baselineId';
  }
  if (!isRecord(summary.rejected)) return 'rejected 必须是按原因计数的对象';
  if (Object.values(summary.rejected).some((n) => !countNumber(n))) return 'rejected 的值必须是非负整数';
  return null;
}

/**
 * 17-H 生效核对：多假设真的跑了、记录自洽、脚手架真的采用了被选中的那套成品，再允许写盘。
 *
 * 缺失基线 / A 不可用 / 没有 `hypotheses` 记录 / 候选声明件数与成品不符 / 计划用了另一份模型，
 * 任一条都以 `hypothesis-unavailable` **写盘之前**失败；绑定的 id 没被选中是 `hypothesis-mismatch`。
 * 绝不把模板骨架、旧拟合或别的骨架冒充成「按 id 选中的那套」。
 *
 * @returns {{ok:true, stats:object}|{ok:false, code:string, error:string}} `stats` 直接用于回包
 */
export function verifyScaffoldHypothesesApplied({ diag = null, planInfo = null, requestedId = null } = {}) {
  const code = SCAFFOLD_HYPOTHESIS_CODES.unavailable;
  const vh = diag?.visualHull ?? null;
  const failed = vh?.hypothesisFailed ?? null;
  if (failed) {
    const named = Object.values(SCAFFOLD_HYPOTHESIS_CODES).includes(failed.code) ? failed.code : code;
    return reject(named, `多假设选择失败：${failed.error ?? 'no-detail'}`);
  }
  if (!vh || vh.enabled !== true) {
    return reject(code, `Visual Hull 没有被启用（reason=${vh?.reason ?? 'unknown'}）：没有可比较的无提示基线，多假设无从开始`);
  }
  if (vh.fitFailed) return reject(code, `零件级拟合失败（${vh.fitFailed}）：没有可比较的基线成品`);
  if (!vh.grid) return reject(code, '缺少雕刻网格：多假设比较需要以照片雕刻网格为基线证据');
  const parts = Array.isArray(vh.parts) ? vh.parts : [];
  if (!parts.length) return reject(code, 'Visual Hull 没有产出任何零件：多假设没有基线');
  const summary = vh.fitStats?.partAccurate?.hypotheses ?? null;
  if (!summary) {
    return reject(code, '多假设没有记录（fitStats.partAccurate.hypotheses 缺失）：诊断没有真的比较多套骨架');
  }
  const problem = hypothesisSummaryProblem(summary);
  if (problem) return reject(code, `多假设记录不符合接口约定：${problem}`);
  const selected = summary.candidates.find((c) => c.id === summary.selectedId);
  if (!selected) return reject(code, `选中的 id ${summary.selectedId} 不在候选列表里`);
  if (selected.parts !== parts.length) {
    return reject(code, `候选 ${selected.id} 声明的件数 ${selected.parts} 与成品 ${parts.length} 不符（报告与成品不一致）`);
  }
  if (!planInfo?.visualHull || planInfo.visualHull.parts !== parts || planInfo.visualHull.model !== vh.model) {
    return reject(code, '脚手架计划没有采用这套多假设成品（parts/model 不是同一对象）：拒绝把别的骨架当成功结果');
  }
  if (requestedId != null && (summary.selection !== 'explicit' || summary.selectedId !== requestedId)) {
    return reject(SCAFFOLD_HYPOTHESIS_CODES.mismatch,
      `要求的方案 ${requestedId} 没有被选中（selection=${summary.selection}，selected=${summary.selectedId}）`);
  }
  return { ok: true, stats: summary };
}
