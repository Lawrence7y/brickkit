#!/usr/bin/env node
/**
 * @fileoverview Phase 18-C4 离线「补拍实验」CLI：把多视角补拍当成 A/B 实验离线跑一遍，
 * 看**多出来的照片**能不能让砖缝选择器（B3）选中更好的物理可行候选，并把几何覆盖的
 * 「事前预测」与「事后实测」并排摊开，输出可机读 JSON 与中文 Markdown。
 *
 * ## 它回答什么问题
 *
 * 对每个样本：用**原照片**诊断一次、重放一次，冻结网格 / 基线 / 候选；然后
 * 机位规划（C2，纯几何、不看真值）→ 隔离渲染（C3，用参考模型当完整模拟场景、真值只在这里
 * 出现）→ 七种配置各自调用同一个 B3 `selectBySeams` → 全部选完后统一 `scoreReplay` 一次。
 *
 * 七种配置 = 原视角（0 张）+ 固定对照 1/2/3 张 + 推荐机位 1/2/3 张。推荐与固定用**完全相同**
 * 的 640 方图后端、按去重机位**一次**渲染。配置之间只差「往网格里追加哪些新视角」。
 *
 * ## 三条诚实性铁律
 *
 * · **选择只拿照片像素与几何**：`selectBySeams` 只收到 `replay` / `catalog` / 追加了图片的网格
 *   与注入的 B1/B2 像素函数；真值、标签、历史评分一律不进入选择。真值只在「隔离渲染」（当模拟
 *   场景）和「最终统一评分」两处出现。
 * · **不改判据**：七种配置调用同一个 `selectBySeams`，本工具不重新排序、不改阈值；选中后仍按
 *   B4 的口径校验 `rows` 一一对应、选中者 eligible + `physical.valid`，并对实际结果做双审计。
 * · **缺输入 / 对齐异常必须失败**：Visual Hull 缺失或降级、重放不符接口、规划张数不符、渲染
 *   机位对不上、配置视角合计超过 B1 的 8 视角上限、评分或缺真值、覆盖回包非法、双指标提升的
 *   split 候选不在覆盖行内——任一出现都记该样本失败并让退出码非 0。**没有增益**相反是正常输出。
 *
 * ## 模块边界（运行时动态 import + 测试注入）
 *
 * C1/C2/C3 由其它任务并行实现，本 CLI 只在**函数内**动态 `import`：
 * `./retake-visibility.mjs`（`predictRetakeVisibility` / `makeRetakeCamera`）、
 * `./retake-planner.mjs`（`retakePoses` / `planRetakes` / `coverageFor`）、
 * `./retake-render.mjs`（`renderRetakeViews`）。B1/B2/B3 从 `./eval-seam-selection.mjs` 复用。
 * C 模块缺席时报 `MODULE_MISSING`（退出码 2），绝不静默当成「弃权 / 无增益」。
 *
 * ## 用法
 *
 *   node tools/eval-retakes.mjs --suite --json out/phase18c/report.json --md out/phase18c/report.md
 *   node tools/eval-retakes.mjs --suite --models lantern,cottage --json out/phase18c/report.json
 *   node tools/eval-retakes.mjs --help
 *
 * 只写 `--json` / `--md` 指定的文件（必要时创建父目录），不碰其它文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ROOT, METRIC_KEYS, SUITE_MODELS, parseCliArgs, selectSpecs, diagnoseSample,
  loadSuiteCatalog, validateVisualHull, validateReplay, validateScore,
  assertBaselineUnchanged, partSignature, stripHeavy, assertNoHeavy, readJSON,
} from './eval-candidate-reachability.mjs';
import {
  loadSeamModules, validateSeamSelection, auditModel,
  assertCandidateAlignsWithBaseline, reasonCounts,
} from './eval-seam-selection.mjs';

export const REPORT_SCHEMA = 'brickkit-phase18-retakes-eval/1';

/** 补拍预算：推荐与固定都各取 1..3 张，七种配置由此展开。 */
export const BUDGET = 3;
/** 补拍与固定对照共用的方图后端边长。 */
export const RENDER_SIZE = 640;
/** B1 单次诊断的视角上限（`seam-visibility.mjs` 的 `MAX_VIEWS`）。 */
export const MAX_B1_VIEWS = 8;

/** 七种配置的稳定顺序：原视角 → 固定 1/2/3 → 推荐 1/2/3。 */
export const CONFIG_KEYS = Object.freeze([
  'original', 'fixed-1', 'fixed-2', 'fixed-3', 'recommended-1', 'recommended-2', 'recommended-3',
]);

/** 必须同时就位的三个 Phase 18-C 模块（文件名 → 导出函数名）。 */
export const RETAKE_MODULES = Object.freeze([
  Object.freeze({ file: 'retake-visibility.mjs', exports: Object.freeze(['predictRetakeVisibility', 'makeRetakeCamera']) }),
  Object.freeze({ file: 'retake-planner.mjs', exports: Object.freeze(['retakePoses', 'planRetakes', 'coverageFor']) }),
  Object.freeze({ file: 'retake-render.mjs', exports: Object.freeze(['renderRetakeViews']) }),
]);

/**
 * 离线口径声明（JSON 与 Markdown 同源）。这里明确写下**不能声称**的事：补拍是模拟，
 * 几何覆盖不等于像素支持，弃权与无增益都不是失败。
 */
export const OFFLINE_LIMITS = Object.freeze([
  '补拍照片由参考模型在新机位无头渲染得到，是**模拟拍照**，不是真实补拍；三组样本都不能据此外推实拍增益。',
  '灯笼的参考是 v10 重建模型（不是独立采样的真值），其补拍渲染只能做模拟；小屋 / 机甲为合成控制图，真值即生成源。',
  '候选池与基线来自原始照片的一次诊断 + 一次重放，全程不迭代、不调参；补拍只影响「多看到哪些视角的像素」，不扩大候选池。',
  '几何覆盖只表示 B1 判定的可测性（两个不同机位、非共线），**不代表像素支持**；是否采纳仍由 B3 的窄缝像素判据决定。',
  '弃权（selectedId = null）或四指标无提升都是合法输出；本工具绝不把未跑 / 降级说成无增益，也不把离线上限说成自动提分。',
  '机位规划不使用真值、标签或历史分数；真值只用于渲染模拟照片与最终统一评分，不进入任何选择。',
]);

export const USAGE = `Phase 18-C 离线补拍实验 CLI

用法：
  node tools/eval-retakes.mjs --suite [--models <ids>] [--json <path>] [--md <path>] [--pretty]
  node tools/eval-retakes.mjs --help

参数：
  --suite            必选。跑离线补拍套件（唯一模式）。
  --models <ids>     可选。逗号分隔的子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
                     省略 = 全部三个样本；显式空集（如 --models ""）会报错。
  --json <path>      可选。写机读报告（含逐配置覆盖与指标，不含模型、网格、像素）。
  --md <path>        可选。写中文 Markdown 汇总。
  --pretty           可选。JSON 缩进 2 空格（默认也是 2 空格）。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功规划、渲染、选择并评分（无提升也是 0）
  1  跑完但有样本输入无效 / 规划或渲染不符接口 / 判据或对齐异常 / 双审计或评分失败
  2  参数错误、Phase 18-B/C 模块缺失等运行失败

口径：
  - 每样本：诊断（无真值）→ 重放（冻结网格/基线/候选）→ 机位规划（无真值）→ 隔离渲染
    （真值当模拟场景）→ 七种配置各自 selectBySeams → 全部选完后统一 scoreReplay 一次。
  - 七种配置 = 原视角 + 固定 1/2/3 + 推荐 1/2/3；追加视角用 Object.create(grid) 保留非枚举
    投影函数、不写原网格，原有机位全保留，合计不超 B1 的 ${MAX_B1_VIEWS} 视角上限。
  - 只写 --json / --md 指定的文件，不覆盖无关文件。
`;

// ── 通用小工具 ───────────────────────────────────────────────────────────────

const round4 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 10000) / 10000 : null);
const fmt = (v, digits = 4) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? '—'
  : Number(v).toFixed(digits));
const escapeCell = (v) => String(v).replace(/\|/g, '\\|');
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const isXYZ = (v) => Array.isArray(v) && v.length === 3 && v.every(isFiniteNumber);

function resolvePath(p, rootDir = ROOT) {
  return path.isAbsolute(p) ? p : path.resolve(rootDir, p);
}

function readColorViews(grid) {
  const arr = Array.isArray(grid?.colorViews) ? grid.colorViews : [];
  return arr.filter((v) => v && typeof v.photoId === 'string' && v.photoId);
}

/** 合法像素窗口：两段端点 + 非零横跨向量。用于把「实测可测」与「不可用」区分开。 */
function frameLegal(frame) {
  if (!isPlainObject(frame)) return false;
  for (const point of [frame.p0, frame.p1, frame.cross]) {
    if (!Array.isArray(point) || point.length < 2 || !isFiniteNumber(point[0]) || !isFiniteNumber(point[1])) return false;
  }
  return Math.hypot(frame.cross[0], frame.cross[1]) > 1e-9;
}

/**
 * 一条观测是否算「几何可测」。B3（`seam-selection.mjs`）回包里的 `observations` 只保留
 * `photoId/dir/state/why/profile`，**不含 `frame`**；而 B1 的契约是「`state !== 'unusable'` ⇒ 必有
 * 合法 `frame`」。因此：有 `frame` 就真正校验窗口，省略 `frame` 时按 B1 契约用 `state` 判定，
 * 绝不把「B3 没回传 frame」误判成「实测全零」。这里只用几何状态，**不看** `profile`（像素支持）。
 */
function usableObservation(o) {
  if (!isPlainObject(o) || o.state === 'unusable') return false;
  if (Object.prototype.hasOwnProperty.call(o, 'frame')) return frameLegal(o.frame);
  return true;
}

const poseLabel = (p) => `${p.photoId} (az=${p.az}°, el=${p.el}°)`;

function metricsOf(m) {
  const out = {};
  for (const key of METRIC_KEYS) out[key] = isFiniteNumber(m?.[key]) ? m[key] : null;
  return out;
}

function deltaOf(a, b) {
  const out = {};
  let any = false;
  for (const key of METRIC_KEYS) {
    const x = a?.[key];
    const y = b?.[key];
    if (isFiniteNumber(x) && isFiniteNumber(y)) { out[key] = round4(y - x); any = true; } else out[key] = null;
  }
  return any ? out : null;
}

// ── 机位 / 规划 / 可见性 / 渲染回包校验 ────────────────────────────────────────

/** 校验 `retakePoses()`：非空、id 唯一、az/el 有限。返回副本。 */
export function validatePoses(poses, sampleId = 'sample') {
  const bad = (msg) => { throw new Error(`样本 ${sampleId} 的补拍机位无效：${msg}（拒绝缺输入或降级）`); };
  if (!Array.isArray(poses) || poses.length === 0) bad('retakePoses() 必须返回非空数组');
  const seen = new Set();
  const out = [];
  for (const [i, p] of poses.entries()) {
    if (!isPlainObject(p)) bad(`poses[${i}] 不是对象`);
    if (typeof p.photoId !== 'string' || !p.photoId) bad(`poses[${i}].photoId 不是非空字符串`);
    if (seen.has(p.photoId)) bad(`photoId 重复：${p.photoId}`);
    seen.add(p.photoId);
    if (!isFiniteNumber(p.az) || !isFiniteNumber(p.el)) bad(`poses[${i}]（${p.photoId}）的 az/el 不是有限数`);
    out.push({ photoId: p.photoId, az: p.az, el: p.el });
  }
  return out;
}

/** 校验 `planRetakes`：推荐与固定各恰好 budget 张、各自去重、都来自 posposes。 */
export function validatePlan(plan, poseIds, budget = BUDGET, sampleId = 'sample') {
  const bad = (msg) => { throw new Error(`样本 ${sampleId} 的补拍规划无效：${msg}`); };
  if (!isPlainObject(plan)) bad('planRetakes() 没有返回对象');
  const known = poseIds instanceof Set ? poseIds : new Set(poseIds);
  const out = {};
  for (const key of ['recommended', 'fixed']) {
    const list = plan[key];
    if (!Array.isArray(list)) bad(`${key} 不是数组`);
    if (list.length !== budget) bad(`${key} 应为 ${budget} 张（收到 ${list.length}）`);
    if (new Set(list).size !== list.length) bad(`${key} 含重复机位`);
    for (const id of list) {
      if (typeof id !== 'string' || !id) bad(`${key} 含非字符串机位 id`);
      if (!known.has(id)) bad(`${key} 的 ${id} 不在 retakePoses() 里`);
    }
    out[key] = [...list];
  }
  return out;
}

/** 校验 `predictRetakeVisibility`：views / candidates 形状、id 归属、visibleIn 归属。 */
export function validateVisibility(visibility, replay, sampleId = 'sample') {
  const bad = (msg) => { throw new Error(`样本 ${sampleId} 的补拍可见性预测无效：${msg}`); };
  if (!isPlainObject(visibility)) bad('predictRetakeVisibility() 没有返回对象');
  const { views, candidates } = visibility;
  if (!Array.isArray(views) || views.length === 0) bad('views 必须是非空数组');
  const viewIds = new Set();
  const dirById = new Map();
  for (const [i, v] of views.entries()) {
    if (!isPlainObject(v)) bad(`views[${i}] 不是对象`);
    if (typeof v.photoId !== 'string' || !v.photoId) bad(`views[${i}].photoId 不是非空字符串`);
    if (viewIds.has(v.photoId)) bad(`views 的 photoId 重复：${v.photoId}`);
    viewIds.add(v.photoId);
    if (!isXYZ(v.dir)) bad(`views[${i}]（${v.photoId}）.dir 不是三元数值向量`);
    if (typeof v.existing !== 'boolean') bad(`views[${i}]（${v.photoId}）.existing 不是布尔值`);
    dirById.set(v.photoId, [v.dir[0], v.dir[1], v.dir[2]]);
  }
  if (!Array.isArray(candidates)) bad('candidates 必须是数组');
  const candIds = new Set((Array.isArray(replay?.candidates) ? replay.candidates : []).map((c) => c.id));
  const seen = new Set();
  for (const [i, c] of candidates.entries()) {
    if (!isPlainObject(c)) bad(`candidates[${i}] 不是对象`);
    if (typeof c.id !== 'string' || !c.id) bad(`candidates[${i}].id 不是非空字符串`);
    if (!candIds.has(c.id)) bad(`candidates[${i}] 的 ${c.id} 不在重放候选里`);
    if (seen.has(c.id)) bad(`candidates 的 id 重复：${c.id}`);
    seen.add(c.id);
    if (!Array.isArray(c.groups)) bad(`candidates[${i}]（${c.id}）.groups 不是数组`);
    for (const [gi, g] of c.groups.entries()) {
      if (!isPlainObject(g)) bad(`candidates[${i}].groups[${gi}] 不是对象`);
      if (typeof g.key !== 'string' || !g.key) bad(`candidates[${i}].groups[${gi}].key 不是非空字符串`);
      if (!Array.isArray(g.visibleIn)) bad(`candidates[${i}].groups[${gi}].visibleIn 不是数组`);
      for (const id of g.visibleIn) {
        if (typeof id !== 'string' || !id) bad(`candidates[${i}].groups[${gi}].visibleIn 含非字符串`);
        if (!viewIds.has(id)) bad(`candidates[${i}].groups[${gi}].visibleIn 的 ${id} 不在 views 里`);
      }
    }
    if (!(c.hasGone === undefined || typeof c.hasGone === 'boolean')) bad(`candidates[${i}].hasGone 不是布尔值`);
  }
  return { views, candidates, viewIds, dirById };
}

/**
 * 校验 `renderRetakeViews` 回包：与请求机位一一对应、带 photoId 与 method，且像素形状合法；
 * 绝不能夹带参考模型的零件 / 位姿 / 标签。
 */
export function validateColorViews(colorViews, poses, sampleId = 'sample') {
  const bad = (msg) => { throw new Error(`样本 ${sampleId} 的补拍渲染无效：${msg}（拒绝伪造或缺像素）`); };
  if (!Array.isArray(colorViews)) bad('renderRetakeViews() 没有返回数组');
  if (colorViews.length !== poses.length) bad(`渲染 ${colorViews.length} 张，与请求的 ${poses.length} 张不符`);
  const want = new Map(poses.map((p) => [p.photoId, p]));
  const out = new Map();
  for (const [i, view] of colorViews.entries()) {
    if (!isPlainObject(view)) bad(`colorViews[${i}] 不是对象`);
    if (typeof view.photoId !== 'string' || !view.photoId) bad(`colorViews[${i}].photoId 不是非空字符串`);
    if (!want.has(view.photoId)) bad(`colorViews[${i}] 的 ${view.photoId} 不是请求的机位`);
    if (out.has(view.photoId)) bad(`colorViews 的 photoId 重复：${view.photoId}`);
    if (typeof view.method !== 'string' || !view.method) bad(`colorViews[${i}]（${view.photoId}）.method 不是非空字符串`);
    for (const key of ['model', 'parts', 'truth', 'labels']) {
      if (Object.prototype.hasOwnProperty.call(view, key)) bad(`colorViews[${i}]（${view.photoId}）夹带了 ${key}（不得把模型/标签带进选择）`);
    }
    const { w, h, mask, colorImg } = view;
    if (!Number.isInteger(w) || !Number.isInteger(h) || w < 8 || h < 8) bad(`colorViews[${i}]（${view.photoId}）的 w/h 非法`);
    if (!mask || mask.length !== w * h) bad(`colorViews[${i}]（${view.photoId}）的 mask 长度与 w*h 不符`);
    if (!colorImg || ![3 * w * h, 4 * w * h].includes(colorImg.length)) bad(`colorViews[${i}]（${view.photoId}）的 colorImg 不是 RGB/RGBA`);
    if (!isXYZ(view.cam?.dir)) bad(`colorViews[${i}]（${view.photoId}）.cam.dir 不是三元数值向量`);
    out.set(view.photoId, view);
  }
  return out;
}

/** 校验 `coverageFor` 回包：coveredIds 为字符串数组、covered/total 为非负整数且自洽。 */
export function validateCoverage(res, label = 'coverage') {
  const bad = (msg) => { throw new Error(`补拍覆盖统计无效（${label}）：${msg}`); };
  if (!isPlainObject(res)) bad('coverageFor() 没有返回对象');
  if (!Array.isArray(res.coveredIds) || res.coveredIds.some((x) => typeof x !== 'string' || !x)) bad('coveredIds 不是非空字符串数组');
  if (!Number.isSafeInteger(res.covered) || res.covered < 0) bad('covered 不是非负整数');
  if (!Number.isSafeInteger(res.total) || res.total < 0) bad('total 不是非负整数');
  if (res.covered !== res.coveredIds.length) bad(`covered=${res.covered} 与 coveredIds=${res.coveredIds.length} 不一致`);
  if (res.covered > res.total) bad(`covered=${res.covered} 超过 total=${res.total}`);
  return { covered: res.covered, total: res.total, coveredIds: [...res.coveredIds] };
}

// ── 动态加载 C 模块 ──────────────────────────────────────────────────────────

/**
 * 在**函数内**动态加载三个 Phase 18-C 模块。只把「文件不存在」归为缺模块（`MODULE_MISSING`）；
 * 文件存在但 import 内部出错或导出名不符，原样报错，绝不伪装成「模块没写」。
 */
export async function loadRetakeModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const loaded = {};
  const missing = [];
  for (const { file, exports: names } of RETAKE_MODULES) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) { missing.push(file); continue; }
    const mod = await import(pathToFileURL(target).href);
    for (const name of names) {
      if (typeof mod[name] !== 'function') throw new Error(`${file} 没有导出函数 ${name}（Phase 18-C 模块接口不符）`);
      loaded[name] = mod[name];
    }
  }
  if (missing.length) {
    const err = new Error(`缺少 Phase 18-C 模块 ${missing.join('、')}（目录 ${dir}）；`
      + '离线补拍实验需要 retake-visibility.mjs、retake-planner.mjs、retake-render.mjs 同时就位');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  return loaded;
}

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
    // 直接转交 B3 契约：selectBySeams({replay,catalog,grid,inspectCandidateSeams,measureSeamProfile})。
    selectBySeams: seam.selectBySeams,
    inspectCandidateSeams: seam.inspectCandidateSeams,
    measureSeamProfile: seam.measureSeamProfile,
    ...retake,
  };
}

// ── 追加视角：Object.create(grid)，保留非枚举投影函数、不写原网格 ──────────────

/**
 * 由原网格派生一个「多看了几张照片」的网格：`Object.create(grid)` 让 `get` / `idx` /
 * `inBounds` / `projectVoxelToView` 等（含不可枚举投影闭包）沿原型链原样复用，只把
 * `colorViews` 换成「原视角 + 追加视角」。**不写** `grid.colorViews`，原有机位全保留。
 */
export function extendGrid(grid, extraViews) {
  if (!isPlainObject(grid)) throw new Error('extendGrid 需要一个带 colorViews 的网格对象');
  if (!Array.isArray(extraViews) || extraViews.length === 0) return grid;
  const derived = Object.create(grid);
  Object.defineProperty(derived, 'colorViews', {
    value: [...readColorViews(grid), ...extraViews],
    writable: true,
    configurable: true,
    enumerable: false,
  });
  return derived;
}

/** 把可见性预测与渲染相机合并成「能查到方向」的视图表（渲染机位优先补齐 dir）。 */
function vecClose(a, b, eps = 1e-6) {
  return isXYZ(a) && isXYZ(b) && Math.abs(a[0] - b[0]) <= eps && Math.abs(a[1] - b[1]) <= eps && Math.abs(a[2] - b[2]) <= eps;
}

/** 从 B3 回包的逐条观测还原「实测视角方向」：B1 的 `dir` 取自 `view.cam.dir`，与渲染相机同源。 */
function viewsFromRows(rows, originalIds) {
  const map = new Map();
  for (const row of rows) {
    for (const g of Array.isArray(row.groups) ? row.groups : []) {
      for (const o of Array.isArray(g.observations) ? g.observations : []) {
        if (typeof o.photoId !== 'string' || !o.photoId || !isXYZ(o.dir)) continue;
        if (!map.has(o.photoId)) {
          map.set(o.photoId, { photoId: o.photoId, dir: [o.dir[0], o.dir[1], o.dir[2]], existing: originalIds.has(o.photoId) });
        }
      }
    }
  }
  return [...map.values()];
}

/** 排序后的字符串集合是否完全相同（0 张配置预测 / 实测一致性校验用）。 */
function sameIdSet(a, b) {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** 由 B3 的逐行观测构造「实测可见性」：new 组里 state 非 unusable 且窗口合法的观测才算实测可测。 */
function actualVisibilityFromRows(views, rows, ids) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  return {
    views,
    candidates: ids.map((id) => {
      const row = byId.get(id);
      const groups = (Array.isArray(row?.groups) ? row.groups : [])
        .filter((g) => g?.change === 'new')
        .map((g) => ({
          key: g.key,
          visibleIn: [...new Set((Array.isArray(g.observations) ? g.observations : [])
            .filter(usableObservation)
            .map((o) => o.photoId))],
        }));
      return { id, groups };
    }),
  };
}

function slimVisibilityCandidates(candidates) {
  return (Array.isArray(candidates) ? candidates : []).map((c) => ({
    id: String(c.id),
    hasGone: c.hasGone === true,
    groups: (Array.isArray(c.groups) ? c.groups : []).map((g) => ({
      key: String(g.key),
      visibleIn: [...new Set(Array.isArray(g.visibleIn) ? g.visibleIn : [])],
    })),
  }));
}

/** 统计一条配置下逐行观测的状态 / 剖面结论分布（计数完整、不截断）。 */
function tallyRows(rows, key) {
  const map = new Map();
  for (const row of rows) {
    for (const g of Array.isArray(row.groups) ? row.groups : []) {
      for (const o of Array.isArray(g.observations) ? g.observations : []) {
        let bucket;
        if (key === 'stateCounts') bucket = o.state;
        else bucket = o.profile === null || o.profile === undefined ? 'none' : o.profile.state;
        if (typeof bucket === 'string') map.set(bucket, (map.get(bucket) || 0) + 1);
      }
    }
  }
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// ── 报告组装 ─────────────────────────────────────────────────────────────────

function sourceOf(spec) {
  return {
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
  };
}

/** 七种配置的展开：原视角 + 固定 1/2/3 + 推荐 1/2/3。 */
export function buildConfigs(plan) {
  const configs = [{ key: 'original', kind: 'original', budget: 0, extraPhotoIds: [] }];
  for (const kind of ['fixed', 'recommended']) {
    for (let n = 1; n <= BUDGET; n++) {
      configs.push({ key: `${kind}-${n}`, kind, budget: n, extraPhotoIds: plan[kind].slice(0, n) });
    }
  }
  return configs;
}

/**
 * 跑单个样本：诊断 → 重放 → 规划 → 隔离渲染 → 七配置选择 → 统一评分 → 统计。
 * 任何接口 / 对齐 / 审计异常都向上抛，由调用者记成失败样本。
 */
async function evaluateSample({ spec, catalog, d, renderSize = RENDER_SIZE }) {
  const id = spec.id;

  // 1) 诊断：只读照片 + 声明尺寸，绝不读真值。
  const diagnosis = await d.diagnoseSample({ spec, catalog });
  const vh = diagnosis?.visualHull;
  const diagnosisMeta = validateVisualHull(vh, id);
  const model = vh.model;
  const grid = vh.grid;

  // 2) 一次性冻结基线 / 选中 / 候选，并核对重放没改写输入基线。
  const replay = d.replayCandidates({ model, catalog, grid });
  validateReplay(replay, id);
  assertBaselineUnchanged(model, replay.baseline, id);
  const originalViews = readColorViews(grid);
  if (replay.candidates.length && !originalViews.some((v) => v.colorImg)) {
    throw new Error(`样本 ${id} 的网格缺少彩色视角（grid.colorViews），砖缝像素测量无从进行（拒绝把缺输入当成弃权）`);
  }
  if (originalViews.length === 0) throw new Error(`样本 ${id} 没有原视角（grid.colorViews 为空），补拍实验无从谈起`);
  const baselineWarnings = auditModel({ model: replay.baseline, catalog }).warnings;

  // 3) 机位规划（纯几何、无真值）：预测可见性 → 预算求解。
  const poses = validatePoses(d.retakePoses(), id);
  const poseById = new Map(poses.map((p) => [p.photoId, p]));
  const visibility = d.predictRetakeVisibility({ replay, catalog, grid, poses, size: renderSize });
  const vis = validateVisibility(visibility, replay, id);
  const planRaw = d.planRetakes({ visibility, poses, budget: BUDGET });
  const plan = validatePlan(planRaw, new Set(poses.map((p) => p.photoId)), BUDGET, id);

  // 4) 隔离渲染：此处才读真值，把它当作完整模拟场景来拍补拍照片。
  const truth = d.readTruth(spec);
  if (!isPlainObject(truth) || !Array.isArray(truth.parts) || truth.parts.length === 0) {
    throw new Error(`样本 ${id} 的真值无效：${spec.truth}（用于模拟补拍渲染的真值模型缺失或为空）`);
  }
  const renderPoseIds = [...new Set([...plan.recommended, ...plan.fixed])];
  const renderPoses = renderPoseIds.map((pid) => poseById.get(pid));
  const colorViews = await d.renderRetakeViews({
    model: truth, catalog, dims: spec.dims, poses: renderPoses, size: renderSize, makeRetakeCamera: d.makeRetakeCamera,
  });
  const renderedById = validateColorViews(colorViews, renderPoses, id);

  // 覆盖统计：预测用 C1 的方向；实测用 B3 观测里的方向（B1 取自 view.cam.dir，与渲染相机同源）。
  const originalIds = new Set(originalViews.map((v) => v.photoId));
  const predictedViews = vis.views.map((v) => ({ photoId: v.photoId, dir: [v.dir[0], v.dir[1], v.dir[2]], existing: v.existing === true }));
  const coverOf = (visibilityLike, photoIds, label) => {
    // 目标子集为空时无需调用（0 个候选 → 0 覆盖），避免依赖 C2 对空表的处理。
    if (!Array.isArray(visibilityLike?.candidates) || visibilityLike.candidates.length === 0) {
      return validateCoverage({ coveredIds: [], covered: 0, total: 0 }, label);
    }
    return validateCoverage(d.coverageFor({ visibility: visibilityLike, photoIds: [...photoIds] }), label);
  };
  const splitIds = vis.candidates.map((c) => c.id);
  const predictedVis = { views: predictedViews, candidates: vis.candidates };

  // 5) 七种配置：只用几何 + 追加图片的网格调用同一个 selectBySeams，并做 B4 校验与双审计。
  const configs = buildConfigs(plan);
  const selections = [];
  for (const cfg of configs) {
    const extraViews = cfg.extraPhotoIds.map((pid) => {
      const view = renderedById.get(pid);
      if (!view) throw new Error(`样本 ${id} 配置 ${cfg.key} 缺少机位 ${pid} 的补拍渲染（渲染与规划未对齐）`);
      return view;
    });
    const total = originalViews.length + extraViews.length;
    if (total > MAX_B1_VIEWS) {
      throw new Error(`样本 ${id} 配置 ${cfg.key} 的视角合计 ${total} 超过 B1 的 ${MAX_B1_VIEWS} 视角上限（拒绝静默丢机位）`);
    }
    const selectionGrid = extendGrid(grid, extraViews);
    const selection = d.selectBySeams({
      replay, catalog, grid: selectionGrid,
      inspectCandidateSeams: d.inspectCandidateSeams,
      measureSeamProfile: d.measureSeamProfile,
    });
    validateSeamSelection(selection, replay, id);

    const picked = selection.selectedId === null ? null : replay.candidates.find((c) => c.id === selection.selectedId);
    if (replay.search.accepted === 1 && picked
      && partSignature(picked.model) !== partSignature(replay.selected)) {
      throw new Error(`样本 ${id} 在生产已接受单步改动时补拍配置 ${cfg.key} 改选了别的候选（选择判据异常）`);
    }
    if (picked) assertCandidateAlignsWithBaseline(replay.baseline, picked, id);
    const appliedModel = picked ? picked.model : replay.selected;
    const applied = auditModel({ model: appliedModel, catalog, baselineWarnings, sampleId: `${id}/${cfg.key}` });
    if (!applied.ok) {
      throw new Error(`样本 ${id} 配置 ${cfg.key}（${picked ? selection.selectedId : '维持 A'}）双审计未通过：${applied.reasons.join('; ')}`);
    }
    selections.push({ cfg, selection, picked, audit: applied, extraViews });
  }

  // 6) 所有选择完成后，统一评分一次（指标直接复用，不重算）。
  const score = d.scoreReplay({ replay, truth, catalog });
  validateScore(score, id);

  const scoredById = new Map(score.candidates.map((c) => [c.id, c]));
  const splitSet = new Set(splitIds);
  // 事后目标子集：物理可行、split、且 Part-only 与连接同时严格高于基线的候选。
  const targetIds = score.candidates
    .filter((c) => c.kind === 'split' && c.physical.valid === true
      && c.metrics.partOnly > score.baseline.partOnly && c.metrics.connection > score.baseline.connection)
    .map((c) => c.id);
  const targetSet = new Set(targetIds);
  for (const tid of targetIds) {
    if (!splitSet.has(tid)) {
      throw new Error(`样本 ${id} 的双指标提升 split 候选 ${tid} 不在可见性覆盖行内（对齐异常：预测漏行）`);
    }
  }
  const filterVis = (visibilityLike) => ({
    views: visibilityLike.views,
    candidates: visibilityLike.candidates.filter((c) => targetSet.has(c.id)),
  });

  const metricsOfSelection = (selection) => {
    if (selection.selectedId === null) return metricsOf(score.selected);
    const scored = scoredById.get(selection.selectedId);
    if (!scored) throw new Error(`样本 ${id} 评分的候选里找不到选中者 ${selection.selectedId}（对齐异常）`);
    return metricsOf(scored.metrics);
  };

  const referenceMetrics = metricsOfSelection(selections[0].selection);
  const configEntries = selections.map(({ cfg, selection, picked, audit, extraViews }) => {
    const metrics = metricsOfSelection(selection);
    const actualViews = viewsFromRows(selection.rows, originalIds);
    // 实测方向必须与渲染相机一致（补拍视图的 dir 由 B1 直接取自 view.cam.dir）。
    for (const view of actualViews) {
      const rendered = renderedById.get(view.photoId);
      if (rendered && !vecClose(view.dir, rendered.cam.dir)) {
        throw new Error(`样本 ${id} 配置 ${cfg.key} 的实测方向与渲染相机不一致：${view.photoId}`);
      }
    }
    const actualVis = actualVisibilityFromRows(actualViews, selection.rows, splitIds);
    const targetVis = filterVis(predictedVis);
    const targetActualVis = filterVis(actualVis);
    const extraIds = cfg.extraPhotoIds;
    const eligible = selection.rows.filter((r) => r.eligible === true).length;
    const rowsById = new Map(selection.rows.map((r) => [r.id, r]));
    const chosenRow = selection.selectedId === null ? null : rowsById.get(selection.selectedId);
    return {
      key: cfg.key,
      kind: cfg.kind,
      budget: cfg.budget,
      extraPoses: extraViews.map((v) => {
        const pose = poseById.get(v.photoId) ?? {};
        return { photoId: v.photoId, az: pose.az, el: pose.el };
      }),
      views: { original: originalViews.length, extra: extraViews.length, total: originalViews.length + extraViews.length },
      coverage: {
        predicted: coverOf(predictedVis, extraIds, `${id}/${cfg.key}/predicted`),
        actual: coverOf(actualVis, extraIds, `${id}/${cfg.key}/actual`),
      },
      targets: {
        ids: [...targetIds],
        predicted: coverOf(targetVis, extraIds, `${id}/${cfg.key}/target-predicted`),
        actual: coverOf(targetActualVis, extraIds, `${id}/${cfg.key}/target-actual`),
      },
      actual: { candidates: slimVisibilityCandidates(actualVis.candidates) },
      selection: {
        selectedId: selection.selectedId,
        abstained: selection.selectedId === null,
        eligible,
        metrics,
        delta: deltaOf(referenceMetrics, metrics),
        target: selection.selectedId === null ? null : {
          id: selection.selectedId,
          eligible: chosenRow?.eligible === true,
          reason: chosenRow?.reason ?? '',
          score: chosenRow?.score ?? null,
          physicalValid: picked?.physical?.valid === true,
          kind: picked?.kind ?? null,
        },
      },
      seam: {
        rows: selection.rows.length,
        eligible,
        rejectionReasons: reasonCounts(selection.rows),
        groups: selection.rows.reduce((acc, r) => acc + (Array.isArray(r.groups) ? r.groups.length : 0), 0),
        observations: selection.rows.reduce((acc, r) => acc + (Array.isArray(r.groups)
          ? r.groups.reduce((n, g) => n + (Array.isArray(g.observations) ? g.observations.length : 0), 0) : 0), 0),
        stateCounts: tallyRows(selection.rows, 'stateCounts'),
        profileCounts: tallyRows(selection.rows, 'profileCounts'),
      },
      audit: {
        ok: audit.ok,
        errors: audit.errors,
        connectedComponents: audit.connectedComponents,
        newWarningCodes: audit.newWarningCodes,
        warnings: audit.warnings,
      },
    };
  });

  // 0 张（原视角）配置：预测与实测几何应当完全一致（都是 B1 对旧视角的几何）；
  // 不一致即 C1 预测与 B1 实测对齐异常，必须显式失败，不得当成「无增益」。
  const originalConfig = configEntries[0];
  if (!sameIdSet(originalConfig.coverage.predicted.coveredIds, originalConfig.coverage.actual.coveredIds)) {
    throw new Error(`样本 ${id} 的 0 张配置预测与实测几何覆盖不一致：`
      + `预测 [${originalConfig.coverage.predicted.coveredIds.join(',')}] / `
      + `实测 [${originalConfig.coverage.actual.coveredIds.join(',')}]（B1 旧视角与 C1 预测对齐异常）`);
  }

  const retakeViewReport = renderPoses.map((p) => {
    const view = renderedById.get(p.photoId);
    return { photoId: p.photoId, az: p.az, el: p.el, method: view.method, dir: [...view.cam.dir] };
  });

  const candidates = score.candidates.map((c) => ({
    id: c.id,
    kind: c.kind,
    split: c.kind === 'split',
    physical: { valid: c.physical.valid, reasons: [...c.physical.reasons] },
    metrics: metricsOf(c.metrics),
    improved: c.improved,
    validImproved: c.validImproved,
    target: targetSet.has(c.id),
    inCoverage: splitSet.has(c.id),
  }));

  return {
    id,
    ok: true,
    source: sourceOf(spec),
    diagnosis: diagnosisMeta,
    search: stripHeavy(replay.search),
    poses: {
      total: poses.length,
      az: [...new Set(poses.map((p) => p.az))].sort((a, b) => a - b),
      el: [...new Set(poses.map((p) => p.el))].sort((a, b) => a - b),
    },
    plan: {
      budget: BUDGET,
      recommended: plan.recommended.map((pid) => ({ ...poseById.get(pid) })),
      fixed: plan.fixed.map((pid) => ({ ...poseById.get(pid) })),
    },
    render: {
      size: renderSize,
      backend: 'retake-render.renderRetakeViews',
      deduped: true,
      poses: renderPoses.map((p) => ({ photoId: p.photoId, az: p.az, el: p.el })),
      methods: [...new Set(retakeViewReport.map((v) => v.method))].sort(),
      views: retakeViewReport,
    },
    views: {
      original: originalViews.map((v) => ({ photoId: v.photoId, existing: true })),
      retake: retakeViewReport.map((v) => ({ photoId: v.photoId, dir: v.dir, existing: false })),
    },
    predicted: { candidates: slimVisibilityCandidates(vis.candidates) },
    production: { label: 'A（生产单步选择 replay.selected）', metrics: metricsOf(score.selected) },
    baseline: metricsOf(score.baseline),
    counts: { ...score.counts },
    targets: { ids: [...targetIds], count: targetIds.length, splitCandidates: splitIds },
    originalCoverage: configEntries[0].coverage,
    configurations: configEntries,
    candidates,
  };
}

const FAILED_SAMPLE = (spec, error) => ({ id: spec.id, ok: false, source: sourceOf(spec), error });

/**
 * 跑整套离线补拍套件。所有外部依赖都可注入（`deps`），便于在没有真实照片 / C 模块时做单元测试。
 *
 * 单样本失败记为 `samples[id].ok === false` 并计入 `summary.failed`，其余样本继续；
 * 参数 / 模块级失败直接抛出。
 *
 * @param {object} [opts]
 * @param {string[]|null} [opts.models=null] 只要这些模型 id
 * @param {object[]|null} [opts.specs=null] 直接给样本定义（测试用，优先于 models）
 * @param {object|null} [opts.catalog=null] 复用目录
 * @param {object|null} [opts.deps=null] 注入依赖（诊断/重放/评分/规划/可见性/渲染/覆盖/选择）
 * @param {number} [opts.renderSize=RENDER_SIZE] 方图后端边长
 * @param {() => string} [opts.now] 生成时间（测试可固定）
 * @param {string|null} [opts.command=null] 复现命令
 * @returns {Promise<object>} 报告
 */
export async function runRetakeSuite({
  models = null,
  specs = null,
  catalog = null,
  deps = null,
  renderSize = RENDER_SIZE,
  now = () => new Date().toISOString(),
  command = null,
} = {}) {
  const chosen = specs ?? selectSpecs(models);
  if (!Array.isArray(chosen) || chosen.length === 0) {
    throw new Error('样本集合为空集：没有任何模型可评估（--models 至少给一个已知 id）');
  }
  const cat = catalog ?? loadSuiteCatalog();
  const d = deps ?? await defaultDeps();
  for (const key of ['diagnoseSample', 'replayCandidates', 'scoreReplay', 'readTruth', 'selectBySeams',
    'inspectCandidateSeams', 'measureSeamProfile',
    'predictRetakeVisibility', 'makeRetakeCamera', 'retakePoses', 'planRetakes', 'coverageFor', 'renderRetakeViews']) {
    if (typeof d[key] !== 'function') throw new Error(`运行依赖缺少函数 ${key}`);
  }

  const startedAt = Date.now();
  const samples = {};
  const failed = [];
  for (const spec of chosen) {
    try {
      samples[spec.id] = await evaluateSample({ spec, catalog: cat, d, renderSize });
    } catch (err) {
      failed.push(spec.id);
      samples[spec.id] = FAILED_SAMPLE(spec, String(err?.message || err));
    }
  }

  const ok = Object.values(samples).filter((s) => s.ok === true);
  const configGain = (key) => ok.filter((s) => {
    const cfg = s.configurations.find((c) => c.key === key);
    return cfg && (cfg.selection.delta?.partOnly > 0 || cfg.selection.delta?.connection > 0);
  }).length;
  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: now(),
    elapsedMs: Date.now() - startedAt,
    command,
    models: chosen.map((s) => s.id),
    renderSize,
    configKeys: [...CONFIG_KEYS],
    offlineLimits: [...OFFLINE_LIMITS],
    summary: {
      samples: chosen.length,
      scored: ok.length,
      failed,
      configurations: CONFIG_KEYS.length,
      totalCandidates: ok.reduce((acc, s) => acc + (Number(s.counts?.total) || 0), 0),
      targets: ok.reduce((acc, s) => acc + (Number(s.targets?.count) || 0), 0),
      anyGain: ok.some((s) => s.configurations.some((c) => c.selection.delta?.partOnly > 0 || c.selection.delta?.connection > 0)),
      gainByConfig: Object.fromEntries(CONFIG_KEYS.map((key) => [key, configGain(key)])),
      abstainedAll: ok.filter((s) => s.configurations.every((c) => c.selection.abstained === true)).map((s) => s.id),
      noGain: ok.filter((s) => s.configurations.every((c) => !(c.selection.delta?.partOnly > 0)
        && !(c.selection.delta?.connection > 0))).map((s) => s.id),
    },
    samples,
  };
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── Markdown / stdout 渲染（纯函数，零 I/O）───────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report)) throw new Error('report 必须是 runRetakeSuite 的返回');
  if (!isPlainObject(report.samples) || Object.keys(report.samples).length === 0) {
    throw new Error('报告样本为空集：没有可渲染的模型结果');
  }
}

const metricCells = (m) => METRIC_KEYS.map((k) => fmt(m?.[k]));
const deltaCells = (d) => METRIC_KEYS.map((k) => {
  const v = d?.[k];
  if (!isFiniteNumber(v)) return '—';
  const signed = `${v > 0 ? '+' : ''}${v.toFixed(4)}`;
  return v > 0 ? `**${signed}**` : signed;
});

const NATURE_TEXT = {
  'real-photos': (src) => `真实照片；参考为重建模型（\`${src?.truthKind ?? '—'}\`），补拍渲染只能做**模拟**，不代表实拍增益。`,
  'synthetic-photos': () => '合成照片（由真值模型无头渲染的控制图）；真值即生成源，补拍渲染同为**合成**模拟，不代表实拍增益。',
};

/** 中文 Markdown 汇总：规划机位、事前预测与事后实测几何覆盖、四指标与相对 0 张增量、审计与拒因、局限。 */
export function formatRetakeMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const okSamples = samples.filter((s) => s.ok === true);
  const summary = report.summary || {};
  const lines = [];
  lines.push(`# Phase 18-C 离线补拍实验汇总（${report.models.map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  lines.push(`- 样本：${report.models.map((m) => `\`${m}\``).join(' / ')}；补拍方图后端 ${report.renderSize}×${report.renderSize}`);
  lines.push(`- 成功：${okSamples.length} / ${samples.length}`
    + ((summary.failed || []).length ? `；失败：${(summary.failed || []).map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push('');
  lines.push('> 口径：每个样本先用**原照片**诊断一次、重放一次冻结网格 / 基线 / 候选；机位规划与可见性预测');
  lines.push('> 不看真值；真值只在**隔离渲染**（当模拟场景拍补拍照片）与最后**统一评分**出现。七种配置调用同一个');
  lines.push('> `selectBySeams`，本工具不重排、不改判据。四指标直接复用 `scoreReplay`，增量相对**0 张（原视角）**配置。');
  lines.push('');
  lines.push('- 七种配置：`original`（0 张）+ `fixed-1/2/3`（固定对照）+ `recommended-1/2/3`（推荐机位）。');
  lines.push('- **几何覆盖只表示可测性，不代表像素支持**；是否采纳仍由砖缝像素判据决定。');
  lines.push('');

  lines.push('## 机位规划（推荐与固定）');
  lines.push('');
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`- \`${s.id}\`：**失败** — ${s.error}`); continue; }
    const plan = s.plan || {};
    lines.push(`- \`${s.id}\`：预算 ${plan.budget}；固定对照 ${(plan.fixed || []).map((p) => `\`${poseLabel(p)}\``).join('、')}；`
      + `推荐机位 ${(plan.recommended || []).map((p) => `\`${poseLabel(p)}\``).join('、')}`);
    lines.push(`  - 去重渲染机位 ${(s.render?.poses || []).length} 张，后端方法 \`${(s.render?.methods || []).join('、') || '—'}\`。`);
  }
  lines.push('');

  lines.push('## 逐配置：几何覆盖与四指标');
  lines.push('');
  lines.push('| 样本 | 配置 | 追加机位(az/el) | 视角(原+新) | 预测覆盖 | 实测覆盖 | 目标预测 | 目标实测 | 可选 | 选中 | Part-only | Part+Color | Connection | Position | ΔPart-only | Δ连接 |');
  lines.push('|---|---|---|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|---:|---:|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | **失败** | — | — | — | — | — | — | — | — | — | — | — | — | — | — |`);
      continue;
    }
    for (const c of s.configurations) {
      const cov = c.coverage || {};
      const tgt = c.targets || {};
      const extra = (c.extraPoses || []).map((p) => `${p.az}/${p.el}`).join('、') || '—';
      const sel = c.selection?.abstained ? '弃权' : `\`${escapeCell(c.selection?.selectedId)}\``;
      lines.push(`| \`${escapeCell(s.id)}\` | \`${c.key}\` | ${escapeCell(extra)} | ${c.views.original}+${c.views.extra}=${c.views.total} | `
        + `${fmt(cov.predicted?.covered, 0)}/${fmt(cov.predicted?.total, 0)} | ${fmt(cov.actual?.covered, 0)}/${fmt(cov.actual?.total, 0)} | `
        + `${fmt(tgt.predicted?.covered, 0)}/${fmt(tgt.predicted?.total, 0)} | ${fmt(tgt.actual?.covered, 0)}/${fmt(tgt.actual?.total, 0)} | `
        + `${fmt(c.seam?.eligible, 0)} | ${sel} | ${metricCells(c.selection?.metrics).join(' | ')} | `
        + `${fmt(c.selection?.delta?.partOnly)} | ${fmt(c.selection?.delta?.connection)} |`);
    }
  }
  lines.push('');
  lines.push('- `预测覆盖` / `实测覆盖`：`coverageFor` 对**全部**物理可行 split 候选给出的「每缝两个不同机位、非共线」覆盖。');
  lines.push('- `目标预测` / `目标实测`：事后筛出的**双指标（Part-only 与连接）同时提升且物理可行**的 split 子集上，按同一口径统计。');
  lines.push(`- 合计目标候选 ${fmt(summary.targets, 0)} 个；\`ΔPart-only\` / \`Δ连接\` 相对 \`original\`（0 张）配置的选中模型指标。`);
  lines.push('- **没有提升是正常结果**：差值全 0 或含负值都只说明补拍没带来更好的选择，本工具不声称能自动提分。');
  lines.push('');

  lines.push('## 双审计与拒因');
  lines.push('');
  lines.push('| 样本 | 配置 | 可选 | 结构错误 | 连通分量 | 新增告警码 | 拒因分布 |');
  lines.push('|---|---|---:|---|---:|---|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | — | — | — | — | — | — |`);
      continue;
    }
    for (const c of s.configurations) {
      const a = c.audit || {};
      const reasons = Object.keys(c.seam?.rejectionReasons || {}).length
        ? `\`${escapeCell(JSON.stringify(c.seam.rejectionReasons))}\`` : '（无）';
      lines.push(`| \`${escapeCell(s.id)}\` | \`${c.key}\` | ${fmt(c.seam?.eligible, 0)} | `
        + `${(a.errors || []).length ? `\`${escapeCell((a.errors || []).join(','))}\`` : '无'} | ${a.connectedComponents ?? '—'} | `
        + `${(a.newWarningCodes || []).length ? `\`${escapeCell((a.newWarningCodes || []).join(','))}\`` : '无'} | ${reasons} |`);
    }
  }
  lines.push('');
  lines.push('- 实际结果用 `validate(..., {seamAudit:true, motionAudit:true})` 复核：必须无结构错误、单连通；');
  lines.push('- 基线固有 `format` / `step-order` 等告警**保留并披露**，只有新增的结构性告警码才判失败。');
  lines.push('');

  lines.push('## 逐模型明细');
  lines.push('');
  for (const s of samples) {
    lines.push(`### \`${s.id}\``);
    lines.push('');
    const src = s.source || {};
    if (src.photos) {
      lines.push(`- 来源：\`${src.photos}\` / \`${src.dir ?? '—'}\`；尺寸 \`${src.dimsText ?? '—'}\`；`
        + `partAccurate=${src.partAccurate === true}，BOM=${src.bom === true}，提示=${src.priors === true}`);
    }
    const nature = NATURE_TEXT[src.nature];
    if (nature) lines.push(`- 样本性质：${nature(src)}`);
    else if (src.note) lines.push(`- 样本性质：${src.note}`);
    if (s.ok !== true) {
      lines.push(`- **失败**：${s.error}`);
      lines.push('');
      continue;
    }
    const dg = s.diagnosis || {};
    lines.push(`- 诊断：Visual Hull 已启用、未降级；产物件数 ${fmt(dg.parts, 0)}；体素 ${fmt(dg.voxelCount, 0)}；`
      + `网格 \`${dg.gridDims?.xStuds ?? '—'}x${dg.gridDims?.zStuds ?? '—'}x${dg.gridDims?.yPlates ?? '—'}\``);
    lines.push(`- 补拍机位网格：${fmt(s.poses?.total, 0)} 个（az ${(s.poses?.az || []).length} 档 × el ${(s.poses?.el || []).length} 档）；`
      + `原视角 ${(s.views?.original || []).length} 张；候选 ${fmt(s.counts?.total, 0)}（物理可行 ${fmt(s.counts?.valid, 0)}）`);
    lines.push(`- 事前预测覆盖（0 张）：${fmt(s.originalCoverage?.predicted?.covered, 0)}/${fmt(s.originalCoverage?.predicted?.total, 0)}；`
      + `实测覆盖（0 张）：${fmt(s.originalCoverage?.actual?.covered, 0)}/${fmt(s.originalCoverage?.actual?.total, 0)}`);
    const gained = s.configurations.filter((c) => c.selection.delta?.partOnly > 0 || c.selection.delta?.connection > 0);
    lines.push(`- Δ 有提升的配置：${gained.length ? gained.map((c) => `\`${c.key}\``).join('、') : '（无，合法输出）'}`);
    lines.push('');
    const cands = Array.isArray(s.candidates) ? s.candidates : [];
    const shown = cands.filter((c) => c.target === true).slice(0, 20);
    if (shown.length) {
      lines.push('| 目标候选 | kind | 物理可行 | Part-only | Connection | 在覆盖行内 |');
      lines.push('|---|---|---|---:|---:|---|');
      for (const c of shown) {
        lines.push(`| \`${escapeCell(c.id)}\` | ${escapeCell(c.kind ?? '—')} | ${c.physical?.valid === true ? '可行' : '不可行'} | `
          + `${fmt(c.metrics?.partOnly)} | ${fmt(c.metrics?.connection)} | ${c.inCoverage ? '是' : '**否**'} |`);
      }
      lines.push('');
    }
  }

  lines.push('## 样本性质与不声称的事');
  lines.push('');
  for (const s of okSamples) {
    const src = s.source || {};
    if (src.nature === 'real-photos') {
      lines.push(`- \`${s.id}\`：灯笼为真实照片，但参考是 v10 **重建模型**；补拍照片由该重建参考渲染得到，只能做**模拟**，不是实拍补拍。`);
    } else if (src.nature === 'synthetic-photos') {
      lines.push(`- \`${s.id}\`：**合成**照片（由真值模型渲染的控制图）；补拍渲染同为合成，真值即生成源，不代表实拍难度。`);
    } else {
      lines.push(`- \`${s.id}\`：${src.note ?? '来源未标注'}`);
    }
  }
  lines.push('- 本工具**不声称**补拍会提升生产重建精度：这只是同一输入下的离线对比，「可测」不等于「有像素支持」。');
  lines.push('- 补拍照片来自参考模型的无头渲染（模拟拍照）；真实补拍的曝光、遮挡与噪声不在本实验范围内。');
  lines.push('');
  lines.push('## 离线口径与局限');
  lines.push('');
  for (const note of report.offlineLimits || OFFLINE_LIMITS) lines.push(`- ${note}`);
  lines.push('');

  return `${lines.join('\n')}\n`;
}

/** 终端摘要（简短；明细写入 Markdown / JSON）。 */
export function formatStdoutSummary(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const summary = report.summary || {};
  const lines = [];
  lines.push(`Phase 18-C 离线补拍实验：${report.models.join(' / ')}`);
  lines.push(`- 成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + ((summary.failed || []).length ? `；失败：${(summary.failed || []).join('、')}` : ''));
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`- ${s.id}：**失败** ${s.error}`); continue; }
    const rec3 = s.configurations.find((c) => c.key === 'recommended-3');
    const fix3 = s.configurations.find((c) => c.key === 'fixed-3');
    const note = (c) => (c ? `覆盖 ${c.coverage?.predicted?.covered}/${c.coverage?.predicted?.total}→实测 ${c.coverage?.actual?.covered}/${c.coverage?.actual?.total}，ΔPart-only ${fmt(c.selection?.delta?.partOnly)}` : '—');
    lines.push(`- ${s.id}：目标 ${fmt(s.targets?.count, 0)}；fixed-3 ${note(fix3)}；recommended-3 ${note(rec3)}`);
  }
  if (summary.noGain?.length) lines.push(`- 无提升（正常输出）：${summary.noGain.join('、')}`);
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
    const text = formatRetakeMarkdown(report);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, 'utf8');
    written.push(target);
  }
  return written;
}

function commandOf(args) {
  const parts = ['node', 'tools/eval-retakes.mjs', '--suite'];
  if (args.models?.length) parts.push('--models', args.models.join(','));
  if (args.json) parts.push('--json', args.json);
  if (args.md) parts.push('--md', args.md);
  return parts.join(' ');
}

// ── CLI 入口 ─────────────────────────────────────────────────────────────────

const isMain = () => Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain()) {
  try {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.help) {
      process.stdout.write(USAGE);
    } else {
      if (!args.suite) throw new Error('缺少 --suite：本工具只支持离线补拍套件模式（见 --help）');
      const report = await runRetakeSuite({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-retakes: ${String(err?.message || err)}`);
    process.exitCode = 2;
  }
}
