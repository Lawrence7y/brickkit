#!/usr/bin/env node
/**
 * @fileoverview Phase 22-D 离线评测：圆板「补拍」实验（固定三张 vs 几何智能三张，320/1280 双分辨率，
 * 原图 vs 原生分辨率），全部决策冻结之后才独立评分。
 *
 * ── 它做什么（每样本）────────────────────────────────────────────────────────
 *  1. `diagnoseSample` **一次**：只用照片 + 声明尺寸，取 `visualHull.model + grid` 作原始基线；
 *     同时记录原始照片像素与真实机位（`cam.dir`）。
 *  2. 建一次多层索引，调用 22-C `freezeRoundPool` **一次**：候选池与 `replay` 一起冻结。
 *  3. 只把「物理有效 round」候选的**白名单字段**交给 22-A `planRoundRetakes`（不给任何历史分数、
 *     颜色回包、参考路径或参考模型）。22-A 的 `{fixed,planned,diagnostics}` 原样校验后使用。
 *  4. 22-B `loadNativeRoundViews` 给出原生分辨率网格与逐照片明细；原网格必须原样不变。
 *  5. **隔离渲染**：只有这一步读参考模型，并且只把它当作 `renderRetakeViews` 的模拟场景
 *     （`{model,catalog,dims,poses,size,makeRetakeCamera}` 白名单入参，逐键校验）。渲染函数之外
 *     只保留图像与相机（`mask/colorImg/w/h/cam`），不拿参考模型参与任何规划、筛选或排序。
 *     固定三张 ∪ 推荐三张按 `photoId` 去重后，在 320 与 1280 两个分辨率**分别真实渲染**。
 *  6. 用 `extendGrid` 把补拍视图追加到**原图网格**（不追加到原生网格，原视角全部保留），
 *     每个配置原视角 + 补拍 ≤ 8。
 *  7. **逐一**调用 22-C 的 `replay(observationGrid)` 冻结全部决策（只传观测网格），并核对
 *     候选集合 / 非圆板证据 / 旧赢家没有因新增视角漂移。
 *  8. 全部决策冻结之后，才用 `tools/eval-round-search.mjs` 的 `runSample` 注入「含各自 grid 的
 *     诊断」与「返回已冻结选择的 runRoundSearch」，由它做物理复验、`compareLocalParts`、
 *     `readTruth` 与四指标评分。评分阶段注入的 21-A/21-B 函数一旦被调用即显式失败
 *     （决策已冻结，不得重算）。
 *
 * ── 诚实性铁律（22-D 契约）──────────────────────────────────────────────────
 *  · 诊断 / 候选 / 规划 / 冻结各**只做一次**；参考件只出现在隔离渲染与最后离线评分两处。
 *  · **错误不是弃权**：模块缺失、回包形状不符、机位重复/缺失/冒名、渲染尺寸不对、视角合计超限、
 *    候选漂移、冻结决策与配置不对齐、评分缺漏——一律让样本失败并让退出码非 0。
 *  · **零提升与零圆板是正常结果**：没有物理有效圆板时只跑 `original/native`，四个补拍配置
 *    `null` 并说明理由；全程 exit 0。
 *  · **分母不混算**：全池与物理有效分开；逐件颜色与逐配置采纳分开；配对比较只用两侧都成功的样本。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/eval-round-retakes.mjs --suite --json out/phase22/report.json --md out/phase22/report.md
 *   node tools/eval-round-retakes.mjs --suite --models lantern,cottage
 *   node tools/eval-round-retakes.mjs --help
 *
 * 只写 `--json` / `--md` 指定的文件（必要时创建父目录）；不联网、不提交、不改其它文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { validate } from '../src/core/core.js';
import { buildMultilayerIndex } from './multilayer-catalog.mjs';
import {
  ROOT, METRIC_KEYS, SUITE_MODELS, parseCliArgs, selectSpecs, loadSuiteCatalog, readJSON, diagnoseSample,
  stripHeavy, assertNoHeavy, partSignature, validateVisualHull,
} from './eval-candidate-reachability.mjs';
import { runSample, viewsOfGrid } from './eval-round-search.mjs';
import { compareLocalParts } from './local-part-truth.mjs';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';
import { extendGrid } from './eval-retakes.mjs';

export const REPORT_SCHEMA = 'brickkit-phase22-round-retakes-eval/1';

/** 两个分辨率：都是真实 LDraw 渲染，禁止放大插值冒充高分辨率。 */
export const RENDER_SIZES = Object.freeze({ low: 320, high: 1280 });

/** 六种配置（顺序固定，JSON 键顺序即此顺序）。 */
export const CONFIG_KEYS = Object.freeze(['original', 'native', 'fixed320', 'fixed1280', 'planned320', 'planned1280']);
/** 四个补拍配置：无物理有效圆板时一律 null。 */
export const RETAKE_CONFIG_KEYS = Object.freeze(['fixed320', 'fixed1280', 'planned320', 'planned1280']);

/** 22-A 的固定三张 / 推荐三张各三张；每个配置原视角 + 补拍合计 ≤ 8（B1 口径）。 */
export const RETAKE_BUDGET = 3;
export const MAX_TOTAL_VIEWS = 8;
/** 圆板 kind（22-C 沿用 21-C 的分类名）。 */
const ROUND_KIND = 'round';

/** 22-D 动态加载的同事模块（文件 → 导出 → 用途）。 */
export const RETAKE_MODULES = Object.freeze([
  Object.freeze({ file: 'round-retake-planner.mjs', export: 'planRoundRetakes', label: '22-A 圆板补拍规划' }),
  Object.freeze({ file: 'round-native-views.mjs', export: 'loadNativeRoundViews', label: '22-B 原生分辨率视图' }),
  Object.freeze({ file: 'round-retake-search.mjs', export: 'freezeRoundPool', label: '22-C 圆板候选冻结与复放' }),
]);

const REQUIRED_DEPS = Object.freeze([
  'diagnoseSample', 'readTruth', 'compareLocalParts', 'evaluateAgainstGroundTruth',
  'freezeRoundPool', 'planRoundRetakes', 'loadNativeRoundViews', 'renderRetakeViews', 'makeRetakeCamera',
]);

/** 隔离渲染的入参白名单：多一个键就说明有东西想混进来。 */
const RENDER_ARG_KEYS = Object.freeze(['model', 'catalog', 'dims', 'poses', 'size', 'makeRetakeCamera']);
const PLAN_ARG_KEYS = Object.freeze(['model', 'catalog', 'grid', 'candidates']);
const NATIVE_ARG_KEYS = Object.freeze(['grid', 'manifest', 'dir']);

/** 参考件绝不可出现在规划 / 复放入参里的字段名（大小写不敏感）。 */
const BANNED_KEYS = Object.freeze(['truth', 'truthmodel', 'groundtruth', 'reference', 'referencemodel', 'labels', 'gt']);

/** 离线口径与局限（JSON 与 Markdown 同源）。 */
export const LIMITS = Object.freeze([
  '补拍图是**模拟**：用参考模型（真值）在无头 Chromium 里按固定正交相机真实渲染，作为「如果真去补拍会看到什么」的替身；不是实拍，不能外推为真实拍摄收益。',
  '灯笼是真实照片但参考为 v10 重建模型（不是独立采样真值）；小屋 / 机甲是合成控制照片，真值即生成源。三个样本都不能代表真实拍摄分布。',
  '22-A 的机位选择只在 1280 像素下按几何预测（角隙、前方遮挡、投影宽度），不靠渲染实测反选；预测近似会高估或低估实际可测性，本工具只如实统计，不修正。',
  '22-B 的原生分辨率受原照片真实像素上限约束：原图没有更多像素就原样复用，严禁插值放大；本工具不验证磁盘像素，只校验 B 回包的结构与一致性。',
  '补拍只追加到原图网格（不追加到原生网格），原视角全部保留；每个配置原视角 + 补拍 ≤ 8，超限即失败。',
  '物理无效候选保留在评分行里并计入物理不通过；净增、四指标净增、全新增精确与颜色命中只在物理有效行上汇总。',
  '颜色建议正确率只在「原新增件几何命中 truthId」后独立对照真值件颜色，不用 colorMatch 替代；分母为空记 null。',
  '配对比较（固定 vs 智能、320 vs 1280、原图 vs 原生）只使用两侧都成功评分的样本；不同配置的候选池计数分别列出，绝不把全池与物理有效、单件与多配置的分母混在一起。',
]);

export const USAGE = `Phase 22-D 圆板补拍离线评测 CLI

用法：
  node tools/eval-round-retakes.mjs --suite [--models <ids>] [--json <path>] [--md <path>]
  node tools/eval-round-retakes.mjs --help

参数：
  --suite            必选。跑离线评测套件（唯一模式）。
  --models <ids>     可选。逗号分隔子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
                     省略 = 全部三个样本；显式空集（如 --models ""）会报错。
  --json <path>      可选。写机读报告（逐配置直接复用 runSample 结构；不含完整模型 / 网格 / 真值 / 像素）。
  --md <path>        可选。写中文 Markdown 汇总。
  --pretty           可选。JSON 缩进 2 空格（默认也是 2 空格）。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功（零提升 / 零圆板 / 弃权也是 0）
  1  跑完但有样本失败（错回包、漂移、渲染尺寸或机位不符、评分缺漏、物理复验不通过）
  2  参数错误、运行依赖（22-A / 22-B / 22-C 或渲染模块）缺失等运行失败

口径：
  - 诊断 / 候选 / 规划 / 冻结各一次；真值只用于隔离渲染与决策冻结之后的离线评分。
  - 固定三张 ∪ 推荐三张按 photoId 去重后，在 ${RENDER_SIZES.low} 与 ${RENDER_SIZES.high} 两个分辨率分别真实渲染。
  - 每个配置原视角 + 补拍 ≤ ${MAX_TOTAL_VIEWS}；补拍只追加到原图网格。
  - 只写 --json / --md 指定的文件。
`;

// ── 通用小工具 ───────────────────────────────────────────────────────────────

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const round4 = (v) => (isFiniteNumber(Number(v)) ? Math.round(Number(v) * 10000) / 10000 : null);
const fmt = (v, digits = 4) => (v === null || v === undefined || !isFiniteNumber(Number(v))
  ? '—'
  : Number(v).toFixed(digits));
const escapeCell = (v) => String(v).replace(/\|/g, '\\|');
const resolvePath = (p, rootDir = ROOT) => (path.isAbsolute(p) ? p : path.resolve(rootDir, p));
const ratio = (num, den) => (den > 0 ? round4(num / den) : null);
const clampEl = (el) => (Math.abs(el) >= 89.9 ? Math.sign(el || 1) * 89.9 : el);

/** 网格视角：只保留有效 photoId 的 colorViews 项（不改网格、不拷贝图像）。 */
function readColorViews(grid) {
  const arr = Array.isArray(grid?.colorViews) ? grid.colorViews : [];
  return arr.filter((v) => v && typeof v.photoId === 'string' && v.photoId);
}

function validateGridShape(grid, label) {
  const ok = isPlainObject(grid) || (grid && typeof grid === 'object');
  if (!ok) throw new Error(`${label} 不是网格对象`);
  for (const fn of ['get', 'idx', 'inBounds']) {
    if (typeof grid[fn] !== 'function') throw new Error(`${label} 缺少 ${fn}()（不是可雕网格）`);
  }
  for (const key of ['xStuds', 'yPlates', 'zStuds']) {
    if (!Number.isSafeInteger(grid[key]) || grid[key] <= 0) throw new Error(`${label} 的 ${key} 必须是正整数`);
  }
  return grid;
}

function assertExactKeys(obj, allowed, label) {
  if (!isPlainObject(obj)) throw new Error(`${label} 必须是对象`);
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error(`${label} 含白名单之外的键：${extra.join(', ')}`);
  return obj;
}

/**
 * 参考件泄漏闸门：`banned` 里的对象（按引用）与路径字符串（按值）都不得出现在入参里；
 * 同时拒绝任何 `truth/reference/labels/gt` 形式的字段。规划与复放输入必须过这道闸门。
 * 类型化数组（体素 / 像素）直接跳过：它们不可能装着参考模型，遍历只会白烧时间。
 */
export function assertNoReferenceLeak(value, banned, label = 'args') {
  const list = Array.isArray(banned) ? banned : [banned];
  const seen = new WeakSet();
  const walk = (v, at) => {
    if (v === null || typeof v !== 'object') {
      for (const b of list) {
        if (b && typeof b === 'string' && v === b) throw new Error(`${label} 传入了参考路径（${at}）`);
      }
      return;
    }
    for (const b of list) {
      if (b && typeof b === 'object' && v === b) throw new Error(`${label} 传入了参考模型（${at}）`);
    }
    if (ArrayBuffer.isView(v) || seen.has(v)) return;
    seen.add(v);
    for (const [k, val] of Object.entries(v)) {
      if (BANNED_KEYS.includes(String(k).toLowerCase())) {
        throw new Error(`${label} 含被禁止的字段 ${at}.${k}（参考件不得进入规划 / 复放）`);
      }
      walk(val, `${at}.${k}`);
    }
  };
  walk(value, '$');
  return value;
}

/**
 * `.photos.json` 的**照片白名单**：只保留逐张照片与标定需要的字段。
 * 必须剔除顶层 `note` 与 `capture`（灯笼的 `capture.reference` 是真机位描述，不是参考模型，
 * 但字段名会撞上泄漏闸门）以及合成样本里的 `model`。这里只做字段裁剪，**不**放宽泄漏检查。
 */
export const PHOTO_KEYS = Object.freeze([
  'id', 'file', 'sha256', 'kind', 'azimuth', 'elevation', 'roll', 'subject',
  'foregroundMask', 'whiteRescue', 'symmetricRescue', 'backgroundMask', 'mask', 'width', 'height',
]);

export function photoManifestOf(manifest, { context = 'sample' } = {}) {
  const bad = (msg) => { throw new Error(`${context} 的照片清单无效：${msg}`); };
  if (!isPlainObject(manifest)) bad('manifest 不是对象');
  if (!Array.isArray(manifest.photos) || manifest.photos.length === 0) bad('manifest.photos 必须是非空数组');
  const seen = new Set();
  const photos = manifest.photos.map((photo, i) => {
    const tag = `photos[${i}]`;
    if (!isPlainObject(photo)) bad(`${tag} 不是对象`);
    if (typeof photo.id !== 'string' || !photo.id) bad(`${tag}.id 必须是非空字符串`);
    if (seen.has(photo.id)) bad(`photoId 重复：${photo.id}`);
    seen.add(photo.id);
    if (photo.file !== undefined && (typeof photo.file !== 'string' || !photo.file)) bad(`${tag}.file 必须是非空字符串`);
    const out = {};
    for (const key of PHOTO_KEYS) {
      if (photo[key] !== undefined) out[key] = photo[key];
    }
    return out;
  });
  const out = { photos };
  if (typeof manifest.format === 'string') out.format = manifest.format;
  if (manifest.version !== undefined) out.version = manifest.version;
  return out;
}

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

/** 原始视角（像素 + 实际机位）：报告「原图像素与实际机位」一节的数据源。 */
function originalViewDetails(grid) {
  return readColorViews(grid).map((view) => ({
    photoId: view.photoId,
    w: Number.isInteger(view.w) ? view.w : null,
    h: Number.isInteger(view.h) ? view.h : null,
    dir: Array.isArray(view.cam?.dir) ? view.cam.dir.slice(0, 3).map(Number) : null,
    az: isFiniteNumber(view.az) ? view.az : null,
    el: isFiniteNumber(view.el) ? view.el : null,
    roll: isFiniteNumber(view.roll) ? view.roll : null,
    method: typeof view.method === 'string' ? view.method : null,
  }));
}

function validateDims(dims, label) {
  if (!isPlainObject(dims)) throw new Error(`${label} 必须是 {xStuds,zStuds,yPlates}`);
  for (const key of ['xStuds', 'yPlates', 'zStuds']) {
    if (!Number.isSafeInteger(dims[key]) || dims[key] <= 0) throw new Error(`${label}.${key} 必须是正整数`);
  }
  return { xStuds: dims.xStuds, yPlates: dims.yPlates, zStuds: dims.zStuds };
}

function validateTruth(truth, spec, context) {
  if (!isPlainObject(truth) || !Array.isArray(truth.parts) || truth.parts.length === 0) {
    throw new Error(`${context} 的参考模型无效：${spec?.truth ?? '—'}（隔离渲染需要完整参考件）`);
  }
  return truth;
}

// ── 动态加载 22-A / 22-B / 22-C（函数内 import；测试可整组注入）────────────────

/**
 * 只把「文件不存在」记为 missing；文件存在但 import 失败或导出名不符原样抛出，
 * 绝不伪装成「模块没写」。
 */
export async function loadRoundRetakeModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const loaded = {};
  const missing = [];
  for (const { file, export: name } of RETAKE_MODULES) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) { missing.push({ file, export: name }); continue; }
    const mod = await import(pathToFileURL(target).href);
    if (typeof mod[name] !== 'function') throw new Error(`${file} 没有导出函数 ${name}（Phase 22 模块接口不符）`);
    loaded[name] = mod[name];
  }
  if (missing.length) {
    const err = new Error(`缺少 Phase 22 模块 ${missing.map((m) => m.file).join('、')}（目录 ${dir}）；`
      + '22-D 需要 round-retake-planner.mjs、round-native-views.mjs、round-retake-search.mjs 同时就位');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  return loaded;
}

async function defaultDeps() {
  const modules = await loadRoundRetakeModules();
  const { renderRetakeViews } = await import('./retake-render.mjs');
  const { makeRetakeCamera } = await import('./retake-visibility.mjs');
  return {
    diagnoseSample,
    readTruth: (spec) => readJSON(spec.truth),
    readPhotos: (spec) => readJSON(spec.photos),
    compareLocalParts,
    evaluateAgainstGroundTruth,
    ...modules,
    renderRetakeViews,
    makeRetakeCamera,
  };
}

// ── 回包校验（形状 / 一致性，全部只看几何与像素，不看真值）────────────────────

/** 22-C `freezeRoundPool` 回包：完整原始候选 + 可复放的同步 `replay`。 */
export function validateFrozenPool(frozen, { context = 'sample' } = {}) {
  const bad = (msg) => { throw new Error(`${context} 的候选冻结回包无效：${msg}`); };
  if (!isPlainObject(frozen)) bad('不是对象');
  if (!Array.isArray(frozen.candidates)) bad('candidates 必须是数组');
  if (typeof frozen.replay !== 'function') bad('replay 必须是同步函数（只接收观测网格）');
  const seen = new Set();
  frozen.candidates.forEach((cand, i) => {
    const tag = `candidates[${i}]${isPlainObject(cand) ? `（${String(cand.id)}）` : ''}`;
    if (!isPlainObject(cand)) bad(`${tag} 不是对象`);
    if (typeof cand.id !== 'string' || !cand.id) bad(`${tag}.id 必须是非空字符串`);
    if (seen.has(cand.id)) bad(`候选 id 重复：${cand.id}`);
    seen.add(cand.id);
    if (typeof cand.kind !== 'string' || !cand.kind) bad(`${tag}.kind 必须是非空字符串`);
    if (typeof cand.source !== 'string' || !cand.source) bad(`${tag}.source 必须是非空字符串`);
    if (!isPlainObject(cand.model) || !Array.isArray(cand.model.parts) || cand.model.parts.length === 0) {
      bad(`${tag} 缺少完整候选模型`);
    }
    if (!Array.isArray(cand.removedIds) || !Array.isArray(cand.addedIds)) bad(`${tag} 缺少 removedIds/addedIds`);
    if (!isPlainObject(cand.physical) || typeof cand.physical.valid !== 'boolean') bad(`${tag}.physical.valid 必须是布尔值`);
    if (!Array.isArray(cand.physical.reasons)) bad(`${tag}.physical.reasons 必须是数组`);
  });
  return frozen;
}

/** 22-A `planRoundRetakes` 回包：空（不适用）或各恰好三张，均来自真实机位且不撞原视角。 */
export function validateRoundPlan(plan, { grid, context = 'sample', budget = RETAKE_BUDGET } = {}) {
  const bad = (msg) => { throw new Error(`${context} 的补拍规划无效：${msg}`); };
  if (!isPlainObject(plan)) bad('planRoundRetakes() 没有返回对象');
  if (!isPlainObject(plan.diagnostics)) bad('缺少 diagnostics 对象（必须说明预测与选择理由）');
  const originalIds = new Set(readColorViews(grid).map((v) => v.photoId));
  const out = { diagnostics: plan.diagnostics };
  for (const key of ['fixed', 'planned']) {
    const list = plan[key];
    if (!Array.isArray(list)) bad(`${key} 必须是数组`);
    if (list.length !== 0 && list.length !== budget) bad(`${key} 必须为空或恰好 ${budget} 张（收到 ${list.length}）`);
    const ids = new Set();
    const clean = [];
    for (const [i, pose] of list.entries()) {
      const where = `${key}[${i}]`;
      if (!isPlainObject(pose)) bad(`${where} 必须是 {photoId,az,el}`);
      const photoId = typeof pose.photoId === 'string' ? pose.photoId.trim() : '';
      if (!photoId) bad(`${where}.photoId 必须是非空字符串`);
      if (ids.has(photoId)) bad(`${key} 的机位重复：${photoId}`);
      ids.add(photoId);
      if (originalIds.has(photoId)) bad(`${key} 的机位 ${photoId} 撞上原视角（原视角必须保留，不能冒名）`);
      if (!isFiniteNumber(pose.az) || !isFiniteNumber(pose.el)) bad(`${where}（${photoId}）的 az/el 不是有限数`);
      if (Math.abs(pose.el) > 90) bad(`${where}（${photoId}）的 el 越界：${pose.el}（必须在 [-90, 90]）`);
      clean.push({ photoId, az: pose.az, el: pose.el });
    }
    out[key] = clean;
  }
  if (out.fixed.length !== out.planned.length) {
    bad(`fixed(${out.fixed.length}) 与 planned(${out.planned.length}) 必须同时为空或同时为 ${budget} 张`);
  }
  return out;
}

/** 22-B `loadNativeRoundViews` 回包：派生网格 + 逐照片明细；原照片顺序与 photoId 精确匹配。
 *  · `original` 是原工作图尺寸，`native` 是输出尺寸，`sourceSize`（若给出）是方向变换后原文件的物理尺寸；
 *  · 真实高分原片允许 `native > original`（不设「原生不得更大」的假限制），但严禁把插值放大冒充原生。
 */
export function validateNativeViews(native, { grid, originalViews, context = 'sample' } = {}) {
  const bad = (msg) => { throw new Error(`${context} 的原生分辨率视图无效：${msg}`); };
  if (!isPlainObject(native)) bad('loadNativeRoundViews() 没有返回对象');
  const derived = native.grid;
  validateGridShape(derived, `${context} 的原生网格`);
  for (const key of ['xStuds', 'yPlates', 'zStuds']) {
    if (derived[key] !== grid[key]) bad(`原生网格的 ${key}(${derived[key]}) 与原网格(${grid[key]}) 不一致（重做了拟合？）`);
  }
  const want = originalViews.map((v) => v.photoId);
  const got = readColorViews(derived).map((v) => v.photoId);
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    bad(`原生网格的 photoId 顺序必须与原照片一致（期望 ${JSON.stringify(want)}，收到 ${JSON.stringify(got)}）`);
  }
  if (!Array.isArray(native.details)) bad('details 必须是数组');
  if (native.details.length !== want.length) bad(`details 应为 ${want.length} 条（收到 ${native.details.length}）`);
  const seen = new Set();
  const isPixelPair = (pair) => Array.isArray(pair) && pair.length === 2
    && pair.every((n) => Number.isSafeInteger(n) && n > 0);
  const details = native.details.map((entry, i) => {
    const tag = `details[${i}]`;
    if (!isPlainObject(entry)) bad(`${tag} 不是对象`);
    if (typeof entry.photoId !== 'string' || !entry.photoId) bad(`${tag}.photoId 必须是非空字符串`);
    if (seen.has(entry.photoId)) bad(`details 的 photoId 重复：${entry.photoId}`);
    seen.add(entry.photoId);
    if (!want.includes(entry.photoId)) bad(`${tag}（${entry.photoId}）不是注册机位（不得提取额外机位）`);
    for (const key of ['original', 'native']) {
      if (!isPixelPair(entry[key])) {
        bad(`${tag}.${key} 必须是两个正整数像素边长（收到 ${JSON.stringify(entry[key])}）`);
      }
    }
    if (entry.sourceSize !== undefined && !isPixelPair(entry.sourceSize)) {
      bad(`${tag}.sourceSize 若给出，必须是两个正整数像素边长（收到 ${JSON.stringify(entry.sourceSize)}）`);
    }
    // 原生输出不得大于方向变换后的原文件物理尺寸（> 就是插值放大冒充）。
    if (entry.sourceSize && (entry.native[0] > entry.sourceSize[0] || entry.native[1] > entry.sourceSize[1])) {
      bad(`${tag}（${entry.photoId}）的 native=${entry.native.join('×')} 大于 sourceSize=${entry.sourceSize.join('×')}（原生不得插值放大）`);
    }
    // `original` 必须就是原工作图尺寸（网格里该视角的 w/h），不得重拟合或偷换工作图。
    const originalView = (Array.isArray(grid?.colorViews) ? grid.colorViews : [])
      .find((v) => v && v.photoId === entry.photoId);
    if (originalView && Number.isInteger(originalView.w) && Number.isInteger(originalView.h)
      && (entry.original[0] !== originalView.w || entry.original[1] !== originalView.h)) {
      bad(`${tag}（${entry.photoId}）的 original=${entry.original.join('×')} 与原网格工作图 ${originalView.w}×${originalView.h} 不一致`);
    }
    const changed = entry.original[0] !== entry.native[0] || entry.original[1] !== entry.native[1];
    if (typeof entry.changed !== 'boolean') bad(`${tag}.changed 必须是布尔值`);
    if (entry.changed !== changed) bad(`${tag}.changed=${entry.changed} 与原图/原生像素不符（应 ${changed}）`);
    // 原样保留 B 的明细（含可选的 sourceSize 与自有字段），只剔除重对象。
    return stripHeavy(entry);
  });
  const order = details.map((d) => d.photoId);
  if (JSON.stringify(order) !== JSON.stringify(want)) bad('details 顺序必须与原照片一致');
  return { grid: derived, details };
}

/** 渲染机位在 az/el 下的期望方向（与 retake-visibility.makeRetakeCamera 同口径，el 限幅 ±89.9）。 */
function expectedDir(pose) {
  const a = ((pose.az % 360) * Math.PI) / 180;
  const e = (clampEl(pose.el) * Math.PI) / 180;
  const sa = Math.sin(a), ca = Math.cos(a), se = Math.sin(e), ce = Math.cos(e);
  return [sa * ce, se, ca * ce];
}

function dirClose(a, b, tol = 1e-6) {
  return Array.isArray(a) && Array.isArray(b) && a.length >= 3 && b.length === 3
    && [0, 1, 2].every((i) => isFiniteNumber(a[i]) && Math.abs(a[i] - b[i]) <= tol);
}

/** 补拍渲染回包：与请求机位同序一一对应、像素尺寸等于请求边长、方向与机位一致、不带模型。 */
export function validateRenderedViews(views, { poses, size, context = 'sample' } = {}) {
  const bad = (msg) => { throw new Error(`${context} 的补拍渲染无效：${msg}`); };
  if (!Array.isArray(views)) bad('renderRetakeViews() 没有返回数组');
  if (views.length !== poses.length) bad(`渲染 ${views.length} 张，与请求的 ${poses.length} 张不符（缺失或重复）`);
  const out = [];
  views.forEach((view, i) => {
    const pose = poses[i];
    const tag = `views[${i}]`;
    if (!isPlainObject(view)) bad(`${tag} 不是对象`);
    if (view.photoId !== pose.photoId) bad(`${tag} 的 photoId(${view.photoId}) 与请求机位(${pose.photoId}) 不同序/错位`);
    for (const key of ['model', 'parts', 'truth', 'labels', 'label']) {
      if (Object.prototype.hasOwnProperty.call(view, key)) bad(`${tag}（${view.photoId}）夹带了 ${key}（不得把参考件带出渲染）`);
    }
    if (typeof view.method !== 'string' || !view.method) bad(`${tag}（${view.photoId}）.method 不是非空字符串`);
    if (view.w !== size || view.h !== size) {
      bad(`${tag}（${view.photoId}）不是 ${size}×${size}（收到 ${view.w}×${view.h}；禁止放大插值冒充）`);
    }
    if (!view.mask || view.mask.length !== size * size) bad(`${tag}（${view.photoId}）的 mask 长度与 ${size}×${size} 不符`);
    if (!view.colorImg || ![3 * size * size, 4 * size * size].includes(view.colorImg.length)) {
      bad(`${tag}（${view.photoId}）的 colorImg 不是 RGB/RGBA`);
    }
    if (!Array.isArray(view.cam?.dir) || !view.cam.dir.slice(0, 3).every(isFiniteNumber)) {
      bad(`${tag}（${view.photoId}）.cam.dir 不是三元数值向量`);
    }
    if (!dirClose(view.cam.dir, expectedDir(pose))) {
      bad(`${tag}（${view.photoId}）的相机方向与机位 az/el 不一致（视角错位）`);
    }
    out.push(view);
  });
  return out;
}

export function assertSamePoseAcrossSizes(lowViews, highViews, context = 'sample') {
  if (lowViews.length !== highViews.length) throw new Error(`${context} 两个分辨率的机位数量不同（${lowViews.length} vs ${highViews.length}）`);
  lowViews.forEach((v, i) => {
    const h = highViews[i];
    if (v.photoId !== h.photoId) throw new Error(`${context} 两个分辨率的机位顺序不同：${v.photoId} vs ${h.photoId}`);
    if (!dirClose(v.cam.dir, h.cam.dir)) throw new Error(`${context} 机位 ${v.photoId} 在 320 与 1280 的相机方向不一致（不同机位）`);
  });
  return true;
}

/** 22-C `replay` 回包：21-C `runRoundSearch` 原格式，且 baseline 未被改动。 */
export function validateReplayShape(result, { model, context = 'sample' } = {}) {
  const bad = (msg) => { throw new Error(`${context} 的冻结复放回包无效：${msg}`); };
  if (!isPlainObject(result)) bad('不是对象');
  const { baseline, selected, candidates, stats, selectedId } = result;
  if (!isPlainObject(baseline) || !Array.isArray(baseline.parts)) bad('缺少 baseline 模型');
  if (partSignature(baseline) !== partSignature(model)) bad('baseline 与输入模型不一致（输入被改动）');
  if (!isPlainObject(selected) || !Array.isArray(selected.parts)) bad('缺少 selected 模型');
  if (!Array.isArray(candidates)) bad('candidates 必须是数组');
  if (!isPlainObject(stats)) bad('缺少 stats');
  if (!Array.isArray(stats.errors)) bad('stats.errors 必须是数组');
  for (const key of ['attempted', 'valid', 'ordinary', 'repair']) {
    if (!Number.isSafeInteger(stats[key]) || stats[key] < 0) bad(`stats.${key} 必须是非负整数`);
  }
  if (stats.errors.length) bad(`stats.errors 非空（${stats.errors.length} 条）：${stats.errors.slice(0, 2).join('；')}`);
  if (stats.attempted !== candidates.length) bad(`stats.attempted(${stats.attempted}) 与真实候选行数(${candidates.length}) 不一致`);
  if (selectedId !== null && (typeof selectedId !== 'string' || !selectedId)) bad('selectedId 必须是非空字符串或 null');
  return result;
}

/**
 * 漂移闸门：新增视角只允许改变**圆板行**的观测证据。
 *  · 复放(原图) 的候选集合/顺序必须与冻结池完全一致；
 *  · 每个配置的候选 id 集合与顺序、每行模型签名、kind/source、物理结论都必须与冻结池一致；
 *  · 非圆板行的证据（支持/分数/理由）不得随新增视角变化；
 *  · 原图选中的非圆板旧赢家必须在所有配置里仍被选中。
 */
export function assertReplayStability({ pool, decisions, context = 'sample' } = {}) {
  const base = decisions?.original;
  if (!base) throw new Error(`${context} 缺少原图配置的冻结决策（无法判定漂移）`);
  const poolById = new Map(pool.candidates.map((c) => [c.id, c]));
  const poolIds = pool.candidates.map((c) => c.id);
  const baseIds = base.candidates.map((c) => c.id);
  if (JSON.stringify(poolIds) !== JSON.stringify(baseIds)) {
    throw new Error(`${context} 的原图复放候选与原冻结池不一致（候选漂移）：池 ${JSON.stringify(poolIds)} / 复放 ${JSON.stringify(baseIds)}`);
  }
  const baseById = new Map(base.candidates.map((c) => [c.id, c]));
  const compareRow = (row, ref, label) => {
    if (partSignature(row.model) !== partSignature(ref.model)) {
      throw new Error(`${label} 候选 ${row.id} 的模型随观测漂移（新增视角不得改候选几何）`);
    }
    if (row.kind !== ref.kind || row.source !== ref.source) {
      throw new Error(`${label} 候选 ${row.id} 的 kind/source 漂移（${ref.kind}/${ref.source} → ${row.kind}/${row.source}）`);
    }
    if (row.physical.valid !== ref.physical.valid) {
      throw new Error(`${label} 候选 ${row.id} 的物理结论随观测漂移（${ref.physical.valid} → ${row.physical.valid}）`);
    }
    if (row.addedIds.length !== ref.addedIds.length) {
      throw new Error(`${label} 候选 ${row.id} 的新增件数量漂移（${ref.addedIds.length} → ${row.addedIds.length}）`);
    }
  };
  for (const cand of base.candidates) {
    const p = poolById.get(cand.id);
    if (!p) throw new Error(`${context} 的原图复放多出候选 ${cand.id}（不在冻结池内）`);
    compareRow(cand, p, `${context}/original`);
    if (cand.kind !== ROUND_KIND && cand.evidence?.supported !== p.evidence?.supported) {
      throw new Error(`${context} 的原图复放改变了非圆板候选 ${cand.id} 的证据支持（冻结池与复放不一致）`);
    }
  }
  const oldWinner = base.selectedId === null ? null : baseById.get(base.selectedId);
  for (const [key, res] of Object.entries(decisions)) {
    if (key === 'original') continue;
    const ids = res.candidates.map((c) => c.id);
    if (JSON.stringify(ids) !== JSON.stringify(baseIds)) {
      throw new Error(`${context}/${key} 的候选集合或顺序漂移（新增视角不得增删/重排候选）`);
    }
    const byId = new Map(res.candidates.map((c) => [c.id, c]));
    for (const ref of base.candidates) {
      const row = byId.get(ref.id);
      if (!row) throw new Error(`${context}/${key} 缺少候选 ${ref.id}`);
      compareRow(row, ref, `${context}/${key}`);
      if (ref.kind !== ROUND_KIND
        && (row.evidence?.supported !== ref.evidence?.supported
          || row.evidence?.score !== ref.evidence?.score
          || row.evidence?.reason !== ref.evidence?.reason)) {
        throw new Error(`${context}/${key} 非圆板候选 ${ref.id} 的证据随新增视角漂移（只允许替换圆板观测）`);
      }
    }
    if (oldWinner && oldWinner.kind !== ROUND_KIND && res.selectedId !== base.selectedId) {
      throw new Error(`${context}/${key} 的旧赢家漂移（原图选中 ${base.selectedId}，此处选中 ${res.selectedId}）`);
    }
  }
  return true;
}

function unionPoses(fixed, planned, context = 'sample') {
  const byId = new Map();
  for (const pose of [...fixed, ...planned]) {
    const existing = byId.get(pose.photoId);
    if (!existing) { byId.set(pose.photoId, pose); continue; }
    // 跨组共享 photoId 必须同位姿；同一个 id 两个机位会让渲染与配置错位。
    if (existing.az !== pose.az || existing.el !== pose.el) {
      throw new Error(`${context} 的机位 ${pose.photoId} 在固定组与推荐组的 az/el 不同（${existing.az}/${existing.el} vs ${pose.az}/${pose.el}），无法按并集去重`);
    }
  }
  return [...byId.values()];
}

function assertViewBudget(originalCount, ids, kind, context) {
  if (originalCount + ids.length > MAX_TOTAL_VIEWS) {
    throw new Error(`${context} 的 ${kind} 配置视角合计 ${originalCount}+${ids.length}=${originalCount + ids.length} 超过 ${MAX_TOTAL_VIEWS} 上限（不静默丢机位）`);
  }
}

// ── 单样本：诊断 → 冻结 → 规划 → 原生 → 隔离渲染 → 冻结决策 → 评分 ─────────────

/**
 * 跑一个样本。任何接口 / 对齐 / 审计异常都向上抛，由调用者记成失败样本（绝不写成弃权）。
 */
export async function evaluateSample({ spec, catalog, d, sizes = RENDER_SIZES } = {}) {
  const id = spec.id;
  const order = [];
  const stage = (name) => { order.push(name); };
  const dims = validateDims(spec.dims, `${id} 的声明尺寸`);

  // 1) 诊断一次：只读照片 + 声明尺寸。
  stage('diagnose');
  const diagnosis = await d.diagnoseSample({ spec, catalog });
  const vh = diagnosis?.visualHull;
  const diagnosisMeta = validateVisualHull(vh, id);
  const model = vh.model;
  const grid = vh.grid;
  validateGridShape(grid, `${id} 的原网格`);
  const originalViews = originalViewDetails(grid);
  if (originalViews.length === 0) {
    throw new Error(`样本 ${id} 的网格没有原视角（grid.colorViews 为空）：补拍实验无从谈起（拒绝把缺输入当成弃权）`);
  }
  const baselineReport = validate(model, catalog, { seamAudit: true, motionAudit: true });
  if (!baselineReport.ok || baselineReport.errors.length) {
    throw new Error(`样本 ${id} 的基线 validate 未通过（${baselineReport.errors.map((e) => e.code).join(', ') || 'errors'}）`);
  }
  if (baselineReport.stats?.connectedComponents !== 1) {
    throw new Error(`样本 ${id} 的基线不是单连通（connectedComponents=${baselineReport.stats?.connectedComponents}）`);
  }
  const originalViewIds = originalViews.map((v) => v.photoId);

  // 2) 建索引 + 冻结候选（各一次）。
  const index = buildMultilayerIndex(catalog);
  stage('freeze');
  const frozen = validateFrozenPool(d.freezeRoundPool({ model, catalog, grid, index }), { context: id });
  const candidates = frozen.candidates;

  // 3) 规划：只给「物理有效 round」的白名单字段，不含分数/颜色/参考件。
  const plannerCandidates = candidates
    .filter((cand) => cand.physical?.valid === true && cand.kind === ROUND_KIND)
    .map((cand) => ({
      id: cand.id,
      kind: cand.kind,
      model: cand.model,
      removedIds: [...cand.removedIds],
      addedIds: [...cand.addedIds],
      physical: { valid: true, reasons: [...cand.physical.reasons] },
    }));
  const applicable = plannerCandidates.length > 0;
  let plan;
  if (applicable) {
    stage('plan');
    const planArgs = { model, catalog, grid, candidates: plannerCandidates };
    assertExactKeys(planArgs, PLAN_ARG_KEYS, `${id} 的规划输入`);
    assertNoReferenceLeak(planArgs, [spec.truth], `${id} 的规划输入`);
    plan = validateRoundPlan(d.planRoundRetakes(planArgs), { grid, context: id, budget: RETAKE_BUDGET });
  } else {
    plan = {
      fixed: [],
      planned: [],
      diagnostics: { applicable: false, reason: 'no-physically-valid-round-candidate', validRounds: 0, candidates: candidates.length },
    };
  }

  // 4) 真实原图原生分辨率（22-B）：原网格必须原样不变。
  stage('native');
  const manifest = typeof d.readPhotos === 'function' ? d.readPhotos(spec) : readJSON(spec.photos);
  const dir = resolvePath(spec.dir);
  const nativeArgs = { grid, manifest: photoManifestOf(manifest, { context: id }), dir };
  assertExactKeys(nativeArgs, NATIVE_ARG_KEYS, `${id} 的原生视图输入`);
  assertNoReferenceLeak(nativeArgs, [spec.truth], `${id} 的原生视图输入`);
  const native = validateNativeViews(await d.loadNativeRoundViews(nativeArgs), { grid, originalViews, context: id });
  const afterNative = originalViewDetails(grid);
  if (JSON.stringify(afterNative) !== JSON.stringify(originalViews)) {
    throw new Error(`样本 ${id} 的 22-B 改动了原网格 colorViews（原网格必须原样复用）`);
  }
  if (native.grid === grid) throw new Error(`样本 ${id} 的 22-B 直接返回原网格对象（必须是派生网格，不得原地改）`);

  // 5) 隔离渲染：只有这一步读参考模型，且只作为模拟场景。
  const fixedIds = plan.fixed.map((p) => p.photoId);
  const plannedIds = plan.planned.map((p) => p.photoId);
  const renderPoses = unionPoses(plan.fixed, plan.planned, id);
  const rendered = { [sizes.low]: [], [sizes.high]: [] };
  let truth = null;
  if (applicable) {
    assertViewBudget(originalViews.length, fixedIds, 'fixed', id);
    assertViewBudget(originalViews.length, plannedIds, 'planned', id);
    stage('readTruth:render');
    truth = validateTruth(d.readTruth(spec), spec, id);
    for (const size of [sizes.low, sizes.high]) {
      stage(`render:${size}`);
      const renderArgs = { model: truth, catalog, dims, poses: renderPoses, size, makeRetakeCamera: d.makeRetakeCamera };
      assertExactKeys(renderArgs, RENDER_ARG_KEYS, `${id} 的渲染输入`);
      if (renderArgs.model !== truth) throw new Error(`${id} 的渲染输入必须把参考模型作为唯一的 model（隔离渲染）`);
      rendered[size] = validateRenderedViews(await d.renderRetakeViews(renderArgs), {
        poses: renderPoses, size, context: `${id}@${size}`,
      });
    }
    assertSamePoseAcrossSizes(rendered[sizes.low], rendered[sizes.high], `${id} 的同机位`);
  }

  // 6) 配置网格：补拍只追加到原图网格，原视角顺序不变。
  const grids = { original: { grid, extra: [] }, native: { grid: native.grid, extra: [] } };
  for (const key of RETAKE_CONFIG_KEYS) {
    if (!applicable) { grids[key] = null; continue; }
    const kind = key.startsWith('fixed') ? 'fixed' : 'planned';
    const size = key.endsWith('320') ? sizes.low : sizes.high;
    const ids = new Set(kind === 'fixed' ? fixedIds : plannedIds);
    const extraViews = rendered[size].filter((v) => ids.has(v.photoId));
    if (extraViews.length !== ids.size) {
      throw new Error(`样本 ${id} 配置 ${key} 的补拍渲染不完整（需要 ${ids.size} 张，得到 ${extraViews.length} 张）`);
    }
    const derived = extendGrid(grid, extraViews);
    const viewsAfter = readColorViews(derived);
    if (viewsAfter.length !== originalViews.length + extraViews.length) {
      throw new Error(`样本 ${id} 配置 ${key} 的视角合计不符（${viewsAfter.length} ≠ ${originalViews.length}+${extraViews.length}）`);
    }
    if (JSON.stringify(viewsAfter.slice(0, originalViews.length).map((v) => v.photoId)) !== JSON.stringify(originalViewIds)) {
      throw new Error(`样本 ${id} 配置 ${key} 丢掉了原视角或改了顺序（补拍只能追加）`);
    }
    if (viewsAfter.length > MAX_TOTAL_VIEWS) {
      throw new Error(`样本 ${id} 配置 ${key} 的视角合计 ${viewsAfter.length} 超过 ${MAX_TOTAL_VIEWS} 上限`);
    }
    grids[key] = { grid: derived, extra: extraViews.map((v) => ({ photoId: v.photoId, size })) };
  }

  // 7) 逐一冻结决策：只把观测网格交给 22-C 的 replay。
  const decisions = {};
  for (const key of CONFIG_KEYS) {
    const cfg = grids[key];
    if (!cfg) continue;
    stage(`replay:${key}`);
    if (truth && cfg.grid === truth) throw new Error(`${id}/${key} 的观测网格就是参考件（越界输入）`);
    const result = frozen.replay(cfg.grid);
    decisions[key] = validateReplayShape(result, { model, context: `${id}/${key}` });
  }
  assertReplayStability({ pool: frozen, decisions, context: id });

  // 8) 全部决策冻结之后：runSample 做物理复验 + 独立评分。
  const configs = {};
  for (const key of CONFIG_KEYS) {
    const cfg = grids[key];
    if (!cfg) { configs[key] = null; continue; }
    stage(`score:${key}`);
    const scoring = {
      diagnoseSample: async () => ({
        visualHull: {
          enabled: true,
          degraded: false,
          model,
          grid: cfg.grid,
          voxelCount: diagnosisMeta.voxelCount,
          dimsSource: diagnosisMeta.dimsSource,
          strategyUsed: diagnosisMeta.strategyUsed,
        },
      }),
      readTruth: (s) => {
        stage(`readTruth:${key}`);
        if (!truth) truth = validateTruth(d.readTruth(s), spec, id);
        return truth;
      },
      compareLocalParts: d.compareLocalParts,
      evaluateAgainstGroundTruth: d.evaluateAgainstGroundTruth,
      runRoundSearch: (args) => {
        if (args?.model !== model) throw new Error(`样本 ${id}/${key} 的冻结决策与注入模型不一致（错回包 / 配置错位）`);
        if (args?.grid !== cfg.grid) throw new Error(`样本 ${id}/${key} 的冻结决策与注入网格不一致（错回包 / 配置错位）`);
        assertNoReferenceLeak({ model: args.model, grid: args.grid, index: args.index }, [spec.truth, truth], `${id}/${key} 的冻结回放`);
        stage(`frozen:${key}`);
        return decisions[key];
      },
      scoreRoundEvidence: () => { throw new Error(`样本 ${id} 的决策已冻结：评分阶段不得重新计算圆板证据`); },
      estimateRoundColors: () => { throw new Error(`样本 ${id} 的决策已冻结：评分阶段不得重新估计颜色`); },
    };
    configs[key] = await runSample({ spec: { ...spec, dims }, catalog, deps: scoring });
  }

  const retakeReport = renderPoses.map((pose) => ({
    photoId: pose.photoId,
    az: pose.az,
    el: pose.el,
    dir: rendered[sizes.low].find((v) => v.photoId === pose.photoId)?.cam?.dir?.slice(0, 3) ?? null,
    dirHigh: rendered[sizes.high].find((v) => v.photoId === pose.photoId)?.cam?.dir?.slice(0, 3) ?? null,
    method: rendered[sizes.low].find((v) => v.photoId === pose.photoId)?.method ?? null,
  }));

  return {
    id,
    ok: true,
    source: sourceOf(spec),
    diagnosis: diagnosisMeta,
    order,
    applicability: { applicable, reason: applicable ? null : 'no-physically-valid-round-candidate' },
    plan: {
      budget: RETAKE_BUDGET,
      fixed: plan.fixed,
      planned: plan.planned,
      union: retakeReport,
      diagnostics: stripHeavy(plan.diagnostics),
    },
    nativeDetails: native.details,
    views: {
      original: originalViews,
      retake: retakeReport,
    },
    render: {
      sizes: [sizes.low, sizes.high],
      samePoses: applicable,
      poses: retakeReport.map((p) => ({ photoId: p.photoId, az: p.az, el: p.el })),
    },
    decisions: Object.fromEntries(CONFIG_KEYS.filter((k) => decisions[k]).map((k) => [k, summarizeDecision(decisions[k])])),
    configs,
  };
}

function summarizeDecision(decision) {
  return {
    selectedId: decision.selectedId,
    attempted: decision.stats.attempted,
    valid: decision.stats.valid,
    ordinary: decision.stats.ordinary,
    repair: decision.stats.repair,
    errors: decision.stats.errors.length,
    candidateIds: decision.candidates.map((c) => c.id),
  };
}

const FAILED_SAMPLE = (spec, error) => ({
  id: spec.id, ok: false, source: sourceOf(spec), error,
});

// ── 汇总（分母严格分开）──────────────────────────────────────────────────────

const emptyRound = () => ({
  roundRows: 0, roundValid: 0, roundSupported: 0, roundUnsupported: 0, roundContradicted: 0,
  // 几何实测与「支持」分开：measured>0 只是「这台相机真的量到了角隙样本」，weak / contradicts 也算实测。
  roundMeasured: 0, roundMeasuredTwoViews: 0,
  roundAdopted: 0, roundNetPositiveSupported: 0, roundNetPositiveUnsupported: 0,
});

/** 单位化方向；零向量或非三元数值返回 null。 */
function unitDir(dir) {
  if (!Array.isArray(dir) || dir.length < 3 || !dir.slice(0, 3).every(isFiniteNumber)) return null;
  const n = Math.hypot(dir[0], dir[1], dir[2]);
  return n > 0 ? [dir[0] / n, dir[1] / n, dir[2] / n] : null;
}

/** 注册机位方向表：优先用网格真实机位（result.views[].dir），没有就退回 21-A 视角自带的 dir。 */
function registeredDirs(result) {
  const map = new Map();
  for (const view of Array.isArray(result?.views) ? result.views : []) {
    if (typeof view?.photoId !== 'string' || !view.photoId) continue;
    const dir = unitDir(view.dir);
    if (dir) map.set(view.photoId, dir);
  }
  return map;
}

/** 21-A 的逐视角里真正量到点的机位（measured 大于 0，weak / contradicts 都算）。 */
function measuredViewsOf(row, dirById) {
  const views = Array.isArray(row?.evidence?.views) ? row.evidence.views : [];
  const out = [];
  for (const view of views) {
    if (!view || typeof view.photoId !== 'string' || !view.photoId) continue;
    const measured = Number(view.measured);
    if (!Number.isFinite(measured) || measured <= 0) continue;
    const dir = dirById.get(view.photoId) ?? unitDir(view.dir);
    if (!dir) continue;
    out.push({ photoId: view.photoId, dir });
  }
  return out;
}

/** 至少两非共线机位（按实际注册方向 abs(dot) <= 0.9）。 */
function hasIndependentPair(measured) {
  for (let i = 0; i < measured.length; i++) {
    for (let j = i + 1; j < measured.length; j++) {
      const a = measured[i].dir;
      const b = measured[j].dir;
      const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
      if (dot <= 0.9 + 1e-9) return true;
    }
  }
  return false;
}

export function roundEvidenceOf(result) {
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  const dirById = registeredDirs(result);
  const out = emptyRound();
  for (const row of rows) {
    if (row?.kind !== ROUND_KIND) continue;
    out.roundRows++;
    if (row.physicalValid !== true) continue;
    out.roundValid++;
    const supported = row.evidence?.supported === true;
    if (supported) out.roundSupported++;
    else out.roundUnsupported++;
    // 几何实测：只要有任一台真实机位量到点（weak / contradicts 也算），独立于「支持」。
    const measured = measuredViewsOf(row, dirById);
    if (measured.length >= 1) out.roundMeasured++;
    if (hasIndependentPair(measured)) out.roundMeasuredTwoViews++;
    if (Array.isArray(row.evidence?.views) && row.evidence.views.some((v) => v && v.state === 'contradicts')) {
      out.roundContradicted++;
    }
    if (row.adopted === true) out.roundAdopted++;
    const net = row.parts?.netMatches;
    if (isFiniteNumber(net) && net > 0) {
      if (supported) out.roundNetPositiveSupported++;
      else out.roundNetPositiveUnsupported++;
    }
  }
  return out;
}

function mergeRound(target, add) {
  for (const key of Object.keys(emptyRound())) target[key] = (target[key] ?? 0) + (Number(add?.[key]) || 0);
  return target;
}

const emptyColor = () => ({
  addedParts: 0, suggestions: 0, unknown: 0, unsupportedSuggested: 0, supportedSuggestions: 0,
  geometryMatches: 0, geometryWithSuggestion: 0, geometrySupported: 0, correct: 0, supportedCorrect: 0,
});

function colorOf(result) {
  const c = result?.summary?.color ?? {};
  const out = emptyColor();
  for (const key of Object.keys(out)) out[key] = Number(c[key]) || 0;
  return out;
}

function totalViewsOf(result) {
  return Array.isArray(result?.views) ? result.views.length : 0;
}

function configAggregate(okSamples, key) {
  const rows = okSamples.filter((s) => s.configs?.[key]);
  const n = rows.length;
  const sum = (fn) => rows.reduce((acc, s) => acc + (Number(fn(s.configs[key], s)) || 0), 0);
  const round = rows.reduce((acc, s) => mergeRound(acc, roundEvidenceOf(s.configs[key])), emptyRound());
  const color = rows.reduce((acc, s) => {
    const c = colorOf(s.configs[key]);
    for (const k of Object.keys(acc)) acc[k] += c[k];
    return acc;
  }, emptyColor());
  const categories = {};
  for (const name of ['ordinary', 'shape', 'variant', 'round', 'other']) {
    const bucket = rows.reduce((acc, s) => {
      const b = s.configs[key].summary?.categories?.[name] ?? {};
      acc.total += Number(b.total) || 0;
      acc.valid += Number(b.valid) || 0;
      acc.netPositive += Number(b.netPositive) || 0;
      acc.adopted += Number(b.adopted) || 0;
      return acc;
    }, { total: 0, valid: 0, netPositive: 0, adopted: 0 });
    categories[name] = bucket;
  }
  return {
    key,
    samples: n,
    viewsSum: sum((r) => totalViewsOf(r)),
    attempted: sum((r) => r.stats?.attempted),
    valid: sum((r) => r.stats?.valid),
    adopted: sum((r) => (r.selectedId === null ? 0 : 1)),
    selectedNetSum: sum((r) => r.selectedNet),
    // 明示区分：池净正 = 物理有效候选里净增>0 的行数（runSample 的 summary）；选中净正 = 实际模型净增>0 的样本数。
    poolNetPositive: sum((r) => r.summary?.netPositive),
    poolNetZero: sum((r) => r.summary?.netZero),
    poolNetNegative: sum((r) => r.summary?.netNegative),
    adoptedNetPositive: sum((r) => (Number(r.selectedNet) > 0 ? 1 : 0)),
    adoptedNetZero: sum((r) => (Number(r.selectedNet) === 0 ? 1 : 0)),
    adoptedNetNegative: sum((r) => (Number(r.selectedNet) < 0 ? 1 : 0)),
    delta: Object.fromEntries(METRIC_KEYS.map((k) => [k, sum((r, s) => (s.configs[key].delta?.[k] ?? 0))])),
    deltaDenominator: n,
    round,
    categories,
    color: {
      ...color,
      coverage: ratio(color.suggestions, color.addedParts),
      suggestionAccuracy: ratio(color.correct, color.geometryWithSuggestion),
      supportedAccuracy: ratio(color.supportedCorrect, color.geometrySupported),
      matchedSuggestionCoverage: ratio(color.geometryWithSuggestion, color.geometryMatches),
    },
  };
}

function pairCompare(okSamples, aKey, bKey) {
  const pairs = okSamples.filter((s) => s.configs?.[aKey] && s.configs?.[bKey]);
  const n = pairs.length;
  const sumNet = pairs.reduce((acc, s) => acc + (Number(s.configs[bKey].selectedNet) - Number(s.configs[aKey].selectedNet)), 0);
  const metrics = {};
  for (const k of METRIC_KEYS) {
    metrics[k] = n
      ? round4(pairs.reduce((acc, s) => acc + (Number(s.configs[bKey].selectedMetrics?.[k]) - Number(s.configs[aKey].selectedMetrics?.[k])), 0))
      : null;
  }
  return {
    a: aKey,
    b: bKey,
    paired: n,
    selectedNetDeltaSum: n ? sumNet : null,
    better: pairs.filter((s) => s.configs[bKey].selectedNet > s.configs[aKey].selectedNet).length,
    same: pairs.filter((s) => s.configs[bKey].selectedNet === s.configs[aKey].selectedNet).length,
    worse: pairs.filter((s) => s.configs[bKey].selectedNet < s.configs[aKey].selectedNet).length,
    metrics,
  };
}

/**
 * 跑整套离线评测。外部依赖可注入（`deps`），便于在 22-A/22-B/22-C 尚未就位时做合成测试。
 * 单样本失败记为 `samples[id].ok === false` 并计入 `summary.failed`；参数 / 模块级失败直抛。
 */
export async function runRoundRetakesEval({
  models = null, specs = null, catalog = null, deps = null,
  sizes = RENDER_SIZES, now = () => new Date().toISOString(), command = null,
} = {}) {
  const chosen = specs ?? selectSpecs(models);
  if (!Array.isArray(chosen) || chosen.length === 0) {
    throw new Error('样本集合为空集：没有任何模型可评估（--models 至少给一个已知 id）');
  }
  const cat = catalog ?? loadSuiteCatalog();
  const d = deps ?? await defaultDeps();
  for (const key of REQUIRED_DEPS) {
    if (typeof d[key] !== 'function') {
      const mod = RETAKE_MODULES.find((m) => m.export === key);
      throw new Error(`运行依赖缺少函数 ${key}${mod ? `（${mod.file} 未就位或未导出 ${key}）` : '（运行依赖未注入）'}`);
    }
  }

  const startedAt = Date.now();
  const samples = {};
  const failed = [];
  for (const spec of chosen) {
    try {
      samples[spec.id] = await evaluateSample({ spec, catalog: cat, d, sizes });
    } catch (err) {
      failed.push(spec.id);
      samples[spec.id] = FAILED_SAMPLE(spec, String(err?.message ?? err));
    }
  }

  const okSamples = Object.values(samples).filter((s) => s.ok === true);
  const configs = {};
  for (const key of CONFIG_KEYS) configs[key] = configAggregate(okSamples, key);
  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: now(),
    elapsedMs: Date.now() - startedAt,
    command,
    models: chosen.map((s) => s.id),
    budget: { retakeFixed: RETAKE_BUDGET, retakePlanned: RETAKE_BUDGET, maxTotalViews: MAX_TOTAL_VIEWS, sizes: [sizes.low, sizes.high] },
    offlineLimits: [...LIMITS],
    summary: {
      samples: chosen.length,
      scored: okSamples.length,
      failed,
      applicable: okSamples.filter((s) => s.applicability?.applicable === true).length,
      inapplicable: okSamples.filter((s) => s.applicability?.applicable !== true).map((s) => s.id),
      configs,
      pairs: {
        originalVsNative: pairCompare(okSamples, 'original', 'native'),
        fixed320VsFixed1280: pairCompare(okSamples, 'fixed320', 'fixed1280'),
        planned320VsPlanned1280: pairCompare(okSamples, 'planned320', 'planned1280'),
        fixed320VsPlanned320: pairCompare(okSamples, 'fixed320', 'planned320'),
        fixed1280VsPlanned1280: pairCompare(okSamples, 'fixed1280', 'planned1280'),
      },
    },
    samples,
  };
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── Markdown / stdout（纯函数，零 I/O）───────────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report)) throw new Error('report 必须是 runRoundRetakesEval 的返回');
  if (!isPlainObject(report.samples) || Object.keys(report.samples).length === 0) {
    throw new Error('报告样本为空集：没有可渲染的模型结果');
  }
}

const CONFIG_LABEL = Object.freeze({
  original: '原图（低分辨率原视角）',
  native: '原生分辨率原视角',
  fixed320: '固定三张 @320',
  fixed1280: '固定三张 @1280',
  planned320: '智能三张 @320',
  planned1280: '智能三张 @1280',
});

const ratioCell = (num, den) => (den > 0 ? `${fmt(round4(num / den))}（${fmt(num, 0)}/${fmt(den, 0)}）` : 'null（分母 0）');

function configRow(sample, key) {
  const r = sample.configs?.[key];
  if (!r) return `| \`${escapeCell(sample.id)}\` | ${CONFIG_LABEL[key]} | —（不适用） | — | — | — | — | — | — | — |`;
  const net = r.selectedNet;
  return `| \`${escapeCell(sample.id)}\` | ${CONFIG_LABEL[key]} | ${fmt(totalViewsOf(r), 0)} | `
    + `${r.selectedId ? `\`${escapeCell(r.selectedId)}\`` : '（保持基线）'} | ${fmt(net, 0)} | `
    + `${fmt(r.selectedMetrics?.partOnly)} | ${fmt(r.selectedMetrics?.partColor)} | `
    + `${fmt(r.selectedMetrics?.connection)} | ${fmt(r.selectedMetrics?.position)} |`;
}

export function formatRoundRetakeMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const okSamples = samples.filter((s) => s.ok === true);
  const failed = report.summary?.failed ?? [];
  const lines = [];
  lines.push(`# Phase 22-D 圆板补拍离线评测（${(report.models || []).map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  lines.push(`- 评分成功：${okSamples.length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push(`- 预算：固定 ${report.budget?.retakeFixed ?? RETAKE_BUDGET} + 推荐 ${report.budget?.retakePlanned ?? RETAKE_BUDGET} 张；`
    + `每配置原视角 + 补拍 ≤ ${report.budget?.maxTotalViews ?? MAX_TOTAL_VIEWS}；渲染 ${(report.budget?.sizes || [320, 1280]).join(' / ')}（均真实渲染）`);
  lines.push(`- 可规划样本：${report.summary?.applicable ?? 0}；无物理有效圆板（只跑原图/原生）：`
    + `${(report.summary?.inapplicable || []).length ? (report.summary.inapplicable).map((x) => `\`${x}\``).join(' / ') : '无'}`);
  lines.push('');
  lines.push('> 口径：诊断 / 候选 / 规划 / 冻结各一次；参考件只出现在隔离渲染与决策冻结之后的离线评分。');
  lines.push('> 补拍是**模拟渲染**（用参考模型当场景），不是实拍；零提升与零圆板是正常结果。');
  lines.push('');

  lines.push('## 原图像素与实际机位');
  lines.push('');
  lines.push('| 样本 | photoId | 像素 | az | el | roll | cam.dir（物体→相机） |');
  lines.push('|---|---|---|---:|---:|---:|---|');
  for (const s of okSamples) {
    for (const v of s.views?.original || []) {
      lines.push(`| \`${escapeCell(s.id)}\` | \`${escapeCell(v.photoId)}\` | ${v.w ?? '—'}×${v.h ?? '—'} | `
        + `${fmt(v.az, 1)} | ${fmt(v.el, 1)} | ${fmt(v.roll, 1)} | \`${(v.dir || []).map((x) => Number(x).toFixed(3)).join(', ') || '—'}\` |`);
    }
  }
  lines.push('');
  lines.push('- 像素是原照片的**实际边长**（B 原生分辨率之前的观测分辨率）；机位是 `grid.colorViews[i].cam.dir`（单位向量，从物体指向相机）。');
  lines.push('- 合成样本（小屋 / 机甲）原图本就 320，原生分辨率不会凭空变高；灯笼为真实照片。');
  lines.push('');

  lines.push('## 原生分辨率（22-B）逐照片明细');
  lines.push('');
  lines.push('| 样本 | photoId | 原图（工作图） | 原生输出 | 原文件(sourceSize) | 是否变化 |');
  lines.push('|---|---|---|---|---|---|');
  for (const s of okSamples) {
    for (const d of s.nativeDetails || []) {
      const src = Array.isArray(d.sourceSize) ? `${d.sourceSize[0]}×${d.sourceSize[1]}` : '—';
      lines.push(`| \`${escapeCell(s.id)}\` | \`${escapeCell(d.photoId)}\` | ${d.original[0]}×${d.original[1]} | `
        + `${d.native[0]}×${d.native[1]} | ${src} | ${d.changed ? '是' : '否（原样复用）'} |`);
    }
  }
  lines.push('');
  lines.push('- `original` 是原工作图尺寸，`native` 是输出尺寸；真实高分原片允许 `native > original`，原图没有更多像素就原样复用，严禁插值放大。');
  lines.push('- `sourceSize`（若 B 给出）是方向变换后原文件的物理尺寸，本工具原样保留、不参与任何决策；只校验回包结构与一致性，不验证磁盘像素。');
  lines.push('');

  lines.push('## 补拍机位（固定三张 / 智能三张，两分辨率同一机位）');
  lines.push('');
  lines.push('| 样本 | 适用 | 固定 | 推荐 | 去重渲染 | 320/1280 方向一致 |');
  lines.push('|---|---|---|---|---:|---|');
  for (const s of okSamples) {
    const fmtPoses = (list) => (list?.length ? list.map((p) => `\`${escapeCell(p.photoId)}\` (${p.az}°,${p.el}°)`).join('<br>') : '—');
    lines.push(`| \`${escapeCell(s.id)}\` | ${s.applicability?.applicable ? '是' : `否（${escapeCell(s.applicability?.reason ?? '—')}）`} | `
      + `${fmtPoses(s.plan?.fixed)} | ${fmtPoses(s.plan?.planned)} | ${fmt((s.render?.poses || []).length, 0)} | `
      + `${s.applicability?.applicable ? '是' : '—'} |`);
  }
  lines.push('');
  lines.push('- 固定三张与推荐三张按 `photoId` 去重后各分辨率**分别真实渲染**；同一机位在两个分辨率下相机方向必须一致（不同机位直接失败）。');
  lines.push('');

  lines.push('## 每样本 × 配置：候选池、采纳与四指标（每行 = 一个样本的一个配置）');
  lines.push('');
  lines.push('| 样本 | 配置 | 视角数 | 采纳 | 净增 | Part-only | Part+Color | Connection | Position |');
  lines.push('|---|---|---:|---|---:|---:|---:|---:|---:|');
  for (const s of okSamples) for (const key of CONFIG_KEYS) lines.push(configRow(s, key));
  lines.push('');
  lines.push('- 未采纳时净增必须为 0（弃权不得换模型）；四指标是 `selectedMetrics`，不是相对基线的差。');
  lines.push('- `—（不适用）`：该样本没有物理有效圆板候选，四个补拍配置为 null（理由见上）。');
  lines.push('');

  lines.push('## 每配置汇总（分母 = 该配置下成功评分的样本数；候选计数是该配置自己的池）');
  lines.push('');
  lines.push('| 配置 | 样本数 | 视角合计 | 池尝试 | 池物理有效 | 池净正候选 | 采纳样本 | 选中净增合计 | 选中 净正/零/负 | ΔPart-only | ΔPart+Color | ΔConnection | ΔPosition |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---:|---:|---:|');
  for (const key of CONFIG_KEYS) {
    const c = report.summary.configs[key];
    lines.push(`| ${CONFIG_LABEL[key]} | ${fmt(c.samples, 0)} | ${fmt(c.viewsSum, 0)} | ${fmt(c.attempted, 0)} | ${fmt(c.valid, 0)} | `
      + `${fmt(c.poolNetPositive, 0)} | ${fmt(c.adopted, 0)} | ${fmt(c.selectedNetSum, 0)} | `
      + `${fmt(c.adoptedNetPositive, 0)} / ${fmt(c.adoptedNetZero, 0)} / ${fmt(c.adoptedNetNegative, 0)} | `
      + `${fmt(c.delta.partOnly)} | ${fmt(c.delta.partColor)} | ${fmt(c.delta.connection)} | ${fmt(c.delta.position)} |`);
  }
  lines.push('');
  lines.push('- **池净正候选** = 该配置自己的候选池里物理有效且净增>0 的行数（`summary.netPositive`）；**选中净增合计/选中净正** = 实际选中模型相对基线的净增；两者分母不同，不得互相换算。');
  lines.push('- Δ 四指标 = 选中者 − 基线，按该配置成功评分的样本求和；样本数不同则不同配置的绝对值不可直接比较。');
  lines.push('');

  lines.push('## 配对比较（只使用两侧都成功的样本）');
  lines.push('');
  lines.push('| 比较 | 配对样本 | 净增差（后−前）合计 | 更好 / 相同 / 更差 | ΔPart-only | ΔPart+Color | ΔConnection | ΔPosition |');
  lines.push('|---|---:|---:|---|---:|---:|---:|---:|');
  const pairs = report.summary.pairs || {};
  const pairDesc = {
    originalVsNative: '原图 → 原生分辨率',
    fixed320VsFixed1280: '固定三张：320 → 1280（同机位）',
    planned320VsPlanned1280: '智能三张：320 → 1280（同机位）',
    fixed320VsPlanned320: '同预算 @320：固定 → 智能',
    fixed1280VsPlanned1280: '同预算 @1280：固定 → 智能',
  };
  for (const [name, p] of Object.entries(pairs)) {
    lines.push(`| ${pairDesc[name] ?? name} | ${fmt(p.paired, 0)} | `
      + `${p.paired ? fmt(p.selectedNetDeltaSum, 0) : 'null（无配对）'} | `
      + `${p.paired ? `${p.better} / ${p.same} / ${p.worse}` : '—'} | `
      + `${fmt(p.metrics?.partOnly)} | ${fmt(p.metrics?.partColor)} | ${fmt(p.metrics?.connection)} | ${fmt(p.metrics?.position)} |`);
  }
  lines.push('');
  lines.push('- 净增差按「后 − 前」配对求和；没有配对样本时记 null，不写 0 冒充。');
  lines.push('');

  lines.push('## 有效圆板：几何可测 / 支持 / 反证（只计物理有效 round）');
  lines.push('');
  lines.push('| 样本 | 配置 | round 行 | 物理有效 | 几何实测(≥1) | 两非共线可测 | 受支持 | 未受支持 | 其中视角级强反证 | 采纳 | 受支持且净正 | 未受支持但净正 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of okSamples) {
    for (const key of CONFIG_KEYS) {
      const r = s.configs?.[key];
      if (!r) continue;
      const e = roundEvidenceOf(r);
      if (e.roundRows === 0) continue;
      lines.push(`| \`${escapeCell(s.id)}\` | ${CONFIG_LABEL[key]} | ${e.roundRows} | ${e.roundValid} | ${e.roundMeasured} | `
        + `${e.roundMeasuredTwoViews} | ${e.roundSupported} | ${e.roundUnsupported} | ${e.roundContradicted} | `
        + `${e.roundAdopted} | ${e.roundNetPositiveSupported} | ${e.roundNetPositiveUnsupported} |`);
    }
  }
  lines.push('');
  lines.push('- 「几何实测(≥1)」= 21-A 某视角 measured 大于 0（weak / contradicts 也算）；「两非共线可测」= 其中至少两条按实际注册方向 abs(dot) ≤ 0.9。两者都不是「支持」。');
  lines.push('- 「受支持」= 21-A 判支持且给出至少两条真实非共线 photoId；「视角级强反证」= 某视角 `state === \'contradicts\'`。');
  lines.push('- 物理无效的圆板只计入 round 行、不计入有效/实测/支持/净正；「未受支持但净正」是真实拒绝而非收益证据。');
  lines.push('');

  lines.push('## 颜色建议（几何命中后独立对照真值；分母为空记 null）');
  lines.push('');
  lines.push('| 样本 | 配置 | 有效圆板新增件 | 有数值建议 | 未知(null) | 未受支持建议 | 受支持建议 | 覆盖率 | 几何匹配 | 其中有建议 | 建议正确 | 建议正确率 | 受支持正确率 | 匹配件建议覆盖 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---|---:|---:|---:|---|---|---|');
  for (const s of okSamples) {
    for (const key of CONFIG_KEYS) {
      const r = s.configs?.[key];
      if (!r) continue;
      const c = r.summary?.color;
      if (!c || (c.addedParts === 0 && c.geometryMatches === 0)) continue;
      lines.push(`| \`${escapeCell(s.id)}\` | ${CONFIG_LABEL[key]} | ${fmt(c.addedParts, 0)} | ${fmt(c.suggestions, 0)} | `
        + `${fmt(c.unknown, 0)} | ${fmt(c.unsupportedSuggested, 0)} | ${fmt(c.supportedSuggestions, 0)} | `
        + `${ratioCell(c.suggestions, c.addedParts)} | ${fmt(c.geometryMatches, 0)} | ${fmt(c.geometryWithSuggestion, 0)} | `
        + `${fmt(c.correct, 0)} | ${ratioCell(c.correct, c.geometryWithSuggestion)} | `
        + `${ratioCell(c.supportedCorrect, c.geometrySupported)} | ${ratioCell(c.geometryWithSuggestion, c.geometryMatches)} |`);
    }
  }
  lines.push('');
  lines.push('- 只统计物理有效 round 的新增件；`unknown(null)` 是合法未知，缺行 / 重复 / 多出会显式失败。');
  lines.push('- 建议正确率分母 = 有数值建议且几何命中 truthId 的新增件；几何匹配总数独立于是否给出建议。');
  lines.push('');

  lines.push('## 模拟与实拍局限');
  lines.push('');
  for (const note of report.offlineLimits || LIMITS) lines.push(`- ${note}`);
  lines.push('');

  return `${lines.join('\n')}\n`;
}

export function formatStdoutSummary(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const failed = report.summary?.failed ?? [];
  const ok = samples.filter((s) => s.ok === true);
  const lines = [];
  lines.push(`Phase 22-D 圆板补拍离线评测：${(report.models || []).join(' / ')}`);
  lines.push(`- 评分成功：${ok.length} / ${samples.length}${failed.length ? `；失败：${failed.join('、')}` : ''}`);
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`- ${s.id}：**失败** ${s.error}`); continue; }
    const parts = [];
    for (const key of CONFIG_KEYS) {
      const r = s.configs?.[key];
      if (!r) { parts.push(`${key}=null`); continue; }
      parts.push(`${key}=${r.selectedId ?? '基线'}(净增 ${fmt(r.selectedNet, 0)})`);
    }
    lines.push(`- ${s.id}：可规划=${s.applicability?.applicable ? '是' : '否'}；${parts.join('，')}`);
  }
  const fixed = report.summary.configs.fixed1280;
  const planned = report.summary.configs.planned1280;
  lines.push(`- @1280 固定 vs 智能：净增合计 ${fmt(fixed.selectedNetSum, 0)} vs ${fmt(planned.selectedNetSum, 0)}（配对样本 ${fixed.samples}/${planned.samples}）`);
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
    fs.writeFileSync(target, formatRoundRetakeMarkdown(report), 'utf8');
    written.push(target);
  }
  return written;
}

function commandOf(args) {
  const parts = ['node', 'tools/eval-round-retakes.mjs', '--suite'];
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
      if (!args.suite) throw new Error('缺少 --suite：本工具只支持离线评测套件模式（见 --help）');
      const report = await runRoundRetakesEval({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-round-retakes: ${String(err?.message || err)}`);
    process.exitCode = 2;
  }
}
