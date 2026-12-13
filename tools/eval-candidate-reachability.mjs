#!/usr/bin/env node
/**
 * @fileoverview Phase 18-A 离线候选可达性 CLI：把生产 Phase 17-G 的「结构搜索」单步候选
 * 离线重放、独立评分，并输出中文 Markdown 汇总与可机读 JSON。
 *
 * ## 它回答什么问题
 *
 * 生产 `searchStructure` 在照片证据阶段会把「照片证据不支持」的候选拒掉；那些被拒的候选
 * **到底有没有物理可行、能不能提分**，此前只能靠人肉翻日志。本工具把这条链离线跑一遍：
 *
 *   1. 用与 `tools/refresh-part-f1-suite.mjs` 的 `SUITE_MODELS` **相同尺寸、相同真实照片**、
 *      `partAccurate: true`、无 BOM、无提示（不传 observations / 不传 structureSearch）跑
 *      `diagnosePhotoOnly`，取 `diag.visualHull.model + grid` 作为**原始基线**；
 *   2. 交给 `./candidate-replay.mjs`（`replayCandidates`）把生产 `searchStructure`
 *      的候选重放成完整模型；
 *   3. **重放完成之后**才读取真值，交给 `./candidate-metrics.mjs`（`scoreReplay`）做独立评分。
 *
 * ## 两条诚实性铁律
 *
 * · **诊断阶段绝不使用真值**：第 1 步只读照片与用户声明的绝对尺寸 `dims`；真值路径只在
 *   重放完成后由 `readTruth` 读取。顺序写死在 `runReachabilitySuite` 的循环里，测试用
 *   call-log 钉住。
 * · **缺输入或降级必须失败**：`visualHull` 未启用、被降级、缺 `model` / `grid`，或重放/评分
 *   回包不符合接口，一律记为样本失败并让 CLI 退出码非 0；**绝不**把缺失或降级基线当有效输入
 *   静默评分。结果「无增益」则相反，是正常输出，不改变退出码。
 *
 * ## 模块边界
 *
 * 候选重放与评分拆成 `candidate-replay.mjs` / `candidate-metrics.mjs` 两个模块，本 CLI 只在
 * **函数内**动态 `import` 它们，因此参数解析、格式化与报告落盘可以独立测试。
 * 本工具不重复验证两个模块的内部口径，只校验其回包形状（见 `validateReplay` / `validateScore`）。
 *
 * ## 用法
 *
 *   node tools/eval-candidate-reachability.mjs --suite \
 *     --json out/phase18a/report.json --md out/phase18a/report.md
 *
 *   node tools/eval-candidate-reachability.mjs --suite --models lantern,mecha --json out/phase18a/report.json
 *   node tools/eval-candidate-reachability.mjs --help
 *
 * 只写 `--json` / `--md` 指定的文件（必要时创建其父目录），不碰其它文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { applyMinifigCavityCalibration } from '../src/core/minifig-native-interfaces.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const REPORT_SCHEMA = 'brickkit-phase18-candidate-reachability/1';

/**
 * 只做三个样本。路径与尺寸逐项对齐 `tools/refresh-part-f1-suite.mjs` 的 `SUITE_MODELS`
 * （`--part-accurate` 端到端使用的那组绝对尺寸），数据口径见
 * `out/phase17g-verify-My7njd/comparison-final.json` —— 但本工具运行时**不依赖**任何 out 历史记录。
 */
export const SUITE_MODELS = Object.freeze([
  Object.freeze({
    id: 'lantern',
    photos: 'examples/lantern.photos.gt.json',
    dir: 'examples/lantern-photos-gt',
    dims: Object.freeze({ xStuds: 10, zStuds: 10, yPlates: 36 }),
    truth: 'examples/lantern.reconstructed.v10.brick.json',
    // 灯笼是真实照片，但参考是 v10 重建模型：它不是独立采样的真值，评分只能作参照。
    nature: 'real-photos',
    truthKind: 'reconstructed-reference',
    note: '真实照片；参考为 v10 重建模型（不是独立采样的真值），仅作离线评分参照。',
  }),
  Object.freeze({
    id: 'cottage',
    photos: 'bench/fixtures/cottage.bench.photos.json',
    dir: 'bench/fixtures/cottage-photos',
    dims: Object.freeze({ xStuds: 8, zStuds: 8, yPlates: 29 }),
    truth: 'examples/cottage.brick.json',
    // 合成照片：由真值模型无头渲染的控制图，真值即生成源。
    nature: 'synthetic-photos',
    truthKind: 'declared-truth',
    note: '合成照片（由真值模型无头渲染的控制图）；真值即生成源，评分口径为合成控制。',
  }),
  Object.freeze({
    id: 'mecha',
    photos: 'bench/fixtures/mecha.bench.photos.json',
    dir: 'bench/fixtures/mecha-photos',
    dims: Object.freeze({ xStuds: 12, zStuds: 6, yPlates: 29 }),
    truth: 'examples/mecha.brick.json',
    nature: 'synthetic-photos',
    truthKind: 'declared-truth',
    note: '合成照片（由真值模型无头渲染的控制图）；真值即生成源，评分口径为合成控制。',
  }),
]);

/** 四个评分指标。名称与 `tools/eval-gt.mjs` 的对外口径一致。 */
export const METRIC_KEYS = Object.freeze(['partOnly', 'partColor', 'connection', 'position']);

/** Markdown 逐候选表的上限：完整逐候选明细在 JSON，Markdown 只列贡献最大的若干条。 */
export const MD_CANDIDATE_LIMIT = 30;

/**
 * 离线口径声明（JSON 与 Markdown 同源，避免两处措辞漂移）。
 * 这里明确写下**不能声称**的事：本工具只核对「离线单步可达性」，不是精度提升的证明。
 */
export const OFFLINE_LIMITS = Object.freeze([
  '只重放生产 searchStructure 的单步候选：从无提示 Visual Hull 基线出发，最多接受一处局部改动，不做迭代或全局搜索。',
  '诊断阶段只读照片与声明的绝对尺寸，不读真值；真值在重放完成之后才读取，仅用于独立评分。',
  '离线把生产照片证据阶段过滤掉的候选也纳入物理复核与评分；bestPhysical 只代表物理可行，不代表生产会采纳。',
  'improved / validImproved / missed 全为 0 是正常输出，不代表模型精度有任何变化；本工具不声称能提升重建精度。',
]);

export const USAGE = `Phase 18-A 离线候选可达性 CLI

用法：
  node tools/eval-candidate-reachability.mjs --suite [--models <ids>] [--json <path>] [--md <path>] [--pretty]
  node tools/eval-candidate-reachability.mjs --help

参数：
  --suite            必选。跑离线套件（唯一模式）。
  --models <ids>     可选。逗号分隔的子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
                     省略 = 全部三个样本；显式空集（如 --models ""）会报错。
  --json <path>      可选。写机读报告（含逐候选明细，不含完整模型或网格）。
  --md <path>        可选。写中文 Markdown 汇总。
  --pretty           可选。JSON 缩进 2 空格（默认也是 2 空格；保留旗标仅为显式表达）。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功评分（无增益也是 0）
  1  跑完但有样本输入无效 / 重放或评分失败
  2  参数错误、模块缺失等运行失败

口径：
  - 诊断只用照片 + 声明尺寸（partAccurate:true，无 BOM、无提示），取 visualHull.model+grid 为原始基线。
  - 重放完成后才读真值做独立评分；诊断阶段绝不使用真值。
  - 只写 --json / --md 指定的文件，不覆盖无关文件。
`;

// ── 通用小工具 ───────────────────────────────────────────────────────────────

const round4 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 10000) / 10000 : null);
const fmt = (v, digits = 4) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? '—'
  : Number(v).toFixed(digits));
const escapeCell = (v) => String(v).replace(/\|/g, '\\|');

function resolvePath(p, rootDir = ROOT) {
  return path.isAbsolute(p) ? p : path.resolve(rootDir, p);
}

/** 读 JSON（缺失即抛，绝不静默当成空对象——那会让报表凭空「全零」）。 */
export function readJSON(rel, rootDir = ROOT) {
  return JSON.parse(fs.readFileSync(resolvePath(rel, rootDir), 'utf8'));
}

/**
 * 仓库默认合并目录：与 `tools/refresh-part-f1-suite.mjs` 的 `loadSuiteCatalog` 同口径
 * （`parts-ldraw.json` 覆盖 `parts.json`，再套 minifig 内腔校正）。
 */
export function loadSuiteCatalog(rootDir = ROOT) {
  const cat = {
    parts: mergeCatalogParts(
      readJSON('catalog/parts-ldraw.json', rootDir).parts,
      readJSON('catalog/parts.json', rootDir).parts,
    ),
    colors: readJSON('catalog/colors.json', rootDir).colors,
  };
  applyMinifigCavityCalibration(cat);
  return cat;
}

// ── 参数解析（纯函数，零 I/O）────────────────────────────────────────────────

/**
 * @param {string[]} argv 不含 node / 脚本路径的参数表
 * @returns {{help:boolean, suite:boolean, models:string[]|null, json:string|null, md:string|null, pretty:boolean}}
 */
export function parseCliArgs(argv = []) {
  const args = { help: false, suite: false, models: null, json: null, md: null, pretty: false };
  const list = Array.isArray(argv) ? argv.map(String) : [];
  if (list.includes('--help') || list.includes('-h')) return { ...args, help: true };

  const flags = new Set(['--suite', '--models', '--json', '--md', '--pretty']);
  const needsValue = new Set(['--models', '--json', '--md']);
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (!flags.has(a)) throw new Error(`未知参数 ${JSON.stringify(a)}；可用：${[...flags].join(' ')}`);
    if (needsValue.has(a)) {
      const v = list[i + 1];
      // `--json` 后面漏写路径却静默读到 undefined，会让报表**不落盘**而命令仍 exit 0——比报错危险。
      if (v === undefined || v.startsWith('--')) {
        throw new Error(`参数 ${a} 缺少实参（下一个是 ${JSON.stringify(v ?? null)}）`);
      }
      // `--models ""` 是「显式空集」，与漏写实参区分开（前者报空集，后者报缺实参）。
      if (a !== '--models' && v === '') {
        throw new Error(`参数 ${a} 缺少实参（下一个是 ""）`);
      }
      i++;
      if (a === '--models') {
        const ids = v.split(',').map((s) => s.trim()).filter(Boolean);
        if (!ids.length) throw new Error('--models 为空集：至少给一个已知模型 id（或省略 --models 跑全部）');
        args.models = ids;
      } else if (a === '--json') args.json = v;
      else if (a === '--md') args.md = v;
      continue;
    }
    if (a === '--suite') args.suite = true;
    else if (a === '--pretty') args.pretty = true;
  }
  return args;
}

/** `--models` 过滤：未知 id / 显式空集一律抛（拼错名字不能静默退化成「跑了别的模型」）。 */
export function selectSpecs(ids = null) {
  if (ids === null || ids === undefined) return [...SUITE_MODELS];
  if (!Array.isArray(ids) || ids.length === 0) throw new Error('样本集合为空集：--models 至少给一个已知模型 id');
  const byId = new Map(SUITE_MODELS.map((m) => [m.id, m]));
  const unknown = ids.filter((id) => !byId.has(id));
  if (unknown.length) {
    throw new Error(`未知模型 ${unknown.join(', ')}；可用：${SUITE_MODELS.map((m) => m.id).join(', ')}`);
  }
  // 去重但保留用户给定顺序，保证报告行顺序可预期。
  return [...new Set(ids)].map((id) => byId.get(id));
}

// ── 回包校验（只校验形状，不重写他人实现）────────────────────────────────────

function isModelLike(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
    && Array.isArray(v.parts) && v.parts.some((p) => p && typeof p === 'object' && typeof p.part === 'string');
}

function isPartArray(v) {
  return Array.isArray(v) && v.some((p) => p && typeof p === 'object' && typeof p.part === 'string');
}

/**
 * 把一份「评分结果」里的完整模型 / 网格 / 真值剔除，只留可序列化摘要。
 * 报告要求：JSON 含逐候选明细，但**不得**含完整模型或网格。
 */
export function stripHeavy(value) {
  if (Array.isArray(value)) return value.map((v) => (isModelLike(v) ? null : stripHeavy(v)));
  if (!value || typeof value !== 'object') return value;
  if (isModelLike(value)) return null;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    // 只剔除**对象形态**的 model/grid/truth；`source.truth` 是路径字符串，属于允许的元数据。
    if ((k === 'model' || k === 'grid' || k === 'truth') && v && typeof v === 'object') continue;
    if (k === 'parts' && isPartArray(v)) continue;
    out[k] = stripHeavy(v);
  }
  return out;
}

/** 渲染前最后一道防线：报告里出现完整模型 / 网格 / 真值就直接失败，绝不悄悄写出去。 */
export function assertNoHeavy(value, label = 'report') {
  const walk = (v, at) => {
    if (Array.isArray(v)) { v.forEach((x, i) => walk(x, `${at}[${i}]`)); return; }
    if (!v || typeof v !== 'object') return;
    if (isModelLike(v)) throw new Error(`${label} 含完整模型：${at}（JSON/Markdown 不得包含模型）`);
    for (const [k, val] of Object.entries(v)) {
      if ((k === 'model' || k === 'grid' || k === 'truth') && val && typeof val === 'object') {
        throw new Error(`${label} 含被禁止的字段 ${at}.${k}（不得包含完整模型/网格/真值）`);
      }
      if (k === 'parts' && isPartArray(val)) throw new Error(`${label} 含完整零件数组：${at}.${k}`);
      walk(val, `${at}.${k}`);
    }
  };
  walk(value, '$');
  return value;
}

/**
 * 校验并摘要 `diag.visualHull`。**拒绝缺失或降级**：未启用 / degraded / 缺 model 或 grid
 * 都不是「可评分的基线」，必须显式失败。
 */
export function validateVisualHull(vh, id = 'sample') {
  const bad = (msg) => { throw new Error(`样本 ${id} 的 Visual Hull 无效：${msg}（拒绝缺失或降级输入）`); };
  if (!vh || typeof vh !== 'object') bad('诊断没有返回 visualHull');
  if (vh.enabled !== true) bad(`未启用（reason=${vh.reason ?? 'unknown'}）`);
  if (vh.degraded === true) bad(`已降级（reason=${vh.reason ?? 'unknown'}）`);
  if (!vh.model || !Array.isArray(vh.model.parts) || vh.model.parts.length === 0) bad('缺少 model.parts');
  const grid = vh.grid;
  const gridOk = grid && typeof grid === 'object'
    && typeof grid.get === 'function' && typeof grid.idx === 'function' && typeof grid.inBounds === 'function'
    && ['xStuds', 'yPlates', 'zStuds'].every((k) => Number.isSafeInteger(grid[k]) && grid[k] > 0);
  if (!gridOk) bad('缺少可雕网格 grid（get/idx/inBounds 与三轴尺寸）');
  return {
    enabled: true,
    degraded: false,
    strategyUsed: vh.strategyUsed ?? null,
    reason: vh.reason ?? null,
    voxelCount: Number.isFinite(vh.voxelCount) ? vh.voxelCount
      : (Number.isFinite(vh.count) ? vh.count : null),
    parts: vh.model.parts.length,
    dimsSource: vh.dimsSource ?? null,
    // 只记网格三轴，绝不把 grid 本体写进报告。
    gridDims: { xStuds: grid.xStuds, yPlates: grid.yPlates, zStuds: grid.zStuds },
  };
}

/** 校验 `replayCandidates` 的回包形状（接口见任务说明）。 */
export function validateReplay(replay, id = 'sample') {
  const bad = (msg) => { throw new Error(`样本 ${id} 的候选重放无效：${msg}`); };
  if (!replay || typeof replay !== 'object') bad('replay 不是对象');
  const { baseline, selected, search, candidates } = replay;
  if (!baseline || !Array.isArray(baseline.parts) || baseline.parts.length === 0) bad('baseline 不是完整模型');
  if (!selected || !Array.isArray(selected.parts) || selected.parts.length === 0) bad('selected 不是完整模型');
  if (!search || typeof search !== 'object') bad('search 缺失');
  for (const k of ['attempted', 'examined']) {
    if (!Number.isSafeInteger(search[k]) || search[k] < 0) bad(`search.${k} 必须是非负整数`);
  }
  if (search.accepted !== 0 && search.accepted !== 1) bad('search.accepted 只能是 0 或 1');
  if (!search.rejected || typeof search.rejected !== 'object' || Array.isArray(search.rejected)) {
    bad('search.rejected 必须是按原因计数的对象');
  }
  if (!Array.isArray(search.regions)) bad('search.regions 必须是数组');
  if (!Array.isArray(candidates)) bad('candidates 必须是数组');
  const seen = new Set();
  candidates.forEach((c, i) => {
    if (!c || typeof c.id !== 'string' || !c.id) bad(`candidates[${i}].id 必须是非空字符串`);
    if (seen.has(c.id)) bad(`候选 id 重复：${c.id}`);
    seen.add(c.id);
    if (!c.model || !Array.isArray(c.model.parts) || c.model.parts.length === 0) {
      bad(`candidates[${i}]（${c.id}）缺少完整候选模型；离线评分必须能独立评估每个候选`);
    }
    if (!Array.isArray(c.removedIds) || !Array.isArray(c.addedIds)) bad(`candidates[${i}]（${c.id}）缺少 removedIds/addedIds`);
    if (!c.evidence || typeof c.evidence.supported !== 'boolean') bad(`candidates[${i}]（${c.id}）.evidence.supported 必须是布尔值`);
    if (!c.physical || typeof c.physical.valid !== 'boolean') bad(`candidates[${i}]（${c.id}）.physical.valid 必须是布尔值`);
  });
  return { count: candidates.length, search };
}

/** 校验 `scoreReplay` 的回包形状（接口见任务说明）。 */
export function validateScore(score, id = 'sample') {
  const bad = (msg) => { throw new Error(`样本 ${id} 的评分结果无效：${msg}`); };
  const metricsOk = (m) => Boolean(m) && typeof m === 'object'
    && METRIC_KEYS.every((k) => typeof m[k] === 'number' && Number.isFinite(m[k]));
  if (!score || typeof score !== 'object') bad('score 不是对象');
  if (!metricsOk(score.baseline)) bad(`baseline 缺少完整指标（${METRIC_KEYS.join('/')}）`);
  if (!metricsOk(score.selected)) bad(`selected 缺少完整指标（${METRIC_KEYS.join('/')}）`);
  for (const key of ['bestCandidate', 'bestPhysical']) {
    const v = score[key];
    if (v === null || v === undefined) continue;
    if (typeof v !== 'object' || typeof v.id !== 'string' || !v.id) bad(`${key} 必须是 null 或 {id,metrics}`);
    if (!v.metrics || typeof v.metrics.partOnly !== 'number' || !Number.isFinite(v.metrics.partOnly)) {
      bad(`${key}.metrics.partOnly 必须是数值`);
    }
  }
  const c = score.counts;
  if (!c || typeof c !== 'object') bad('counts 缺失');
  for (const k of ['total', 'supported', 'valid', 'improved', 'validImproved', 'missed']) {
    if (!Number.isSafeInteger(c[k]) || c[k] < 0) bad(`counts.${k} 必须是非负整数`);
  }
  if (!score.rejections || typeof score.rejections !== 'object' || Array.isArray(score.rejections)) {
    bad('rejections 必须是按原因计数的对象');
  }
  if (!Array.isArray(score.candidates)) bad('candidates 必须是数组');
  return score;
}

/** 件签名（与 refresh-part-f1-suite 同口径）：判「重放有没有偷偷改掉输入基线」。 */
export function partSignature(model) {
  return JSON.stringify((Array.isArray(model?.parts) ? model.parts : [])
    .map((p) => [p.part, p.color, (p.at || [0, 0, 0]).join(','), p.rot || 0, p.up || '+y', p.snot || 0])
    .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : 1)));
}

/**
 * 重放必须把输入模型原样作为 baseline 返回：否则它要么改坏了输入，要么评错了基线，
 * 两种都会让后面的评分失真，所以直接失败而不是只标注。
 */
export function assertBaselineUnchanged(model, replayBaseline, id = 'sample') {
  if (partSignature(model) !== partSignature(replayBaseline)) {
    throw new Error(`样本 ${id} 的候选重放改变了输入基线（baseline 与诊断产物不一致，违反「输入不被修改」）`);
  }
}

// ── 动态加载候选模块 ─────────────────────────────────────────────────────────

/**
 * 在**函数内**动态加载候选模块，使参数/格式化/报告落盘不依赖它们在启动时就位。
 * 只把「文件不存在」归为缺模块；文件存在但 import 里出错（语法错误、内部依赖缺失）原样抛出，
 * 不伪装成「没实现」。
 */
export async function loadCandidateModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const names = ['candidate-replay.mjs', 'candidate-metrics.mjs'];
  const results = [];
  for (const name of names) {
    const target = path.join(dir, name);
    if (!fs.existsSync(target)) { results.push({ name, missing: true }); continue; }
    results.push({ name, mod: await import(pathToFileURL(target).href) });
  }
  const missing = results.filter((r) => r.missing).map((r) => r.name);
  if (missing.length) {
    const err = new Error(`缺少候选模块 ${missing.join('、')}（目录 ${dir}）；` +
      '离线候选可达性需要 candidate-replay.mjs 与 candidate-metrics.mjs 同时就位');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  const [replayMod, metricsMod] = results.map((r) => r.mod);
  if (typeof replayMod.replayCandidates !== 'function') {
    throw new Error('candidate-replay.mjs 没有导出函数 replayCandidates');
  }
  if (typeof metricsMod.scoreReplay !== 'function') {
    throw new Error('candidate-metrics.mjs 没有导出函数 scoreReplay');
  }
  return { replayCandidates: replayMod.replayCandidates, scoreReplay: metricsMod.scoreReplay };
}

/**
 * 真实诊断：与 `tools/refresh-part-f1-suite.mjs` 的调用同口径（partAccurate:true、无 BOM、无提示）。
 * 注意：**不传 structureSearch**，这样 `visualHull.model` 就是结构搜索之前的原始基线。
 */
export async function diagnoseSample({ spec, catalog, readFile = readJSON } = {}) {
  const photoSet = readFile(spec.photos);
  const result = await diagnosePhotoOnly({
    catalog,
    photoSet,
    photoDir: resolvePath(spec.dir),
    baseWidth: 8,
    baseDepth: 8,
    baseHeight: 15,
    dims: spec.dims,
    diagnose: { bands: 5, noRender: true, partAccurate: true, dims: spec.dims },
  });
  return { visualHull: result?.diag?.visualHull ?? null };
}

async function defaultDeps() {
  const { replayCandidates, scoreReplay } = await loadCandidateModules();
  return {
    diagnoseSample,
    replayCandidates,
    scoreReplay,
    readTruth: (spec) => readJSON(spec.truth),
  };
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

function metricsDelta(selected, baseline) {
  if (!selected || !baseline) return null;
  const out = {};
  let any = false;
  for (const k of METRIC_KEYS) {
    const s = selected[k];
    const b = baseline[k];
    if (typeof s === 'number' && Number.isFinite(s) && typeof b === 'number' && Number.isFinite(b)) {
      out[k] = round4(s - b);
      any = true;
    } else out[k] = null;
  }
  return any ? out : null;
}

function buildSample({ spec, meta, replay, score }) {
  const raw = { ...score };
  delete raw.candidates;
  const safe = stripHeavy(raw);
  const c = safe.counts || {};
  const sample = {
    id: spec.id,
    ok: true,
    source: sourceOf(spec),
    diagnosis: meta,
    // 原生产 search 统计（attempted/examined/accepted/rejected/regions）。
    search: stripHeavy(replay.search),
    ...safe,
    delta: metricsDelta(safe.selected, safe.baseline),
    // 漏选口径自检：missed 必须落在 validImproved 内（物理可行才可算 missed），
    // validImproved 必须落在 improved 内。布尔值直接进报告，旧口径一眼可见。
    countsConsistency: {
      missedWithinValidImproved: Number(c.missed) <= Number(c.validImproved),
      validImprovedWithinImproved: Number(c.validImproved) <= Number(c.improved),
    },
    candidates: Array.isArray(score.candidates) ? score.candidates.map((x) => stripHeavy(x)) : [],
  };
  return sample;
}

const FAILED_SAMPLE = (spec, error) => ({ id: spec.id, ok: false, source: sourceOf(spec), error });

/**
 * 跑整套离线套件。所有外部依赖都可注入（`deps`），便于在没有真实照片 / 候选模块时做单元测试。
 *
 * 每个样本：诊断（不含真值）→ 重放 → **读取真值** → 评分。单样本失败会被记录为
 * `samples[id].ok === false` 并计入 `summary.failed`，其余样本继续跑；CLI 依据 `summary.failed`
 * 决定非 0 退出码。参数 / 模块级失败则直接抛出。
 *
 * @param {object} [opts]
 * @param {string[]|null} [opts.models=null] 只要这些模型 id
 * @param {object[]|null} [opts.specs=null] 直接给样本定义（测试用，优先于 models）
 * @param {object|null} [opts.catalog=null] 复用目录
 * @param {object|null} [opts.deps=null] 注入 {diagnoseSample,replayCandidates,readTruth,scoreReplay}
 * @param {() => string} [opts.now] 生成时间（测试可固定）
 * @param {string|null} [opts.command=null] 复现命令
 * @returns {Promise<object>} 报告
 */
export async function runReachabilitySuite({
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
  for (const key of ['diagnoseSample', 'replayCandidates', 'readTruth', 'scoreReplay']) {
    if (typeof d[key] !== 'function') throw new Error(`运行依赖缺少函数 ${key}`);
  }

  const startedAt = Date.now();
  const samples = {};
  const failed = [];
  for (const spec of chosen) {
    try {
      // 1) 诊断：只读照片 + 声明尺寸，**不读真值**。
      const diagnosis = await d.diagnoseSample({ spec, catalog: cat });
      const visualHull = diagnosis?.visualHull;
      const meta = validateVisualHull(visualHull, spec.id);

      // 2) 重放：把生产 searchStructure 的候选展开成完整模型。
      const replay = d.replayCandidates({ model: visualHull.model, catalog: cat, grid: visualHull.grid });
      validateReplay(replay, spec.id);
      assertBaselineUnchanged(visualHull.model, replay.baseline, spec.id);

      // 3) 重放完成之后才读真值；4) 独立评分。
      const truth = d.readTruth(spec);
      if (!truth || !Array.isArray(truth.parts) || truth.parts.length === 0) {
        throw new Error(`样本 ${spec.id} 的真值无效：${spec.truth}（重放完成后读取的真值缺失或为空）`);
      }
      const score = d.scoreReplay({ replay, truth, catalog: cat });
      validateScore(score, spec.id);

      samples[spec.id] = buildSample({ spec, meta, replay, score });
    } catch (err) {
      failed.push(spec.id);
      samples[spec.id] = FAILED_SAMPLE(spec, String(err?.message || err));
    }
  }

  const okSamples = Object.values(samples).filter((s) => s.ok === true);
  const sum = (key) => okSamples.reduce((acc, s) => acc + (Number(s.counts?.[key]) || 0), 0);
  const totalImproved = sum('improved');
  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: now(),
    elapsedMs: Date.now() - startedAt,
    command,
    models: chosen.map((s) => s.id),
    offlineLimits: [...OFFLINE_LIMITS],
    summary: {
      samples: chosen.length,
      scored: okSamples.length,
      failed,
      totalCandidates: sum('total'),
      supported: sum('supported'),
      valid: sum('valid'),
      improved: totalImproved,
      validImproved: sum('validImproved'),
      missed: sum('missed'),
      anyGain: totalImproved > 0,
      noGain: okSamples.filter((s) => (Number(s.counts?.improved) || 0) === 0).map((s) => s.id),
    },
    samples,
  };
  // 落盘前最后一道防线：报告不得携带完整模型 / 网格 / 真值。
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── Markdown / stdout 渲染（纯函数，零 I/O）───────────────────────────────────

function assertReport(report) {
  if (!report || typeof report !== 'object') throw new Error('report 必须是 runReachabilitySuite 的返回');
  if (!report.samples || typeof report.samples !== 'object' || Object.keys(report.samples).length === 0) {
    throw new Error('报告样本为空集：没有可渲染的模型结果');
  }
}

const metricRow = (label, candidateId, metrics) => [
  escapeCell(label),
  candidateId ? `\`${escapeCell(candidateId)}\`` : '—',
  fmt(metrics?.partOnly),
  fmt(metrics?.partColor),
  fmt(metrics?.connection),
  fmt(metrics?.position),
];

function candidateEvidenceLabel(c) {
  const evidence = c?.evidence?.supported === true ? '支持' : '拒绝';
  const physical = c?.physical?.valid === true ? '可行' : '不可行';
  return `${evidence}/${physical}`;
}

/**
 * 中文 Markdown 汇总：逐模型四种结果（基线 / 生产选择 / 离线最优候选 / 离线最优物理可行）、
 * 主要计数、证据拒因、逐候选明细，并明确写出离线单步上限与真实选择差异。
 */
export function formatReachabilityMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const lines = [];
  lines.push(`# Phase 18-A 离线候选可达性汇总（${report.models.map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  lines.push(`- 样本：${report.models.map((m) => `\`${m}\``).join(' / ')}`);
  const failed = report.summary?.failed ?? samples.filter((s) => s.ok !== true).map((s) => s.id);
  lines.push(`- 评分成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push('');
  lines.push('> 口径：本工具只做**离线单步可达性核对**。诊断阶段只用照片与声明的绝对尺寸，不读真值；');
  lines.push('> 重放完成之后才读取真值做独立评分。离线会把生产照片证据阶段过滤掉的候选也纳入物理复核，');
  lines.push('> 因此 `bestPhysical` 只代表物理可行，**不代表生产会采纳**。结果没有增益是正常输出，');
  lines.push('> 本工具不声称能提升重建精度。');
  lines.push('');

  lines.push('## 逐模型四种结果');
  lines.push('');
  lines.push('| 模型 | 结果 | 候选 | Part-only | Part+Color | Connection | Position |');
  lines.push('|---|---|---:|---:|---:|---:|---:|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | **失败** | — | — | — | — | — |`);
      continue;
    }
    const model = `\`${escapeCell(s.id)}\``;
    lines.push(`| ${model} | ${metricRow('基线（Visual Hull）', null, s.baseline).join(' | ')} |`);
    lines.push(`| ${model} | ${metricRow('生产单步选择', null, s.selected).join(' | ')} |`);
    lines.push(`| ${model} | ${metricRow('离线最优候选', s.bestCandidate?.id ?? null, s.bestCandidate?.metrics).join(' | ')} |`);
    lines.push(`| ${model} | ${metricRow('离线最优物理可行', s.bestPhysical?.id ?? null, s.bestPhysical?.metrics).join(' | ')} |`);
  }
  lines.push('');

  lines.push('## 主要计数与证据拒因');
  lines.push('');
  lines.push('| 模型 | total | supported | valid | improved | validImproved | missed | 连接提升（物理可行） | 双指标同升 | 证据拒因 |');
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | — | — | — | — | — | — | — | — | — |`);
      continue;
    }
    const c = s.counts || {};
    const rejections = s.rejections && Object.keys(s.rejections).length
      ? `\`${escapeCell(JSON.stringify(s.rejections))}\``
      : '（无）';
    lines.push(`| \`${escapeCell(s.id)}\` | ${fmt(c.total, 0)} | ${fmt(c.supported, 0)} | ${fmt(c.valid, 0)} | `
      + `${fmt(c.improved, 0)} | ${fmt(c.validImproved, 0)} | ${fmt(c.missed, 0)} | `
      + `${fmt(s.connectionImprovedValid, 0)} | ${fmt(s.bothMetricsImprovedValid, 0)} | ${rejections} |`);
  }
  lines.push('');
  const noGain = report.summary?.noGain ?? [];
  if (noGain.length) {
    lines.push(`- **无增益（正常输出）**：${noGain.map((x) => `\`${escapeCell(x)}\``).join(' / ')}（improved=0，不代表任何精度变化）。`);
  }
  lines.push('- `improved`：Part-only F1 **严格高于**基线的候选数。');
  lines.push('- `validImproved`：在 `improved` 之上，物理可行（`physical.valid`）的候选数。');
  lines.push('- `missed`：在 `validImproved` 之上、且被照片证据拒绝（`evidence.supported === false`）的候选数；'
    + '**物理不可行的候选不计入 missed**（口径：`validImproved && !supported`）。');
  lines.push('- `连接提升（物理可行）`：`connectionImprovedValid`，连接 F1 提升且物理可行的候选数；'
    + '`双指标同升`：`bothMetricsImprovedValid`，Part-only 与连接 F1 同升且物理可行的候选数。');
  lines.push('');

  const consistencyRows = samples.filter((s) => s.ok === true);
  if (consistencyRows.length) {
    lines.push('| 模型 | missed ⊆ validImproved | validImproved ⊆ improved | 漏选口径 |');
    lines.push('|---|---|---|---|');
    for (const s of consistencyRows) {
      const cc = s.countsConsistency || {};
      const missedOk = cc.missedWithinValidImproved === true;
      const validOk = cc.validImprovedWithinImproved === true;
      const verdict = missedOk && validOk
        ? '符合（物理可行才计入 missed）'
        : `**不符**${missedOk ? '' : '：missed 超出 validImproved'}${validOk ? '' : '：validImproved 超出 improved'}`;
      lines.push(`| \`${escapeCell(s.id)}\` | ${missedOk ? '是' : '**否**'} | ${validOk ? '是' : '**否**'} | ${verdict} |`);
    }
    lines.push('');
  }

  lines.push('## 逐模型明细');
  lines.push('');
  for (const s of samples) {
    lines.push(`### \`${s.id}\``);
    lines.push('');
    const src = s.source || {};
    if (src.photos) {
      lines.push(`- 来源：\`${src.photos}\` / \`${src.dir ?? '—'}\`；尺寸 \`${src.dimsText ?? '—'}\``);
    }
    if (src.nature === 'synthetic-photos') {
      lines.push('- 样本性质：**合成照片**（由真值模型无头渲染的控制图），真值即生成源。');
    } else if (src.nature === 'real-photos') {
      lines.push(`- 样本性质：**真实照片**；参考类型 \`${src.truthKind ?? '—'}\`：${src.note ?? ''}`);
    } else if (src.note) {
      lines.push(`- 样本性质：${src.note}`);
    }
    if (s.ok !== true) {
      lines.push(`- **失败**：${s.error}`);
      lines.push('');
      continue;
    }
    const dg = s.diagnosis || {};
    lines.push(`- 诊断：Visual Hull 已启用、未降级；产物件数 ${fmt(dg.parts, 0)}；`
      + `体素 ${fmt(dg.voxelCount, 0)}；尺寸来源 \`${dg.dimsSource ?? '—'}\``);
    const se = s.search || {};
    lines.push(`- 生产 search：attempted=${fmt(se.attempted, 0)}，examined=${fmt(se.examined, 0)}，accepted=${fmt(se.accepted, 0)}`);
    const rej = se.rejected && Object.keys(se.rejected).length ? `\`${escapeCell(JSON.stringify(se.rejected))}\`` : '（无）';
    lines.push(`- 生产 search 拒因：${rej}`);
    lines.push(`- 离线最优候选：${s.bestCandidate?.id ? `\`${s.bestCandidate.id}\`` : '（无）'}；`
      + `离线最优物理可行：${s.bestPhysical?.id ? `\`${s.bestPhysical.id}\`` : '（无）'}`);
    lines.push('');

    const cands = Array.isArray(s.candidates) ? s.candidates : [];
    if (cands.length) {
      const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : -Infinity);
      const shown = [...cands].sort((a, b) => {
        const pa = num(a.metrics?.partOnly);
        const pb = num(b.metrics?.partOnly);
        if (pb !== pa) return pb - pa;
        const ca = num(a.metrics?.connection);
        const cb = num(b.metrics?.connection);
        if (cb !== ca) return cb - ca;
        return String(a.id ?? '').localeCompare(String(b.id ?? ''));
      }).slice(0, MD_CANDIDATE_LIMIT);
      lines.push('| 候选 | kind | 证据/物理 | 证据分 | 物理拒因 | Part-only | Connection | ΔPart-only |');
      lines.push('|---|---|---|---:|---|---:|---:|---:|');
      for (const c of shown) {
        const m = c.metrics || {};
        const delta = (typeof m.partOnly === 'number' && typeof s.baseline?.partOnly === 'number')
          ? round4(m.partOnly - s.baseline.partOnly)
          : null;
        const reasons = Array.isArray(c.physical?.reasons) && c.physical.reasons.length
          ? escapeCell(c.physical.reasons.join('; '))
          : (c.physical?.valid === true ? '—' : '（未给原因）');
        lines.push(`| \`${escapeCell(c.id ?? '—')}\` | ${escapeCell(c.kind ?? '—')} | ${candidateEvidenceLabel(c)} | `
          + `${fmt(c.evidence?.score)} | ${reasons} | ${fmt(m.partOnly)} | ${fmt(m.connection)} | ${fmt(delta)} |`);
      }
      lines.push('');
      if (cands.length > shown.length) {
        lines.push(`> 仅列前 ${shown.length} 条候选（按 Part-only、Connection 降序，id 稳定决胜）；`
          + `完整 ${cands.length} 条逐候选明细见 JSON。`);
        lines.push('');
      }
    } else {
      lines.push('- 逐候选：**没有可评估候选**（生产该轮没有产出候选）。');
      lines.push('');
    }
  }

  lines.push('## 离线单步上限与真实选择差异');
  lines.push('');
  for (const note of report.offlineLimits || OFFLINE_LIMITS) lines.push(`- ${note}`);
  lines.push('');

  lines.push('## 样本与限制');
  lines.push('');
  for (const s of samples) {
    const src = s.source || {};
    if (src.nature === 'real-photos') {
      lines.push(`- \`${s.id}\`：真实照片；参考为重建模型（\`${src.truthKind ?? '—'}\`），不是独立采样的真值，评分只能作参照。`);
    } else if (src.nature === 'synthetic-photos') {
      lines.push(`- \`${s.id}\`：合成照片（由真值模型渲染的控制图），真值即生成源，不能代表实拍难度。`);
    } else {
      lines.push(`- \`${s.id}\`：${src.note ?? '来源未标注'}`);
    }
  }
  lines.push('- 诊断阶段只使用照片与声明的绝对尺寸，未读取真值；真值在重放完成之后才读取，用于独立评分。');
  lines.push('- 未验证项：候选重放与评分模块的内部口径不在本工具校验范围内；本工具只校验其回包形状');
  lines.push('  与「输入基线未被修改」，不重复验证其物理检查与评分实现。');
  lines.push('');

  return `${lines.join('\n')}\n`;
}

/** 终端摘要（简短；明细写入 Markdown / JSON）。 */
export function formatStdoutSummary(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const failed = report.summary?.failed ?? samples.filter((s) => s.ok !== true).map((s) => s.id);
  const lines = [];
  lines.push(`Phase 18-A 离线候选可达性：${report.models.map((m) => m).join(' / ')}`);
  lines.push(`- 评分成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + (failed.length ? `；失败：${failed.join('、')}` : ''));
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`- ${s.id}：**失败** ${s.error}`); continue; }
    const b = s.baseline?.partOnly;
    const sel = s.selected?.partOnly;
    const best = s.bestCandidate?.metrics?.partOnly;
    lines.push(`- ${s.id}：基线 Part-only ${fmt(b)} → 生产选择 ${fmt(sel)}；离线最优候选 `
      + `${s.bestCandidate?.id ? s.bestCandidate.id : '（无）'} ${fmt(best)}；`
      + `improved=${fmt(s.counts?.improved, 0)}，validImproved=${fmt(s.counts?.validImproved, 0)}，missed=${fmt(s.counts?.missed, 0)}`);
  }
  const noGain = report.summary?.noGain ?? [];
  if (noGain.length) lines.push(`- 无增益（正常输出）：${noGain.join('、')}`);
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
    const text = formatReachabilityMarkdown(report);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, 'utf8');
    written.push(target);
  }
  return written;
}

function commandOf(args) {
  const parts = ['node', 'tools/eval-candidate-reachability.mjs', '--suite'];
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
      if (!args.suite) throw new Error('缺少 --suite：本工具只支持离线套件模式（见 --help）');
      const report = await runReachabilitySuite({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-candidate-reachability: ${String(err?.message || err)}`);
    process.exitCode = 2;
  }
}
