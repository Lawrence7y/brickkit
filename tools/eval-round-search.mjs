#!/usr/bin/env node
/**
 * @fileoverview Phase 21-D 离线评测 CLI：重放 21-C 的圆板单轮混合搜索，并在决策冻结之后独立评分。
 *
 * ── 它做什么 ────────────────────────────────────────────────────────────────
 *  1. 用与 `tools/eval-candidate-reachability.mjs` 相同的口径重建基线：同一批真实照片、同一绝对尺寸、
 *     `partAccurate:true`、无 BOM、无提示；取 `diag.visualHull.model + grid` 作为初始模型。
 *  2. 把 `{model,catalog,grid,index,scoreRoundEvidence,estimateRoundColors}` 交给 21-C 的
 *     `runRoundSearch`（**只**注入 21-A/21-B），让 C 生成候选并在不读真值的情况下完成选择。
 *  3. 复验 C 的回包：基线未被改动、候选差集与模型一致、预算 128(ordinary)+128(repair)≤256、
 *     `stats.errors` 为空、物理可行的候选独立复验、选中者合法、彩色版本只改新增件颜色。
 *  4. **全部决策与复验冻结之后**才 `readTruth` 读取参考模型，再用 `tools/local-part-truth.mjs`
 *     的 `compareLocalParts` 与 `tools/eval-gt.mjs` 的 `evaluateAgainstGroundTruth` 独立评分。
 *
 * ── 诚实性铁律 ──────────────────────────────────────────────────────────────
 *  · 诊断与 C 的搜索/选择只拿到照片、目录、网格与 A/B 两个纯函数；真值只在第 4 步读取，绝不参与决策。
 *  · **物理无效不计收益**：净增、全新增精确、颜色命中只在 `physicalValid === true` 的行上汇总；
 *    物理无效行仍原样保留在 `rows` 里，并计入「物理不通过」。
 *  · **分母空记 null**：颜色正确率 / 覆盖 / 受支持颜色正确率在没有可比对象时给 `null`，不写 0 冒充。
 *  · **失败非 0**：坏回包、预算超限、`stats.errors` 非空、非法颜色、真值评分缺漏、选中非法一律让样本
 *     失败并让 CLI 退出码非 0；「无候选 / 弃权 / 无增益」是正常输出，不改退出码。
 *
 * ── 口径（不能互相换算）────────────────────────────────────────────────────
 *  · `parts` 是 `compareLocalParts` 的候选行（参考固定坐标系、逐件精确比对，含 added/removed 明细与
 *    颜色命中）；`coloredParts` 是同一候选的彩色版本（`coloredModel`）对应的行。未生成彩色版本时二者
 *    由 `coloredParts` 一处为 null、`parts` 仍保留。
 *  · `metrics` 四指标：partOnly / partColor 是多重集、不受对齐影响；connection / position 依赖每个候选
 *    独立的全局刚体对齐。与 `compareLocalParts` 的净增口径不同，不能折算。
 *  · 颜色建议正确率**独立对照真值**：只有「原新增件几何命中 truthId」后，才把 B 的建议色与真值件颜色
 *    比较；不用 `colorMatch`（它比的是生成模型的实际颜色）替代建议正确率。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/eval-round-search.mjs --suite --json out/phase21/report.json --md out/phase21/report.md
 *   node tools/eval-round-search.mjs --suite --models lantern,mecha
 *   node tools/eval-round-search.mjs --help
 *
 * 只写 `--json` / `--md` 指定的文件（必要时创建父目录）；不联网、不提交、不改其它文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { validate } from '../src/core/core.js';
import { buildMultilayerIndex } from './multilayer-catalog.mjs';
import {
  ROOT, METRIC_KEYS, SUITE_MODELS, parseCliArgs, selectSpecs, loadSuiteCatalog, diagnoseSample, readJSON,
  stripHeavy, assertNoHeavy, partSignature, validateVisualHull,
} from './eval-candidate-reachability.mjs';
import { assertValidCandidate } from './eval-multilayer.mjs';
import { compareLocalParts } from './local-part-truth.mjs';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';

export const REPORT_SCHEMA = 'brickkit-phase21-round-search-eval/1';

/** 21-C 的固定预算：普通池 128 + 修复池 128，合计硬上限 256（含物理失败真实行）。 */
export const ORDINARY_LIMIT = 128;
export const REPAIR_LIMIT = 128;
export const TOTAL_LIMIT = ORDINARY_LIMIT + REPAIR_LIMIT;

/** 外形增删类 kind（21-C 修复池里由 20-A 提案）。 */
const SHAPE_KINDS = Object.freeze(['grow', 'trim', 'add', 'remove']);
/** 圆板与特殊件 kind：圆板可自动采纳（需 A/B 双证），variant 恒不自动。 */
const ROUND_KIND = 'round';
const VARIANT_KIND = 'variant';

/** 21-D 需要动态加载的同事模块（文件 → 导出 → 用途）。 */
export const ROUND_MODULES = Object.freeze([
  Object.freeze({ file: 'round-evidence.mjs', export: 'scoreRoundEvidence', label: '21-A 圆板/方板多视角判别' }),
  Object.freeze({ file: 'round-colors.mjs', export: 'estimateRoundColors', label: '21-B 逐圆板颜色恢复' }),
  Object.freeze({ file: 'round-search.mjs', export: 'runRoundSearch', label: '21-C 单轮混合搜索与选择' }),
]);

const REQUIRED_DEPS = Object.freeze([
  'diagnoseSample', 'readTruth', 'compareLocalParts', 'evaluateAgainstGroundTruth',
  'runRoundSearch', 'scoreRoundEvidence', 'estimateRoundColors',
]);

/** 离线口径与局限（JSON 与 Markdown 同源）。 */
export const LIMITS = Object.freeze([
  '只做离线单轮评测：同一无 BOM、无提示、partAccurate 的 Visual Hull 基线与机位；C 的候选生成与选择先冻结，之后才读真值评分。',
  '物理无效候选保留在 rows 中并计入物理不通过；净增、全新增精确、颜色命中与连接不降只在物理可行行上汇总，禁止用物理无效计收益。',
  '颜色正确率只在「原新增件几何命中 truthId」后独立对照真值件颜色；不用 colorMatch（生成模型实际颜色）替代建议正确率；分母为空记 null。颜色覆盖与准确率只统计物理有效 round 的新增件；几何匹配总数独立于是否有建议。',
  '颜色未知严格区分：null 建议（未知）、有数值但 supported=false（未受支持建议）、supported=true（受支持建议）分别计数，不合并成「错误」。',
  'ordinary 是 21-C 旧算法普通方案（其旧赢家可在没有共同照片证据格式时被选中）；shape 是外形增删；variant 恒不被自动采纳；round 需 A/B 双证。',
  '灯笼是真实照片但参考为 v10 重建模型（不是独立采样的真值）；小屋 / 机甲是合成控制照片，真值即生成源——不能外推为真实照片上的精度。',
  '四指标由 evaluateAgainstGroundTruth 独立计算；局部零件由 compareLocalParts 在参考固定坐标系比对，两者口径不同，不能互相换算。',
]);

export const USAGE = `Phase 21-D 圆板单轮搜索离线评测 CLI

用法：
  node tools/eval-round-search.mjs --suite [--models <ids>] [--json <path>] [--md <path>]
  node tools/eval-round-search.mjs --help

参数：
  --suite            必选。跑离线评测套件（唯一模式）。
  --models <ids>     可选。逗号分隔子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
                     省略 = 全部三个样本；显式空集（如 --models ""）会报错。
  --json <path>      可选。写机读报告（逐候选 rows；不含完整模型 / 网格 / 真值 / 像素）。
  --md <path>        可选。写中文 Markdown 汇总。
  --pretty           可选。JSON 缩进 2 空格（默认也是 2 空格）。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功（空池 / 弃权 / 无增益也是 0）
  1  跑完但有样本失败（坏回包、预算超限、stats.errors 非空、非法选择 / 颜色、物理复验不通过、评分缺漏）
  2  参数错误、运行依赖（round-evidence / round-colors / round-search）缺失等运行失败

口径：
  - 诊断只用照片 + 声明尺寸，不读真值；C 的生成与选择冻结之后才读真值并独立评分。
  - 预算：普通池 ${ORDINARY_LIMIT} + 修复池 ${REPAIR_LIMIT}，总尝试 ≤ ${TOTAL_LIMIT}（含物理失败真实行）。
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

/** 四指标；任一缺失或非有限数即评分失败，绝不当 0 用。 */
function metricsOf(model, truth, catalog, label) {
  let report;
  try {
    report = evaluateAgainstGroundTruth(model, truth, catalog);
  } catch (err) {
    throw new Error(`${label} 评分失败（evaluateAgainstGroundTruth 抛错）：${String(err?.message ?? err)}`);
  }
  const raw = {
    partOnly: report?.partIdentity?.partOnly?.f1,
    partColor: report?.partIdentity?.strict?.f1,
    connection: report?.connectionGraph?.overall?.f1,
    position: report?.poseAlignment?.positionAccuracy,
  };
  const out = {};
  for (const key of METRIC_KEYS) {
    if (!isFiniteNumber(raw[key])) {
      throw new Error(`${label} 评分缺少有效 ${key}（收到 ${String(raw[key])}），拒绝用假分数继续`);
    }
    out[key] = raw[key];
  }
  return out;
}

/** 网格的真实机位（photoId + 从物体指向相机的 cam.dir）；缺 colorViews 时为空数组。 */
export function viewsOfGrid(grid) {
  const list = [];
  const seen = new Set();
  for (const view of Array.isArray(grid?.colorViews) ? grid.colorViews : []) {
    const photoId = typeof view?.photoId === 'string' ? view.photoId : null;
    const dir = Array.isArray(view?.cam?.dir) ? view.cam.dir.map(Number) : null;
    if (!photoId || !dir || !dir.every(Number.isFinite) || seen.has(photoId)) continue;
    seen.add(photoId);
    list.push({ photoId, dir });
  }
  return list;
}

/** 局部件简明描述（只留 id/part/color/at/rot/step，绝不带整模或像素）。 */
function describeLocalParts(ids, sourceModel, label) {
  if (!Array.isArray(ids)) throw new Error(`${label} 缺少 id 数组`);
  const byId = new Map((sourceModel?.parts || []).map((p) => [p.id, p]));
  return ids.map((id) => {
    const p = byId.get(id);
    if (!p) throw new Error(`${label} 的局部件 ${String(id)} 不在对应模型中（对齐失败）`);
    return {
      id: p.id,
      part: p.part,
      color: p.color ?? null,
      at: Array.isArray(p.at) ? p.at.slice(0, 3) : null,
      rot: p.rot ?? 0,
      step: p.step ?? null,
    };
  });
}

const hasCatalogColor = (catalog, color) => Number.isSafeInteger(color) && color >= 0
  && Object.hasOwn(catalog.colors || {}, String(color));

const nonEmptyStrings = (list) => (Array.isArray(list) ? list : [])
  .filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());

/** 单位化 cam.dir；零向量返回 null。 */
function normalizeDir(dir) {
  const n = Math.hypot(dir[0], dir[1], dir[2]);
  return n > 0 ? dir.map((v) => v / n) : null;
}

/**
 * 受支持的照片证据必须能解析出**两条不同非空 photoId**，且（网格有真实机位时）非共线
 * `abs(dot) <= 0.9`。单条 / 重复 / 空 / 未知 photoId 一律显式失败，不用单视角冒充双视角。
 */
export function assertSupportedEvidence(evidence, views, context) {
  const bad = (msg) => { throw new Error(`${context} 的照片证据无效：${msg}`); };
  const ids = [...new Set(nonEmptyStrings(evidence.evidence))];
  if (ids.length < 2) bad(`supported=true 必须给出两条不同非空 photoId（解析出 ${ids.length} 条）`);
  if (!views.length) return ids;
  const dirById = new Map(views.map((v) => [v.photoId, normalizeDir(v.dir)]));
  for (const id of ids) {
    if (!dirById.has(id)) bad(`photoId ${id} 不在网格真实机位里（${views.map((v) => v.photoId).join(', ') || '空'}）`);
    if (!dirById.get(id)) bad(`photoId ${id} 的 cam.dir 是零向量，无法判断非共线`);
  }
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const a = dirById.get(ids[i]);
      const b = dirById.get(ids[j]);
      const dot = Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]);
      if (dot > 0.9 + 1e-9) bad(`photoId ${ids[i]} 与 ${ids[j]} 共线（|dot|=${round4(dot)} > 0.9）`);
    }
  }
  return ids;
}

/** B 的返回值（颜色建议）落盘前的摘要：每颗新增件一行，保留建议色与支持标志。 */
function sanitizeColors(colors, catalog, addedIds, context) {
  const bad = (msg) => { throw new Error(`${context} 的颜色回包无效：${msg}`); };
  if (!isPlainObject(colors)) bad('colors 必须是对象或 null');
  if (!Array.isArray(colors.parts)) bad('colors.parts 必须是数组');
  const expected = [...addedIds].sort();
  const seen = new Set();
  const parts = colors.parts.map((entry, i) => {
    if (!isPlainObject(entry)) bad(`parts[${i}] 不是对象`);
    if (typeof entry.id !== 'string' || !entry.id) bad(`parts[${i}].id 必须是非空字符串`);
    if (seen.has(entry.id)) bad(`parts 的 id 重复：${entry.id}`);
    seen.add(entry.id);
    if (entry.color !== null && !hasCatalogColor(catalog, entry.color)) {
      bad(`parts[${i}]（${entry.id}）的 color=${String(entry.color)} 不是真实目录色号（非法颜色）`);
    }
    if (typeof entry.supported !== 'boolean') bad(`parts[${i}]（${entry.id}）.supported 必须是布尔值`);
    if (entry.supported === true && entry.color === null) bad(`parts[${i}]（${entry.id}）supported=true 却没有建议色`);
    if (!isFiniteNumber(entry.confidence) || entry.confidence < 0 || entry.confidence > 1) {
      bad(`parts[${i}]（${entry.id}）.confidence 必须是 [0,1] 内的有限数`);
    }
    if (typeof entry.reason !== 'string') bad(`parts[${i}]（${entry.id}）.reason 必须是字符串`);
    if (!Array.isArray(entry.evidence)) bad(`parts[${i}]（${entry.id}）.evidence 必须是数组`);
    return {
      id: entry.id,
      color: entry.color === null ? null : entry.color,
      confidence: entry.confidence,
      supported: entry.supported,
      reason: entry.reason,
      evidence: entry.evidence.slice(),
      ...(Array.isArray(entry.views) ? { views: stripHeavy(entry.views) } : {}),
    };
  });
  const got = parts.map((p) => p.id).sort();
  if (JSON.stringify(got) !== JSON.stringify(expected)) {
    bad(`parts 必须与新增件一一对应（期望 ${JSON.stringify(expected)}，收到 ${JSON.stringify(got)}）`);
  }
  return { ...stripHeavy({ ...colors, parts: undefined }), parts };
}

/**
 * 彩色版本只允许改**新增件**的颜色：件 id 集合不变、未改动件逐字段不变、新增件只变 color 且必须是
 * 真实目录色号。返回 id → 新颜色。
 */
export function assertColorOnlyChange(model, coloredModel, addedIds, catalog, context) {
  const bad = (msg) => { throw new Error(`${context} 的彩色版本无效：${msg}`); };
  if (!isPlainObject(coloredModel) || !Array.isArray(coloredModel.parts)) bad('coloredModel 不是完整模型');
  const base = new Map(model.parts.map((p) => [p.id, p]));
  const colored = new Map(coloredModel.parts.map((p) => [p.id, p]));
  if (base.size !== model.parts.length || colored.size !== coloredModel.parts.length) bad('模型内 id 重复');
  if (base.size !== colored.size) bad('彩色版本改变了零件数量');
  const added = new Set(addedIds);
  const colors = new Map();
  for (const [id, after] of colored) {
    const before = base.get(id);
    if (!before) bad(`彩色版本新增了未声明的零件 ${id}`);
    if (!added.has(id)) {
      if (JSON.stringify(before) !== JSON.stringify(after)) bad(`彩色版本改写了未新增的零件 ${id}`);
      continue;
    }
    if (!hasCatalogColor(catalog, after.color)) bad(`新增件 ${id} 的彩色版本颜色 ${String(after.color)} 非法`);
    const { color: _bc, ...beforeRest } = before;
    const { color: _ac, ...afterRest } = after;
    if (JSON.stringify(beforeRest) !== JSON.stringify(afterRest)) bad(`彩色版本改写了新增件 ${id} 的几何/姿态`);
    colors.set(id, after.color);
  }
  for (const id of added) if (!colored.has(id)) bad(`彩色版本缺少新增件 ${id}`);
  return colors;
}

// ── 动态加载 21-A/21-B/21-C（函数内 import；测试可整组注入）────────────────────

/**
 * 只把「文件不存在」记为 missing（不抛），文件存在但 import 失败或导出名不符原样抛出，
 * 绝不伪装成「模块没写」。
 */
export async function loadRoundModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const loaded = {};
  const missing = [];
  for (const { file, export: name } of ROUND_MODULES) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) { missing.push({ file, export: name }); continue; }
    const mod = await import(pathToFileURL(target).href);
    if (typeof mod[name] !== 'function') throw new Error(`${file} 没有导出函数 ${name}（Phase 21 模块接口不符）`);
    loaded[name] = mod[name];
  }
  return { loaded, missing };
}

async function defaultDeps() {
  const round = await loadRoundModules();
  if (round.missing.length) {
    const names = round.missing.map((m) => m.file).join('、');
    const err = new Error(`缺少 Phase 21 模块 ${names}（目录 ${path.dirname(fileURLToPath(import.meta.url))}）；`
      + '离线评测需要 round-evidence.mjs、round-colors.mjs、round-search.mjs 同时就位');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  return {
    diagnoseSample,
    readTruth: (spec) => readJSON(spec.truth),
    compareLocalParts,
    evaluateAgainstGroundTruth,
    ...round.loaded,
  };
}

// ── C 回包校验（结构 + 一致性，不看真值）──────────────────────────────────────

/** 候选 removedIds / addedIds 必须与 baseline → candidate.model 的真实差集完全一致。 */
function assertDelta(baseline, candidate, label) {
  const after = new Map(candidate.model.parts.map((p) => [p.id, p]));
  const beforeIds = new Set(baseline.parts.map((p) => p.id));
  const expectedRemoved = [...beforeIds].filter((id) => !after.has(id)).sort();
  const expectedAdded = [...after.keys()].filter((id) => !beforeIds.has(id)).sort();
  const gotRemoved = [...candidate.removedIds].sort();
  const gotAdded = [...candidate.addedIds].sort();
  if (JSON.stringify(gotRemoved) !== JSON.stringify(expectedRemoved)) {
    throw new Error(`${label} 的 removedIds 与实际差集不符（声明 ${JSON.stringify(gotRemoved)}，实际 ${JSON.stringify(expectedRemoved)}）`);
  }
  if (JSON.stringify(gotAdded) !== JSON.stringify(expectedAdded)) {
    throw new Error(`${label} 的 addedIds 与实际差集不符（声明 ${JSON.stringify(gotAdded)}，实际 ${JSON.stringify(expectedAdded)}）`);
  }
  if (after.size !== candidate.model.parts.length) throw new Error(`${label} 候选内 id 撞号`);
}

export function categoryOf(row) {
  if (row?.kind === ROUND_KIND) return 'round';
  if (row?.kind === VARIANT_KIND) return 'variant';
  if (row?.source === 'ordinary') return 'ordinary';
  if (SHAPE_KINDS.includes(row?.kind)) return 'shape';
  return 'other';
}

/**
 * 严格校验 `runRoundSearch` 的回包。任何「无效结果伪装成弃权」都显式失败：
 *  · 基线被改动；`stats.errors` 非空；`attempted/valid/ordinary/repair` 与实际行不符；
 *  · 预算超限（ordinary>128 / repair>128 / 总数>256）；候选 id 重复、模型缺失、差集不符；
 *  · physical/evidence/colors 形状不符；物理无效却称有照片证据；受支持证据单视角 / 共线 / 未知 photoId；
 *  · 物理可行的圆板没有逐颗颜色回包；彩色版本改写了非新增件或用了非法颜色。
 *
 * @returns {{candidateCount:number, stats:object, addedColors:Map<string,Map<string,number>>}}
 */
export function validateRoundSearch(search, { model, grid, catalog, context = 'sample' } = {}) {
  const bad = (msg) => { throw new Error(`${context} 的圆板搜索回包无效：${msg}`); };
  if (!isPlainObject(search)) bad('回包不是对象');
  const { baseline, selected, candidates, stats } = search;
  if (!isPlainObject(baseline) || !Array.isArray(baseline.parts)) bad('缺少 baseline 模型');
  if (partSignature(baseline) !== partSignature(model)) bad('baseline 与输入模型不一致（输入被改动）');
  if (!isPlainObject(selected) || !Array.isArray(selected.parts)) bad('缺少 selected 模型');
  if (!isPlainObject(stats)) bad('缺少 stats');
  if (!Array.isArray(stats.errors)) bad('stats.errors 必须是数组');
  if (stats.errors.length) bad(`stats.errors 非空（${stats.errors.length} 条）：${stats.errors.slice(0, 2).join('；')}`);
  for (const key of ['attempted', 'valid', 'ordinary', 'repair']) {
    if (!Number.isSafeInteger(stats[key]) || stats[key] < 0) bad(`stats.${key} 必须是非负整数（收到 ${String(stats[key])}）`);
  }
  if (!Array.isArray(candidates)) bad('candidates 必须是数组');
  if (candidates.length > TOTAL_LIMIT) bad(`候选/尝试数 ${candidates.length} 超过总预算 ${TOTAL_LIMIT}`);
  if (stats.attempted !== candidates.length) {
    bad(`stats.attempted(${stats.attempted}) 与真实候选行数(${candidates.length}) 不一致（总尝试必须按真实行数含失败计）`);
  }
  if (stats.ordinary > ORDINARY_LIMIT) bad(`普通池尝试 ${stats.ordinary} 超过 ${ORDINARY_LIMIT} 上限（不补借）`);
  if (stats.repair > REPAIR_LIMIT) bad(`修复池尝试 ${stats.repair} 超过 ${REPAIR_LIMIT} 上限（不补借）`);
  if (stats.ordinary + stats.repair !== stats.attempted) {
    bad(`ordinary(${stats.ordinary}) + repair(${stats.repair}) !== attempted(${stats.attempted})`);
  }

  const views = viewsOfGrid(grid);
  const seen = new Set();
  let validCount = 0;
  let ordinaryCount = 0;
  let repairCount = 0;
  const addedColors = new Map();
  const addedById = new Map();
  candidates.forEach((cand, i) => {
    const tag = `candidates[${i}]${isPlainObject(cand) ? `（${String(cand.id)}）` : ''}`;
    if (!isPlainObject(cand)) bad(`${tag} 不是对象`);
    if (typeof cand.id !== 'string' || !cand.id) bad(`${tag}.id 必须是非空字符串`);
    if (seen.has(cand.id)) bad(`候选 id 重复：${cand.id}`);
    seen.add(cand.id);
    if (typeof cand.kind !== 'string' || !cand.kind) bad(`${tag}.kind 必须是非空字符串`);
    if (cand.source !== 'ordinary' && cand.source !== 'repair') {
      bad(`${tag}.source 必须是 'ordinary' 或 'repair'（收到 ${JSON.stringify(cand.source)}）`);
    }
    if (cand.source === 'ordinary') ordinaryCount++;
    else repairCount++;
    if (!isPlainObject(cand.model) || !Array.isArray(cand.model.parts) || cand.model.parts.length === 0) {
      bad(`${tag} 缺少完整候选模型`);
    }
    if (!Array.isArray(cand.removedIds) || !Array.isArray(cand.addedIds)) bad(`${tag} 缺少 removedIds/addedIds`);
    assertDelta(baseline, cand, tag);
    if (!isPlainObject(cand.physical) || typeof cand.physical.valid !== 'boolean') {
      bad(`${tag}.physical.valid 必须是布尔值`);
    }
    if (!Array.isArray(cand.physical.reasons)) bad(`${tag}.physical.reasons 必须是数组`);
    if (typeof cand.eligible !== 'boolean') bad(`${tag}.eligible 必须是布尔值`);
    if (!isPlainObject(cand.evidence)) bad(`${tag} 缺少 evidence`);
    const ev = cand.evidence;
    if (typeof ev.supported !== 'boolean') bad(`${tag}.evidence.supported 必须是布尔值`);
    if (!isFiniteNumber(ev.score) || ev.score < 0 || ev.score > 1) bad(`${tag}.evidence.score 必须是 [0,1] 内的有限数`);
    if (typeof ev.reason !== 'string' || !ev.reason.trim()) bad(`${tag}.evidence.reason 必须是非空字符串`);
    if (!Array.isArray(ev.evidence)) bad(`${tag}.evidence.evidence 必须是数组`);
    if (ev.views !== undefined && !Array.isArray(ev.views)) bad(`${tag}.evidence.views 必须是数组或省略`);
    if (cand.physical.valid) {
      validCount++;
      if (ev.supported) {
        if (!(ev.score > 0 && ev.score <= 1)) bad(`${tag} 物理有效且被照片支持，但证据分不在 (0,1]`);
        // 圆板证据来自 21-A，必须是真实机位里的非共线双视角；其他来源只要求两条不同非空 photoId。
        assertSupportedEvidence(ev, cand.kind === ROUND_KIND ? views : [], tag);
      }
    } else if (ev.supported) {
      bad(`${tag} 物理无效却被计成有照片证据（不得把物理失败冒充成照片支持）`);
    }

    if (cand.colors !== null && cand.colors !== undefined) {
      addedColors.set(cand.id, sanitizeColors(cand.colors, catalog, cand.addedIds, tag));
    }
    if (cand.coloredModel !== null && cand.coloredModel !== undefined) {
      if (cand.addedIds.length === 0) bad(`${tag} 没有新增件却给了彩色版本`);
      const colors = assertColorOnlyChange(cand.model, cand.coloredModel, cand.addedIds, catalog, tag);
      const report = cand.colors ? addedColors.get(cand.id) : null;
      if (!report) bad(`${tag} 有彩色版本却没有颜色回包`);
      const byId = new Map(report.parts.map((p) => [p.id, p]));
      for (const [id, color] of colors) {
        const entry = byId.get(id);
        if (!entry || entry.supported !== true || entry.color !== color) {
          bad(`${tag} 新增件 ${id} 的颜色证据不足（supported=${String(entry?.supported)}，建议 ${String(entry?.color)}）却生成了彩色版本`);
        }
      }
    }
    if (cand.kind === ROUND_KIND && cand.physical.valid === true) {
      if (!cand.colors) bad(`${tag} 是物理可行的圆板候选，却没有逐颗颜色回包（必须调用 21-B）`);
    }
    for (const id of cand.addedIds) {
      if (addedById.has(id)) bad(`新增件 id 跨候选重复：${id}（报告逐件颜色会串号）`);
      addedById.set(id, cand);
    }
  });

  if (validCount !== stats.valid) bad(`stats.valid(${stats.valid}) 与物理可行候选数(${validCount}) 不一致`);
  if (ordinaryCount !== stats.ordinary) bad(`stats.ordinary(${stats.ordinary}) 与 source=ordinary 行数(${ordinaryCount}) 不一致`);
  if (repairCount !== stats.repair) bad(`stats.repair(${stats.repair}) 与 source=repair 行数(${repairCount}) 不一致`);

  return { candidateCount: candidates.length, stats, addedColors };
}

/** 选中合法性：选中必 eligible + 物理可行；variant 恒不可选；round 需 A/B 双证；模型必须是彩色版本或原模型。 */
export function validateSelection(search, { context = 'sample', catalog = null } = {}) {
  const bad = (msg) => { throw new Error(`${context} 的选中非法：${msg}`); };
  const { baseline, selected, candidates, selectedId } = search;
  if (selectedId === null) {
    if (partSignature(selected) !== partSignature(baseline)) bad('selectedId=null 时 selected 必须等于 baseline（弃权不得换模型）');
    return { chosen: null };
  }
  if (typeof selectedId !== 'string' || !selectedId) bad('selectedId 必须是非空字符串或 null');
  const chosen = candidates.find((c) => c.id === selectedId);
  if (!chosen) bad(`selectedId ${selectedId} 不在候选内（越界选中）`);
  if (chosen.eligible !== true) bad(`选中者 ${selectedId} 不是 eligible（选中必须 eligible）`);
  if (chosen.physical?.valid !== true) bad(`选中者 ${selectedId} 不是物理可行（非法接受）`);
  if (chosen.kind === VARIANT_KIND) bad(`选中者 ${selectedId} 是 variant：特殊件恒不自动采纳`);
  if (chosen.kind === ROUND_KIND) {
    if (chosen.evidence?.supported !== true) bad(`选中者 ${selectedId} 是圆板但照片证据未支持（非法接受）`);
    if (!chosen.colors || !Array.isArray(chosen.colors.parts)) bad(`选中者 ${selectedId} 是圆板但缺少颜色回包`);
    const byId = new Map(chosen.colors.parts.map((p) => [p.id, p]));
    for (const id of chosen.addedIds) {
      const entry = byId.get(id);
      if (!entry || entry.supported !== true || entry.color === null) {
        bad(`选中者 ${selectedId} 的新增件 ${id} 颜色证据不足（圆板自动采纳需每颗颜色受支持）`);
      }
      if (catalog && !hasCatalogColor(catalog, entry.color)) bad(`选中者 ${selectedId} 的新增件 ${id} 颜色非法`);
    }
    if (!chosen.coloredModel) bad(`选中者 ${selectedId} 是圆板且颜色全部受支持，却没有彩色版本`);
  }
  const finalModel = chosen.coloredModel ?? chosen.model;
  if (partSignature(selected) !== partSignature(finalModel)) {
    bad(`selected 与候选 ${selectedId} 的 coloredModel ?? model 不一致（最终模型不对应）`);
  }
  return { chosen, finalModel };
}

// ── 汇总（物理无效不计收益）──────────────────────────────────────────────────

const emptyBucket = () => ({
  total: 0, valid: 0, netPositive: 0, netZero: 0, netNegative: 0,
  netPositiveConnectionNotDecreased: 0, allAddedExact: 0, allAddedExactColor: 0, adopted: 0,
});

function bump(bucket, row) {
  bucket.total++;
  if (row.physicalValid === true) {
    bucket.valid++;
    const net = row.parts?.netMatches;
    if (net > 0) bucket.netPositive++;
    else if (net === 0) bucket.netZero++;
    else if (net < 0) bucket.netNegative++;
    if (net > 0 && isFiniteNumber(row.metrics?.connection) && isFiniteNumber(row.baselineConnection)
      && row.metrics.connection >= row.baselineConnection) bucket.netPositiveConnectionNotDecreased++;
    if (row.parts?.allAddedExact === true) bucket.allAddedExact++;
    if (row.parts?.allAddedExact === true && row.parts.addedCount > 0
      && row.parts.addedColorMatches === row.parts.addedCount) bucket.allAddedExactColor++;
  }
  if (row.adopted === true) bucket.adopted++;
}

/**
 * 逐候选汇总：全池 / 物理可行 / 分组（ordinary、shape、variant、round）/ 证据与实际最终变化。
 * 净增与「全新增精确」只在物理可行行上计，物理无效单列 `invalid`。
 */
export function summarizeRows(rows, baselineMetrics = null) {
  const list = Array.isArray(rows) ? rows : [];
  const categories = { ordinary: emptyBucket(), shape: emptyBucket(), variant: emptyBucket(), round: emptyBucket(), other: emptyBucket() };
  const out = {
    total: list.length,
    valid: 0,
    invalid: 0,
    adopted: 0,
    netPositive: 0,
    netZero: 0,
    netNegative: 0,
    netUnknown: 0,
    netPositiveConnectionNotDecreased: 0,
    allAddedExact: 0,
    allAddedExactColor: 0,
    bestNet: null,
    categories,
    evidence: {
      supported: 0,
      unsupported: 0,
      supportedAdopted: 0,
      supportedNotAdopted: 0,
      unsupportedAdopted: 0,
      invalidNotScored: 0,
      netPositiveSupported: 0,
      netPositiveUnsupported: 0,
    },
  };
  for (const row of list) {
    if (row.physicalValid === true) out.valid++;
    else {
      out.invalid++;
      out.evidence.invalidNotScored++;
    }
    if (row.adopted === true) out.adopted++;
    const net = row.parts?.netMatches;
    if (!isFiniteNumber(net)) out.netUnknown++;
    else if (out.bestNet === null || net > out.bestNet) out.bestNet = net;
    if (row.physicalValid === true) {
      if (isFiniteNumber(net) && net > 0) out.netPositive++;
      else if (net === 0) out.netZero++;
      else if (isFiniteNumber(net) && net < 0) out.netNegative++;
      if (isFiniteNumber(net) && net > 0 && isFiniteNumber(row.metrics?.connection)
        && isFiniteNumber(baselineMetrics?.connection) && row.metrics.connection >= baselineMetrics.connection) {
        out.netPositiveConnectionNotDecreased++;
      }
      if (row.parts?.allAddedExact === true) out.allAddedExact++;
      if (row.parts?.allAddedExact === true && row.parts.addedCount > 0
        && row.parts.addedColorMatches === row.parts.addedCount) out.allAddedExactColor++;
    }
    const supported = row.evidence?.supported === true;
    if (row.physicalValid === true) {
      if (supported) {
        out.evidence.supported++;
        if (row.adopted === true) out.evidence.supportedAdopted++;
        else out.evidence.supportedNotAdopted++;
        if (isFiniteNumber(net) && net > 0) out.evidence.netPositiveSupported++;
      } else {
        out.evidence.unsupported++;
        if (row.adopted === true) out.evidence.unsupportedAdopted++;
        if (isFiniteNumber(net) && net > 0) out.evidence.netPositiveUnsupported++;
      }
    }
    bump(categories[categoryOf(row)], { ...row, baselineConnection: baselineMetrics?.connection });
  }
  return out;
}

/**
 * 颜色建议统计。**只看物理有效 round 行**：普通件、外形、variant 与物理无效 round 的新增件
 * 都不进入覆盖率分母（它们没有逐颗颜色证据，混进去会把覆盖率稀释成假指标）。
 *
 * 两类互相独立的分母：
 *  · ① 有效圆板新增件（覆盖）：`addedParts`、`suggestions`（有数值建议）、`unknown`（null 建议，
 *    合法未知，不能当作缺行）、`supportedSuggestions`；`coverage = suggestions / addedParts`。
 *  · ② 几何匹配（对照真值）：`geometryMatches` 是**所有**在真值里按几何命中 truthId 的新增件，
 *    与是否给出建议无关；`geometryWithSuggestion` / `geometrySupported` 是其中给出数值建议 /
 *    受支持建议的数量。`suggestionAccuracy = correct / geometryWithSuggestion`，
 *    `supportedAccuracy = supportedCorrect / geometrySupported`，
 *    `matchedSuggestionCoverage = geometryWithSuggestion / geometryMatches`。
 * 任何分母为 0 一律 `null`；几何匹配总数绝不被「有颜色建议的数量」代替。
 *
 * 有效圆板候选的每个新增 id 必须有且仅有一行颜色输出；null 颜色是合法未知，缺行 / 重复 / 多出
 * 都直接抛错（不静默跳过，避免覆盖率被悄悄抬高）。受支持建议必须带合法整数色号。
 */
export function colorStatsOf(rows, truth) {
  const truthById = new Map((truth?.parts || []).map((p) => [p.id, p]));
  const out = {
    // ① 有效圆板新增件与建议覆盖。
    addedParts: 0,
    suggestions: 0,
    unknown: 0,
    unsupportedSuggested: 0,
    supportedSuggestions: 0,
    coverage: null,
    // ② 独立几何匹配与建议准确率。
    geometryMatches: 0,
    geometryWithSuggestion: 0,
    geometrySupported: 0,
    correct: 0,
    suggestionAccuracy: null,
    supportedCorrect: 0,
    supportedAccuracy: null,
    matchedSuggestionCoverage: null,
    wrong: [],
  };
  for (const row of Array.isArray(rows) ? rows : []) {
    // 颜色统计只针对物理有效的圆板候选；其它来源没有逐颗颜色证据。
    if (row?.physicalValid !== true || row?.kind !== 'round') continue;
    const tag = `候选 ${String(row.id)}`;
    const added = Array.isArray(row.parts?.added) ? row.parts.added : [];
    if (added.length === 0) {
      if (Array.isArray(row.colors?.parts) && row.colors.parts.length) {
        throw new Error(`${tag} 没有新增件却给出了颜色行`);
      }
      continue;
    }
    if (!Array.isArray(row.colors?.parts)) {
      throw new Error(`${tag} 是物理有效圆板，却在颜色统计时缺少逐颗颜色回包（不能直接缺行）`);
    }
    const byId = new Map();
    for (const entry of row.colors.parts) {
      if (typeof entry?.id !== 'string' || !entry.id) throw new Error(`${tag} 的颜色行缺少有效 id`);
      if (byId.has(entry.id)) throw new Error(`${tag} 的颜色行重复：${entry.id}`);
      byId.set(entry.id, entry);
    }
    const addedIds = new Set(added.map((a) => a.id));
    for (const id of addedIds) {
      if (!byId.has(id)) throw new Error(`${tag} 的新增件 ${id} 缺少颜色输出行（null 也必须有一行，不能缺行）`);
    }
    for (const id of byId.keys()) {
      if (!addedIds.has(id)) throw new Error(`${tag} 的颜色行 ${id} 不对应任何新增件（多出行）`);
    }
    out.addedParts += added.length;
    for (const match of added) {
      const entry = byId.get(match.id);
      if (entry.supported === true && (entry.color === null || !Number.isSafeInteger(entry.color))) {
        throw new Error(`${tag} 的新增件 ${match.id} supported=true 却没有合法整数色号（收到 ${String(entry.color)}）`);
      }
      const hasSuggestion = entry.color !== null;
      if (hasSuggestion) {
        out.suggestions++;
        if (entry.supported === true) out.supportedSuggestions++;
        else out.unsupportedSuggested++;
      } else {
        out.unknown++;
      }
      // 几何命中与「有没有建议」完全独立：null 建议也必须计入 geometryMatches。
      if (match.truthId === null || match.truthId === undefined) continue;
      const truthPart = truthById.get(match.truthId);
      if (!truthPart) throw new Error(`${tag} 的新增件 ${match.id} 命中 truthId=${match.truthId}，但真值里没有该件`);
      out.geometryMatches++;
      if (!hasSuggestion) continue;
      out.geometryWithSuggestion++;
      const correct = entry.color === truthPart.color;
      if (correct) out.correct++;
      else out.wrong.push({
        rowId: row.id, partId: entry.id, suggested: entry.color,
        truth: truthPart.color, supported: entry.supported === true,
      });
      if (entry.supported === true) {
        out.geometrySupported++;
        if (correct) out.supportedCorrect++;
      }
    }
  }
  out.coverage = out.addedParts > 0 ? round4(out.suggestions / out.addedParts) : null;
  out.suggestionAccuracy = out.geometryWithSuggestion > 0 ? round4(out.correct / out.geometryWithSuggestion) : null;
  out.supportedAccuracy = out.geometrySupported > 0 ? round4(out.supportedCorrect / out.geometrySupported) : null;
  out.matchedSuggestionCoverage = out.geometryMatches > 0 ? round4(out.geometryWithSuggestion / out.geometryMatches) : null;
  // 兼容旧字段名（语义相同）：geometryHits 现在明确是全部几何命中，不再被有建议数代替。
  out.geometryHits = out.geometryMatches;
  out.supportedGeometryHits = out.geometrySupported;
  out.accuracy = out.suggestionAccuracy;
  return out;
}

// ── 单样本：诊断 → C 搜索/选择（不读真值）→ 复验 → 冻结后读真值评分 ─────────────

function finalNetOf({ model, finalModel, truth, catalog, dims, compareLocalParts: cmp }) {
  const before = new Set(model.parts.map((p) => p.id));
  const after = new Set(finalModel.parts.map((p) => p.id));
  const removedIds = [...before].filter((id) => !after.has(id));
  const addedIds = [...after].filter((id) => !before.has(id));
  const res = cmp({
    replay: { baseline: model, candidates: [{ id: '__final__', model: finalModel, removedIds, addedIds }] },
    truth, catalog, dims,
  });
  const row = res?.rows?.[0];
  if (!row) throw new Error('最终模型的 compareLocalParts 没有返回行');
  return { row, origin: Array.isArray(res?.origin) ? res.origin.slice() : null };
}

export async function runSample({ spec, catalog, deps }) {
  const id = spec.id;
  // 1) 诊断：只读照片 + 声明尺寸，绝不读真值。
  const diagnosis = await deps.diagnoseSample({ spec, catalog });
  const visualHull = diagnosis?.visualHull;
  const meta = validateVisualHull(visualHull, id);
  const model = visualHull.model;
  const grid = visualHull.grid;
  const baselineReport = validate(model, catalog, { seamAudit: true, motionAudit: true });
  if (!baselineReport.ok || baselineReport.errors.length) {
    throw new Error(`样本 ${id} 的基线 validate 未通过（${baselineReport.errors.map((e) => e.code).join(', ') || 'errors'}）`);
  }
  if (baselineReport.stats?.connectedComponents !== 1) {
    throw new Error(`样本 ${id} 的基线不是单连通（connectedComponents=${baselineReport.stats?.connectedComponents}）`);
  }
  const views = viewsOfGrid(grid);

  // 2) 21-C 在完全看不到真值的情况下生成候选并选择。
  const index = buildMultilayerIndex(catalog);
  const search = deps.runRoundSearch({
    model, catalog, grid, index,
    scoreRoundEvidence: deps.scoreRoundEvidence,
    estimateRoundColors: deps.estimateRoundColors,
  });
  validateRoundSearch(search, { model, grid, catalog, context: id });
  const selection = validateSelection(search, { context: id, catalog });

  // 3) 独立复验物理可行候选与最终成品（仍不读真值）。
  let revalidated = 0;
  for (const cand of search.candidates) {
    if (cand.physical?.valid !== true) continue;
    try {
      assertValidCandidate(cand, baselineReport, catalog, id);
      revalidated++;
    } catch (err) {
      throw new Error(`样本 ${id} 候选 ${cand.id} 标为物理可行但复验失败：${String(err?.message ?? err)}`);
    }
  }
  assertValidCandidate({ id: `${id}:final`, model: search.selected }, baselineReport, catalog, `${id} 最终成品`);

  // 4) 决策与复验全部冻结之后，才读取参考模型并独立评分。
  const truth = deps.readTruth(spec);
  if (!isPlainObject(truth) || !Array.isArray(truth.parts) || truth.parts.length === 0) {
    throw new Error(`样本 ${id} 的参考模型无效：${spec.truth}（冻结之后读取到的参考缺失或为空）`);
  }

  const dims = spec.dims;
  const baselineMetrics = metricsOf(model, truth, catalog, `${id} 基线`);

  // 5) 候选原色版本与彩色版本各做一次局部比对（含 added/removed 明细与颜色命中）。
  const partsResult = deps.compareLocalParts({
    replay: { baseline: model, candidates: search.candidates.map((c) => ({
      id: c.id, model: c.model, removedIds: c.removedIds, addedIds: c.addedIds,
    })) },
    truth, catalog, dims,
  });
  const partsById = new Map(partsResult.rows.map((r) => [r.id, r]));
  const coloredCandidates = search.candidates.filter((c) => c.coloredModel);
  const coloredPartsById = new Map();
  if (coloredCandidates.length) {
    const coloredResult = deps.compareLocalParts({
      replay: { baseline: model, candidates: coloredCandidates.map((c) => ({
        id: c.id, model: c.coloredModel, removedIds: c.removedIds, addedIds: c.addedIds,
      })) },
      truth, catalog, dims,
    });
    for (const row of coloredResult.rows) coloredPartsById.set(row.id, row);
  }

  const rows = search.candidates.map((cand) => {
    const partsRow = partsById.get(cand.id);
    if (!partsRow) throw new Error(`样本 ${id} 候选 ${cand.id} 缺少 compareLocalParts 行（对齐失败）`);
    return {
      id: cand.id,
      kind: cand.kind,
      source: cand.source,
      physicalValid: cand.physical.valid === true,
      reasons: cand.physical.reasons.slice(),
      removedParts: describeLocalParts(cand.removedIds, model, `${id} ${cand.id} removedIds`),
      addedParts: describeLocalParts(cand.addedIds, cand.model, `${id} ${cand.id} addedIds`),
      parts: partsRow,
      metrics: metricsOf(cand.model, truth, catalog, `${id} 候选 ${cand.id}`),
      evidence: {
        supported: cand.evidence.supported,
        score: cand.evidence.score,
        reason: cand.evidence.reason,
        evidence: cand.evidence.evidence.slice(),
        ...(Array.isArray(cand.evidence.views) ? { views: stripHeavy(cand.evidence.views) } : {}),
      },
      colors: cand.colors ? sanitizeColors(cand.colors, catalog, cand.addedIds, `${id} ${cand.id}`) : null,
      eligible: cand.eligible === true,
      adopted: search.selectedId !== null && search.selectedId === cand.id,
      coloredMetrics: cand.coloredModel
        ? metricsOf(cand.coloredModel, truth, catalog, `${id} 候选 ${cand.id} 彩色版本`)
        : null,
      coloredParts: cand.coloredModel ? (coloredPartsById.get(cand.id) ?? null) : null,
    };
  });
  if (rows.some((r) => r.coloredParts === null && r.coloredMetrics !== null)) {
    throw new Error(`样本 ${id} 的彩色版本缺少 compareLocalParts 行（对齐失败）`);
  }

  // 6) 最终模型（彩色版本优先）净增与四指标。
  const finalModel = selection.chosen ? (selection.chosen.coloredModel ?? selection.chosen.model) : model;
  const finalNet = finalNetOf({ model, finalModel, truth, catalog, dims, compareLocalParts: deps.compareLocalParts });
  const selectedMetrics = metricsOf(finalModel, truth, catalog, `${id} 选中者`);
  if (selection.chosen) {
    const chosenRow = partsById.get(selection.chosen.id);
    if (!chosenRow) throw new Error(`样本 ${id} 选中者 ${selection.chosen.id} 缺少 compareLocalParts 行`);
    if (chosenRow.netMatches !== finalNet.row.netMatches) {
      throw new Error(`样本 ${id} 选中者净增(${chosenRow.netMatches})与最终模型净增(${finalNet.row.netMatches})不一致`);
    }
  } else if (finalNet.row.netMatches !== 0) {
    throw new Error(`样本 ${id} 弃权时最终净增必须为 0（收到 ${finalNet.row.netMatches}）`);
  }

  const summary = summarizeRows(rows, baselineMetrics);
  summary.color = colorStatsOf(rows, truth);

  return {
    id,
    ok: true,
    source: sourceOf(spec),
    diagnosis: meta,
    views,
    baseline: baselineMetrics,
    rows,
    stats: stripHeavy(search.stats),
    selectedId: search.selectedId,
    selectedMetrics,
    selectedNet: finalNet.row.netMatches,
    delta: Object.fromEntries(METRIC_KEYS.map((k) => [k, round4(selectedMetrics[k] - baselineMetrics[k])])),
    selectedParts: finalNet.row,
    summary,
    revalidation: {
      validCandidates: search.candidates.filter((c) => c.physical?.valid === true).length,
      revalidated,
      finalOk: true,
    },
  };
}

/**
 * 跑整套离线评测。所有外部依赖可注入（`deps`），便于在 A/B/C 尚未就位时做合成测试。
 * 每样本：诊断 → C 搜索/选择 → 回包与物理复验 →（之后）读真值 → 独立评分。
 * 单样本失败记为 `samples[id].ok === false` 并计入 `summary.failed`；参数 / 模块级失败直抛。
 */
export async function runRoundSearchEval({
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
      const mod = ROUND_MODULES.find((m) => m.export === key);
      throw new Error(`运行依赖缺少函数 ${key}${mod ? `（${mod.file} 未就位或未导出 ${key}）` : '（运行依赖未注入）'}`);
    }
  }

  const startedAt = Date.now();
  const samples = {};
  const failed = [];
  for (const spec of chosen) {
    try {
      samples[spec.id] = await runSample({ spec, catalog: cat, deps: d });
    } catch (err) {
      failed.push(spec.id);
      samples[spec.id] = { id: spec.id, ok: false, source: sourceOf(spec), error: String(err?.message ?? err) };
    }
  }

  const okSamples = Object.values(samples).filter((s) => s.ok === true);
  const sumCategory = (name, field) => okSamples.reduce((acc, s) => acc + (Number(s.summary?.categories?.[name]?.[field]) || 0), 0);
  const sumSummary = (field) => okSamples.reduce((acc, s) => acc + (Number(s.summary?.[field]) || 0), 0);
  const sumColor = (field) => okSamples.reduce((acc, s) => acc + (Number(s.summary?.color?.[field]) || 0), 0);
  const ratio = (num, den) => (den > 0 ? round4(num / den) : null);
  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: now(),
    elapsedMs: Date.now() - startedAt,
    command,
    models: chosen.map((s) => s.id),
    budget: { ordinary: ORDINARY_LIMIT, repair: REPAIR_LIMIT, total: TOTAL_LIMIT },
    offlineLimits: [...LIMITS],
    summary: {
      samples: chosen.length,
      scored: okSamples.length,
      failed,
      attempted: okSamples.reduce((acc, s) => acc + (Number(s.stats?.attempted) || 0), 0),
      valid: okSamples.reduce((acc, s) => acc + (Number(s.stats?.valid) || 0), 0),
      netPositive: sumSummary('netPositive'),
      netZero: sumSummary('netZero'),
      netNegative: sumSummary('netNegative'),
      netPositiveConnectionNotDecreased: sumSummary('netPositiveConnectionNotDecreased'),
      allAddedExact: sumSummary('allAddedExact'),
      allAddedExactColor: sumSummary('allAddedExactColor'),
      adopted: sumSummary('adopted'),
      selected: okSamples.filter((s) => s.selectedId !== null).map((s) => s.id),
      categories: {
        ordinary: { total: sumCategory('ordinary', 'total'), valid: sumCategory('ordinary', 'valid'), adopted: sumCategory('ordinary', 'adopted') },
        shape: { total: sumCategory('shape', 'total'), valid: sumCategory('shape', 'valid'), adopted: sumCategory('shape', 'adopted') },
        variant: { total: sumCategory('variant', 'total'), valid: sumCategory('variant', 'valid'), adopted: sumCategory('variant', 'adopted') },
        round: { total: sumCategory('round', 'total'), valid: sumCategory('round', 'valid'), adopted: sumCategory('round', 'adopted') },
        other: { total: sumCategory('other', 'total'), valid: sumCategory('other', 'valid'), adopted: sumCategory('other', 'adopted') },
      },
      color: (() => {
        const addedParts = sumColor('addedParts');
        const suggestions = sumColor('suggestions');
        const geometryMatches = sumColor('geometryMatches');
        const geometryWithSuggestion = sumColor('geometryWithSuggestion');
        const geometrySupported = sumColor('geometrySupported');
        const correct = sumColor('correct');
        const supportedCorrect = sumColor('supportedCorrect');
        return {
          addedParts,
          suggestions,
          unknown: sumColor('unknown'),
          unsupportedSuggested: sumColor('unsupportedSuggested'),
          supportedSuggestions: sumColor('supportedSuggestions'),
          coverage: ratio(suggestions, addedParts),
          geometryMatches,
          geometryWithSuggestion,
          geometrySupported,
          correct,
          suggestionAccuracy: ratio(correct, geometryWithSuggestion),
          supportedCorrect,
          supportedAccuracy: ratio(supportedCorrect, geometrySupported),
          matchedSuggestionCoverage: ratio(geometryWithSuggestion, geometryMatches),
          // 兼容旧字段名（与逐样本同一语义）。
          geometryHits: geometryMatches,
          supportedGeometryHits: geometrySupported,
          accuracy: ratio(correct, geometryWithSuggestion),
        };
      })(),
    },
    samples,
  };
  // 最后一道防线：报告不得携带完整模型 / 网格 / 真值。
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── Markdown / stdout（纯函数，零 I/O）───────────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report)) throw new Error('report 必须是 runRoundSearchEval 的返回');
  if (!isPlainObject(report.samples) || Object.keys(report.samples).length === 0) {
    throw new Error('报告样本为空集：没有可渲染的模型结果');
  }
}

const candidateLimit = 30;
const CATEGORY_LABEL = Object.freeze({
  ordinary: 'ordinary（旧算法普通）', shape: '外形（shape）', variant: 'variant（永不自动）', round: 'round', other: 'other（未归类）',
});

function categoryTable(bucket) {
  return `${fmt(bucket.total, 0)} | ${fmt(bucket.valid, 0)} | ${fmt(bucket.netPositive, 0)} / ${fmt(bucket.netZero, 0)} / ${fmt(bucket.netNegative, 0)} | `
    + `${fmt(bucket.netPositiveConnectionNotDecreased, 0)} | ${fmt(bucket.allAddedExact, 0)} | ${fmt(bucket.allAddedExactColor, 0)} | ${fmt(bucket.adopted, 0)}`;
}

export function formatRoundMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const lines = [];
  lines.push(`# Phase 21-D 圆板单轮搜索离线评测（${report.models.map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  const failed = report.summary?.failed ?? [];
  lines.push(`- 评分成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push(`- 预算：普通池 ${report.budget?.ordinary ?? ORDINARY_LIMIT} + 修复池 ${report.budget?.repair ?? REPAIR_LIMIT}`
    + `，总尝试 ≤ ${report.budget?.total ?? TOTAL_LIMIT}（含物理失败真实行）`);
  lines.push('');
  lines.push('> 口径：诊断与 C 的生成/选择只拿到照片、目录、网格与 21-A/21-B；真值在全部决策与复验冻结之后才读取。');
  lines.push('> 物理无效候选保留但不计收益；颜色正确率只在新增件几何命中 truthId 后独立对照真值色，分母空记 null。');
  lines.push('');

  lines.push('## 逐样本：基线 vs 选中者');
  lines.push('');
  lines.push('| 样本 | 结果 | Part-only | Part+Color | Connection | Position | 净增 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | **失败** | — | — | — | — | — |`);
      continue;
    }
    lines.push(`| \`${escapeCell(s.id)}\` | 基线 | ${fmt(s.baseline?.partOnly)} | ${fmt(s.baseline?.partColor)} | `
      + `${fmt(s.baseline?.connection)} | ${fmt(s.baseline?.position)} | — |`);
    lines.push(`| \`${escapeCell(s.id)}\` | 选中 ${s.selectedId ? `\`${escapeCell(s.selectedId)}\`` : '（保持基线）'} | `
      + `${fmt(s.selectedMetrics?.partOnly)} | ${fmt(s.selectedMetrics?.partColor)} | `
      + `${fmt(s.selectedMetrics?.connection)} | ${fmt(s.selectedMetrics?.position)} | ${fmt(s.selectedNet, 0)} |`);
  }
  lines.push('');

  lines.push('## 分类汇总（物理无效不计收益）');
  lines.push('');
  lines.push('| 样本 | 分类 | 总数 | 物理通过 | 净增 正/零/负 | 净正且连接不降 | 全新增精确 | 精确且同色 | 实际采纳 |');
  lines.push('|---|---|---:|---:|---|---:|---:|---:|---:|');
  for (const s of samples) {
    if (s.ok !== true) continue;
    for (const name of ['ordinary', 'shape', 'variant', 'round', 'other']) {
      const bucket = s.summary?.categories?.[name];
      if (!bucket || (!bucket.total && name === 'other')) continue;
      lines.push(`| \`${escapeCell(s.id)}\` | ${CATEGORY_LABEL[name] ?? name} | ${categoryTable(bucket)} |`);
    }
  }
  lines.push('');
  lines.push('- `ordinary`：C 复用的旧算法普通方案；`shape`：外形增删；`variant`：特殊件（恒不自动采纳）；'
    + '`round`：圆板替换；`other`：无法归类的 kind/source（保留以免静默吞行）。');
  lines.push('- 净增 正/零/负、全新增精确、精确且同色只在 `physicalValid === true` 行上统计；物理无效行只计入总数。');
  lines.push('');

  lines.push('## 颜色建议（只统计物理有效 round；独立对照真值；未知严格区分）');
  lines.push('');
  lines.push('| 样本 | 有效圆板新增件 | 有数值建议 | 未知(null) | 未受支持建议 | 受支持建议 | 总体覆盖率 | 几何匹配总数 | 其中有建议 | 建议正确 | 建议正确率 | 其中受支持 | 受支持正确 | 受支持正确率 | 匹配件建议覆盖率 |');
  lines.push('|---|---:|---:|---:|---:|---:|---|---:|---:|---:|---|---:|---:|---|---|');
  const ratioCell = (num, den) => (den > 0 ? `${fmt(round4(num / den))}（${fmt(num, 0)}/${fmt(den, 0)}）` : 'null（分母 0）');
  for (const s of samples) {
    if (s.ok !== true) continue;
    const c = s.summary?.color || {};
    lines.push(`| \`${escapeCell(s.id)}\` | ${fmt(c.addedParts, 0)} | ${fmt(c.suggestions, 0)} | ${fmt(c.unknown, 0)} | `
      + `${fmt(c.unsupportedSuggested, 0)} | ${fmt(c.supportedSuggestions, 0)} | ${ratioCell(c.suggestions, c.addedParts)} | `
      + `${fmt(c.geometryMatches, 0)} | ${fmt(c.geometryWithSuggestion, 0)} | ${fmt(c.correct, 0)} | `
      + `${ratioCell(c.correct, c.geometryWithSuggestion)} | ${fmt(c.geometrySupported, 0)} | ${fmt(c.supportedCorrect, 0)} | `
      + `${ratioCell(c.supportedCorrect, c.geometrySupported)} | ${ratioCell(c.geometryWithSuggestion, c.geometryMatches)} |`);
  }
  if (samples.some((s) => s.ok === true) && report.summary?.color) {
    const c = report.summary.color;
    lines.push(`| **全部样本合计** | ${fmt(c.addedParts, 0)} | ${fmt(c.suggestions, 0)} | ${fmt(c.unknown, 0)} | `
      + `${fmt(c.unsupportedSuggested, 0)} | ${fmt(c.supportedSuggestions, 0)} | ${ratioCell(c.suggestions, c.addedParts)} | `
      + `${fmt(c.geometryMatches, 0)} | ${fmt(c.geometryWithSuggestion, 0)} | ${fmt(c.correct, 0)} | `
      + `${ratioCell(c.correct, c.geometryWithSuggestion)} | ${fmt(c.geometrySupported, 0)} | ${fmt(c.supportedCorrect, 0)} | `
      + `${ratioCell(c.supportedCorrect, c.geometrySupported)} | ${ratioCell(c.geometryWithSuggestion, c.geometryMatches)} |`);
  }
  lines.push('');
  lines.push('- **范围**：只统计物理有效 `round` 候选的新增件；普通件、外形、variant 与物理无效圆板不进入颜色统计。');
  lines.push('- **总体覆盖率** = 有数值建议的新增件 / 有效圆板新增件；**匹配件建议覆盖率** = 有数值建议的几何命中件 / 几何匹配总数；分母为空记 `null`。');
  lines.push('- **几何匹配总数**独立于是否给出建议（null 建议也计入）；建议正确率分母 = 有数值建议的几何命中件，受支持正确率分母 = 受支持且几何命中的新增件。');
  lines.push('- 正确率只用「原新增件的几何命中 truthId」后的真值色独立对照；不用 `colorMatch`（生成模型实际颜色）替代。');
  lines.push('- `unknown(null)` 是合法的未知建议；有效圆板的新增 id 必须恰好一行颜色输出，缺行 / 重复 / 多出都会显式失败。');
  lines.push('');

  lines.push('## 证据与实际最终变化');
  lines.push('');
  lines.push('| 样本 | 受支持 | 未受支持 | 受支持且采纳 | 受支持未采纳 | 未受支持却采纳 | 物理无效未评分 | 受支持净正 | 未受支持净正 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of samples) {
    if (s.ok !== true) continue;
    const e = s.summary?.evidence || {};
    lines.push(`| \`${escapeCell(s.id)}\` | ${fmt(e.supported, 0)} | ${fmt(e.unsupported, 0)} | ${fmt(e.supportedAdopted, 0)} | `
      + `${fmt(e.supportedNotAdopted, 0)} | ${fmt(e.unsupportedAdopted, 0)} | ${fmt(e.invalidNotScored, 0)} | `
      + `${fmt(e.netPositiveSupported, 0)} | ${fmt(e.netPositiveUnsupported, 0)} |`);
  }
  lines.push('');
  lines.push('- `未受支持却采纳` 只允许出现在 ordinary / shape 的旧算法赢家上；圆板与 variant 不得出现。');
  lines.push('');

  for (const s of samples) {
    lines.push(`### \`${s.id}\``);
    lines.push('');
    if (s.ok !== true) {
      lines.push(`- **失败**：${s.error}`);
      lines.push('');
      continue;
    }
    const src = s.source || {};
    lines.push(`- 来源：\`${src.photos}\` / \`${src.dir ?? '—'}\`；尺寸 \`${src.dimsText ?? '—'}\``);
    if (src.nature === 'synthetic-photos') lines.push('- 样本性质：**合成照片**（由真值模型无头渲染的控制图），真值即生成源。');
    else if (src.nature === 'real-photos') lines.push(`- 样本性质：**真实照片**；参考类型 \`${src.truthKind ?? '—'}\`：${src.note ?? ''}`);
    lines.push(`- 诊断：件数 ${fmt(s.diagnosis?.parts, 0)}；体素 ${fmt(s.diagnosis?.voxelCount, 0)}；`
      + `尺寸来源 \`${s.diagnosis?.dimsSource ?? '—'}\``);
    lines.push(`- 搜索：attempted=${fmt(s.stats?.attempted, 0)}，valid=${fmt(s.stats?.valid, 0)}，`
      + `ordinary=${fmt(s.stats?.ordinary, 0)}，repair=${fmt(s.stats?.repair, 0)}，errors=${s.stats?.errors?.length ?? 0}`);
    lines.push(`- 视角：${s.views?.length ? s.views.map((v) => `\`${v.photoId}\``).join(' / ') : '（无 colorViews）'}`);
    lines.push(`- 实际采纳：${s.selectedId ? `\`${s.selectedId}\`` : '（保持基线）'}；最终净增 ${fmt(s.selectedNet, 0)}`);
    lines.push('');
    const rows = Array.isArray(s.rows) ? s.rows : [];
    if (!rows.length) {
      lines.push('- 逐候选：**空池**（C 没有产出候选；弃权是合法输出）。');
      lines.push('');
      continue;
    }
    const shown = [...rows].sort((a, b) => {
      const pa = isFiniteNumber(a.metrics?.partOnly) ? a.metrics.partOnly : -Infinity;
      const pb = isFiniteNumber(b.metrics?.partOnly) ? b.metrics.partOnly : -Infinity;
      if (pb !== pa) return pb - pa;
      return String(a.id).localeCompare(String(b.id));
    }).slice(0, candidateLimit);
    lines.push('| 候选 | kind | source | 物理 | eligible | 采纳 | 证据 | Part-only | Connection | 净增 | 彩色 Part+Color |');
    lines.push('|---|---|---|---|---|---|---|---:|---:|---:|---:|');
    for (const r of shown) {
      lines.push(`| \`${escapeCell(r.id)}\` | ${escapeCell(r.kind)} | ${escapeCell(r.source)} | `
        + `${r.physicalValid ? '可行' : '不可行'} | ${r.eligible ? '是' : '否'} | ${r.adopted ? '**是**' : '否'} | `
        + `${r.evidence?.supported ? '支持' : '拒绝'} | ${fmt(r.metrics?.partOnly)} | ${fmt(r.metrics?.connection)} | `
        + `${fmt(r.parts?.netMatches, 0)} | ${r.coloredMetrics ? fmt(r.coloredMetrics.partColor) : '—'} |`);
    }
    lines.push('');
    if (rows.length > shown.length) {
      lines.push(`> 仅列前 ${shown.length} 条（按 Part-only 降序，id 稳定决胜）；完整 ${rows.length} 条见 JSON。`);
      lines.push('');
    }
    const diagnostics = rows.filter((r) => r.colors && r.adopted !== true);
    if (diagnostics.length) {
      lines.push('#### 未采纳的颜色诊断建议（保留，不作为收益）');
      lines.push('');
      lines.push('| 候选 | 新增件 | 建议色 | supported | 置信度 | 证据原因 |');
      lines.push('|---|---|---:|---|---:|---|');
      for (const r of diagnostics.slice(0, candidateLimit)) {
        for (const entry of r.colors.parts) {
          lines.push(`| \`${escapeCell(r.id)}\` | \`${escapeCell(entry.id)}\` | ${entry.color === null ? 'null' : entry.color} | `
            + `${entry.supported ? '是' : '否'} | ${fmt(entry.confidence)} | ${escapeCell(entry.reason || '—')} |`);
        }
      }
      lines.push('');
    }
    if (s.summary?.color?.wrong?.length) {
      lines.push('#### 建议色与真值不符（仅几何命中后对照）');
      lines.push('');
      lines.push('| 候选 | 新增件 | 建议色 | 真值色 | supported |');
      lines.push('|---|---|---:|---:|---|');
      for (const w of s.summary.color.wrong.slice(0, candidateLimit)) {
        lines.push(`| \`${escapeCell(w.rowId)}\` | \`${escapeCell(w.partId)}\` | ${w.suggested} | ${w.truth} | ${w.supported ? '是' : '否'} |`);
      }
      lines.push('');
    }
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
  lines.push(`Phase 21-D 圆板单轮搜索离线评测：${report.models.join(' / ')}`);
  lines.push(`- 评分成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.join('、')}` : ''));
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`- ${s.id}：**失败** ${s.error}`); continue; }
    const c = s.summary?.color || {};
    lines.push(`- ${s.id}：候选 ${fmt(s.stats?.attempted, 0)}（valid ${fmt(s.stats?.valid, 0)}）；`
      + `选中 ${s.selectedId ?? '（保持基线）'}；净增 ${fmt(s.selectedNet, 0)}；`
      + `颜色建议 ${fmt(c.suggestions, 0)}（未知 ${fmt(c.unknown, 0)}），建议正确率 `
      + `${c.geometryWithSuggestion > 0 ? `${fmt(c.suggestionAccuracy)}（${c.correct}/${c.geometryWithSuggestion}）` : 'null（分母 0）'}`
      + `；几何匹配 ${fmt(c.geometryMatches, 0)}，匹配件建议覆盖 `
      + `${c.geometryMatches > 0 ? `${fmt(c.matchedSuggestionCoverage)}（${c.geometryWithSuggestion}/${c.geometryMatches}）` : 'null（分母 0）'}`);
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
    fs.writeFileSync(target, formatRoundMarkdown(report), 'utf8');
    written.push(target);
  }
  return written;
}

function commandOf(args) {
  const parts = ['node', 'tools/eval-round-search.mjs', '--suite'];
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
      const report = await runRoundSearchEval({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-round-search: ${String(err?.message || err)}`);
    process.exitCode = 2;
  }
}
