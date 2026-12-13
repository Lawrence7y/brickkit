#!/usr/bin/env node
/**
 * @fileoverview Phase 20-E —— 离线渐进修复（多步增量）与 Phase 19 默认多层级生成的对照 CLI。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 20-A/20-B/20-C/20-D 把「多步增量局部修复」拆成四个可注入的部件：
 *   · `proposeShapeRepairs({model,catalog,grid,index,limit})` —— 外形增删提案（20-A）；
 *   · `proposeVariantRepairs({model,catalog,grid,index,limit})` —— 特殊件检索提案（20-C）；
 *   · `scoreShapeRepair({model,candidate,catalog,grid})` —— 照片证据判定（20-B）；
 *   · `runProgressiveRepair({model,catalog,grid,index,…,limit,maxSteps})` —— 编排与物理复验（20-D）。
 * 本工具**不重新实现任何一层算法**，只在同一无 BOM、无提示、`partAccurate:true` 的 Visual Hull 基线、
 * 同一机位、同一目录上把两臂并排跑：
 *   · **old（Phase 19 默认）**：同一 `model/grid/catalog`，`buildMultilayerIndex` + `generateMultilayerCandidates`
 *     生成一次（上限 256，含物理无效），再由 `selectMultilayer`（**不传 schedule**）决定是否采纳；
 *   · **proposed（Phase 20 渐进修复）**：同一输入，`runProgressiveRepair({limit:256,maxSteps:3})` 逐轮决策。
 *
 * ── 三条诚实性铁律 ──────────────────────────────────────────────────────────
 *  · **冻结与顺序**：诊断、Phase 19 生成/选择、Phase 20 生成/逐轮选择与最终模型、以及标 valid 候选的
 *    独立物理复验，全部完成之后，才 `readJSON(spec.truth)` 读取参考并独立评分。参考模型、模型名、
 *    评分标签与 `out/` 历史都不参与任何生成或选择（本工具从不把它们传给提案源 / 打分器 / 选择器）。
 *  · **多步 ≠ 同一基线**：Phase 20 每轮候选的「净增 / 四指标」一律相对**当轮基线**计算；最终模型对
 *    初始基线单列，绝不把多步候选当成「与首步同基线的候选」混算。
 *  · **失败非 0，无增益正常**：回调抛错、`stats.errors` 非空、基线不可用、缺行 / 重复 id、预算超限、
 *    无效分数、越界选中、非法接受、轮次基线与上一步选择不一致、最终模型不对应、标 valid 的候选复验
 *    不通过——一律记为样本失败并让退出码非 0；「无提升 / 负净增 / 纯删除」是正常输出，不改退出码。
 *
 * ── 独立评分（口径不同，不能互换）────────────────────────────────────────────
 *  · `tools/local-part-truth.mjs` 的 `compareLocalParts`（F1）：参考固定坐标系下逐件比对，给出
 *    `addedMatches` / `removedMatches` / `netMatches`（精确净增）/ `allAddedExact` 与颜色命中。
 *    纯删除（`addedCount===0`）不满足 `allAddedExact`。每轮都相对当轮基线单算。
 *  · `tools/eval-gt.mjs` 的 `evaluateAgainstGroundTruth`：统一四指标（`partOnly` / `partColor` /
 *    `connection` / `position`）；每个候选独立做全局刚体对齐，故逐候选记录 `alignmentChanged` 并披露。
 *
 * ── 用法 ────────────────────────────────────────────────────────────────────
 *   node tools/eval-progressive-repair.mjs --suite --json out/phase20/report.json --md out/phase20/report.md
 *   node tools/eval-progressive-repair.mjs --suite --models lantern,mecha --json out/phase20/report.json
 *   node tools/eval-progressive-repair.mjs --help
 *
 * 只写 `--json` / `--md` 指定的文件（必要时创建父目录），不碰其它文件、不联网、不提交。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { validate } from '../src/core/core.js';
import {
  ROOT, METRIC_KEYS, SUITE_MODELS, parseCliArgs, selectSpecs, loadSuiteCatalog, diagnoseSample, readJSON,
  stripHeavy, assertNoHeavy, partSignature, validateVisualHull,
} from './eval-candidate-reachability.mjs';
import {
  MULTILAYER_LIMIT, loadMultilayerModules, validateGenerated, validateDecision, assertValidCandidate,
} from './eval-multilayer.mjs';
import { compareLocalParts } from './local-part-truth.mjs';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';

export const REPORT_SCHEMA = 'brickkit-phase20-progressive-repair-eval/1';

/** Phase 20 渐进修复的固定上限（与本阶段题面一致）。 */
export const PROGRESSIVE_LIMIT = 256;
export const PROGRESSIVE_MAX_STEPS = 3;

const AUDIT = Object.freeze({ seamAudit: true, motionAudit: true });
/** 结构化修复两类：外形增删（shape）与特殊件等包络替换（variant，仅作检索机会）。 */
const SHAPE_KINDS = Object.freeze(['grow', 'trim', 'add', 'remove']);
/** 特殊件等包络替换：照片上不可辨识，**恒不自动采纳**，只作检索机会。 */
const VARIANT_KINDS = Object.freeze(['variant', 'round']);

/**
 * Phase 20 需要动态加载的四个同事模块（文件 → 导出 → 用途）。`repair-shape.mjs` /
 * `repair-variants.mjs` 尚未就位时允许测试注入；CLI 在缺依赖时明确报错退出而非等待或空跑。
 */
export const REPAIR_MODULES = Object.freeze([
  Object.freeze({ file: 'repair-shape.mjs', export: 'proposeShapeRepairs', label: '外形增删提案源（20-A）' }),
  Object.freeze({ file: 'repair-variants.mjs', export: 'proposeVariantRepairs', label: '特殊件检索提案源（20-C）' }),
  Object.freeze({ file: 'repair-evidence.mjs', export: 'scoreShapeRepair', label: '照片证据判定（20-B）' }),
  Object.freeze({ file: 'progressive-repair.mjs', export: 'runProgressiveRepair', label: '多步修复编排（20-D）' }),
]);

const REQUIRED_DEPS = Object.freeze([
  'diagnoseSample', 'readTruth', 'compareLocalParts', 'evaluateAgainstGroundTruth',
  'buildMultilayerIndex', 'generateMultilayerCandidates', 'selectMultilayer',
  'runProgressiveRepair', 'proposeShapeRepairs', 'proposeVariantRepairs', 'scoreShapeRepair',
]);

/** 离线口径与局限（JSON 与 Markdown 同源）。 */
export const LIMITS = Object.freeze([
  '只做离线对照：两臂都用同一无 BOM、无提示、partAccurate 的 Visual Hull 基线、同一机位、同一目录；不做合成补拍，无人工先验。',
  '基线与候选先冻结：诊断、Phase 19 生成/选择、Phase 20 逐轮生成/选择与最终模型、标 valid 候选的独立复验全部完成后，才读取参考模型并评分；参考、模型名、评分标签与 out 历史都不参与任何选择。',
  'Phase 19 只生成一次（上限 256，含物理无效）；selectMultilayer 不传 schedule；候选上限 ≠ 实际采纳，两者分开写。',
  'Phase 20 每轮候选的净增 / 四指标一律相对当轮基线；最终模型对初始基线单列，多步候选不当作「与首步同基线的候选」。',
  '每轮相对该轮基线复验物理可行方案与最终成品：validate(seamAudit,motionAudit) 零错误、单连通、六个结构审计码为零、告警代码计数不高于该轮基线（本工具独立复算，不重写 20-D 的替换回映射口径）。',
  '特殊件（variant / round）等包络替换**恒不自动采纳**（即使照片证据支持也不采纳，需人工确认），仅作检索机会；旧 Phase19 `multilayer` 候选不属于形状/特殊件任一组，分组只统计形状增删与特殊件，全池与有效统计仍按全部行计。',
  '四指标由 evaluateAgainstGroundTruth 独立计算：partOnly / partColor 为多重集、不受对齐影响；connection / position 依赖全局刚体对齐，逐候选记录 alignmentChanged，不能当作固定坐标系下的位姿比较。',
  '局部零件用 compareLocalParts 在参考固定坐标系下比对（F1），与全局对齐四指标口径不同，不能互相换算；纯删除不计 allAddedExact。',
  '灯笼是真实照片但参考为 v10 重建模型（不是独立采样的真值）；小屋 / 机甲是合成控制照片，真值即生成源——都不能外推为真实照片上的精度。',
]);

export const USAGE = `Phase 20-E 离线渐进修复 vs Phase 19 默认多层级生成 对照 CLI

用法：
  node tools/eval-progressive-repair.mjs --suite [--models <ids>] [--json <path>] [--md <path>]
  node tools/eval-progressive-repair.mjs --help

参数：
  --suite            必选。跑离线对照套件（唯一模式）。
  --models <ids>     可选。逗号分隔子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
                     省略 = 全部三个样本；显式空集（如 --models ""）会报错。
  --json <path>      可选。写机读报告（逐候选 rows，不含完整模型 / 网格 / 真值 / 像素）。
  --md <path>        可选。写中文 Markdown 汇总。
  --pretty           可选。JSON 缩进 2 空格（默认也是 2 空格）。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功（无提升 / 负净增 / 纯删除也是 0）
  1  跑完但有样本失败（回调抛错、stats.errors 非空、基线不可用、缺行/重复 id、预算超限、
     无效分数、越界选中、非法接受、轮次基线不一致、最终模型不对应、标 valid 复验不通过等）
  2  参数错误、运行依赖（repair-shape / repair-variants / repair-evidence / progressive-repair）缺失等运行失败

口径：
  - 两臂同一基线 / 机位 / 目录；基线、候选与决策先冻结，之后才读参考模型并独立评分。
  - old = Phase 19 默认：buildMultilayerIndex + generateMultilayerCandidates 一次 + selectMultilayer（不传 schedule）。
  - proposed = Phase 20：runProgressiveRepair({limit:256,maxSteps:3})，逐轮决策，每轮相对当轮基线。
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
const isShapeKind = (kind) => SHAPE_KINDS.includes(kind);
const isVariantKind = (kind) => VARIANT_KINDS.includes(kind);
/** 分组：shape 仅外形增删、variant 仅特殊件；旧 Phase19 `multilayer` 不属于任何一组（返回 null）。 */
const categoryOf = (kind) => (isShapeKind(kind) ? 'shape' : (isVariantKind(kind) ? 'variant' : null));
/** 证据里能解析出的不同非空 photoId（用于「两条不同非空字符串」门槛）。 */
function distinctPhotoIds(list) {
  const set = new Set();
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const id = entry.trim();
    if (id) set.add(id);
  }
  return set;
}

function resolvePath(p, rootDir = ROOT) {
  return path.isAbsolute(p) ? p : path.resolve(rootDir, p);
}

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

/** 全局刚体对齐变换的稳定键：yaw + 两个镜像 + 平移；用于披露「全局姿态是否改变」。 */
const alignmentKeyOf = (report) => {
  const t = report?.poseAlignment?.transform;
  if (!t) throw new Error('评分缺少 poseAlignment.transform（无法披露全局对齐变化）');
  const ty = Array.isArray(t.translationPlatesY) ? t.translationPlatesY : [];
  return JSON.stringify([t.yaw ?? 0, Boolean(t.mirrorX), Boolean(t.mirrorZ), ...ty.map((v) => round4(v))]);
};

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

// ── 动态加载同事模块（函数内 import + 测试注入）──────────────────────────────

/**
 * 动态加载 Phase 20 的四个同事模块。只把「文件不存在」归为缺模块（记录在 `missing`，不抛）；
 * 文件存在但 import 出错或导出名不符原样抛出，绝不伪装成「模块没写」。测试可整组注入，跳过本加载。
 */
export async function loadRepairModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const loaded = {};
  const missing = [];
  for (const { file, export: name } of REPAIR_MODULES) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) { missing.push({ file, export: name }); continue; }
    const mod = await import(pathToFileURL(target).href);
    if (typeof mod[name] !== 'function') throw new Error(`${file} 没有导出函数 ${name}（Phase 20 模块接口不符）`);
    loaded[name] = mod[name];
  }
  return { loaded, missing };
}

async function defaultDeps() {
  const ml = await loadMultilayerModules();
  const repair = await loadRepairModules();
  return {
    diagnoseSample,
    readTruth: (spec) => readJSON(spec.truth),
    compareLocalParts,
    evaluateAgainstGroundTruth,
    buildMultilayerIndex: ml.buildMultilayerIndex,
    generateMultilayerCandidates: ml.generateMultilayerCandidates,
    selectMultilayer: ml.selectMultilayer,
    ...repair.loaded,
    __missingRepair: repair.missing,
  };
}

// ── Phase 20 回包校验（结构 + 一致性，不看真值）──────────────────────────────

/**
 * 严格校验 `runProgressiveRepair` 的回包。任何「无效结果伪装成弃权」都显式抛错：
 *  · 基线被改 / 基线不可用；`stats.errors` 非空；预算超限（attempted > limit）；
 *  · 候选 id 重复、模型缺失、removedIds/addedIds 与实际差集不符；
 *  · 物理无效候选被标成有照片证据、或物理有效候选的分数越界；
 *  · 选中越界、选中不是物理可行 / 证据未支持、选中模型与候选不一致；
 *  · 轮次基线与上一步选择不一致、无采纳却换了基线、最终模型与最后一轮选择不对应。
 *
 * @param {object} repair `runProgressiveRepair` 的回包 `{baseline, selected, rounds, stats}`
 * @param {{model:object, baselineReport:object, catalog:object, context?:string}} ctx
 * @returns {{roundCount:number, attemptTotal:number, validTotal:number}}
 */
export function validateProgressiveStructure(repair, { model, baselineReport, catalog, context = 'sample' } = {}) {
  const bad = (msg) => { throw new Error(`${context} 的渐进修复回包无效：${msg}`); };
  if (!isPlainObject(repair)) bad('回包不是对象');
  const { baseline, selected, rounds, stats } = repair;
  if (!isPlainObject(stats)) bad('缺少 stats');
  if (!isPlainObject(baseline) || !Array.isArray(baseline.parts)) bad('缺少 baseline 模型');
  if (!isPlainObject(selected) || !Array.isArray(selected.parts)) bad('缺少 selected 模型');
  if (!Array.isArray(rounds)) bad('rounds 必须是数组');
  if (partSignature(baseline) !== partSignature(model)) bad('baseline 与输入模型不一致（输入被改动）');

  // ── stats 自洽 ──
  for (const k of ['attempted', 'valid', 'invalid', 'accepted', 'remainingBudget', 'limit',
    'stepsPlanned', 'stepsRun']) {
    if (!Number.isSafeInteger(stats[k]) || stats[k] < 0) bad(`stats.${k} 必须是非负整数（收到 ${String(stats[k])}）`);
  }
  if (stats.baselineUsable !== true) bad('基线不可用（stats.baselineUsable !== true），拒绝把「不改」当成正常弃权');
  if (!Array.isArray(stats.errors)) bad('stats.errors 必须是数组');
  if (stats.errors.length) bad(`stats.errors 非空（${stats.errors.length} 条）：${stats.errors.slice(0, 2).join('；')}`);
  if (!Array.isArray(stats.acceptedIds)) bad('stats.acceptedIds 必须是数组');
  if (!Array.isArray(stats.stepBudgets) || !Array.isArray(stats.stepUsage)) bad('stats.stepBudgets / stepUsage 必须是数组');
  if (stats.attempted !== stats.valid + stats.invalid) bad(`attempted(${stats.attempted}) !== valid+invalid(${stats.valid}+${stats.invalid})`);
  if (stats.limit > MULTILAYER_LIMIT) bad(`stats.limit(${stats.limit}) 超过硬上限 ${MULTILAYER_LIMIT}`);
  if (stats.attempted > stats.limit) bad(`尝试数 ${stats.attempted} 超过预算上限 ${stats.limit}（预算超限）`);
  if (stats.remainingBudget !== stats.limit - stats.attempted) {
    bad(`remainingBudget(${stats.remainingBudget}) !== limit-attempted(${stats.limit - stats.attempted})`);
  }
  if (stats.accepted !== stats.acceptedIds.length) bad(`accepted(${stats.accepted}) !== acceptedIds(${stats.acceptedIds.length})`);
  if (stats.stepsRun !== rounds.length) bad(`stepsRun(${stats.stepsRun}) !== rounds(${rounds.length})`);
  if (stats.stepsPlanned !== stats.stepBudgets.length) bad(`stepsPlanned(${stats.stepsPlanned}) !== stepBudgets(${stats.stepBudgets.length})`);
  const budgetSum = stats.stepBudgets.reduce((s, n) => s + (Number(n) || 0), 0);
  if (budgetSum > stats.limit) bad(`stepBudgets 之和 ${budgetSum} 超过总上限 ${stats.limit}`);

  // ── rounds 逐轮 ──
  let attemptTotal = 0;
  let validTotal = 0;
  let prevSelected = model;
  const acceptedSeen = [];
  for (let i = 0; i < rounds.length; i++) {
    const round = rounds[i];
    const tag = `第 ${i + 1} 轮`;
    if (!isPlainObject(round)) bad(`${tag} 不是对象`);
    if (!isPlainObject(round.baseline) || !Array.isArray(round.baseline.parts)) bad(`${tag} 缺少 baseline 模型`);
    if (!isPlainObject(round.selected) || !Array.isArray(round.selected.parts)) bad(`${tag} 缺少 selected 模型`);
    if (partSignature(round.baseline) !== partSignature(prevSelected)) {
      bad(`${tag} 基线与上一步选择不一致（多步候选不能当成同一基线）`);
    }
    if (!Array.isArray(round.candidates)) bad(`${tag} candidates 必须是数组`);
    const ids = new Set();
    for (const cand of round.candidates) {
      const ctag = `${tag} 候选 ${isPlainObject(cand) ? String(cand.id) : '(?)'}`;
      if (!isPlainObject(cand)) bad(`${ctag} 不是对象`);
      if (typeof cand.id !== 'string' || !cand.id) bad(`${tag} 有候选缺少有效 id`);
      if (ids.has(cand.id)) bad(`${tag} 候选 id 重复：${cand.id}`);
      ids.add(cand.id);
      if (!isPlainObject(cand.model) || !Array.isArray(cand.model.parts) || cand.model.parts.length === 0) {
        bad(`${ctag} 缺少完整候选模型`);
      }
      if (!Array.isArray(cand.removedIds) || !Array.isArray(cand.addedIds)) bad(`${ctag} 缺少 removedIds/addedIds`);
      if (!isPlainObject(cand.physical) || typeof cand.physical.valid !== 'boolean' || !Array.isArray(cand.physical.reasons)) {
        bad(`${ctag} 缺少 physical.valid / physical.reasons`);
      }
      assertDelta(round.baseline, cand, ctag);
      if (!isPlainObject(cand.evidence)) bad(`${ctag} 缺少 evidence`);
      const { supported, score, reason, evidence } = cand.evidence;
      if (typeof supported !== 'boolean') bad(`${ctag} evidence.supported 必须是布尔值`);
      if (!isFiniteNumber(score) || score < 0 || score > 1) bad(`${ctag} evidence.score 必须是 [0,1] 内的有限数（无效分数）`);
      if (typeof reason !== 'string' || !reason) bad(`${ctag} evidence.reason 必须是非空字符串`);
      if (!Array.isArray(evidence)) bad(`${ctag} evidence.evidence 必须是数组`);
      if (cand.physical.valid) {
        validTotal++;
        if (supported) {
          if (!(score > 0 && score <= 1)) bad(`${ctag} 物理有效且被照片支持，但分数不在 (0,1]（无效分数）`);
          // 照片支持必须能解析出两条不同非空 photoId（与 progressive 的非共线双视角门槛一致）。
          const photoIds = distinctPhotoIds(evidence);
          if (photoIds.size < 2) {
            bad(`${ctag} 照片支持必须给出两条不同非空字符串 photoId（仅解析出 ${photoIds.size} 条），拒绝用单/重复/空证据冒充双视角支持`);
          }
        }
      } else if (supported || reason !== 'physics-invalid-not-scored') {
        bad(`${ctag} 物理无效却被计成有照片证据（不得把物理失败冒充成照片支持）`);
      }
    }
    attemptTotal += round.candidates.length;
    if (round.selectedId === null) {
      if (partSignature(round.selected) !== partSignature(round.baseline)) bad(`${tag} 无采纳却换了基线（selected 必须等于 baseline）`);
      if (i < rounds.length - 1) {
        bad(`${tag} 已弃权（selectedId=null）却还有第 ${i + 2} 轮：弃权后必须停止，拒绝把后续轮次当作正常结果`);
      }
    } else {
      if (typeof round.selectedId !== 'string' || !round.selectedId) bad(`${tag} selectedId 必须是非空字符串或 null`);
      const chosen = round.candidates.find((c) => c.id === round.selectedId);
      if (!chosen) bad(`${tag} 选中的 ${round.selectedId} 不在候选内（越界选中）`);
      if (chosen.physical?.valid !== true) bad(`${tag} 选中的 ${round.selectedId} 不是物理可行（非法接受）`);
      if (chosen.evidence?.supported !== true) bad(`${tag} 选中的 ${round.selectedId} 照片证据未支持（非法接受）`);
      if (!isShapeKind(chosen.kind)) {
        bad(`${tag} 选中的 ${round.selectedId} 是特殊件/非外形类（kind=${String(chosen.kind)}）：`
          + `特殊件（${VARIANT_KINDS.join('/')}）恒不采纳，只能采纳外形增删（${SHAPE_KINDS.join('/')}）`);
      }
      if (partSignature(round.selected) !== partSignature(chosen.model)) bad(`${tag} 选中模型与候选 ${round.selectedId} 不一致`);
      acceptedSeen.push(round.selectedId);
    }
    prevSelected = round.selected;
  }
  if (attemptTotal !== stats.attempted) bad(`attempted(${stats.attempted}) 与各轮候选总数(${attemptTotal}) 不一致`);
  if (validTotal !== stats.valid) bad(`valid(${stats.valid}) 与物理有效候选数(${validTotal}) 不一致`);
  if (acceptedSeen.length !== stats.accepted) bad(`accepted(${stats.accepted}) 与有采纳轮次数(${acceptedSeen.length}) 不一致`);
  if (JSON.stringify(acceptedSeen) !== JSON.stringify(stats.acceptedIds)) bad('acceptedIds 与逐轮选中记录不一致');
  // 最终模型必须对应最后一轮选择（或未采纳时就是输入模型）。
  if (partSignature(selected) !== partSignature(prevSelected)) bad('最终 selected 与最后一轮选择不一致（最终模型不对应）');

  return { roundCount: rounds.length, attemptTotal, validTotal };
}

/** 候选的 removedIds / addedIds 必须与「当轮基线 → 候选模型」的真实差集完全一致。 */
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

// ── 单样本：诊断 → 两臂生成/选择（不读真值）→ 复验 → 冻结后读真值评分 ─────────────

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

/** 最终模型相对初始基线的精确净增（compareLocalParts 单候选包装）。 */
function finalNetOf({ model, finalModel, truth, catalog, dims, compareLocalParts: cmp }) {
  const before = new Set(model.parts.map((p) => p.id));
  const after = new Set(finalModel.parts.map((p) => p.id));
  const removedIds = [...before].filter((id) => !after.has(id));
  const addedIds = [...after].filter((id) => !before.has(id));
  const res = cmp({
    replay: { baseline: model, candidates: [{ id: '__final__', model: finalModel, removedIds, addedIds }] },
    truth,
    catalog,
    dims,
  });
  const row = res?.rows?.[0];
  if (!row) throw new Error('最终模型的 compareLocalParts 没有返回行');
  return { ...row, origin: Array.isArray(res?.origin) ? res.origin.slice() : null };
}

function verdictOf({ selectedId, selectedMetrics, selectedRow, baselineMetrics, netMatches }) {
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
  const net = isFiniteNumber(netMatches) ? netMatches : (isFiniteNumber(selectedRow?.parts?.netMatches) ? selectedRow.parts.netMatches : null);
  return {
    keptBaseline: selectedId === null,
    delta,
    improved,
    degraded,
    netMatches: net,
    allAddedExact: selectedRow?.parts?.allAddedExact === true,
  };
}

/** 一行候选：部件、四指标、局部件明细、分类布尔值；Phase 20 额外保留 evidence 数组。 */
function buildRow({
  arm, cand, partsRow, truth, catalog, roundBaselineModel, roundBaselineMetrics,
  baselineMetrics, selectedId, baselineAlignment, decisionRow, evaluate, roundNo,
}) {
  if (!partsRow) throw new Error(`${arm} 候选 ${cand.id} 缺少 compareLocalParts 行（对齐失败）`);
  const gt = evaluate(cand.model, truth, catalog);
  const metrics = metricsOfReport(gt, `${arm} 候选 ${cand.id}`);
  const net = partsRow.netMatches;
  const roundConn = roundBaselineMetrics?.connection;
  const row = {
    id: cand.id,
    kind: cand.kind,
    physicalValid: cand.physical?.valid === true,
    crossLayer: cand.crossLayer === true ? true : (cand.crossLayer === false ? false : null),
    parts: partsRow,
    metrics,
    removedParts: describeLocalParts(cand.removedIds || [], roundBaselineModel, `${arm} ${cand.id} removedIds`),
    addedParts: describeLocalParts(cand.addedIds || [], cand.model, `${arm} ${cand.id} addedIds`),
    netPositive: isFiniteNumber(net) && net > 0,
    allAddedExact: partsRow.allAddedExact === true,
    allAddedExactColor: partsRow.allAddedExact === true && partsRow.addedCount > 0 && partsRow.addedColorMatches === partsRow.addedCount,
    onlyDelete: partsRow.addedCount === 0 && partsRow.removedCount > 0,
    netPositiveConnectionNotDecreased: isFiniteNumber(net) && net > 0
      && isFiniteNumber(metrics.connection) && isFiniteNumber(roundConn) && metrics.connection >= roundConn,
    adopted: selectedId !== null && selectedId === cand.id,
    alignmentChanged: alignmentKeyOf(gt) !== baselineAlignment,
  };
  if (Number.isInteger(roundNo)) row.round = roundNo;
  if (arm === 'proposed') {
    const ev = cand.evidence;
    row.evidence = ev ? {
      supported: ev.supported === true,
      score: isFiniteNumber(ev.score) ? ev.score : 0,
      reason: String(ev.reason ?? ''),
      evidence: Array.isArray(ev.evidence) ? ev.evidence.slice() : [],
    } : null;
  }
  if (decisionRow) {
    row.eligible = decisionRow.eligible === true;
    row.score = isFiniteNumber(decisionRow.score) ? decisionRow.score : null;
    row.reason = typeof decisionRow.reason === 'string' ? decisionRow.reason : null;
  }
  return row;
}

/** 一臂（或其中一段前缀 / 子集）的分布统计；分母一律显式，绝不用「上限」冒充分母。 */
export function summarize(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const emptyCat = () => ({ total: 0, valid: 0, netPositive: 0, adopted: 0, netSum: 0 });
  const s = {
    total: list.length,
    valid: 0,
    netPositive: 0,
    netZero: 0,
    netNegative: 0,
    netUnknown: 0,
    allAddedExact: 0,
    allAddedExactColor: 0,
    netPositiveConnectionNotDecreased: 0,
    onlyDelete: 0,
    adopted: 0,
    bestNet: null,
    shape: emptyCat(),
    variant: emptyCat(),
    evidenceRejected: {},
  };
  for (const r of list) {
    if (r.physicalValid === true) s.valid++;
    const net = r.parts?.netMatches;
    if (!isFiniteNumber(net)) s.netUnknown++;
    else {
      if (s.bestNet === null || net > s.bestNet) s.bestNet = net;
      if (net > 0) s.netPositive++;
      else if (net === 0) s.netZero++;
      else s.netNegative++;
    }
    // 与零件行无关的分类从 parts 现算（不依赖调用方是否预先填好布尔位）。
    const parts = r.parts;
    const allAddedExact = parts?.allAddedExact === true;
    const allAddedExactColor = allAddedExact && parts.addedCount > 0 && parts.addedColorMatches === parts.addedCount;
    const onlyDelete = parts?.addedCount === 0 && parts?.removedCount > 0;
    const connNotDecreased = r.netPositiveConnectionNotDecreased === true;
    if (allAddedExact) s.allAddedExact++;
    if (allAddedExactColor) s.allAddedExactColor++;
    if (connNotDecreased) s.netPositiveConnectionNotDecreased++;
    if (onlyDelete) s.onlyDelete++;
    if (r.adopted === true) s.adopted++;
    // 分组：shape 仅 grow/trim/add/remove，variant 仅 variant/round；旧 Phase19 `multilayer` 不进入两组。
    // 全池与有效统计（total / valid / 净增分布等）不受分组影响，始终按全部行计。
    const cat = categoryOf(r.kind);
    if (cat) {
      const bucket = s[cat];
      bucket.total++;
      if (r.physicalValid === true) bucket.valid++;
      if (isFiniteNumber(net)) bucket.netSum += net;
      if (isFiniteNumber(net) && net > 0) bucket.netPositive++;
      if (r.adopted === true) bucket.adopted++;
    }
    // 证据拒因：**只计物理有效且未被照片支持的记录**；物理失败（physics-invalid-not-scored）
    // 归为物理失败，不计入证据拒绝。
    if (r.physicalValid === true && r.evidence && r.evidence.supported !== true) {
      const key = String(r.evidence.reason || 'unsupported').split(/[（：:]/)[0] || 'unsupported';
      s.evidenceRejected[key] = (s.evidenceRejected[key] ?? 0) + 1;
    }
  }
  s.shape.netSum = round4(s.shape.netSum);
  s.variant.netSum = round4(s.variant.netSum);
  return s;
}

async function runSample({ spec, catalog, deps, context }) {
  const id = spec.id || context;
  // 1) 诊断：只读照片 + 声明尺寸，绝不读真值。
  const diagnosis = await deps.diagnoseSample({ spec, catalog });
  const visualHull = diagnosis?.visualHull;
  const meta = validateVisualHull(visualHull, id);
  const model = visualHull.model;
  const grid = visualHull.grid;
  const baselineReport = validate(model, catalog, AUDIT);
  if (!baselineReport.ok || baselineReport.errors.length) {
    throw new Error(`样本 ${id} 的基线 validate 未通过（${baselineReport.errors.map((e) => e.code).join(', ') || 'errors'}）`);
  }
  if (baselineReport.stats?.connectedComponents !== 1) {
    throw new Error(`样本 ${id} 的基线不是单连通（connectedComponents=${baselineReport.stats?.connectedComponents}）`);
  }

  // 2) 索引（两臂共用一次）。
  const index = deps.buildMultilayerIndex(catalog);

  // 3) old = Phase 19 默认：生成一次（上限 256）+ selectMultilayer（不传 schedule）。不读真值。
  const generated = deps.generateMultilayerCandidates({ model, catalog, grid, index, limit: MULTILAYER_LIMIT });
  validateGenerated(generated, id);
  const oldCandidates = generated.candidates;
  const decision = deps.selectMultilayer({ model, catalog, grid, candidates: oldCandidates });
  validateDecision(decision, oldCandidates, id);
  const decisionById = new Map(decision.rows.map((r) => [r.id, r]));
  const oldCandidateById = new Map(oldCandidates.map((c) => [c.id, c]));
  if (decision.selectedId !== null) {
    const chosen = oldCandidateById.get(decision.selectedId);
    if (!chosen) throw new Error(`样本 ${id} Phase19 选中者 ${decision.selectedId} 不在候选内（越界选中）`);
    if (chosen.physical?.valid !== true) throw new Error(`样本 ${id} Phase19 选中者 ${decision.selectedId} 不是物理可行（非法接受）`);
    if (decisionById.get(decision.selectedId)?.eligible !== true) throw new Error(`样本 ${id} Phase19 选中者 ${decision.selectedId} 不是 eligible`);
  }
  // 标 valid 的 Phase19 新方案独立复验（仍不看真值）。
  for (const cand of oldCandidates) {
    if (cand.physical?.valid !== true) continue;
    assertValidCandidate(cand, baselineReport, catalog, `${id} Phase19`);
  }

  // 4) proposed = Phase 20 多步渐进修复。
  const repair = deps.runProgressiveRepair({
    model, catalog, grid, index,
    proposeShapeRepairs: deps.proposeShapeRepairs,
    proposeVariantRepairs: deps.proposeVariantRepairs,
    scoreShapeRepair: deps.scoreShapeRepair,
    limit: PROGRESSIVE_LIMIT,
    maxSteps: PROGRESSIVE_MAX_STEPS,
  });
  validateProgressiveStructure(repair, { model, baselineReport, catalog, context: id });
  // 每轮相对该轮基线复验物理可行方案；最终成品相对初始基线复验（全部不看真值）。
  for (let i = 0; i < repair.rounds.length; i++) {
    const round = repair.rounds[i];
    const roundReport = validate(round.baseline, catalog, AUDIT);
    if (!roundReport.ok || roundReport.errors.length) {
      throw new Error(`样本 ${id} 第 ${i + 1} 轮基线 validate 未通过（${roundReport.errors.map((e) => e.code).join(', ') || 'errors'}）`);
    }
    for (const cand of round.candidates) {
      if (cand.physical?.valid !== true) continue;
      try {
        assertValidCandidate(cand, roundReport, catalog, `${id} 第 ${i + 1} 轮`);
      } catch (err) {
        throw new Error(`样本 ${id} 第 ${i + 1} 轮候选 ${cand.id} 标为物理可行但复验失败：${String(err?.message ?? err)}`);
      }
    }
  }
  assertValidCandidate({ id: `${id}:final`, model: repair.selected }, baselineReport, catalog, `${id} 最终成品`);

  // 5) 两臂生成、所有步骤选择与最终模型全部冻结之后，才读取参考模型。
  const truth = deps.readTruth(spec);
  if (!isPlainObject(truth) || !Array.isArray(truth.parts) || truth.parts.length === 0) {
    throw new Error(`样本 ${id} 的参考模型无效：${spec.truth}（冻结之后读取到的参考缺失或为空）`);
  }

  // 6) 独立评分：基线四指标 + 全局对齐披露。
  const dims = spec.dims;
  const baselineGT = deps.evaluateAgainstGroundTruth(model, truth, catalog);
  const baselineMetrics = metricsOfReport(baselineGT, `${id} 基线`);
  const baselineAlignment = alignmentKeyOf(baselineGT);

  // 6a) old 臂：全体候选 + 选中者。
  const oldParts = deps.compareLocalParts({ replay: { baseline: model, candidates: oldCandidates }, truth, catalog, dims });
  const oldPartsById = new Map(oldParts.rows.map((r) => [r.id, r]));
  const oldRows = oldCandidates.map((cand) => buildRow({
    arm: 'old', cand, partsRow: oldPartsById.get(cand.id), truth, catalog,
    roundBaselineModel: model, roundBaselineMetrics: baselineMetrics, baselineMetrics,
    selectedId: decision.selectedId, baselineAlignment, decisionRow: decisionById.get(cand.id),
    evaluate: deps.evaluateAgainstGroundTruth,
  }));
  const oldSelectedRow = decision.selectedId === null ? null : oldRows.find((r) => r.id === decision.selectedId);
  const oldSelectedModel = decision.selectedId === null ? model : oldCandidateById.get(decision.selectedId)?.model;
  const oldSelectedMetrics = decision.selectedId === null ? baselineMetrics
    : metricsOfReport(deps.evaluateAgainstGroundTruth(oldSelectedModel, truth, catalog), `${id} Phase19 选中者`);

  // 6b) proposed 臂：逐轮（相对当轮基线）+ 最终模型（相对初始）。
  const rounds = [];
  const allProposedRows = [];
  for (let i = 0; i < repair.rounds.length; i++) {
    const round = repair.rounds[i];
    const roundBaselineGT = deps.evaluateAgainstGroundTruth(round.baseline, truth, catalog);
    const roundBaselineMetrics = metricsOfReport(roundBaselineGT, `${id} 第 ${i + 1} 轮基线`);
    const replayParts = deps.compareLocalParts({
      replay: { baseline: round.baseline, candidates: round.candidates }, truth, catalog, dims,
    });
    const partsById = new Map(replayParts.rows.map((r) => [r.id, r]));
    const rows = round.candidates.map((cand) => buildRow({
      arm: 'proposed', cand, partsRow: partsById.get(cand.id), truth, catalog,
      roundBaselineModel: round.baseline, roundBaselineMetrics, baselineMetrics,
      selectedId: round.selectedId, baselineAlignment, decisionRow: null,
      evaluate: deps.evaluateAgainstGroundTruth, roundNo: i + 1,
    }));
    const selectedMetrics = metricsOfReport(
      deps.evaluateAgainstGroundTruth(round.selected, truth, catalog), `${id} 第 ${i + 1} 轮选中`,
    );
    const selectedRow = round.selectedId === null ? null : rows.find((r) => r.id === round.selectedId);
    rounds.push({
      round: i + 1,
      baseline: roundBaselineMetrics,
      selectedId: round.selectedId,
      selectedMetrics,
      selected: verdictOf({
        selectedId: round.selectedId, selectedMetrics, selectedRow,
        baselineMetrics: roundBaselineMetrics,
      }),
      budget: repair.stats.stepUsage?.[i] ?? null,
      plannedBudget: repair.stats.stepBudgets?.[i] ?? null,
      rows,
    });
    for (const row of rows) allProposedRows.push(row);
  }
  const finalSelectedId = rounds.reduce((acc, r) => (r.selectedId !== null ? r.selectedId : acc), null);
  const finalGT = deps.evaluateAgainstGroundTruth(repair.selected, truth, catalog);
  const finalMetrics = metricsOfReport(finalGT, `${id} 最终模型`);
  const finalNet = finalNetOf({ model, finalModel: repair.selected, truth, catalog, dims, compareLocalParts: deps.compareLocalParts });
  // 最终净增的对外快照：保留 removedColorMatches 便于独立脚本按同一口径复核。
  const finalNetOut = {
    addedCount: finalNet.addedCount,
    removedCount: finalNet.removedCount,
    addedMatches: finalNet.addedMatches,
    removedMatches: finalNet.removedMatches,
    addedColorMatches: finalNet.addedColorMatches,
    removedColorMatches: finalNet.removedColorMatches,
    netMatches: finalNet.netMatches,
    allAddedExact: finalNet.allAddedExact === true,
    origin: Array.isArray(finalNet.origin) ? finalNet.origin : null,
  };
  // 硬性口径：最终选中者净增恒等于 finalNet 净增；全弃权时 compareLocalParts 给 0。
  const proposedSelected = verdictOf({
    selectedId: finalSelectedId, selectedMetrics: finalMetrics,
    selectedRow: { parts: finalNetOut }, baselineMetrics, netMatches: finalNetOut.netMatches,
  });
  if (proposedSelected) proposedSelected.netMatches = finalNetOut.netMatches;

  // 7) 全池 / 有效子集 / 首轮相同尝试数前缀（先截 min 再过滤）。
  const firstRoundRows = rounds[0]?.rows ?? [];
  const prefix = Math.min(oldRows.length, firstRoundRows.length);
  const oldValidSubset = oldRows.filter((r) => r.physicalValid === true);
  const proposedValidSubset = allProposedRows.filter((r) => r.physicalValid === true);
  const budget = {
    candidateLimit: MULTILAYER_LIMIT,
    oldPool: oldRows.length,
    proposedFirstRoundPool: firstRoundRows.length,
    proposedPool: allProposedRows.length,
    prefix,
  };

  return {
    id,
    ok: true,
    source: sourceOf(spec),
    diagnosis: meta,
    baseline: baselineMetrics,
    old: {
      selectedId: decision.selectedId,
      selectedMetrics: oldSelectedMetrics,
      selected: verdictOf({
        selectedId: decision.selectedId, selectedMetrics: oldSelectedMetrics,
        selectedRow: oldSelectedRow, baselineMetrics,
      }),
      rows: oldRows,
      summary: summarize(oldRows),
      equalBudget: summarize(oldRows.slice(0, prefix)),
      validSubset: summarize(oldValidSubset),
      equalBudgetValidSubset: summarize(oldRows.slice(0, prefix).filter((r) => r.physicalValid === true)),
    },
    proposed: {
      selectedId: finalSelectedId,
      selectedMetrics: finalMetrics,
      selected: proposedSelected,
      finalNet: finalNetOut,
      rounds,
      summary: summarize(allProposedRows),
      equalBudget: summarize(firstRoundRows.slice(0, prefix)),
      validSubset: summarize(proposedValidSubset),
      equalBudgetValidSubset: summarize(firstRoundRows.slice(0, prefix).filter((r) => r.physicalValid === true)),
      stats: stripHeavy(repair.stats),
    },
    budget,
    alignment: {
      baselineAlignmentChanged: false,
      finalAlignmentChanged: alignmentKeyOf(finalGT) !== baselineAlignment,
      changedRows: {
        old: oldRows.filter((r) => r.alignmentChanged === true).length,
        proposed: allProposedRows.filter((r) => r.alignmentChanged === true).length,
      },
    },
    revalidation: {
      oldValidCandidates: oldCandidates.filter((c) => c.physical?.valid === true).length,
      proposedValidCandidates: proposedValidSubset.length,
      finalOk: true,
    },
  };
}

/**
 * 跑整套离线对照。所有外部依赖都可注入（`deps`），便于在同事模块 / 真实照片尚未就位时做单元测试。
 *
 * 每样本：诊断（不含真值）→ Phase 19 生成/选择 → Phase 20 渐进修复 → 标 valid 候选与最终成品复验 →
 * （之后）读真值 → 两臂独立评分。单样本失败记为 `samples[id].ok === false` 并计入 `summary.failed`；
 * 其余样本继续。参数 / 模块级失败直抛。
 */
export async function runProgressiveRepairEval({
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
  for (const key of REQUIRED_DEPS) {
    if (typeof d[key] !== 'function') {
      const mod = REPAIR_MODULES.find((m) => m.export === key);
      const hint = mod ? `（${mod.file} 未就位或未导出 ${key}）` : '（运行依赖未注入）';
      throw new Error(`运行依赖缺少函数 ${key}${hint}`);
    }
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
  const sumField = (arm, field) => okSamples.reduce((acc, s) => acc + (Number(s?.[arm]?.summary?.[field]) || 0), 0);
  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: now(),
    elapsedMs: Date.now() - startedAt,
    command,
    models: chosen.map((s) => s.id),
    offlineLimits: [...LIMITS],
    summary: {
      samples: chosen.length,
      scored: okSamples.length,
      failed,
      candidateLimit: MULTILAYER_LIMIT,
      oldPool: okSamples.reduce((acc, s) => acc + (Number(s?.budget?.oldPool) || 0), 0),
      proposedPool: okSamples.reduce((acc, s) => acc + (Number(s?.budget?.proposedPool) || 0), 0),
      proposedFirstRoundPool: okSamples.reduce((acc, s) => acc + (Number(s?.budget?.proposedFirstRoundPool) || 0), 0),
      oldNetPositive: sumField('old', 'netPositive'),
      proposedNetPositive: sumField('proposed', 'netPositive'),
      oldSelected: okSamples.filter((s) => s.old?.selectedId !== null).map((s) => s.id),
      proposedSelected: okSamples.filter((s) => s.proposed?.selectedId !== null).map((s) => s.id),
    },
    samples,
  };
  // 落盘前最后一道防线：报告不得携带完整模型 / 网格 / 真值。
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── Markdown / stdout 渲染（纯函数，零 I/O）─────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report)) throw new Error('report 必须是 runProgressiveRepairEval 的返回');
  if (!isPlainObject(report.samples) || Object.keys(report.samples).length === 0) {
    throw new Error('报告样本为空集：没有可渲染的模型结果');
  }
}

const pointer = (id) => (id === null || id === undefined ? '（保持基线）' : `\`${escapeCell(id)}\``);

const categoryLabel = (cat) => (cat === 'shape' ? '形状（增删）' : '特殊件（variant/round）');

function summaryCells(s) {
  return `${fmt(s.total, 0)} | ${fmt(s.valid, 0)} | ${fmt(s.allAddedExact, 0)} | `
    + `${fmt(s.allAddedExactColor, 0)} | ${fmt(s.netPositive, 0)} / ${fmt(s.netZero, 0)} / ${fmt(s.netNegative, 0)} | `
    + `${fmt(s.bestNet, 0)} | ${fmt(s.netPositiveConnectionNotDecreased, 0)} | ${fmt(s.onlyDelete, 0)} | ${fmt(s.adopted, 0)}`;
}

function verdictText(v) {
  if (!v) return '—';
  const delta = METRIC_KEYS.map((k) => {
    const d = v.delta?.[k];
    return `${k} ${d === null || d === undefined ? '—' : (d >= 0 ? '+' : '') + fmt(d)}`;
  }).join('，');
  const gains = v.improved?.length ? `提升：${v.improved.join('/')}` : '无指标提升';
  const drops = v.degraded?.length ? `退化：${v.degraded.join('/')}` : '无指标退化';
  return `${v.keptBaseline ? '保持基线；' : ''}${gains}；${drops}；净增 ${v.netMatches === null ? '—' : v.netMatches}（Δ ${delta}）`;
}

/** 中文 Markdown 汇总。 */
export function formatProgressiveMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const lines = [];
  lines.push(`# Phase 20-E 离线渐进修复 vs Phase 19 默认多层级生成（${report.models.map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  const failed = report.summary?.failed ?? samples.filter((s) => s.ok !== true).map((s) => s.id);
  lines.push(`- 评分成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push(`- 候选生成上限：${report.summary?.candidateLimit ?? MULTILAYER_LIMIT}（Phase 19 生成 / Phase 20 每轮尝试；含物理无效；与「实际采纳」分开）`);
  lines.push('');
  lines.push('> 口径：两臂同一无 BOM、无提示、partAccurate 基线 / 机位 / 目录。基线与候选先冻结，之后才读取参考并独立评分；');
  lines.push('> Phase 20 每轮候选的净增 / 四指标相对**当轮基线**，最终模型对初始单独给出。无提升 / 负净增 / 纯删除是正常输出。');
  lines.push('');

  lines.push('## 逐样本：基线与被选者');
  lines.push('');
  lines.push('| 样本 | 源 | 基线 Part-only | old 选中 | old Part-only | proposed 最终 | proposed Part-only | 全局姿态是否改变（最终） |');
  lines.push('|---|---|---:|---|---:|---|---:|---|');
  for (const s of samples) {
    const nature = s.source?.nature === 'real-photos' ? '真实照片 / 重建参考' : '合成控制';
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | ${nature} | — | — | — | — | — | — |`);
      continue;
    }
    lines.push(`| \`${escapeCell(s.id)}\` | ${nature} | ${fmt(s.baseline?.partOnly)} | ${pointer(s.old?.selectedId)} | `
      + `${fmt(s.old?.selectedMetrics?.partOnly)} | ${pointer(s.proposed?.selectedId)} | ${fmt(s.proposed?.selectedMetrics?.partOnly)} | `
      + `${s.alignment?.finalAlignmentChanged ? '是' : '否'} |`);
  }
  lines.push('');

  lines.push('## 两臂全池 / 有效子集 / 首轮相同尝试数前缀');
  lines.push('');
  lines.push('| 样本 | 臂 | 范围 | 分母 | 候选 | 物理有效 | allAddedExact | allAddedExact+颜色 | 净增 正/零/负 | 最优净增 | 净增>0且连接不降 | 只删除 | 实际采纳 |');
  lines.push('|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`| \`${escapeCell(s.id)}\` | — | 失败 | — | — | — | — | — | — | — | — | — | — |`); continue; }
    const b = s.budget || {};
    const rowsSpec = [
      ['old（Phase19）', '全池', b.oldPool, s.old.summary],
      ['old（Phase19）', '有效子集', s.old.summary.valid, s.old.validSubset],
      ['old（Phase19）', `等预算前缀 min=${b.prefix}`, b.prefix, s.old.equalBudget],
      ['old（Phase19）', '等预算有效子集', s.old.equalBudgetValidSubset.total, s.old.equalBudgetValidSubset],
      ['proposed（Phase20）', '全池（逐轮）', b.proposedPool, s.proposed.summary],
      ['proposed（Phase20）', '有效子集（逐轮）', s.proposed.summary.valid, s.proposed.validSubset],
      ['proposed（Phase20）', `首轮等预算前缀 min=${b.prefix}`, Math.min(b.prefix, b.proposedFirstRoundPool), s.proposed.equalBudget],
      ['proposed（Phase20）', '首轮等预算有效子集', s.proposed.equalBudgetValidSubset.total, s.proposed.equalBudgetValidSubset],
    ];
    for (const [arm, scope, den, sm] of rowsSpec) {
      lines.push(`| \`${escapeCell(s.id)}\` | ${arm} | ${scope} | ${fmt(den, 0)} | ${summaryCells(sm)} |`);
    }
  }
  lines.push('');
  lines.push('- 等预算前缀先按相同尝试数 `min(old 池, Phase20 首轮池)` 截取，**再**各自过滤物理可行；两套分母不混算。');
  lines.push('- 净增 = `compareLocalParts` 的精确净增（命中新增 − 命中移除）；Phase 20 每条相对当轮基线。');
  lines.push('- 只删除：`addedCount===0 && removedCount>0`；纯删除不计 `allAddedExact`。');
  lines.push('- **本节是探索统计**（含物理无效）；算法真正采纳见下方「实际收益」。');
  lines.push('');

  lines.push('## 形状 vs 特殊件的贡献（全池计数）');
  lines.push('');
  lines.push('| 样本 | 类别 | 候选 | 物理有效 | 净增>0 | 实际采纳 | 净增合计 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|');
  for (const s of samples) {
    if (s.ok !== true) continue;
    for (const cat of ['shape', 'variant']) {
      const c = s.proposed.summary[cat] || {};
      lines.push(`| \`${escapeCell(s.id)}\` | ${categoryLabel(cat)} | ${fmt(c.total, 0)} | ${fmt(c.valid, 0)} | `
        + `${fmt(c.netPositive, 0)} | ${fmt(c.adopted, 0)} | ${fmt(c.netSum, 0)} |`);
    }
  }
  lines.push('');
  lines.push('- 特殊件（variant / round）**恒不自动采纳**（即使照片证据支持也不采纳，需人工确认），仅作检索机会。');
  lines.push('- 分组口径：shape 仅 grow/trim/add/remove，variant 仅 variant/round；旧 Phase19 `multilayer` 不进入任何一组，全池与有效统计仍按全部行计。');
  lines.push('- 证据拒因只计物理有效且未被照片支持的候选；physics-invalid-not-scored 归为物理失败，不计入证据拒绝。');
  lines.push('');

  lines.push('## 算法实际采纳者的收益 / 退化与真实尝试分母');
  lines.push('');
  lines.push('| 样本 | 臂 | 选中 | Part-only | Part+Color | 连接 | 位姿 | 收益/退化 |');
  lines.push('|---|---|---|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) continue;
    lines.push(`| \`${escapeCell(s.id)}\` | old（Phase19） | ${pointer(s.old?.selectedId)} | ${fmt(s.old?.selectedMetrics?.partOnly)} | `
      + `${fmt(s.old?.selectedMetrics?.partColor)} | ${fmt(s.old?.selectedMetrics?.connection)} | ${fmt(s.old?.selectedMetrics?.position)} | `
      + `${escapeCell(verdictText(s.old?.selected))} |`);
    lines.push(`| \`${escapeCell(s.id)}\` | proposed（Phase20） | ${pointer(s.proposed?.selectedId)} | ${fmt(s.proposed?.selectedMetrics?.partOnly)} | `
      + `${fmt(s.proposed?.selectedMetrics?.partColor)} | ${fmt(s.proposed?.selectedMetrics?.connection)} | ${fmt(s.proposed?.selectedMetrics?.position)} | `
      + `${escapeCell(verdictText(s.proposed?.selected))} |`);
  }
  lines.push('');
  lines.push('## 逐样本收益 / 退化 / 证据拒因 / 真实尝试分母');
  lines.push('');
  lines.push('| 样本 | 收益指标（proposed 最终） | 退化指标（proposed 最终） | 最终净增 | 全局姿态改变 | 真实尝试（proposed） | 证据拒因（top 3） |');
  lines.push('|---|---|---|---:|---|---|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | — | — | — | — | — | 失败：${escapeCell(String(s.error).slice(0, 40))} |`);
      continue;
    }
    const sel = s.proposed?.selected || {};
    const gains = sel.improved?.length ? sel.improved.join('/') : '无';
    const drops = sel.degraded?.length ? sel.degraded.join('/') : '无';
    const st = s.proposed.stats || {};
    const rej = Object.entries(s.proposed.summary.evidenceRejected || {})
      .sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k, n]) => `${escapeCell(k)}:${n}`).join('；') || '（无）';
    lines.push(`| \`${escapeCell(s.id)}\` | ${escapeCell(gains)} | ${escapeCell(drops)} | ${fmt(s.proposed.finalNet?.netMatches, 0)} | `
      + `${s.alignment?.finalAlignmentChanged ? '是' : '否'} | ${fmt(st.attempted, 0)} / ${fmt(st.limit, 0)} | ${rej} |`);
  }
  lines.push('');
  lines.push('| 样本 | old 尝试（池） | proposed 真实尝试 | 其中物理有效 | proposed 采纳轮次 | 最终模型精确净增（对初始） | allAddedExact |');
  lines.push('|---|---:|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`| \`${escapeCell(s.id)}\` | — | — | — | — | — | — |`); continue; }
    const st = s.proposed.stats || {};
    const fn = s.proposed.finalNet || {};
    lines.push(`| \`${escapeCell(s.id)}\` | ${fmt(s.budget.oldPool, 0)} | ${fmt(st.attempted, 0)} / ${fmt(st.limit, 0)} | `
      + `${fmt(st.valid, 0)} | ${fmt(st.accepted, 0)} | ${fmt(fn.netMatches, 0)}（+${fmt(fn.addedMatches, 0)} / −${fmt(fn.removedMatches, 0)}） | `
      + `${fn.allAddedExact ? '是' : '否'} |`);
  }
  lines.push('');
  lines.push('- 「真实尝试」= 真正跑完物理复验的候选数（含物理无效），不是上限。最终模型净增相对**初始基线**。');
  lines.push('');

  lines.push('## Phase 20 逐轮：预算 / 证据 / 选中（多步不同基线）');
  lines.push('');
  for (const s of samples) {
    if (s.ok !== true) continue;
    lines.push(`### \`${s.id}\``);
    lines.push('');
    const rounds = s.proposed.rounds || [];
    if (!rounds.length) { lines.push('- 无任何轮次（基线不可用或预算不足，已在 JSON stats.disclosure 披露）。'); lines.push(''); continue; }
    lines.push('| 轮 | 当轮基线 Part-only | 候选 | 物理有效 | 选中 | 预算(allocated/used) | 净增(选中) | 证据拒因 |');
    lines.push('|---|---:|---:|---:|---|---|---:|---|');
    for (const r of rounds) {
      const b = r.budget || {};
      const rej = Object.entries(r.rows.reduce((acc, row) => {
        // 与 JSON summary.evidenceRejected 同口径：只计物理有效且未支持；物理失败不算证据拒绝。
        if (row.physicalValid === true && row.evidence && row.evidence.supported !== true) {
          const key = String(row.evidence.reason || 'unsupported').split(/[（：:]/)[0] || 'unsupported';
          acc[key] = (acc[key] ?? 0) + 1;
        }
        return acc;
      }, {})).map(([k, n]) => `${escapeCell(k)}:${n}`).join('；') || '—';
      const selNet = r.selected?.netMatches;
      lines.push(`| ${r.round} | ${fmt(r.baseline?.partOnly)} | ${fmt(r.rows.length, 0)} | ${fmt(r.rows.filter((x) => x.physicalValid).length, 0)} | `
        + `${pointer(r.selectedId)} | ${fmt(b.allocated, 0)} / ${fmt(b.used, 0)} | ${selNet === null || selNet === undefined ? '—' : fmt(selNet, 0)} | ${rej} |`);
    }
    lines.push('');
    const partial = rounds.slice(0, 40);
    lines.push('| 轮 | 候选 | kind | 物理有效 | 证据 | allAddedExact | 净增 | Part-only | 连接 |');
    lines.push('|---|---|---|---|---|---:|---:|---:|---:|');
    for (const r of rounds) {
      for (const row of r.rows.slice(0, 40)) {
        const ev = row.evidence ? `${row.evidence.supported ? '支持' : '拒绝'}/${fmt(row.evidence.score)}` : '—';
        lines.push(`| ${r.round} | \`${escapeCell(row.id)}\` | ${escapeCell(row.kind ?? '—')} | ${row.physicalValid ? '是' : '否'} | ${escapeCell(ev)} | `
          + `${row.allAddedExact ? '是' : '否'} | ${fmt(row.parts?.netMatches, 0)} | ${fmt(row.metrics?.partOnly)} | ${fmt(row.metrics?.connection)} |`);
      }
    }
    lines.push('');
    if (rounds.some((r) => r.rows.length > 40)) {
      lines.push('> 每轮只列前 40 条候选；完整逐候选（含证据数组）见 JSON。');
      lines.push('');
    }
  }

  lines.push('## 样本与限制');
  lines.push('');
  for (const s of samples) {
    const src = s.source || {};
    if (src.nature === 'real-photos') {
      lines.push(`- \`${s.id}\`：真实照片；参考为重建模型（\`${src.truthKind ?? '—'}\`），不是独立采样的真值，评分只能作参照。`);
    } else if (src.nature === 'synthetic-photos') {
      lines.push(`- \`${s.id}\`：合成照片（真值即生成源），不能代表实拍难度。`);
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
  lines.push(`Phase 20-E 离线渐进修复 vs Phase 19 默认多层级生成：${report.models.join(' / ')}`);
  lines.push(`- 评分成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.join('、')}` : ''));
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`- ${s.id}：**失败** ${s.error}`); continue; }
    const o = s.old.summary;
    const p = s.proposed.summary;
    const st = s.proposed.stats || {};
    lines.push(`- ${s.id}：基线 Part-only ${fmt(s.baseline?.partOnly)}；`
      + `old ${o.total} 条（有效 ${o.valid}，净增 +${o.netPositive}/-${o.netNegative}；选中 ${s.old.selectedId === null ? '（保持基线）' : s.old.selectedId}）；`
      + `proposed 尝试 ${st.attempted}/${st.limit}（有效 ${st.valid}，采纳 ${st.accepted} 轮，净增 +${p.netPositive}/-${p.netNegative}；最终 ${s.proposed.selectedId === null ? '（保持基线）' : s.proposed.selectedId}）`);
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
    fs.writeFileSync(target, formatProgressiveMarkdown(report), 'utf8');
    written.push(target);
  }
  return written;
}

const commandOf = (args) => {
  const parts = ['node', 'tools/eval-progressive-repair.mjs', '--suite'];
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
      if (!args.suite) throw new Error('缺少 --suite：本工具只支持离线对照套件模式（见 --help）');
      const report = await runProgressiveRepairEval({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-progressive-repair: ${String(err?.message ?? err)}`);
    process.exitCode = 2;
  }
}
