import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { carveVisualHull, fitHullToParts, resolveViewPose, analyzeVisualHullViews, cleanMaskForHull, resolveAnchorBBox } from '../visual-hull.js';
import { rotatePrepared, maskBBox, maskSymmetryAxes } from '../diff.js';
import { projectModelBoxesOrtho, scorePreparedMasksCpu } from '../cpu-raster.js';
import { boxesCollide, partBoxes, validate } from '../core.js';
import { parseDimsOverride, evaluateScaleGate } from './scale-gate.js';
import { computeModelSpan } from './layer-profile.js';
import { fitPartsAccurate, localSurfaceObservations } from './parts/part-accurate-fitter.js';
import { rescueLowContrastMask } from './low-contrast-mask.js';
import { clipRegionToGrid, compileObservationPriors, normalizeObservationRegion } from './vlm/observation-priors.js';
import {
  VH_VOTE_SEQUENCE,
  chooseVisualHullCandidate,
  chooseSharperVisualHull,
  losesSideCladdings,
  shouldStopCarving,
  spanScaleError,
} from './vh-scale-policy.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 结构审计码：放宽票选引入的虚假体积通常先在这四类上炸，因此选择候选时它们优先于尺度。 */
const STRUCTURAL_CODES = new Set([
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
  'hinge-overconstrained',
  'mech-collision',
]);

/** 精选件号与 `visual-hull.js` 同源。带观察先验的拟合直接调用 fitter。 */
let CURATED_IDS = null;
function curatedPartIds() {
  if (!CURATED_IDS) {
    try {
      const p = path.join(__dirname, '../../../catalog/parts.json');
      CURATED_IDS = fs.existsSync(p) ? new Set(Object.keys(JSON.parse(fs.readFileSync(p, 'utf8')).parts || {})) : new Set();
    } catch {
      CURATED_IDS = new Set();
    }
  }
  return CURATED_IDS;
}

/** 将归一化主体框转到 rotatePrepared 使用的顺时针像素坐标系。 */
function rotateSubject(subject, deg = 0) {
  if (!Array.isArray(subject) || subject.length !== 4 || !subject.every(Number.isFinite)) return null;
  const [x, y, w, h] = subject;
  switch (((Math.round(deg / 90) % 4) + 4) % 4) {
    case 1: return [1 - y - h, x, h, w];
    case 2: return [1 - x - w, 1 - y - h, w, h];
    case 3: return [y, 1 - x - w, h, w];
    default: return subject;
  }
}

/**
 * 把低对比度救援叠加到候选视角上（**原地**改写每个候选的 `maskInfo`）。返回逐视角审计数组。
 *
 * 在 `analyzeVisualHullViews` **之前**执行：它的筛子会对 `degraded` 掩膜直接丢视角
 * （`reason: 'degraded-mask'`），而白底白件最坏的情形正是「边界吸收不足 → 降级」，
 * 先筛后救等于把要救的那批提前扔掉。
 *
 * 只救**自带解码像素**的视角：照片走 `extractPhotoMask` 时都带 `rgba`，就地增强零额外解码；
 * 内联/外部掩膜没有像素时记 `reason:'no-pixels'` 后跳过——不猜、不重读盘。
 *
 * 采纳后同步改写 `mask` / `bgRatio` / `fgComponents` / `fragmentation` / `maskMainRatio`，
 * `maskPath` 标成 `low-contrast-rescue`；`degraded` 只允许「由坏变好」，绝不把原本不降级的视角
 * 拖成降级。返回的审计数组写进 `visualHull.lowContrastRescue`，让「这一轮是救出来的」可追溯。
 */
function applyLowContrastToCandidates(candidates) {
  const audit = [];
  /** 对单份 prepared 掩膜做救援；返回 `{ info, accepted, reason?, stats? }`。 */
  const rescuePrepared = (info, subject) => {
    const rescued = rescueLowContrastMask({
      rgba: info.rgba ?? null, w: info.w, h: info.h, baseMask: info.mask, subject,
    });
    if (!rescued.accepted) return { info, accepted: false, reason: rescued.reason, stats: rescued.stats };
    return {
      accepted: true,
      stats: rescued.stats,
      info: {
        ...info,
        mask: rescued.mask,
        bgRatio: rescued.bgRatio,
        maskPath: 'low-contrast-rescue',
        fgComponents: rescued.components,
        fragmentation: rescued.fragmentation,
        maskMainRatio: rescued.components.main,
        degraded: info.degraded && rescued.components.main < (info.fragmentation?.main ?? 0),
        rescueStats: { ...(info.rescueStats || {}), lowContrast: rescued.stats },
      },
    };
  };

  for (const it of candidates) {
    const info = it.maskInfo;
    const photoId = it.photoId ?? it.photo?.id ?? it.file ?? null;
    if (!info?.mask) {
      audit.push({ photoId, accepted: false, reason: 'no-mask' });
      continue;
    }
    const subject = it.photo?.subject;
    const main = rescuePrepared(info, rotateSubject(subject, it.appliedRot90));
    // 标定滚转与清单不一致时会从 rawMaskInfo 重转，原始掩膜使用未旋转的框。
    const raw = it.rawMaskInfo && it.rawMaskInfo !== info ? rescuePrepared(it.rawMaskInfo, subject) : null;
    if (raw?.accepted) it.rawMaskInfo = raw.info;
    if (main.accepted) it.maskInfo = main.info;
    audit.push({
      photoId,
      accepted: main.accepted,
      ...(main.accepted ? {} : { reason: main.reason }),
      stats: main.stats,
      ...(raw ? { rawAccepted: raw.accepted } : {}),
    });
  }
  return audit;
}

/**
 * occupiedVoxelSpan：雕刻网格里**被占据体素**的三轴跨度（不含空的边缘格）。
 *
 * 为什么不能直接用 `grid.dims`：`dims` 是雕刻目标（声明值），体素可以只占其中一段。
 * `60239` 的失效正是「网格声明 `16×12×12`，但占据体素只有 `z=0..6`」——
 * 用 `dims` 当实测跨度会把这段空洞完全掩盖掉。
 *
 * @param {import('../visual-hull.js').VoxelGrid} grid
 * @returns {{xStuds:number,zStuds:number,yPlates:number}|null} 空网格返回 null
 */
function occupiedVoxelSpan(grid) {
  let minX = Infinity, maxX = -1, minY = Infinity, maxY = -1, minZ = Infinity, maxZ = -1;
  for (let y = 0; y < grid.yPlates; y++) {
    for (let z = 0; z < grid.zStuds; z++) {
      for (let x = 0; x < grid.xStuds; x++) {
        if (!grid.get(x, y, z)) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
  }
  if (maxX < 0) return null;
  return { xStuds: maxX - minX + 1, zStuds: maxZ - minZ + 1, yPlates: maxY - minY + 1 };
}

/** Clip subtractive hints to the supported space beside measured columns. */
function protectObservedColumns(priors, columns) {
  const warnings = Array.isArray(priors.warnings) ? [...priors.warnings] : [];
  const cavityBoxes = Array.isArray(priors.cavityBoxes) ? priors.cavityBoxes : [];
  const remainingCavities = [];
  const volume = (b) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0) * Math.max(0, b.z1 - b.z0);
  for (const cavity of cavityBoxes) {
    let box = cavity.box;
    for (const { x, z, y0, y1 } of columns) {
      if (!box || x < box.x0 || x >= box.x1 || z < box.z0 || z >= box.z1 || y0 >= box.y1 || y1 <= box.y0) continue;
      // Keep the largest remaining box so each measured cavity retains its
      // identity and the fitter can audit its actual subtraction.
      const opening = { ...box, y0: Math.max(box.y0, y0), y1: Math.min(box.y1, y1) };
      const fragments = [{ ...opening, x1: x }, { ...opening, x0: x + 1 },
        { ...opening, z1: z }, { ...opening, z0: z + 1 }];
      box = fragments.reduce((largest, fragment) => volume(fragment) > volume(largest) ? fragment : largest);
      if (!volume(box)) box = null;
    }
    if (box === cavity.box) remainingCavities.push(cavity);
    else {
      warnings.push({ code: 'obs-cavity-conflicts-with-column', id: cavity.id, stage: 'cavity',
        message: `Cavity ${cavity.id} was clipped around a column supported by both level silhouettes.` });
      if (box) remainingCavities.push({ ...cavity, box });
    }
  }
  return { ...priors, cavityBoxes: remainingCavities, warnings };
}

/** 比较最终零件多重集。重新分步、编号、枚举顺序都不构成改动。 */
function checkLocalRefit(baseline, proposal, observations, catalog) {
  const delta = new Map();
  for (const [fit, sign] of [[baseline, -1], [proposal, 1]]) {
    for (const p of fit.fitResult.parts) {
      const key = JSON.stringify([p.part, p.color, p.at, p.rot ?? 0, p.up ?? '+y', p.snot ?? 0, p.pose ?? null]);
      const count = (delta.get(key)?.count ?? 0) + sign;
      if (count) delta.set(key, { p, count });
      else delta.delete(key);
    }
  }
  const stats = proposal.fitResult.stats.partAccurate.observationPriors;
  const hits = stats.surfaceHintHits ?? {};
  const surfaces = Array.isArray(observations.surfaces) ? observations.surfaces : [observations.surfaces];
  const boxes = surfaces.map((s) => clipRegionToGrid(normalizeObservationRegion(s.region).box, baseline.grid)).filter(Boolean);
  const touches = (p) => boxesCollide(partBoxes(p, catalog.parts[p.part]), boxes);
  let warning;
  if (!Object.values(hits).some((n) => n > 0)) {
    warning = { code: 'obs-local-no-hit', msg: '没有命中局部表面格，保留原拟合' };
  } else if (!delta.size) {
    warning = { code: 'obs-local-unchanged', msg: '局部表面提示未改变最终选件，保留原拟合' };
  } else if ([...delta.values()].some(({ p }) => !touches(p))) {
    warning = { code: 'obs-local-outside-region', msg: '局部方案改动了提示区域外的零件，已回退到原拟合' };
  } else if (proposal.validation.errors || proposal.validation.structuralTotal
    || !proposal.fitResult.stats.partAccurate.hardGate.ok || (baseline.spanGate.ok && !proposal.spanGate.ok)) {
    warning = { code: 'obs-local-unsafe', msg: '局部方案未通过结构或尺度检查，已回退到原拟合' };
  }
  // enabled 表示拟合器实际执行了提示通道。只有 applied 表示有零件改动且已采纳。
  const result = warning ? baseline : proposal;
  result.fitResult.stats.partAccurate.observationPriors = {
    ...stats, scope: observations.scope, applied: !warning, attemptedSurfaceHintHits: hits,
    surfaceHintHits: warning ? {} : hits,
    warnings: warning ? [...stats.warnings, warning] : stats.warnings,
  };
  return result;
}

/**
 * 成品复核与记账：逐区域局部试拼（17-C）与结构搜索（17-G）共用同一份口径。
 *
 * 记录之外不得有任何零件被改动：未涉及的件按 id 逐字段守恒，报告移除的 id 必须真的消失、
 * 报告新增的 id 必须真的在成品里，件数也要对得上；随后重跑物理校验，复核单项结构与六个边界，
 * 再按起始高度重算分层件数与家族直方图。任一条不符就抛错——宁可失败，也不把记录与成品不符的结果报成功。
 */
function acceptRefit(baseline, { model, removedIds, addedIds, partAccurate, catalog, symmetryViews, label }) {
  const { fitResult, grid } = baseline;
  const stats = { ...fitResult.stats, partAccurate };
  // 重新量成品。雕刻、剥壳、修复前记录与输入表面分类仍属于无提示基线。
  const { parts } = model;
  const finalById = new Map(parts.map((p) => [p.id, p]));
  if (finalById.size !== parts.length) throw new Error(`${label} 成品存在重复零件 id`);
  const signature = (p) => JSON.stringify([p.part, p.color, p.at, p.rot ?? 0, p.up ?? '+y',
    p.snot ?? 0, p.step ?? null, p.status ?? null]);
  for (const part of fitResult.parts) {
    if (removedIds.has(part.id)) {
      if (finalById.has(part.id)) throw new Error(`${label} 报告移除了 ${part.id}，但成品仍含该件`);
      continue;
    }
    const kept = finalById.get(part.id);
    if (!kept || signature(kept) !== signature(part)) throw new Error(`${label} 改动了未涉及的零件 ${part.id}`);
  }
  for (const id of addedIds) if (!finalById.has(id)) throw new Error(`${label} 报告新增的 ${id} 不在成品中`);
  if (parts.length !== fitResult.parts.length - removedIds.size + addedIds.size) {
    throw new Error(`${label} 成品件数与记录不符`);
  }
  const report = validate(model, catalog, { seamAudit: true, motionAudit: true });
  const structuralCodes = report.warnings.filter((w) => STRUCTURAL_CODES.has(w.code));
  const { connectedComponents } = report.stats;
  const span = computeModelSpan(model, catalog);
  const spanGate = evaluateScaleGate({ label: 'built-vs-declared', reconstructed: span, expected: grid });
  if (!parts.length || report.errors.length || structuralCodes.length || connectedComponents !== 1
    || (partAccurate.hardGate.inputGrounded && span.minY > 0)
    || ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ'].some((k) => Math.abs(span[k] - baseline.span[k]) > 1e-8)) {
    throw new Error(`${label} 最终模型未通过结构或跨度复核`);
  }
  partAccurate.audit = { errors: report.errors.length, structural: structuralCodes.length, structuralCodes, connectedComponents };
  partAccurate.hardGate = { ...partAccurate.hardGate, ok: true, reasons: [] };
  stats.spanInvariant = { ...stats.spanInvariant, built: spanGate.reconstructed, ok: spanGate.ok, reasons: spanGate.reasons };
  stats.totalParts = parts.length;
  stats.slopeCount = stats.plateCount = stats.brickCount = 0;
  const familyHistogram = {};
  // 同层拆合保留原分层及其掩膜证据，按零件起始高度重算每层实际件数。
  // 落不进任何层的件（如超出最后一层的 snot 件）不静默丢弃，单独记账。
  const courses = fitResult.courses.map((c) => ({ ...c, partCount: 0 }));
  const courseAudit = { assigned: 0, unassignedIds: [] };
  for (const p of parts) {
    const { kind, h } = catalog.parts[p.part];
    familyHistogram[kind] = (familyHistogram[kind] ?? 0) + 1;
    if (kind === 'slope' || kind === 'cslope') stats.slopeCount++;
    else if (h === 1) stats.plateCount++;
    else stats.brickCount++;
    const course = courses.find((c) => c.y <= p.at[1] && p.at[1] < c.y + c.h);
    if (course) { course.partCount++; courseAudit.assigned++; } else courseAudit.unassignedIds.push(p.id);
  }
  partAccurate.familyHistogram = familyHistogram;
  partAccurate.courseAudit = courseAudit;
  return {
    ...baseline, span, spanGate, spanError: spanScaleError(span, grid),
    ...(baseline.builtSilhouettes ? { builtSilhouettes: auditBuiltSilhouettes(model, catalog, symmetryViews) } : {}),
    validation: { errors: report.errors.length, structuralTotal: structuralCodes.length, connectedComponents },
    fitResult: { ...fitResult, model, parts, stats, courses },
  };
}

/** 只试拼胜出的无提示模型。各区域的命中从搜索记录汇总，不把尝试计作采纳。 */
async function searchSelectedSurfaces(baseline, observations, catalog, symmetryViews, { expandToParts = false } = {}) {
  const { searchLocalSurfaces } = await import('./choices/local-search.js');
  const { fitResult, grid } = baseline;
  // 扩展开关只在显式打开时下传：关闭时与 17-C 逐字一致（search 回包不多出任何字段）。
  const { model, search } = searchLocalSurfaces({ model: fitResult.model, catalog, observations, grid,
    ...(expandToParts === true ? { expandToParts: true } : {}) });
  const attemptedSurfaceHintHits = {}, surfaceHintHits = {};
  const warnings = [...fitResult.stats.partAccurate.observationPriors.warnings];
  for (const { id, kind, hits, applied, reason } of search.regions) {
    if (hits > 0) {
      attemptedSurfaceHintHits[kind] = (attemptedSurfaceHintHits[kind] ?? 0) + hits;
      if (applied) surfaceHintHits[kind] = (surfaceHintHits[kind] ?? 0) + hits;
    }
    if (!applied) warnings.push({ id, code: `obs-local-${reason}`, reason, msg: `局部表面 ${id} 未采纳（${reason}）` });
  }
  const partAccurate = {
    ...fitResult.stats.partAccurate,
    observationPriors: {
      ...fitResult.stats.partAccurate.observationPriors,
      enabled: true, scope: observations.scope, applied: search.accepted > 0,
      surfaceHints: observations.surfaces.length, preferredFamilies: [],
      attemptedSurfaceHintHits, surfaceHintHits, warnings, search,
    },
  };
  const stats = { ...fitResult.stats, partAccurate };
  if (!search.accepted) return { ...baseline, fitResult: { ...fitResult, stats } };
  return acceptRefit(baseline, {
    model,
    removedIds: new Set(search.regions.flatMap((r) => r.removedIds ?? [])),
    addedIds: new Set(search.regions.flatMap((r) => r.addedIds ?? [])),
    partAccurate, catalog, symmetryViews, label: 'localSearch',
  });
}

/**
 * 17-G 结构搜索：只在无提示基线胜出之后被动态加载并调用**一次**。
 *
 * 未采纳时模型逐件不变（只挂统计）；采纳时按 A 的记录复用 `acceptRefit` 的成品复核与记账。
 * A 不在、回包不合约或成品复核不过一律以 `structure-search-unavailable` 失败，绝不降级成「看起来跑了」。
 * 原雕刻网格只作为照片证据只读，`observationPriors` 一个字段都不动。
 */
async function searchStructureWinner(baseline, catalog, symmetryViews) {
  const { fitResult, grid } = baseline;
  const unavailable = (error) => ({ failure: { code: 'structure-search-unavailable', error } });
  if (!grid || !Array.isArray(fitResult?.parts) || !fitResult.parts.length) {
    return unavailable('没有可用的无提示拟合基线（缺雕刻网格或零件），结构搜索无从开始');
  }
  let searchStructure;
  try {
    ({ searchStructure } = await import('./choices/structure-search.js'));
  } catch (err) {
    return unavailable(`结构搜索模块不可用：${String(err?.message || err)}`);
  }
  if (typeof searchStructure !== 'function') return unavailable('结构搜索模块没有导出 searchStructure');
  let result;
  try {
    result = searchStructure({ model: fitResult.model, catalog, grid });
  } catch (err) {
    return unavailable(`结构搜索执行失败：${String(err?.message || err)}`);
  }
  const problem = structureSearchProblem(result?.search);
  if (problem) return unavailable(`结构搜索回包不符合接口约定：${problem}`);
  const search = result.search;
  const partAccurate = { ...fitResult.stats.partAccurate, structureSearch: search };
  if (!search.accepted) return { chosen: { ...baseline, fitResult: { ...fitResult, stats: { ...fitResult.stats, partAccurate } } } };
  try {
    return {
      chosen: acceptRefit(baseline, {
        model: result.model,
        removedIds: new Set(search.regions.flatMap((r) => r.removedIds ?? [])),
        addedIds: new Set(search.regions.flatMap((r) => r.addedIds ?? [])),
        partAccurate, catalog, symmetryViews, label: 'structureSearch',
      }),
    };
  } catch (err) {
    return unavailable(`结构搜索成品未通过复核：${String(err?.message || err)}`);
  }
}

/** A 的回包必须先自洽才允许进入成品复核：只采纳一条经 B 支持、有效正分的局部改动。 */
function structureSearchProblem(search) {
  if (!search || typeof search !== 'object' || Array.isArray(search)) return 'search 必须是对象';
  for (const key of ['attempted', 'examined']) if (!Number.isSafeInteger(search[key]) || search[key] < 0) return `search.${key} 必须是非负整数`;
  if (search.accepted !== 0 && search.accepted !== 1) return 'search.accepted 只能是 0 或 1';
  if (!search.rejected || typeof search.rejected !== 'object' || Array.isArray(search.rejected)) return 'search.rejected 必须是按原因计数的对象';
  if (!Array.isArray(search.regions)) return 'search.regions 必须是数组';
  if (!search.accepted) return search.regions.length ? '未采纳时 regions 必须为空（不记录未落地的改动）' : null;
  if (search.regions.length !== 1) return '采纳时必须恰好一条 regions 记录';
  const [region] = search.regions;
  if (region?.id !== 'structure-1' || region.applied !== true || region.reason !== 'accepted'
    || !['split', 'merge', 'retile', 'grow', 'trim'].includes(region.kind)) return 'regions[0] 必须是 structure-1 的接受记录（kind 限 split/merge/retile/grow/trim）';
  if (!Array.isArray(region.evidence) || !region.evidence.length || !region.evidence.every((id) => typeof id === 'string' && id)) {
    return '采纳方案的 evidence 必须是非空照片 id 列表';
  }
  if (!Number.isFinite(region.score) || region.score <= 0) return '采纳方案的 score 必须是有效正分';
  if (!Array.isArray(region.removedIds) || !region.removedIds.length || !Array.isArray(region.addedIds) || !region.addedIds.length) {
    return '采纳方案必须同时记录被移除与新增的零件 id';
  }
  return null;
}

/** 17-H 多假设的具名失败码（与 MCP 门禁同一组字符串；改这里就是改契约）。 */
const HYPOTHESIS_CODES = new Set(['hypothesis-invalid', 'hypothesis-mismatch', 'hypothesis-unavailable']);

/**
 * 多假设额外拟合允许的可选参数（**只有这三个**）：逐条按真实类型校验后才透传给 `fitHullToParts`。
 * 未注明的键一律整份拒收（返回 null），绝不让拼错的参数静默生效。
 */
function refitFitOptions(options) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return null;
  const allowed = new Set(['shellThickness', 'thicknessMode', 'forcePlateLayers']);
  if (Object.keys(options).some((key) => !allowed.has(key))) return null;
  const out = {};
  if (options.shellThickness !== undefined) {
    if (![0, 1, 2].includes(options.shellThickness)) return null;
    out.shellThickness = options.shellThickness;
  }
  if (options.thicknessMode !== undefined) {
    if (options.thicknessMode !== 1) return null;
    out.thicknessMode = 1;
  }
  if (options.forcePlateLayers !== undefined) {
    if (!Array.isArray(options.forcePlateLayers) || !options.forcePlateLayers.every((v) => Number.isSafeInteger(v) && v >= 0)) return null;
    out.forcePlateLayers = [...options.forcePlateLayers];
  }
  return Object.keys(out).length ? out : null;
}

/**
 * 17-H 多假设：在无提示赢家之上，按全部可用照片视角独立比较几套完整骨架，再按绑定 id 选一套。
 *
 * 只在显式 `multiHypothesis:true` 时动态加载 A 并调用**一次**。A 不在、回包不合约、选中方案
 * 不是本轮比较过的对象、或额外方案的物理校验不过，一律具名失败（`hypothesis-unavailable`）返回；
 * 绑定的 id 没被选中是 `hypothesis-mismatch`。绝不把模板骨架或别的模型冒充成「按 id 选中的那套」。
 *
 * `refit` 是调用方的闭包（复用同一个 `fitAttempt`）：额外拟合按 A 的请求**追加**在原 `attempts`
 * 之后，已有条目的模型逐件不变；没有开关时这条路径连 A 都不会被加载。
 */
async function chooseHypotheses({ baseline, attempts, catalog, dims, views, requestedId, refit }) {
  const unavailable = (error) => ({ failure: { code: 'hypothesis-unavailable', error } });
  if (!Array.isArray(attempts) || !attempts.includes(baseline) || !baseline?.grid
    || !Array.isArray(views) || !views.length) {
    return unavailable('没有可比较的无提示拟合基线或照片视角，多假设无从开始');
  }
  let chooseHullHypothesis;
  try {
    ({ chooseHullHypothesis } = await import('./hull-hypotheses.js'));
  } catch (err) {
    return unavailable(`多假设模块不可用：${String(err?.message || err)}`);
  }
  if (typeof chooseHullHypothesis !== 'function') return unavailable('多假设模块没有导出 chooseHullHypothesis');
  // 额外拟合只作为候选参与比较：自己也要过物理复核（零 error、单连通）才有资格被选中。
  // 这是有效性闸门，不是评分——选哪一套仍由 A 按 B 的照片证据决定。
  const refitOnce = (grid, options) => {
    let attempt = null;
    try { attempt = refit(grid, options); } catch { attempt = null; }
    if (!attempt || attempt === baseline) return null;
    if (!Array.isArray(attempt.fitResult?.parts) || !attempt.fitResult.parts.length) return null;
    if (attempt.validation?.errors !== 0 || (attempt.validation?.connectedComponents ?? 1) !== 1) return null;
    return attempt;
  };
  let result;
  try {
    result = chooseHullHypothesis({ baseline, attempts, catalog, dims, views, requestedId, refit: refitOnce });
  } catch (err) {
    return unavailable(`多假设选择执行失败：${String(err?.message || err)}`);
  }
  if (!result || result.ok !== true) {
    const named = HYPOTHESIS_CODES.has(result?.code) ? result.code : 'hypothesis-unavailable';
    return { failure: { code: named, error: String(result?.error || '多假设模块没有给出可用结果') } };
  }
  // `chosen` 必须是原 attempt 或本轮 refit 的完整 attempt：靠对象同一性挡掉「自己造一套模型」。
  if (!attempts.includes(result.chosen)) {
    return unavailable('选中方案不是本轮比较过的任何骨架（chosen 不是原 attempt 也不是 refit 的产物）');
  }
  if (!Array.isArray(result.chosen.fitResult?.parts) || !result.chosen.fitResult.parts.length) {
    return unavailable('选中方案没有零件（chosen.fitResult.parts 为空）');
  }
  if (result.chosen.validation?.errors !== 0 || (result.chosen.validation?.connectedComponents ?? 1) !== 1) {
    return unavailable('选中方案未通过物理复核（validate 有 error 或零件不单连通）');
  }
  if (!result.summary || typeof result.summary !== 'object' || Array.isArray(result.summary)) {
    return unavailable('多假设模块没有给出可序列化的 summary');
  }
  const summary = result.summary;
  if (requestedId != null && (summary.selection !== 'explicit' || summary.selectedId !== requestedId)) {
    return {
      failure: {
        code: 'hypothesis-mismatch',
        error: `要求的方案 ${requestedId} 没有被选中（selection=${summary.selection}，selected=${summary.selectedId}）`,
      },
    };
  }
  return { chosen: result.chosen, hypothesis: { summary, preview: result.preview ?? null } };
}

/** A square grid's diagonal can attest to a mirror axis in a level photograph. */
function isLevelDiagonal({ az, el, roll }) {
  return Math.abs(el) < 10 && Math.abs(roll) < 5
    && Math.abs(Math.abs(az - 90 * Math.round(az / 90)) - 45) < 5;
}

function symmetryAboutBounds(mask, w, h, bounds) {
  return bounds && maskSymmetryAxes(mask, w, h, {
    x: (bounds.minX + bounds.maxX) / 2,
    y: (bounds.minY + bounds.maxY) / 2,
  });
}

/** Check that the quantized parts preserve symmetry visible in the observed silhouette. */
function auditBuiltSilhouettes(model, catalog, views) {
  const summaries = views.map((view) => {
    const projected = projectModelBoxesOrtho(model, catalog, {
      az: view.az, el: view.el, roll: view.roll, w: view.w, h: view.h,
    });
    const observed = view.observedAxes;
    const built = maskSymmetryAxes(projected.mask, projected.w, projected.h);
    const symmetryViolation = observed.symmetry >= 0.72 && observed.symmetry - built.symmetry > 0.08;
    const level = Math.abs(view.el) < 10 && Math.abs(view.roll) < 5;
    // A level view can attest to a left-right reflection. An apparently
    // rectangular outline alone cannot establish a matching roof and base.
    const axisViolation = level ? observed.x >= 0.82 && observed.x - built.x > 0.08 : symmetryViolation;
    // The centroid moves when a few legal claddings sit on one side. For
    // corroborated oblique views, also measure both axes about the subject
    // bounds used to anchor the camera.
    const anchored = symmetryViolation && isLevelDiagonal(view) && view.bbox
      ? {
        observed: symmetryAboutBounds(view.mask, view.w, view.h, view.bbox),
        built: symmetryAboutBounds(projected.mask, projected.w, projected.h, projected.bbox),
      }
      : null;
    const { silhouetteIoU } = scorePreparedMasksCpu(view, projected);
    return { photoId: view.photoId, az: view.az, el: view.el, roll: view.roll, height: view.h,
      observed, built, silhouetteIoU, symmetryViolation, axisViolation, ...(anchored ? { anchored } : {}) };
  });
  return {
    violations: summaries.filter((v) => v.symmetryViolation).map((v) => v.photoId),
    axisViolations: summaries.filter((v) => v.axisViolation).map((v) => v.photoId),
    meanIoU: summaries.length ? summaries.reduce((sum, v) => sum + v.silhouetteIoU, 0) / summaries.length : null,
    views: summaries,
  };
}

/**
 * 在多视角照片诊断中运行 Visual Hull 雕刻、Pose 消费与去重分析。
 *
 * `dims` 是**绝对尺寸覆盖**（来自 CLI `--dims` / MCP `dims`）：一旦给出，雕刻网格就用它，
 * 而不是照片反解的 `solvedDimensions`。
 *
 * 为什么必须覆盖：`fitHullToParts` 的产物按网格尺寸缩放，`planScaffold` 又优先复用
 * `diagnosis.visualHull.parts`；所以如果这里仍用 `solvedDimensions`，`--dims` 只会改到
 * 脚手架计划的 courses/plates，搭出来的模型却仍是反解尺寸——实测 `--dims 10x10x30`
 * 回包 `dimensions 10x10x30`，产物只有 4x4x15（cottage 5 视角）。
 */
export async function runVisualHullDiagnosis({
  model,
  catalog,
  frontPhotos,
  sidePhotos,
  topPhotos,
  obliquePhotos = [],
  poseCalibration,
  selectedProfile,
  solvedDimensions,
  dims = null,
  // 默认必须是 null 而不是 'dimensionSolver'：`caller` 的语义是「dims 从哪来」，
  // 只有在 dims 真的被采纳时才有意义。旧默认值让 `dimsSource || 'command-line'`
  // 永远短路成 'dimensionSolver'，命令行的 `--dims` 会被标成照片反解值。
  dimsSource = null,
  opts = {},
}) {
  // 显式降级：`--no-visual-hull` 时连雕刻都不做（旧行为是照常雕刻、由 planScaffold 丢弃，
  // 白白付出最贵的一步）。语义不变：产物退回模板/色带骨架，reason 具名可查。
  //
  // 早退位置刻意放在 `analyzeVisualHullViews` **之后**：`usableViews` / `droppedViews` /
  // `viewCoverage` 是「照片机位覆盖度」的诊断证据，与是否雕刻无关。旧实现提前返回并把
  // 这三项清成空/null，等于把「本可以用哪几张照片、丢了哪几张、为什么丢」一并抹掉，
  // 验收时无法判断降级是旗标导致还是视角不足导致。
  //
  // 尺寸校验复用 `parseDimsOverride`（与 CLI `--dims` 同一口径）：旧实现用
  // `Number(dims[k])` 校验，`null`/`''`/`[]` 都会被 Number() 转成 0 而"通过"，
  // 于是 `dims: null` 的某些形态能解出 1×1×1 的雕刻网格。parseDimsOverride 对
  // 这类输入一律返回 null，并额外要求每轴 ≥ 2 格。
  const dimsOverride = parseDimsOverride(dims);
  const carveDims = dimsOverride || {
    xStuds: solvedDimensions.xStuds,
    yPlates: solvedDimensions.yPlates,
    zStuds: solvedDimensions.zStuds,
  };
  const carveDimsSource = dimsOverride ? (dimsSource || 'command-line') : 'dimensionSolver';
  const effectiveCalibration = Array.isArray(opts.poseCalibration) && opts.poseCalibration.length
    ? opts.poseCalibration
    : poseCalibration;

  // 斜视视角必须参与雕刻：`analyzeVisualHullViews` 的判据是「≥2 条独立视线」，
  // 不要求正交机位。把斜视照片排除在外会让「只有 45°/135° 实拍」的模型集退化成
  // collinear-views-only 而不雕刻（灯笼 GT4 就是这种输入）。
  const allCandidatePhotos = [...frontPhotos, ...sidePhotos, ...topPhotos, ...obliquePhotos].map((it) => {
    const poseInfo = resolveViewPose(it.photo, effectiveCalibration);
    return { ...it, ...poseInfo };
  });

  // ── 低对比度 / 白底白件掩膜增强（Phase 15 包 B，显式 opt-in）────────────────────
  // 为什么在这里而不是在 `photo-convert.js` 抽掩膜处：`photo-convert.js` 是本包**不可修改**
  // 的冻结文件，而 `maskInfo` 已经带着解码后的 `rgba`，在这里叠加救援既能拿到像素，也不必重读盘。
  // 必须在 `analyzeVisualHullViews` **之前**：它的筛子会直接丢掉 `degraded` 掩膜，
  // 而白底白件最坏的情况正是「边界吸收不足 → 降级」——先筛后救等于把要救的那批提前扔了。
  // `opts.lowContrastRescue === true` 才执行；不开启时 `allCandidatePhotos` 与后续结果逐位不变。
  const lowContrastAudit = opts.lowContrastRescue === true
    ? applyLowContrastToCandidates(allCandidatePhotos)
    : null;

  const viewAnalysis = analyzeVisualHullViews(allCandidatePhotos, opts);
  const usableViewRecords = viewAnalysis.usableViews.map((it) => {
    const rot90 = it.adoptedPose.roll ? Math.round(it.adoptedPose.roll / 90) * 90 : 0;
    const orientedMask = rot90 === it.appliedRot90
      ? it.maskInfo
      : (rot90 ? rotatePrepared(it.rawMaskInfo || it.maskInfo, rot90) : (it.rawMaskInfo || it.maskInfo));
    const cleaned = cleanMaskForHull(orientedMask.mask, orientedMask.w, orientedMask.h);
    // ── 锚框必须是**主体**锚框，不是整幅前景并集 ─────────────────────────────────
    // 这个 bbox 会作为显式 `bbox` 透传给 `carveVisualHull`，成为「网格投影框 ↔ 照片像素」
    // 的线性映射基准。取整幅并集时，只要画面里还有第二个物体，主体锚框就被撑大，
    // 低矮细长模型的深度轴随之被整段压掉——而 `validate` 仍报 0 error。
    // 实测 60239（跑车 + 两个橙色路障锥，六向控制图）：
    //   `flat_270` 主体 `43,155-184,230`(142×76) vs 并集 `38,105-286,244`(249×140)，
    //   横向被锥拉宽 75%；`--dims 16x12x12` 的雕刻 Z 只剩 `z=0..6`，
    //   `fitPartsAccurate` 再吃掉边角后产物 `spanZ` 从声明 12 塌到 7（0.58×），
    //   B2 上界 reach 掉到 `6/91`（`partOnlyMax = 0.124`）却一路静默通过。
    // `resolveAnchorBBox` 的判据是纯几何的（最大连通分量 + 裂缝级吸收），
    // 只有单个分量时与 `maskBBox` 逐值相同，因此合成渲染图/填充良好的实拍零改动。
    const anchor = resolveAnchorBBox(cleaned.mask, orientedMask.w, orientedMask.h);
    const bbox = anchor
      ? { minX: anchor.minX, maxX: anchor.maxX, minY: anchor.minY, maxY: anchor.maxY }
      : maskBBox(cleaned.mask, orientedMask.w, orientedMask.h);
    const unionBBox = maskBBox(cleaned.mask, orientedMask.w, orientedMask.h);
    const camRoll = -(it.adoptedPose.roll - rot90);
    return {
      it,
      orientedMask,
      cleanedMask: cleaned.mask,
      bbox,
      unionBBox,
      anchor,
      camRoll,
      audit: {
        photoId: it.photoId,
        file: it.file,
        declaredPose: it.declaredPose,
        adoptedPose: it.adoptedPose,
        poseSource: it.poseSource,
        poseReason: it.poseReason,
        isClipped: it.isClipped,
        bbox,
        // 审计：主体锚框 vs 整幅并集。两者不同就说明画面里有被排除的第二物体，
        // 差值即「锚框被撑大了多少」——低矮细长模型深度轴塌陷的直接证据。
        unionBBox,
        anchorComponents: anchor?.components ?? 0,
        anchorAbsorbed: anchor?.absorbed ?? 0,
      },
    };
  });

  // 所有返回分支共用这一份「未雕刻」基字面量：字段集合与形状在一个地方定义，
  // 下游（planScaffold 读 parts/model/grid）不必按分支判断 `undefined` vs `null`。
  // 早退分支只覆盖差异字段，不再各自重复罗列一遍（重复必漂移）。
  const baseResult = {
    enabled: false,
    strategyUsed: 'band-fallback',
    degraded: viewAnalysis.degraded,
    reason: 'not-run',
    usableViews: usableViewRecords.map((r) => r.audit),
    droppedViews: viewAnalysis.droppedViews,
    viewCoverage: viewAnalysis.viewCoverage,
    voxelCount: 0,
    count: 0,
    fillRatio: 0,
    fitStats: null,
    fitFailed: null,
    parts: null,
    courses: null,
    model: null,
    grid: null,
    dims: carveDims,
    dimsSource: carveDimsSource,
    // 自适应票选的候选审计：未雕刻时恒为空（`selectedAttempt: null` 明确表示"没有选中任何一档"，
    // 不让下游把 `undefined` 与"选了第 0 档"混为一谈）。
    carveAttempts: [],
    selectedAttempt: null,
    // 低对比度掩膜增强的逐视角审计：**只在显式开启时才有这个字段**（默认 `false` 时不新增键，
    // 保证未开启时回包字段集合与旧实现逐字相同）。
    // 开启但无一被采纳时是空数组之外的数组（不是缺键），下游据此能区分「没开」与「开了但全被拒收」。
    ...(lowContrastAudit ? { lowContrastRescue: lowContrastAudit } : {}),
  };

  // 早退分支：诊断字段沿用 baseResult（`reason` 标出降级来自旗标，不是视角不足）。
  if (opts.noVisualHull === true) {
    return {
      ...baseResult,
      degraded: true,
      reason: 'disabled-by-flag',
      dims: null,
      dimsSource: 'disabled-by-flag',
    };
  }

  const hasNonRect = viewAnalysis.usableViews.some((it) => {
    let area = 0;
    const m = it.maskInfo.mask;
    for (let i = 0; i < m.length; i++) if (m[i]) area++;
    const bboxArea = (it.bw || 1) * (it.bh || 1);
    return (area / bboxArea) < 0.92;
  }) || (selectedProfile && selectedProfile.some((b) => b.widthStuds !== solvedDimensions.xStuds));

  let visualHull = {
    ...baseResult,
    degraded: viewAnalysis.degraded || (hasNonRect && !viewAnalysis.canCarve),
    reason: !viewAnalysis.canCarve
      ? viewAnalysis.reason
      : (!hasNonRect && !opts.visualHull ? 'rectangular-profile-sufficient' : 'not-run'),
  };

  if (viewAnalysis.canCarve && (hasNonRect || opts.visualHull)) {
    try {
      const viewMasks = usableViewRecords.map((r) => ({
        az: r.it.adoptedPose.az,
        el: r.it.adoptedPose.el,
        roll: r.camRoll,
        mask: r.cleanedMask,
        w: r.orientedMask.w,
        h: r.orientedMask.h,
        colorImg: r.orientedMask.rgba || null,
        // 主体锚框（见上方 `resolveAnchorBBox` 注释）：不能退回整幅并集，
        // 否则画面里的第二个物体会把深度轴压掉。`unionBBox` 只进审计。
        bbox: r.bbox || undefined,
        unionBBox: r.unionBBox || undefined,
        // 只进审计（`carveAudit.views[].photoId`），不参与任何投影/票选计算：
        // 没有它，候选审计里的逐视角对齐模式只能按数组下标猜是哪张照片。
        photoId: r.it.photoId ?? null,
      }));
      const vhDims = { ...carveDims };
      // ── 自适应票选：按 严格(null) → 0.8 → 0.6 逐档放宽雕刻，再整体挑候选 ────────
      // 为什么不能只跑严格档：`carveVisualHull` 的默认 `minVoteRatio` 约等于全票
      // （(n-0.5)/n），只要有一张照片的像素比其它视角错开半格，整条机翼/悬臂就被削掉
      // ——实测 mecha 5 视角把声明 `12×6×29` 解成 `4×6×17`，而 `diff` 的掩膜面积归一
      // 又会给这种"均匀偏小"的产物高分，尺度错误一路无人拦截。
      //
      // 选择判据完全交给 `vh-scale-policy.js`（errors → 结构 warning → 尺度误差 → 更严格档），
      // **绝不按体素数挑**：放宽票选一定让体积单调变大，按体素数选等于永远选最松那档。
      // `align: 'auto'` 让每个视角按自身的长宽比偏差决定走哪种映射：
      //   ≤10% → `bbox`（各向异性贴 bbox，能吸收机位误差）；
      //   >10% → `bbox-uniform`（仍然锚定主体 bbox，但两方向共用同一缩放，不拉伸）。
      // 绝不能退回整幅 `ndc`：它把网格铺满整张照片，实拍四周的背景留白会把
      // 边缘体素整段削掉（灯笼 GT4 实测 10×10×36 → 9×10×27 / 6×4×24）。
      const attempts = [];
      // 局部题面保留基线的取色、连接器与对称策略。普通 v2 仍直接调用拟合器。
      const localSurfaces = opts.partAccurate === true && localSurfaceObservations(opts);
      const hasGlobalPriors = opts.partAccurate === true && !localSurfaces
        && ((opts.observations && typeof opts.observations === 'object')
          || (opts.observationPriors && typeof opts.observationPriors === 'object'));
      const useFidelity = opts.partAccurate === true && opts.carveFidelity !== 'legacy';
      const symmetryViews = useFidelity ? usableViewRecords.filter((r) => !r.it.isClipped).map((r) => {
        const { w, h } = r.orientedMask;
        const axes = maskSymmetryAxes(r.cleanedMask, w, h);
        return {
          az: r.it.adoptedPose.az, el: r.it.adoptedPose.el, roll: r.camRoll,
          photoId: r.it.photoId, w, h, mask: r.cleanedMask, bbox: r.bbox,
          observedAxes: axes,
        };
      }) : [];
      // `extraFit` 只由 17-H 多假设的额外拟合传入（默认 null）：透传给 `fitHullToParts` 的**可选参数**，
      // 默认路径的调用签名与产物逐字不变；传入时这次拟合仍然按正常全量流程跑并追加到 `attempts`。
      const fitAttempt = (vhGrid, voteRatio, baseline = null, extraFit = null) => {
        const voxelCount = vhGrid.count();
        if (voxelCount === 0) return null;
        // 占据体素的三轴 span（**拟合之前**）。与 `fitResult` 的产物 span 并排看，
        // 就能把「雕刻阶段就削掉了」和「拟合阶段吃掉边角」直接分开——
        // 本包修的 60239 深度塌陷正是前者：雕刻 Z 只有 5~7 格，拟合随后再压一点，
        // 而只看产物 span 会把两段损失混成一句「尺度不对」。
        const occupiedSpan = occupiedVoxelSpan(vhGrid);
        try {
          // 拟合结果必须整份带出去：`fitHullToParts` 返回 { parts, model, courses, stats }，
          // 早先这里只留了 stats，把 parts/model 丢在局部作用域里——后果是下游
          // `planScaffold` 的 `diagnosis.visualHull.parts?.length` 永远为 0，
          // 于是 Visual Hull 脚手架分支在**任何**输入下都不会触发。
          const robustColumns = vhGrid.carveAudit?.restoredColumns;
          const compiledPriors = opts.observationPriors && typeof opts.observationPriors === 'object'
            ? opts.observationPriors : null;
          const observationPriors = hasGlobalPriors && robustColumns?.length
            ? protectObservedColumns(compiledPriors ?? compileObservationPriors(opts.observations, {
              catalog, dims: vhDims,
            }), robustColumns)
            : compiledPriors;
          const fitResult = hasGlobalPriors
            ? fitPartsAccurate(vhGrid, {
              catalog,
              name: model?.meta?.name || 'Visual Hull Model',
              dims: { xStuds: vhGrid.xStuds, zStuds: vhGrid.zStuds, yPlates: vhGrid.yPlates },
              bom: opts.bom ?? null,
              defaultColor: 71,
              partStatus: 'inferred',
              preferredIds: curatedPartIds(),
              ...(opts.observations && typeof opts.observations === 'object' ? { observations: opts.observations } : {}),
              ...(observationPriors && typeof observationPriors === 'object' ? { observationPriors } : {}),
            })
            : fitHullToParts(vhGrid, {
              catalog,
              ...(baseline ? { observations: localSurfaces } : {}),
              name: model?.meta?.name || 'Visual Hull Model',
              useSlopes: opts.useSlopes !== false,
              ...(opts.bom ? { bom: opts.bom } : {}),
              // Track B / B1：零件级精确拟合（默认关闭；显式 `partAccurate === true` 才启用）。
              // 走的是 `cli diagOpts → diagnoseConversion(opts) → runVisualHullDiagnosis(opts)`
              // 这条**已存在**的对象透传路径，不改 `photo-convert.js`。
              ...(opts.partAccurate === true ? { partAccurate: true } : {}),
              ...(opts.edgeGuided ? { edgeGuided: true } : {}),
              ...(opts.edgeGradient ? { edgeGradient: opts.edgeGradient } : {}),
              ...(opts.edgeGuided ? {
                photoViews: usableViewRecords.map((r) => ({
                  rgba: r.orientedMask.rgba,
                  mask: r.cleanedMask,
                  width: r.orientedMask.w,
                  height: r.orientedMask.h,
                  azimuth: r.it.adoptedPose.az,
                  elevation: r.it.adoptedPose.el,
                })),
              } : {}),
              ...(extraFit || {}),
            });
          const span = computeModelSpan(fitResult.model, catalog);
          const report = validate(fitResult.model, catalog, { seamAudit: true, motionAudit: useFidelity || baseline !== null });
          const auditEntries = useFidelity ? [...report.errors, ...report.warnings] : report.warnings;
          const structuralTotal = auditEntries.filter((w) => STRUCTURAL_CODES.has(w.code)).length;
          const sharp = vhGrid.carveAudit?.carveFidelity === 'sharp';
          const attempt = {
            order: baseline?.order ?? attempts.length,
            ...(sharp || baseline?.builtSilhouettes ? { builtSilhouettes: auditBuiltSilhouettes(fitResult.model, catalog, symmetryViews) } : {}),
            voteRatio: voteRatio ?? vhGrid.carveAudit?.minVoteRatio ?? null,
            voxelCount,
            span,
            // 雕刻阶段的占据跨度 + 该档的逐轴截断诊断（旁挂，不改变候选胜负）。
            occupiedSpan,
            occupiedSpanGate: evaluateScaleGate({
              label: 'voxel-occupied-span',
              reconstructed: occupiedSpan,
              expected: vhDims,
            }),
            // 产物 span 的逐轴截断诊断（拟合之后）。与 `occupiedSpanGate` 并排，
            // 才能分清「雕刻就削掉了」与「拟合又吃掉边角」。
            spanGate: evaluateScaleGate({
              label: 'built-vs-declared',
              reconstructed: span,
              expected: vhDims,
            }),
            spanError: spanScaleError(span, vhDims),
            silhouette: vhGrid.carveAudit?.silhouette ?? null,
            fitResult,
            grid: vhGrid,
            validation: {
              errors: report.errors.length,
              structuralTotal,
              ...(useFidelity ? { connectedComponents: report.stats.connectedComponents } : {}),
            },
            audit: vhGrid.carveAudit,
          };
          if (baseline) return checkLocalRefit(baseline, attempt, localSurfaces, catalog);
          attempts.push(attempt);
          return attempt;
        } catch (err) {
          if (baseline) throw err;
          attempts.push({
            order: attempts.length,
            voteRatio: voteRatio ?? vhGrid.carveAudit?.minVoteRatio ?? null,
            voxelCount,
            span: null,
            spanError: null,
            silhouette: vhGrid.carveAudit?.silhouette ?? null,
            fitResult: null,
            grid: vhGrid,
            validation: { errors: 1, structuralTotal: 0 },
            error: String(err?.message || err),
            audit: vhGrid.carveAudit,
          });
          return null;
        }
      };
      for (const voteRatio of VH_VOTE_SEQUENCE) {
        const grid = carveVisualHull(viewMasks, vhDims, {
          align: 'auto',
          ...(useFidelity ? { preciseSilhouette: true } : {}),
          ...(voteRatio == null ? {} : { minVoteRatio: voteRatio }),
        });
        if (shouldStopCarving(fitAttempt(grid, voteRatio), vhDims)) break;
      }

      if (attempts.length === 0 && !useFidelity) {
        // 每一档都雕不出体素：与旧行为一致地退回色带骨架，原因具名可查。
        visualHull = {
          ...visualHull,
          strategyUsed: 'band-fallback',
          degraded: true,
          reason: 'empty-voxel-hull',
        };
      } else {
        let chosen = chooseVisualHullCandidate(attempts, vhDims);
        // Track B / B1 的并列 tie-break（**仅在 partAccurate 开启时生效**，默认路径保持结构优先）：
        // 结构审计码更少、尺度误差不劣的候选优先。通用候选策略随后再按每视角
        // 外轮廓覆盖与边缘侵蚀作确定性并列判定，绝不按体素数排序。
        if (opts.partAccurate === true && attempts.length > 1 && chosen) {
          const better = attempts
            .filter((a) => a !== chosen && a.fitResult
              && (a.validation?.structuralTotal ?? 0) < (chosen.validation?.structuralTotal ?? 0)
              && (a.spanError ?? Infinity) <= (chosen.spanError ?? Infinity) + 0.02)
            .sort((a, b) => (a.validation.structuralTotal - b.validation.structuralTotal)
              || ((a.spanError ?? 0) - (b.spanError ?? 0)))[0];
          if (better) chosen = better;
        }
        if (useFidelity) {
          const levelViews = viewMasks.filter((v) => Math.abs(v.el) < 10);
          const obliqueOnly = levelViews.length > 0 && levelViews.every((v) =>
            Math.abs(v.az - 90 * Math.round(v.az / 90)) > 10);
          const perspective = { perspective: 1.2, perspectiveScale: 0.8, sampleVotes: 6 };
          const configs = obliqueOnly
            // A close photo enlarges near surfaces more than far ones. Use a
            // pinhole candidate with a wide-angle focal estimate and tighter
            // footprint support, then judge it by its actual reprojection.
            ? [perspective]
            : [{ topExact: true, sampleY: 0.65 }, { topExact: true, margin: 1 }];
          const strictSilhouette = attempts[0]?.silhouette;
          const fitSharp = (config) => {
            const grid = carveVisualHull(viewMasks, vhDims, { align: 'auto', carveFidelity: 'sharp', ...config });
            if (config.columnScale && !grid.carveAudit?.restoredColumns?.length) return null;
            return fitAttempt(grid, null);
          };
          const sharper = configs.map(fitSharp);
          const bomReprojectionHeight = chosen?.fitResult?.stats?.partAccurate?.bom ? vhDims.yPlates : null;
          if (bomReprojectionHeight) chosen.builtSilhouettes = auditBuiltSilhouettes(chosen.fitResult.model, catalog, symmetryViews);
          const best = chooseSharperVisualHull(chosen, sharper, strictSilhouette, { bomReprojectionHeight });
          if (best === chosen && sharper.some((a) => a?.builtSilhouettes?.violations.length)) {
            if (obliqueOnly) {
              const diagonal = symmetryViews.filter((v) => isLevelDiagonal(v)
                && Math.min(v.observedAxes.x, v.observedAxes.y) >= 0.84);
              const opposite = diagonal.some((a) => diagonal.some((b) =>
                Math.abs(Math.cos((a.az - b.az) * Math.PI / 180) + 1) < 0.02));
              const bothEnds = symmetryViews.some((v) => v.el >= 85) && symmetryViews.some((v) => v.el <= -85);
              if (opposite && bothEnds && vhDims.xStuds === vhDims.zStuds) {
                const config = { ...perspective, sampleY: 0.6, symmetricEnds: true };
                const symmetric = fitSharp(config);
                const fallback = chooseSharperVisualHull(best, [symmetric], strictSilhouette, {
                  allowPriorAsymmetry: hasGlobalPriors, bomReprojectionHeight,
                });
                // Project the diagonal sampling footprint with a half-cell
                // uncertainty in the horizontal span of the end plates.
                const columnScale = Math.SQRT2 * (1 + 0.5 / vhDims.xStuds);
                const recovered = fitSharp({ ...config, columnScale });
                const recoveryPolicy = { bomReprojectionHeight, openingReference: best?.silhouette };
                chosen = chooseSharperVisualHull(fallback, [recovered], strictSilhouette, recoveryPolicy);
                if (chosen === fallback && recovered && losesSideCladdings(recovered, fallback)) {
                  // Bracket the focal estimate independently for end views.
                  // The level views continue to anchor the recovered runs.
                  const boundary = fitSharp({ ...config, columnScale, sampleY: 0.8,
                    perspective: config.perspective * 0.875, levelPerspective: config.perspective });
                  chosen = chooseSharperVisualHull(fallback, [boundary], strictSilhouette, recoveryPolicy);
                }
              }
            } else {
              // Test the shared support across a mirror axis when the level
              // silhouettes independently corroborate that axis.
              const mirrors = ['z', 'x'].filter((axis) => symmetryViews.filter((v) => {
                const az = axis === 'x' ? v.az : v.az - 90;
                return Math.abs(v.el) < 10 && Math.abs(v.roll) < 5 && v.observedAxes.x > 0.82
                  && Math.abs(az - 180 * Math.round(az / 180)) <= 5;
              }).length >= 2);
              const symmetric = mirrors.map((mirrorAxis) => fitSharp({ topExact: true, margin: 1, sampleY: 0.55, mirrorAxis }));
              if (best && !best.builtSilhouettes && symmetric.some(Boolean)) {
                best.builtSilhouettes = auditBuiltSilhouettes(best.fitResult.model, catalog, symmetryViews);
              }
              chosen = chooseSharperVisualHull(best, symmetric, strictSilhouette, {
                fitSymmetry: true, allowPriorAsymmetry: hasGlobalPriors, bomReprojectionHeight,
              });
            }
          } else {
            chosen = best;
          }
        }
        if (!attempts.length) return { ...visualHull, degraded: true, reason: 'empty-voxel-hull' };
        // 17-H 多假设：旧算法的无提示赢家就是 baseline，在 17-G 结构搜索之前用同一批视角独立
        // 比较几套完整骨架。与局部试拼/结构搜索互斥（MCP 入口已具名拒绝组合）。
        let hypothesisFailed = null;
        let hypothesis = null;
        if (opts.multiHypothesis === true && chosen && !localSurfaces) {
          // A 的对称性闸门只比「成品的对称破坏计数」：任一侧缺 `builtSilhouettes` 就等于没有证据，
          // 闸门会静默失效。旧选择流程只给 sharp 档算过这一项，这里用**同一批** `symmetryViews` 给
          // 旧非 sharp 档、原始赢家与后续 refit 补齐——只添审计字段，不改任何模型、不改赢家。
          for (const attempt of attempts) {
            if (symmetryViews.length && attempt?.fitResult?.parts?.length && !attempt.builtSilhouettes) {
              attempt.builtSilhouettes = auditBuiltSilhouettes(attempt.fitResult.model, catalog, symmetryViews);
            }
          }
          const outcome = await chooseHypotheses({
            baseline: chosen, attempts, catalog, dims: vhDims, views: viewMasks,
            requestedId: opts.hypothesisId ?? null,
            refit: (grid, options) => {
              const extra = refitFitOptions(options);
              if (!extra) return null;
              const attempt = fitAttempt(grid, null, null, extra);
              // refit 是模块内部才产生的候选，同样要带上同一批视角的成品对称审计。
              if (symmetryViews.length && attempt?.fitResult?.parts?.length && !attempt.builtSilhouettes) {
                attempt.builtSilhouettes = auditBuiltSilhouettes(attempt.fitResult.model, catalog, symmetryViews);
              }
              return attempt;
            },
          });
          if (outcome.failure) hypothesisFailed = outcome.failure;
          else {
            hypothesis = outcome.hypothesis;
            if (outcome.chosen !== chosen) {
              chosen = outcome.chosen;
              attempts[chosen.order] = chosen;
            }
          }
        }
        // 先按无提示策略选出唯一胜出的雕刻网格。逐区域搜索和旧的整批重拟合互斥。
        if (localSurfaces && chosen) {
          chosen = opts.localSearch === true
            ? await searchSelectedSurfaces(chosen, localSurfaces, catalog, symmetryViews, { expandToParts: opts.expandToParts === true })
            : fitAttempt(chosen.grid, chosen.voteRatio, chosen);
          attempts[chosen.order] = chosen;
        }
        // 17-G：结构搜索同样只在胜出之后跑一次。与局部提示互斥（入口已具名拒绝组合）。
        let structureSearchFailed = null;
        if (opts.structureSearch === true && chosen && !localSurfaces) {
          const outcome = await searchStructureWinner(chosen, catalog, symmetryViews);
          if (outcome.failure) structureSearchFailed = outcome.failure;
          else {
            chosen = outcome.chosen;
            attempts[chosen.order] = chosen;
          }
        }
        // 拟合结果必须整份带出去（parts/model/courses/grid），原因见上方循环内注释。
        // `fitFailed` 显式区分「拟合抛错」与「拟合成功但 parts 为空」，避免两者被混成同一句"没有 parts"。
        const fitResult = chosen?.fitResult ?? null;
        const fitError = chosen
          ? null
          : attempts.map((a) => a.error).filter(Boolean).join(' | ') || 'all-visual-hull-candidates-unusable';
        // 多假设的记录只进 `fitStats.partAccurate.hypotheses`（公开 JSON，不含像素）；拿副本是为了
        // 不改动各 attempt 自己的 stats。预览大图另挂不可枚举属性，绝不随 JSON 外泄。
        const fitStats = hypothesis && fitResult?.stats
          ? {
            ...fitResult.stats,
            partAccurate: { ...(fitResult.stats.partAccurate || {}), hypotheses: hypothesis.summary },
          }
          : (fitResult?.stats ?? null);
        // 没有可用候选时退回「最严格那一档」的网格，让 `grid` 仍有诊断价值（下游可继续读体素）。
        const fallbackGrid = attempts[0].grid;
        const chosenGrid = chosen?.grid ?? fallbackGrid;
        const chosenVoxelCount = chosen?.voxelCount ?? attempts[0].voxelCount;
        visualHull = {
          enabled: true,
          strategyUsed: 'visual-hull',
          degraded: viewAnalysis.degraded,
          reason: viewAnalysis.reason,
          usableViews: usableViewRecords.map((r) => r.audit),
          droppedViews: viewAnalysis.droppedViews,
          viewCoverage: viewAnalysis.viewCoverage,
          voxelCount: chosenVoxelCount,
          count: chosenVoxelCount,
          fillRatio: chosenGrid.fillRatio(),
          silhouette: chosen?.silhouette ?? null,
          fitStats: fitStats,
          // 拟合出的零件与成品模型（下游 scaffold 的 Visual Hull 分支据此生成非矩形骨架）。
          parts: fitResult?.parts ?? null,
          courses: fitResult?.courses ?? null,
          model: fitResult?.model ?? null,
          fitFailed: fitError,
          grid: chosenGrid,
          // 本次雕刻实际使用的绝对尺寸与其来源。取值只有两种：
          //   · `command-line` —— 采纳了调用方传入的 `dims`（CLI `--dims` / MCP `dims`）；
          //   · `dimensionSolver` —— 回落到照片反解的 `solvedDimensions`。
          // `--dims` 是否真的贯通到 Visual Hull，靠这两个字段就能直接核对，不必反推产物 bbox。
          dims: vhDims,
          dimsSource: carveDimsSource,
          // ── 逐轴深度/跨度截断诊断（本包新增）───────────────────────────────
          // 把三件事摆在一起，谁削掉了哪条轴一眼可查：
          //   · `axisSpanGate`        —— 选中的**产物** span vs 声明 dims（拟合之后）；
          //   · `selectedOccupiedSpanGate` —— 选中的**占据体素** span vs 声明 dims（拟合之前）。
          // 两者都带 `axisSpanRatios` / `truncatedAxes` / `depthTruncationWarning`。
          // 全是旁挂诊断：不进 `validate`、不改候选胜负、不改变任何历史 `ok` 口径。
          axisSpanGate: chosen ? chosen.spanGate ?? null : null,
          selectedOccupiedSpan: chosen?.occupiedSpan ?? null,
          selectedOccupiedSpanGate: chosen?.occupiedSpanGate ?? null,
          // 逐轴截断汇总拆分两层，语义不同不能混：
          //   · `depthTruncationWarning` —— **交付产物**（选中的那一档）是否仍有轴被削；
          //     这是读者真正需要看的那一个，也是唯一可能代表"本次结果有病"的字段。
          //   · `anyAttemptTruncated`   —— 任一审过候选是否出现截断。它几乎总是 true
          //     （严格全票档本来就削外缘），只用于回答"放宽票选是否治好了截断"。
          // 早先把两层合并成一个字段，导致每次成功交付也都带 `depthTruncationWarning: true`，
          // 那是把"候选搜索过程"的中间态误报成"最终结果"的告警，比不报更糟。
          depthTruncationWarning: Boolean(chosen?.spanGate?.depthTruncationWarning),
          anyAttemptTruncated: attempts.some((a) => a.spanGate?.depthTruncationWarning
            || a.occupiedSpanGate?.depthTruncationWarning),
          // 候选审计：每一档用了什么票选阈值、雕出多少体素、产物 span 多大、
          // 结构校验如何、每张照片各自走了哪种对齐策略（`audit`）。
          // 尺度错在票选削掉还是拟合吃掉边角，靠这份记录就能直接读出来，不必反推。
          carveAttempts: attempts.map((a) => ({
            order: a.order,
            voteRatio: a.voteRatio,
            voxelCount: a.voxelCount,
            span: a.span,
            spanError: a.spanError,
            // 逐轴截断诊断（拟合前 / 拟合后各一份），旁挂不进胜负判定。
            occupiedSpan: a.occupiedSpan ?? null,
            occupiedSpanGate: a.occupiedSpanGate ?? null,
            spanGate: a.spanGate ?? null,
            silhouette: a.silhouette ?? null,
            ...(a.builtSilhouettes ? { builtSilhouettes: a.builtSilhouettes } : {}),
            validation: a.validation,
            error: a.error ?? null,
            audit: a.audit,
          })),
          selectedAttempt: chosen ? chosen.order : null,
          // 17-G：结构搜索不可用时具名失败，入口据此拒绝写盘（绝不降级成「看着跑了」）。
          ...(structureSearchFailed ? { structureSearchFailed } : {}),
          // 17-H：多假设比较不可用时同理，入口以 `hypothesis-unavailable`/`hypothesis-mismatch` 拒绝写盘。
          ...(hypothesisFailed ? { hypothesisFailed } : {}),
          ...(lowContrastAudit ? { lowContrastRescue: lowContrastAudit } : {}),
        };
        // 供 MCP 按需出图的原照片与逐候选掩膜：**不可枚举**，`JSON.stringify` / 回包永远看不到它。
        if (hypothesis?.preview) {
          Object.defineProperty(visualHull, 'hypothesisPreview', {
            value: hypothesis.preview, enumerable: false, configurable: true, writable: true,
          });
        }
      }
    } catch (err) {
      visualHull = {
        ...visualHull,
        strategyUsed: 'band-fallback',
        degraded: true,
        reason: `visual-hull-error:${err?.message || err}`,
      };
    }
  }

  return visualHull;
}
