#!/usr/bin/env node
/**
 * @fileoverview Phase 24-E 主动特写离线评测 CLI：旧三张特写 vs 联合优化方向+取景的新三张特写，
 * 在同一批新像素上再叠一层「反事实双假设渲染证据（24-B）」与「保守材质复核（24-C）」。
 *
 * ── 五个配置（JSON 键顺序即此顺序，全部是 21-D `runSample` 的完整返回结构）──────────
 *  · `original`：Phase 21 原图基线（21-A 证据 + 21-B 颜色）；
 *  · `legacy`  ：完全复现 Phase 23 的 guarded —— 22-A 补拍机位 → 23-A 特写 → 真实渲染 →
 *                23-B 内部证据 + 23-C 材质风险。**从原始照片独立重新生成和渲染，不读任何历史报告**；
 *  · `active`  ：24-A 联合优化的新三张特写（方向 + 取景一起选），23-B + 23-C；
 *  · `contrast`：与 active **同一批像素**，只把几何证据换成 24-B（D 预计算并逐候选复用），颜色仍 23-C；
 *  · `guarded` ：与 active **同一批像素**，24-B 几何证据 + 24-C 保守材质复核（只可再降级）。
 *
 * ── 一次冻结、按网格归因（WeakMap）─────────────────────────────────────────
 *  每样本只 `freezeRoundPool` 一次（128+128 预算不变），把证据 / 颜色回调写进按**观测网格对象**
 *  索引的 WeakMap：原图 → 21-A/21-B；legacy/active → 23-B/23-C；contrast/guarded → 从 24-D 的
 *  `byId` 取**同一个候选**的 24-B 回包（深拷贝，防止跨组串改）；guarded 的颜色再换成 24-C。
 *  收到未登记网格一律显式失败，绝不按「看起来像」猜归因。
 *
 * ── 顺序与隔离（真值只在两处出现）──────────────────────────────────────────
 *  1. 诊断（照片 + 声明尺寸）→ 冻结候选池（21-C，看不到真值）；
 *  2. 先确定旧（22-A → 23-A）与新（24-A）**全部机位**：只拿白名单 {model,catalog,grid,candidates[,poses],size}；
 *  3. 计划全部冻结后才读参考模型，严格隔离地模拟渲染**两组三张** 1280 真特写（只把投影相机交给渲染）
 *     并逐张核验相机 / 像素 / 无标签；
 *  4. 24-D 只拿完整重建基线 + 物理有效 round 候选 + 主动观测网格 + 主动 shots + 24-B 函数，
 *     渲染预测假设并逐候选打分（绝不接触真值）；调用前后核对候选数量与 id；
 *  5. 五个配置逐一用冻结池复放（只换观测网格），审计漂移 / 同池 / 分组一致；
 *  6. **全部决策冻结之后**才用 21-D `runSample` 做物理复验 + 独立离线评分。
 *
 * ── 诚实性铁律 ──────────────────────────────────────────────────────────────
 *  · 真值只用于「模拟照片渲染」与「决策冻结之后」的离线评分，绝不参与规划 / 筛选 / 排序 / 证据判定；
 *  · 报错、坏回包、相机错配、漂移、不同池、预算超限一律让样本失败（不得当弃权）；
 *  · 零增益 / 弱读数 / 弃权 / 无可用机位都是正常结果，不改退出码；
 *  · 物理无效不计收益；分母为 0 的比率一律 `null`，不写 0 冒充；
 *  · 24-B 只在真实特写上做对照，非特写原图是 `unusable/not-closeup` 占位，**不算观测也不投票**；
 *  · 报告绝不写整图 / 像素缓冲 / 完整模型；rows 保留逐视角 comparison 与 mixture 及全部旧诊断。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/eval-active-round.mjs --suite --json out/phase24/report.json --md out/phase24/report.md
 *   node tools/eval-active-round.mjs --suite --models lantern,mecha
 *   node tools/eval-active-round.mjs --help
 *
 * 只写 `--json` / `--md` 指定的文件（必要时创建父目录）；不联网、不提交、不改其它文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { validate } from '../src/core/core.js';
import { buildMultilayerIndex } from './multilayer-catalog.mjs';
import {
  ROOT, METRIC_KEYS, SUITE_MODELS, parseCliArgs, selectSpecs, loadSuiteCatalog, diagnoseSample,
  readJSON, stripHeavy, assertNoHeavy, partSignature, validateVisualHull,
} from './eval-candidate-reachability.mjs';
import { runSample } from './eval-round-search.mjs';
import {
  MAX_TOTAL_VIEWS, RETAKE_BUDGET, assertNoReferenceLeak, assertReplayStability,
  validateFrozenPool, validateReplayShape, validateRoundPlan,
} from './eval-round-retakes.mjs';
import {
  EVIDENCE_UNITS, evidenceStatsOf, riskDemotionStats,
  validateCloseupPlan, validateCloseupRenderedViews,
} from './eval-round-closeups.mjs';
import { extendGrid } from './eval-retakes.mjs';
import { freezeRoundPool } from './round-retake-search.mjs';
import { planRoundRetakes } from './round-retake-planner.mjs';
import { planRoundCloseups } from './round-closeup-plan.mjs';
import { scoreRoundEvidence } from './round-evidence.mjs';
import { estimateRoundColors } from './round-colors.mjs';
import { scoreRoundInternal } from './round-internal-evidence.mjs';
import { estimateRoundMaterialColors } from './round-material.mjs';
import { makeRetakeCamera } from './retake-visibility.mjs';
import { compareLocalParts } from './local-part-truth.mjs';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';

export const REPORT_SCHEMA = 'brickkit-phase24-active-round-eval/1';

/** 五个配置（顺序固定；JSON 键顺序即此顺序）。 */
export const CONFIG_KEYS = Object.freeze(['original', 'legacy', 'active', 'contrast', 'guarded']);
/** 需要视觉观测的四个配置：无物理有效圆板 / 无可用机位时逐一显式 null。 */
export const ACTIVE_CONFIG_KEYS = Object.freeze(['legacy', 'active', 'contrast', 'guarded']);

/** 主动特写与旧特写都是 1280 真渲染：禁止放大插值冒充。 */
export const ACTIVE_SIZE = 1280;
/** 每组特写固定三张（22-A → 23-A 与 24-A 各自一张不多不少）。 */
export const ACTIVE_BUDGET = RETAKE_BUDGET;
/** 每配置原视角 + 追加 ≤ 8（沿用 21-A / 22-C 的观测上限）。 */
export const MAX_ACTIVE_VIEWS = MAX_TOTAL_VIEWS;
const ROUND_KIND = 'round';

/** 24-E 动态加载的新 A–D（文件 → 导出 → 用途）。缺任一个都显式报 MODULE_MISSING。 */
export const ACTIVE_MODULES = Object.freeze([
  Object.freeze({ file: 'active-round-plan.mjs', export: 'planActiveRoundShots', label: '24-A 联合机位规划' }),
  Object.freeze({ file: 'round-hypothesis.mjs', export: 'scoreRoundHypothesis', label: '24-B 双假设对照证据' }),
  Object.freeze({ file: 'round-material-review.mjs', export: 'reviewRoundMaterial', label: '24-C 材质风险复核' }),
  Object.freeze({ file: 'round-hypothesis-render.mjs', export: 'compareRoundRenders', label: '24-D 双假设渲染' }),
]);

/** 渲染模块与 A–D 一起动态加载（无头渲染很重，不 import 就不起浏览器）。 */
const RENDER_MODULE = Object.freeze({ file: 'round-closeup-render.mjs', export: 'renderRoundCloseups', label: '23-D 真实局部特写渲染' });

const REQUIRED_DEPS = Object.freeze([
  'diagnoseSample', 'readTruth', 'compareLocalParts', 'evaluateAgainstGroundTruth', 'runSample',
  'freezeRoundPool', 'planRoundRetakes', 'planRoundCloseups', 'scoreRoundEvidence', 'estimateRoundColors',
  'scoreRoundInternal', 'estimateRoundMaterialColors', 'renderRoundCloseups', 'makeRetakeCamera',
  'planActiveRoundShots', 'scoreRoundHypothesis', 'reviewRoundMaterial', 'compareRoundRenders',
]);

/** 规划入参白名单：只给已冻结预测几何（模型 / 目录 / 网格 / 白名单候选 / 尺寸）。 */
const LEGACY_PLAN_ARG_KEYS = Object.freeze(['model', 'catalog', 'grid', 'candidates']);
const LEGACY_CLOSEUP_ARG_KEYS = Object.freeze(['model', 'catalog', 'grid', 'candidates', 'poses', 'size']);
const ACTIVE_PLAN_ARG_KEYS = Object.freeze(['model', 'catalog', 'grid', 'candidates', 'size']);
/** 隔离渲染入参白名单。 */
const CLOSEUP_RENDER_ARG_KEYS = Object.freeze(['model', 'catalog', 'dims', 'shots']);
/** 24-D 入参白名单（完整重建基线 + 白名单候选 + 主动观测网格 + 投影相机 + 24-B 函数）。 */
const HYPOTHESIS_RENDER_ARG_KEYS = Object.freeze(['model', 'catalog', 'grid', 'candidates', 'shots', 'scoreRoundHypothesis']);
/** 传给渲染 / 24-D 的单张 shot 允许的字段（coveredIds 等计划侧信息不得进入渲染）。 */
const SHOT_RENDER_KEYS = Object.freeze(['photoId', 'az', 'el', 'size', 'cam', 'zoom']);
const CAM_KEYS = Object.freeze(['cx', 'cy', 'cz', 'hw', 'hh', 'dir', 'u_axis', 'v_axis']);

/** 离线口径与局限（JSON 与 Markdown 同源）。 */
export const LIMITS = Object.freeze([
  '两组特写（legacy / active）都是**模拟**观测：用参考模型在无头 Chromium 里按固定正交相机真实渲染，作为「真去特写会看到什么」的替身；不是实拍，不能外推为真实拍摄收益。',
  'original = Phase 21 原图基线；legacy = 22-A 旧补拍 → 23-A 特写 → 23-B + 23-C（完全复现 Phase 23 的 guarded，但由原始照片独立重新规划、重新渲染，不读历史报告）；active = 24-A 联合优化的新三张特写 + 23-B + 23-C；contrast = 同 active 像素、24-B 证据 + 23-C；guarded = 同 active 像素、24-B + 24-C。',
  '五个配置共用**同一个**冻结候选池（22-C freezeRoundPool 一次，128+128 预算不变）；新增视角只允许改变圆板行的观测证据，非圆板行与旧赢家漂移一律失败。',
  '同一个样本最多追加三张特写，原视角全部保留、顺序与方向不得改写，合计 ≤ 8。',
  '24-A 的 coveredIds 是**几何预测**（整组是否落在画幅内并留安全余量），本工具核对它与有效圆板候选的对应关系，不据此判定像素可测；像素可测由渲染掩膜与 21-A/23-B/24-B 的 measured 计数如实统计。',
  '24-B 只在真实特写上做反事实对照：非特写原图记 unusable/not-closeup，是占位不是观测；一张照片不能重复投票。24-B / 24-C 都只能压支持、不得升级，也不得改建议色号或几何。',
  '24-C 的 mixture 必须逐件逐视角给出（真缺证据写 applicable:false，不能省略）：物理有效圆板缺 mixture、或 reason=plate-not-in-model（把新增件当成基线缺件）一律显式失败，不能写成弃权或「无风险」。风险 / 无风险只在 applicable!==false 的观测上计，不适用单列；风险率分母为 0 记 null。',
  'contrast 与 active 是同一批像素：contrast 只替换几何证据（23-B → 24-B），颜色必须与 active 逐件一致；guarded 再换成 24-C，几何证据必须与 contrast 逐件一致、颜色只允许 supported:true→false。',
  '风险降级的「正确/错误」按「降级前的建议色号 vs 命中 truthId 的真值件颜色」独立对照；没有几何命中一律记为不可核实，不当成正确或错误。',
  '灯笼是真实照片但参考为 v10 重建模型（不是独立采样真值）；小屋 / 机甲是合成控制照片，真值即生成源——三个样本都不能代表真实拍摄分布。',
  '四指标由 evaluateAgainstGroundTruth 独立计算；净增与逐件明细由 compareLocalParts 在参考固定坐标系比对，两者口径不同，不能互相换算。',
  '配对比较（original↔legacy↔active↔contrast↔guarded）只使用两侧都成功评分的样本；候选单位与视角单位严格分开，不同配置的分母分别列出、绝不混算。',
]);

export const USAGE = `Phase 24-E 主动特写（联合机位 + 反事实双假设）离线评测 CLI

用法：
  node tools/eval-active-round.mjs --suite [--models <ids>] [--json <path>] [--md <path>]
  node tools/eval-active-round.mjs --help

参数：
  --suite            必选。跑离线评测套件（唯一模式）。
  --models <ids>     可选。逗号分隔子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
                     省略 = 全部三个样本；显式空集（如 --models ""）会报错。
  --json <path>      可选。写机读报告（逐候选 rows，含逐视角 comparison / mixture；不含整图 / 像素 / 模型）。
  --md <path>        可选。写中文 Markdown 汇总。
  --pretty           可选。JSON 缩进 2 空格（默认也是 2 空格）。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功（零提升 / 零圆板 / 无可用机位 / 弃权也是 0）
  1  跑完但有样本失败（坏回包、相机错配、漂移、不同池、预算超限、评分缺漏、物理复验不通过）
  2  参数错误、运行依赖（24-A..D / 23-D 渲染等）缺失等运行失败

口径：
  - 诊断 / 冻结各一次；旧新全部机位先定，然后才读参考件做两组隔离模拟渲染；决策冻结之后才离线评分。
  - 每组特写三张、${ACTIVE_SIZE}×${ACTIVE_SIZE}；每配置原视角 + 追加 ≤ ${MAX_ACTIVE_VIEWS}。
  - 只写 --json / --md 指定的文件。
`;

// ── 通用小工具（与 23-E 同口径，不引新语义）─────────────────────────────────

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const round4 = (v) => (isFiniteNumber(Number(v)) ? Math.round(Number(v) * 10000) / 10000 : null);
const fmt = (v, digits = 4) => (v === null || v === undefined || !isFiniteNumber(Number(v))
  ? '—'
  : Number(v).toFixed(digits));
const escapeCell = (v) => String(v).replace(/\|/g, '\\|');
const resolvePath = (p, rootDir = ROOT) => (path.isAbsolute(p) ? p : path.resolve(rootDir, p));
const ratio = (num, den) => (den > 0 ? round4(num / den) : null);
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
    method: typeof view.method === 'string' ? view.method : null,
  }));
}

function unitDir(dir) {
  if (!Array.isArray(dir) || dir.length < 3 || !dir.slice(0, 3).every(isFiniteNumber)) return null;
  const n = Math.hypot(dir[0], dir[1], dir[2]);
  return n > 0 ? [dir[0] / n, dir[1] / n, dir[2] / n] : null;
}

function dotOf(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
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
    throw new Error(`${context} 的参考模型无效：${spec?.truth ?? '—'}（隔离模拟渲染需要完整参考件）`);
  }
  return truth;
}

function foregroundRatio(view, size) {
  const mask = view?.mask;
  if (!mask || typeof mask.length !== 'number' || mask.length !== size * size) return null;
  let on = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) on++;
  return round4(on / (size * size));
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

/** 机位预算：原视角 + 追加 ≤ 8（不静默丢机位）。 */
function assertViewBudget(originalCount, extraCount, kind, context) {
  if (originalCount + extraCount > MAX_ACTIVE_VIEWS) {
    throw new Error(`${context} 的 ${kind} 配置视角合计 ${originalCount}+${extraCount}=${originalCount + extraCount}`
      + ` 超过 ${MAX_ACTIVE_VIEWS} 上限（不静默丢机位）`);
  }
}

/** 深拷贝纯数据（24-B 回包只含字符串 / 数字 / 布尔 / 数组），防止跨组串改同一对象。 */
function clonePlain(value) {
  return JSON.parse(JSON.stringify(value));
}

// ── 动态加载 24-A..D + 23-D（函数内 import；测试可整组注入）──────────────────

/**
 * 只把「文件不存在」记为 missing（不抛）；文件存在但 import 失败或导出名不符原样抛出，
 * 绝不伪装成「模块没写」。
 */
export async function loadActiveModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const loaded = {};
  const missing = [];
  for (const { file, export: name } of [...ACTIVE_MODULES, RENDER_MODULE]) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) { missing.push({ file, export: name }); continue; }
    const mod = await import(pathToFileURL(target).href);
    if (typeof mod[name] !== 'function') throw new Error(`${file} 没有导出函数 ${name}（Phase 24 模块接口不符）`);
    loaded[name] = mod[name];
  }
  if (missing.length) {
    const err = new Error(`缺少 Phase 24 模块 ${missing.map((m) => m.file).join('、')}（目录 ${dir}）；`
      + '24-E 需要 active-round-plan.mjs、round-hypothesis.mjs、round-material-review.mjs、'
      + 'round-hypothesis-render.mjs、round-closeup-render.mjs 同时就位');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  return loaded;
}

async function defaultDeps() {
  const modules = await loadActiveModules();
  return {
    diagnoseSample,
    readTruth: (spec) => readJSON(spec.truth),
    compareLocalParts,
    evaluateAgainstGroundTruth,
    runSample,
    freezeRoundPool,
    planRoundRetakes,
    planRoundCloseups,
    scoreRoundEvidence,
    estimateRoundColors,
    scoreRoundInternal,
    estimateRoundMaterialColors,
    makeRetakeCamera,
    ...modules,
  };
}

// ── 24-A 规划回包校验（复用 23-E validateCloseupPlan，只补「同方向重复投票」闸门）──

/**
 * `planActiveRoundShots` 回包：空（不适用）或恰好三张独立 1280 真特写。
 * 取景合法性直接复用 `validateCloseupPlan`（hw=hh、zoom>1、中心只在 u/v 平面平移、方向与
 * 名义相机一致、不撞原视角、coveredIds 只指物理有效 round 候选），这里再补两条 24-A 特有的：
 *  · 三张 photoId 互不相同（一张照片不能重复投票，渲染器也会拒绝）；
 *  · 三张不能是同一方向（同一相机位置的两张「新照片」提供的不是独立证据）。
 */
export function validateActivePlan(plan, {
  grid, candidates = [], size = ACTIVE_SIZE, nominalCamera = null, context = 'sample',
} = {}) {
  const bad = (msg) => { throw new Error(`${context} 的主动机位规划无效：${msg}`); };
  if (!isPlainObject(plan)) bad('planActiveRoundShots() 没有返回对象');
  if (!isPlainObject(plan.diagnostics)) bad('缺少 diagnostics 对象（必须说明覆盖与未覆盖目标）');
  if (!Array.isArray(plan.shots)) bad('shots 必须是数组');
  if (plan.shots.length === 0) return { shots: [], diagnostics: stripHeavy(plan.diagnostics) };
  if (plan.shots.length !== ACTIVE_BUDGET) {
    bad(`shots 张数 ${plan.shots.length} 与固定预算 ${ACTIVE_BUDGET} 不符`);
  }
  const ids = plan.shots.map((s) => (isPlainObject(s) ? s.photoId : undefined));
  const seen = new Set();
  for (const [i, photoId] of ids.entries()) {
    if (typeof photoId !== 'string' || !photoId) bad(`shots[${i}].photoId 必须是非空字符串`);
    if (seen.has(photoId)) bad(`shots 的 photoId 重复：${photoId}（一张照片不能重复投票）`);
    seen.add(photoId);
  }
  const poses = plan.shots.map((shot) => ({ photoId: shot.photoId, az: shot.az, el: shot.el }));
  const checked = validateCloseupPlan(plan, {
    grid, poses, size, candidates, nominalCamera, context,
  });
  const dirs = checked.shots.map((shot) => unitDir(shot.cam.dir));
  for (let i = 0; i < dirs.length; i++) {
    for (let j = i + 1; j < dirs.length; j++) {
      if (!dirs[i] || !dirs[j]) bad(`shots[${i}]/shots[${j}] 的相机方向无法归一化`);
      if (Math.abs(dotOf(dirs[i], dirs[j])) >= 1 - 1e-6) {
        bad(`shots[${i}](${checked.shots[i].photoId}) 与 shots[${j}](${checked.shots[j].photoId}) 同方向`
          + '（同一相机位置的两张新照片不是独立证据）');
      }
    }
  }
  return checked;
}

/** 三张新机位的两两 |dot|（信息量诊断；非共线支持要求 ≤ 0.9）。 */
function pairwiseDots(shots) {
  const dirs = shots.map((shot) => unitDir(shot.cam.dir));
  const out = [];
  for (let i = 0; i < dirs.length; i++) {
    for (let j = i + 1; j < dirs.length; j++) {
      out.push({
        a: shots[i].photoId,
        b: shots[j].photoId,
        absDot: dirs[i] && dirs[j] ? round4(Math.abs(dotOf(dirs[i], dirs[j]))) : null,
        independent: Boolean(dirs[i] && dirs[j]) && Math.abs(dotOf(dirs[i], dirs[j])) <= 0.9 + 1e-9,
      });
    }
  }
  return out;
}

// ── 24-D 回包校验（调用前后核对候选数量与 id，绝不把漏项当弃权）───────────────

/**
 * `compareRoundRenders` 回包：`byId` 必须恰好覆盖**请求的物理有效 round 候选**，每个值是
 * 兼容 21-C 的 23-B 风格证据 {supported,score,reason,evidence,views}；stats 必须是真实计数。
 */
export function validateRoundRenders(result, { candidates = [], shots = [], context = 'sample' } = {}) {
  const bad = (msg) => { throw new Error(`${context} 的双假设渲染回包无效：${msg}`); };
  if (!isPlainObject(result)) bad('compareRoundRenders() 没有返回对象');
  const byId = result.byId;
  if (!(byId instanceof Map)) bad('byId 必须是 Map<candidateId, 24-B 结果>');
  const want = candidates.map((c) => c.id);
  const wantSet = new Set(want);
  const got = [...byId.keys()];
  for (const id of got) {
    if (!wantSet.has(id)) bad(`byId 多出非请求候选 ${id}（来源不一致）`);
  }
  for (const id of want) {
    if (!byId.has(id)) bad(`byId 缺少候选 ${id}（漏项，不得当弃权）`);
  }
  if (got.length !== want.length) {
    bad(`byId 覆盖 ${got.length} 个候选，与请求的 ${want.length} 个物理有效 round 候选不符（漏项或多项）`);
  }
  const shotIds = new Set(shots.map((s) => s.photoId));
  for (const id of want) {
    const entry = byId.get(id);
    const tag = `byId(${id})`;
    if (!isPlainObject(entry)) bad(`${tag} 不是对象`);
    if (typeof entry.supported !== 'boolean') bad(`${tag}.supported 必须是布尔值`);
    if (!isFiniteNumber(entry.score) || entry.score < 0 || entry.score > 1) bad(`${tag}.score 必须是 [0,1] 内的有限数`);
    if (typeof entry.reason !== 'string' || !entry.reason.trim()) bad(`${tag}.reason 必须是非空字符串`);
    if (!Array.isArray(entry.evidence)) bad(`${tag}.evidence 必须是数组`);
    if (!Array.isArray(entry.views)) bad(`${tag}.views 必须是数组`);
    if (entry.supported === true) {
      const ids = [...new Set(entry.evidence.filter((x) => typeof x === 'string' && x))];
      if (ids.length < 2) bad(`${tag} 声称受支持却少于两条不同 photoId（不得用单视角冒充双视角）`);
      for (const photoId of ids) {
        if (!shotIds.has(photoId)) bad(`${tag} 的支持证据引用了非主动特写 photoId ${photoId}`);
      }
    }
    for (const [i, view] of entry.views.entries()) {
      if (!isPlainObject(view)) bad(`${tag}.views[${i}] 不是对象`);
      if (typeof view.state !== 'string') bad(`${tag}.views[${i}].state 必须是字符串`);
      if (!isPlainObject(view.comparison)) bad(`${tag}.views[${i}] 缺少 comparison 诊断（24-B 契约）`);
      if (!['supports', 'contradicts', 'weak', 'unusable'].includes(view.comparison.state)) {
        bad(`${tag}.views[${i}].comparison.state 非法：${String(view.comparison.state)}`);
      }
    }
  }
  if (!isPlainObject(result.stats)) bad('缺少 stats 对象（必须给出真实渲染计数）');
  for (const key of ['modelsRendered', 'viewsRendered']) {
    if (!Number.isSafeInteger(result.stats[key]) || result.stats[key] < 0) {
      bad(`stats.${key} 必须是非负整数（收到 ${String(result.stats[key])}）`);
    }
  }
  if (result.stats.modelsRendered < want.length + 1) {
    bad(`stats.modelsRendered(${result.stats.modelsRendered}) 少于「完整基线 + ${want.length} 个候选」=${want.length + 1}`);
  }
  if (result.stats.viewsRendered < result.stats.modelsRendered) {
    bad(`stats.viewsRendered(${result.stats.viewsRendered}) 少于模型数(${result.stats.modelsRendered})`);
  }
  return result;
}

// ── 同像素分组一致性（contrast 不改色、guarded 不改几何 / 不升级）──────────────

/** 证据签名：只看几何结论与逐视角读数，**不含行级 reason**（21-C 会往里追加透明色说明）。 */
function evidenceGeometrySignature(row) {
  return JSON.stringify({
    supported: row?.evidence?.supported ?? null,
    score: row?.evidence?.score ?? null,
    ids: [...(Array.isArray(row?.evidence?.evidence) ? row.evidence.evidence : [])].sort(),
    views: (Array.isArray(row?.evidence?.views) ? row.evidence.views : []).map((view) => [
      view?.photoId ?? null, view?.state ?? null, view?.measured ?? null,
      view?.support ?? null, view?.contra ?? null,
    ]),
  });
}

/** 颜色签名：id + 建议色号 + 置信度 + 支持标志（不含诊断字段）。 */
function colorsSignature(colors) {
  return JSON.stringify((Array.isArray(colors?.parts) ? colors.parts : [])
    .map((entry) => [entry?.id ?? null, entry?.color ?? null, entry?.confidence ?? null, entry?.supported ?? null]));
}

/**
 * active / contrast / guarded 必须**同像素、同池、同几何候选**：
 *  · 三者候选 id 顺序与模型签名完全一致（只允许换证据 / 颜色）；
 *  · contrast 与 active 的颜色逐件一致（contrast 只动几何证据，不改颜色）；
 *  · guarded 与 contrast 的几何证据逐件一致（24-C 只碰颜色，不得改几何结论）；
 *  · guarded 只允许把 supported 从 true 压成 false：禁止升级、禁止改色号、禁止增删颜色行。
 */
export function assertActiveGroupsConsistent({ decisions = {}, context = 'sample' } = {}) {
  const active = decisions.active;
  const contrast = decisions.contrast;
  const guarded = decisions.guarded;
  if (!active || !contrast || !guarded) return true;
  const activeIds = active.candidates.map((c) => c.id);
  for (const [key, decision] of [['contrast', contrast], ['guarded', guarded]]) {
    const ids = decision.candidates.map((c) => c.id);
    if (JSON.stringify(ids) !== JSON.stringify(activeIds)) {
      throw new Error(`${context} 的 ${key} 分组候选池与 active 不一致（同像素分组必须严格同池）`);
    }
  }
  active.candidates.forEach((row, i) => {
    const con = contrast.candidates[i];
    const gua = guarded.candidates[i];
    if (partSignature(con.model) !== partSignature(row.model) || partSignature(gua.model) !== partSignature(row.model)) {
      throw new Error(`${context} 的同像素分组候选 ${row.id} 的模型与 active 不同（换证据不得改几何）`);
    }
    for (const key of ['kind', 'source']) {
      if (con[key] !== row[key] || gua[key] !== row[key]) {
        throw new Error(`${context} 的同像素分组候选 ${row.id} 的 ${key} 漂移（分组只允许换证据/颜色）`);
      }
    }
    if (con.physical?.valid !== row.physical?.valid || gua.physical?.valid !== row.physical?.valid) {
      throw new Error(`${context} 的同像素分组候选 ${row.id} 的物理结论漂移（换证据不得改物理有效性）`);
    }
    if (colorsSignature(con.colors) !== colorsSignature(row.colors)) {
      throw new Error(`${context} 的 contrast 候选 ${row.id} 的颜色与 active 不一致（contrast 只动几何证据，不改颜色）`);
    }
    if (evidenceGeometrySignature(gua) !== evidenceGeometrySignature(con)) {
      throw new Error(`${context} 的 guarded 候选 ${row.id} 的几何证据与 contrast 不一致（24-C 只允许压低颜色支持）`);
    }
    const before = new Map((Array.isArray(con.colors?.parts) ? con.colors.parts : []).map((e) => [e.id, e]));
    const after = new Map((Array.isArray(gua.colors?.parts) ? gua.colors.parts : []).map((e) => [e.id, e]));
    if (before.size !== after.size) {
      throw new Error(`${context} 的 guarded 候选 ${row.id} 增删了颜色行（${before.size} → ${after.size}）`);
    }
    for (const [partId, b] of before) {
      const a = after.get(partId);
      if (!a) throw new Error(`${context} 的 guarded 候选 ${row.id} 丢失了新增件 ${partId} 的颜色行`);
      if (a.color !== b.color) {
        throw new Error(`${context} 的 guarded 把新增件 ${partId} 的建议色号从 ${String(b.color)} 改成 ${String(a.color)}`
          + '（材质复核只能否决，不得新增或改写建议色）');
      }
      if (b.supported !== true && a.supported === true) {
        throw new Error(`${context} 的 guarded 把未受支持的新增件 ${partId} 升级成 supported=true（不得凭空升级）`);
      }
    }
  });
  return true;
}

/** 三份网格对象必须共享同一批像素缓冲（active / contrast / guarded 同像素）。 */
export function assertSamePixels(grids, { activeViews = [], context = 'sample' } = {}) {
  const keys = ['active', 'contrast', 'guarded'].filter((k) => grids[k]);
  if (keys.length !== 3) return true;
  if (grids.active === grids.contrast || grids.contrast === grids.guarded || grids.active === grids.guarded) {
    throw new Error(`${context} 的同像素分组复用了同一个网格对象（分组会串）`);
  }
  const pattern = activeViews.map((v) => v.photoId).join('|');
  for (const key of keys) {
    const views = readColorViews(grids[key]);
    const extra = views.slice(views.length - activeViews.length);
    if (extra.map((v) => v.photoId).join('|') !== pattern) {
      throw new Error(`${context} 的 ${key} 网格追加机位与 active 不同（不是同一批像素）`);
    }
    for (const [i, view] of extra.entries()) {
      if (view.mask !== activeViews[i].mask || view.colorImg !== activeViews[i].colorImg) {
        throw new Error(`${context} 的 ${key} 网格 ${view.photoId} 没有复用 active 的像素缓冲（同像素被破坏）`);
      }
    }
  }
  return true;
}

// ── 逐视角 24-B 对照统计（候选单位 / 视角单位严格分开）──────────────────────

export const ACTIVE_EVIDENCE_UNITS = Object.freeze({
  ...EVIDENCE_UNITS,
  comparisonObserved: 'views',
  comparisonMeasured: 'views',
  comparisonSupports: 'views',
  comparisonContradicts: 'views',
  comparisonWeak: 'views',
  comparisonPlaceholder: 'views',
  comparisonMeasuredCandidates: 'candidates',
  comparisonTwoViewsCandidates: 'candidates',
  mixtureObserved: 'views',
  mixtureApplicable: 'views',
  mixtureRisk: 'views',
  mixtureClear: 'views',
  mixtureNotApplicable: 'views',
  mixtureRiskCandidates: 'candidates',
  mixtureRiskRate: 'ratio(null-if-0)',
});

/**
 * 24-C 逐视角 mixture 里「不可用」的 reason：把新增件当成基线里找不到的件（plate-not-in-model），
 * 说明诊断根本没看到这颗圆板——这是**错误**，既不是「无风险」也不是「不适用」。
 */
export const MIXTURE_BAD_REASONS = Object.freeze(['plate-not-in-model']);

const emptyComparison = () => ({
  comparisonObserved: 0, comparisonMeasured: 0, comparisonSupports: 0,
  comparisonContradicts: 0, comparisonWeak: 0, comparisonPlaceholder: 0,
  comparisonMeasuredCandidates: 0, comparisonTwoViewsCandidates: 0,
  mixtureObserved: 0, mixtureApplicable: 0, mixtureRisk: 0, mixtureClear: 0,
  mixtureNotApplicable: 0, mixtureRiskCandidates: 0,
});

/**
 * 24-C `reviewRoundMaterial` 的 mixture 诊断闸门（物理有效圆板逐件逐视角）：
 *  · 物理有效圆板必须有逐颗颜色回包与逐视角 `views[].mixture`；**缺 mixture 直接失败**，不当弃权；
 *  · `mixture.reason === 'plate-not-in-model'` 直接失败：那是把新增件当成基线缺件，诊断没看到圆板；
 *  · `applicable !== false` 时 `risk` 必须是布尔值（风险/无风险都要可计数）；
 *  · `applicable === false`（真缺证据）是合法的不适用，不参与风险分母。
 * 非圆板 / 物理无效候选与未运行 guarded 的样本不检查。
 */
export function assertGuardedMixtures(decision, { context = 'sample' } = {}) {
  if (!isPlainObject(decision)) return true;
  const bad = (msg) => { throw new Error(`${context} 的 24-C mixture 诊断无效：${msg}`); };
  const candidates = Array.isArray(decision.candidates) ? decision.candidates : [];
  for (const cand of candidates) {
    if (!isPlainObject(cand) || cand.kind !== ROUND_KIND || cand.physical?.valid !== true) continue;
    const colors = cand.colors;
    if (!isPlainObject(colors) || !Array.isArray(colors.parts)) {
      bad(`物理有效圆板候选 ${String(cand.id)} 没有逐颗颜色回包（不得当弃权）`);
    }
    const added = Array.isArray(cand.addedIds) ? cand.addedIds : [];
    if (colors.parts.length !== added.length) {
      bad(`候选 ${String(cand.id)} 的颜色行数(${colors.parts.length})与新增件数(${added.length})不符`);
    }
    for (const part of colors.parts) {
      const partId = String(part?.id);
      const views = Array.isArray(part?.views) ? part.views : [];
      if (views.length === 0) {
        bad(`候选 ${String(cand.id)} 新增件 ${partId} 缺少逐视角 mixture 诊断`
          + '（真缺证据也必须写 applicable:false，不能省略）');
      }
      for (const view of views) {
        const mixture = view?.mixture;
        const photoId = String(view?.photoId);
        if (!isPlainObject(mixture)) {
          bad(`候选 ${String(cand.id)} 新增件 ${partId} 在视角 ${photoId} 缺少 mixture（不得当弃权）`);
        }
        if (typeof mixture.reason !== 'string' || !mixture.reason.trim()) {
          bad(`候选 ${String(cand.id)} 新增件 ${partId} 在视角 ${photoId} 的 mixture.reason 必须是非空字符串`);
        }
        if (MIXTURE_BAD_REASONS.includes(mixture.reason)) {
          bad(`候选 ${String(cand.id)} 新增件 ${partId} 在视角 ${photoId} 的 mixture.reason=${mixture.reason}`
            + '（诊断把新增件当成基线缺件、没看到这颗圆板：这是错误，不是弃权，也不是无风险）');
        }
        if (mixture.applicable !== false && typeof mixture.risk !== 'boolean') {
          bad(`候选 ${String(cand.id)} 新增件 ${partId} 在视角 ${photoId} 的 applicable=true 却没有布尔 risk`);
        }
      }
    }
  }
  return true;
}

function registeredDirs(result) {
  const map = new Map();
  for (const view of Array.isArray(result?.views) ? result.views : []) {
    if (typeof view?.photoId !== 'string' || !view.photoId) continue;
    const dir = unitDir(view.dir);
    if (dir) map.set(view.photoId, dir);
  }
  return map;
}

function hasNonCollinearPair(list) {
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (Math.abs(dotOf(list[i].dir, list[j].dir)) <= 0.9 + 1e-9) return true;
    }
  }
  return false;
}

/** 24-B 的 `comparison` 里，哪些条目算「真实特写观测」：非特写原图是占位（unusable/not-closeup）。 */
function isComparisonPlaceholder(cmp) {
  return isPlainObject(cmp) && cmp.state === 'unusable' && cmp.reason === 'not-closeup';
}

/**
 * 统计 24-B 的逐视角 comparison 与 24-C 的逐件 mixture。
 * 单位声明见 `ACTIVE_EVIDENCE_UNITS`：supports/contradicts/weak/observed 按「候选 × 视角」计，
 * measuredCandidates / twoViewsCandidates / riskCandidates 按物理有效 round 候选计（每个最多一次）。
 */
export function comparisonStatsOf(result) {
  const rows = Array.isArray(result?.rows) ? result.rows : [];
  const dirById = registeredDirs(result);
  const out = emptyComparison();
  for (const row of rows) {
    if (row?.kind !== ROUND_KIND || row.physicalValid !== true) continue;
    const views = Array.isArray(row.evidence?.views) ? row.evidence.views : [];
    const measured = [];
    let hasRisk = false;
    for (const view of views) {
      if (!isPlainObject(view)) continue;
      const dir = dirById.get(view.photoId) ?? unitDir(view.dir);
      const cmp = view.comparison;
      if (isPlainObject(cmp)) {
        if (isComparisonPlaceholder(cmp)) {
          out.comparisonPlaceholder++;
        } else {
          out.comparisonObserved++;
          const m = Number(cmp.measured);
          if (Number.isFinite(m) && m > 0) {
            out.comparisonMeasured++;
            if (dir) measured.push({ photoId: view.photoId, dir });
          }
          if (cmp.state === 'supports') out.comparisonSupports++;
          else if (cmp.state === 'contradicts') out.comparisonContradicts++;
          else if (cmp.state === 'weak') out.comparisonWeak++;
        }
      }
    }
    // 24-C 的 mixture 只挂在新增件的逐视角 colors.parts[].views[].mixture 上；
    // evidence.views 上出现的任何 mixture 都不计（同一观测不得被数两次）。
    for (const part of Array.isArray(row.colors?.parts) ? row.colors.parts : []) {
      for (const view of Array.isArray(part.views) ? part.views : []) {
        const mixture = view?.mixture;
        if (!isPlainObject(mixture)) continue;
        out.mixtureObserved++;
        if (mixture.applicable === false) { out.mixtureNotApplicable++; continue; }
        out.mixtureApplicable++;
        if (mixture.risk === true) { out.mixtureRisk++; hasRisk = true; }
        else if (mixture.risk === false) out.mixtureClear++;
      }
    }
    if (measured.length >= 1) out.comparisonMeasuredCandidates++;
    if (hasNonCollinearPair(measured)) out.comparisonTwoViewsCandidates++;
    if (hasRisk) out.mixtureRiskCandidates++;
  }
  return out;
}

function mergeComparison(target, add) {
  for (const key of Object.keys(emptyComparison())) target[key] = (target[key] ?? 0) + (Number(add?.[key]) || 0);
  return target;
}

// ── 覆盖（候选单位；coveredIds 是几何预测，不是像素可测）──────────────────────

function coverageOf(shots, validRoundIds) {
  const perShot = shots.map((shot) => {
    const covered = shot.coveredIds.filter((x) => validRoundIds.includes(x));
    return { photoId: shot.photoId, coveredIds: covered, covered: covered.length };
  });
  const coveredAny = validRoundIds.filter((cid) => perShot.some((s) => s.coveredIds.includes(cid)));
  const coveredTwo = validRoundIds.filter((cid) => perShot.filter((s) => s.coveredIds.includes(cid)).length >= 2);
  const coveredAll = validRoundIds.filter((cid) => perShot.length > 0 && perShot.every((s) => s.coveredIds.includes(cid)));
  return {
    shots: shots.length,
    perShot,
    coveredAny: coveredAny.length,
    coveredTwo: coveredTwo.length,
    coveredAll: coveredAll.length,
    uncovered: validRoundIds.filter((cid) => !coveredAny.includes(cid)),
  };
}

// ── 机位摘要（报告只留相机与预测覆盖，不留像素）───────────────────────────────

function shotSummaryOf(shot) {
  const cam = shot.cam || {};
  const out = {
    photoId: shot.photoId, az: shot.az, el: shot.el, size: shot.size, zoom: shot.zoom,
    cam: {
      cx: cam.cx, cy: cam.cy, cz: cam.cz, hw: cam.hw, hh: cam.hh,
      dir: Array.isArray(cam.dir) ? cam.dir.slice(0, 3) : null,
      u_axis: Array.isArray(cam.u_axis) ? cam.u_axis.slice(0, 3) : null,
      v_axis: Array.isArray(cam.v_axis) ? cam.v_axis.slice(0, 3) : null,
    },
    coveredIds: [...(Array.isArray(shot.coveredIds) ? shot.coveredIds : [])],
  };
  return out;
}

/** 只把 shots 的必要相机字段交给渲染 / 24-D（coveredIds 等计划侧信息不得进入渲染）。 */
function renderShotsOf(shots) {
  return shots.map((shot) => {
    const out = {};
    for (const key of SHOT_RENDER_KEYS) out[key] = key === 'cam' ? { ...shot.cam } : shot[key];
    assertExactKeys(out, SHOT_RENDER_KEYS, 'render shot');
    return out;
  });
}

// ── 单样本：诊断 → 冻结 → 旧新全部机位 → 两组隔离渲染 → 24-D → 冻结决策 → 审计 → 评分 ──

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

  // 2) 证据 / 颜色回调按**观测网格对象**分发（WeakMap）：同一冻结池，五配置各自归因。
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

  // 4) 只把「物理有效 round」白名单字段交给规划 / 24-D；没有则跳过全部视觉配置。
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
  const validRoundIds = plannerCandidates.map((c) => c.id);
  const nominalCamera = ({ az, el, size }) => d.makeRetakeCamera({ dims: { ...grid, ...dims }, az, el, size });

  // 5) 先确定旧（22-A → 23-A）与新（24-A）全部机位：只拿白名单，绝不读像素或参考。
  let legacyShots = [];
  let legacyPlan = null;
  let legacyCloseupPlan = null;
  let legacyReason = 'no-physically-valid-round-candidate';
  let shots = [];
  let activePlan = null;
  let shotsReason = 'no-physically-valid-round-candidate';

  if (plannerCandidates.length > 0) {
    stage('planLegacy');
    const planArgs = { model, catalog, grid, candidates: plannerCandidates };
    assertExactKeys(planArgs, LEGACY_PLAN_ARG_KEYS, `${id} 的 22-A 规划输入`);
    assertNoReferenceLeak(planArgs, [spec.truth], `${id} 的 22-A 规划输入`);
    legacyPlan = validateRoundPlan(d.planRoundRetakes(planArgs), { grid, context: `${id}/legacy`, budget: RETAKE_BUDGET });
    if (legacyPlan.planned.length === RETAKE_BUDGET) {
      assertViewBudget(originalViews.length, RETAKE_BUDGET, 'legacy', id);
      stage('closeupPlanLegacy');
      const closeupArgs = {
        model, catalog, grid, candidates: plannerCandidates, poses: legacyPlan.planned, size: ACTIVE_SIZE,
      };
      assertExactKeys(closeupArgs, LEGACY_CLOSEUP_ARG_KEYS, `${id} 的 23-A 特写规划输入`);
      assertNoReferenceLeak(closeupArgs, [spec.truth], `${id} 的 23-A 特写规划输入`);
      legacyCloseupPlan = validateCloseupPlan(d.planRoundCloseups(closeupArgs), {
        grid, poses: legacyPlan.planned, size: ACTIVE_SIZE, candidates: plannerCandidates, nominalCamera,
        context: `${id}/legacy`,
      });
      if (legacyCloseupPlan.shots.length !== RETAKE_BUDGET) {
        throw new Error(`样本 ${id} 的 23-A 特写规划给出 ${legacyCloseupPlan.shots.length} 张（预算始终只三张）`);
      }
      legacyShots = legacyCloseupPlan.shots;
      legacyReason = null;
    } else {
      legacyReason = 'legacy-planner-returned-empty-plan';
    }

    stage('planActive');
    assertViewBudget(originalViews.length, ACTIVE_BUDGET, 'active', id);
    const activeArgs = { model, catalog, grid, candidates: plannerCandidates, size: ACTIVE_SIZE };
    assertExactKeys(activeArgs, ACTIVE_PLAN_ARG_KEYS, `${id} 的 24-A 规划输入`);
    assertNoReferenceLeak(activeArgs, [spec.truth], `${id} 的 24-A 规划输入`);
    activePlan = validateActivePlan(d.planActiveRoundShots(activeArgs), {
      grid, candidates: plannerCandidates, size: ACTIVE_SIZE, nominalCamera, context: `${id}/active`,
    });
    if (activePlan.shots.length === ACTIVE_BUDGET) {
      shots = activePlan.shots;
      shotsReason = null;
    } else {
      shotsReason = 'active-planner-returned-empty-plan';
    }
  }

  // 6) 计划全部冻结之后：隔离读取参考模型，只作为模拟场景渲染**两组三张**真特写。
  const legacyViews = [];
  const activeViews = [];
  let truth = null;
  const needRenderLegacy = legacyShots.length === ACTIVE_BUDGET;
  const needRenderActive = shots.length === ACTIVE_BUDGET;
  if (needRenderLegacy || needRenderActive) {
    stage('readTruth:render');
    truth = validateTruth(d.readTruth(spec), spec, id);
  }
  if (needRenderLegacy) {
    stage('render:legacy');
    const args = { model: truth, catalog, dims, shots: renderShotsOf(legacyShots) };
    assertExactKeys(args, CLOSEUP_RENDER_ARG_KEYS, `${id} 的 legacy 特写渲染输入`);
    if (args.model !== truth) throw new Error(`${id} 的 legacy 特写必须把参考模型作为唯一的 model（隔离渲染）`);
    assertNoReferenceLeak(args.shots, [truth], `${id} 的 legacy 特写渲染输入 shots`);
    legacyViews.push(...validateCloseupRenderedViews(await d.renderRoundCloseups(args), {
      shots: legacyShots, size: ACTIVE_SIZE, context: `${id}@legacy`,
    }));
  }
  if (needRenderActive) {
    stage('render:active');
    const args = { model: truth, catalog, dims, shots: renderShotsOf(shots) };
    assertExactKeys(args, CLOSEUP_RENDER_ARG_KEYS, `${id} 的 active 特写渲染输入`);
    if (args.model !== truth) throw new Error(`${id} 的 active 特写必须把参考模型作为唯一的 model（隔离渲染）`);
    assertNoReferenceLeak(args.shots, [truth], `${id} 的 active 特写渲染输入 shots`);
    activeViews.push(...validateCloseupRenderedViews(await d.renderRoundCloseups(args), {
      shots, size: ACTIVE_SIZE, context: `${id}@active`,
    }));
  }

  // 7) 配置网格：补拍 / 特写只追加到原图网格，原视角顺序不变；同像素三份独立网格对象。
  const grids = { original: grid };
  if (needRenderLegacy) {
    grids.legacy = extendGrid(grid, legacyViews.map((v) => ({ ...v })));
    assertGridAppended(grids.legacy, originalViewIds, legacyViews, `${id}/legacy`);
    route.set(grids.legacy, { group: 'legacy', evidence: d.scoreRoundInternal, colors: d.estimateRoundMaterialColors });
  }
  const activeGrid = needRenderActive ? extendGrid(grid, activeViews.map((v) => ({ ...v }))) : null;
  if (activeGrid) {
    grids.active = activeGrid;
    route.set(grids.active, { group: 'active', evidence: d.scoreRoundInternal, colors: d.estimateRoundMaterialColors });
  }

  // 8) 24-D：只拿完整重建基线 + 物理有效 round 候选 + 主动观测网格 + 投影相机 + 24-B 函数。
  let renderResult = null;
  let byId = null;
  if (activeGrid) {
    stage('compareRenders');
    const args = {
      model,
      catalog,
      grid: activeGrid,
      candidates: plannerCandidates,
      shots: renderShotsOf(shots),
      scoreRoundHypothesis: d.scoreRoundHypothesis,
    };
    assertExactKeys(args, HYPOTHESIS_RENDER_ARG_KEYS, `${id} 的 24-D 渲染输入`);
    if (args.model === truth) throw new Error(`${id} 的 24-D 渲染绝不能收到参考模型（只渲染完整重建基线）`);
    assertNoReferenceLeak(args, [spec.truth, truth], `${id} 的 24-D 渲染输入`);
    renderResult = validateRoundRenders(await d.compareRoundRenders(args), {
      candidates: plannerCandidates, shots, context: id,
    });
    byId = renderResult.byId;

    // 同一候选的 24-B 回包：contrast 与 guarded 共用（深拷贝，避免跨组串改）。
    const hypothesisEvidence = ({ candidate }) => {
      const entry = byId.get(candidate?.id);
      if (!entry) throw new Error(`样本 ${id} 的 24-B 回包缺少候选 ${String(candidate?.id)}（漏项，不得当弃权）`);
      return clonePlain(entry);
    };
    grids.contrast = extendGrid(grid, activeViews.map((v) => ({ ...v })));
    grids.guarded = extendGrid(grid, activeViews.map((v) => ({ ...v })));
    route.set(grids.contrast, { group: 'contrast', evidence: hypothesisEvidence, colors: d.estimateRoundMaterialColors });
    route.set(grids.guarded, { group: 'guarded', evidence: hypothesisEvidence, colors: d.reviewRoundMaterial });
    assertSamePixels(grids, { activeViews, context: id });
    assertGridAppended(grids.contrast, originalViewIds, activeViews, `${id}/contrast`);
    assertGridAppended(grids.guarded, originalViewIds, activeViews, `${id}/guarded`);
  }

  // 9) 逐一冻结决策：只把观测网格交给 22-C 的 replay。
  const decisions = {};
  for (const key of CONFIG_KEYS) {
    const cfgGrid = grids[key];
    if (!cfgGrid) continue;
    stage(`replay:${key}`);
    decisions[key] = validateReplayShape(frozen.replay(cfgGrid), { model, context: `${id}/${key}` });
  }
  assertReplayStability({ pool: frozen, decisions, context: id });
  assertActiveGroupsConsistent({ decisions, context: id });
  // 24-C 的 mixture 诊断必须逐件逐视角给出；缺 mixture 或 plate-not-in-model 是错误，不是弃权。
  assertGuardedMixtures(decisions.guarded, { context: `${id}/guarded` });
  const poolIds = candidates.map((c) => c.id);
  for (const [key, decision] of Object.entries(decisions)) {
    const ids = decision.candidates.map((c) => c.id);
    if (JSON.stringify(ids) !== JSON.stringify(poolIds)) {
      throw new Error(`样本 ${id}/${key} 的候选池与冻结池不一致（不同池，显式失败）`);
    }
  }

  // 10) 全部决策冻结之后：runSample 做物理复验 + 独立评分。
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
    configs[key] = await d.runSample({ spec: { ...spec, dims }, catalog, deps: scoring });
  }

  // 11) 统计：覆盖（候选单位）、真实特写与 24-B/24-C 读数（视角 / 候选单位分开）。
  const legacyCoverage = legacyShots.length ? coverageOf(legacyShots, validRoundIds) : null;
  const activeCoverage = shots.length ? coverageOf(shots, validRoundIds) : null;

  const evidence = {};
  for (const [key, result] of Object.entries(configs)) {
    if (!result) continue;
    evidence[key] = { ...evidenceStatsOf(result), ...comparisonStatsOf(result) };
  }

  const risk = decisions.contrast && decisions.guarded
    ? riskDemotionStats({
      closeupDecision: decisions.contrast,
      guardedDecision: decisions.guarded,
      guardedRows: configs.guarded?.rows ?? null,
      truth,
      context: id,
    })
    : null;

  const shotDetailsOf = (shotList, viewList) => shotList.map((shot) => {
    const view = viewList.find((v) => v.photoId === shot.photoId) ?? null;
    return {
      photoId: shot.photoId,
      az: shot.az,
      el: shot.el,
      size: shot.size,
      zoom: shot.zoom,
      hw: shot.cam.hw,
      hh: shot.cam.hh,
      nominalHw: shot.nominal?.hw ?? null,
      center: [shot.cam.cx, shot.cam.cy, shot.cam.cz],
      dir: shot.cam.dir.slice(),
      coveredIds: [...shot.coveredIds],
      measured: {
        w: view?.w ?? null,
        h: view?.h ?? null,
        method: view?.method ?? null,
        foreground: foregroundRatio(view, ACTIVE_SIZE),
      },
    };
  });

  return {
    id,
    ok: true,
    source: sourceOf(spec),
    diagnosis: diagnosisMeta,
    order,
    applicability: {
      legacy: needRenderLegacy,
      active: needRenderActive,
      legacyReason,
      activeReason: shotsReason,
      validRounds: validRoundIds.length,
      candidates: candidates.length,
    },
    legacyShots: legacyShots.map(shotSummaryOf),
    shots: shots.map(shotSummaryOf),
    diagnostics: {
      legacy: {
        plan: legacyPlan ? stripHeavy(legacyPlan.diagnostics) : null,
        closeup: legacyCloseupPlan ? stripHeavy(legacyCloseupPlan.diagnostics) : null,
        plannedPoses: legacyPlan ? legacyPlan.planned.map((p) => ({ photoId: p.photoId, az: p.az, el: p.el })) : [],
      },
      active: activePlan ? stripHeavy(activePlan.diagnostics) : null,
      pairwiseDots: shots.length ? pairwiseDots(shots) : [],
    },
    renderStats: {
      renderRoundCloseups: { legacy: legacyViews.length, active: activeViews.length },
      compareRoundRenders: renderResult ? stripHeavy(renderResult.stats) : null,
      modelsRendered: renderResult?.stats?.modelsRendered ?? 0,
      viewsRendered: renderResult?.stats?.viewsRendered ?? 0,
    },
    views: {
      original: originalViews,
      legacy: shotDetailsOf(legacyShots, legacyViews),
      active: shotDetailsOf(shots, activeViews),
    },
    coverage: {
      validRounds: validRoundIds.length,
      legacy: legacyCoverage,
      active: activeCoverage,
    },
    decisions: Object.fromEntries(Object.entries(decisions).map(([key, decision]) => [key, summarizeDecision(decision)])),
    configs,
    evidence,
    risk,
  };
}

/** 派生网格必须保留全部原视角且顺序不变，追加的正好是这一组。 */
function assertGridAppended(cfgGrid, originalViewIds, extraViews, context) {
  const views = readColorViews(cfgGrid);
  if (views.length !== originalViewIds.length + extraViews.length) {
    throw new Error(`${context} 的视角合计不符（${views.length} ≠ ${originalViewIds.length}+${extraViews.length}）`);
  }
  const prefix = views.slice(0, originalViewIds.length).map((v) => v.photoId);
  if (JSON.stringify(prefix) !== JSON.stringify(originalViewIds)) {
    throw new Error(`${context} 丢掉了原视角或改了顺序（追加只能接在后面）`);
  }
  const tail = views.slice(originalViewIds.length).map((v) => v.photoId);
  if (JSON.stringify(tail) !== JSON.stringify(extraViews.map((v) => v.photoId))) {
    throw new Error(`${context} 追加的机位与渲染结果不同序/错位`);
  }
  return true;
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

const emptyEvidence = () => ({
  roundRows: 0, roundValid: 0, roundSupported: 0, roundUnsupported: 0, roundContradicted: 0,
  roundMeasured: 0, roundMeasuredTwoViews: 0, roundAdopted: 0,
  roundNetPositiveSupported: 0, roundNetPositiveUnsupported: 0,
  internalObserved: 0, internalMeasured: 0, internalConclusive: 0, internalContra: 0,
  internalMeasuredCandidates: 0, internalMeasuredTwoViews: 0,
  ...emptyComparison(),
});

function mergeEvidence(target, add) {
  for (const key of Object.keys(emptyEvidence())) target[key] = (target[key] ?? 0) + (Number(add?.[key]) || 0);
  return target;
}

function totalViewsOf(result) {
  return Array.isArray(result?.views) ? result.views.length : 0;
}

function configAggregate(okSamples, key) {
  const rows = okSamples.filter((s) => s.configs?.[key]);
  const n = rows.length;
  const sum = (fn) => rows.reduce((acc, s) => acc + (Number(fn(s.configs[key], s)) || 0), 0);
  const evidence = rows.reduce((acc, s) => mergeEvidence(acc, s.evidence?.[key]), emptyEvidence());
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
    categories,
    evidence: {
      ...evidence,
      // 风险率的分母只算「适用」的 mixture 观测；分母 0 记 null，不写 0 冒充。
      mixtureRiskRate: ratio(evidence.mixtureRisk, evidence.mixtureApplicable),
    },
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
 * 跑整套离线评测。所有外部依赖可注入（`deps`），便于在 24-A..D 尚未就位时做合成测试。
 * 单样本失败记为 `samples[id].ok === false` 并计入 `summary.failed`；参数 / 模块级失败直抛。
 */
export async function runActiveRoundEval({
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
      const mod = ACTIVE_MODULES.find((m) => m.export === key) ?? (RENDER_MODULE.export === key ? RENDER_MODULE : null);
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
    for (const k of ['entries', 'riskFlagged', 'demoted', 'correct', 'wrong', 'unverifiable', 'flaggedOnly', 'untouched', 'missingCounterpart']) {
      acc[k] += Number(r[k]) || 0;
    }
    return acc;
  }, {
    entries: 0, riskFlagged: 0, demoted: 0, correct: 0, wrong: 0,
    unverifiable: 0, flaggedOnly: 0, untouched: 0, missingCounterpart: 0,
  });
  const coverage = okSamples.reduce((acc, s) => {
    acc.validRounds += Number(s.coverage?.validRounds) || 0;
    acc.legacyCoveredAny += Number(s.coverage?.legacy?.coveredAny) || 0;
    acc.legacyCoveredTwo += Number(s.coverage?.legacy?.coveredTwo) || 0;
    acc.activeCoveredAny += Number(s.coverage?.active?.coveredAny) || 0;
    acc.activeCoveredTwo += Number(s.coverage?.active?.coveredTwo) || 0;
    acc.activeCoveredAll += Number(s.coverage?.active?.coveredAll) || 0;
    return acc;
  }, {
    validRounds: 0, legacyCoveredAny: 0, legacyCoveredTwo: 0,
    activeCoveredAny: 0, activeCoveredTwo: 0, activeCoveredAll: 0,
  });
  coverage.legacyCoverageAny = ratio(coverage.legacyCoveredAny, coverage.validRounds);
  coverage.legacyCoverageTwo = ratio(coverage.legacyCoveredTwo, coverage.validRounds);
  coverage.activeCoverageAny = ratio(coverage.activeCoveredAny, coverage.validRounds);
  coverage.activeCoverageTwo = ratio(coverage.activeCoveredTwo, coverage.validRounds);
  coverage.activeCoverageAll = ratio(coverage.activeCoveredAll, coverage.validRounds);

  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: now(),
    elapsedMs: Date.now() - startedAt,
    command,
    models: chosen.map((s) => s.id),
    budget: {
      legacyShots: ACTIVE_BUDGET,
      activeShots: ACTIVE_BUDGET,
      size: ACTIVE_SIZE,
      maxTotalViews: MAX_ACTIVE_VIEWS,
    },
    offlineLimits: [...LIMITS],
    summary: {
      samples: chosen.length,
      scored: okSamples.length,
      failed,
      units: {
        evidence: { ...ACTIVE_EVIDENCE_UNITS },
        coverage: 'candidates',
        note: 'views = 按「候选 × 视角」逐条计数；candidates = 按物理有效 round 候选计数（每个候选最多一次）；coverage = 按物理有效 round 候选计数。三种分母不得相加或互相代替。',
      },
      applicable: {
        legacy: okSamples.filter((s) => s.applicability?.legacy === true).length,
        active: okSamples.filter((s) => s.applicability?.active === true).length,
      },
      skipped: okSamples
        .filter((s) => s.applicability?.legacy !== true || s.applicability?.active !== true)
        .map((s) => ({ id: s.id, legacyReason: s.applicability?.legacyReason ?? null, activeReason: s.applicability?.activeReason ?? null })),
      configs,
      coverage,
      risk,
      pairs: {
        legacyVsActive: pairCompare(okSamples, 'legacy', 'active'),
        activeVsContrast: pairCompare(okSamples, 'active', 'contrast'),
        contrastVsGuarded: pairCompare(okSamples, 'contrast', 'guarded'),
        activeVsGuarded: pairCompare(okSamples, 'active', 'guarded'),
        legacyVsGuarded: pairCompare(okSamples, 'legacy', 'guarded'),
      },
    },
    samples,
  };
  // 最后一道防线：报告不得携带完整模型 / 网格 / 真值 / 像素缓冲。
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── Markdown / stdout（纯函数，零 I/O）───────────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report)) throw new Error('report 必须是 runActiveRoundEval 的返回');
  if (!isPlainObject(report.samples) || Object.keys(report.samples).length === 0) {
    throw new Error('报告样本为空集：没有可渲染的模型结果');
  }
}

const CONFIG_LABEL = Object.freeze({
  original: '原图（Phase 21）',
  legacy: '旧三张特写 + 23-B/23-C（复现 23 guarded）',
  active: '新三张特写 + 23-B/23-C',
  contrast: '同 active 像素 + 24-B/23-C',
  guarded: '同 active 像素 + 24-B/24-C',
});

const ratioCell = (num, den) => (den > 0 ? `${fmt(round4(num / den))}（${fmt(num, 0)}/${fmt(den, 0)}）` : 'null（分母 0）');

function configRow(sample, key) {
  const r = sample.configs?.[key];
  if (!r) return `| \`${escapeCell(sample.id)}\` | ${CONFIG_LABEL[key]} | —（不适用） | — | — | — | — | — | — |`;
  return `| \`${escapeCell(sample.id)}\` | ${CONFIG_LABEL[key]} | ${fmt(totalViewsOf(r), 0)} | `
    + `${r.selectedId ? `\`${escapeCell(r.selectedId)}\`` : '（保持基线）'} | ${fmt(r.selectedNet, 0)} | `
    + `${fmt(r.selectedMetrics?.partOnly)} | ${fmt(r.selectedMetrics?.partColor)} | `
    + `${fmt(r.selectedMetrics?.connection)} | ${fmt(r.selectedMetrics?.position)} |`;
}

function shotLine(shot, detail) {
  const dir = detail?.dir ?? shot.cam?.dir;
  return `| \`${escapeCell(shot.photoId)}\` | ${fmt(shot.az, 1)}° | ${fmt(shot.el, 1)}° | ${fmt(shot.zoom, 3)} | `
    + `${Array.isArray(dir) ? `\`${dir.map((v) => Number(v).toFixed(3)).join(', ')}\`` : '—'} | `
    + `${fmt(detail?.measured?.foreground)} | ${Array.isArray(shot.coveredIds) ? shot.coveredIds.length : 0} |`;
}

export function formatActiveRoundMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const okSamples = samples.filter((s) => s.ok === true);
  const s = report.summary;
  const lines = [];
  lines.push('# Phase 24-E 主动特写离线评测（联合机位 + 反事实双假设）', '');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 命令：\`${report.command}\``);
  lines.push(`- 样本：${s.scored}/${s.samples} 成功${s.failed.length ? `；失败：${s.failed.map((x) => `\`${x}\``).join('、')}` : ''}`);
  lines.push(`- 名义配置：原视角全部保留 + 每组三张 ${report.budget.size}×${report.budget.size} 特写；合计 ≤ ${report.budget.maxTotalViews}`);
  lines.push(`- 适用性：legacy ${s.applicable.legacy} 个样本、active ${s.applicable.active} 个样本`
    + `${s.skipped.length ? `；跳过：${s.skipped.map((x) => `\`${x.id}\`（legacy: ${x.legacyReason ?? '—'} / active: ${x.activeReason ?? '—'}）`).join('、')}` : ''}`, '');

  lines.push('## 每配置汇总', '');
  lines.push('| 样本 | 配置 | 观测视角 | 自动采纳 | 净增 | partOnly | partColor | connection | position |');
  lines.push('| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const sample of samples) {
    for (const key of CONFIG_KEYS) lines.push(configRow(sample, key));
  }
  lines.push('');

  lines.push('## 配置聚合（五个配置共用同一冻结池：候选单位与视角单位分开）', '');
  lines.push('| 配置 | 样本 | 观测视角合计 | 候选尝试 | 物理有效 | 自动采纳 | 采纳净增合计 | 池内净增>0 / =0 / <0 | 采纳净增>0 / =0 / <0 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |');
  for (const key of CONFIG_KEYS) {
    const c = s.configs[key];
    lines.push(`| ${CONFIG_LABEL[key]} | ${fmt(c.samples, 0)} | ${fmt(c.viewsSum, 0)} | ${fmt(c.attempted, 0)} | ${fmt(c.valid, 0)} | ${fmt(c.adopted, 0)} | ${fmt(c.selectedNetSum, 0)} | ${fmt(c.poolNetPositive, 0)} / ${fmt(c.poolNetZero, 0)} / ${fmt(c.poolNetNegative, 0)} | ${fmt(c.adoptedNetPositive, 0)} / ${fmt(c.adoptedNetZero, 0)} / ${fmt(c.adoptedNetNegative, 0)} |`);
  }
  lines.push('');
  lines.push('四指标增量（选中者 − 同配置基线；分母 = 配对样本数）：', '');
  lines.push('| 配置 | 分母 | partOnly Δ | partColor Δ | connection Δ | position Δ |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const key of CONFIG_KEYS) {
    const c = s.configs[key];
    lines.push(`| ${CONFIG_LABEL[key]} | ${fmt(c.deltaDenominator, 0)} | ${fmt(c.delta.partOnly)} | ${fmt(c.delta.partColor)} | ${fmt(c.delta.connection)} | ${fmt(c.delta.position)} |`);
  }
  lines.push('');

  lines.push('## 配对比较', '');
  lines.push('| 配对 | 配对样本 | 净增差合计 | 更好 / 持平 / 更差 | partOnly Δ | partColor Δ | connection Δ | position Δ |');
  lines.push('| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: |');
  for (const [name, p] of Object.entries(s.pairs)) {
    lines.push(`| ${name}（${p.a} → ${p.b}） | ${fmt(p.paired, 0)} | ${p.selectedNetDeltaSum === null ? 'null（分母 0）' : fmt(p.selectedNetDeltaSum, 0)} | ${fmt(p.better, 0)} / ${fmt(p.same, 0)} / ${fmt(p.worse, 0)} | ${fmt(p.metrics.partOnly)} | ${fmt(p.metrics.partColor)} | ${fmt(p.metrics.connection)} | ${fmt(p.metrics.position)} |`);
  }
  lines.push('');

  lines.push('## 机位与覆盖（coveredIds 是几何预测，不是像素可测）', '');
  lines.push(`- 有效圆板候选（候选单位）：${fmt(s.coverage.validRounds, 0)}`);
  lines.push(`- legacy 双视角入框：${ratioCell(s.coverage.legacyCoveredTwo, s.coverage.validRounds)}；至少一张入框：${ratioCell(s.coverage.legacyCoveredAny, s.coverage.validRounds)}`);
  lines.push(`- active 双视角入框：${ratioCell(s.coverage.activeCoveredTwo, s.coverage.validRounds)}；至少一张入框：${ratioCell(s.coverage.activeCoveredAny, s.coverage.validRounds)}；三张全入框：${ratioCell(s.coverage.activeCoveredAll, s.coverage.validRounds)}`);
  lines.push('');
  for (const sample of okSamples) {
    lines.push(`### \`${escapeCell(sample.id)}\``, '');
    const dotsLegacy = (sample.legacyShots || []);
    lines.push('legacy 三张特写（22-A → 23-A）：', '');
    if (!dotsLegacy.length) {
      lines.push(`- 不适用（${sample.applicability?.legacyReason ?? '—'}），该配置为 null。`, '');
    } else {
      lines.push('| photoId | az | el | zoom | 方向 | 实测前景 | coveredIds |');
      lines.push('| --- | ---: | ---: | ---: | --- | ---: | ---: |');
      for (const [i, shot] of dotsLegacy.entries()) lines.push(shotLine(shot, sample.views.legacy?.[i]));
      lines.push('');
    }
    lines.push('active 三张特写（24-A 联合优化）：', '');
    if (!sample.shots?.length) {
      lines.push(`- 不适用（${sample.applicability?.activeReason ?? '—'}），active/contrast/guarded 均为 null。`, '');
    } else {
      lines.push('| photoId | az | el | zoom | 方向 | 实测前景 | coveredIds |');
      lines.push('| --- | ---: | ---: | ---: | --- | ---: | ---: |');
      for (const [i, shot] of sample.shots.entries()) lines.push(shotLine(shot, sample.views.active?.[i]));
      lines.push('');
      const dots = (sample.diagnostics?.pairwiseDots || []);
      lines.push(`- 新机位两两 |dot|：${dots.map((d) => `${d.a}↔${d.b}=${fmt(d.absDot)}${d.independent ? '' : '（共线，不能互相作支持）'}`).join('；') || '—'}`);
      lines.push('- 模拟渲染：两组特写都是参考模型在无头 Chromium 里按固定正交相机的真实渲染，用于替代「真去特写会看到什么」；不是实拍，不能外推为真实拍摄收益。');
      lines.push('');
    }
  }

  lines.push('## 真实特写与逐视角证据（视角 / 候选单位分开）', '');
  lines.push('两种单位不得相加或互相代替：`views` 按「候选 × 视角」逐条计，`candidates` 按物理有效 round 候选计（每个最多一次）。');
  lines.push('23-B 的 `internal` 与 24-B 的 `comparison` 只在真实特写上成立；非特写原图是 `unusable/not-closeup` 占位，不算观测也不投票。', '');
  lines.push('| 配置 | 圆板候选行 | 物理有效 | 证据受支持 | 视角强反证 | 内部观测视角 | 内部实测视角 | 内部确证视角 | 内部反证视角 | 内部实测候选(≥1) | 内部两非共线实测候选 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const key of CONFIG_KEYS) {
    const e = s.configs[key].evidence;
    lines.push(`| ${CONFIG_LABEL[key]} | ${fmt(e.roundRows, 0)} | ${fmt(e.roundValid, 0)} | ${fmt(e.roundSupported, 0)} | ${fmt(e.roundContradicted, 0)} | ${fmt(e.internalObserved, 0)} | ${fmt(e.internalMeasured, 0)} | ${fmt(e.internalConclusive, 0)} | ${fmt(e.internalContra, 0)} | ${fmt(e.internalMeasuredCandidates, 0)} | ${fmt(e.internalMeasuredTwoViews, 0)} |`);
  }
  lines.push('');
  lines.push('24-B 反事实对照（仅 contrast / guarded 有 comparison；占位不算观测）：', '');
  lines.push('| 配置 | 观测视角 | 实测视角 | 支持视角 | 反证视角 | 弱读视角 | 占位视角 | 实测候选(≥1) | 两非共线实测候选 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const key of CONFIG_KEYS) {
    const e = s.configs[key].evidence;
    lines.push(`| ${CONFIG_LABEL[key]} | ${fmt(e.comparisonObserved, 0)} | ${fmt(e.comparisonMeasured, 0)} | ${fmt(e.comparisonSupports, 0)} | ${fmt(e.comparisonContradicts, 0)} | ${fmt(e.comparisonWeak, 0)} | ${fmt(e.comparisonPlaceholder, 0)} | ${fmt(e.comparisonMeasuredCandidates, 0)} | ${fmt(e.comparisonTwoViewsCandidates, 0)} |`);
  }
  lines.push('');
  lines.push('24-C 材质风险读数（仅 guarded 有 mixture；风险/无风险只在适配项计，不适用单列）：', '');
  lines.push('| 配置 | mixture 观测视角 | 适用视角 | 风险视角 | 无风险视角 | 不适用视角 | 风险候选 | 风险率 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |');
  for (const key of CONFIG_KEYS) {
    const e = s.configs[key].evidence;
    lines.push(`| ${CONFIG_LABEL[key]} | ${fmt(e.mixtureObserved, 0)} | ${fmt(e.mixtureApplicable, 0)} | ${fmt(e.mixtureRisk, 0)} | ${fmt(e.mixtureClear, 0)} | ${fmt(e.mixtureNotApplicable, 0)} | ${fmt(e.mixtureRiskCandidates, 0)} | ${ratioCell(e.mixtureRisk, e.mixtureApplicable)} |`);
  }
  lines.push('');

  lines.push('## 颜色建议（覆盖率与准确率严格区分）', '');
  lines.push('覆盖率 = 有建议的新增件 / 全部新增件；准确率只在「新增件几何命中真值件」且「有建议色」时才进分母，分母 0 记 null。', '');
  lines.push('| 配置 | 新增件 | 建议覆盖 | 几何命中 | 命中且有建议 | 正确 | 建议准确率 | 受支持建议 | 受支持准确率 | 未知 / 未受支持建议 |');
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const key of CONFIG_KEYS) {
    const c = s.configs[key].color;
    lines.push(`| ${CONFIG_LABEL[key]} | ${fmt(c.addedParts, 0)} | ${ratioCell(c.suggestions, c.addedParts)} | ${fmt(c.geometryMatches, 0)} | ${fmt(c.geometryWithSuggestion, 0)} | ${fmt(c.correct, 0)} | ${ratioCell(c.correct, c.geometryWithSuggestion)} | ${fmt(c.supportedSuggestions, 0)} | ${ratioCell(c.supportedCorrect, c.geometrySupported)} | ${fmt(c.unknown, 0)} / ${fmt(c.unsupportedSuggested, 0)} |`);
  }
  lines.push('');

  lines.push('## 材质风险降级（contrast → guarded，只在决策冻结之后对照真值）', '');
  lines.push(`- 颜色行：${fmt(s.risk.entries, 0)}；带风险标志：${fmt(s.risk.riskFlagged, 0)}；实际降级：${fmt(s.risk.demoted, 0)}`);
  lines.push(`- 降级正确（拦下错误建议）：${fmt(s.risk.correct, 0)}；降级错误（误伤正确建议）：${fmt(s.risk.wrong, 0)}；不可核实（无几何命中）：${fmt(s.risk.unverifiable, 0)}`);
  lines.push('- 降级只允许 `supported:true → false`：不得改色号、不得升级、不得改几何证据。', '');

  lines.push('## 离线口径与限制', '');
  for (const line of report.offlineLimits) lines.push(`- ${line}`);
  lines.push('');
  return lines.join('\n');
}

export function formatStdoutSummary(report) {
  assertReport(report);
  const s = report.summary;
  const lines = [];
  lines.push(`Phase 24-E 主动特写评测：${s.scored}/${s.samples} 样本成功，失败 ${s.failed.length}`);
  for (const key of CONFIG_KEYS) {
    const c = s.configs[key];
    lines.push(`  ${key.padEnd(9)} 样本 ${fmt(c.samples, 0)}  采纳 ${fmt(c.adopted, 0)}  采纳净增合计 ${fmt(c.selectedNetSum, 0)}`
      + `  池内净增 +/=/− ${fmt(c.poolNetPositive, 0)}/${fmt(c.poolNetZero, 0)}/${fmt(c.poolNetNegative, 0)}`);
  }
  const pair = s.pairs.legacyVsActive;
  lines.push(`  legacy → active 净增差合计 ${pair.selectedNetDeltaSum === null ? 'null（分母 0）' : fmt(pair.selectedNetDeltaSum, 0)}`
    + `（更好 ${fmt(pair.better, 0)} / 持平 ${fmt(pair.same, 0)} / 更差 ${fmt(pair.worse, 0)}）`);
  lines.push(`  有效圆板候选 ${fmt(s.coverage.validRounds, 0)}；active 双视角入框 ${ratioCell(s.coverage.activeCoveredTwo, s.coverage.validRounds)}`);
  if (s.failed.length) lines.push(`  失败样本：${s.failed.join(', ')}`);
  return `${lines.join('\n')}\n`;
}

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
    fs.writeFileSync(target, formatActiveRoundMarkdown(report), 'utf8');
    written.push(target);
  }
  return written;
}

function commandOf(args) {
  const parts = ['node', 'tools/eval-active-round.mjs', '--suite'];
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
      const report = await runActiveRoundEval({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-active-round: ${String(err?.message || err)}`);
    process.exitCode = 2;
  }
}
