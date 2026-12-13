#!/usr/bin/env node
/**
 * @fileoverview Phase 23-E 离线评测：圆板「真正局部特写 + 内部轮廓 + 材质风险」五配置对照。
 *
 * ── 它做什么（每样本）────────────────────────────────────────────────────────
 *  1. `diagnoseSample` **一次**：只用照片 + 声明尺寸，取 `visualHull.model + grid` 作原始基线
 *     （Phase 21 original 配置的唯一来源）。
 *  2. 建一次多层索引，调用 22-C `freezeRoundPool` **一次** 冻结原始候选池与 `replay`。注入的
 *     `scoreRoundEvidence` / `estimateRoundColors` 是**按观测网格分发的薄路由器**（WeakMap），
 *     同一个池被五个配置共用，绝不重复生成候选。
 *  3. 只把「物理有效 round」的白名单字段交给 22-A `planRoundRetakes`，取 `planned` 三张；
 *     再把同一批白名单候选 + 三个 planned 机位交给 23-A `planRoundCloseups` 得到 `shots`。
 *     没有物理有效圆板时：只跑 original，其余四配置显式 `null`，`shots=[]`（共同约定）。
 *  4. 计划完全确定**之后**才独立渲染参考（只有这一步读参考模型）：
 *     · 全景：真实 `renderRetakeViews` + `makeRetakeCamera`，三个 planned 机位 @1280；
 *     · 特写：23-D `renderRoundCloseups`，同一批机位、同一方向、@1280。
 *     两路各三张；特写输出的相机中心/方向/半幅/zoom/像素边长必须与计划逐张一致。
 *     参考件只作为模拟场景，绝不进入规划、决策、视图选择与排序。
 *  5. 用 `extendGrid` 把渲染视图追加到**原图网格**（原视角全部保留，合计 ≤ 8）：
 *     original=原图，wide=原图+全景三张，closeup=原图+特写三张（原始 21-A/21-B），
 *     internal=同特写像素 + 23-B + 旧 21-B，guarded=同特写像素 + 23-B + 23-C。
 *     内部/风险组用**派生 view 副本**构成各自的网格对象，靠 WeakMap 识别分组。
 *  6. 逐一 `frozen.replay(observationGrid)` 冻结五个配置的全部决策，然后审计：
 *     回包形状、候选池同池同序、非圆板行与旧赢家不漂、视角预算、原机位保序、相机与像素对齐。
 *  7. 全部决策固化之后，才用 21-D `runSample`（注入「含各自 grid 的诊断」+「已冻结回包」）
 *     做物理复验、`compareLocalParts`、`readTruth` 与四指标评分。评分阶段注入的
 *     21-A/21-B/23-B/23-C 一旦被调用即显式失败（不得重算）。
 *
 * ── 诚实性铁律 ──────────────────────────────────────────────────────────────
 *  · 错误不是弃权：模块缺失、回包形状不符、机位错位/漂移、未按计划渲染、相机或像素不符、
 *    不同池、错误归因、视角超限、评分缺漏——一律样本失败、退出码非 0。
 *  · 零提升与零圆板是正常结果：无物理有效 round 时只跑 original（其余 null），exit 0。
 *  · 预测与实测分开：`plan.diagnostics` / A 的 `coveredIds` 是**几何预测**；渲染掩膜、像素边长、
 *    21-A/23-B 的 `measured` 计数是**实测**。两者不合并成大数。
 *  · 模拟与实拍分开：补拍与特写全部是「用参考模型无头渲染」的**模拟**照片，不是实拍。
 *  · 分母空记 null：覆盖率 / 建议准确率 / 配对差在分母为 0 时给 null，不写 0 冒充。
 *  · 风险降级只统计「原建议 supported=true 且带色号 → 风险组 supported!=true」的件，并按真值
 *    几何命中拆成 正确（被误伤）/ 错误（成功拦截）/ 不可核实（没有几何命中）。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/eval-round-closeups.mjs --suite --json out/phase23/report.json --md out/phase23/report.md
 *   node tools/eval-round-closeups.mjs --suite --models lantern,cottage
 *   node tools/eval-round-closeups.mjs --help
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
import { runSample } from './eval-round-search.mjs';
import {
  validateFrozenPool, validateRoundPlan, validateRenderedViews, validateReplayShape, assertReplayStability,
  assertNoReferenceLeak, RETAKE_BUDGET, MAX_TOTAL_VIEWS,
} from './eval-round-retakes.mjs';
import { extendGrid } from './eval-retakes.mjs';
import { compareLocalParts } from './local-part-truth.mjs';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';

export const REPORT_SCHEMA = 'brickkit-phase23-round-closeups-eval/1';

/** 五个配置（顺序固定；JSON 键顺序即此顺序）。 */
export const CONFIG_KEYS = Object.freeze(['original', 'wide', 'closeup', 'internal', 'guarded']);
/** 需要特写渲染的四个配置：无物理有效圆板时一律 null。 */
export const CLOSEUP_CONFIG_KEYS = Object.freeze(['wide', 'closeup', 'internal', 'guarded']);

/** 全景与特写统一分辨率：两边都是真实渲染，禁止放大插值冒充。 */
export const CLOSEUP_SIZE = 1280;
/** 每配置原视角 + 补拍合计 ≤ 8（沿用 21-A/22-C 的观测上限）。 */
export const MAX_CLOSEUP_VIEWS = MAX_TOTAL_VIEWS;
const ROUND_KIND = 'round';

/** 23-E 动态加载的同事模块（文件 → 导出 → 用途）。 */
export const CLOSEUP_MODULES = Object.freeze([
  Object.freeze({ file: 'round-retake-planner.mjs', export: 'planRoundRetakes', label: '22-A 圆板补拍规划' }),
  Object.freeze({ file: 'round-retake-search.mjs', export: 'freezeRoundPool', label: '22-C 圆板候选冻结与复放' }),
  Object.freeze({ file: 'round-closeup-plan.mjs', export: 'planRoundCloseups', label: '23-A 局部特写机位规划' }),
  Object.freeze({ file: 'round-internal-evidence.mjs', export: 'scoreRoundInternal', label: '23-B 内部弧边证据' }),
  Object.freeze({ file: 'round-material.mjs', export: 'estimateRoundMaterialColors', label: '23-C 材质透明风险' }),
  Object.freeze({ file: 'round-closeup-render.mjs', export: 'renderRoundCloseups', label: '23-D 真实局部特写渲染' }),
]);

const REQUIRED_DEPS = Object.freeze([
  'diagnoseSample', 'readTruth', 'compareLocalParts', 'evaluateAgainstGroundTruth',
  'freezeRoundPool', 'planRoundRetakes', 'planRoundCloseups', 'scoreRoundInternal',
  'estimateRoundMaterialColors', 'renderRoundCloseups',
  'scoreRoundEvidence', 'estimateRoundColors', 'renderRetakeViews', 'makeRetakeCamera',
]);

/** 规划入参白名单（22-A）。 */
const RETAKE_PLAN_ARG_KEYS = Object.freeze(['model', 'catalog', 'grid', 'candidates']);
/** 特写规划入参白名单（23-A）：比 22-A 多 `poses` 与 `size`。 */
const CLOSEUP_PLAN_ARG_KEYS = Object.freeze(['model', 'catalog', 'grid', 'candidates', 'poses', 'size']);
/** 全景渲染入参白名单（沿用 retake-render 的隔离渲染口径）。 */
const WIDE_RENDER_ARG_KEYS = Object.freeze(['model', 'catalog', 'dims', 'poses', 'size', 'makeRetakeCamera']);
/** 特写入参白名单（23-D）：`shots` 只带必要相机字段，不含 coveredIds / 候选 / 参考件。 */
const CLOSEUP_RENDER_ARG_KEYS = Object.freeze(['model', 'catalog', 'dims', 'shots']);
/** 传给 23-D 的单张 shot 允许的字段。 */
const SHOT_RENDER_KEYS = Object.freeze(['photoId', 'az', 'el', 'size', 'cam', 'zoom']);
/** 相机对象允许的字段。 */
const CAM_KEYS = Object.freeze(['cx', 'cy', 'cz', 'hw', 'hh', 'dir', 'u_axis', 'v_axis']);

/** 离线口径与局限（JSON 与 Markdown 同源）。 */
export const LIMITS = Object.freeze([
  '特写与全景补拍图都是**模拟**：用参考模型在无头 Chromium 里按固定正交相机真实渲染，作为「如果真去补拍/真做特写会看到什么」的替身；不是实拍，不能外推为真实拍摄收益。',
  'original = Phase 21 原图基线；wide = Phase 22 planned@1280 全景三张；closeup = 同三方向真实特写三张 + 原始 21-A/21-B；internal = 同特写像素 + 23-B + 旧 21-B；guarded = 同特写像素 + 23-B + 23-C。',
  '五个配置共用**同一个**冻结候选池（22-C freezeRoundPool 一次）；新增视角只允许改变圆板行的观测证据，非圆板行与旧赢家漂移一律失败。',
  '每配置原视角 + 三张补拍 ≤ 8，补拍只追加到原图网格，原视角顺序与方向必须原样保留。',
  '23-A 的 coveredIds 是**几何预测**（整组是否落在画幅内并留安全余量），本工具核对它与有效圆板候选的对应关系，不据此判定像素可测；像素可测由渲染掩膜与 21-A/23-B 的 measured 计数如实统计。',
  '内部（23-B）与材质风险（23-C）只在特写像素上追加证据；材料风险只可把 supported 压成 false，不得改变建议色号或凭空新增建议。',
  '风险降级的「正确/错误」按「原建议色号 vs 命中 truthId 的真值件颜色」独立对照；没有几何命中一律记为不可核实，不当成正确或错误。',
  '灯笼是真实照片但参考为 v10 重建模型（不是独立采样真值）；小屋 / 机甲是合成控制照片，真值即生成源——三个样本都不能代表真实拍摄分布。',
  '四指标由 evaluateAgainstGroundTruth 独立计算；净增与逐件明细由 compareLocalParts 在参考固定坐标系比对，两者口径不同，不能互相换算。',
  '配对比较（original↔wide↔closeup↔internal↔guarded）只使用两侧都成功评分的样本；不同配置的候选池计数分别列出，绝不把全池与物理有效、单件与多配置的分母混算。',
]);

export const USAGE = `Phase 23-E 圆板局部特写离线评测 CLI

用法：
  node tools/eval-round-closeups.mjs --suite [--models <ids>] [--json <path>] [--md <path>]
  node tools/eval-round-closeups.mjs --help

参数：
  --suite            必选。跑离线评测套件（唯一模式）。
  --models <ids>     可选。逗号分隔子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
                     省略 = 全部三个样本；显式空集（如 --models ""）会报错。
  --json <path>      可选。写机读报告（五配置直接复用 runSample 结构；不含模型 / 网格 / 真值 / 像素）。
  --md <path>        可选。写中文 Markdown 汇总。
  --pretty           可选。JSON 缩进 2 空格（默认也是 2 空格）。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功（零提升 / 零圆板 / 弃权也是 0）
  1  跑完但有样本失败（错回包、漂移、未按计划渲染、相机或像素不符、不同池、评分缺漏、物理复验不通过）
  2  参数错误、运行依赖（22-A / 22-C / 23-A..D 或渲染模块）缺失等运行失败

口径：
  - 诊断 / 冻结 / 规划 / 特写规划各一次；参考件只用于隔离渲染与决策冻结之后的离线评分。
  - 全景与特写各三张、同机位同方向、均 ${CLOSEUP_SIZE}；每配置原视角 + 补拍 ≤ ${MAX_CLOSEUP_VIEWS}。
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
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(a), Math.abs(b));

function assertExactKeys(obj, allowed, label) {
  if (!isPlainObject(obj)) throw new Error(`${label} 必须是对象`);
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length) throw new Error(`${label} 含白名单之外的键：${extra.join(', ')}`);
  return obj;
}

function readColorViews(grid) {
  const arr = Array.isArray(grid?.colorViews) ? grid.colorViews : [];
  return arr.filter((v) => v && typeof v.photoId === 'string' && v.photoId);
}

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

/** 与 retake-visibility.makeRetakeCamera 同口径的方向（el 限幅 ±89.9）。 */
function expectedDir(pose) {
  const a = ((pose.az % 360) * Math.PI) / 180;
  const e = (clampEl(pose.el) * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}

function dirClose(a, b, tol = 1e-6) {
  return Array.isArray(a) && Array.isArray(b) && a.length >= 3 && b.length === 3
    && [0, 1, 2].every((i) => isFiniteNumber(a[i]) && Math.abs(a[i] - b[i]) <= tol);
}

function unitDir(dir) {
  if (!Array.isArray(dir) || dir.length < 3 || !dir.slice(0, 3).every(isFiniteNumber)) return null;
  const n = Math.hypot(dir[0], dir[1], dir[2]);
  return n > 0 ? [dir[0] / n, dir[1] / n, dir[2] / n] : null;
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

/** 掩膜前景占比（实测，不含像素缓冲）。 */
function foregroundRatio(view, size) {
  const mask = view?.mask;
  if (!mask || typeof mask.length !== 'number' || mask.length !== size * size) return null;
  let on = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) on++;
  return round4(on / (size * size));
}

/** 机位预算：原视角 + 追加 ≤ 8（不静默丢机位）。 */
function assertViewBudget(originalCount, extraCount, kind, context) {
  if (originalCount + extraCount > MAX_CLOSEUP_VIEWS) {
    throw new Error(`${context} 的 ${kind} 配置视角合计 ${originalCount}+${extraCount}=${originalCount + extraCount}`
      + ` 超过 ${MAX_CLOSEUP_VIEWS} 上限（不静默丢机位）`);
  }
}

// ── 动态加载 22-A / 22-C / 23-A..D（函数内 import；测试可整组注入）─────────────

/**
 * 只把「文件不存在」记为 missing（不抛）；文件存在但 import 失败或导出名不符原样抛出，
 * 绝不伪装成「模块没写」。
 */
export async function loadCloseupModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const loaded = {};
  const missing = [];
  for (const { file, export: name } of CLOSEUP_MODULES) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) { missing.push({ file, export: name }); continue; }
    const mod = await import(pathToFileURL(target).href);
    if (typeof mod[name] !== 'function') throw new Error(`${file} 没有导出函数 ${name}（Phase 23 模块接口不符）`);
    loaded[name] = mod[name];
  }
  if (missing.length) {
    const err = new Error(`缺少 Phase 23 模块 ${missing.map((m) => m.file).join('、')}（目录 ${dir}）；`
      + '23-E 需要 round-retake-planner.mjs、round-retake-search.mjs、round-closeup-plan.mjs、'
      + 'round-internal-evidence.mjs、round-material.mjs、round-closeup-render.mjs 同时就位');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  return loaded;
}

async function defaultDeps() {
  const modules = await loadCloseupModules();
  const { renderRetakeViews } = await import('./retake-render.mjs');
  const { makeRetakeCamera } = await import('./retake-visibility.mjs');
  const { scoreRoundEvidence } = await import('./round-evidence.mjs');
  const { estimateRoundColors } = await import('./round-colors.mjs');
  return {
    diagnoseSample,
    readTruth: (spec) => readJSON(spec.truth),
    compareLocalParts,
    evaluateAgainstGroundTruth,
    ...modules,
    scoreRoundEvidence,
    estimateRoundColors,
    renderRetakeViews,
    makeRetakeCamera,
  };
}

// ── 回包校验（形状 / 一致性；只看几何与像素，不看真值）───────────────────────

/**
 * 23-A `planRoundCloseups` 回包：空（不适用）或与 planned 机位逐位对应，相机保持方向、
 * hw=hh、中心只在 u/v 平面平移、zoom 与名义全景半幅一致，coveredIds 只指有效 round 候选。
 */
export function validateCloseupPlan(plan, {
  grid, poses = [], size = CLOSEUP_SIZE, candidates = [], nominalCamera = null, context = 'sample',
} = {}) {
  const bad = (msg) => { throw new Error(`${context} 的特写规划无效：${msg}`); };
  if (!isPlainObject(plan)) bad('planRoundCloseups() 没有返回对象');
  if (!isPlainObject(plan.diagnostics)) bad('缺少 diagnostics 对象（必须说明视野代价与未覆盖目标）');
  if (!Array.isArray(plan.shots)) bad('shots 必须是数组');
  if (typeof nominalCamera !== 'function') throw new Error(`${context} 缺少名义相机工厂（无法核对 zoom）`);
  const originalIds = new Set(readColorViews(grid).map((v) => v.photoId));
  const validIds = new Set(candidates.map((c) => c.id));

  if (plan.shots.length === 0) {
    if (poses.length) bad(`规划为空，但给了 ${poses.length} 个 planned 机位（漏规划，不得当弃权）`);
    return { shots: [], diagnostics: stripHeavy(plan.diagnostics) };
  }
  if (plan.shots.length !== poses.length) {
    bad(`shots 张数 ${plan.shots.length} 与 planned 机位 ${poses.length} 不符（预算始终只三张）`);
  }
  const shots = plan.shots.map((shot, i) => {
    const pose = poses[i];
    const where = `shots[${i}]`;
    if (!isPlainObject(shot)) bad(`${where} 不是对象`);
    if (typeof shot.photoId !== 'string' || !shot.photoId) bad(`${where}.photoId 必须是非空字符串`);
    if (shot.photoId !== pose.photoId) bad(`${where} 的 photoId(${shot.photoId}) 与 planned 机位(${pose.photoId}) 不同序/错位`);
    if (originalIds.has(shot.photoId)) bad(`${where} 的机位 ${shot.photoId} 撞上原视角（原视角必须保留）`);
    if (!near(shot.az, pose.az, 1e-9) || !near(shot.el, pose.el, 1e-9)) {
      bad(`${where} 的 az/el(${shot.az}/${shot.el}) 与 planned 机位(${pose.az}/${pose.el}) 不一致（换了方向）`);
    }
    if (shot.size !== size) bad(`${where}.size 必须是 ${size}（收到 ${String(shot.size)}）`);
    const cam = shot.cam;
    if (!isPlainObject(cam)) bad(`${where} 缺少 cam 对象`);
    for (const key of CAM_KEYS) {
      if (key === 'dir' || key === 'u_axis' || key === 'v_axis') {
        if (!Array.isArray(cam[key]) || cam[key].length !== 3 || !cam[key].every(isFiniteNumber)) {
          bad(`${where}.cam.${key} 必须是三元有限数向量`);
        }
      } else if (!isFiniteNumber(cam[key])) bad(`${where}.cam.${key} 必须是有限数`);
    }
    if (!near(cam.hw, cam.hh, 1e-9)) bad(`${where}.cam 的 hw(${cam.hw}) 与 hh(${cam.hh}) 必须相等（正方形画幅）`);
    if (!(cam.hw > 0)) bad(`${where}.cam.hw 必须为正（收到 ${cam.hw}）`);
    const dir = expectedDir({ az: pose.az, el: pose.el });
    if (!dirClose(cam.dir, dir)) bad(`${where} 的相机方向与机位 az/el 不一致（视角错位）`);
    const nominal = nominalCamera({ az: pose.az, el: pose.el, size });
    for (const key of ['cx', 'cy', 'cz', 'hw', 'hh']) {
      if (!isFiniteNumber(nominal?.[key])) bad(`名义相机缺少 ${key}（无法核对）`);
    }
    if (!dirClose(cam.dir, unitDir(nominal.dir))) bad(`${where} 的相机方向与名义全景相机不一致（换了方向）`);
    if (!dirClose(cam.u_axis, unitDir(nominal.u_axis)) || !dirClose(cam.v_axis, unitDir(nominal.v_axis))) {
      bad(`${where} 的 u/v 轴与名义相机不一致（改了滚转/取景轴）`);
    }
    const offset = [cam.cx - nominal.cx, cam.cy - nominal.cy, cam.cz - nominal.cz];
    const along = offset[0] * cam.dir[0] + offset[1] * cam.dir[1] + offset[2] * cam.dir[2];
    if (Math.abs(along) > 1e-6 * Math.max(1, Math.hypot(...offset))) {
      bad(`${where} 的相机中心沿视线方向平移了 ${round4(along)}（只允许在 u/v 平面平移）`);
    }
    const zoom = nominal.hw / cam.hw;
    if (!isFiniteNumber(shot.zoom) || shot.zoom <= 1 + 1e-9) bad(`${where}.zoom 必须是大于 1 的有限数（真特写）`);
    if (!near(shot.zoom, zoom, 1e-6)) {
      bad(`${where}.zoom(${shot.zoom}) 与名义全景半幅/特写半幅(${round4(zoom)}) 不一致`);
    }
    if (!near(cam.hw, nominal.hw / shot.zoom, 1e-6)) bad(`${where} 的 hw 与 zoom 自相矛盾`);
    if (!Array.isArray(shot.coveredIds)) bad(`${where}.coveredIds 必须是数组`);
    const seen = new Set();
    for (const id of shot.coveredIds) {
      if (typeof id !== 'string' || !id) bad(`${where}.coveredIds 必须是非空字符串数组`);
      if (seen.has(id)) bad(`${where}.coveredIds 重复：${id}`);
      seen.add(id);
      if (!validIds.has(id)) bad(`${where}.coveredIds 含非「物理有效 round」候选 ${id}（整组入镜只对有效圆板计）`);
    }
    return {
      photoId: shot.photoId,
      az: shot.az,
      el: shot.el,
      size: shot.size,
      cam: {
        cx: cam.cx, cy: cam.cy, cz: cam.cz, hw: cam.hw, hh: cam.hh,
        dir: cam.dir.slice(0, 3), u_axis: cam.u_axis.slice(0, 3), v_axis: cam.v_axis.slice(0, 3),
      },
      zoom: shot.zoom,
      coveredIds: [...shot.coveredIds],
      nominal: { cx: nominal.cx, cy: nominal.cy, cz: nominal.cz, hw: nominal.hw, hh: nominal.hh },
    };
  });
  return { shots, diagnostics: stripHeavy(plan.diagnostics) };
}

/**
 * 23-D `renderRoundCloseups` 回包：与计划同序、逐张相机与像素一致、无标签、无参考件。
 * 与 `renderRetakeViews` 同结构，另要求 `closeup=true`、`zoom`、`alignMode='ndc'`、`uniform=null`。
 */
export function validateCloseupRenderedViews(views, { shots, size = CLOSEUP_SIZE, context = 'sample' } = {}) {
  const bad = (msg) => { throw new Error(`${context} 的特写渲染无效：${msg}`); };
  if (!Array.isArray(views)) bad('renderRoundCloseups() 没有返回数组');
  if (views.length !== shots.length) bad(`渲染 ${views.length} 张，与计划的 ${shots.length} 张不符（缺失或重复）`);
  const out = [];
  views.forEach((view, i) => {
    const shot = shots[i];
    const tag = `views[${i}]`;
    if (!isPlainObject(view)) bad(`${tag} 不是对象`);
    if (view.photoId !== shot.photoId) bad(`${tag} 的 photoId(${view.photoId}) 与计划(${shot.photoId}) 不同序/错位`);
    for (const key of ['model', 'parts', 'truth', 'labels', 'label', 'coveredIds', 'candidate', 'material', 'internal']) {
      if (Object.prototype.hasOwnProperty.call(view, key)) bad(`${tag}（${view.photoId}）夹带了 ${key}（输出必须无标签）`);
    }
    if (typeof view.method !== 'string' || !view.method) bad(`${tag}（${view.photoId}）.method 不是非空字符串`);
    if (view.w !== size || view.h !== size) {
      bad(`${tag}（${view.photoId}）不是 ${size}×${size}（收到 ${view.w}×${view.h}；禁止放大插值冒充）`);
    }
    if (!view.mask || view.mask.length !== size * size) bad(`${tag}（${view.photoId}）的 mask 长度与 ${size}×${size} 不符`);
    if (!view.colorImg || ![3 * size * size, 4 * size * size].includes(view.colorImg.length)) {
      bad(`${tag}（${view.photoId}）的 colorImg 不是 RGB/RGBA`);
    }
    if (view.closeup !== true) bad(`${tag}（${view.photoId}）缺少 closeup=true`);
    if (view.alignMode !== 'ndc') bad(`${tag}（${view.photoId}）.alignMode 必须是 'ndc'（收到 ${String(view.alignMode)}）`);
    if (view.uniform !== null) bad(`${tag}（${view.photoId}）.uniform 必须是 null（收到 ${JSON.stringify(view.uniform)}）`);
    if (!isFiniteNumber(view.zoom) || !near(view.zoom, shot.zoom, 1e-6)) {
      bad(`${tag}（${view.photoId}）的 zoom(${view.zoom}) 与计划(${shot.zoom}) 不一致`);
    }
    const cam = view.cam;
    if (!isPlainObject(cam)) bad(`${tag}（${view.photoId}）缺少 cam（必须回传输入的网格相机）`);
    if (!dirClose(cam.dir, shot.cam.dir)) bad(`${tag}（${view.photoId}）的相机方向与计划不一致（未按计划渲染）`);
    for (const key of ['hw', 'hh']) {
      if (!isFiniteNumber(cam[key]) || !near(cam[key], shot.cam[key], 1e-6)) {
        bad(`${tag}（${view.photoId}）的 ${key}(${cam[key]}) 与计划(${shot.cam[key]}) 不一致（像素尺度不符）`);
      }
    }
    for (const key of ['cx', 'cy', 'cz']) {
      if (!isFiniteNumber(cam[key]) || !near(cam[key], shot.cam[key], 1e-6)) {
        bad(`${tag}（${view.photoId}）的相机中心 ${key}(${cam[key]}) 与计划(${shot.cam[key]}) 不一致（未按计划取景）`);
      }
    }
    out.push(view);
  });
  return out;
}

/** 全景与特写必须同机位同方向（两边各三张，逐张对应）。 */
export function assertSamePosesWideVsCloseup(wideViews, shots, context = 'sample') {
  if (wideViews.length !== shots.length) {
    throw new Error(`${context} 全景 ${wideViews.length} 张与特写 ${shots.length} 张数量不同（必须各三张且逐张对应）`);
  }
  wideViews.forEach((view, i) => {
    const shot = shots[i];
    if (view.photoId !== shot.photoId) {
      throw new Error(`${context} 第 ${i + 1} 张全景(${view.photoId})与特写(${shot.photoId})机位不同序`);
    }
    if (!dirClose(view.cam?.dir, shot.cam.dir)) {
      throw new Error(`${context} 机位 ${shot.photoId} 的全景与特写相机方向不一致（不同方向）`);
    }
  });
  return true;
}

// ── 特写分组一致性审计（23-B 只加内部证据，23-C 只压支持）───────────────────

/**
 * 证据签名：只看可比较的几何与观测原始值，不含像素。
 * **不包含行级 `evidence.reason`**：21-C 在「颜色全部受支持」时会把透明色/材质风险说明追加到该字段，
 * 所以 closeup/internal（colorsOk=true）与 guarded（colorsOk=false）的行级理由天然不同；
 * 这里要验证的是几何支持与逐视角证据不漂，不是叙述文本。
 * 逐视角 `reason` 仍保留（它来自 21-A/23-B 的几何判据，与颜色无关）。
 */
function evidenceSignatureOf(row) {
  return JSON.stringify({
    supported: row?.evidence?.supported ?? null,
    score: row?.evidence?.score ?? null,
    ids: [...(Array.isArray(row?.evidence?.evidence) ? row.evidence.evidence : [])].sort(),
    views: (Array.isArray(row?.evidence?.views) ? row.evidence.views : []).map((view) => [
      view?.photoId ?? null,
      view?.state ?? null,
      view?.measured ?? null,
      view?.support ?? null,
      view?.contra ?? null,
      view?.reason ?? null,
      isPlainObject(view?.internal)
        ? [view.internal.measured ?? null, view.internal.support ?? null, view.internal.contra ?? null, view.internal.reason ?? null]
        : null,
    ]),
  });
}

/** 颜色签名：id + 建议色号 + 置信度 + 支持标志 + 理由（不含 23-C 的风险诊断字段）。 */
function colorsSignatureOf(colors) {
  return JSON.stringify((Array.isArray(colors?.parts) ? colors.parts : [])
    .map((entry) => [entry?.id ?? null, entry?.color ?? null, entry?.confidence ?? null, entry?.supported ?? null, entry?.reason ?? null]));
}

/**
 * 特写分组一致性闸门（显式失败，不静默）：
 *  · closeup 与 internal 的**颜色**必须逐件一致（两边都用旧 21-B，只是证据换成 23-B）；
 *  · internal 与 guarded 的**几何证据**必须逐件一致（23-C 只碰颜色，不得改几何结论）；
 *  · guarded 只允许把 supported 从 true 压成 false，禁止反向升级、禁止改色号、禁止新增/丢失颜色行。
 */
export function assertCloseupGroupsConsistent({ decisions = {}, context = 'sample' } = {}) {
  const closeup = decisions.closeup;
  const internal = decisions.internal;
  const guarded = decisions.guarded;
  if (!closeup || !internal || !guarded) return true;
  const wantIds = closeup.candidates.map((c) => c.id);
  for (const [key, decision] of [['internal', internal], ['guarded', guarded]]) {
    const ids = decision.candidates.map((c) => c.id);
    if (JSON.stringify(ids) !== JSON.stringify(wantIds)) {
      throw new Error(`${context} 的 ${key} 分组候选池与 closeup 不一致（分组必须严格同池）`);
    }
  }
  internal.candidates.forEach((row, i) => {
    const cup = closeup.candidates[i];
    const g = guarded.candidates[i];
    if (partSignature(row.model) !== partSignature(cup.model)) {
      throw new Error(`${context} 的内部组候选 ${cup.id} 的模型与 closeup 不同（内部证据不得改几何）`);
    }
    if (partSignature(g.model) !== partSignature(cup.model)) {
      throw new Error(`${context} 的风险组候选 ${cup.id} 的模型与 closeup 不同（材质风险不得改几何）`);
    }
    for (const key of ['kind', 'source']) {
      if (row[key] !== cup[key] || g[key] !== cup[key]) {
        throw new Error(`${context} 的特写分组候选 ${cup.id} 的 ${key} 漂移（分组只允许换证据/颜色）`);
      }
    }
    if (row.physical?.valid !== cup.physical?.valid || g.physical?.valid !== cup.physical?.valid) {
      throw new Error(`${context} 的特写分组候选 ${cup.id} 的物理结论漂移（特写像素不得改变物理有效性）`);
    }
    if (colorsSignatureOf(row.colors) !== colorsSignatureOf(cup.colors)) {
      throw new Error(`${context} 的内部组候选 ${cup.id} 的颜色与 closeup 不一致`
        + '（23-B 只加内部几何证据，不得改变颜色建议）');
    }
    if (evidenceSignatureOf(row) !== evidenceSignatureOf(g)) {
      throw new Error(`${context} 的风险组候选 ${cup.id} 的证据与 internal 不一致`
        + '（23-C 只允许压低颜色支持，不得改变几何支持与证据）');
    }
    const before = new Map((Array.isArray(row.colors?.parts) ? row.colors.parts : []).map((e) => [e.id, e]));
    const after = new Map((Array.isArray(g.colors?.parts) ? g.colors.parts : []).map((e) => [e.id, e]));
    if (before.size !== after.size) {
      throw new Error(`${context} 的风险组候选 ${cup.id} 增删了颜色行（${before.size} → ${after.size}）`);
    }
    for (const [partId, b] of before) {
      const a = after.get(partId);
      if (!a) throw new Error(`${context} 的风险组候选 ${cup.id} 丢失了新增件 ${partId} 的颜色行`);
      if (a.color !== b.color) {
        throw new Error(`${context} 的风险组把新增件 ${partId} 的建议色号从 ${String(b.color)} 改成 ${String(a.color)}`
          + '（材质风险只能否决，不得新增或改写建议色）');
      }
      if (b.supported !== true && a.supported === true) {
        throw new Error(`${context} 的风险组把未受支持的新增件 ${partId} 升级成 supported=true（不得凭空升级）`);
      }
    }
  });
  return true;
}

/** 只把 shots 的必要相机字段交给 23-D（coveredIds 等计划侧信息不得进入渲染）。 */
function renderShotsOf(shots) {
  return shots.map((shot) => {
    const out = {};
    for (const key of SHOT_RENDER_KEYS) out[key] = key === 'cam' ? { ...shot.cam } : shot[key];
    assertExactKeys(out, SHOT_RENDER_KEYS, 'render shot');
    return out;
  });
}

// ── 逐视角证据统计（形状 / 内部 / 强反证）────────────────────────────────────

/**
 * 证据统计的字段单位声明（视角 / 候选两种单位不得混算，JSON 与 Markdown 同源）。
 *  · `views`：按「候选 × 视角」逐条计数；
 *  · `candidates`：按「物理有效 round 候选」计数（每个候选最多计一次）。
 */
export const EVIDENCE_UNITS = Object.freeze({
  roundMeasured: 'candidates',
  roundMeasuredTwoViews: 'candidates',
  roundContradicted: 'views',
  internalObserved: 'views',
  internalMeasured: 'views',
  internalConclusive: 'views',
  internalContra: 'views',
  internalMeasuredCandidates: 'candidates',
  internalMeasuredTwoViews: 'candidates',
});

const emptyEvidence = () => ({
  roundRows: 0, roundValid: 0,
  roundSupported: 0, roundUnsupported: 0, roundContradicted: 0,
  roundMeasured: 0, roundMeasuredTwoViews: 0,
  roundAdopted: 0, roundNetPositiveSupported: 0, roundNetPositiveUnsupported: 0,
  // 视角单位（候选 × 视角逐条计数）。
  internalObserved: 0, internalMeasured: 0, internalConclusive: 0, internalContra: 0,
  // 候选单位（每个物理有效 round 候选最多计一次）。
  internalMeasuredCandidates: 0, internalMeasuredTwoViews: 0,
});

function registeredDirs(result) {
  const map = new Map();
  for (const view of Array.isArray(result?.views) ? result.views : []) {
    if (typeof view?.photoId !== 'string' || !view.photoId) continue;
    const dir = unitDir(view.dir);
    if (dir) map.set(view.photoId, dir);
  }
  return map;
}

function hasIndependentPair(list) {
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      const a = list[i].dir; const b = list[j].dir;
      const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
      if (dot <= 0.9 + 1e-9) return true;
    }
  }
  return false;
}

/**
 * 23-B 的 `views[].internal` 里，哪些条目算「真实特写观测」。
 * 非特写视图也被 23-B 填了 `internal` 字段（合同要求每条视图都有），内容是
 * `{closeup:false, state:'unusable', reason:'not-closeup', measured:0, support:0, contra:0}`；
 * 那是占位，不是内部观测，必须排除（否则原图占位会把分母虚增）。
 * 其余带具体不可测原因（画外 / 不可见 / no-texture / budget …）仍算观测，但不算实测。
 */
function isRealCloseupObservation(inner) {
  return isPlainObject(inner) && inner.closeup !== false && inner.reason !== 'not-closeup';
}

/**
 * 逐行统计：外部（21-A）实测/支持/反证，以及 23-B 的 `views[].internal` 诊断。
 *
 * 单位严格分开（见 `EVIDENCE_UNITS`）：
 *  · 视角单位：`internalObserved`（真实特写观测）、`internalMeasured`（`internal.measured > 0`）、
 *    `internalConclusive`（`internal.state === 'supports'`）、`internalContra`（`state === 'contradicts'`）；
 *  · 候选单位：`internalMeasuredCandidates`（至少一次内部实测）、`internalMeasuredTwoViews`
 *    （其中至少两非共线实测）。
 * 局部弱读（`state: 'weak'` 或只有部分弧、`support > 0` 但未定性）一律**不算确证**：确证只看 `state`。
 */
export function evidenceStatsOf(result) {
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  const dirById = registeredDirs(result);
  const out = emptyEvidence();
  for (const row of rows) {
    if (row?.kind !== ROUND_KIND) continue;
    out.roundRows++;
    if (row.physicalValid !== true) continue;
    out.roundValid++;
    const views = Array.isArray(row.evidence?.views) ? row.evidence.views : [];
    const supported = row.evidence?.supported === true;
    if (supported) out.roundSupported++;
    else out.roundUnsupported++;
    const measured = [];
    const internalMeasured = [];
    for (const view of views) {
      if (!view || typeof view.photoId !== 'string' || !view.photoId) continue;
      const dir = dirById.get(view.photoId) ?? unitDir(view.dir);
      const m = Number(view.measured);
      if (Number.isFinite(m) && m > 0 && dir) measured.push({ photoId: view.photoId, dir });
      if (view.state === 'contradicts') out.roundContradicted++;
      const inner = view.internal;
      if (!isRealCloseupObservation(inner)) continue;
      out.internalObserved++;
      if (Number(inner.measured) > 0) {
        out.internalMeasured++;
        if (dir) internalMeasured.push({ photoId: view.photoId, dir });
      }
      // 确证 / 强反证只看 23-B 的内部定性 state，不看 support 计数：局部弱读不算确证。
      if (inner.state === 'supports') out.internalConclusive++;
      if (inner.state === 'contradicts') out.internalContra++;
    }
    if (measured.length >= 1) out.roundMeasured++;
    if (hasIndependentPair(measured)) out.roundMeasuredTwoViews++;
    if (internalMeasured.length >= 1) out.internalMeasuredCandidates++;
    if (hasIndependentPair(internalMeasured)) out.internalMeasuredTwoViews++;
    if (row.adopted === true) out.roundAdopted++;
    const net = row.parts?.netMatches;
    if (isFiniteNumber(net) && net > 0) {
      if (supported) out.roundNetPositiveSupported++;
      else out.roundNetPositiveUnsupported++;
    }
  }
  return out;
}

function mergeEvidence(target, add) {
  for (const key of Object.keys(emptyEvidence())) target[key] = (target[key] ?? 0) + (Number(add?.[key]) || 0);
  return target;
}

// ── 材质风险降级统计（只在决策冻结之后对照真值）─────────────────────────────

function materialRiskFlags(entry) {
  let flags = 0;
  if (isPlainObject(entry?.materialRisk) && entry.materialRisk.risk === true) flags++;
  if (entry?.transparentAmbiguity === true) flags++;
  const material = entry?.material;
  if (isPlainObject(material)) {
    if (material.risk === true || material.transparentAmbiguity === true) flags++;
  }
  for (const view of Array.isArray(entry?.views) ? entry.views : []) {
    if (isPlainObject(view?.materialRisk) && view.materialRisk.risk === true) flags++;
  }
  return flags;
}

const emptyRisk = () => ({
  entries: 0, riskFlagged: 0, demoted: 0, correct: 0, wrong: 0, unverifiable: 0,
  flaggedOnly: 0, untouched: 0, missingCounterpart: 0, wrongDetails: [],
});

/**
 * 风险降级：比较 closeup（旧 21-B 建议）与 guarded（23-B + 23-C）里同一候选同一新增件的颜色行。
 * 只把 `supported:true → supported!=true` 记为降级；再按「新增件几何命中 truthId」区分：
 *  · 正确 = 原建议色与真值件颜色一致（降级误伤了正确建议）；
 *  · 错误 = 原建议色与真值件颜色不同（降级拦下了错误建议）；
 *  · 不可核实 = 没有几何命中（无法判断对错，绝不计入正确或错误）。
 */
export function riskDemotionStats({ closeupDecision = null, guardedDecision = null, guardedRows = null, truth = null, context = 'sample' } = {}) {
  const out = emptyRisk();
  if (!closeupDecision || !guardedDecision) return out;
  const truthById = new Map((truth?.parts || []).map((p) => [p.id, p]));
  const guardedById = new Map(guardedDecision.candidates.map((c) => [c.id, c]));
  const rowsById = new Map((Array.isArray(guardedRows) ? guardedRows : []).map((r) => [r.id, r]));
  for (const before of closeupDecision.candidates) {
    if (before.kind !== ROUND_KIND || before.physical?.valid !== true) continue;
    const after = guardedById.get(before.id);
    if (!after) throw new Error(`${context} 的风险组缺少候选 ${before.id}（同池约束被破坏）`);
    const beforeParts = new Map((before.colors?.parts || []).map((e) => [e.id, e]));
    const afterParts = new Map((after.colors?.parts || []).map((e) => [e.id, e]));
    for (const [partId, b] of beforeParts) {
      out.entries++;
      const a = afterParts.get(partId);
      if (!a) throw new Error(`${context} 的风险组候选 ${before.id} 缺少新增件 ${partId} 的颜色行（颜色行不得丢弃）`);
      const flags = materialRiskFlags(a);
      if (flags > 0) out.riskFlagged++;
      const demoted = b.supported === true && b.color !== null && a.supported !== true;
      if (!demoted) {
        if (flags > 0 && a.supported === true) out.flaggedOnly++;
        else out.untouched++;
        continue;
      }
      out.demoted++;
      const row = rowsById.get(before.id);
      const match = Array.isArray(row?.parts?.added) ? row.parts.added.find((m) => m.id === partId) : null;
      const truthPart = match && match.truthId !== null && match.truthId !== undefined
        ? truthById.get(match.truthId) : null;
      if (!truthPart) { out.unverifiable++; out.missingCounterpart++; continue; }
      if (b.color === truthPart.color) out.correct++;
      else {
        out.wrong++;
        out.wrongDetails.push({
          candidateId: before.id, partId, suggested: b.color, truth: truthPart.color,
        });
      }
    }
  }
  return out;
}

// ── 单样本：诊断 → 冻结 → 规划 → 特写规划 → 隔离渲染 → 冻结决策 → 审计 → 评分 ──

/**
 * 跑一个样本。任何接口 / 对齐 / 审计异常都向上抛，由调用者记成失败样本（绝不写成弃权）。
 */
export async function evaluateSample({ spec, catalog, d } = {}) {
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
  const originalViews = originalViewDetails(grid);
  if (originalViews.length === 0) {
    throw new Error(`样本 ${id} 的网格没有原视角（grid.colorViews 为空）：特写对照无从谈起（拒绝把缺输入当成弃权）`);
  }
  const baselineReport = validate(model, catalog, { seamAudit: true, motionAudit: true });
  if (!baselineReport.ok || baselineReport.errors.length) {
    throw new Error(`样本 ${id} 的基线 validate 未通过（${baselineReport.errors.map((e) => e.code).join(', ') || 'errors'}）`);
  }
  if (baselineReport.stats?.connectedComponents !== 1) {
    throw new Error(`样本 ${id} 的基线不是单连通（connectedComponents=${baselineReport.stats?.connectedComponents}）`);
  }
  const originalViewIds = originalViews.map((v) => v.photoId);

  // 2) 证据/颜色回调的按网格分发（WeakMap）：同一冻结池，五个配置各自归因，未知网格显式失败。
  const route = new WeakMap();
  route.set(grid, { group: 'original', evidence: d.scoreRoundEvidence, colors: d.estimateRoundColors });
  const evidenceFor = (args) => {
    const entry = route.get(args?.grid);
    if (!entry) throw new Error(`样本 ${id} 的圆板证据回调收到未登记的观测网格（错误归因，显式失败）`);
    return entry.evidence(args);
  };
  const colorsFor = (args) => {
    const entry = route.get(args?.grid);
    if (!entry) throw new Error(`样本 ${id} 的圆板颜色回调收到未登记的观测网格（错误归因，显式失败）`);
    return entry.colors(args);
  };

  // 3) 建索引 + 冻结候选（各一次；五个配置共用同一个池）。
  const index = buildMultilayerIndex(catalog);
  stage('freeze');
  const frozen = validateFrozenPool(d.freezeRoundPool({
    model, catalog, grid, index, scoreRoundEvidence: evidenceFor, estimateRoundColors: colorsFor,
  }), { context: id });
  const candidates = frozen.candidates;

  // 4) 只把「物理有效 round」白名单字段交给 22-A；没有则按约定跳过。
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
  let plan = {
    fixed: [], planned: [],
    diagnostics: { applicable: false, reason: 'no-physically-valid-round-candidate', validRounds: 0, candidates: candidates.length },
  };
  let applicable = false;
  if (plannerCandidates.length > 0) {
    stage('plan');
    const planArgs = { model, catalog, grid, candidates: plannerCandidates };
    assertExactKeys(planArgs, RETAKE_PLAN_ARG_KEYS, `${id} 的 22-A 规划输入`);
    assertNoReferenceLeak(planArgs, [spec.truth], `${id} 的 22-A 规划输入`);
    plan = validateRoundPlan(d.planRoundRetakes(planArgs), { grid, context: id, budget: RETAKE_BUDGET });
    applicable = plan.planned.length === RETAKE_BUDGET;
    if (!applicable) {
      // 22-A 明确给出空计划（无可用机位）：四配置 null，但不是错误。
      plan = { ...plan, diagnostics: { ...plan.diagnostics, applicable: false, reason: 'planner-returned-empty-plan' } };
    }
  }

  // 5) 23-A 特写规划：只吃白名单候选 + planned 机位。
  let shots = [];
  let closeupDiagnostics = null;
  if (applicable) {
    stage('closeupPlan');
    assertViewBudget(originalViews.length, RETAKE_BUDGET, 'closeup', id);
    const closeupArgs = {
      model, catalog, grid, candidates: plannerCandidates, poses: plan.planned, size: CLOSEUP_SIZE,
    };
    assertExactKeys(closeupArgs, CLOSEUP_PLAN_ARG_KEYS, `${id} 的 23-A 特写规划输入`);
    assertNoReferenceLeak(closeupArgs, [spec.truth], `${id} 的 23-A 特写规划输入`);
    const nominalCamera = ({ az, el, size }) => d.makeRetakeCamera({ dims: { ...grid, ...dims }, az, el, size });
    const planned = validateCloseupPlan(d.planRoundCloseups(closeupArgs), {
      grid, poses: plan.planned, size: CLOSEUP_SIZE, candidates: plannerCandidates, nominalCamera, context: id,
    });
    shots = planned.shots;
    closeupDiagnostics = planned.diagnostics;
    if (shots.length !== RETAKE_BUDGET) {
      throw new Error(`样本 ${id} 的 23-A 特写规划给出 ${shots.length} 张（预算始终只三张）`);
    }
  }

  // 6) 隔离渲染：只有这一步读参考模型，且只作为模拟场景。
  const wideViews = [];
  const closeupViews = [];
  let truth = null;
  if (applicable) {
    stage('readTruth:render');
    truth = validateTruth(d.readTruth(spec), spec, id);

    stage('render:wide');
    const wideArgs = {
      model: truth, catalog, dims, poses: plan.planned, size: CLOSEUP_SIZE, makeRetakeCamera: d.makeRetakeCamera,
    };
    assertExactKeys(wideArgs, WIDE_RENDER_ARG_KEYS, `${id} 的全景渲染输入`);
    if (wideArgs.model !== truth) throw new Error(`${id} 的全景渲染必须把参考模型作为唯一的 model（隔离渲染）`);
    wideViews.push(...validateRenderedViews(await d.renderRetakeViews(wideArgs), {
      poses: plan.planned, size: CLOSEUP_SIZE, context: `${id}@wide`,
    }));

    stage('render:closeup');
    const closeupArgs = { model: truth, catalog, dims, shots: renderShotsOf(shots) };
    assertExactKeys(closeupArgs, CLOSEUP_RENDER_ARG_KEYS, `${id} 的特写渲染输入`);
    if (closeupArgs.model !== truth) throw new Error(`${id} 的特写渲染必须把参考模型作为唯一的 model（隔离渲染）`);
    assertNoReferenceLeak(closeupArgs.shots, [truth], `${id} 的特写渲染输入 shots`);
    closeupViews.push(...validateCloseupRenderedViews(await d.renderRoundCloseups(closeupArgs), {
      shots, size: CLOSEUP_SIZE, context: `${id}@closeup`,
    }));
    assertSamePosesWideVsCloseup(wideViews, shots, id);
  }

  // 7) 配置网格：补拍只追加到原图网格，原视角顺序不变；内部/风险组用派生 view 副本分组。
  const grids = { original: grid };
  if (applicable) {
    grids.wide = extendGrid(grid, wideViews);
    grids.closeup = extendGrid(grid, closeupViews);
    grids.internal = extendGrid(grid, closeupViews.map((v) => ({ ...v })));
    grids.guarded = extendGrid(grid, closeupViews.map((v) => ({ ...v })));
    if (grids.internal === grids.closeup) throw new Error(`${id} 的内部组没有派生独立网格对象（分组会串）`);
    if (grids.guarded === grids.internal) throw new Error(`${id} 的风险组没有派生独立网格对象（分组会串）`);
    route.set(grids.wide, { group: 'wide', evidence: d.scoreRoundEvidence, colors: d.estimateRoundColors });
    route.set(grids.closeup, { group: 'closeup', evidence: d.scoreRoundEvidence, colors: d.estimateRoundColors });
    route.set(grids.internal, { group: 'internal', evidence: d.scoreRoundInternal, colors: d.estimateRoundColors });
    route.set(grids.guarded, { group: 'guarded', evidence: d.scoreRoundInternal, colors: d.estimateRoundMaterialColors });
    for (const key of CLOSEUP_CONFIG_KEYS) {
      const before = readColorViews(grids[key]);
      if (before.length !== originalViews.length + RETAKE_BUDGET) {
        throw new Error(`样本 ${id} 配置 ${key} 的视角合计不符（${before.length} ≠ ${originalViews.length}+${RETAKE_BUDGET}）`);
      }
      if (JSON.stringify(before.slice(0, originalViews.length).map((v) => v.photoId)) !== JSON.stringify(originalViewIds)) {
        throw new Error(`样本 ${id} 配置 ${key} 丢掉了原视角或改了顺序（补拍只能追加）`);
      }
    }
  }

  // 8) 逐一冻结决策：只把观测网格交给 22-C 的 replay。
  const decisions = {};
  for (const key of CONFIG_KEYS) {
    const cfgGrid = grids[key];
    if (!cfgGrid) continue;
    stage(`replay:${key}`);
    decisions[key] = validateReplayShape(frozen.replay(cfgGrid), { model, context: `${id}/${key}` });
  }
  assertReplayStability({ pool: frozen, decisions, context: id });
  assertCloseupGroupsConsistent({ decisions, context: id });
  // 同池：五个配置的候选 id 集合与顺序必须完全一致（不重复生成池的直接证据）。
  const poolIds = candidates.map((c) => c.id);
  for (const [key, decision] of Object.entries(decisions)) {
    const ids = decision.candidates.map((c) => c.id);
    if (JSON.stringify(ids) !== JSON.stringify(poolIds)) {
      throw new Error(`样本 ${id}/${key} 的候选池与冻结池不一致（不同池，显式失败）`);
    }
  }

  // 9) 全部决策冻结之后：runSample 做物理复验 + 独立评分。
  const configs = {};
  for (const key of CONFIG_KEYS) {
    const cfgGrid = grids[key];
    if (!cfgGrid) { configs[key] = null; continue; }
    stage(`score:${key}`);
    const scoring = {
      diagnoseSample: async () => ({
        visualHull: {
          enabled: true,
          degraded: false,
          model,
          grid: cfgGrid,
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
        if (args?.grid !== cfgGrid) throw new Error(`样本 ${id}/${key} 的冻结决策与注入网格不一致（错回包 / 配置错位）`);
        assertNoReferenceLeak({ model: args.model, grid: args.grid, index: args.index }, [spec.truth, truth], `${id}/${key} 的冻结回放`);
        stage(`frozen:${key}`);
        return decisions[key];
      },
      scoreRoundEvidence: () => { throw new Error(`样本 ${id} 的决策已冻结：评分阶段不得重新计算圆板证据`); },
      estimateRoundColors: () => { throw new Error(`样本 ${id} 的决策已冻结：评分阶段不得重新估计颜色`); },
    };
    configs[key] = await runSample({ spec: { ...spec, dims }, catalog, deps: scoring });
  }

  // 10) 覆盖率（预测）与逐视角细节（实测）。
  const validRoundIds = plannerCandidates.map((c) => c.id);
  const coveredPerShot = shots.map((shot) => {
    const covered = shot.coveredIds.filter((x) => validRoundIds.includes(x));
    return { photoId: shot.photoId, coveredIds: covered, covered: covered.length };
  });
  const coveredAny = validRoundIds.filter((cid) => coveredPerShot.some((s) => s.coveredIds.includes(cid)));
  const coveredAll = validRoundIds.filter((cid) => coveredPerShot.length > 0
    && coveredPerShot.every((s) => s.coveredIds.includes(cid)));

  const shotDetails = shots.map((shot) => {
    const view = closeupViews.find((v) => v.photoId === shot.photoId) ?? null;
    const wideView = wideViews.find((v) => v.photoId === shot.photoId) ?? null;
    return {
      photoId: shot.photoId,
      az: shot.az,
      el: shot.el,
      size: shot.size,
      zoom: shot.zoom,
      hw: shot.cam.hw,
      nominalHw: shot.nominal?.hw ?? null,
      center: [shot.cam.cx, shot.cam.cy, shot.cam.cz],
      dir: shot.cam.dir.slice(),
      u_axis: shot.cam.u_axis.slice(),
      v_axis: shot.cam.v_axis.slice(),
      coveredIds: shot.coveredIds.slice(),
      // 实测：渲染掩膜前景占比与真实像素边长（不是预测）。
      measured: {
        w: view?.w ?? null,
        h: view?.h ?? null,
        method: view?.method ?? null,
        foreground: foregroundRatio(view, CLOSEUP_SIZE),
        wideW: wideView?.w ?? null,
        wideH: wideView?.h ?? null,
        wideForeground: foregroundRatio(wideView, CLOSEUP_SIZE),
      },
    };
  });

  const risk = riskDemotionStats({
    closeupDecision: decisions.closeup ?? null,
    guardedDecision: decisions.guarded ?? null,
    guardedRows: configs.guarded?.rows ?? null,
    truth,
    context: id,
  });

  return {
    id,
    ok: true,
    source: sourceOf(spec),
    diagnosis: diagnosisMeta,
    order,
    applicability: {
      applicable,
      reason: applicable ? null : (plan.diagnostics?.reason ?? 'no-physically-valid-round-candidate'),
      validRounds: validRoundIds.length,
      candidates: candidates.length,
    },
    plan: {
      budget: RETAKE_BUDGET,
      size: CLOSEUP_SIZE,
      fixed: plan.fixed,
      planned: plan.planned,
      diagnostics: stripHeavy(plan.diagnostics),
      closeupDiagnostics,
    },
    shots: shots.map((shot) => ({
      photoId: shot.photoId, az: shot.az, el: shot.el, size: shot.size, zoom: shot.zoom,
      cam: { ...shot.cam }, coveredIds: shot.coveredIds.slice(),
    })),
    views: {
      original: originalViews,
      wide: wideViews.map((v) => ({
        photoId: v.photoId, az: v.az, el: v.el, roll: v.roll, w: v.w, h: v.h,
        method: v.method, dir: Array.isArray(v.cam?.dir) ? v.cam.dir.slice(0, 3) : null,
        hw: v.cam?.hw ?? null, hh: v.cam?.hh ?? null,
        foreground: foregroundRatio(v, CLOSEUP_SIZE),
      })),
      closeup: shotDetails,
    },
    coverage: {
      validRounds: validRoundIds.length,
      perShot: coveredPerShot,
      coveredAny: coveredAny.length,
      coveredAll: coveredAll.length,
      uncovered: validRoundIds.filter((cid) => !coveredAny.includes(cid)),
    },
    decisions: Object.fromEntries(Object.entries(decisions).map(([key, decision]) => [key, summarizeDecision(decision)])),
    configs,
    risk,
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

function colorOf(result) {
  const c = result?.summary?.color ?? {};
  const out = {
    addedParts: 0, suggestions: 0, unknown: 0, unsupportedSuggested: 0, supportedSuggestions: 0,
    geometryMatches: 0, geometryWithSuggestion: 0, geometrySupported: 0, correct: 0, supportedCorrect: 0,
  };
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
  const evidence = rows.reduce((acc, s) => mergeEvidence(acc, evidenceStatsOf(s.configs[key])), emptyEvidence());
  const color = rows.reduce((acc, s) => {
    const c = colorOf(s.configs[key]);
    for (const k of Object.keys(acc)) acc[k] += c[k];
    return acc;
  }, colorOf(null));
  const categories = {};
  for (const name of ['ordinary', 'shape', 'variant', 'round', 'other']) {
    categories[name] = rows.reduce((acc, s) => {
      const b = s.configs[key].summary?.categories?.[name] ?? {};
      acc.total += Number(b.total) || 0;
      acc.valid += Number(b.valid) || 0;
      acc.netPositive += Number(b.netPositive) || 0;
      acc.adopted += Number(b.adopted) || 0;
      return acc;
    }, { total: 0, valid: 0, netPositive: 0, adopted: 0 });
  }
  return {
    key,
    samples: n,
    viewsSum: sum((r) => totalViewsOf(r)),
    attempted: sum((r) => r.stats?.attempted),
    valid: sum((r) => r.stats?.valid),
    adopted: sum((r) => (r.selectedId === null ? 0 : 1)),
    selectedNetSum: sum((r) => r.selectedNet),
    poolNetPositive: sum((r) => r.summary?.netPositive),
    poolNetZero: sum((r) => r.summary?.netZero),
    poolNetNegative: sum((r) => r.summary?.netNegative),
    adoptedNetPositive: sum((r) => (Number(r.selectedNet) > 0 ? 1 : 0)),
    adoptedNetZero: sum((r) => (Number(r.selectedNet) === 0 ? 1 : 0)),
    adoptedNetNegative: sum((r) => (Number(r.selectedNet) < 0 ? 1 : 0)),
    delta: Object.fromEntries(METRIC_KEYS.map((k) => [k, sum((r, s) => (s.configs[key].delta?.[k] ?? 0))])),
    deltaDenominator: n,
    evidence,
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
 * 跑整套离线评测。外部依赖可注入（`deps`），便于在 22-A/22-C/23-A..D 尚未就位时做合成测试。
 * 单样本失败记为 `samples[id].ok === false` 并计入 `summary.failed`；参数 / 模块级失败直抛。
 */
export async function runRoundCloseupsEval({
  models = null, specs = null, catalog = null, deps = null,
  now = () => new Date().toISOString(), command = null,
} = {}) {
  const chosen = specs ?? selectSpecs(models);
  if (!Array.isArray(chosen) || chosen.length === 0) {
    throw new Error('样本集合为空集：没有任何模型可评估（--models 至少给一个已知 id）');
  }
  const cat = catalog ?? loadSuiteCatalog();
  const d = deps ?? await defaultDeps();
  for (const key of REQUIRED_DEPS) {
    if (typeof d[key] !== 'function') {
      const mod = CLOSEUP_MODULES.find((m) => m.export === key);
      throw new Error(`运行依赖缺少函数 ${key}${mod ? `（${mod.file} 未就位或未导出 ${key}）` : '（运行依赖未注入）'}`);
    }
  }

  const startedAt = Date.now();
  const samples = {};
  const failed = [];
  for (const spec of chosen) {
    try {
      samples[spec.id] = await evaluateSample({ spec, catalog: cat, d });
    } catch (err) {
      failed.push(spec.id);
      samples[spec.id] = FAILED_SAMPLE(spec, String(err?.message ?? err));
    }
  }

  const okSamples = Object.values(samples).filter((s) => s.ok === true);
  const configs = {};
  for (const key of CONFIG_KEYS) configs[key] = configAggregate(okSamples, key);
  const risk = okSamples.reduce((acc, s) => {
    const r = s.risk || {};
    acc.entries += Number(r.entries) || 0;
    acc.riskFlagged += Number(r.riskFlagged) || 0;
    acc.demoted += Number(r.demoted) || 0;
    acc.correct += Number(r.correct) || 0;
    acc.wrong += Number(r.wrong) || 0;
    acc.unverifiable += Number(r.unverifiable) || 0;
    acc.flaggedOnly += Number(r.flaggedOnly) || 0;
    return acc;
  }, { ...emptyRisk(), wrongDetails: undefined });
  delete risk.wrongDetails;
  const coverage = okSamples.reduce((acc, s) => {
    acc.validRounds += Number(s.coverage?.validRounds) || 0;
    acc.coveredAny += Number(s.coverage?.coveredAny) || 0;
    acc.coveredAll += Number(s.coverage?.coveredAll) || 0;
    return acc;
  }, { validRounds: 0, coveredAny: 0, coveredAll: 0, coverageAny: null, coverageAll: null });
  coverage.coverageAny = ratio(coverage.coveredAny, coverage.validRounds);
  coverage.coverageAll = ratio(coverage.coveredAll, coverage.validRounds);

  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: now(),
    elapsedMs: Date.now() - startedAt,
    command,
    models: chosen.map((s) => s.id),
    budget: {
      retakePlanned: RETAKE_BUDGET,
      closeupShots: RETAKE_BUDGET,
      size: CLOSEUP_SIZE,
      maxTotalViews: MAX_CLOSEUP_VIEWS,
    },
    offlineLimits: [...LIMITS],
    summary: {
      samples: chosen.length,
      scored: okSamples.length,
      failed,
      // 证据统计的单位声明（JSON 侧显式标明视角 / 候选，避免两种分母互相代替）。
      units: {
        evidence: { ...EVIDENCE_UNITS },
        note: 'views = 按「候选 × 视角」逐条计数；candidates = 按物理有效 round 候选计数（每个候选最多一次）。',
      },
      applicable: okSamples.filter((s) => s.applicability?.applicable === true).length,
      inapplicable: okSamples.filter((s) => s.applicability?.applicable !== true).map((s) => s.id),
      configs,
      coverage,
      risk,
      pairs: {
        originalVsWide: pairCompare(okSamples, 'original', 'wide'),
        originalVsCloseup: pairCompare(okSamples, 'original', 'closeup'),
        wideVsCloseup: pairCompare(okSamples, 'wide', 'closeup'),
        closeupVsInternal: pairCompare(okSamples, 'closeup', 'internal'),
        closeupVsGuarded: pairCompare(okSamples, 'closeup', 'guarded'),
        internalVsGuarded: pairCompare(okSamples, 'internal', 'guarded'),
      },
    },
    samples,
  };
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── Markdown / stdout（纯函数，零 I/O）───────────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report)) throw new Error('report 必须是 runRoundCloseupsEval 的返回');
  if (!isPlainObject(report.samples) || Object.keys(report.samples).length === 0) {
    throw new Error('报告样本为空集：没有可渲染的模型结果');
  }
}

const CONFIG_LABEL = Object.freeze({
  original: '原图（Phase 21）',
  wide: '全景三张 @1280（Phase 22 planned）',
  closeup: '真实特写三张 + 21-A/21-B',
  internal: '特写 + 23-B/旧 21-B',
  guarded: '特写 + 23-B/23-C',
});

const ratioCell = (num, den) => (den > 0 ? `${fmt(round4(num / den))}（${fmt(num, 0)}/${fmt(den, 0)}）` : 'null（分母 0）');
const dirCell = (dir) => (Array.isArray(dir) ? `\`${dir.map((v) => Number(v).toFixed(3)).join(', ')}\`` : '—');

function configRow(sample, key) {
  const r = sample.configs?.[key];
  if (!r) return `| \`${escapeCell(sample.id)}\` | ${CONFIG_LABEL[key]} | —（不适用） | — | — | — | — | — | — |`;
  return `| \`${escapeCell(sample.id)}\` | ${CONFIG_LABEL[key]} | ${fmt(totalViewsOf(r), 0)} | `
    + `${r.selectedId ? `\`${escapeCell(r.selectedId)}\`` : '（保持基线）'} | ${fmt(r.selectedNet, 0)} | `
    + `${fmt(r.selectedMetrics?.partOnly)} | ${fmt(r.selectedMetrics?.partColor)} | `
    + `${fmt(r.selectedMetrics?.connection)} | ${fmt(r.selectedMetrics?.position)} |`;
}

export function formatRoundCloseupMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const okSamples = samples.filter((s) => s.ok === true);
  const failed = report.summary?.failed ?? [];
  const lines = [];
  lines.push(`# Phase 23-E 圆板局部特写离线评测（${(report.models || []).map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  lines.push(`- 评分成功：${okSamples.length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push(`- 预算：planned ${report.budget?.retakePlanned ?? RETAKE_BUDGET} 张；特写 ${report.budget?.closeupShots ?? RETAKE_BUDGET} 张；`
    + `全部分辨率 ${report.budget?.size ?? CLOSEUP_SIZE}；每配置原视角 + 补拍 ≤ ${report.budget?.maxTotalViews ?? MAX_CLOSEUP_VIEWS}`);
  lines.push(`- 可规划样本：${report.summary?.applicable ?? 0}；无物理有效圆板（只跑 original）：`
    + `${(report.summary?.inapplicable || []).length ? report.summary.inapplicable.map((x) => `\`${x}\``).join(' / ') : '无'}`);
  lines.push('');
  lines.push('> 口径：诊断 / 冻结 / 规划 / 特写规划各一次；参考件只用于隔离渲染与决策冻结之后的离线评分。');
  lines.push('> 全景与特写都是**模拟渲染**（用参考模型当场景），不是实拍；零提升与零圆板是正常结果。');
  lines.push('');

  lines.push('## 每样本 × 配置：视角数、采纳、净增与四指标');
  lines.push('');
  lines.push('| 样本 | 配置 | 视角数 | 采纳 | 净增 | Part-only | Part+Color | Connection | Position |');
  lines.push('|---|---|---:|---|---:|---:|---:|---:|---:|');
  for (const s of okSamples) for (const key of CONFIG_KEYS) lines.push(configRow(s, key));
  lines.push('');
  lines.push('- 未采纳时净增必须为 0（弃权不得换模型）；四指标是 `selectedMetrics`，不是相对基线的差。');
  lines.push('- `—（不适用）`：该样本没有可规划的特写（无物理有效圆板 / 22-A 空计划），四个非 original 配置为 null。');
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
  lines.push('- 五个配置共用**同一个**冻结候选池，所以「池尝试 / 池物理有效」跨配置应完全相同（不同就是 bug）。');
  lines.push('');

  lines.push('## 配对比较（只使用两侧都成功的样本）');
  lines.push('');
  lines.push('| 比较 | 配对样本 | 净增差（后−前）合计 | 更好 / 相同 / 更差 | ΔPart-only | ΔPart+Color | ΔConnection | ΔPosition |');
  lines.push('|---|---:|---:|---|---:|---:|---:|---:|');
  const pairDesc = {
    originalVsWide: 'original → wide（加全景三张）',
    originalVsCloseup: 'original → closeup（加特写三张）',
    wideVsCloseup: 'wide → closeup（同三方向，全景 → 特写）',
    closeupVsInternal: 'closeup → internal（加 23-B 内部证据）',
    closeupVsGuarded: 'closeup → guarded（加 23-B + 23-C）',
    internalVsGuarded: 'internal → guarded（再加 23-C 材质风险）',
  };
  for (const [name, p] of Object.entries(report.summary.pairs || {})) {
    lines.push(`| ${pairDesc[name] ?? name} | ${fmt(p.paired, 0)} | `
      + `${p.paired ? fmt(p.selectedNetDeltaSum, 0) : 'null（无配对）'} | `
      + `${p.paired ? `${p.better} / ${p.same} / ${p.worse}` : '—'} | `
      + `${fmt(p.metrics?.partOnly)} | ${fmt(p.metrics?.partColor)} | ${fmt(p.metrics?.connection)} | ${fmt(p.metrics?.position)} |`);
  }
  lines.push('');
  lines.push('- 净增差按「后 − 前」配对求和；没有配对样本时记 null，不写 0 冒充。');
  lines.push('');

  lines.push('## 有效圆板整组入镜（23-A 的 coveredIds 是几何预测；像素可测见下一节实测）');
  lines.push('');
  lines.push('| 样本 | 有效圆板 | 逐方向整组入镜（预测） | 任一张入镜 | 三张全入镜 | 覆盖率（任一） | 覆盖率（全三张） |');
  lines.push('|---|---:|---|---:|---:|---|---|');
  for (const s of okSamples) {
    const c = s.coverage || {};
    const perShot = (s.shots || []).map((shot) => `\`${escapeCell(shot.photoId)}\` ${shot.coveredIds.length}`).join('<br>') || '—';
    lines.push(`| \`${escapeCell(s.id)}\` | ${fmt(c.validRounds, 0)} | ${perShot} | ${fmt(c.coveredAny, 0)} | ${fmt(c.coveredAll, 0)} | `
      + `${ratioCell(c.coveredAny, c.validRounds)} | ${ratioCell(c.coveredAll, c.validRounds)} |`);
  }
  lines.push('');
  lines.push('- `coveredIds` 是 23-A 按投影框与安全边距算出的**几何预测**：只包含新增圆板整组都在画面内的候选，部分入镜不计整组。');
  lines.push('- 覆盖率分母 = 该样本物理有效 round 候选数；分母为 0 记 null。预测不等于像素可测，实测见下方逐视角表。');
  lines.push('');

  lines.push('## 外形 / 内部：可测、支持、强反证、采纳（只计物理有效 round；**视角与候选两种单位分列**）');
  lines.push('');
  lines.push('| 样本 | 配置 | round 行 | 物理有效 | 外形实测候选(≥1) | 外形两非共线候选 | 内部观测视角 | 内部实测视角 | 内部确证视角 | 内部反证视角 | 内部实测候选(≥1) | 内部两非共线实测候选 | 受支持 | 未受支持 | 视角级强反证 | 采纳 | 受支持且净正 | 未受支持但净正 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of okSamples) {
    for (const key of CONFIG_KEYS) {
      const r = s.configs?.[key];
      if (!r) continue;
      const e = evidenceStatsOf(r);
      if (e.roundRows === 0) continue;
      lines.push(`| \`${escapeCell(s.id)}\` | ${CONFIG_LABEL[key]} | ${e.roundRows} | ${e.roundValid} | ${e.roundMeasured} | `
        + `${e.roundMeasuredTwoViews} | ${e.internalObserved} | ${e.internalMeasured} | ${e.internalConclusive} | ${e.internalContra} | `
        + `${e.internalMeasuredCandidates} | ${e.internalMeasuredTwoViews} | `
        + `${e.roundSupported} | ${e.roundUnsupported} | ${e.roundContradicted} | `
        + `${e.roundAdopted} | ${e.roundNetPositiveSupported} | ${e.roundNetPositiveUnsupported} |`);
    }
  }
  lines.push('');
  lines.push('- **单位**：列名带「候选」的按物理有效 round 候选计（每个候选最多一次）；带「视角」的按「候选 × 视角」逐条计。两种单位不得相加或互相代替。');
  lines.push('- 「外形实测候选(≥1)」= 21-A 某视角 `measured > 0` 的候选（weak / contradicts 也算）；「外形两非共线候选」= 其中至少两条按实际注册方向 |dot| ≤ 0.9。两者都不是「支持」。');
  lines.push('- 「内部观测视角」只计 23-B **真实特写**的 `views[].internal`；原图占位（`reason=not-closeup` / `closeup=false`）已排除，不进分母。带画外 / 不可见 / no-texture / budget 等具体原因的仍算观测，但不算实测。');
  lines.push('- 「内部实测视角」= `internal.measured > 0`；「内部确证视角」**仅** `internal.state === \'supports\'`；「内部反证视角」仅 `state === \'contradicts\'`。局部弱读（`state=\'weak\'` 或只有残缺弧、`support > 0` 而未定性）一律不算确证。');
  lines.push('- 物理无效的圆板只计入 round 行，不计入有效/实测/支持/净正；「未受支持但净正」是真实拒绝而非收益证据。');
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

  lines.push('## 材质风险降级（closeup → guarded；只按真值几何命中判断对错）');
  lines.push('');
  lines.push('| 样本 | 颜色行 | 被标风险 | 降级件数 | 命中真值·正确（误伤） | 命中真值·错误（成功拦截） | 不可核实（无几何命中） | 有风险但未降级 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of okSamples) {
    const r = s.risk || {};
    if (!r.entries) continue;
    lines.push(`| \`${escapeCell(s.id)}\` | ${fmt(r.entries, 0)} | ${fmt(r.riskFlagged, 0)} | ${fmt(r.demoted, 0)} | `
      + `${fmt(r.correct, 0)} | ${fmt(r.wrong, 0)} | ${fmt(r.unverifiable, 0)} | ${fmt(r.flaggedOnly, 0)} |`);
  }
  const tr = report.summary?.risk;
  if (tr && tr.entries) {
    lines.push(`| **全部样本合计** | ${fmt(tr.entries, 0)} | ${fmt(tr.riskFlagged, 0)} | ${fmt(tr.demoted, 0)} | `
      + `${fmt(tr.correct, 0)} | ${fmt(tr.wrong, 0)} | ${fmt(tr.unverifiable, 0)} | ${fmt(tr.flaggedOnly, 0)} |`);
  }
  lines.push('');
  lines.push('- 降级 = 同一候选同一新增件在 closeup 里 `supported=true` 且带色号，在 guarded 里 `supported!=true`。23-C 只可压低支持，不得改色号或新增建议。');
  lines.push('- **正确（误伤）** = 原建议色等于真值件颜色：降级把一个本来对的建议拦掉了；**错误（成功拦截）** = 原建议色与真值件颜色不同；**不可核实** = 该新增件没有几何命中 truthId，无法判断对错。');
  lines.push('- 「有风险但未降级」= 23-C 标了风险却仍保留 supported=true（阴性对照：不能把所有风险一律否决）。');
  lines.push('');

  lines.push('## 逐视角细节（特写：计划相机与实测像素）');
  lines.push('');
  lines.push('| 样本 | photoId | az | el | zoom | hw | 名义全景 hw | 中心（网格） | dir（物体→相机） | 实测像素 | 前景占比 | 全景像素 | 前景占比(全景) | 整组入镜(预测) |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---|---|---|---:|---:|---:|---:|---:|');
  for (const s of okSamples) {
    for (const v of s.views?.closeup || []) {
      const m = v.measured || {};
      lines.push(`| \`${escapeCell(s.id)}\` | \`${escapeCell(v.photoId)}\` | ${fmt(v.az, 1)} | ${fmt(v.el, 1)} | ${fmt(v.zoom)} | `
        + `${fmt(v.hw)} | ${fmt(v.nominalHw)} | \`${(v.center || []).map((x) => Number(x).toFixed(2)).join(', ')}\` | `
        + `${dirCell(v.dir)} | ${m.w ?? '—'}×${m.h ?? '—'} | ${fmt(m.foreground)} | ${m.wideW ?? '—'}×${m.wideH ?? '—'} | `
        + `${fmt(m.wideForeground)} | ${(v.coveredIds || []).length} |`);
    }
  }
  lines.push('');
  lines.push('- 「计划」列（az/el/zoom/hw/中心/dir/整组入镜）来自 23-A，是几何预测；「实测」列来自 23-D 的渲染掩膜，是真实像素统计。');
  lines.push('- 全景与特写必须同机位同方向（逐张相机方向一致），像素边长都必须是 1280；任何不符会显式失败、样本记失败。');
  lines.push('');

  lines.push('## 逐候选决策（每样本原图与特写两侧）');
  lines.push('');
  for (const s of okSamples) {
    lines.push(`### \`${s.id}\``);
    lines.push('');
    const src = s.source || {};
    lines.push(`- 来源：\`${src.photos}\` / \`${src.dir ?? '—'}\`；尺寸 \`${src.dimsText ?? '—'}\``);
    if (src.nature === 'synthetic-photos') lines.push('- 样本性质：**合成照片**（由真值模型无头渲染的控制图），真值即生成源。');
    else if (src.nature === 'real-photos') lines.push(`- 样本性质：**真实照片**；参考类型 \`${src.truthKind ?? '—'}\`：${src.note ?? ''}`);
    lines.push(`- 诊断：件数 ${fmt(s.diagnosis?.parts, 0)}；体素 ${fmt(s.diagnosis?.voxelCount, 0)}；尺寸来源 \`${s.diagnosis?.dimsSource ?? '—'}\``);
    lines.push(`- 适用：${s.applicability?.applicable ? '是' : `否（${escapeCell(s.applicability?.reason ?? '—')}）`}；`
      + `物理有效 round ${fmt(s.applicability?.validRounds, 0)} / 候选 ${fmt(s.applicability?.candidates, 0)}`);
    lines.push(`- planned 机位：${(s.plan?.planned || []).length ? s.plan.planned.map((p) => `\`${escapeCell(p.photoId)}\` (${p.az}°,${p.el}°)`).join('<br>') : '—'}`);
    lines.push(`- 原视角：${(s.views?.original || []).map((v) => `\`${escapeCell(v.photoId)}\``).join(' / ') || '—'}`);
    for (const key of CONFIG_KEYS) {
      const r = s.configs?.[key];
      if (!r) { lines.push(`- ${CONFIG_LABEL[key]}：—（不适用）`); continue; }
      lines.push(`- ${CONFIG_LABEL[key]}：attempted=${fmt(r.stats?.attempted, 0)}，valid=${fmt(r.stats?.valid, 0)}，`
        + `采纳 ${r.selectedId ? `\`${escapeCell(r.selectedId)}\`` : '（保持基线）'}，净增 ${fmt(r.selectedNet, 0)}`);
    }
    lines.push('');
    const rows = Array.isArray(s.configs?.closeup?.rows) ? s.configs.closeup.rows : [];
    if (!rows.length) {
      lines.push('- 逐候选（closeup）：**空池**（弃权是合法输出）。');
      lines.push('');
      continue;
    }
    lines.push('| 候选 | kind | source | 物理 | eligible | 采纳(closeup) | 采纳(guarded) | 证据 | Part-only | 净增 | 彩色 Part+Color |');
    lines.push('|---|---|---|---|---|---|---|---|---:|---:|---:|');
    const guardedRows = new Map((s.configs?.guarded?.rows || []).map((r) => [r.id, r]));
    for (const r of rows.slice(0, 30)) {
      const g = guardedRows.get(r.id);
      lines.push(`| \`${escapeCell(r.id)}\` | ${escapeCell(r.kind)} | ${escapeCell(r.source)} | `
        + `${r.physicalValid ? '可行' : '不可行'} | ${r.eligible ? '是' : '否'} | ${r.adopted ? '**是**' : '否'} | `
        + `${g ? (g.adopted ? '**是**' : '否') : '—'} | ${r.evidence?.supported ? '支持' : '拒绝'} | `
        + `${fmt(r.metrics?.partOnly)} | ${fmt(r.parts?.netMatches, 0)} | ${r.coloredMetrics ? fmt(r.coloredMetrics.partColor) : '—'} |`);
    }
    lines.push('');
    if (rows.length > 30) lines.push(`> 仅列前 30 条（按原池顺序）；完整 ${rows.length} 条见 JSON。`, '');
  }

  lines.push('## 离线口径与限制');
  lines.push('');
  for (const note of report.offlineLimits || LIMITS) lines.push(`- ${note}`);
  lines.push('');

  return `${lines.join('\n')}\n`;
}

export function formatStdoutSummary(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const failed = report.summary?.failed ?? [];
  const lines = [];
  lines.push(`Phase 23-E 圆板局部特写离线评测：${(report.models || []).join(' / ')}`);
  lines.push(`- 评分成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.join('、')}` : ''));
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`- ${s.id}：**失败** ${s.error}`); continue; }
    const parts = CONFIG_KEYS.map((key) => {
      const r = s.configs?.[key];
      return r ? `${key}=${r.selectedId ?? '基线'}(净增 ${fmt(r.selectedNet, 0)})` : `${key}=null`;
    });
    const c = s.coverage || {};
    lines.push(`- ${s.id}：可规划=${s.applicability?.applicable ? '是' : '否'}；`
      + `整组入镜 ${fmt(c.coveredAny, 0)}/${fmt(c.validRounds, 0)}（全三张 ${fmt(c.coveredAll, 0)}）；${parts.join('，')}`);
  }
  const tr = report.summary?.risk;
  if (tr && tr.entries) {
    lines.push(`- 材质风险：降级 ${fmt(tr.demoted, 0)} 件（命中真值 正确/错误/不可核实 = ${fmt(tr.correct, 0)}/${fmt(tr.wrong, 0)}/${fmt(tr.unverifiable, 0)}）`);
  }
  const cw = report.summary?.configs?.wide;
  const cc = report.summary?.configs?.closeup;
  lines.push(`- @1280 全景 vs 特写：净增合计 ${fmt(cw?.selectedNetSum, 0)} vs ${fmt(cc?.selectedNetSum, 0)}`
    + `（样本 ${fmt(cw?.samples, 0)}/${fmt(cc?.samples, 0)}）`);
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
    fs.writeFileSync(target, formatRoundCloseupMarkdown(report), 'utf8');
    written.push(target);
  }
  return written;
}

function commandOf(args) {
  const parts = ['node', 'tools/eval-round-closeups.mjs', '--suite'];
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
      const report = await runRoundCloseupsEval({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-round-closeups: ${String(err?.message || err)}`);
    process.exitCode = 2;
  }
}
