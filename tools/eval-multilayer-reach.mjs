#!/usr/bin/env node
/**
 * @fileoverview Phase 19-H —— 多层级盲测结果与「可达性」事后对齐 CLI。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 19-A/B 给出了两套多层级候选链：原 19-A 调度（不传 schedule）与显式 `schedule:'balanced'`。
 * 19-H 还把「物理上可达、且参考模型里也确实如此」的局部改动单独抽出来（`analyzeReachability`），
 * 用确定性签名对齐到两套候选池，从而回答：
 *   · 两套调度各自**实际采纳**了什么、四指标相对基线如何变化；
 *   · 物理可行子集的局部新增全匹配 / 精确净增正零负 / 净增>0 且连接不降 / 实跨层有效；
 *   · 两套候选池**覆盖了哪些可达且物理可行的组件**，没入池的到底是「无包含区域」、
 *     「包含区域未访问」还是「已访问但未命中」，并如实列出颜色 / 形状 / 占据 / 超预算等阻断。
 *
 * ── 三条诚实性铁律 ──────────────────────────────────────────────────────────
 *  · **先冻结、后读参考**：每个样本先跑两次 `generateMultilayerCandidates`（原 19-A 无 schedule +
 *    显式 balanced）与两次 `selectMultilayer`，再跑两次 `traceMultilayerSearch`，全部完成之后才读
 *    参考模型。参考、模型名、旧报告都不参与任何生成 / 选择；本工具从不读 `out/` 作为输入。
 *  · **上限 ≠ 采纳**：生成上限 256 是「尝试过多少」（含物理无效），算法采纳是 `selectedId`
 *    （或保持基线）；报告把两者分开写，绝不把上限当采纳数。
 *  · **可达 0 要说明、异常非 0**：可达且物理有效的组件为 0 时显式说明「无可对齐目标，不能归因为
 *    排名漏选」；签名同序对齐失败、选中越界、标 valid 的新方案复验不通过等一律样本失败并让 CLI
 *    退出码非 0；结果「无提升 / 负净增」是正常输出，不改退出码。
 *
 * ── 复用与边界 ──────────────────────────────────────────────────────────────
 *  · 基线 / 诊断 / 目录直接复用 `tools/eval-candidate-reachability.mjs`
 *    （`diagnoseSample` / `loadSuiteCatalog` / `SUITE_MODELS` / `parseCliArgs` / `selectSpecs`）。
 *  · 候选形状校验、选择契约、标 valid 复验与汇总口径复用 `tools/eval-multilayer.mjs`
 *    （`validateGenerated` / `validateDecision` / `assertValidCandidate` / `summarizeRows`）。
 *  · 评分复用 `tools/local-part-truth.mjs`（`compareLocalParts`，F1）与 `tools/eval-gt.mjs`
 *    （`evaluateAgainstGroundTruth`，统一四指标）。
 *  · 可达性分析来自并行模块 `tools/multilayer-reachability.mjs`（`analyzeReachability`），
 *    追踪来自 `tools/multilayer-solver.mjs`（`traceMultilayerSearch`）。两者都在函数内动态 import，
 *    便于未就位时用注入桩做单元测试。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/eval-multilayer-reach.mjs --suite --json out/phase19/reach.json --md out/phase19/reach.md
 *   node tools/eval-multilayer-reach.mjs --suite --models lantern --json out/phase19/reach.json
 *   node tools/eval-multilayer-reach.mjs --help
 *
 * 只写 `--json` / `--md` 指定的文件（必要时创建父目录），不碰其它文件、不联网、不提交。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { validate } from '../src/core/core.js';
import { rotatedSize } from '../src/core/geom/transforms.js';
import {
  ROOT, METRIC_KEYS, SUITE_MODELS, parseCliArgs, selectSpecs, diagnoseSample, readJSON,
  stripHeavy, assertNoHeavy, assertBaselineUnchanged, partSignature,
  validateVisualHull, loadSuiteCatalog,
} from './eval-candidate-reachability.mjs';
import {
  MULTILAYER_LIMIT, validateGenerated, validateDecision, assertValidCandidate, summarizeRows,
} from './eval-multilayer.mjs';

export const REPORT_SCHEMA = 'brickkit-phase19-multilayer-reach/1';

/** 两臂的固定标签：原 19-A 不传 schedule；balanced 显式传 `schedule:'balanced'`。 */
export const ARMS = Object.freeze([
  Object.freeze({ arm: 'original', label: '原 19-A（无 schedule）', schedule: undefined }),
  Object.freeze({ arm: 'balanced', label: 'balanced（显式 schedule）', schedule: 'balanced' }),
]);

/** 物理 / 结构审计（与 19-D 同口径，仅用于标 valid 新方案的独立复验，不读参考）。 */
const AUDIT = Object.freeze({ seamAudit: true, motionAudit: true });

/** 可达性未入池三阶段的稳定键（顺序即报告顺序）。 */
export const MISS_STAGES = Object.freeze(['noContainingRegion', 'containingUnvisited', 'visitedNotHit']);

/** 需要就位的并行模块（文件名 → 导出函数 → 用途）。 */
export const REACH_MODULES = Object.freeze([
  Object.freeze({ file: 'multilayer-catalog.mjs', export: 'buildMultilayerIndex', use: '多层级索引' }),
  Object.freeze({ file: 'multilayer-solver.mjs', export: 'traceMultilayerSearch', use: '求解追踪' }),
  Object.freeze({ file: 'multilayer-solver.mjs', export: 'generateMultilayerCandidates', use: '候选生成' }),
  Object.freeze({ file: 'multilayer-evidence.mjs', export: 'selectMultilayer', use: '多层级选择' }),
  Object.freeze({ file: 'multilayer-reachability.mjs', export: 'analyzeReachability', use: '可达性分析' }),
]);

/**
 * 离线口径与局限（JSON 与 Markdown 同源）。只写能说与不能说的边界。
 */
export const LIMITS = Object.freeze([
  '两臂都用同一无 BOM、无提示、partAccurate 的 Visual Hull 基线、同一机位、同一目录；不做合成补拍。',
  '每个样本先跑两臂生成与选择、再跑两次求解追踪，全部完成之后才读参考模型做可达性 / 评分；参考、模型名与旧报告都不参与任何选择。',
  '两臂的生成上限同为 256（含物理无效）；上限是「尝试过多少」，selectedId（或保持基线）才是「实际采纳」，报告分开写。',
  '对照指标与 19-D 同口径：物理可行子集（physical.valid=true）的局部新增全匹配、精确净增正零负、净增>0 且连接不降、实跨层有效，另附等预算前缀。',
  '四指标由 evaluateAgainstGroundTruth 独立计算，每个候选独立做全局刚体对齐；局部零件用 compareLocalParts 在参考固定坐标系下比对，两者口径不同，不能互相换算。',
  '可达性用 analyzeReachability 从参考模型反推：只覆盖物理可达 + 物理有效的局部改动，用确定性签名与候选池对齐。',
  '签名 = JSON.stringify([removedIds.slice().sort(), addedKeys.sort()])，addedKeys 为按归零网格整数单盒 [part,x0,y0,z0,x1,y1,z1,color]（y 为片）；两臂 trace 与候选池同序对齐，失败即样本失败。',
  '灯笼是真实照片但参考为 v10 重建模型（不是独立采样的真值）；小屋 / 机甲是合成控制照片，真值即生成源——两类分组区分，都不能外推为真实照片上的精度。',
]);

export const USAGE = `Phase 19-H 多层级盲测结果与可达性事后对齐 CLI

用法：
  node tools/eval-multilayer-reach.mjs --suite [--models <ids>] [--json <path>] [--md <path>]
  node tools/eval-multilayer-reach.mjs --help

参数：
  --suite            必选。跑盲测 + 可达性对齐套件（唯一模式）。
  --models <ids>     可选。逗号分隔子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
                     省略 = 全部三个样本；显式空集（如 --models ""）会报错。
  --json <path>      可选。写机读报告（逐候选 rows + 可达性覆盖，不含完整模型 / 网格 / 真值 / 像素）。
  --md <path>        可选。写中文 Markdown 汇总。
  --pretty           可选。JSON 缩进 2 空格（默认也是 2 空格）。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功（无提升 / 负净增也是 0）
  1  跑完但有样本失败（签名不同序、选中越界、valid 复验不通过、参考缺失等）
  2  参数错误、并行模块缺失等运行失败

口径：
  - 每样本先两臂 generate + 两次 select + 两次 trace（均不读参考），之后才读参考做可达性 / 评分。
  - 原 19-A 不传 schedule；balanced 显式 schedule:'balanced'；两臂同基线、同上限 256、决策隔离。
  - 只写 --json / --md 指定的文件。
`;

// ── 通用小工具 ───────────────────────────────────────────────────────────────

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const boolOrNull = (v) => (v === true ? true : (v === false ? false : null));
const numOrNull = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const strArr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
const round4 = (v) => (isFiniteNumber(Number(v)) ? Math.round(Number(v) * 10000) / 10000 : null);
const fmt = (v, digits = 4) => (v === null || v === undefined || !isFiniteNumber(Number(v))
  ? '—'
  : Number(v).toFixed(digits));
const escapeCell = (v) => String(v).replace(/\|/g, '\\|');
const yesNo = (v) => (v === true ? '是' : '否');

function resolvePath(p, rootDir = ROOT) {
  return path.isAbsolute(p) ? p : path.resolve(rootDir, p);
}

const dirOf = () => path.dirname(fileURLToPath(import.meta.url));
async function importLocal(name) {
  return import(pathToFileURL(path.join(dirOf(), name)).href);
}

// ── 签名（与 multilayer-solver 的 candidateSignature 逐字同口径）───────────────
// 说明：坐标是归零网格（整数格，y 为片）里的单盒最小角 / 最大角；addedKeys 为稳定字符串。

/** 单个新增件的稳定键：JSON.stringify([part, x0, y0, z0, x1, y1, z1, color])。 */
export function addedKeyOf(part, catalog) {
  const def = catalog.parts[part.part];
  if (!def) throw new Error(`新增件 ${String(part.part)} 不在目录中（签名失败）`);
  const [w, d] = rotatedSize(def, part.rot ?? 0);
  const [x0, y0, z0] = part.at;
  return JSON.stringify([part.part, x0, y0, z0, x0 + w, y0 + def.h, z0 + d, part.color]);
}

/**
 * 候选签名：`JSON.stringify([removedIds.slice().sort(), addedKeys.sort()])`。
 * 与 `tools/multilayer-solver.mjs` 的 `candidateSignature` 完全一致，用于验证 trace 与候选同序对齐。
 */
export function candidateSignature(removedIds, addedParts, catalog) {
  const addedKeys = (Array.isArray(addedParts) ? addedParts : []).map((p) => addedKeyOf(p, catalog)).sort();
  return JSON.stringify([
    (Array.isArray(removedIds) ? removedIds : []).slice().sort(),
    addedKeys,
  ]);
}

/** 从候选对象（带 model / addedIds）算出签名：新增件取候选模型里 addedIds 对应的零件。 */
export function signatureOfCandidate(candidate, catalog) {
  if (!isPlainObject(candidate)) throw new Error('候选不是对象，无法算签名');
  const addedIds = Array.isArray(candidate.addedIds) ? candidate.addedIds : [];
  const idSet = new Set(addedIds);
  const addedParts = (Array.isArray(candidate.model?.parts) ? candidate.model.parts : [])
    .filter((p) => idSet.has(p.id));
  return candidateSignature(candidate.removedIds || [], addedParts, catalog);
}

/**
 * 验证一次 trace 的 `signatures` 与该臂候选池**同序对齐**（数量相等、每位签名一致）。
 * 任一处不符即抛错（异常 → 样本失败），绝不把错位签名当成可对齐。
 */
export function assertTraceAligned(trace, candidates, catalog, context = 'sample') {
  const bad = (msg) => { throw new Error(`${context} 的求解追踪未能与候选同序对齐：${msg}`); };
  if (!isPlainObject(trace)) bad('trace 不是对象');
  if (!Array.isArray(trace.signatures)) bad('trace.signatures 不是数组');
  if (trace.signatures.length !== candidates.length) {
    bad(`签名数 ${trace.signatures.length} 与候选数 ${candidates.length} 不一致`);
  }
  for (let i = 0; i < candidates.length; i++) {
    const sig = signatureOfCandidate(candidates[i], catalog);
    if (sig !== trace.signatures[i]) {
      bad(`候选 ${candidates[i].id}（第 ${i} 位）签名与 trace 签名不一致`);
    }
  }
  const regions = Array.isArray(trace.regions) ? trace.regions : [];
  return {
    aligned: true,
    candidates: candidates.length,
    signatures: trace.signatures.length,
    regions: regions.length,
    visitedRegions: regions.filter((r) => r?.visited === true).length,
    schedule: typeof trace.schedule === 'string' ? trace.schedule : null,
  };
}

// ── 可达性未入池三阶段（纯函数，导出以便单测）────────────────────────────────

/** 两个 id 集合的包含关系：任一方向为子集即视为「包含」（ids 超集可能因裁掉相同件方向相反）。 */
function containmentRelation(regionIds, removedIds) {
  const G = new Set(regionIds);
  const R = new Set(removedIds);
  const removedSubsetOfRegion = [...R].every((id) => G.has(id)); // 组件 ⊆ 区域（正常裁去相同件）
  const regionSubsetOfRemoved = [...G].every((id) => R.has(id)); // 区域 ⊆ 组件（ids 超集）
  return {
    contains: removedSubsetOfRegion || regionSubsetOfRemoved,
    removedSubsetOfRegion,
    regionSubsetOfRemoved,
  };
}

/**
 * 判定一个「可达但未入池」组件属于哪一阶段：
 *  · `noContainingRegion`：没有任何 trace 区域包含它的 removedIds；
 *  · `containingUnvisited`：有包含区域，但所有包含区域都没被访问（轮转预算耗尽前没轮到）；
 *  · `visitedNotHit`：有包含区域且已访问，但搜索没枚举出这个确切成品（预算 / 覆盖上限 / 裁件）。
 */
export function missStageOf(component, regions) {
  const removed = Array.isArray(component?.removedIds) ? component.removedIds : [];
  if (!removed.length) {
    return { stage: 'noContainingRegion', regionIndices: [], containment: null, reason: 'no-removed-ids' };
  }
  const containing = [];
  for (const region of Array.isArray(regions) ? regions : []) {
    const rel = containmentRelation(Array.isArray(region?.ids) ? region.ids : [], removed);
    if (rel.contains) containing.push({ index: region.index, visited: region.visited === true, rel });
  }
  if (!containing.length) return { stage: 'noContainingRegion', regionIndices: [], containment: null };
  const visited = containing.filter((c) => c.visited);
  if (!visited.length) {
    return {
      stage: 'containingUnvisited',
      regionIndices: containing.map((c) => c.index),
      containment: containing.map((c) => c.rel),
    };
  }
  return {
    stage: 'visitedNotHit',
    regionIndices: visited.map((c) => c.index),
    containment: visited.map((c) => c.rel),
  };
}

/**
 * 可达性覆盖对齐（纯函数）：把「可达且物理有效」的组件按签名对齐到一个候选池（该臂 trace 的签名集合）。
 * 入池 = covered；未入池按三阶段归类。可达 0 时给出诚实说明，不冒充「排名漏选」。
 *
 * 注意：只有 `eligible === true && physicalValid === true` 才算「可达且物理有效」。F 模块把未评测的
 * `physicalValid` 保留为 `null`（未评测 ≠ 失败），这里绝不把 null 当 false 顺带计入/排除。
 */
export function classifyCoverage({ components = [], trace = null, originConsistency = null } = {}) {
  const poolSigs = new Set(Array.isArray(trace?.signatures) ? trace.signatures : []);
  const regions = Array.isArray(trace?.regions) ? trace.regions : [];
  const reachable = (Array.isArray(components) ? components : [])
    .filter((c) => c?.eligible === true && c?.physicalValid === true);
  const unverified = (Array.isArray(components) ? components : [])
    .filter((c) => c?.eligible === true && c?.physicalValid === null);
  const covered = [];
  const missed = [];
  for (const component of reachable) {
    const sig = typeof component.signature === 'string' ? component.signature : null;
    if (sig !== null && poolSigs.has(sig)) {
      covered.push(component.id);
      continue;
    }
    const miss = missStageOf(component, regions);
    missed.push({
      id: component.id,
      signature: sig,
      stage: miss.stage,
      regionIndices: miss.regionIndices,
      reasons: Array.isArray(component.reasons) ? component.reasons.slice() : [],
    });
  }
  const stages = Object.fromEntries(MISS_STAGES.map((s) => [s, 0]));
  for (const m of missed) stages[m.stage] = (stages[m.stage] || 0) + 1;
  const notes = [];
  if (reachable.length === 0) {
    notes.push('可达且物理有效的组件为 0：本样本没有可对齐的目标，不能归因为两臂候选池的排名漏选。');
  }
  if (unverified.length) {
    notes.push(`另有 ${unverified.length} 个 eligible 组件 physicalValid 未评测（null），已单列、不计入覆盖也不当作失败。`);
  }
  if (originConsistency === false) {
    notes.push('F 的 origin 一致性核对为 false（与 18-F 固定框架不一致），签名对齐结果不可靠，需先修原点。');
  }
  return {
    reachableValid: reachable.length,
    unverifiedEligible: unverified.length,
    covered: covered.length,
    missed: missed.length,
    stages,
    coveredIds: covered,
    missedComponents: missed,
    originConsistency: originConsistency ?? null,
    note: notes.length ? notes.join(' ') : null,
  };
}

/**
 * 阻断计数（纯函数）：按 `reasons` / `physicalReasons` 归并，并保留 F 统一统计里的关键计数，
 * 以便如实解释「颜色 / 形状 / 占据 / 超预算」等阻断。同名原因可能重叠，故各数之和可超过组件数。
 * 额外口径：`noColor.geometryEligible / colorBlockedOnly / physicalValid` 是 F 忽略参考色时的
 * 几何可达诊断，单列呈现，绝不冒充满足 19-A 颜色约束的可实施替换。
 */
export function tallyBlockers(components = [], stats = null) {
  const list = Array.isArray(components) ? components : [];
  const byReason = {};
  const byPhysicalReason = {};
  let multiReasonComponents = 0;
  const tallyInto = (bucket, reasons) => {
    for (const r of [...new Set((Array.isArray(reasons) ? reasons : []).filter((x) => typeof x === 'string' && x.trim()))]) {
      bucket[r] = (bucket[r] || 0) + 1;
    }
  };
  for (const component of list) {
    const reasons = [...new Set((Array.isArray(component?.reasons) ? component.reasons : [])
      .filter((r) => typeof r === 'string' && r.trim()))];
    tallyInto(byReason, reasons);
    tallyInto(byPhysicalReason, component?.physicalReasons);
    if (reasons.length > 1) multiReasonComponents++;
  }
  // 优先采用 F 模块自己的统计（同一组件多原因时各计数可重叠，口径以 F 为准）。
  const mergedByReason = isPlainObject(stats?.byReason) && Object.keys(stats.byReason).length
    ? { ...stats.byReason } : byReason;
  const mergedByPhysical = isPlainObject(stats?.byPhysicalReason) && Object.keys(stats.byPhysicalReason).length
    ? { ...stats.byPhysicalReason } : byPhysicalReason;
  const sumMatching = (re) => Object.entries(mergedByReason)
    .filter(([code]) => re.test(code))
    .reduce((acc, [, n]) => acc + (Number(n) || 0), 0);
  const numOrNull = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    byReason: mergedByReason,
    byPhysicalReason: mergedByPhysical,
    color: sumMatching(/colou?r|monochrome|multicolor/i),
    shape: sumMatching(/shape|special|variant|off-?grid|rotat|mirror|not-in|missing/i),
    occupancy: sumMatching(/occup|overlap|connected|residual|isolat|gap/i),
    overBudget: sumMatching(/budget|limit|pieces|xz-?area|y-?span|volume|parts/i),
    geometryEligible: numOrNull(stats?.geometryEligible),
    colorBlockedOnly: numOrNull(stats?.colorBlockedOnly),
    colorBlockedMonochromeBaseline: numOrNull(stats?.colorBlockedMonochromeBaseline),
    colorBlockedBaselineMulticolor: numOrNull(stats?.colorBlockedBaselineMulticolor),
    eligiblePhysicalValid: numOrNull(stats?.eligiblePhysicalValid),
    eligiblePhysicalInvalid: numOrNull(stats?.eligiblePhysicalInvalid),
    eligiblePhysicalUnverified: numOrNull(stats?.eligiblePhysicalUnverified),
    multiReasonComponents,
    note: '同一组件可能同时命中多个阻断原因，各阻断数之和可超过组件数（重叠计数，非互斥分区）；'
      + 'geometryEligible / colorBlockedOnly 为忽略参考色时的几何可达诊断，不冒充满足 19-A 颜色约束的可实施替换。',
  };
}

// ── 动态加载并行模块（函数内 import + 测试注入）──────────────────────────────

/**
 * 在函数内动态加载并行模块。只把「文件不存在」归为缺模块（`MODULE_MISSING`）；
 * 文件存在但 import 出错或导出名不符原样抛出，绝不伪装成「模块没写」。
 */
export async function loadReachModules({ dir = dirOf() } = {}) {
  const loaded = {};
  const missing = [];
  const seen = new Set();
  for (const { file, export: name } of REACH_MODULES) {
    const target = path.join(dir, file);
    const cacheKey = `${target}::${name}`;
    if (seen.has(cacheKey)) continue;
    seen.add(cacheKey);
    if (!fs.existsSync(target)) { if (!missing.includes(file)) missing.push(file); continue; }
    const mod = await import(pathToFileURL(target).href);
    if (typeof mod[name] !== 'function') {
      throw new Error(`${file} 没有导出函数 ${name}（Phase 19 模块接口不符）`);
    }
    loaded[name] = mod[name];
  }
  if (missing.length) {
    const err = new Error(`缺少 Phase 19 并行模块 ${missing.join('、')}（目录 ${dir}）；`
      + '可达性对齐需要 multilayer-catalog / multilayer-solver / multilayer-evidence / multilayer-reachability 同时就位');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  return loaded;
}

async function defaultDeps() {
  const modules = await loadReachModules();
  const { compareLocalParts } = await importLocal('local-part-truth.mjs');
  const { evaluateAgainstGroundTruth } = await importLocal('eval-gt.mjs');
  return {
    diagnoseSample,
    compareLocalParts,
    evaluateAgainstGroundTruth,
    readTruth: (spec) => readJSON(spec.truth),
    ...modules,
  };
}

// ── 评分 / 行 / 汇总 ──────────────────────────────────────────────────────────

const metricsOfReport = (report, context) => {
  const raw = {
    partOnly: report?.partIdentity?.partOnly?.f1,
    partColor: report?.partIdentity?.strict?.f1,
    connection: report?.connectionGraph?.overall?.f1,
    position: report?.poseAlignment?.positionAccuracy,
  };
  const out = {};
  for (const key of METRIC_KEYS) {
    if (!isFiniteNumber(raw[key])) {
      throw new Error(`${context} 评分缺少有效 ${key}（收到 ${String(raw[key])}），拒绝用假分数继续`);
    }
    out[key] = raw[key];
  }
  return out;
};

/** 只留局部零件比对的可序列化摘要（绝不含完整零件数组）。 */
const trimPartRow = (row, id) => {
  if (!isPlainObject(row)) throw new Error(`F1 缺少候选 ${id} 的局部零件行（对齐失败）`);
  const pick = (m) => ({ id: m.id, truthId: m.truthId ?? null, colorMatch: m.colorMatch === true, reason: m.reason ?? null });
  return {
    addedCount: Number(row.addedCount) || 0,
    removedCount: Number(row.removedCount) || 0,
    addedMatches: Number(row.addedMatches) || 0,
    removedMatches: Number(row.removedMatches) || 0,
    allAddedExact: row.allAddedExact === true,
    netMatches: isFiniteNumber(row.netMatches) ? row.netMatches : null,
    added: Array.isArray(row.added) ? row.added.map(pick) : [],
    removed: Array.isArray(row.removed) ? row.removed.map(pick) : [],
  };
};

function buildRows({ candidates, partsById, decisionById, baselineMetrics, evaluate, truth, catalog, context }) {
  return candidates.map((candidate) => {
    if (typeof candidate?.id !== 'string' || !candidate.id) throw new Error(`${context} 候选缺少 id（对齐失败）`);
    const partRow = partsById.get(candidate.id);
    if (!partRow) throw new Error(`${context} F1 缺少候选 ${candidate.id} 的局部零件行（对齐失败）`);
    let metricReport;
    try {
      metricReport = evaluate(candidate.model, truth, catalog);
    } catch (err) {
      throw new Error(`${context} 候选 ${candidate.id} 评分失败：${String(err?.message ?? err)}`);
    }
    const metrics = metricsOfReport(metricReport, `${context} 候选 ${candidate.id}`);
    const decisionRow = decisionById ? decisionById.get(candidate.id) : null;
    return {
      id: candidate.id,
      kind: candidate.kind ?? null,
      physicalValid: candidate.physical?.valid === true,
      crossLayer: candidate.crossLayer === true ? true : (candidate.crossLayer === false ? false : null),
      parts: trimPartRow(partRow, candidate.id),
      metrics,
      eligible: decisionRow ? decisionRow.eligible === true : null,
      score: decisionRow && isFiniteNumber(decisionRow.score) ? decisionRow.score : null,
      reason: decisionRow && typeof decisionRow.reason === 'string' ? decisionRow.reason : null,
      removedIds: Array.isArray(candidate.removedIds) ? candidate.removedIds.slice() : [],
      addedIds: Array.isArray(candidate.addedIds) ? candidate.addedIds.slice() : [],
      netMatches: isFiniteNumber(partRow.netMatches) ? partRow.netMatches : null,
    };
  });
}

function verdictOf({ selectedId, selectedMetrics, selectedRow, baselineMetrics }) {
  if (!selectedMetrics) return null;
  const delta = {};
  for (const key of METRIC_KEYS) {
    delta[key] = isFiniteNumber(selectedMetrics[key]) && isFiniteNumber(baselineMetrics?.[key])
      ? round4(selectedMetrics[key] - baselineMetrics[key])
      : null;
  }
  const improved = METRIC_KEYS.filter((k) => isFiniteNumber(selectedMetrics[k]) && isFiniteNumber(baselineMetrics?.[k])
    && selectedMetrics[k] > baselineMetrics[k]);
  const degraded = METRIC_KEYS.filter((k) => isFiniteNumber(selectedMetrics[k]) && isFiniteNumber(baselineMetrics?.[k])
    && selectedMetrics[k] < baselineMetrics[k]);
  return {
    keptBaseline: selectedId === null,
    delta,
    improved,
    degraded,
    netMatches: isFiniteNumber(selectedRow?.parts?.netMatches) ? selectedRow.parts.netMatches : null,
    allAddedExact: selectedRow?.parts?.allAddedExact === true,
  };
}

const sourceOf = (spec) => ({
  photos: spec.photos,
  dir: spec.dir,
  truth: spec.truth,
  dims: { xStuds: spec.dims.xStuds, zStuds: spec.dims.zStuds, yPlates: spec.dims.yPlates },
  dimsText: `${spec.dims.xStuds}x${spec.dims.zStuds}x${spec.dims.yPlates}`,
  partAccurate: true,
  bom: false,
  priors: false,
  nature: spec.nature,
  truthKind: spec.truthKind,
  note: spec.note,
});

/** 只挑确实需要保留的 trace 摘要（绝不写入完整 regions 数组）。 */
const traceSummary = (trace, aligned) => ({
  schedule: aligned?.schedule ?? (typeof trace?.schedule === 'string' ? trace.schedule : null),
  aligned: aligned?.aligned === true,
  signatures: aligned?.signatures ?? (Array.isArray(trace?.signatures) ? trace.signatures.length : 0),
  regions: aligned?.regions ?? (Array.isArray(trace?.regions) ? trace.regions.length : 0),
  visitedRegions: aligned?.visitedRegions
    ?? (Array.isArray(trace?.regions) ? trace.regions.filter((r) => r?.visited === true).length : 0),
});

/** 只挑需要保留的 F 组件字段（保留 physicalValid / crossLayer 的 null，不把未评测强转成失败）。 */
function stripComponent(component) {
  const noColor = isPlainObject(component?.noColor) ? component.noColor : null;
  return {
    id: component?.id,
    removedIds: strArr(component?.removedIds),
    truthIds: strArr(component?.truthIds),
    eligible: component?.eligible === true,
    physicalValid: boolOrNull(component?.physicalValid),
    physicalReasons: strArr(component?.physicalReasons),
    reasons: strArr(component?.reasons),
    crossLayer: boolOrNull(component?.crossLayer),
    signature: typeof component?.signature === 'string' ? component.signature : null,
    metrics: isPlainObject(component?.metrics) ? stripHeavy(component.metrics) : null,
    partMatchSummary: isPlainObject(component?.partMatchSummary) ? { ...component.partMatchSummary } : null,
    oracleVerified: isPlainObject(component?.oracleVerified) ? { ...component.oracleVerified } : null,
    noColor: noColor ? {
      geometryEligible: boolOrNull(noColor.geometryEligible),
      monochromeBaseline: boolOrNull(noColor.monochromeBaseline),
      colorBlockedOnly: boolOrNull(noColor.colorBlockedOnly),
      baselineMulticolor: boolOrNull(noColor.baselineMulticolor),
      truthColorMismatch: boolOrNull(noColor.truthColorMismatch),
      physicalValid: boolOrNull(noColor.physicalValid),
      physicalReasons: strArr(noColor.physicalReasons),
      reasons: strArr(noColor.reasons),
      baselineColorSignature: typeof noColor.baselineColorSignature === 'string'
        ? noColor.baselineColorSignature : null,
    } : null,
  };
}

// ── 单样本 ────────────────────────────────────────────────────────────────────

function auditValidCandidates(candidates, baselineReport, catalog, context) {
  let audited = 0;
  for (const candidate of candidates) {
    if (candidate.physical?.valid !== true) continue;
    try {
      assertValidCandidate(candidate, baselineReport, catalog, context);
    } catch (err) {
      throw new Error(`${context} 候选 ${candidate.id} 物理双审计失败：${String(err?.message ?? err)}`);
    }
    audited++;
  }
  return audited;
}

function readArmArtifacts({ generate, select, trace, model, catalog, grid, index, context }) {
  const generated = generate();
  validateGenerated(generated, context);
  const candidates = generated.candidates;
  const decision = select({ model, catalog, grid, candidates });
  validateDecision(decision, candidates, context);
  const decisionById = new Map(decision.rows.map((r) => [r.id, r]));
  if (decision.selectedId !== null) {
    const chosen = candidates.find((c) => c.id === decision.selectedId);
    if (!chosen) throw new Error(`${context} 选中者 ${decision.selectedId} 不在候选内（对齐失败）`);
    const row = decisionById.get(decision.selectedId);
    if (chosen.physical?.valid !== true || !row || row.eligible !== true) {
      throw new Error(`${context} 选中者 ${decision.selectedId} 不是物理可行且 eligible`);
    }
  }
  return { generated, candidates, decision, decisionById, trace };
}

async function runSample({ spec, catalog, deps: d, context }) {
  // 1) 诊断：只读照片 + 声明尺寸，绝不读参考。
  const diagnosis = await d.diagnoseSample({ spec, catalog });
  const visualHull = diagnosis?.visualHull;
  const meta = validateVisualHull(visualHull, spec.id);
  const model = visualHull.model;
  const grid = visualHull.grid;
  const baselineReport = validate(model, catalog, AUDIT);
  if (!baselineReport.ok || baselineReport.errors.length) {
    throw new Error(`样本 ${spec.id} 的基线 validate 未通过（${baselineReport.errors.map((e) => e.code).join(', ') || 'errors'}）`);
  }

  // 2) 索引（不读参考）。
  const index = d.buildMultilayerIndex(catalog);

  // 3) 两臂：先各生成 + 各选择，再各追踪；全部完成后才读参考。
  const originals = readArmArtifacts({
    context: `${spec.id}/original`,
    model, catalog, grid, index,
    generate: () => d.generateMultilayerCandidates({ model, catalog, grid, index, limit: MULTILAYER_LIMIT }),
    select: d.selectMultilayer,
    trace: null,
  });
  const balanced = readArmArtifacts({
    context: `${spec.id}/balanced`,
    model, catalog, grid, index,
    generate: () => d.generateMultilayerCandidates({
      model, catalog, grid, index, limit: MULTILAYER_LIMIT, schedule: 'balanced',
    }),
    select: d.selectMultilayer,
    trace: null,
  });

  // 4) 标 valid 的新方案独立物理双审计（不读参考）。
  const auditedValid = {
    original: auditValidCandidates(originals.candidates, baselineReport, catalog, `${spec.id}/original`),
    balanced: auditValidCandidates(balanced.candidates, baselineReport, catalog, `${spec.id}/balanced`),
  };

  // 5) 两次追踪（不读参考），验证与候选池同序对齐。
  const traceOriginal = d.traceMultilayerSearch({ model, catalog, grid, index, limit: MULTILAYER_LIMIT });
  const alignedOriginal = assertTraceAligned(traceOriginal, originals.candidates, catalog, `${spec.id}/original`);
  const traceBalanced = d.traceMultilayerSearch({
    model, catalog, grid, index, limit: MULTILAYER_LIMIT, schedule: 'balanced',
  });
  const alignedBalanced = assertTraceAligned(traceBalanced, balanced.candidates, catalog, `${spec.id}/balanced`);

  // 6) 两臂生成、选择、追踪全部完成之后，才读取参考模型。
  const truth = d.readTruth(spec);
  if (!isPlainObject(truth) || !Array.isArray(truth.parts) || truth.parts.length === 0) {
    throw new Error(`样本 ${spec.id} 的参考模型无效：${spec.truth}（生成与决策完成之后读取到的参考缺失或为空）`);
  }

  // 7) 局部零件比对（F1，参考固定坐标系）+ 基线 / 逐候选四指标。
  const partsOriginal = d.compareLocalParts({
    replay: { baseline: model, candidates: originals.candidates }, truth, catalog, dims: spec.dims,
  });
  const partsBalanced = d.compareLocalParts({
    replay: { baseline: model, candidates: balanced.candidates }, truth, catalog, dims: spec.dims,
  });
  const partsByIdOf = (parts) => {
    const map = new Map((Array.isArray(parts?.rows) ? parts.rows : []).map((r) => [r.id, r]));
    return map;
  };
  const baselineGT = d.evaluateAgainstGroundTruth(model, truth, catalog);
  const baselineMetrics = metricsOfReport(baselineGT, `${spec.id} baseline`);

  const rowsOriginal = buildRows({
    candidates: originals.candidates, partsById: partsByIdOf(partsOriginal), decisionById: originals.decisionById,
    baselineMetrics, evaluate: d.evaluateAgainstGroundTruth, truth, catalog, context: `${spec.id}/original`,
  });
  const rowsBalanced = buildRows({
    candidates: balanced.candidates, partsById: partsByIdOf(partsBalanced), decisionById: balanced.decisionById,
    baselineMetrics, evaluate: d.evaluateAgainstGroundTruth, truth, catalog, context: `${spec.id}/balanced`,
  });

  // 8) 可达性分析（唯一读参考之后的分析；再按签名对齐到两臂候选池）。
  const reach = d.analyzeReachability({ model, truth, catalog, grid, index });
  if (!isPlainObject(reach) || !Array.isArray(reach.components)) {
    throw new Error(`样本 ${spec.id} 的可达性分析回包无效：缺少 components 数组`);
  }
  // 按实际 F 字段保留 origin 一致性核对（F 的 oracle.originMatches18F；未跑为 null）。
  const originConsistency = boolOrNull(reach?.stats?.oracle?.originMatches18F);
  const reachComponents = reach.components.map(stripComponent);
  const coverageOriginal = classifyCoverage({
    components: reach.components, trace: traceOriginal, originConsistency,
  });
  const coverageBalanced = classifyCoverage({
    components: reach.components, trace: traceBalanced, originConsistency,
  });

  const budget = {
    candidateLimit: MULTILAYER_LIMIT,
    originalPool: originals.candidates.length,
    balancedPool: balanced.candidates.length,
    prefix: Math.min(originals.candidates.length, balanced.candidates.length),
  };
  const validSubsetOf = (rows) => summarizeRows(rows.filter((r) => r.physicalValid === true), baselineMetrics);
  const earlyOf = (rows) => rows.slice(0, budget.prefix);

  const armArtifact = ({ candidates, decision, trace, aligned, rows, coverage, audited, generationStats }) => {
    const rowById = new Map(rows.map((r) => [r.id, r]));
    const selectedRow = decision.selectedId === null ? null : (rowById.get(decision.selectedId) ?? null);
    const selectedMetrics = decision.selectedId === null ? baselineMetrics : (selectedRow ? selectedRow.metrics : null);
    return {
      selectedId: decision.selectedId,
      selectedMetrics,
      selected: verdictOf({
        selectedId: decision.selectedId, selectedMetrics, selectedRow, baselineMetrics,
      }),
      rows,
      summary: summarizeRows(rows, baselineMetrics),
      equalBudget: summarizeRows(earlyOf(rows), baselineMetrics),
      validSubset: validSubsetOf(rows),
      equalBudgetValidSubset: validSubsetOf(earlyOf(rows)),
      generation: {
        limit: MULTILAYER_LIMIT,
        generated: candidates.length,
        stats: stripHeavy(isPlainObject(generationStats) ? generationStats : {}),
        auditedValid: audited,
      },
      decision: {
        rows: stripHeavy(decision.rows),
        selectedRow: decision.selectedId === null ? null : stripHeavy(rowById.get(decision.selectedId) || null),
      },
      trace: traceSummary(trace, aligned),
      coverage,
    };
  };

  return {
    id: spec.id,
    ok: true,
    source: sourceOf(spec),
    diagnosis: meta,
    baseline: baselineMetrics,
    original: armArtifact({
      candidates: originals.candidates, decision: originals.decision, trace: traceOriginal, aligned: alignedOriginal,
      rows: rowsOriginal, coverage: coverageOriginal, audited: auditedValid.original,
      generationStats: originals.generated.stats,
    }),
    balanced: armArtifact({
      candidates: balanced.candidates, decision: balanced.decision, trace: traceBalanced, aligned: alignedBalanced,
      rows: rowsBalanced, coverage: coverageBalanced, audited: auditedValid.balanced,
      generationStats: balanced.generated.stats,
    }),
    budget,
    reachability: {
      origin: Array.isArray(reach.origin) ? reach.origin.slice() : null,
      originConsistency,
      components: reachComponents,
      stats: stripHeavy(isPlainObject(reach.stats) ? reach.stats : {}),
      blockers: tallyBlockers(reach.components, reach.stats),
      note: coverageOriginal.reachableValid === 0
        ? '可达且物理有效的组件为 0：本样本没有可对齐目标，不能归因为候选池排名漏选。'
        : null,
    },
  };
}

/**
 * 跑整套盲测 + 可达性对齐套件。所有外部依赖都可注入（`deps`），便于并行模块 / 真实照片未就位时做单测。
 *
 * 每样本：诊断 → 两臂生成 + 两次 select → 标 valid 复验 → 两次 trace + 签名同序对齐
 * →（之后）读参考 → F1 + 四指标 → analyzeReachability → 签名对齐覆盖。
 * 单样本失败记为 `samples[id].ok === false` 并计入 `summary.failed`；其余样本继续。参数 / 模块级失败直抛。
 */
export async function runMultilayerReachEval({
  models = null,
  specs = null,
  catalog = null,
  deps = null,
  now = () => new Date().toISOString(),
  command = null,
} = {}) {
  const chosen = specs ?? selectSpecs(models);
  if (!Array.isArray(chosen) || chosen.length === 0) {
    throw new Error('样本集合为空集：没有任何模型可评估（--models 至少给一个已知 id）');
  }
  const cat = catalog ?? loadSuiteCatalog();
  const d = deps ?? await defaultDeps();
  const required = [
    'diagnoseSample', 'compareLocalParts', 'evaluateAgainstGroundTruth', 'readTruth',
    'buildMultilayerIndex', 'generateMultilayerCandidates', 'traceMultilayerSearch',
    'selectMultilayer', 'analyzeReachability',
  ];
  for (const key of required) {
    if (typeof d[key] !== 'function') throw new Error(`运行依赖缺少函数 ${key}`);
  }

  const startedAt = Date.now();
  const samples = {};
  const failed = [];
  for (const spec of chosen) {
    try {
      samples[spec.id] = await runSample({ spec, catalog: cat, deps: d, context: spec.id });
    } catch (err) {
      failed.push(spec.id);
      samples[spec.id] = { id: spec.id, ok: false, source: sourceOf(spec), error: String(err?.message ?? err) };
    }
  }

  const okSamples = Object.values(samples).filter((s) => s.ok === true);
  const sumArm = (arm, key) => okSamples.reduce((acc, s) => acc + (Number(s?.[arm]?.summary?.[key]) || 0), 0);
  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: now(),
    elapsedMs: Date.now() - startedAt,
    command,
    models: chosen.map((s) => s.id),
    offlineLimits: [...LIMITS],
    arms: ARMS.map((a) => ({ arm: a.arm, schedule: a.schedule === undefined ? 'default' : a.schedule })),
    summary: {
      samples: chosen.length,
      scored: okSamples.length,
      failed,
      candidateLimit: MULTILAYER_LIMIT,
      originalPool: sumArm('original', 'total'),
      balancedPool: sumArm('balanced', 'total'),
      originalValid: sumArm('original', 'valid'),
      balancedValid: sumArm('balanced', 'valid'),
      originalSelected: okSamples.filter((s) => s.original?.selectedId !== null).map((s) => s.id),
      balancedSelected: okSamples.filter((s) => s.balanced?.selectedId !== null).map((s) => s.id),
      reachableValid: okSamples.reduce((acc, s) => acc + (Number(s.original?.coverage?.reachableValid) || 0), 0),
    },
    samples,
  };
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── Markdown / stdout（纯函数，零 I/O）────────────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report)) throw new Error('report 必须是 runMultilayerReachEval 的返回');
  if (!isPlainObject(report.samples) || Object.keys(report.samples).length === 0) {
    throw new Error('报告样本为空集：没有可渲染的模型结果');
  }
}

const pointer = (id) => (id === null || id === undefined ? '（保持基线）' : `\`${escapeCell(id)}\``);

function natureText(s) {
  const src = s.source || {};
  if (src.nature === 'real-photos') return '真实照片 / 重建参考（重建参考组）';
  if (src.nature === 'synthetic-photos') return '合成控制（合成组）';
  return src.note || '来源未标注';
}

function armSummaryRow(sampleId, armLabel, a) {
  const s = a.summary;
  const v = a.validSubset;
  return `| \`${escapeCell(sampleId)}\` | ${armLabel} | ${fmt(s.total, 0)} | ${fmt(s.valid, 0)} | `
    + `${fmt(v.allAddedExact, 0)} | ${fmt(v.netPositive, 0)} / ${fmt(v.netZero, 0)} / ${fmt(v.netNegative, 0)} | `
    + `${fmt(v.netPositiveConnectionNotDecreased, 0)} | ${fmt(v.crossLayerValid, 0)} | ${pointer(a.selectedId)} |`;
}

function verdictText(v) {
  if (!v) return '—';
  const delta = METRIC_KEYS.map((k) => `${k} ${v.delta?.[k] === null || v.delta?.[k] === undefined ? '—' : (v.delta[k] >= 0 ? '+' : '') + fmt(v.delta[k])}`).join('，');
  const gains = v.improved.length ? `提升：${v.improved.join('/')}` : '无指标提升';
  const drops = v.degraded.length ? `退化：${v.degraded.join('/')}` : '无指标退化';
  return `${v.keptBaseline ? '保持基线；' : ''}${gains}；${drops}；净增 ${v.netMatches === null ? '—' : v.netMatches}（Δ ${delta}）`;
}

function coverageText(c) {
  if (!c) return '—';
  const stage = `无包含 ${c.stages.noContainingRegion} / 未访问 ${c.stages.containingUnvisited} / 已访问未命中 ${c.stages.visitedNotHit}`;
  const unv = c.unverifiedEligible ? `；未评测 ${c.unverifiedEligible}` : '';
  const origin = c.originConsistency === false ? '；注意 origin 不一致' : '';
  return `可达有效 ${c.reachableValid}；覆盖 ${c.covered}；漏检 ${c.missed}（${stage}）${unv}${origin}`;
}

function blockerText(b) {
  if (!b) return '—';
  const parts = [`颜色 ${b.color} / 形状 ${b.shape} / 占据 ${b.occupancy} / 超预算 ${b.overBudget}`];
  if (b.geometryEligible !== null || b.colorBlockedOnly !== null) {
    parts.push(`几何可达 ${b.geometryEligible ?? '—'} / 仅颜色阻断 ${b.colorBlockedOnly ?? '—'}`
      + `（单色基线 ${b.colorBlockedMonochromeBaseline ?? '—'} / 跨色基线 ${b.colorBlockedBaselineMulticolor ?? '—'}）`);
  }
  if (b.eligiblePhysicalValid !== null || b.eligiblePhysicalInvalid !== null || b.eligiblePhysicalUnverified !== null) {
    parts.push(`可达物理 有效 ${b.eligiblePhysicalValid ?? '—'} / 失败 ${b.eligiblePhysicalInvalid ?? '—'} / 未评测 ${b.eligiblePhysicalUnverified ?? '—'}`);
  }
  parts.push(`多原因组件 ${b.multiReasonComponents}`);
  return parts.join('；');
}

/**
 * 中文 Markdown 汇总：每样本单列，两臂并排对照（物理可行子集的四个指标 + 等预算前缀 + 选中者四指标）；
 * 可达性覆盖单列三阶段漏检与阻断计数；灯笼（重建参考组）与小屋 / 机甲（合成组）分组标注。
 */
export function formatMultilayerReachMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const lines = [];
  lines.push(`# Phase 19-H 多层级盲测结果与可达性事后对齐（${report.models.map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  const failed = report.summary?.failed ?? samples.filter((s) => s.ok !== true).map((s) => s.id);
  lines.push(`- 评分成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push(`- 候选生成上限：${report.summary?.candidateLimit ?? MULTILAYER_LIMIT}（含物理无效；与「实际采纳」分开）`);
  lines.push(`- 两臂：${(report.arms || ARMS).map((a) => `\`${a.arm}\`（schedule=${a.schedule}）`).join(' / ')}`);
  lines.push('');
  lines.push('> 口径：两臂同一无 BOM、无提示、partAccurate 基线 / 机位 / 目录。每样本先跑两臂生成 / 选择与两次追踪，');
  lines.push('> 全部完成之后才读参考做可达性 / 评分；参考、模型名、旧报告都不参与任何选择，也不读 `out/` 作为输入。');
  lines.push('> 对照指标与 19-D 同口径；可达性用确定性签名对齐到两臂候选池，未入池按三阶段归因。');
  lines.push('> 无提升 / 负净增 / 可达 0 都是正常输出。');
  lines.push('');

  lines.push('## 样本分组');
  lines.push('');
  lines.push('| 样本 | 样本性质 | 参考类型 |');
  lines.push('|---|---|---|');
  for (const s of samples) {
    const src = s.source || {};
    lines.push(`| \`${escapeCell(s.id)}\` | ${escapeCell(natureText(s))} | \`${escapeCell(src.truthKind ?? '—')}\` |`);
  }
  lines.push('');
  lines.push('- 灯笼为真实照片但参考是 v10 重建模型（重建参考组），不是独立采样的真值；小屋 / 机甲为合成控制照片（合成组），真值即生成源。');
  lines.push('');

  lines.push('## 逐样本对照（物理可行子集四指标 + 实际采纳）');
  lines.push('');
  lines.push('| 样本 | 臂 | 候选 | 物理有效 | 全匹配 | 净增 正/零/负 | 净增>0且连接不降 | 跨层有效 | 选中 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | 失败 | — | — | — | — | — | — | — |`);
      continue;
    }
    lines.push(armSummaryRow(s.id, '原 19-A（无 schedule）', s.original));
    lines.push(armSummaryRow(s.id, 'balanced', s.balanced));
  }
  lines.push('');
  lines.push('- 「全匹配」= 物理可行子集里 `allAddedExact=true` 的候选数；「净增 正/零/负」来自 `compareLocalParts` 的精确净增。');
  lines.push('- 「净增>0且连接不降」= 精确净增 > 0 且连接 F1 不低于基线；「跨层有效」= 实跨层且物理可行。');
  lines.push('- 本节分母是物理可行子集（physical.valid=true）；全池探索统计见 JSON 的 `summary`（含物理无效）。');
  lines.push('');

  lines.push('## 等预算前缀（前 min(两池) 条，披露真实分母）');
  lines.push('');
  lines.push('| 样本 | 臂 | 前缀/分母 | 物理有效 | 全匹配 | 净增 正/零/负 | 净增>0且连接不降 | 跨层有效 |');
  lines.push('|---|---|---|---:|---:|---:|---:|---:|');
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`| \`${escapeCell(s.id)}\` | 失败 | — | — | — | — | — | — |`); continue; }
    const prefix = s.budget?.prefix ?? 0;
    for (const arm of ['original', 'balanced']) {
      const a = s[arm];
      const v = a.equalBudgetValidSubset;
      const den = arm === 'original' ? (s.budget?.originalPool ?? 0) : (s.budget?.balancedPool ?? 0);
      lines.push(`| \`${escapeCell(s.id)}\` | ${arm === 'original' ? '原 19-A' : 'balanced'} | ${prefix} / ${den} | ${fmt(v.total, 0)} | `
        + `${fmt(v.allAddedExact, 0)} | ${fmt(v.netPositive, 0)} / ${fmt(v.netZero, 0)} / ${fmt(v.netNegative, 0)} | `
        + `${fmt(v.netPositiveConnectionNotDecreased, 0)} | ${fmt(v.crossLayerValid, 0)} |`);
    }
  }
  lines.push('');
  lines.push('- 等预算先按相同尝试数 min(两池) 截取，再各自过滤物理可行子集（先截相同尝试数，再看臂）。');
  lines.push('');

  lines.push('## 算法选中者的四指标与基线变化');
  lines.push('');
  lines.push('| 样本 | 臂 | 选中 | Part-only | Part+Color | 连接 | 位姿 | 收益/退化 |');
  lines.push('|---|---|---|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) continue;
    for (const arm of ['original', 'balanced']) {
      const a = s[arm];
      const m = a.selectedMetrics;
      lines.push(`| \`${escapeCell(s.id)}\` | ${arm === 'original' ? '原 19-A' : 'balanced'} | ${pointer(a.selectedId)} | ${fmt(m?.partOnly)} | `
        + `${fmt(m?.partColor)} | ${fmt(m?.connection)} | ${fmt(m?.position)} | ${escapeCell(verdictText(a.selected) || '—')} |`);
    }
  }
  lines.push('');

  lines.push('## 可达性对齐（按签名对齐到两臂候选池）');
  lines.push('');
  lines.push('| 样本 | 臂 | 可达覆盖 | origin 一致 | 阻断计数 |');
  lines.push('|---|---|---|---|---|');
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`| \`${escapeCell(s.id)}\` | 失败 | — | — | — |`); continue; }
    const oc = s.reachability?.originConsistency;
    const ocText = oc === true ? '是' : (oc === false ? '**否**' : '未核对');
    lines.push(`| \`${escapeCell(s.id)}\` | 原 19-A | ${escapeCell(coverageText(s.original?.coverage))} | ${ocText} | ${escapeCell(blockerText(s.reachability?.blockers))} |`);
    lines.push(`| \`${escapeCell(s.id)}\` | balanced | ${escapeCell(coverageText(s.balanced?.coverage))} | — | — |`);
  }
  lines.push('');
  lines.push('- 只有 `eligible === true && physicalValid === true` 才算「可达且物理有效」；F 把未评测的 `physicalValid` 保留为 `null`（未评测 ≠ 失败），单列「未评测」。');
  lines.push('- 三阶段：无包含区域（没有任何 trace 区域包含其 removedIds）/ 包含区域未访问（含它的区域没轮到）/ 已访问但未命中（区域已访问却没枚举出确切成品，含 ids 超集裁去相同件情形）。');
  lines.push('- 阻断计数以 F 的 `stats.byReason` 为主，重叠计数；`geometryEligible / colorBlockedOnly` 为忽略参考色时的几何可达诊断，不冒充可实施替换。');
  lines.push('- origin 一致性来自 F 的 `oracle.originMatches18F`；为「否」时签名对齐不可靠，需先修原点。');
  lines.push('');

  lines.push('## 逐样本明细');
  lines.push('');
  for (const s of samples) {
    lines.push(`### \`${s.id}\``);
    lines.push('');
    const src = s.source || {};
    if (src.photos) lines.push(`- 来源：\`${src.photos}\` / \`${src.dir ?? '—'}\`；尺寸 \`${src.dimsText ?? '—'}\``);
    lines.push(`- 样本性质：**${natureText(s)}**；参考类型 \`${src.truthKind ?? '—'}\`${src.note ? `：${src.note}` : ''}`);
    if (s.ok !== true) {
      lines.push(`- **失败**：${s.error}`);
      lines.push('');
      continue;
    }
    lines.push(`- 基线四指标：Part-only ${fmt(s.baseline?.partOnly)}；Part+Color ${fmt(s.baseline?.partColor)}；`
      + `连接 ${fmt(s.baseline?.connection)}；位姿 ${fmt(s.baseline?.position)}`);
    lines.push(`- 签名同序对齐：原 19-A ${s.original?.trace?.aligned ? '通过' : '失败'}（${s.original?.trace?.signatures ?? 0} 签名 / ${s.original?.trace?.regions ?? 0} 区域 / 已访问 ${s.original?.trace?.visitedRegions ?? 0}）；`
      + `balanced ${s.balanced?.trace?.aligned ? '通过' : '失败'}（${s.balanced?.trace?.signatures ?? 0} 签名 / ${s.balanced?.trace?.regions ?? 0} 区域 / 已访问 ${s.balanced?.trace?.visitedRegions ?? 0}）`);
    for (const arm of ['original', 'balanced']) {
      const a = s[arm];
      const label = arm === 'original' ? '原 19-A（无 schedule）' : 'balanced（显式 schedule）';
      lines.push('');
      lines.push(`#### ${label}`);
      lines.push('');
      lines.push(`- 生成上限 ${MULTILAYER_LIMIT}，实际生成 ${a.generation?.generated ?? a.rows.length}${a.generation?.auditedValid !== undefined ? `，标 valid 复验通过 ${a.generation.auditedValid}` : ''}`);
      lines.push(`- 选中：${pointer(a.selectedId)}；全体 ${a.summary.total} 条（有效 ${a.summary.valid}）；`
        + `精确净增 +${a.summary.netPositive}/0:${a.summary.netZero}/-${a.summary.netNegative}；最优净增 ${a.summary.bestNet ?? '—'}`);
      lines.push(`- 可达覆盖：${coverageText(a.coverage)}`);
      if (a.coverage?.note) lines.push(`- 说明：${a.coverage.note}`);
      lines.push('');
      const rows = Array.isArray(a.rows) ? a.rows : [];
      if (!rows.length) {
        lines.push('- 逐候选：**没有候选**（该臂本轮未产出候选）。');
        continue;
      }
      lines.push('| 候选 | 物理有效 | 跨层 | eligible | 全匹配 | 净增 | Part-only | 连接 |');
      lines.push('|---|---|---|---|---:|---:|---:|---:|');
      for (const r of rows.slice(0, 40)) {
        lines.push(`| \`${escapeCell(r.id)}\` | ${yesNo(r.physicalValid)} | ${r.crossLayer === null ? '—' : yesNo(r.crossLayer)} | `
          + `${r.eligible === null ? '—' : yesNo(r.eligible)} | ${yesNo(r.parts?.allAddedExact)} | ${r.netMatches ?? '—'} | `
          + `${fmt(r.metrics?.partOnly)} | ${fmt(r.metrics?.connection)} |`);
      }
      if (rows.length > 40) {
        lines.push('');
        lines.push(`> 仅列前 40 条候选；完整 ${rows.length} 条逐候选明细见 JSON。`);
      }
    }
    lines.push('');
    lines.push(`- 可达性阻断：${blockerText(s.reachability?.blockers)}；${s.reachability?.blockers?.note ?? ''}`);
    if (s.reachability?.note) lines.push(`- 可达性说明：${s.reachability.note}`);
    lines.push('');
  }

  lines.push('## 样本与限制');
  lines.push('');
  for (const s of samples) {
    const src = s.source || {};
    if (src.nature === 'real-photos') {
      lines.push(`- \`${s.id}\`：真实照片；参考为重建模型（重建参考组 \`${src.truthKind ?? '—'}\`），不是独立采样的真值，评分只能作参照。`);
    } else if (src.nature === 'synthetic-photos') {
      lines.push(`- \`${s.id}\`：合成照片（合成组，真值即生成源），不能代表实拍难度。`);
    } else {
      lines.push(`- \`${s.id}\`：${src.note ?? '来源未标注'}`);
    }
  }
  for (const note of report.offlineLimits || LIMITS) lines.push(`- ${note}`);
  lines.push('');

  return `${lines.join('\n')}\n`;
}

/** 终端摘要（简短；明细写入 Markdown / JSON）。 */
export function formatStdoutSummary(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const failed = report.summary?.failed ?? samples.filter((s) => s.ok !== true).map((s) => s.id);
  const lines = [];
  lines.push(`Phase 19-H 多层级盲测 + 可达性对齐：${report.models.join(' / ')}`);
  lines.push(`- 评分成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.join('、')}` : ''));
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`- ${s.id}：**失败** ${s.error}`); continue; }
    const o = s.original;
    const b = s.balanced;
    lines.push(`- ${s.id}：基线 Part-only ${fmt(s.baseline?.partOnly)}；`
      + `原 19-A ${o.summary.total} 条（有效 ${o.summary.valid}，选中 ${o.selectedId === null ? '（基线）' : o.selectedId}，可达覆盖 ${o.coverage.covered}/${o.coverage.reachableValid}）；`
      + `balanced ${b.summary.total} 条（有效 ${b.summary.valid}，选中 ${b.selectedId === null ? '（基线）' : b.selectedId}，可达覆盖 ${b.coverage.covered}/${b.coverage.reachableValid}）`);
  }
  return `${lines.join('\n')}\n`;
}

/** 只写显式指定的 json / md 文件（必要时创建父目录），不碰任何其它文件。 */
export function writeReportFiles(report, { json = null, md = null, rootDir = ROOT } = {}) {
  const written = [];
  if (json) {
    const target = resolvePath(json, rootDir);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    written.push(target);
  }
  if (md) {
    const target = resolvePath(md, rootDir);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, formatMultilayerReachMarkdown(report), 'utf8');
    written.push(target);
  }
  return written;
}

const commandOf = (args) => {
  const parts = ['node', 'tools/eval-multilayer-reach.mjs', '--suite'];
  if (args.models?.length) parts.push('--models', args.models.join(','));
  if (args.json) parts.push('--json', args.json);
  if (args.md) parts.push('--md', args.md);
  return parts.join(' ');
};

const isMain = () => Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain()) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help) {
      process.stdout.write(USAGE);
    } else {
      if (!args.suite) throw new Error('缺少 --suite：本工具只支持盲测 + 可达性对齐套件模式（见 --help）');
      const report = await runMultilayerReachEval({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-multilayer-reach: ${String(err?.message ?? err)}`);
    process.exitCode = 2;
  }
}
