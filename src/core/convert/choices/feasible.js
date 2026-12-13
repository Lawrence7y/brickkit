/** Phase 17-E 接口 A：`mode:'feasible'` 的真实可执行 A/B 局部选择题检测。
 *
 * ── 与 17-C `detectChoiceRegions` 的区别 ─────────────────────────────────────
 * 17-C 的题目是「这块可见表面可能是什么形状」，选项只是目录里的**形状代表件**，与基线里那枚
 * 真实零件没有关系。这里出的是**同一个位置的两种真实方案**：
 *   · A = 未提示拟合基线（`scaffold_generate(partAccurate:true)` 同一条 `diagnosePhotoOnly`
 *     通路）里当下那一枚**完整普通件**，位置、旋转、颜色都是基线自己的；
 *   · B = 同一块占地、同一片高、同一颜色的另一族普通件，而且必须经**生产**的
 *     `searchLocalSurfaces` 真的采纳（`accepted === 1`、只换掉目标件、占据逐格相等、
 *     零新增结构告警）才算「可执行」；拆成多件时还会引入新接缝，于是必须再经
 *     `scoreBoundaryEvidence` 在真实照片上确认那条缝确实存在，否则整题丢弃。
 *
 * 机位不靠猜：视角的 az/el/roll 一律沿用照片清单声明的机位（roll 须是 90° 整数倍，
 * 且雕刻采用的机位必须与清单一致），所以把矩形/几何渲染回原片时按 roll 逆旋即可。
 * 坐标也不给：区域由基线零件自己的包围盒决定，像素来自获胜网格
 * （`visualHull.grid.colorViews` + `projectVoxelToView` + `projectSurface/visibleCrop`）
 * 真实可见体素的投影。任何一项不成立就少一道题——**有多少合格题就出多少**，
 * 绝不注入历史答案、改阈值或放宽边界来凑数。
 *
 * 17-F：`verifyPair` 为 true 时（默认 false，旧行为逐位不变）在物理与接缝预检过后，
 * 再让 A（`scorePhotoEvidence`）比较同一基线上「原件 vs 替换」的照片证据：没有可比较像素的题
 * 整题剔除，其余按证据强度选题，并多返回一份与 `candidates` 逐位对应的 `evidenceScores`。
 * 分数只在私有回包里，不进候选对象、不进公开 stats；它只用于比较照片证据，不证明还原精度。
 */
import { partBoxes } from '../../collision/boxes.js';
import { diagnosePhotoOnly } from '../photo-baseline.js';
import { classifySurfaceCells } from '../parts/surface-classifier.js';
import { projectSurface, visibleCrop } from './projection.js';
import { searchLocalSurfaces } from './local-search.js';
import { scoreBoundaryEvidence } from './boundary-evidence.js';
import { scorePhotoEvidence } from './photo-evidence.js';

/** 每个请求的探测上限（一次探测 = 一次真实 `searchLocalSurfaces`）。 */
const MAX_PROBES = 64;
const MAX_TASKS = 12;
const MAX_VIEWS = 3;
/** 目录件族 → 题面形状 kind；只有这四族参与出题。 */
const KIND_OF_FAMILY = { brick: 'box', round: 'round', plate: 'plate', tile: 'tile' };
const FAMILY_OF_KIND = { box: 'brick', round: 'round', plate: 'plate', tile: 'tile' };
/** 同占地同片高的互换优先级：先圆方互换与光面板/凸点板互换，其余族随后（可行性仍由搜索裁决）。 */
const TARGET_ORDER = {
  box: ['round', 'plate', 'tile'], round: ['box', 'tile', 'plate'],
  plate: ['tile', 'round', 'box'], tile: ['plate', 'round', 'box'],
};
/** 与 `local-search.protectedIds` 同口径的普通件字段集（更严也无妨：只用于少浪费探测）。 */
const PLAIN_FIELDS = new Set(['id', 'part', 'color', 'at', 'rot', 'step', 'up', 'snot', 'status', 'note', 'module', 'rootAt']);

const fail = (code, error, extra = {}) => ({
  ok: false, code, error, warnings: extra.warnings ?? [], stats: extra.stats ?? { baselineParts: 0, probed: 0, feasible: 0 },
});

const clamp01 = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
const normalizeRotation = (deg) => ((Math.round(Number(deg ?? 0) / 90) * 90) % 360 + 360) % 360;

/** A（`photo-evidence`）的记录必须自洽：可测、有限、两分数在 [0,1] 且 gain 就是两者之差。
 * 不可测（没有可比较像素）和坏记录一律判为「无证据」，整题剔除——不补分、不猜分。 */
function usableEvidence(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  if (record.measurable !== true || typeof record.supported !== 'boolean') return false;
  if (typeof record.reason !== 'string') return false;
  const inRange = (v) => Number.isFinite(v) && v >= 0 && v <= 1;
  if (!inRange(record.baselineScore) || !inRange(record.alternativeScore)) return false;
  if (!Number.isFinite(record.gain) || Math.abs(record.gain - (record.alternativeScore - record.baselineScore)) > 1e-6) return false;
  return Number.isSafeInteger(record.views) && record.views >= 1;
}

/**
 * `verifyPair` 的选题优先级（纯数值、只吃 A 的记录，便于用自造数值单测）。
 * 依次看重：原方案本身的拟合误差（baselineScore 低）、替换有正增益且差异明显、可用视图数。
 * 不可测或非有限证据返回 -Infinity：调用方据此把该题整题剔除，绝不拿它凑题。
 * 这只是「照片证据的比较排序」，不是还原精度结论。
 */
export function evidencePriority(record) {
  if (!usableEvidence(record)) return -Infinity;
  const error = clamp01(1 - record.baselineScore);
  const positive = Math.min(1, Math.max(0, record.gain) * 4);
  const negative = Math.min(1, Math.max(0, -record.gain) * 4);
  const supported = record.supported === true && record.gain > 0;
  return 2.4 * error + 1.6 * Number(supported) + 1.1 * positive - 0.55 * negative + 0.25 * Math.min(record.views, MAX_VIEWS);
}

/**
 * 计数口径（纯函数）：feasible = 物理预检与拆件新缝校验都通过的候选总数（**含不可测**），
 * measurable = 其中有可测证据的，improving = 其中受支持且正向的。
 * 三个数均在 maxTasks 裁取前统计，所以 improving ≤ measurable ≤ feasible ≤ probed；
 * 展示池、evidenceScores 另算，不能拿它当 feasible。
 */
export function evidenceCounts(items) {
  const measurable = items.filter((item) => usableEvidence(item.evidence));
  return {
    feasible: items.length,
    measurable: measurable.length,
    improving: measurable.filter((item) => item.evidence.supported === true && item.evidence.gain > 0).length,
  };
}

/**
 * `verifyPair` 的选题（纯函数，可自造数值单测）：先把受支持的正增益题选满，
 * 再用可测的对照题补位——形状/照片/方位重复的限额只在补位阶段生效，
 * 绝不会为了多样性把 supported 换成不支持的。`items` 需带 evidence/kind/shape/layer/views，
 * 且已按证据顺序排好（同分按此顺序取首个，保证确定性）。
 */
export function selectPairedCandidates(items, tasksLimit = 6) {
  const chosen = [];
  const kindCount = new Map(), photoCount = new Map(), shapeCount = new Map(), layerCount = new Map();
  const improving = (item) => item.evidence?.supported === true && item.evidence?.gain > 0;
  const take = (from, cap) => {
    while (chosen.length < tasksLimit) {
      let best = null, bestScore = -Infinity;
      for (const item of from) {
        if (chosen.includes(item)) continue;
        if (cap && (shapeCount.get(item.shape) ?? 0) >= 2) continue;
        const repeat = Math.max(0, ...item.views.map((view) => photoCount.get(view.photoId) ?? 0));
        const penalty = 0.7 * (kindCount.get(item.kind) ?? 0) + 0.35 * repeat
          + 0.9 * (shapeCount.get(item.shape) ?? 0) + 0.3 * (layerCount.get(item.layer) ?? 0);
        // 证据优先级按 0.1 分档：跨档永远证据优先，同档才由重复/形状/方位打散。
        const score = Math.round(evidencePriority(item.evidence) / 0.1) * 10 - penalty;
        if (score > bestScore) { best = item; bestScore = score; }
      }
      if (!best) break;
      chosen.push(best);
      kindCount.set(best.kind, (kindCount.get(best.kind) ?? 0) + 1);
      shapeCount.set(best.shape, (shapeCount.get(best.shape) ?? 0) + 1);
      layerCount.set(best.layer, (layerCount.get(best.layer) ?? 0) + 1);
      for (const view of best.views) photoCount.set(view.photoId, (photoCount.get(view.photoId) ?? 0) + 1);
    }
  };
  take(items.filter(improving), false); // 先选 supported：不设形状限额，不被多样性挤掉。
  take(items.filter((item) => !improving(item)), true);
  take(items.filter((item) => !improving(item)), false);
  return chosen;
}

/** 普通件：目录已登记的 box/round/plate/tile，无挂载/侧装/活动语义，落位就是自身位置。 */
function plainPart(part, catalog) {
  const def = catalog?.parts?.[part?.part];
  if (!def || !KIND_OF_FAMILY[def.kind]) return null;
  if (Object.keys(part).some((key) => !PLAIN_FIELDS.has(key))) return null;
  if ((part.up ?? '+y') !== '+y' || part.snot) return null;
  if (!Array.isArray(part.at) || part.at.length !== 3 || !part.at.every(Number.isInteger)) return null;
  const rot = Number(part.rot ?? 0);
  if (!Number.isFinite(rot) || rot % 90 !== 0 || !Number.isFinite(Number(part.color))) return null;
  if (part.status && !['inferred', 'uncertain'].includes(part.status)) return null;
  if (Array.isArray(part.rootAt) && part.rootAt.some((v, i) => v !== part.at[i])) return null;
  return def;
}

/** 零件 → 整数体素格（与 boundary-evidence 同口径：半开盒向内取整，越界即拒绝）。 */
function partCells(part, def, grid) {
  const cells = [], seen = new Set();
  for (const b of partBoxes(part, def)) {
    if (![b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite)) return null;
    if (b.x0 < -1e-6 || b.y0 < -1e-6 || b.z0 < -1e-6
      || b.x1 > grid.xStuds + 1e-6 || b.y1 > grid.yPlates + 1e-6 || b.z1 > grid.zStuds + 1e-6) return null;
    const x0 = Math.max(0, Math.ceil(b.x0 - 1e-6)), x1 = Math.min(grid.xStuds, Math.floor(b.x1 + 1e-6));
    const y0 = Math.max(0, Math.ceil(b.y0 - 1e-6)), y1 = Math.min(grid.yPlates, Math.floor(b.y1 + 1e-6));
    const z0 = Math.max(0, Math.ceil(b.z0 - 1e-6)), z1 = Math.min(grid.zStuds, Math.floor(b.z1 + 1e-6));
    for (let y = y0; y < y1; y++) for (let z = z0; z < z1; z++) for (let x = x0; x < x1; x++) {
      const key = `${x},${y},${z}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cells.push([x, y, z]);
    }
  }
  return cells.length ? cells : null;
}

/** 完全匹配该原件的三轴 v2 闭区间（单格轴写标量）。 */
function regionOf(cells) {
  let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
  for (const [x, y, z] of cells) {
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    z0 = Math.min(z0, z); z1 = Math.max(z1, z);
  }
  const axis = (lo, hi) => (lo === hi ? lo : [lo, hi]);
  return { x: axis(x0, x1), y: axis(y0, y1), z: axis(z0, z1) };
}

/** 目录里各族实际存在的片高：只用来跳过必然不可行的族，可行性仍由搜索裁决。 */
function familyHeights(catalog) {
  const heights = new Map();
  for (const def of Object.values(catalog?.parts ?? {})) {
    if (!def || !KIND_OF_FAMILY[def.kind] || def.offGrid || def.occupies === false) continue;
    const [sx, sz] = Array.isArray(def.size) ? def.size : [];
    if (![sx, sz, def.h].every((v) => Number.isSafeInteger(v) && v > 0) || sx * sz > 16) continue;
    if (!heights.has(def.kind)) heights.set(def.kind, new Set());
    heights.get(def.kind).add(def.h);
  }
  return heights;
}

/** 用获胜网格自己的相机与彩色画面投影可见体素。
 * 题面要求「沿用照片清单声明的机位」（C 的装配会逐字段比对），所以机位一律取清单，
 * 且只在两种情况下采用该视角：声明的 roll 是 90° 整数倍（矩形逆旋才准确）、
 * 以及雕刻采用的机位与声明逐字段一致（否则裁出来的像素不是清单那张机位的画面）。*/
function projectChoicesViews({ grid, cells, usableViews, photoPoses }) {
  const audits = Array.isArray(usableViews) ? usableViews : [];
  const views = [];
  for (const [i, view] of (Array.isArray(grid?.colorViews) ? grid.colorViews : []).entries()) {
    if (!view?.colorImg) continue; // 没有像素就没有「真实可见」可谈。
    const audit = audits.find((v) => v?.photoId && v.photoId === view.photoId) ?? audits[i];
    const declared = photoPoses instanceof Map ? photoPoses.get(view.photoId) : null;
    const adopted = audit?.adoptedPose;
    const pose = declared ?? adopted;
    if (!pose) continue;
    const az = Number(pose.az ?? pose.azimuth), el = Number(pose.el ?? pose.elevation), roll = Number(pose.roll ?? 0);
    if (![az, el, roll].every(Number.isFinite) || Math.abs(el) > 90 || az < 0 || az > 360) continue;
    if (roll % 90 !== 0) continue;
    if (declared && adopted
      && [['az', az], ['el', el], ['roll', roll]].some(([key, want]) => Math.abs(Number(adopted[key]) - want) > 1e-6)) continue;
    let projected;
    try {
      projected = projectSurface(grid, cells, view, view.colorImg, normalizeRotation(roll));
    } catch {
      continue;
    }
    views.push({ photoId: view.photoId, az, el, roll, projected });
  }
  return views;
}

/** 至少两条非共线机位（与 `analyzeVisualHullViews` 的 20° 轴阈值同口径）。 */
function independentAxes(views) {
  const axes = [];
  for (const view of views) {
    const a = Number(view.az) * Math.PI / 180, e = Number(view.el) * Math.PI / 180;
    const dir = [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
    const same = axes.some((other) => {
      const dot = Math.max(-1, Math.min(1, other[0] * dir[0] + other[1] * dir[1] + other[2] * dir[2]));
      const angle = Math.acos(dot) * 180 / Math.PI;
      return Math.min(angle, 180 - angle) < 20;
    });
    if (!same) axes.push(dir);
  }
  return axes.length;
}

/** 真实一次探测：把「这里应该是另一族形状」当作已作答的表面观察交给生产搜索。 */
function defaultProbe({ model, grid, catalog, part, kind, region, evidence }) {
  const observations = {
    format: 'brickbuild-observations', version: '2.0', scope: 'local-surfaces',
    photos: evidence.map((id) => ({ id })),
    surfaces: [{ id: `feasible-${part.id}`, kind, confidence: 0.8, region, evidence: [...evidence] }],
  };
  return searchLocalSurfaces({ model, catalog, observations, grid });
}

/**
 * 同步、只读、确定性的出题规划：同一份基线只产出同一批候选，且每道题都能用同一份基线重放。
 *
 * @param {object}   input
 * @param {object}   input.model        未提示拟合基线的成品模型（`visualHull.model`）
 * @param {object}   input.grid         同一次雕刻胜出的网格（带 `colorViews` / `projectVoxelToView`）
 * @param {object}   input.catalog      MCP `cat`
 * @param {Array}    input.usableViews  `visualHull.usableViews`（提供 `adoptedPose`）
 * @param {Map}      [input.photoPoses] 照片 id → 清单声明的 `{az,el,roll}`（题面机位以它为准）
 * @param {number}   [input.maxTasks]   最多几道题（1..12）
 * @param {number}   [input.maxProbes]  最多几次真实探测（≤64）
 * @param {Function} [input.probe]      可注入的探测函数（默认生产 `searchLocalSurfaces`）
 * @param {boolean}  [input.verifyPair] 为 true 时用 A（`scorePhotoEvidence`）比较「原件 vs 替换」的照片证据，
 *                                     只留有可比对证据的题并按证据强度排序；多出 `evidenceScores`（与 candidates 逐位对应）
 * @returns {{ok:true,candidates:Array,evidenceScores?:Array,warnings:Array,stats:object}|{ok:false,code:string,error:string,warnings:Array,stats:object}}
 */
export function planFeasibleChoices({ model, grid, catalog, usableViews = [], photoPoses = null, maxTasks = 6, maxProbes = MAX_PROBES, probe = defaultProbe, verifyPair = false } = {}) {
  const verify = verifyPair === true;
  const stats = verify
    ? { baselineParts: 0, probed: 0, feasible: 0, measurable: 0, improving: 0 }
    : { baselineParts: 0, probed: 0, feasible: 0 };
  const warnings = [];
  if (!Array.isArray(model?.parts) || !model.parts.length) return fail('choice-baseline-unavailable', '缺少未提示拟合基线模型', { warnings, stats });
  stats.baselineParts = model.parts.length;
  if (!grid || typeof grid.idx !== 'function' || !Number.isSafeInteger(grid.xStuds)
    || !Number.isSafeInteger(grid.yPlates) || !Number.isSafeInteger(grid.zStuds)) {
    return fail('choice-baseline-unavailable', '缺少获胜网格', { warnings, stats });
  }
  if (!catalog?.parts) return fail('choice-catalog-invalid', '缺少目录', { warnings, stats });
  const tasksLimit = Number.isInteger(maxTasks) && maxTasks >= 1 && maxTasks <= MAX_TASKS ? maxTasks : 6;
  const probeLimit = Number.isInteger(maxProbes) && maxProbes >= 1 ? Math.min(MAX_PROBES, maxProbes) : MAX_PROBES;
  if (typeof probe !== 'function') return fail('choice-feasible-failed', '探测函数不可用', { warnings, stats });

  const surfaceCells = classifySurfaceCells(grid, { roundColumns: true }).cells;
  const views = projectChoicesViews({ grid, cells: surfaceCells, usableViews, photoPoses });
  if (!views.length) return fail('choice-baseline-unavailable', '没有同时具备机位与彩色画面的可用视角', { warnings, stats });
  if (independentAxes(views) < 2) {
    return fail('choice-baseline-unavailable', '可用机位不足两条非共线视线，无法判定区域是否真的外露', { warnings, stats });
  }

  // 体素归属：同一格被两件占用时不猜归属（该格不构成任何区域的证据）。
  // 越界/非法落位的零件（如侧装 SNOT 子件）不参与出题，也不贡献归属。
  const owner = new Map();
  const cellsOf = new Map();
  let unmapped = 0;
  for (const part of model.parts) {
    const cells = partCells(part, catalog.parts[part.part], grid);
    if (!cells) { unmapped++; continue; }
    cellsOf.set(part, cells);
    for (const [x, y, z] of cells) {
      const i = grid.idx(x, y, z);
      if (!owner.has(i)) owner.set(i, part);
      else if (owner.get(i) !== part) owner.set(i, null);
    }
  }
  if (unmapped) warnings.push({ code: 'choice-baseline-out-of-grid', msg: `${unmapped} 个零件落在网格外或落位非法，已排除出题` });
  const surfaceByPart = new Map();
  for (const c of surfaceCells) {
    const i = grid.idx(c.x, c.y, c.z);
    const part = owner.get(i);
    if (!part) continue;
    if (!surfaceByPart.has(part)) surfaceByPart.set(part, []);
    surfaceByPart.get(part).push(i);
  }

  // 候选素材：普通件 + 真实可见的裁剪 + 完全匹配原件的区域，再按优先次序排成探测队列。
  const heights = familyHeights(catalog);
  const work = [];
  for (const [index, part] of model.parts.entries()) {
    const def = plainPart(part, catalog);
    const exposed = surfaceByPart.get(part);
    const cells = cellsOf.get(part);
    if (!def || !exposed || !cells) continue;
    const crops = views.map((view) => ({ view, crop: visibleCrop(exposed, view.projected) }))
      .filter(({ crop }) => crop)
      .sort((a, b) => b.crop.score - a.crop.score || (a.view.photoId < b.view.photoId ? -1 : 1))
      .slice(0, MAX_VIEWS);
    if (!crops.length) continue; // 不可见件不出题。
    const kind = KIND_OF_FAMILY[def.kind];
    const targets = (TARGET_ORDER[kind] ?? []).filter((target) => heights.get(FAMILY_OF_KIND[target])?.has(def.h));
    if (!targets.length) continue;
    work.push({ index, part, def, cells, crops, kind, targets, compact: cells.length <= 4 });
  }
  if (!work.length) {
    warnings.push({ code: 'choice-feasible-no-visible-part', msg: '基线里没有既可见又有同片高互换候选的普通件' });
    return fail('choice-no-feasible-options', '未找到有真实可见像素且可互换的普通件', { warnings, stats });
  }

  // 探测次序：先每个零件的最佳目标族（同占地同片高的圆方/光面-凸点互换优先），再退到次选。
  const queue = [];
  for (let depth = 0; depth < 3; depth++) {
    const band = work.filter((w) => w.targets[depth]).sort((a, b) => (Number(b.compact) - Number(a.compact))
      || (b.crops[0].crop.score - a.crops[0].crop.score) || (a.cells.length - b.cells.length) || (a.index - b.index));
    for (const w of band) queue.push({ ...w, target: w.targets[depth] });
  }

  const rejected = { physical: 0, visual: 0 };
  const materials = new Map();
  /** 探测够不够：17-E 是「两倍题数 + 至少三种形状」；verifyPair 按可测题数算，并要凑够有证据的题。 */
  const enough = () => {
    if (!verify) {
      return materials.size >= tasksLimit * 2 && new Set([...materials.values()].map((m) => m.shape)).size >= 3;
    }
    const shown = [...materials.values()].filter((m) => m.usable);
    return shown.length >= tasksLimit * 2 && new Set(shown.map((m) => m.shape)).size >= 3
      && shown.filter((m) => m.evidence.supported === true && m.evidence.gain > 0).length >= tasksLimit;
  };
  for (const item of queue) {
    if (stats.probed >= probeLimit) break;
    if (enough()) break;
    if (materials.has(item.part)) continue; // 一枚原件最多一道题。
    const region = regionOf(item.cells);
    const evidence = item.crops.map(({ view }) => view.photoId);
    stats.probed++;
    let out;
    try {
      out = probe({ model, grid, catalog, part: item.part, kind: item.target, region, evidence });
    } catch {
      rejected.physical++;
      continue;
    }
    const row = out?.search?.regions?.[0];
    // 必须真采纳、只换掉目标件、占据逐格相等，且新增件全部落在原区域内。
    if (out?.search?.accepted !== 1 || row?.applied !== true) { rejected.physical++; continue; }
    if (row.removedIds?.length !== 1 || row.removedIds[0] !== item.part.id) { rejected.physical++; continue; }
    const added = (row.addedIds ?? []).map((id) => out.model?.parts?.find((p) => p.id === id));
    if (!added.length || added.some((p) => !p)) { rejected.physical++; continue; }
    const addedCells = added.map((p) => partCells(p, catalog.parts[p.part], grid));
    if (addedCells.some((cells) => !cells)) { rejected.physical++; continue; }
    const flat = addedCells.flat();
    const before = new Set(item.cells.map(([x, y, z]) => `${x},${y},${z}`));
    const after = new Set(flat.map(([x, y, z]) => `${x},${y},${z}`));
    if (flat.length !== after.size || before.size !== after.size
      || [...before].some((key) => !after.has(key))) { rejected.physical++; continue; }
    const altKinds = new Set(added.map((p) => KIND_OF_FAMILY[catalog.parts[p.part].kind]));
    const altKind = altKinds.size === 1 ? [...altKinds][0] : null;
    if (!altKind || altKind === item.kind) { rejected.physical++; continue; }
    // 多件 = 引入新接缝：必须由生产打分器在真实照片上确认，绝不靠「拆得更多」蒙过。
    if (added.length > 1) {
      const visual = scoreBoundaryEvidence({ grid, catalog, removed: [item.part], added, evidence });
      if (visual?.supported !== true) { rejected.visual++; continue; }
    }
    const candidate = {
      region,
      views: item.crops.map(({ view, crop }) => ({
        photoId: crop.photoId, rectNorm: crop.rectNorm, targetRectNorm: crop.targetRectNorm,
        az: view.az, el: view.el, roll: view.roll,
      })),
      original: { kind: item.kind, parts: [item.part] },
      alternative: { kind: altKind, parts: added },
    };
    // 物理与新增接缝都已过关就算 feasible；能不能展示只看 usable（不可测的只计数、不出题）。
    const photoScore = verify ? scorePhotoEvidence({ grid, catalog, candidate }) : null;
    materials.set(item.part, {
      ...candidate,
      kind: altKind,
      evidence: photoScore,
      usable: verify && usableEvidence(photoScore),
      rank: clamp01(item.crops[0].crop.score / 40) + 0.35 * (item.crops.length - 1)
        + (item.compact ? 0.8 : 0) + (item.cells.length === 1 ? 0.3 : 0),
      shape: `${item.kind}>${altKind}:${item.cells.length <= 4 ? item.cells.length : 'big'}`,
      layer: String(region.y),
      id: item.index,
    });
  }

  // 排序：可见性 / 多角度 / 紧凑，再按形状与方位多样性做确定性贪心，避免一整排相同的柱子。
  // 计数在 maxTasks 裁取前：feasible 含不可测候选，所以 improving ≤ measurable ≤ feasible ≤ probed。
  const all = [...materials.values()];
  const counts = evidenceCounts(all);
  stats.feasible = counts.feasible;
  if (verify) {
    stats.measurable = counts.measurable;
    stats.improving = counts.improving;
    if (counts.measurable < counts.feasible) {
      warnings.push({ code: 'choice-feasible-unmeasurable', msg: `${counts.feasible - counts.measurable} 处替换在照片上没有可比对的有效差异证据，不出题` });
    }
  }
  // 池：verifyPair 只展示有可测证据的候选（不可测的只计数），其余模式仍是 17-E 的可见性排名。
  const pool = verify
    ? all.filter((item) => item.usable).sort((a, b) => (evidencePriority(b.evidence) - evidencePriority(a.evidence)) || (a.id - b.id))
    : [...all].sort((a, b) => (b.rank - a.rank) || (a.id - b.id));
  const chosen = [];
  if (verify) {
    chosen.push(...selectPairedCandidates(pool, tasksLimit));
  } else {
    // 17-E 原样的确定性贪心：连续减法的求值顺序不得改写，等分处的浮点末位会改变选题与 setId。
    const kindCount = new Map(), photoCount = new Map(), shapeCount = new Map(), layerCount = new Map();
    const take = (cap) => {
      while (chosen.length < tasksLimit) {
        let best = null, bestScore = -Infinity;
        for (const item of pool) {
          if (chosen.includes(item)) continue;
          if (cap && (shapeCount.get(item.shape) ?? 0) >= 2) continue;
          const repeat = Math.max(0, ...item.views.map((view) => photoCount.get(view.photoId) ?? 0));
          const score = item.rank - 0.7 * (kindCount.get(item.alternative.kind) ?? 0) - 0.35 * repeat
            - 0.9 * (shapeCount.get(item.shape) ?? 0) - 0.3 * (layerCount.get(item.layer) ?? 0);
          if (score > bestScore) { best = item; bestScore = score; }
        }
        if (!best) break;
        chosen.push(best);
        kindCount.set(best.alternative.kind, (kindCount.get(best.alternative.kind) ?? 0) + 1);
        shapeCount.set(best.shape, (shapeCount.get(best.shape) ?? 0) + 1);
        layerCount.set(best.layer, (layerCount.get(best.layer) ?? 0) + 1);
        for (const view of best.views) photoCount.set(view.photoId, (photoCount.get(view.photoId) ?? 0) + 1);
      }
    };
    take(true);
    take(false); // 只在没有别类可用时才允许同类重复。
  }
  if (!chosen.length) {
    if (rejected.visual) warnings.push({ code: 'choice-feasible-visual-veto', msg: `${rejected.visual} 处拆件替换的新增接缝未被照片证实，已整题丢弃` });
    if (rejected.physical) warnings.push({ code: 'choice-feasible-rejected', msg: `${rejected.physical} 处替换在物理层不可执行，已整题丢弃` });
    if (verify && !stats.measurable) {
      return fail('choice-no-measurable-options', '照片上没有可比对的差异证据，无法出双向复核题', { warnings, stats });
    }
    return fail('choice-no-feasible-options', '未找到物理可执行且被照片支持的替换方案', { warnings, stats });
  }
  const candidates = chosen.map(({ region, views: taskViews, original, alternative }) => ({ region, views: taskViews, original, alternative }));
  if (!verify) return { ok: true, candidates, warnings, stats };
  // evidenceScores 只在私有返回里、只对应所选题，且与 candidates 逐位对应；分数不进题面、不进公开 stats。
  const evidenceScores = chosen.map(({ evidence }) => evidence);
  return { ok: true, candidates, evidenceScores, warnings, stats };
}

/**
 * MCP 入口：先跑与 `scaffold_generate(partAccurate:true)` 完全相同的未提示拟合基线，
 * 再用 `planFeasibleChoices` 出题。读盘只发生在基线诊断里；本函数不写任何文件。
 */
export async function detectFeasibleChoices({ photoSet, photoDir, dims, catalog, maxTasks = 6, maxProbes = MAX_PROBES, verifyPair = false } = {}) {
  const verify = verifyPair === true;
  const warnings = [];
  // verifyPair 的失败回包也带 measurable/improving 计数键，形状与非 verify 的旧回包互不影响。
  const stop = (code, error) => fail(code, error,
    verify ? { warnings, stats: { baselineParts: 0, probed: 0, feasible: 0, measurable: 0, improving: 0 } } : { warnings });
  const axes = [dims?.xStuds, dims?.yPlates, dims?.zStuds];
  if (!axes.every((v) => Number.isSafeInteger(v) && v >= 2)) {
    return stop('choice-dims-invalid', '请提供明确的宽、深格数与高度片数，每轴为不小于 2 的整数');
  }
  if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > MAX_TASKS) {
    return stop('choice-max-tasks-invalid', `maxTasks 必须是 1 到 ${MAX_TASKS} 的整数`);
  }
  if (!Array.isArray(photoSet?.photos)) return stop('choice-photos-invalid', '需要照片清单 photos');
  const photos = photoSet.photos.filter((p) => ['exterior', 'top', 'bottom', 'manual'].includes(p?.kind)
    && (!p.state || p.state === 'closed'));
  if (photos.some((p) => typeof p.id !== 'string' || !p.id.trim())
    || new Set(photos.map((p) => p.id)).size !== photos.length) {
    return stop('choice-photo-id-invalid', '每张照片必须有唯一且非空的 id');
  }
  // 与 regions.js 同口径的体素/视角预算，避免一次请求把诊断拖成不可控开销。
  const volume = dims.xStuds * dims.yPlates * dims.zStuds;
  if (!photos.length || photos.length > 32 || volume > 131072 || volume * photos.length > 1048576
    || Math.max(...axes) > 256) {
    return stop('choice-budget-exceeded', '照片数量或体素网格过大，请缩小规模后重试');
  }
  try {
    const baseline = await diagnosePhotoOnly({
      catalog, photoSet: { ...photoSet, photos: [...photos].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) },
      photoDir, baseWidth: dims.xStuds, dims,
      diagnose: { bands: 5, noRender: true, partAccurate: true, dims, dimsBase: 'auto' },
    });
    const vh = baseline?.diag?.visualHull;
    const usableViews = Array.isArray(vh?.usableViews) ? vh.usableViews : [];
    if (vh?.enabled !== true || vh.degraded === true || !vh.model || !vh.grid || usableViews.length < 2) {
      return stop('choice-baseline-unavailable',
        `无法用这些照片得到可用的未提示拟合基线（${vh?.reason ?? 'no-visual-hull'}）`);
    }
    const plan = planFeasibleChoices({
      model: vh.model, grid: vh.grid, catalog, usableViews, maxTasks, maxProbes, verifyPair: verify,
      photoPoses: new Map(photos.map((p) => [p.id, { az: Number(p.azimuth), el: Number(p.elevation), roll: Number(p.roll ?? 0) }])),
    });
    return { ...plan, warnings: [...warnings, ...(plan.warnings ?? [])] };
  } catch (err) {
    return stop(err?.name === 'ExternalPhotoMaskError' ? err.code : 'choice-detection-failed', String(err?.message ?? err));
  }
}
