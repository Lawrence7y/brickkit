/**
 * @fileoverview Phase 18-F3 —— 离线「F 标签诊断」评测 CLI（局部零件真值 + 缝参考一致性）。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 18-A..E 已经给出：生产单步选择、七种配置（0 张 + 固定/推荐各 1/2/3 张）的原 B3 选择与
 * E 复核选择、以及统一的四指标事后评分。本工具**不重新拟合、不改任何一层算法**，只在
 * 「七种配置的决策与评分全部结束之后」把三份 F 模块的标签按 **id** 贴回同一批候选：
 *  · F1 `local-part-truth.compareLocalParts({replay, truth, catalog, dims})`
 *    —— 全体重放候选的局部零件增减是否与真值参考逐件对上（每样本只跑一次）；
 *  · F2 `reference-seams.createSeamReference({truth, catalog, dims})`
 *    —— 缝参考的 origin 与**标注函数** `labelUnit({unit, grid})`；origin 必须与 F1 逐轴相等
 *    （同一 dims 下同一起点）。`labelUnit` 是同步函数，本工具原样转交给 F4，不序列化；
 *    逐单位的 `seam` / `solid` / `void` / `unknown` 标签保留在 F4 行的 `units` 里。
 *  · F4 `local-seam-metrics.evaluateLocalSeams({entries, grid, labelUnit})`
 *    —— 逐缝标签（`match` / `mismatch` / `unknown` / `none`）与混淆矩阵指标；
 *    `entries` 是**当前配置**全部物理可行 split 的 `{id, inspection}`，
 *    `inspection` 来自 `inspectCandidateSeams({model: replay.baseline, candidate, grid, catalog})`。
 *
 * ── 顺序与隔离（关键，不能反过来做）─────────────────────────────────────────
 *  · 三份 F 标签是**事后诊断**：任何筛选器（B1/B3、D2/D3/D4、E1/E2/E3）都拿不到标签、
 *    参考、真值或分数；本工具只在 `runSeamReviewEval` 返回之后才读真值做 F 诊断。
 *  · 原 18-E 管线一行不动：本工具只是把 `deps.selectBySeams` 再包一层**只记录**的
 *    wrapper（记下该配置的 `grid` 引用、`catalog`、以及原选择回包的 `rows`），原样返回
 *    原选择的返回值；记录的引用在运行结束后的遍历里才使用。
 *  · 决策顺序与分支（`original` / `fixed-*` / `recommended-*`）完全沿用 `CONFIG_KEYS`；
 *    记录按 `replay` 对象身份归属样本、按调用序对 `CONFIG_KEYS` 索引，两处不一致即显式失败，
 *    绝不把 A 样本的网格或 fixed 分支的结果贴到 B 样本 / recommended 分支上。
 *  · 三个 F 模块都是**同步纯函数**；本工具用**函数内动态 import**（或直接注入）加载它们，
 *    便于下游模块还没齐时先做自测。
 *
 * ── 三档口径（不能混算）────────────────────────────────────────────────────
 *  · ① 全体候选：F1 每样本一次、与配置无关（585 口径）；
 *  · ② 物理可行 split 去重：按 **(样本, 候选)** 计，缝标签取 `recommended-3` 该配置（311 口径）；
 *    **绝不把照片序列当结构去重键** —— 同一候选在不同网格上仍是同一个局部改动；
 *  · ③ 跨配置累计：7 个配置各算一次（2177 口径），只作单列记录：它不是去重像素数，
 *    也不是全图召回。切片（原始 0 张 / 推荐三张）只累加本切片的配置，分母单独标清。
 *
 * ── 口径纪律 ────────────────────────────────────────────────────────────────
 *  · 不按样本名或候选 id 特化任何判断；id 只用于**对齐**，不参与取舍。
 *  · 不读 `out/` 历史结果，不联网，不写除 `--json` / `--md` 之外的文件。
 *  · 报告不含模型、网格、像素或真值本体；逐候选只有标量标签与指标。
 *  · `unknown` / `none` 是「参考没给出结论 / 本次没受测」，`void` 是「参考缺实体」（参考两侧都没实体 /
 *    参考边界外），两者不同且都不是「错」。`mismatch-solid` 统一叫「参考实体冲突」
 *    （拟新增缝落在连续实体内、移除参考真缝），其中「局部零件全匹配件仍冲突」只是它的子集；
 *    显示层永远把这两个数分开，不拿全匹配件子集当总数。全局零件F1 / 连接F1 的涨分
 *    也不等于局部真值正确（两者口径不同，本工具不互相换算）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ROOT, METRIC_KEYS, SUITE_MODELS, parseCliArgs, selectSpecs, diagnoseSample, readJSON, assertNoHeavy,
} from './eval-candidate-reachability.mjs';
import { CONFIG_KEYS, RENDER_SIZE, loadRetakeModules } from './eval-retakes.mjs';
import { runSeamReviewEval } from './eval-seam-review.mjs';
import { loadSeamModules } from './eval-seam-selection.mjs';

export const REPORT_SCHEMA = 'brickkit-phase18f-local-truth/1';

/** 目标召回口径的配置键（推荐 3 张），与 18-D/E 一致。 */
export const TRACE_CONFIG = 'recommended-3';

/** F 标签的四个状态（`unknown` 是参考不足，不是错；`none` 是本次没有受测缝）。 */
export const SEAM_STATUSES = Object.freeze(['match', 'mismatch', 'unknown', 'none']);

/** 三个必须同时就位的 F 模块（文件名 → 导出函数名 → 用途）。 */
export const F_MODULES = Object.freeze([
  Object.freeze({ file: 'local-part-truth.mjs', export: 'compareLocalParts', use: 'F1 全体候选的局部零件比对' }),
  Object.freeze({ file: 'reference-seams.mjs', export: 'createSeamReference', use: 'F2 真值缝参考（origin / labelUnit）' }),
  Object.freeze({ file: 'local-seam-metrics.mjs', export: 'evaluateLocalSeams', use: 'F4 逐缝标签与混淆矩阵' }),
]);

/**
 * 离线口径与局限（JSON 与 Markdown 同源）。这里只写能说与不能说的边界：
 * 合成样本的真值是生成源，灯笼的参考是重建模型而非独立采样真值，两者不能混着说。
 */
export const F_LIMITS = Object.freeze([
  'F 标签是**事后诊断**：七种配置的选择与统一评分全部结束后才计算；决策函数从未见过标签、参考、真值或分数。',
  '局部零件标签（F1）与全局评分（零件F1 / 连接F1）口径不同：全局涨分不能当作局部真值正确，局部一致也不等于全局最优。',
  '`unknown` / `none` 是「参考没给出结论 / 本次没受测」；`void` 是「参考缺实体」（参考两侧都没实体 / 参考边界外）——两者不同，也都不是错。',
  '`mismatch-solid` 统一称「参考实体冲突」（拟新增缝落在连续实体内、移除参考真缝）；「全匹配件仍冲突」只是它的子集，报告与 CLI 都分列两个数，不把子集当总数。',
  '像素指标（precision / recall / f1）只覆盖可判定窗口；因缺窗口 / 参考不可见 / 检测器说不清而排除的观测不进召回分母，也不折算成真阴性。',
  '合成样本（小屋 / 机甲）的真值即照片生成源，局部零件一致是构造上偏有利的控制结果，不能外推为真实照片上的像素级正确率。',
  '灯笼是真实照片但参考为 v10 重建模型（不是独立采样的真值）：局部零件或缝标签的不一致可能是参考本身的误差，不能直接判为算法错误。',
  '缝参考只覆盖参考模型自己的砖缝集合；参考未覆盖的缝一律记 `unknown`，不折算成漏检。',
]);

export const USAGE = `Phase 18-F3 离线「F 标签诊断」CLI（局部零件 + 缝参考按 id 对齐）

用法：
  node tools/eval-local-truth.mjs --suite [--models <ids>] [--json <path>] [--md <path>]
  node tools/eval-local-truth.mjs --help

参数：
  --suite            必选。复用 Phase 18-E 的 runSeamReviewEval 跑七配置，再做事后 F 诊断（唯一模式）。
  --models <ids>     可选。逗号分隔子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
  --json <path>      可选。写机读报告（逐配置 selectedId + 全候选 rows，不含模型/网格/像素/真值）。
  --md <path>        可选。写中文 Markdown 汇总（逐样本分开）。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功（局部不一致 / 未知 / 无观测也是 0）
  1  跑完但有样本失败（输入无效、id 对齐异常、F 模块回包无效、18-E 失败等）
  2  参数错误、18-E 或 F 模块缺失等运行失败

口径：
  - 原 18-E 管线完全不动：只在 deps.selectBySeams 外面套一层**只记录**的 wrapper，
    记录每样本的原 replay 与每配置 payload.grid 的引用，运行结束后再遍历做 F 诊断。
  - F1 每样本一次（全体重放候选）；F4 只对**该配置**的物理可行 split 调 inspectCandidateSeams，
    并逐 id 核对回包；两份 origin 必须逐轴相等。
  - 三档口径分开写：① 全体候选、② 物理可行 split 去重（按样本 + 候选）、
    ③ 跨配置累计（只作单列记录，不是去重像素数也不是全图召回）。
  - 标签只用于事后诊断与统计，不回流到任何筛选器或选择器。
`;

// ── 通用小工具 ───────────────────────────────────────────────────────────────

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const round4 = (v) => (isFiniteNumber(Number(v)) && v !== null && v !== '' ? Math.round(Number(v) * 10000) / 10000 : null);
const fmt = (v, digits = 4) => (v === null || v === undefined || !isFiniteNumber(Number(v))
  ? '—'
  : Number(v).toFixed(digits));
const escapeCell = (v) => String(v).replace(/\|/g, '\\|');
const yesNo = (v) => (v === true ? '是' : '否');
const ratioText = (num, den) => (den === 0 ? '分母为 0，不适用' : `${num}/${den} = ${(num / den * 100).toFixed(1)}%`);

const metricsOf = (m) => Object.fromEntries(METRIC_KEYS.map((k) => [k, isFiniteNumber(m?.[k]) ? m[k] : null]));

const originOf = (v) => (Array.isArray(v) && v.length === 3 && v.every(isFiniteNumber) ? v.map(Number) : null);
const sameOrigin = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === 3 && b.length === 3
  && a.every((x, i) => Math.abs(Number(x) - Number(b[i])) < 1e-9);

/** 网格身份：只用可用照片 id 的序列（不序列化网格、像素或相机）。 */
const gridKeyOf = (grid) => (Array.isArray(grid?.colorViews)
  ? grid.colorViews.map((v) => (typeof v?.photoId === 'string' ? v.photoId : '')).join(',')
  : '');

function resolvePath(p, rootDir = ROOT) {
  return path.isAbsolute(p) ? p : path.resolve(rootDir, p);
}

// ── 动态加载 F 模块（函数内 import + 测试注入）────────────────────────────────

/**
 * 在**函数内**动态加载三个 F 模块。只把「文件不存在」归为缺模块（`MODULE_MISSING`）；
 * 文件存在但 import 出错或导出名不符，原样报错，绝不伪装成「模块没写」。
 */
export async function loadLocalTruthModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const loaded = {};
  const missing = [];
  for (const { file, export: name } of F_MODULES) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) { missing.push(file); continue; }
    const mod = await import(pathToFileURL(target).href);
    if (typeof mod[name] !== 'function') throw new Error(`${file} 没有导出函数 ${name}（Phase 18-F 模块接口不符）`);
    loaded[name] = mod[name];
  }
  if (missing.length) {
    const err = new Error(`缺少 Phase 18-F 模块 ${missing.join('、')}（目录 ${dir}）；`
      + 'F 标签诊断需要 local-part-truth.mjs、reference-seams.mjs、local-seam-metrics.mjs 同时就位');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  return loaded;
}

function assertModules(modules) {
  if (!isPlainObject(modules)) throw new Error('F 依赖不是对象');
  for (const { export: name } of F_MODULES) {
    if (typeof modules[name] !== 'function') throw new Error(`F 依赖缺少函数 ${name}`);
  }
  return modules;
}

// ── 回包校验（严格按 F1/F2/F4 的真实接口，回包无效即显式失败）─────────────────

/**
 * 报告净化：只保留可序列化、无实体的数据。丢掉函数、TypedArray/缓冲区（像素）、
 * 以 `model` / `grid` / `truth` 命名的对象与完整零件数组；其余（含 `units` 的单位标签、
 * `added` / `removed` 匹配明细、`excluded` 对象）原样保留，便于事后追溯。
 */
function slimForReport(value, depth = 0) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'function') return null;
  if (depth > 8) return null;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return null;
  if (Array.isArray(value)) return value.map((v) => slimForReport(v, depth + 1));
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (typeof v === 'function') continue;
      if (v && typeof v === 'object' && (k === 'model' || k === 'grid' || k === 'truth')) continue;
      if (k === 'parts' && Array.isArray(v) && v.some((p) => p && typeof p.part === 'string')) continue;
      out[k] = slimForReport(v, depth + 1);
    }
    return out;
  }
  return null;
}

const PART_COUNT_KEYS = Object.freeze(['addedCount', 'removedCount', 'addedMatches', 'removedMatches',
  'addedColorMatches', 'removedColorMatches', 'netMatches']);

/**
 * F1 回包的一行：逐件匹配明细（`added` / `removed` 的 `{id,truthId,colorMatch,reason}`）
 * 与计数一起保留，便于追溯「零命中」是哪一件、为什么没命中。
 */
function slimPartRow(raw) {
  const out = { id: raw.id };
  for (const k of PART_COUNT_KEYS) out[k] = isFiniteNumber(raw[k]) ? raw[k] : null;
  out.allAddedExact = raw.allAddedExact === true;
  for (const [k, v] of Object.entries(raw)) {
    if (k in out) continue;
    out[k] = slimForReport(v);
  }
  return out;
}

/**
 * F1 回包：`{origin:[minX,minY,minZ], rows:[…]}`。id 必须非空且不重复；
 * 计数、`allAddedExact`、`netMatches` 按契约逐项校验（口径不符是接口问题，不是「未知」）。
 */
export function validateLocalPartsResult(value, context = 'sample') {
  const bad = (msg) => { throw new Error(`${context} 的 compareLocalParts 回包无效：${msg}`); };
  if (!isPlainObject(value)) bad('不是对象');
  if (typeof value.then === 'function') bad('返回了 Promise（F1 必须是同步纯函数）');
  const origin = originOf(value.origin);
  if (!origin) bad(`origin 不是三个有限数（收到 ${JSON.stringify(value.origin)}）`);
  if (!Array.isArray(value.rows)) bad('rows 不是数组');
  const seen = new Set();
  const rows = [];
  value.rows.forEach((raw, index) => {
    if (!isPlainObject(raw)) bad(`rows[${index}] 不是对象`);
    if (typeof raw.id !== 'string' || !raw.id) bad(`rows[${index}] 缺少非空 id`);
    if (seen.has(raw.id)) bad(`rows 出现重复 id ${raw.id}`);
    seen.add(raw.id);
    for (const k of PART_COUNT_KEYS) {
      if (k === 'addedColorMatches' || k === 'removedColorMatches') {
        if (raw[k] !== undefined && !isFiniteNumber(raw[k])) bad(`候选 ${raw.id} 的 ${k} 不是有限数`);
        continue;
      }
      if (!isFiniteNumber(raw[k])) bad(`候选 ${raw.id} 的 ${k} 不是有限数（收到 ${JSON.stringify(raw[k] ?? null)}）`);
    }
    if (typeof raw.allAddedExact !== 'boolean') bad(`候选 ${raw.id} 的 allAddedExact 不是布尔值`);
    for (const k of ['added', 'removed']) {
      if (raw[k] !== undefined && !Array.isArray(raw[k])) bad(`候选 ${raw.id} 的 ${k} 明细不是数组`);
    }
    rows.push(slimPartRow(raw));
  });
  return { origin, rows };
}

/**
 * F2 回包：`{origin, labelUnit}`，`labelUnit` 是**同步函数** `labelUnit({unit, grid})`
 * （参考几何的事后标注器）。本工具只校验它是函数并**原样**转交给 F4；函数本身不可序列化，
 * 报告里只记 `labelUnitKind`，逐单位的标签保留在 F4 的 `rows[].units` 里。
 */
export function validateSeamReference(value, context = 'sample') {
  const bad = (msg) => { throw new Error(`${context} 的 createSeamReference 回包无效：${msg}`); };
  if (!isPlainObject(value)) bad('不是对象');
  if (typeof value.then === 'function') bad('返回了 Promise（F2 必须是同步纯函数）');
  const origin = originOf(value.origin);
  if (!origin) bad(`origin 不是三个有限数（收到 ${JSON.stringify(value.origin)}）`);
  const unit = value.labelUnit;
  if (typeof unit !== 'function') {
    bad(`labelUnit 必须是同步函数 labelUnit({unit, grid})（收到 ${Object.prototype.toString.call(unit)}）`);
  }
  return { origin, labelUnit: unit, labelUnitKind: 'function' };
}

/** F4 回包里的一行：状态先严格校验，再连同 `units` 单位标签与 `anomaly` 一起保留。 */
function slimSeamRow(raw) {
  const out = { id: raw.id };
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'id') continue;
    out[k] = k === 'units' && !Array.isArray(v) ? null : slimForReport(v);
  }
  return out;
}

/**
 * F4 回包：`{rows, metrics}`。`rows` 的 id 集合必须与传入 entries 的 id 集合**逐一相等**
 * （多一行 / 少一行都是 id 未对齐，直接失败）；`units` 单位标签、`excluded` 排除原因与
 * 混淆矩阵原样保留，不写成 null。
 */
export function validateLocalSeamsResult(value, ids, context = 'sample') {
  const bad = (msg) => { throw new Error(`${context} 的 evaluateLocalSeams 回包无效：${msg}`); };
  if (!isPlainObject(value)) bad('不是对象');
  if (typeof value.then === 'function') bad('返回了 Promise（F4 必须是同步纯函数）');
  if (!Array.isArray(value.rows)) bad('rows 不是数组');
  if (!isPlainObject(value.metrics)) bad('metrics 不是对象');
  const want = new Set(ids);
  const seen = new Set();
  const rows = value.rows.map((raw, index) => {
    if (!isPlainObject(raw)) bad(`rows[${index}] 不是对象`);
    if (typeof raw.id !== 'string' || !raw.id) bad(`rows[${index}] 缺少非空 id`);
    if (!want.has(raw.id)) bad(`rows 出现未传入的候选 ${raw.id}（id 未对齐）`);
    if (seen.has(raw.id)) bad(`rows 出现重复 id ${raw.id}`);
    for (const k of ['newStatus', 'goneStatus', 'changeStatus']) {
      if (!SEAM_STATUSES.includes(raw[k])) {
        bad(`候选 ${raw.id} 的 ${k} 不是 ${SEAM_STATUSES.join('/')}（收到 ${JSON.stringify(raw[k] ?? null)}）`);
      }
    }
    if (typeof raw.visibleNew !== 'boolean') bad(`候选 ${raw.id} 的 visibleNew 不是布尔值`);
    if (raw.units !== undefined && !Array.isArray(raw.units)) bad(`候选 ${raw.id} 的 units 不是数组`);
    seen.add(raw.id);
    return slimSeamRow(raw);
  });
  for (const id of want) if (!seen.has(id)) bad(`缺少候选 ${id} 的缝标签行（id 未对齐）`);

  const metrics = {};
  for (const k of ['tp', 'fp', 'tn', 'fn']) {
    if (!isFiniteNumber(value.metrics[k]) || value.metrics[k] < 0) bad(`metrics.${k} 不是非负有限数`);
    metrics[k] = value.metrics[k];
  }
  for (const k of ['precision', 'recall', 'f1']) {
    const v = value.metrics[k];
    if (v !== undefined && v !== null && !(isFiniteNumber(v) && v >= 0 && v <= 1)) bad(`metrics.${k} 不在 0..1`);
    metrics[k] = v === undefined || v === null ? null : v;
  }
  const excludedOf = (ex) => (isFiniteNumber(ex) ? ex : (isFiniteNumber(ex?.total) ? ex.total : null));
  const excluded = value.metrics.excluded;
  if (excluded !== undefined && excludedOf(excluded) === null) {
    bad(`metrics.excluded 既不是非负数也没有 total（收到 ${JSON.stringify(excluded ?? null)}）`);
  }
  metrics.excluded = excluded === undefined ? null : slimForReport(excluded);
  metrics.excludedTotal = excludedOf(excluded);
  for (const [k, v] of Object.entries(value.metrics)) {
    if (k in metrics) continue;
    metrics[k] = slimForReport(v);
  }
  // 入口级异常（缺 inspection / 分组或单位形状非法）由 F4 折成 unknown，这里如实列出以便审计。
  const anomalies = rows.filter((r) => typeof r.anomaly === 'string' && r.anomaly !== '')
    .map((r) => ({ id: r.id, anomaly: r.anomaly }));
  return { rows, metrics, anomalies };
}

/** inspection 回包：`{reason, groups}`（与 B1 契约一致；本工具只透传，不解释） 。 */
export function validateInspection(value, context = 'sample') {
  if (!isPlainObject(value) || typeof value.reason !== 'string' || !Array.isArray(value.groups)) {
    throw new Error(`${context} 的 inspectCandidateSeams 回包无效（需要 {reason, groups}）`);
  }
  return value;
}

// ── 记录层：样本归属（replay / spec / truth 对象）+ 每配置网格与候选 ─────────────

/**
 * 记录状态：按样本 id 建桶，按 `replay` 对象身份把后续选择调用对齐到样本。
 * 桶在**诊断时**就建好，这样真值（在重放之后、选择之前读到）也能落到同一个桶里。
 */
export function createRecordState() {
  return {
    currentSpec: null,
    replayToBucket: new Map(),
    perSample: new Map(),
    beginSample(spec) {
      if (!isPlainObject(spec) || typeof spec.id !== 'string' || !spec.id) {
        throw new Error('诊断调用缺少样本 spec.id，无法把记录对齐到样本');
      }
      this.currentSpec = spec;
      const bucket = this.perSample.get(spec.id) ?? {
        sampleId: spec.id, spec, truth: null, replay: null, catalog: null, configs: [],
      };
      bucket.spec = spec;
      this.perSample.set(spec.id, bucket);
      return bucket;
    },
    currentBucket() {
      const bucket = this.currentSpec ? this.perSample.get(this.currentSpec.id) : null;
      if (!bucket) throw new Error('记录发生在样本诊断之前（样本对齐异常）');
      return bucket;
    },
    onReplay(replay) {
      if (!isPlainObject(replay)) throw new Error('重放回包不是对象（无法按 replay 区分样本）');
      const bucket = this.currentBucket();
      bucket.replay = replay;
      this.replayToBucket.set(replay, bucket);
      return bucket;
    },
    onTruth(spec, truth) {
      const bucket = isPlainObject(spec) && typeof spec.id === 'string' ? this.perSample.get(spec.id) : null;
      if (!bucket) throw new Error('真值读取无法对齐到样本（readTruth 先于 diagnoseSample？）');
      bucket.truth = truth;
      return bucket;
    },
    bucketOf(replay) {
      const bucket = this.replayToBucket.get(replay);
      if (!bucket) throw new Error('选择调用无法对齐到样本：replay 不是本次重放返回的对象（拒绝在未对齐时记录）');
      return bucket;
    },
  };
}

/**
 * 把 `deps.selectBySeams` 再包一层**只记录**的 wrapper：先跑原实现并**原样返回**，再把
 * 这一配置的 `grid` / `catalog` 引用、原选择回包的 `rows` 和按 `CONFIG_KEYS` 推出的配置键
 * 记到样本桶里。这里不读真值、不算标签、不改任何入参或返回值。
 */
export function wrapLocalTruthDeps(base, { state } = {}) {
  if (!isPlainObject(base)) throw new Error('wrapLocalTruthDeps 需要基础依赖对象');
  for (const key of ['diagnoseSample', 'replayCandidates', 'readTruth', 'selectBySeams']) {
    if (typeof base[key] !== 'function') throw new Error(`记录层缺少依赖函数 ${key}`);
  }
  if (!state || typeof state.bucketOf !== 'function') throw new Error('记录层缺少记录状态');
  return {
    ...base,
    diagnoseSample: async (args) => {
      const out = await base.diagnoseSample(args);
      state.beginSample(args?.spec);
      return out;
    },
    replayCandidates: (args) => {
      const replay = base.replayCandidates(args);
      state.onReplay(replay);
      return replay;
    },
    readTruth: (spec) => {
      const truth = base.readTruth(spec);
      state.onTruth(spec, truth);
      return truth;
    },
    selectBySeams: (payload) => {
      const bucket = state.bucketOf(payload?.replay);
      const index = bucket.configs.length;
      if (index >= CONFIG_KEYS.length) {
        throw new Error(`样本 ${bucket.sampleId} 的选择调用超过 ${CONFIG_KEYS.length} 次（配置与调用数不符）`);
      }
      const key = CONFIG_KEYS[index];
      const selection = base.selectBySeams(payload);
      if (!Array.isArray(selection?.rows)) {
        throw new Error(`样本 ${bucket.sampleId} 配置 ${key} 的原选择回包缺少 rows（F 标签无法按 id 对齐）`);
      }
      const inspect = typeof payload?.inspectCandidateSeams === 'function' ? payload.inspectCandidateSeams
        : (typeof base.inspectCandidateSeams === 'function' ? base.inspectCandidateSeams : null);
      bucket.catalog ??= isPlainObject(payload?.catalog) ? payload.catalog : null;
      bucket.configs.push({
        key,
        grid: payload?.grid ?? null,
        gridKey: gridKeyOf(payload?.grid),
        rows: selection.rows,
        selectedId: selection?.selectedId ?? null,
        inspect,
      });
      return selection;
    },
  };
}

// ── 事后 F 诊断：逐样本 F1/F2 一次，逐配置 F4 + 按 id 贴回 ────────────────────

/** 缝标签的四个状态（与 F4 的 `changeStatus` 同口径）与更细的事后判定类。 */
const SEAM_CLASSES = Object.freeze(['match', 'mismatch-solid', 'mismatch-void', 'unknown', 'none']);
const EMPTY_SEAM_CLASSES = Object.freeze({
  match: 0, 'mismatch-solid': 0, 'mismatch-void': 0, unknown: 0, none: 0,
});

const seamTally = () => Object.fromEntries(SEAM_STATUSES.map((s) => [s, 0]));
const classTally = () => ({ ...EMPTY_SEAM_CLASSES });
const partsBucket = () => ({
  candidates: 0, allAddedExact: 0, notAllAddedExact: 0,
  netPositive: 0, netZero: 0, netNegative: 0, netUnknown: 0,
});

/** 局部零件计数（F1 每样本一次，与配置无关）：只按 (样本, 候选) 逐条计，不重复。 */
function partsTallyOf(rows) {
  const out = partsBucket();
  for (const row of rows) {
    out.candidates += 1;
    out[row.parts?.allAddedExact === true ? 'allAddedExact' : 'notAllAddedExact'] += 1;
    const net = row.parts?.netMatches;
    if (!isFiniteNumber(net)) out.netUnknown += 1;
    else if (net > 0) out.netPositive += 1;
    else if (net < 0) out.netNegative += 1;
    else out.netZero += 1;
  }
  return out;
}

/**
 * 缝标签 → 事后判定类。`mismatch` 再分两层（这是**报告口径**，不改 F4 的判定）：
 *  · `mismatch-solid`：有参考「实心」单位被判成新增缝（或移除参考真缝）→ **参考实体冲突**；
 *  · `mismatch-void` ：只有 `void`（参考里两侧都没实体 / 参考边界外）单位与候选方向不符 →
 *    **参考缺实体**，属参考覆盖不到的地方，不计入算法错误；
 *  · `unknown` / `none`：参考无法判定或本次没受测，既不算对也不算错。
 */
export function seamClassOf(seamsRow) {
  if (!seamsRow) return 'none';
  const status = seamsRow.changeStatus;
  if (status === 'match') return 'match';
  if (status === 'unknown') return 'unknown';
  if (status !== 'mismatch') return 'none';
  const units = Array.isArray(seamsRow.units) ? seamsRow.units : [];
  const mismatched = units.filter((u) => u && u.status === 'mismatch');
  if (mismatched.some((u) => u.label === 'solid')) return 'mismatch-solid';
  if (mismatched.some((u) => u.label !== 'void')) return 'mismatch-solid';
  return 'mismatch-void';
}

const isContradiction = (row) => row.parts?.allAddedExact === true && seamClassOf(row.seams) === 'mismatch-solid';
const isUnknownSeam = (row) => {
  const cls = seamClassOf(row.seams);
  return cls === 'unknown' || cls === 'none';
};
const isVoidMismatch = (row) => seamClassOf(row.seams) === 'mismatch-void';

const localPartsStateOf = (row) => (row.parts?.allAddedExact === true ? 'allAddedExact' : 'notAllAddedExact');

/**
 * 一组候选行的缝标签计数（已含事后三档判定）。调用方负责保证这组行的口径：
 * 物理可行 split 去重时传「每候选一次」的行，跨配置累计时逐配置分别调用再相加。
 */
function seamCountsOf(rows) {
  const seam = seamTally();
  const classes = classTally();
  let contradiction = 0;
  let voidMismatch = 0;
  let unknownSeam = 0;
  for (const row of rows) {
    if (!row.seams) continue;
    seam[row.seams.changeStatus] += 1;
    classes[seamClassOf(row.seams)] += 1;
    if (isContradiction(row)) contradiction += 1;
    if (isVoidMismatch(row)) voidMismatch += 1;
    if (isUnknownSeam(row)) unknownSeam += 1;
  }
  return { seam, classes, contradiction, voidMismatch, unknownSeam };
}

/**
 * 局部零件 × 缝标签交叉表：**只统计同一批行**（同一子集），因此「全匹配且缝一致」是真子集，
 * 不会把其它子集的 seam 计数挂到全匹配零件数下面。
 */
function crossOf(rows) {
  const cross = { allAddedExact: classTally(), notAllAddedExact: classTally() };
  const ids = { contradiction: [], voidMismatch: [], unknown: [] };
  for (const row of rows) {
    if (!row.seams) continue;
    const state = localPartsStateOf(row);
    const cls = seamClassOf(row.seams);
    cross[state][cls] += 1;
    if (isContradiction(row)) ids.contradiction.push(row.id);
    if (isVoidMismatch(row)) ids.voidMismatch.push(row.id);
    if (isUnknownSeam(row)) ids.unknown.push(row.id);
  }
  return { cross, ids };
}

const VERDICT_OF_CLASS = Object.freeze({
  match: 'match',
  'mismatch-solid': 'contradiction',
  'mismatch-void': 'void',
  unknown: 'unknown',
  none: 'none',
});

/** 选中候选的类别：一致 / 参考实体冲突 / 参考缺实体（void）/ 未知（没受测也记未知）。 */
function selectedVerdictOf(row) {
  if (!row) return { seam: 'none', seamClass: 'none', partsExact: null, verdict: 'none' };
  const cls = seamClassOf(row.seams);
  return {
    seam: row.seams?.changeStatus ?? 'none',
    seamClass: cls,
    partsExact: row.parts?.allAddedExact === true,
    verdict: VERDICT_OF_CLASS[cls],
  };
}

/**
 * 单样本的 F 诊断（在 18-E 报告已就绪之后调用）。只做对齐、贴标签与计数；
 * 任何 id / 状态 / 形状不一致都显式抛错，由调用方记为该样本失败。
 */
export function diagnoseSampleTruth({ sample, bucket, spec, modules } = {}) {
  const id = sample?.id;
  const bad = (msg) => { throw new Error(`样本 ${id} 的 F 标签诊断失败：${msg}`); };
  if (!bucket) bad('没有记录到该样本的选择调用（wrapper 未就绪或样本未对齐）');
  if (bucket.configs.length !== CONFIG_KEYS.length) {
    bad(`记录到 ${bucket.configs.length} 次选择，应为 ${CONFIG_KEYS.length} 次（配置与调用数不符）`);
  }
  if (!isPlainObject(spec) || !isPlainObject(spec.dims)) bad('缺少样本 spec.dims（F1/F2 需要 dims）');
  if (!isPlainObject(bucket.truth)) bad('没有记录到真值模型（readTruth 未被调用）');
  if (!isPlainObject(bucket.replay) || !Array.isArray(bucket.replay.candidates)) bad('没有记录到原 replay 候选列表');
  if (!isPlainObject(bucket.catalog)) bad('没有记录到 catalog');

  const replay = bucket.replay;
  const catalog = bucket.catalog;
  const candidatesById = new Map(replay.candidates.map((c) => [c.id, c]));

  // F1：全体重放候选，每样本一次。
  const parts = validateLocalPartsResult(
    modules.compareLocalParts({ replay, truth: bucket.truth, catalog, dims: spec.dims }), `${id}/F1`,
  );
  // F2：参考 origin 必须与 F1 同源（同一 dims 下同一起点）；不一致即对齐失败。
  const reference = validateSeamReference(
    modules.createSeamReference({ truth: bucket.truth, catalog, dims: spec.dims }), `${id}/F2`,
  );
  if (!sameOrigin(parts.origin, reference.origin)) {
    bad(`F1 origin [${parts.origin.join(',')}] 与 F2 origin [${reference.origin.join(',')}] 不一致`
      + '（同一 dims 下的标签起点必须相同）');
  }
  const partsById = new Map(parts.rows.map((r) => [r.id, r]));

  const configurations = sample.configurations.map((c, index) => {
    const rec = bucket.configs[index];
    const context = `样本 ${id} 配置 ${c.key}`;
    if (c.key !== CONFIG_KEYS[index] || rec.key !== c.key) {
      bad(`第 ${index} 个配置不是 ${CONFIG_KEYS[index]}（收到 ${c.key} / ${rec.key}，配置顺序与 CONFIG_KEYS 不符）`);
    }
    if (!isPlainObject(rec.grid)) bad(`配置 ${c.key} 没有记录到网格（无法做逐缝诊断）`);

    const rows = c.rows.map((r) => {
      const candidate = candidatesById.get(r.id);
      if (!candidate) bad(`配置 ${c.key} 的报告候选 ${r.id} 不在本样本 replay.candidates 里（id 未对齐）`);
      if ((r.physicalValid === true) !== (candidate.physical?.valid === true)) {
        bad(`配置 ${c.key} 候选 ${r.id} 的物理可行性与 replay 不一致`);
      }
      if (r.kind !== candidate.kind) bad(`配置 ${c.key} 候选 ${r.id} 的 kind 与 replay 不一致（${r.kind} / ${candidate.kind}）`);
      const partRow = partsById.get(r.id);
      if (!partRow) bad(`配置 ${c.key} 候选 ${r.id} 没有 F1 局部零件行（id 未对齐）`);
      return {
        id: r.id,
        kind: r.kind,
        physicalValid: r.physicalValid === true,
        metrics: metricsOf(r.metrics),
        covered: r.covered === true,
        target: r.target === true,
        eligible: r.eligible === true,
        reviewEligible: r.reviewEligible === true,
        parts: partRow,
        seams: null,
      };
    });

    // F4：只对**本配置**的物理可行 split 逐条诊断一次，用本配置自己的网格。
    const physicalSplits = rows.filter((r) => r.kind === 'split' && r.physicalValid === true);
    if (physicalSplits.length && typeof rec.inspect !== 'function') {
      bad(`配置 ${c.key} 缺少 inspectCandidateSeams（F4 无从诊断）`);
    }
    const entries = physicalSplits.map((r) => {
      let inspection;
      try {
        inspection = rec.inspect({ model: replay.baseline, candidate: candidatesById.get(r.id), grid: rec.grid, catalog });
      } catch (err) {
        bad(`候选 ${r.id} 的 inspectCandidateSeams 抛错：${String(err?.message ?? err)}`);
      }
      return { id: r.id, inspection: validateInspection(inspection, `${context} 候选 ${r.id}`) };
    });

    let seamMetrics = null;
    let anomalies = [];
    if (entries.length) {
      const evaluated = validateLocalSeamsResult(
        modules.evaluateLocalSeams({ entries, grid: rec.grid, labelUnit: reference.labelUnit }),
        entries.map((e) => e.id), `${context}/F4`,
      );
      const seamById = new Map(evaluated.rows.map((r) => [r.id, r]));
      for (const row of rows) if (seamById.has(row.id)) row.seams = seamById.get(row.id);
      seamMetrics = evaluated.metrics;
      anomalies = evaluated.anomalies;
    }

    const selectedId = c.proposed?.selectedId ?? null;
    const selectedRow = selectedId === null ? null : rows.find((r) => r.id === selectedId);
    if (selectedId !== null) {
      if (!selectedRow) bad(`配置 ${c.key} 的选中者 ${selectedId} 不在 rows 里（id 未对齐）`);
      if (!selectedRow.seams) bad(`配置 ${c.key} 的选中者 ${selectedId} 没有 F4 缝标签（物理可行 split 必被诊断）`);
    }

    // 该配置的缝标签（跨配置累计里的一行）；局部零件标签每样本不变，分列保留以便对账。
    const seamCounts = seamCountsOf(physicalSplits);
    const partsCount = partsTallyOf(physicalSplits);

    return {
      key: c.key,
      kind: c.kind,
      gridKey: rec.gridKey,
      selectedId,
      originalSelectedId: c.original?.selectedId ?? null,
      previousId: c.proposed?.previousId ?? null,
      rows,
      seamMetrics,
      localSummary: {
        candidates: rows.length,
        physicalSplits: physicalSplits.length,
        inspected: entries.length,
        parts: partsCount,
        seam: seamCounts.seam,
        classes: seamCounts.classes,
        contradiction: seamCounts.contradiction,
        voidMismatch: seamCounts.voidMismatch,
        unknownSeam: seamCounts.unknownSeam,
        anomalies,
        selected: selectedVerdictOf(selectedRow),
      },
    };
  });

  // ── 三档口径彼此分开，绝不混算 ──────────────────────────────────────────────
  //  1) 全体候选（每样本一次）：F1 只按 (样本, 候选) 计，与配置无关；
  //  2) 物理可行 split 去重：按 (样本, 候选) 计，缝标签取 recommended-3 该配置的标签
  //     —— 绝不把照片序列当结构去重键（同一候选在不同网格上仍是同一个局部改动）；
  //  3) 跨配置累计：7 个配置各算一次，只作单列记录，不能称为「去重后的像素数」。
  const allCandidates = partsTallyOf(configurations[0].rows);
  const traceConfig = configurations.find((c) => c.key === TRACE_CONFIG) ?? null;
  const physicalRows = (traceConfig ?? configurations[0]).rows
    .filter((r) => r.kind === 'split' && r.physicalValid === true);
  const physicalCounts = seamCountsOf(physicalRows);
  const physical = {
    basis: TRACE_CONFIG,
    count: physicalRows.length,
    parts: partsTallyOf(physicalRows),
    seam: physicalCounts.seam,
    classes: physicalCounts.classes,
    contradiction: physicalCounts.contradiction,
    voidMismatch: physicalCounts.voidMismatch,
    unknownSeam: physicalCounts.unknownSeam,
    cross: crossOf(physicalRows),
  };
  const crossConfig = {
    rows: 0,
    parts: { ...partsBucket(), candidates: 0 },
    seam: seamTally(),
    classes: classTally(),
    contradiction: 0,
    voidMismatch: 0,
    unknownSeam: 0,
    anomalies: 0,
  };
  for (const config of configurations) {
    const sum = config.localSummary;
    crossConfig.rows += sum.inspected;
    crossConfig.anomalies += sum.anomalies.length;
    for (const k of Object.keys(crossConfig.parts)) crossConfig.parts[k] += sum.parts[k] ?? 0;
    for (const status of SEAM_STATUSES) crossConfig.seam[status] += sum.seam[status];
    for (const cls of SEAM_CLASSES) crossConfig.classes[cls] += sum.classes[cls];
    crossConfig.contradiction += sum.contradiction;
    crossConfig.voidMismatch += sum.voidMismatch;
    crossConfig.unknownSeam += sum.unknownSeam;
  }

  const selectedVerdicts = Object.fromEntries(['match', 'contradiction', 'void', 'unknown', 'none']
    .map((k) => [k, 0]));
  for (const config of configurations) selectedVerdicts[config.localSummary.selected.verdict] += 1;

  return {
    id,
    ok: true,
    source: sample.source ?? null,
    counts: sample.counts ?? null,
    production: metricsOf(sample.production),
    baseline: metricsOf(sample.baseline),
    targets: sample.targets ?? null,
    // labelUnit 是参考标注函数（不可序列化）：只记它的性质，逐单位标签在 rows[].seams.units 里。
    reference: { origin: reference.origin, labelUnitKind: reference.labelUnitKind },
    parts: {
      origin: parts.origin,
      rows: parts.rows,
      extraRowIds: parts.rows.map((r) => r.id).filter((x) => !candidatesById.has(x)),
    },
    allCandidates,
    physicalSplits: physical,
    crossConfig,
    configurations,
    selectedVerdicts,
    traceConfig: traceConfig ? TRACE_CONFIG : null,
  };
}

// ── 汇总 ─────────────────────────────────────────────────────────────────────

function addSeamMetrics(acc, m) {
  if (!isPlainObject(m)) return acc;
  for (const k of ['tp', 'fp', 'tn', 'fn']) acc[k] += isFiniteNumber(m[k]) ? m[k] : 0;
  if (isFiniteNumber(m.excludedTotal)) acc.excluded += m.excludedTotal;
  if (isFiniteNumber(m.duplicates)) acc.duplicates += m.duplicates;
  acc.groups += 1;
  return acc;
}

function metricsFromCounts(acc) {
  const precision = acc.tp + acc.fp === 0 ? null : round4(acc.tp / (acc.tp + acc.fp));
  const recall = acc.tp + acc.fn === 0 ? null : round4(acc.tp / (acc.tp + acc.fn));
  const f1 = precision === null || recall === null || precision + recall === 0
    ? null : round4((2 * precision * recall) / (precision + recall));
  return { ...acc, precision, recall, f1 };
}

/** 口径切片（原始 0 张 / 推荐三张）的累加器：只累加本切片的配置，另行标清分母。 */
function sliceTally() {
  return {
    configs: 0,
    rows: 0,
    physicalSplits: 0,
    inspected: 0,
    metrics: { tp: 0, fp: 0, tn: 0, fn: 0, excluded: 0, duplicates: 0, groups: 0 },
    seam: seamTally(),
    classes: classTally(),
    parts: partsBucket(),
    contradiction: 0,
    voidMismatch: 0,
    unknownSeam: 0,
    anomalies: 0,
    selectedVerdicts: Object.fromEntries(['match', 'contradiction', 'void', 'unknown', 'none'].map((k) => [k, 0])),
  };
}

function addSlice(slice, c) {
  const sum = c.localSummary;
  slice.configs += 1;
  slice.rows += sum.inspected;
  slice.physicalSplits += sum.physicalSplits;
  slice.inspected += sum.inspected;
  addSeamMetrics(slice.metrics, c.seamMetrics);
  for (const status of SEAM_STATUSES) slice.seam[status] += sum.seam[status];
  for (const cls of SEAM_CLASSES) slice.classes[cls] += sum.classes[cls];
  for (const k of Object.keys(slice.parts)) slice.parts[k] += sum.parts[k] ?? 0;
  slice.contradiction += sum.contradiction;
  slice.voidMismatch += sum.voidMismatch;
  slice.unknownSeam += sum.unknownSeam;
  slice.anomalies += sum.anomalies.length;
  slice.selectedVerdicts[sum.selected.verdict] += 1;
  return slice;
}

/**
 * 汇总。三档口径各自独立：`candidates`（全体候选，585 口径）、`physicalSplits`（按
 * 样本+候选去重的物理可行 split，311 口径）、`crossConfig`（7 配置各算一次的 2177 口径）。
 * 切片（原始 0 张 / 推荐三张）只累加该配置，像素层指标是**跨配置累加求和**，不是去重像素数。
 */
export function summarizeLocalTruth(report) {
  const samples = Object.values(report.samples ?? {});
  const ok = samples.filter((s) => s.ok === true);
  const perConfig = [];
  const slices = { original: sliceTally(), [TRACE_CONFIG]: sliceTally() };
  const crossConfig = {
    rows: 0, parts: partsBucket(), seam: seamTally(), classes: classTally(),
    contradiction: 0, voidMismatch: 0, unknownSeam: 0, anomalies: 0,
  };
  const physical = {
    count: 0, parts: partsBucket(), seam: seamTally(), classes: classTally(),
    contradiction: 0, voidMismatch: 0, unknownSeam: 0,
    cross: { allAddedExact: classTally(), notAllAddedExact: classTally() },
  };
  const allCandidates = partsBucket();
  const selectedVerdicts = Object.fromEntries(['match', 'contradiction', 'void', 'unknown', 'none'].map((k) => [k, 0]));
  const perSample = [];

  for (const s of ok) {
    const myAll = partsTallyOf(s.configurations[0].rows);
    const myPhysical = s.physicalSplits;
    const myCross = s.crossConfig;
    for (const k of Object.keys(allCandidates)) allCandidates[k] += myAll[k] ?? 0;
    physical.count += myPhysical.count;
    for (const k of Object.keys(physical.parts)) physical.parts[k] += myPhysical.parts[k] ?? 0;
    for (const status of SEAM_STATUSES) physical.seam[status] += myPhysical.seam[status];
    for (const cls of SEAM_CLASSES) physical.classes[cls] += myPhysical.classes[cls];
    physical.contradiction += myPhysical.contradiction;
    physical.voidMismatch += myPhysical.voidMismatch;
    physical.unknownSeam += myPhysical.unknownSeam;
    for (const state of Object.keys(physical.cross)) {
      for (const cls of SEAM_CLASSES) physical.cross[state][cls] += myPhysical.cross.cross[state][cls];
    }
    crossConfig.rows += myCross.rows;
    crossConfig.contradiction += myCross.contradiction;
    crossConfig.voidMismatch += myCross.voidMismatch;
    crossConfig.unknownSeam += myCross.unknownSeam;
    crossConfig.anomalies += myCross.anomalies;
    for (const k of Object.keys(crossConfig.parts)) crossConfig.parts[k] += myCross.parts[k] ?? 0;
    for (const status of SEAM_STATUSES) crossConfig.seam[status] += myCross.seam[status];
    for (const cls of SEAM_CLASSES) crossConfig.classes[cls] += myCross.classes[cls];
    for (const k of Object.keys(selectedVerdicts)) selectedVerdicts[k] += s.selectedVerdicts[k] ?? 0;

    perSample.push({
      sample: s.id,
      candidates: myAll.candidates,
      physicalSplits: myPhysical.count,
      crossConfigRows: myCross.rows,
      partsAllExact: myAll.allAddedExact,
      partsNetPositive: myAll.netPositive,
      physicalAllExact: myPhysical.parts.allAddedExact,
      physicalNetPositive: myPhysical.parts.netPositive,
    });

    for (const c of s.configurations) {
      const sum = c.localSummary;
      perConfig.push({
        sample: s.id,
        key: c.key,
        gridKey: c.gridKey,
        selectedId: c.selectedId,
        physicalSplits: sum.physicalSplits,
        inspected: sum.inspected,
        parts: { ...sum.parts },
        classes: { ...sum.classes },
        match: sum.seam.match,
        mismatch: sum.seam.mismatch,
        unknown: sum.seam.unknown,
        none: sum.seam.none,
        contradiction: sum.contradiction,
        voidMismatch: sum.voidMismatch,
        unknownSeam: sum.unknownSeam,
        anomalies: sum.anomalies.length,
        metrics: c.seamMetrics ? {
          tp: c.seamMetrics.tp, fp: c.seamMetrics.fp, tn: c.seamMetrics.tn, fn: c.seamMetrics.fn,
          precision: c.seamMetrics.precision, recall: c.seamMetrics.recall, f1: c.seamMetrics.f1,
          excluded: c.seamMetrics.excludedTotal,
        } : null,
        selected: sum.selected,
      });
      if (slices[c.key]) addSlice(slices[c.key], c);
    }
  }

  for (const slice of Object.values(slices)) slice.metrics = metricsFromCounts(slice.metrics);

  const origins = ok.map((s) => ({
    sample: s.id,
    partsOrigin: s.parts.origin,
    referenceOrigin: s.reference.origin,
    labelUnitKind: s.reference.labelUnitKind,
    match: sameOrigin(s.parts.origin, s.reference.origin),
  }));

  return {
    modelCount: ok.length,
    models: ok.map((s) => s.id),
    samples: samples.length,
    scored: ok.length,
    failed: samples.filter((s) => s.ok !== true).map((s) => s.id),
    configurationsPerModel: CONFIG_KEYS.length,
    configurations: ok.length * CONFIG_KEYS.length,
    origins: { checked: origins.length, mismatched: origins.filter((o) => !o.match).length, rows: origins },
    // ① 全体候选（F1，每样本一次；与配置无关）
    candidates: { total: allCandidates.candidates, parts: allCandidates, perSample },
    // ② 物理可行 split 去重（样本 + 候选；缝标签取 recommended-3）
    physicalSplits: { total: physical.count, parts: physical.parts, seam: physical.seam, classes: physical.classes,
      contradiction: physical.contradiction, voidMismatch: physical.voidMismatch,
      unknownSeam: physical.unknownSeam, cross: physical.cross, basis: TRACE_CONFIG },
    // ③ 跨配置累计（7 配置各算一次；不是去重像素数，也不是全图召回）
    crossConfig: { rows: crossConfig.rows, parts: crossConfig.parts, seam: crossConfig.seam,
      classes: crossConfig.classes, contradiction: crossConfig.contradiction,
      voidMismatch: crossConfig.voidMismatch, unknownSeam: crossConfig.unknownSeam,
      anomalies: crossConfig.anomalies },
    slices,
    selectedVerdicts,
    perConfig,
  };
}

// ── 顶层：记录 wrapper → runSeamReviewEval（原 18-E 管线）→ 事后 F 诊断 ────────

/** 与 `tools/eval-seam-review.mjs` 的私有 `defaultDeps` 同源组装（B1/B2/B3 + C + D/E 依赖）。 */
async function defaultDeps() {
  const seam = await loadSeamModules();
  const retake = await loadRetakeModules();
  const { replayCandidates } = await import('./candidate-replay.mjs');
  const { scoreReplay } = await import('./candidate-metrics.mjs');
  return {
    diagnoseSample,
    replayCandidates,
    scoreReplay,
    readTruth: (spec) => readJSON(spec.truth),
    selectBySeams: seam.selectBySeams,
    inspectCandidateSeams: seam.inspectCandidateSeams,
    measureSeamProfile: seam.measureSeamProfile,
    ...retake,
  };
}

/**
 * 跑「18-E 七配置 + F 标签诊断」套件。
 *
 * @param {object} [opts]
 * @param {string[]|null} [opts.models=null] 样本子集
 * @param {object[]|null} [opts.specs=null] 直接给样本定义（测试用，优先于 models）
 * @param {object|null} [opts.catalog=null] 复用目录
 * @param {object|null} [opts.deps=null] 注入 18-A..E 依赖（诊断/重放/规划/渲染/选择/评分）
 * @param {object|null} [opts.decision=null] 注入 D2/D3/D4（省略则动态加载）
 * @param {string|null} [opts.decisionDir=null] D 模块加载目录（测试用）
 * @param {object|null} [opts.review=null] 注入 E1/E2/E3（省略则动态加载）
 * @param {string|null} [opts.reviewDir=null] E 模块加载目录（测试用）
 * @param {object|null} [opts.modules=null] 注入 F1/F2/F4（省略则函数内动态加载）
 * @param {string|null} [opts.modulesDir=null] F 模块加载目录（测试用）
 * @param {number} [opts.renderSize=RENDER_SIZE] 补拍方图后端边长
 * @param {() => string} [opts.now] 生成时间
 * @param {string|null} [opts.command=null] 复现命令
 * @returns {Promise<object>} 报告
 */
export async function runLocalTruthEval({
  models = null, specs = null, catalog = null, deps = null,
  decision = null, decisionDir = null, review = null, reviewDir = null,
  modules = null, modulesDir = null, renderSize = RENDER_SIZE,
  now = () => new Date().toISOString(), command = null,
} = {}) {
  // 先校验样本子集：拼错模型 id 要报「未知模型」，而不是被误报成模块缺失。
  const specList = specs ?? selectSpecs(models);
  if (!Array.isArray(specList) || specList.length === 0) {
    throw new Error('样本集合为空集：至少给一个已知模型 id（或省略 --models 跑全部）');
  }
  const f = assertModules(modules ?? await loadLocalTruthModules(modulesDir ? { dir: modulesDir } : {}));
  const base = deps ?? await defaultDeps();
  const state = createRecordState();
  const recorded = wrapLocalTruthDeps(base, { state });

  const startedAt = Date.now();
  const eReport = await runSeamReviewEval({
    models: null, specs: specList, catalog, deps: recorded,
    decision, decisionDir, review, reviewDir, renderSize, now, command,
  });

  const specById = new Map(specList.map((s) => [s.id, s]));
  const samples = {};
  for (const id of eReport.models ?? Object.keys(eReport.samples)) {
    const s = eReport.samples[id];
    if (!s || s.ok !== true) {
      samples[id] = {
        id, ok: false, source: s?.source ?? null,
        error: String(s?.error ?? '样本缺失'), configurations: [], allCandidates: null, physicalSplits: null, crossConfig: null, parts: null,
      };
      continue;
    }
    const bucket = state.perSample.get(id);
    try {
      samples[id] = diagnoseSampleTruth({
        sample: s, bucket, spec: specById.get(id) ?? bucket?.spec ?? null, modules: f,
      });
    } catch (err) {
      samples[id] = {
        id, ok: false, source: s.source ?? null,
        error: String(err?.message ?? err), configurations: [], allCandidates: null, physicalSplits: null, crossConfig: null, parts: null,
      };
    }
  }

  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: eReport.generatedAt ?? now(),
    elapsedMs: Date.now() - startedAt,
    command: command ?? eReport.command ?? null,
    models: [...(eReport.models ?? specList.map((s) => s.id))],
    renderSize: eReport.renderSize ?? renderSize,
    configKeys: [...CONFIG_KEYS],
    traceConfig: TRACE_CONFIG,
    seamStatuses: [...SEAM_STATUSES],
    fModules: F_MODULES.map((m) => ({ file: m.file, export: m.export })),
    limits: [...F_LIMITS],
    eSummary: eReport.summary ?? null,
    summary: null,
    samples,
  };
  report.summary = summarizeLocalTruth(report);
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── Markdown / stdout ────────────────────────────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report) || !isPlainObject(report.samples)) throw new Error('report 必须是 runLocalTruthEval 的返回');
  if (Object.keys(report.samples).length === 0) throw new Error('报告样本为空集：没有可渲染的样本结果');
}

const CLASS_TEXT = Object.freeze({
  match: '一致',
  'mismatch-solid': '**参考实体冲突**（拟新增缝落在连续实体内 / 移除参考真缝）',
  'mismatch-void': '参考缺实体（void：参考两侧都没实体 / 参考边界外，不计错）',
  unknown: '未知（参考不足）',
  none: '无观测',
});
/** 单条缝标签行的判定类（仅供 Markdown 表格使用，JSON 里保留原始 status + units）。 */
const classOfRow = (row) => (row?.seams ? seamClassOf(row.seams) : 'none');

/**
 * 逐单位标签的可审计摘要（seam / solid / void / unknown 各自单位数）。
 * 这把「为什么判 mismatch」摊开：参考实体冲突、参考缺实体、参考不足不会被混成一句「错」。
 */
function unitLabelsText(row) {
  const units = Array.isArray(row?.seams?.units) ? row.seams.units : [];
  if (!units.length) return '—';
  const tally = new Map();
  for (const u of units) {
    const label = typeof u?.label === 'string' ? u.label : 'unknown';
    const key = `${label}/${u?.status ?? 'unknown'}`;
    tally.set(key, (tally.get(key) ?? 0) + 1);
  }
  return [...tally.entries()].map(([k, n]) => `${escapeCell(String(k))}×${n}`).join('、');
}
const NATURE_LABEL = Object.freeze({
  'real-photos': '真实照片',
  'synthetic-photos': '合成照片（无头渲染控制图）',
});
const TRUTH_KIND_LABEL = Object.freeze({
  'declared-truth': '声明真值（即生成源）',
  'reconstructed-reference': '重建参考（非独立采样真值）',
});

const sourceText = (source) => {
  if (!source) return '来源未知';
  const nature = NATURE_LABEL[source.nature] ?? String(source.nature ?? '来源未知');
  const kind = TRUTH_KIND_LABEL[source.truthKind] ?? String(source.truthKind ?? '参考性质未知');
  return `${nature}；参考：${kind}`;
};

/** 中文 Markdown：逐样本分开列 origin 核对、覆盖∩目标集合、交叉表、21 组跨配置指标与三档汇总。 */
export function formatLocalTruthMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const okSamples = samples.filter((s) => s.ok === true);
  const summary = report.summary ?? summarizeLocalTruth(report);
  const lines = [];
  lines.push(`# Phase 18-F3 离线「F 标签诊断」：局部零件 + 缝参考按 id 对齐（${report.models.map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  lines.push(`- 模型：${summary.modelCount} 个（去重，${report.models.map((m) => `\`${m}\``).join(' / ')}）；`
    + `配置：${summary.configurations} 组（每模型 ${summary.configurationsPerModel} 组 = 0 张 + 固定/推荐各 1/2/3 张）`);
  lines.push(`- 成功：${okSamples.length} / ${samples.length}`
    + ((summary.failed ?? []).length ? `；失败：${summary.failed.map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push('');
  lines.push('> 口径：七种配置的选择与统一评分**全部结束之后**才做 F 标签诊断；F 标签只用于事后诊断与统计，');
  lines.push('> 从未传入任何筛选器（B1/B3、D2/D3/D4、E1/E2/E3）。原 18-E 管线与选择结果一个字都没改，本工具也不重新拟合。');
  lines.push('> F1 每样本一次（全体重放候选）；F4 只对该配置的物理可行 split 逐条 `inspectCandidateSeams` 后评价，');
  lines.push('> 两份 origin 逐轴相等才继续；`unknown` / `none` 是参考没给结论或本次没受测，`void` 是参考缺实体（两侧都没实体 / 边界外）。');
  lines.push('');
  lines.push('## 汇总（三档口径分开，互不混算）');
  lines.push('');
  lines.push('| 档位 | 主体 | 数值 |');
  lines.push('|---|---|---|');
  lines.push(`| ① 全体候选 | F1 每样本一次，与配置无关 | ${summary.candidates.total} 条 |`);
  lines.push(`| ① 全体候选 | 局部零件全匹配 / 不全匹配 | ${summary.candidates.parts.allAddedExact} / ${summary.candidates.parts.notAllAddedExact} |`);
  lines.push(`| ① 全体候选 | 净增 >0 / =0 / <0 / 未知 | ${summary.candidates.parts.netPositive} / ${summary.candidates.parts.netZero} / ${summary.candidates.parts.netNegative} / ${summary.candidates.parts.netUnknown} |`);
  lines.push(`| ② 物理可行 split（去重） | 按「样本 + 候选」计（${summary.physicalSplits.basis} 的缝标签） | ${summary.physicalSplits.total} 条 |`);
  lines.push(`| ② 物理可行 split（去重） | 局部零件全匹配 / 不全匹配 | ${summary.physicalSplits.parts.allAddedExact} / ${summary.physicalSplits.parts.notAllAddedExact} |`);
  lines.push(`| ② 物理可行 split（去重） | 净增 >0 / =0 / <0 / 未知 | ${summary.physicalSplits.parts.netPositive} / ${summary.physicalSplits.parts.netZero} / ${summary.physicalSplits.parts.netNegative} / ${summary.physicalSplits.parts.netUnknown} |`);
  lines.push(`| ② 物理可行 split（去重） | 缝 match / mismatch / unknown / none | ${summary.physicalSplits.seam.match} / ${summary.physicalSplits.seam.mismatch} / ${summary.physicalSplits.seam.unknown} / ${summary.physicalSplits.seam.none} |`);
  lines.push(`| ② 物理可行 split（去重） | 参考实体冲突（mismatch-solid：拟新增缝落在连续实体内 / 移除参考真缝） | ${summary.physicalSplits.classes['mismatch-solid']} |`);
  lines.push(`| ② 物理可行 split（去重） | 其中「全匹配件仍冲突」（allAddedExact 且 mismatch-solid 的子集） | ${summary.physicalSplits.contradiction} |`);
  lines.push(`| ② 物理可行 split（去重） | 参考缺实体（void）/ 参考不足或未受测（unknown + none） | ${summary.physicalSplits.voidMismatch} / ${summary.physicalSplits.unknownSeam} |`);
  lines.push(`| ③ 跨配置累计 | 7 配置各算一次的观测行 | ${summary.crossConfig.rows} 行 |`);
  lines.push(`| ③ 跨配置累计 | 缝 match / mismatch / unknown / none | ${summary.crossConfig.seam.match} / ${summary.crossConfig.seam.mismatch} / ${summary.crossConfig.seam.unknown} / ${summary.crossConfig.seam.none} |`);
  lines.push(`| ③ 跨配置累计 | 参考实体冲突 / 其中「全匹配件仍冲突」 | ${summary.crossConfig.classes['mismatch-solid']} / ${summary.crossConfig.contradiction} |`);
  lines.push(`| ③ 跨配置累计 | 参考缺实体（void）/ 参考不足或未受测（unknown + none） | ${summary.crossConfig.voidMismatch} / ${summary.crossConfig.unknownSeam} |`);
  lines.push(`| ③ 跨配置累计 | 局部零件全匹配 / 不全匹配 | ${summary.crossConfig.parts.allAddedExact} / ${summary.crossConfig.parts.notAllAddedExact} |`);
  lines.push(`| ③ 跨配置累计 | F4 入口级异常 | ${summary.crossConfig.anomalies} 条 |`);
  lines.push(`| origin 核对（F1 vs F2） | ${summary.origins.checked} 组成对检查 | 不一致 ${summary.origins.mismatched} 组 |`);
  lines.push(`| 样本（成功 / 全部） | — | ${summary.scored} / ${summary.samples} |`);
  lines.push('');
  lines.push('- ② 是**结构口径**的去重：同一候选在不同照片序列下仍是同一个局部改动，绝不拿照片序列当去重键；');
  lines.push('  ③ 只是把 7 个配置各算一次后相加，供配置间对照，**不是去重像素数、也不是全图召回**。');
  lines.push('- `void` 是**参考缺实体**（参考两侧都没实体 / 参考边界外），与「未知（参考不足）」不同；两者都不计算法错误；');
  lines.push('  「参考实体冲突」是已知反证的总数，「全匹配件仍冲突」只是它的一个子集（局部零件全匹配的那部分），两者不能互相代替。');
  lines.push('');
  lines.push('### 局部零件 × 缝标签交叉表（② 去重子集，同一批行）');
  lines.push('');
  lines.push('| 局部零件 | 一致 | 参考实体冲突 | 参考缺实体（void） | 未知 | 无观测 |');
  lines.push('|---|---:|---:|---:|---:|---:|');
  for (const [state, label] of [['allAddedExact', '全匹配'], ['notAllAddedExact', '不全匹配']]) {
    const row = summary.physicalSplits.cross[state];
    lines.push(`| ${label} | ${row.match} | ${row['mismatch-solid']} | ${row['mismatch-void']} | ${row.unknown} | ${row.none} |`);
  }
  lines.push('');
  lines.push(`- 分母：${summary.physicalSplits.total} 条物理可行 split（每候选一次）；交叉表的两行同属这一批行，`);
  lines.push('  「全匹配且缝一致」是它的真子集，不会把别的子集的 seam 计数挂到全匹配零件数下面。');
  lines.push(`- 「全匹配」行的「参考实体冲突」一栏 = \`physicalSplits.contradiction\` = ${summary.physicalSplits.contradiction}（全匹配件仍冲突）；`);
  lines.push(`  全部「参考实体冲突」共 ${summary.physicalSplits.classes['mismatch-solid']} 条，其中不全匹配的 ${summary.physicalSplits.classes['mismatch-solid'] - summary.physicalSplits.contradiction} 条不在 contradiction 子集里。`);
  lines.push('');
  lines.push('### 切片：原始（0 张）vs 推荐三张（各自单独统计，不跨配置去重）');
  lines.push('');
  lines.push('| 切片 | 配置数 | 观测行 | tp | fp | tn | fn | precision | recall | f1 | 排除 | 一致 | 参考实体冲突 | 其中全匹配件仍冲突 | 参考缺实体 | 未知 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const [label, key] of [['原始（0 张）', 'original'], ['推荐三张', TRACE_CONFIG]]) {
    const sl = summary.slices[key];
    const m = sl.metrics;
    lines.push(`| ${label} | ${sl.configs} | ${sl.rows} | ${m.tp} | ${m.fp} | ${m.tn} | ${m.fn} | `
      + `${fmt(m.precision)} | ${fmt(m.recall)} | ${fmt(m.f1)} | ${m.excluded} | `
      + `${sl.classes.match} | ${sl.classes['mismatch-solid']} | ${sl.contradiction} | `
      + `${sl.classes['mismatch-void']} | ${sl.classes.unknown + sl.classes.none} |`);
  }
  lines.push('');
  lines.push('- 切片的 tp/fp/tn/fn 是**该切片内各配置各自统计后再相加**；同一缝会在不同配置里被再次计数，');
  lines.push('  因此不能当作「去重后的像素数」或全图召回率，也不能与 ② 的结构口径直接相减。');
  lines.push('- precision / recall / f1 **只统计可判定窗口**：缺窗口 / 参考不可见 / 检测器说不清等一律进「排除」，');
  lines.push('  不进召回分母，也不被当成真阴性；分母为 0 时写「不适用」，不硬编码比例。');
  lines.push('');
  lines.push(`- 选中候选的类别计数（${summary.configurations} 组配置，按该候选自己的缝标签类）：一致 ${summary.selectedVerdicts.match}，`
    + `参考实体冲突 ${summary.selectedVerdicts.contradiction}，参考缺实体（void）${summary.selectedVerdicts.void}，`
    + `未知 ${summary.selectedVerdicts.unknown}，无观测 ${summary.selectedVerdicts.none}。`);
  lines.push('  这一行是选中候选自己的类别，未按局部零件是否全匹配再拆；`physicalSplits.contradiction` 才是「全匹配件仍冲突」子集。');
  lines.push('');
  for (const s of samples) {
    lines.push(`## 样本 \`${s.id}\``);
    lines.push('');
    if (s.ok !== true) {
      lines.push(`- **失败**：${s.error}`);
      lines.push('');
      continue;
    }
    lines.push(`- 真值性质：${sourceText(s.source)}`);
    if (s.source?.note) lines.push(`- 说明：${s.source.note}`);
    lines.push(`- F1 origin（compareLocalParts）：\`[${s.parts.origin.join(', ')}]\`；`
      + `F2 origin（createSeamReference）：\`[${s.reference.origin.join(', ')}]\`；`
      + `labelUnit=\`${escapeCell(String(s.reference.labelUnitKind))}\`（F2 注入的参考标注函数，逐单位标签见各行 units）；`
      + `逐轴一致：${yesNo(sameOrigin(s.parts.origin, s.reference.origin))}`);
    lines.push(`- ① 全体候选（F1 每样本一次，与配置无关）：${s.allCandidates.candidates} 条；`
      + `局部零件全匹配 ${s.allCandidates.allAddedExact} / 不全匹配 ${s.allCandidates.notAllAddedExact}；`
      + `净增 >0 ${s.allCandidates.netPositive}、=0 ${s.allCandidates.netZero}、<0 ${s.allCandidates.netNegative}。`
      + (s.parts.extraRowIds.length ? `（另 ${s.parts.extraRowIds.length} 行 F1 不对应任何重放候选，已如实记录）` : ''));
    lines.push(`- ② 物理可行 split（按样本 + 候选去重，取 ${s.physicalSplits.basis} 的缝标签）：${s.physicalSplits.count} 条；`
      + `局部全匹配 ${s.physicalSplits.parts.allAddedExact} / 不全匹配 ${s.physicalSplits.parts.notAllAddedExact}；`
      + `净增 >0 ${s.physicalSplits.parts.netPositive}；`
      + `缝一致 ${s.physicalSplits.classes.match}、参考实体冲突 ${s.physicalSplits.classes['mismatch-solid']}（其中全匹配件仍冲突 ${s.physicalSplits.contradiction}）、`
      + `参考缺实体 ${s.physicalSplits.classes['mismatch-void']}、未知 ${s.physicalSplits.classes.unknown}、`
      + `无观测 ${s.physicalSplits.classes.none}。`);
    lines.push(`- ③ 跨配置累计（${CONFIG_KEYS.length} 个配置各算一次，仅作单列记录）：${s.crossConfig.rows} 行；`
      + `缝 match ${s.crossConfig.seam.match} / mismatch ${s.crossConfig.seam.mismatch} / `
      + `unknown ${s.crossConfig.seam.unknown} / none ${s.crossConfig.seam.none}；`
      + `参考实体冲突 ${s.crossConfig.classes['mismatch-solid']}（其中全匹配件仍冲突 ${s.crossConfig.contradiction}）、`
      + `参考缺实体 ${s.crossConfig.voidMismatch}、未知 ${s.crossConfig.unknownSeam}；`
      + `局部全匹配 ${s.crossConfig.parts.allAddedExact} / 不全匹配 ${s.crossConfig.parts.notAllAddedExact}。`);
    const anomalyCount = s.configurations.reduce((n, c) => n + c.localSummary.anomalies.length, 0);
    lines.push(`- F4 入口级异常（缺 inspection / 非法分组或单位）：${anomalyCount} 条`
      + (anomalyCount ? `（${s.configurations.flatMap((c) => c.localSummary.anomalies.map((a) => `\`${c.key}/${a.id}:${a.anomaly}\``)).join(', ')}）` : '')
      + '；异常折成 unknown，绝不当「没变化所以通过」。');
    lines.push('');

    // 推荐 3 张：覆盖 ∩ 目标 的候选集合、被拒者、通过者与最终选中者。
    const trace = s.configurations.find((c) => c.key === TRACE_CONFIG) ?? null;
    lines.push(`### ${TRACE_CONFIG}：覆盖 ∩ 目标 的候选集合`);
    lines.push('');
    if (!trace) {
      lines.push('- 本样本没有该配置（缺配置，不推断）。');
      lines.push('');
    } else {
      const targets = trace.rows.filter((r) => r.covered && r.target);
      lines.push(`- 分母（覆盖 ∩ 目标）：${targets.length} 条；全部候选 ${trace.rows.length} 条。`);
      lines.push('');
      lines.push('| 候选 | 旧B3 eligible | E 新放行 | E 最终选中 | 局部零件全匹配 | 净增 | 缝 changeStatus | 单位标签 | 判定 |');
      lines.push('|---|---|---|---|---|---:|---|---|---|');
      for (const r of targets) {
        const sel = trace.selectedId === r.id;
        lines.push(`| \`${escapeCell(r.id)}\` | ${yesNo(r.eligible)} | ${yesNo(r.reviewEligible)} | ${sel ? '**是**' : '否'} | `
          + `${yesNo(r.parts?.allAddedExact)} | ${r.parts?.netMatches ?? '—'} | `
          + `${r.seams ? r.seams.changeStatus : '（未受测）'} | ${unitLabelsText(r)} | `
          + `${r.seams ? CLASS_TEXT[classOfRow(r)] : '未受测'} |`);
      }
      lines.push('');
      const admitted = targets.filter((r) => r.reviewEligible);
      const rejected = targets.filter((r) => !r.eligible && !r.reviewEligible);
      const selectedInTargets = targets.filter((r) => trace.selectedId === r.id);
      lines.push(`- 被拒者（旧 B3 与 E 初筛都未通过）：${rejected.length} 条`
        + (rejected.length ? `（${rejected.map((r) => `\`${r.id}\``).join(', ')}）` : '') + '。');
      lines.push(`- E 初筛通过者：${admitted.length} 条`
        + (admitted.length ? `（${admitted.map((r) => `\`${r.id}\``).join(', ')}）` : '') + '；'
        + `其中最终选中：${selectedInTargets.length} 条`
        + (selectedInTargets.length ? `（${selectedInTargets.map((r) => `\`${r.id}\``).join(', ')}）` : '') + '。');
      const selRow = trace.selectedId === null ? null : trace.rows.find((r) => r.id === trace.selectedId);
      lines.push(`- 本配置最终选中者：${trace.selectedId === null ? '弃权（保持生产）' : `\`${escapeCell(trace.selectedId)}\``}`
        + (selRow ? `，在覆盖 ∩ 目标 内：${yesNo(selRow.covered && selRow.target)}` : ''));
      lines.push(`- 旧 B3 选择者：${trace.originalSelectedId === null ? '弃权（保持生产）' : `\`${escapeCell(trace.originalSelectedId)}\``}`
        + '（原选择原样保留，本工具不改写）。');
      lines.push(`- E 初筛召回（覆盖 ∩ 目标 中通过初筛的占比）：${ratioText(admitted.length, targets.length)}；`
        + `最终选中召回：${ratioText(selectedInTargets.length, targets.length)}。`);
      lines.push('');
    }

    // 七配置：物理可行 split 的局部零件与缝标签（跨配置累计，每配置一行）。
    lines.push('### 七种配置（跨配置累计）：物理可行 split 的局部零件与缝标签');
    lines.push('');
    lines.push('| 配置 | 物理可行split | 局部全匹配 | 净增>0 | 缝 match | mismatch | unknown | none | 参考实体冲突 | 其中全匹配件仍冲突 | 参考缺实体 | 未知 | 异常 | precision | recall | f1 |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
    for (const c of s.configurations) {
      const sum = c.localSummary;
      lines.push(`| \`${c.key}\` | ${sum.physicalSplits} | ${sum.parts.allAddedExact} | ${sum.parts.netPositive} | `
        + `${sum.seam.match} | ${sum.seam.mismatch} | ${sum.seam.unknown} | ${sum.seam.none} | `
        + `${sum.classes['mismatch-solid']} | ${sum.contradiction} | ${sum.classes['mismatch-void']} | ${sum.unknownSeam} | ${sum.anomalies.length} | `
        + `${fmt(c.seamMetrics?.precision)} | ${fmt(c.seamMetrics?.recall)} | ${fmt(c.seamMetrics?.f1)} |`);
    }
    lines.push('');
    lines.push('- 本表是**跨配置累计**：每行只统计该配置自己的观测，同一候选会在多行里重复出现。');
    const myCross = s.physicalSplits.cross;
    lines.push(`- 交叉表（② ${s.physicalSplits.count} 条去重子集，两行同属这一批行，不是不同子集的拼合）：`);
    lines.push('');
    lines.push('| 局部零件 | 一致 | 参考实体冲突 | 参考缺实体（void） | 未知 | 无观测 |');
    lines.push('|---|---:|---:|---:|---:|---:|');
    for (const [state, label] of [['allAddedExact', '全匹配'], ['notAllAddedExact', '不全匹配']]) {
      const row = myCross.cross[state];
      lines.push(`| ${label} | ${row.match} | ${row['mismatch-solid']} | ${row['mismatch-void']} | ${row.unknown} | ${row.none} |`);
    }
    lines.push('');
    lines.push(`- 交叉表里「全匹配」行的「参考实体冲突」= ${myCross.cross.allAddedExact['mismatch-solid']}，它正是 \`contradiction\`（全匹配件仍冲突）；`);
    lines.push(`  全部「参考实体冲突」= ${myCross.cross.allAddedExact['mismatch-solid'] + myCross.cross.notAllAddedExact['mismatch-solid']}，两者不能互相代替。`);
    lines.push('- `void` 是**参考缺实体**（参考两侧都没实体 / 参考边界外），与「未知（参考不足 / 本次没受测）」不同；');
    lines.push('  两者都不折算成算法错误。');
    if (myCross.ids.contradiction.length) {
      lines.push(`- 全匹配件仍冲突的候选：${myCross.ids.contradiction.map((x) => `\`${x}\``).join(', ')}。`);
    }
    if (myCross.ids.voidMismatch.length) {
      lines.push(`- 仅参考缺实体（void）的候选：${myCross.ids.voidMismatch.map((x) => `\`${x}\``).join(', ')}。`);
    }
    if (myCross.ids.unknown.length) {
      lines.push(`- 参考未判定候选：${myCross.ids.unknown.map((x) => `\`${x}\``).join(', ')}。`);
    }
    lines.push('');

    // 选中候选的局部正确性。
    lines.push('### 选中候选的局部正确性（逐配置）');
    lines.push('');
    lines.push('| 配置 | 选中者 | 零件全匹配 | 净增 | 缝 changeStatus | 局部判定 |');
    lines.push('|---|---|---|---:|---|---|');
    for (const c of s.configurations) {
      const row = c.selectedId === null ? null : c.rows.find((r) => r.id === c.selectedId);
      lines.push(`| \`${c.key}\` | ${c.selectedId === null ? '弃权' : `\`${escapeCell(c.selectedId)}\``} | `
        + `${row ? yesNo(row.parts?.allAddedExact) : '—'} | ${row ? (row.parts?.netMatches ?? '—') : '—'} | `
        + `${row?.seams ? row.seams.changeStatus : (row ? '（未受测）' : '—')} | ${CLASS_TEXT[c.localSummary.selected.seamClass]} |`);
    }
    lines.push('');
    lines.push('- 选中者只做「事后是否正确」的记录：局部不一致不回溯改选择，也不把弃权当错误。');
    lines.push('');
  }

  // 21 组（每样本 7 组）跨配置累计的缝观测指标。
  lines.push(`## 21 组（每样本 ${CONFIG_KEYS.length} 组）跨配置缝观测指标`);
  lines.push('');
  lines.push('| 样本 | 配置 | 物理可行split | 观测行 | tp | fp | tn | fn | precision | recall | f1 | 排除 | 参考实体冲突 | 其中全匹配件仍冲突 | 参考缺实体 | 未知 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const row of summary.perConfig) {
    const m = row.metrics;
    lines.push(`| \`${escapeCell(row.sample)}\` | \`${row.key}\` | ${row.physicalSplits} | ${row.inspected} | `
      + `${m ? m.tp : '—'} | ${m ? m.fp : '—'} | ${m ? m.tn : '—'} | ${m ? m.fn : '—'} | `
      + `${m ? fmt(m.precision) : '—'} | ${m ? fmt(m.recall) : '—'} | ${m ? fmt(m.f1) : '—'} | `
      + `${m ? m.excluded : '—'} | ${row.classes['mismatch-solid']} | ${row.contradiction} | `
      + `${row.classes['mismatch-void']} | ${row.unknownSeam} |`);
  }
  const sliceRow = (label, sl) => {
    const m = sl.metrics;
    return `| **${label}**（${sl.configs} 个配置） | — | ${sl.physicalSplits} | ${sl.rows} | ${m.tp} | ${m.fp} | `
      + `${m.tn} | ${m.fn} | ${fmt(m.precision)} | ${fmt(m.recall)} | ${fmt(m.f1)} | ${m.excluded} | `
      + `${sl.classes['mismatch-solid']} | ${sl.contradiction} | ${sl.classes['mismatch-void']} | ${sl.unknownSeam} |`;
  };
  lines.push(sliceRow('原始（0 张）小计', summary.slices.original));
  lines.push(sliceRow('推荐三张小计', summary.slices[TRACE_CONFIG]));
  lines.push('');
  lines.push(`- 本表 21 = ${summary.modelCount} 个样本 × ${CONFIG_KEYS.length} 组；每行是该配置自己的一次统计（物理可行 split 在该配置的网格上观测），`
    + '小计行只是把它对应配置的行相加，**不是去重像素数、也不是全图召回**：同一条缝会在不同配置的网格上再次被计数。');
  lines.push('- precision / recall / f1 **只含可判定窗口**：F4 排除的观测（缺窗口 / 参考不可见 / 检测器说不清等）不进召回分母，也不折算成 tn。');
  lines.push('- `参考实体冲突` 是全部 mismatch-solid；`其中全匹配件仍冲突` 只是它的子集（局部零件全匹配的那部分），两者不能互相代替。');
  lines.push('- `参考缺实体`（void：参考两侧都没实体 / 边界外）与 `未知`（参考不足 / 本次没受测）不同，不计算法错误。');
  lines.push('- ② 的去重结构口径见前面的交叉表（按样本 + 候选计，与照片序列无关）；两表分母不同，不可相加或相减。');
  lines.push('');

  lines.push('## 失败样本');
  lines.push('');
  if (!(summary.failed ?? []).length) lines.push('- 无。');
  else for (const id of summary.failed) lines.push(`- \`${id}\`：${samples.find((s) => s.id === id)?.error ?? '—'}`);
  lines.push('');

  lines.push('## 离线口径与局限（合成控制 vs 灯笼重建参考，分开写）');
  lines.push('');
  // Markdown 统一用当前工具的口径措辞（旧报告自带的 limits 可能仍是旧措辞，不回写也不照抄）。
  for (const note of F_LIMITS) lines.push(`- ${note}`);
  if (Array.isArray(report.limits) && report.limits.some((x) => !F_LIMITS.includes(x))) {
    lines.push('- 注：该 JSON 自带的 limits 与当前措辞不同（可能是旧版工具生成），机器读取以 JSON 为准，本文按当前口径渲染。');
  }
  lines.push('');
  const byKind = new Map();
  for (const s of okSamples) {
    const kind = s.source?.truthKind ?? 'unknown';
    if (!byKind.has(kind)) byKind.set(kind, []);
    byKind.get(kind).push(s.id);
  }
  for (const [kind, ids] of byKind) {
    const label = TRUTH_KIND_LABEL[kind] ?? kind;
    lines.push(`- \`${label}\`：${ids.map((x) => `\`${x}\``).join(' / ')}。`
      + (kind === 'declared-truth'
        ? '合成控制：真值即照片生成源，局部零件一致属于构造上偏有利的结果，只作同口径对照。'
        : kind === 'reconstructed-reference'
          ? '重建参考：参考不是独立采样的真值，局部不一致可能是参考误差，不能直接判为算法错误。'
          : '参考性质未知：只作同口径记录，不做方向性结论。'));
  }
  lines.push('- 全局涨分（零件F1 / 连接F1）与本报告的局部标签口径不同：**不把全局涨分等同于真值正确**，也不把未知当作错。');
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/** 终端摘要（简短，明细在 JSON / Markdown）。 */
export function formatStdoutSummary(report) {
  assertReport(report);
  const summary = report.summary ?? summarizeLocalTruth(report);
  const lines = [];
  lines.push(`Phase 18-F3 F 标签诊断：${(report.models ?? []).join(' / ')}`);
  lines.push(`- 样本 ${summary.scored} / ${summary.samples}`
    + ((summary.failed ?? []).length ? `；失败：${summary.failed.join('、')}` : '')
    + `；配置 ${summary.configurations} 组`);
  lines.push(`- ① 全体候选 ${summary.candidates.total} 条：局部全匹配 ${summary.candidates.parts.allAddedExact}，`
    + `净增>0 ${summary.candidates.parts.netPositive}`);
  lines.push(`- ② 物理可行 split 去重 ${summary.physicalSplits.total} 条：局部全匹配 ${summary.physicalSplits.parts.allAddedExact}，`
    + `净增>0 ${summary.physicalSplits.parts.netPositive}`);
  lines.push(`  缝 一致 ${summary.physicalSplits.classes.match}；参考实体冲突 ${summary.physicalSplits.classes['mismatch-solid']}`
    + `（其中全匹配件仍冲突 ${summary.physicalSplits.contradiction}）；参考缺实体 ${summary.physicalSplits.classes['mismatch-void']}；`
    + `未知 ${summary.physicalSplits.classes.unknown + summary.physicalSplits.classes.none}`);
  lines.push(`- ③ 跨配置累计 ${summary.crossConfig.rows} 行（各配置各算，不是去重像素数）：`
    + `参考实体冲突 ${summary.crossConfig.classes['mismatch-solid']}（其中全匹配件仍冲突 ${summary.crossConfig.contradiction}），`
    + `参考缺实体 ${summary.crossConfig.voidMismatch}，未知 ${summary.crossConfig.unknownSeam}`);
  const so = summary.slices.original;
  const sr = summary.slices[TRACE_CONFIG];
  lines.push(`- 切片：原始(0张) tp/fp ${so.metrics.tp}/${so.metrics.fp}，排除 ${so.metrics.excluded}，`
    + `参考实体冲突 ${so.classes['mismatch-solid']}（其中全匹配件仍冲突 ${so.contradiction}）；`
    + `推荐三张 tp/fp ${sr.metrics.tp}/${sr.metrics.fp}，排除 ${sr.metrics.excluded}，`
    + `参考实体冲突 ${sr.classes['mismatch-solid']}（其中全匹配件仍冲突 ${sr.contradiction}）`);
  lines.push('- precision/recall/f1 只含可判定窗口；排除项不进召回分母，也不折算成真阴性');
  lines.push(`- origin 核对 ${summary.origins.checked} 组，不一致 ${summary.origins.mismatched}`);
  return `${lines.join('\n')}\n`;
}

/** 只写显式指定的 json / md（必要时创建父目录），不碰其它文件。 */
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
    fs.writeFileSync(target, formatLocalTruthMarkdown(report), 'utf8');
    written.push(target);
  }
  return written;
}

const commandOf = (args) => {
  const parts = ['node', 'tools/eval-local-truth.mjs', '--suite'];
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
      if (!args.suite) throw new Error('缺少 --suite：本工具只支持七配置 + F 标签诊断模式（见 --help）');
      const report = await runLocalTruthEval({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-local-truth: ${String(err?.message ?? err)}`);
    process.exitCode = 2;
  }
}
