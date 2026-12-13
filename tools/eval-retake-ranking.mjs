#!/usr/bin/env node
/**
 * @fileoverview Phase 18-D1 离线归因与「新旧排序」对照 CLI。
 *
 * 复用 Phase 18-C 的 `runRetakeSuite({deps})` 整套流程（诊断 → 重放 → 机位规划 → 隔离渲染 →
 * 七配置选择 → 最后统一评分），**只把 `selectBySeams` 包一层**：
 *
 *   1. 先跑原 B3 拿到 `selection`（原算法数据，原样返回给 C 管线，C 不需要任何改动）；
 *   2. 拦截**当前这一步**的参数（`replay` / `grid` / `catalog` / `rows`），同步调用
 *      D2 `calibrateSeamEvidence`、D3 `assessSeamAlternatives`、D4 `decideRetake` 得到新决策；
 *   3. 新决策只允许是「旧行 eligible 且物理可行的 split」或 `null`（撤回 `replay.selected`），
 *      选中模型再用现有 `auditModel` 做完整双审计，不通过即显式报错。
 *
 * 七步全部选完之后，才从 C 的报告里 join 真值指标（`scoreReplay` 只在 C 内部跑一次）。
 * 决策函数永远拿不到标签、样本名、分数、目标 id、历史结果或未来图片。
 *
 * ## 用法
 *
 *   node tools/eval-retake-ranking.mjs --suite --json out/phase18d/report.json --md out/phase18d/report.md
 *   node tools/eval-retake-ranking.mjs --suite --models lantern,cottage --json out/phase18d/report.json
 *   node tools/eval-retake-ranking.mjs --suite --trace-only --json out/phase18d/eval/trace.json
 *   node tools/eval-retake-ranking.mjs --help
 *
 * `--trace-only` 不需要 D2/D3/D4 就位：只统计**原算法**（B3）的归因（覆盖、eligible、拒因），
 * 报告里 `traceOnly: true`、每个配置的 `proposed` 为 `null`，绝不伪造新决策。
 *
 * 只写 `--json` / `--md` 指定的文件；报告不含图片、模型或像素。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ROOT, METRIC_KEYS, SUITE_MODELS, parseCliArgs, selectSpecs, diagnoseSample,
  readJSON, assertNoHeavy,
} from './eval-candidate-reachability.mjs';
import { loadSeamModules, auditModel } from './eval-seam-selection.mjs';
import {
  CONFIG_KEYS, RENDER_SIZE, runRetakeSuite, loadRetakeModules,
} from './eval-retakes.mjs';

export const REPORT_SCHEMA = 'brickkit-phase18d-retake-ranking/1';

/** 被对照的「推荐 3 张」配置键：逐条归因按它统计。 */
export const TRACE_CONFIG = 'recommended-3';

/** 必须同时就位的三个 Phase 18-D 决策模块（文件名 → 导出函数名）。`--trace-only` 不需要。 */
export const DECISION_MODULES = Object.freeze([
  Object.freeze({ file: 'seam-calibration.mjs', exports: Object.freeze(['calibrateSeamEvidence']) }),
  Object.freeze({ file: 'seam-counterfactual.mjs', exports: Object.freeze(['assessSeamAlternatives']) }),
  Object.freeze({ file: 'retake-decision.mjs', exports: Object.freeze(['decideRetake']) }),
]);

/** 分支起点键：0 张（`original`）的结果是两个分支共同起点，fixed 与 recommended 互不串扰。 */
export const BRANCH_OF = Object.freeze({
  original: 'original', 'fixed-1': 'fixed', 'fixed-2': 'fixed', 'fixed-3': 'fixed',
  'recommended-1': 'recommended', 'recommended-2': 'recommended', 'recommended-3': 'recommended',
});

/** 每个配置应追加的补拍张数（`original` = 0）。 */
export const EXTRA_COUNT = Object.freeze(Object.fromEntries(
  CONFIG_KEYS.map((key) => [key, key === 'original' ? 0 : Number(key.split('-')[1])]),
));

export const OFFLINE_LIMITS = Object.freeze([
  '补拍照片是参考模型在新机位的无头渲染（模拟拍照），不是真实补拍；本报告不能外推实拍增益。',
  '灯笼的参考是 v10 重建模型（不是独立采样的真值），小屋 / 机甲为合成控制图；评分只是同一口径下的离线参照。',
  '新决策（D2 证据质量、D3 反事实视觉支持、D4 稳健选择）的分数是**无标注的证据指标**，不是概率、不是精度预测。',
  '选择只看到当前这一步已渲染的照片与几何（replay / catalog / grid / rows）；真值、分数、目标 id 只在七步选择之后 join 一次。',
  '弃权（selectedId = null）= 撤回 replay.selected，其分数按定义等于生产基线，**不是提升**，也不当作「已有选择」喂给下一步。',
  '几何覆盖只表示 B1 判定的可测性（两个不同机位、非共线），不代表像素支持；是否采纳仍由 B3 / 新决策的证据门槛决定。',
  '每个配置都并列原、新两支，不会只汇报有利配置；无提升、退化、弃权都是合法输出。',
]);

export const USAGE = `Phase 18-D 离线补拍「原 B3 vs 新决策」对照 CLI

用法：
  node tools/eval-retake-ranking.mjs --suite [--trace-only] [--models <ids>] [--json <path>] [--md <path>]
  node tools/eval-retake-ranking.mjs --help

参数：
  --suite            必选。复用 Phase 18-C 的 runRetakeSuite 跑七配置（唯一模式）。
  --trace-only       可选。只统计**原算法**（B3）的归因，不需要 D2/D3/D4 就位；
                     每个配置的 proposed 为 null，绝不伪造新决策。
  --models <ids>     可选。逗号分隔子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
  --json <path>      可选。写机读报告（含逐配置原/新决策与逐候选 rows，不含图片/模型/像素）。
  --md <path>        可选。写中文 Markdown 简表。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功（无提升 / 有退化也是 0）
  1  跑完但有样本失败（输入无效、判据或对齐异常、新决策越界、双审计不通过等）
  2  参数错误、Phase 18-B/C 或 18-D 决策模块缺失等运行失败

口径：
  - 每个样本七次调用同一个 selectBySeams；本工具先跑原 B3，再把**当前一步**的参数转交
    D2/D3/D4 得到新决策，原选择原样返回给 C 管线。
  - 新决策只能是旧行 eligible + 物理可行的 split，或 null（撤回 replay.selected）。
  - 七次选择全部完成后，才从 C 报告 join 真值指标；决策函数看不到标签、分数或未来照片。
`;

// ── 通用小工具 ───────────────────────────────────────────────────────────────

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const round4 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 10000) / 10000 : null);
const fmt = (v, digits = 4) => (v === null || v === undefined || !Number.isFinite(Number(v))
  ? '—'
  : Number(v).toFixed(digits));
const escapeCell = (v) => String(v).replace(/\|/g, '\\|');

function metricsOf(m) {
  const out = {};
  for (const key of METRIC_KEYS) out[key] = isFiniteNumber(m?.[key]) ? m[key] : null;
  return out;
}

function deltaOf(a, b) {
  const out = {};
  for (const key of METRIC_KEYS) {
    out[key] = isFiniteNumber(a?.[key]) && isFiniteNumber(b?.[key]) ? round4(b[key] - a[key]) : null;
  }
  return out;
}

const sameMetrics = (a, b) => METRIC_KEYS.every((k) => a?.[k] === b?.[k]);

/** 「相较生产基线」的退化判定：任一指标严格低于无补拍生产基线即记为退化。 */
function regressionOf(metrics, production) {
  return METRIC_KEYS.filter((k) => isFiniteNumber(metrics?.[k]) && isFiniteNumber(production?.[k])
    && metrics[k] < production[k]);
}

/** 只保留可 JSON 序列化的原始标量，避免把模型 / 像素 / 大对象带进报告。 */
function primitivesOnly(obj) {
  const out = {};
  for (const [k, v] of Object.entries(isPlainObject(obj) ? obj : {})) {
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = v;
  }
  return out;
}

function resolvePath(p, rootDir = ROOT) {
  return path.isAbsolute(p) ? p : path.resolve(rootDir, p);
}

// ── 动态加载 D2/D3/D4 ────────────────────────────────────────────────────────

/**
 * 在**函数内**动态加载三个 Phase 18-D 模块。只把「文件不存在」归为缺模块（`MODULE_MISSING`）；
 * 文件存在但 import 出错或导出名不符，原样报错，绝不伪装成「模块没写」而静默弃权。
 */
export async function loadDecisionModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const loaded = {};
  const missing = [];
  for (const { file, exports: names } of DECISION_MODULES) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) { missing.push(file); continue; }
    const mod = await import(pathToFileURL(target).href);
    for (const name of names) {
      if (typeof mod[name] !== 'function') throw new Error(`${file} 没有导出函数 ${name}（Phase 18-D 模块接口不符）`);
      loaded[name] = mod[name];
    }
  }
  if (missing.length) {
    const err = new Error(`缺少 Phase 18-D 决策模块 ${missing.join('、')}（目录 ${dir}）；`
      + '新旧排序对照需要 seam-calibration.mjs、seam-counterfactual.mjs、retake-decision.mjs 同时就位，'
      + '或改用 --trace-only 只跑原算法归因');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  return loaded;
}

/** 与 `tools/eval-retakes.mjs` 的私有 `defaultDeps` 同源组装（B1/B2/B3 + C1/C2/C3 + 重放/评分）。 */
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

// ── 新模块回包校验（只校验形状，不重写他人实现）──────────────────────────────

/**
 * 校验 `calibrateSeamEvidence` / `assessSeamAlternatives` 的回包：与 rows 按 id 一一对应、
 * `valid` 为布尔、`score` 在 0..1、`reason` 为字符串。返回 id → 精简项 的 Map。
 */
export function validateEvidenceScores(list, rows, label, sampleId = 'sample') {
  const bad = (msg) => { throw new Error(`样本 ${sampleId} 的 ${label} 回包无效：${msg}`); };
  const source = Array.isArray(rows) ? rows : [];
  if (!Array.isArray(list)) bad('不是数组');
  const want = new Set(source.map((r) => r?.id));
  if (list.length !== want.size) bad(`长度 ${list.length} 与 rows ${want.size} 不符（必须按 id 一一对应）`);
  const out = new Map();
  for (const [i, item] of list.entries()) {
    if (!isPlainObject(item)) bad(`[${i}] 不是对象`);
    const { id, valid, score, reason } = item;
    if (typeof id !== 'string' || !id) bad(`[${i}].id 不是非空字符串`);
    if (!want.has(id)) bad(`[${i}].id ${id} 不在 rows 里（必须按 id 一一对应）`);
    if (out.has(id)) bad(`id 重复：${id}`);
    if (typeof valid !== 'boolean') bad(`${id}.valid 不是布尔值`);
    if (!isFiniteNumber(score) || score < 0 || score > 1) bad(`${id}.score 不在 0..1：${String(score)}`);
    if (typeof reason !== 'string') bad(`${id}.reason 不是字符串`);
    out.set(id, { id, valid, score, reason });
  }
  return out;
}

/**
 * 校验 `decideRetake` 的回包：`selectedId` 为 null 或候选 id、`reason` 字符串、
 * `ranking` 为新评分通过的候选 id（不得重复、不得含 rows 之外的 id），选中者必须在 ranking 里。
 */
export function validateDecision(decision, rows, sampleId = 'sample', label = 'decideRetake') {
  const bad = (msg) => { throw new Error(`样本 ${sampleId} 的 ${label} 回包无效：${msg}`); };
  if (!isPlainObject(decision)) bad('没有返回对象');
  const { selectedId, reason, ranking } = decision;
  const ids = new Set((Array.isArray(rows) ? rows : []).map((r) => r?.id));
  if (!(selectedId === null || (typeof selectedId === 'string' && selectedId))) {
    bad(`selectedId 必须是 null 或非空候选 id，收到 ${JSON.stringify(selectedId)}`);
  }
  if (typeof reason !== 'string') bad('reason 不是字符串');
  if (!Array.isArray(ranking)) bad('ranking 不是数组');
  const seen = new Set();
  const slim = [];
  for (const [i, item] of ranking.entries()) {
    if (!isPlainObject(item)) bad(`ranking[${i}] 不是对象`);
    const { id, score } = item;
    if (typeof id !== 'string' || !id) bad(`ranking[${i}].id 不是非空字符串`);
    if (!ids.has(id)) bad(`ranking[${i}].id ${id} 不在 rows 里`);
    if (seen.has(id)) bad(`ranking 里 id 重复：${id}`);
    if (!isFiniteNumber(score)) bad(`ranking[${i}]（${id}）.score 不是有限数`);
    seen.add(id);
    slim.push({ id, score, ...primitivesOnly(item) });
  }
  if (selectedId !== null && !seen.has(selectedId)) bad(`selectedId ${selectedId} 不在 ranking 里（新评分不通过者不得入选）`);
  return { selectedId, reason, ranking: slim.map((r) => ({ id: r.id, score: r.score })) };
}

/**
 * 硬约束：新决策只能是「旧行 eligible 且物理可行的 split」，或 null（撤回 replay.selected）。
 * `calibrated` / `alternatives` 是同一 id 的两个新评分对象；任一未通过即不得入选。
 */
export function assertProposalAllowed({ selectedId, rowsById, candidatesById, calibrated, alternatives, sampleId, key }) {
  if (selectedId === null) return null;
  const bad = (msg) => { throw new Error(`样本 ${sampleId} 配置 ${key} 的新决策 ${selectedId} 不合法：${msg}`); };
  const row = rowsById.get(selectedId);
  if (!row) bad('不在原 B3 的 rows 里');
  if (row.eligible !== true) bad('原 B3 该行未标 eligible');
  const candidate = candidatesById.get(selectedId);
  if (!candidate) bad('不在重放候选里');
  if (candidate.physical?.valid !== true) bad('候选 physical.valid 不为 true');
  if (candidate.kind !== 'split') bad(`候选 kind=${String(candidate.kind)} 不是 split`);
  if (!calibrated?.valid) bad('D2 证据质量评分未通过');
  if (!alternatives?.valid) bad('D3 反事实视觉支持评分未通过');
  return candidate;
}

// ── 拦截层：按 replay 区分样本，先跑原 B3，再算新决策 ────────────────────────

/** 选择调用的样本归属与逐分支状态（一个样本一条 bucket，按 replay 对象绑定）。 */
export function createSelectionState() {
  return {
    currentSample: null,
    replayToSample: new Map(),
    perSample: new Map(),
    beginSample(id) {
      if (typeof id !== 'string' || !id) throw new Error('诊断回包缺少样本 id，无法把选择调用对齐到样本');
      this.currentSample = id;
    },
    onReplay(replay) {
      if (!this.currentSample) throw new Error('重放发生在诊断之前（样本对齐异常）');
      if (!isPlainObject(replay)) throw new Error('重放回包不是对象（无法按 replay 区分样本）');
      let bucket = this.perSample.get(this.currentSample);
      if (!bucket) {
        bucket = {
          sampleId: this.currentSample, configs: [], basePhotoIds: null,
          prev: { fixed: null, recommended: null }, baselineWarnings: null,
        };
        this.perSample.set(this.currentSample, bucket);
      }
      this.replayToSample.set(replay, bucket);
      return bucket;
    },
    bucketOf(replay) {
      const bucket = this.replayToSample.get(replay);
      if (!bucket) {
        throw new Error('选择调用无法对齐到样本：replay 不是本次重放返回的对象（拒绝在未对齐时出决策）');
      }
      return bucket;
    },
  };
}

const photoIdsOf = (grid) => (Array.isArray(grid?.colorViews) ? grid.colorViews : [])
  .filter((v) => v && typeof v.photoId === 'string' && v.photoId).map((v) => v.photoId);

/**
 * 由「真实追加机位」映射配置：原机位必须是前缀、追加张数等于该配置预算、
 * 同分支逐步只多一张且前缀一致。任一对不上即显式失败，绝不静默丢机位。
 */
export function extraPhotoIdsOf(grid, bucket, index, key, sampleId = 'sample') {
  const ids = photoIdsOf(grid);
  const bad = (msg) => { throw new Error(`样本 ${sampleId} 配置 ${key} 的视角与配置不符：${msg}`); };
  if (index === 0) {
    if (ids.length === 0) bad('原网格没有彩色视角');
    bucket.basePhotoIds = ids;
    return [];
  }
  const base = bucket.basePhotoIds;
  if (!Array.isArray(base) || base.length === 0) bad('缺少原视角记录（0 张配置没有被先跑过）');
  if (ids.length <= base.length) bad(`没有追加视角（原机位 ${base.length}，实际 ${ids.length}）`);
  for (let i = 0; i < base.length; i++) {
    if (ids[i] !== base[i]) bad(`原机位顺序被改写（第 ${i} 位 ${ids[i]} ≠ ${base[i]}）`);
  }
  const extras = ids.slice(base.length);
  const want = EXTRA_COUNT[key];
  if (extras.length !== want) bad(`追加视角数应为 ${want}，实际 ${extras.length}`);
  const prev = bucket.configs[bucket.configs.length - 1];
  if (prev && prev.branch === BRANCH_OF[key]) {
    if (extras.length !== prev.extraPhotoIds.length + 1) bad(`同分支追加张数只应多一张（${prev.extraPhotoIds.length} → ${extras.length}）`);
    for (let i = 0; i < prev.extraPhotoIds.length; i++) {
      if (extras[i] !== prev.extraPhotoIds[i]) bad(`同分支追加机位不是前缀递进（第 ${i} 位 ${extras[i]} ≠ ${prev.extraPhotoIds[i]}）`);
    }
  }
  return extras;
}

/**
 * 把 `selectBySeams` 包一层：原 B3 先跑、原样返回；当前这一步的参数拦截下来交给 D2/D3/D4。
 * 决策函数只收到当前配置的 `replay` / `grid` / `catalog` / `rows` —— 没有标签、样本名、分数、
 * 目标 id、历史结果或未来照片。
 */
export function wrapRetakeDeps(base, { state, mods, traceOnly = false } = {}) {
  if (!isPlainObject(base)) throw new Error('wrapRetakeDeps 需要基础依赖对象');
  for (const key of ['diagnoseSample', 'replayCandidates', 'selectBySeams']) {
    if (typeof base[key] !== 'function') throw new Error(`拦截层缺少依赖函数 ${key}`);
  }
  return {
    ...base,
    diagnoseSample: async (args) => {
      const out = await base.diagnoseSample(args);
      state.beginSample(args?.spec?.id);
      return out;
    },
    replayCandidates: (args) => {
      const replay = base.replayCandidates(args);
      state.onReplay(replay);
      return replay;
    },
    selectBySeams: (payload) => {
      const bucket = state.bucketOf(payload?.replay);
      const sampleId = bucket.sampleId;
      const index = bucket.configs.length;
      if (index >= CONFIG_KEYS.length) {
        throw new Error(`样本 ${sampleId} 的选择调用超过 ${CONFIG_KEYS.length} 次（配置与调用数不符）`);
      }
      const key = CONFIG_KEYS[index];
      const branch = BRANCH_OF[key];
      const extras = extraPhotoIdsOf(payload?.grid, bucket, index, key, sampleId);

      // 1) 原算法先跑：selection 原样返回给 C 管线，C 不需要任何改动。
      const selection = base.selectBySeams(payload);
      const entry = {
        key, branch, extraPhotoIds: extras, previousId: null,
        original: { selectedId: selection?.selectedId ?? null, rows: Array.isArray(selection?.rows) ? selection.rows : [] },
        proposed: null, calibrated: new Map(), alternatives: new Map(), audit: null,
        candidates: (Array.isArray(payload?.replay?.candidates) ? payload.replay.candidates : [])
          .map((c) => ({ id: c.id, kind: c.kind, physicalValid: c.physical?.valid === true })),
      };

      if (!traceOnly) {
        if (!Array.isArray(selection?.rows)) {
          throw new Error(`样本 ${sampleId} 配置 ${key} 的原 B3 回包缺少 rows 数组（无法对齐新评分）`);
        }
        const rows = selection.rows;
        // 只转交当前这一步的参数；不含真值 / 标签 / 分数 / 目标 id / 历史结果 / 未来照片。
        const calibrated = validateEvidenceScores(
          mods.calibrateSeamEvidence({ rows }), rows, 'calibrateSeamEvidence', `${sampleId}/${key}`,
        );
        const alternatives = validateEvidenceScores(
          mods.assessSeamAlternatives({ replay: payload.replay, grid: payload.grid, catalog: payload.catalog, rows }),
          rows, 'assessSeamAlternatives', `${sampleId}/${key}`,
        );
        // 按 rows 顺序对 id 转交（不依赖模块回包的排列）。
        const inRowOrder = (map) => rows.map((r) => map.get(r.id));
        const previousId = branch === 'original' ? null : bucket.prev[branch];
        const decision = validateDecision(
          mods.decideRetake({
            replay: payload.replay, rows, calibrated: inRowOrder(calibrated), alternatives: inRowOrder(alternatives), previousId,
          }),
          rows, `${sampleId}/${key}`,
        );
        const rowsById = new Map(rows.map((r) => [r.id, r]));
        const candidatesById = new Map((Array.isArray(payload?.replay?.candidates) ? payload.replay.candidates : [])
          .map((c) => [c.id, c]));
        const picked = assertProposalAllowed({
          selectedId: decision.selectedId, rowsById, candidatesById,
          calibrated: decision.selectedId === null ? null : calibrated.get(decision.selectedId),
          alternatives: decision.selectedId === null ? null : alternatives.get(decision.selectedId),
          sampleId, key,
        });
        let audit = null;
        if (picked) {
          // 选中模型再次做完整双审计，不满足必须显式报错（不得静默降级或换候选）。
          if (bucket.baselineWarnings === null) {
            bucket.baselineWarnings = auditModel({ model: payload.replay.baseline, catalog: payload.catalog }).warnings;
          }
          const checked = auditModel({
            model: picked.model, catalog: payload.catalog,
            baselineWarnings: bucket.baselineWarnings, sampleId: `${sampleId}/${key}/new`,
          });
          if (!checked.ok) {
            throw new Error(`样本 ${sampleId} 配置 ${key} 的新决策 ${picked.id} 双审计未通过：${checked.reasons.join('; ')}`);
          }
          audit = { ok: checked.ok, errors: checked.errors, connectedComponents: checked.connectedComponents, newWarningCodes: checked.newWarningCodes };
        }
        entry.previousId = previousId;
        entry.proposed = { selectedId: decision.selectedId, reason: decision.reason, ranking: decision.ranking };
        entry.calibrated = calibrated;
        entry.alternatives = alternatives;
        entry.audit = audit;
        // 弃权（null）不当作「已有选择」：下一步的 previousId 仍是 null。
        if (branch === 'original') {
          bucket.prev.fixed = decision.selectedId;
          bucket.prev.recommended = decision.selectedId;
        } else {
          bucket.prev[branch] = decision.selectedId;
        }
      }
      bucket.configs.push(entry);
      return selection;
    },
  };
}

// ── 事后 join：从 C 报告取真值指标 / 覆盖 / 目标，拼出原、新两支与逐候选 rows ─────

function slimRanking(ranking) {
  return (Array.isArray(ranking) ? ranking : []).map((r) => ({ id: r.id, score: r.score }));
}

/**
 * 把拦截到的原 / 新决策与 C 报告（只在这里出现真值指标）按 id 对齐。
 * `metrics` / `covered` / `target` 都是**严格事后**字段：决策函数从未见过它们。
 */
export function mergeRanking(report, { state, traceOnly = false } = {}) {
  if (!isPlainObject(report?.samples)) throw new Error('runRetakeSuite 没有返回 samples');
  const samples = {};
  for (const id of report.models ?? Object.keys(report.samples)) {
    const s = report.samples[id];
    if (!s || s.ok !== true) {
      samples[id] = { id, ok: false, source: s?.source ?? null, error: String(s?.error ?? '样本缺失') };
      continue;
    }
    const bucket = state?.perSample?.get(id);
    if (!bucket || bucket.configs.length !== CONFIG_KEYS.length) {
      throw new Error(`样本 ${id} 的选择调用数 ${bucket?.configs.length ?? 0} 与 ${CONFIG_KEYS.length} 个配置不符（新旧对齐异常）`);
    }
    const production = metricsOf(s.production?.metrics);
    const truthBaseline = metricsOf(s.baseline);
    const targetSet = new Set(Array.isArray(s.targets?.ids) ? s.targets.ids : []);
    const scoredById = new Map((Array.isArray(s.candidates) ? s.candidates : []).map((c) => [c.id, c]));

    const configurations = s.configurations.map((c, i) => {
      const cap = bucket.configs[i];
      if (c.key !== CONFIG_KEYS[i] || cap.key !== c.key) {
        throw new Error(`样本 ${id} 第 ${i} 个配置不是 ${CONFIG_KEYS[i]}（收到 ${c.key} / ${cap.key}），配置顺序与 CONFIG_KEYS 不符`);
      }
      // 真实追加机位（C 报告的 extraPoses）与拦截到的网格追加必须一一对应。
      const extraIds = (Array.isArray(c.extraPoses) ? c.extraPoses : []).map((p) => p.photoId);
      if (extraIds.length !== cap.extraPhotoIds.length || extraIds.some((x, k) => x !== cap.extraPhotoIds[k])) {
        throw new Error(`样本 ${id} 配置 ${c.key} 的追加机位与网格不一致：`
          + `报告 [${extraIds.join(',')}] / 网格 [${cap.extraPhotoIds.join(',')}]`);
      }
      const coveredIds = new Set(Array.isArray(c.coverage?.actual?.coveredIds) ? c.coverage.actual.coveredIds : []);

      const scoreOf = (selectedId) => {
        if (selectedId === null) return production;
        const scored = scoredById.get(selectedId);
        if (!scored || !isPlainObject(scored.metrics)) {
          throw new Error(`样本 ${id} 配置 ${c.key} 的选中者 ${selectedId} 不在评分候选里（对齐异常）`);
        }
        return metricsOf(scored.metrics);
      };

      const originalMetrics = metricsOf(c.selection?.metrics);
      if (!sameMetrics(originalMetrics, scoreOf(cap.original.selectedId))) {
        throw new Error(`样本 ${id} 配置 ${c.key} 的原选择指标与 C 报告不一致（不重算指标原则被破坏）`);
      }
      const originalRow = cap.original.rows.find((r) => r.id === cap.original.selectedId);
      const original = {
        selectedId: cap.original.selectedId,
        abstained: cap.original.selectedId === null,
        metrics: originalMetrics,
        delta: deltaOf(production, originalMetrics),
        regressed: regressionOf(originalMetrics, production),
        reason: originalRow?.reason ?? (cap.original.selectedId === null ? 'abstained: keep replay.selected' : ''),
      };

      let proposed = null;
      if (!traceOnly) {
        const p = cap.proposed;
        if (!p) throw new Error(`样本 ${id} 配置 ${c.key} 缺少新决策（拦截层与报告不一致）`);
        const metrics = scoreOf(p.selectedId);
        proposed = {
          selectedId: p.selectedId,
          abstained: p.selectedId === null,
          previousId: cap.previousId,
          metrics,
          delta: deltaOf(production, metrics),
          regressed: regressionOf(metrics, production),
          deltaVsOriginal: deltaOf(originalMetrics, metrics),
          reason: p.reason,
          ranking: slimRanking(p.ranking),
          audit: cap.audit,
        };
      }

      const rows = cap.original.rows.map((row) => {
        const meta = cap.candidates.find((x) => x.id === row.id);
        const scored = scoredById.get(row.id);
        if (!scored) throw new Error(`样本 ${id} 配置 ${c.key} 的候选 ${row.id} 不在 C 报告里（对齐异常）`);
        return {
          id: row.id,
          eligible: row.eligible === true,
          reason: String(row.reason ?? ''),
          score: row.score,
          physicalValid: meta?.physicalValid === true,
          kind: meta?.kind ?? null,
          metrics: metricsOf(scored.metrics),
          covered: coveredIds.has(row.id),
          target: targetSet.has(row.id),
          calibrated: cap.calibrated.get(row.id) ?? null,
          alternative: cap.alternatives.get(row.id) ?? null,
        };
      });

      const coveredTarget = rows.filter((r) => r.covered && r.target);
      const config = {
        key: c.key,
        kind: c.kind,
        budget: c.budget,
        extraPoses: c.extraPoses,
        views: c.views,
        original,
        proposed,
        rows,
        coverage: c.coverage,
        targets: c.targets,
        seam: c.seam,
        audit: c.audit,
        coverageTarget: {
          candidates: rows.length,
          covered: rows.filter((r) => r.covered).length,
          target: rows.filter((r) => r.target).length,
          coveredTarget: coveredTarget.length,
        },
      };
      if (c.key === TRACE_CONFIG) config.outcomes = classifyCoveredTarget(coveredTarget, original, proposed);
      return config;
    });

    const traceConfig = configurations.find((c) => c.key === TRACE_CONFIG);
    samples[id] = {
      id,
      ok: true,
      source: s.source,
      counts: s.counts,
      production,
      baseline: truthBaseline,
      targets: s.targets,
      trace: traceSummary(id, traceConfig, traceOnly),
      configurations,
    };
  }
  return { samples };
}

const idsOf = (rows) => rows.map((r) => r.id);

/**
 * 逐条归因：把「推荐 3 张覆盖且 target」的每个候选分成
 * 原支的 B3 拒因 / eligible 排名落选 / 选中，以及新支的新判据拒因 / 排名落选 / 选中。
 * 不把「可选」当成目标，也不把「被 B3 拒绝」和「排名落选」混为一谈。
 */
export function classifyCoveredTarget(rows, original, proposed) {
  const rejectedByB3 = rows.filter((r) => !r.eligible).map((r) => ({ id: r.id, reason: r.reason || 'unspecified' }));
  const eligibleRows = rows.filter((r) => r.eligible);
  const originalSelected = original?.selectedId ? rows.filter((r) => r.id === original.selectedId).map((r) => r.id) : [];
  const originalLost = idsOf(eligibleRows.filter((r) => r.id !== original?.selectedId));
  const reasonCountsOf = (list) => {
    const map = new Map();
    for (const item of list) map.set(item.reason, (map.get(item.reason) || 0) + 1);
    return Object.fromEntries([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  };
  const out = {
    universe: rows.length,
    original: {
      selected: originalSelected,
      eligibleLost: originalLost,
      rejectedByB3,
      eligible: eligibleRows.length,
      reasonCounts: reasonCountsOf(rejectedByB3),
    },
    proposed: null,
  };
  if (proposed) {
    const ranked = new Set((proposed.ranking ?? []).map((r) => r.id));
    const selected = proposed.selectedId ? rows.filter((r) => r.id === proposed.selectedId).map((r) => r.id) : [];
    const rankedLost = idsOf(rows.filter((r) => r.id !== proposed.selectedId && ranked.has(r.id)));
    const rejectedByNew = rows
      .filter((r) => r.id !== proposed.selectedId && !ranked.has(r.id))
      .map((r) => ({
        id: r.id,
        reason: !r.calibrated?.valid ? `calibrated:${r.calibrated?.reason || 'invalid'}`
          : !r.alternative?.valid ? `alternative:${r.alternative?.reason || 'invalid'}` : 'not-ranked',
      }));
    out.proposed = {
      selectedId: proposed.selectedId,
      selected,
      rankedLost,
      rejectedByNew,
      reasonCounts: reasonCountsOf(rejectedByNew),
    };
  }
  return out;
}

/** 汇总口径：36（或该次子集）个「推荐 3 张覆盖且 target」的候选里，原 eligible 与各拒因多少。 */
function traceSummary(sampleId, config, traceOnly) {
  const out = config?.outcomes ?? null;
  const rows = config?.rows ?? [];
  const coveredTarget = rows.filter((r) => r.covered && r.target);
  const rejected = coveredTarget.filter((r) => !r.eligible);
  const reasons = new Map();
  for (const r of rejected) reasons.set(r.reason || 'unspecified', (reasons.get(r.reason || 'unspecified') || 0) + 1);
  return {
    sampleId,
    config: TRACE_CONFIG,
    traceOnly,
    coveredTarget: coveredTarget.length,
    original: {
      selectedId: config?.original?.selectedId ?? null,
      eligible: coveredTarget.filter((r) => r.eligible).length,
      rejected: rejected.length,
      selected: out?.original.selected.length ?? 0,
      eligibleLost: out?.original.eligibleLost.length ?? 0,
      reasonCounts: Object.fromEntries([...reasons.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    },
    proposed: out?.proposed
      ? {
        selected: out.proposed.selected.length,
        rankedLost: out.proposed.rankedLost.length,
        rejectedByNew: out.proposed.rejectedByNew.length,
        reasonCounts: out.proposed.reasonCounts,
      }
      : null,
  };
}

// ── 顶层：跑套件 → 事后 join → 汇总 ──────────────────────────────────────────

/**
 * 跑「原 B3 vs 新决策」对照套件。
 *
 * @param {object} [opts]
 * @param {string[]|null} [opts.models=null] 样本子集（其余样本不跑）
 * @param {object[]|null} [opts.specs=null] 直接给样本定义（测试用，优先于 models）
 * @param {object|null} [opts.catalog=null] 复用目录
 * @param {object|null} [opts.deps=null] 注入 C 管线依赖（诊断/重放/规划/渲染/选择/评分）
 * @param {object|null} [opts.decision=null] 注入 D2/D3/D4（测试用；省略则动态加载）
 * @param {string|null} [opts.decisionDir=null] 动态加载目录（测试用）
 * @param {boolean} [opts.traceOnly=false] 只统计原算法，不需要 D2/D3/D4
 * @param {number} [opts.renderSize=RENDER_SIZE] 补拍方图后端边长
 * @param {() => string} [opts.now] 生成时间
 * @param {string|null} [opts.command=null] 复现命令
 * @returns {Promise<object>} 报告
 */
export async function runRankingEval({
  models = null, specs = null, catalog = null, deps = null, decision = null, decisionDir = null,
  traceOnly = false, renderSize = RENDER_SIZE, now = () => new Date().toISOString(), command = null,
} = {}) {
  // 先校验样本子集：拼错模型 id 要报「未知模型」，而不是被误报成模块缺失。
  if (specs === null || specs === undefined) selectSpecs(models);
  const base = deps ?? await defaultDeps();
  const mods = traceOnly ? null : (decision ?? await loadDecisionModules(decisionDir ? { dir: decisionDir } : {}));
  if (!traceOnly) {
    for (const key of ['calibrateSeamEvidence', 'assessSeamAlternatives', 'decideRetake']) {
      if (typeof mods[key] !== 'function') throw new Error(`新决策依赖缺少函数 ${key}`);
    }
  }
  const state = createSelectionState();
  const wrapped = wrapRetakeDeps(base, { state, mods, traceOnly });
  const report = await runRetakeSuite({
    models, specs, catalog, deps: wrapped, renderSize, now, command,
  });
  const { samples } = mergeRanking(report, { state, traceOnly });

  const ok = Object.values(samples).filter((s) => s.ok === true);
  const failed = Object.values(samples).filter((s) => s.ok !== true).map((s) => s.id);
  const sum = (pick) => ok.reduce((acc, s) => acc + (pick(s) || 0), 0);
  const reasonTotals = (get) => {
    const map = new Map();
    for (const s of ok) for (const [k, v] of Object.entries(get(s)?.original?.reasonCounts ?? {})) map.set(k, (map.get(k) || 0) + v);
    return Object.fromEntries([...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  };

  return {
    schema: REPORT_SCHEMA,
    generatedAt: now(),
    elapsedMs: report.elapsedMs ?? null,
    command,
    models: [...(report.models ?? [])],
    renderSize: report.renderSize ?? renderSize,
    traceOnly,
    configKeys: [...CONFIG_KEYS],
    traceConfig: TRACE_CONFIG,
    offlineLimits: [...OFFLINE_LIMITS],
    summary: {
      samples: Object.keys(samples).length,
      scored: ok.length,
      failed,
      configurations: CONFIG_KEYS.length,
      coveredTarget: sum((s) => s.trace?.coveredTarget),
      originalEligibleAmongCoveredTarget: sum((s) => s.trace?.original.eligible),
      originalRejectedAmongCoveredTarget: sum((s) => s.trace?.original.rejected),
      originalRejectionReasons: reasonTotals((s) => s.trace),
      proposed: traceOnly ? null : {
        selected: sum((s) => s.trace?.proposed?.selected),
        rankedLost: sum((s) => s.trace?.proposed?.rankedLost),
        rejectedByNew: sum((s) => s.trace?.proposed?.rejectedByNew),
      },
      regressions: ok.flatMap((s) => s.configurations.flatMap((c) => {
        const out = [];
        if (c.original.regressed.length) out.push({ sample: s.id, key: c.key, branch: 'original', metrics: c.original.regressed });
        if (c.proposed?.regressed.length) out.push({ sample: s.id, key: c.key, branch: 'proposed', metrics: c.proposed.regressed });
        return out;
      })),
    },
    samples,
  };
}

// ── Markdown / stdout ────────────────────────────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report) || !isPlainObject(report.samples)) throw new Error('report 必须是 runRankingEval 的返回');
  if (Object.keys(report.samples).length === 0) throw new Error('报告样本为空集：没有可渲染的样本结果');
}

const METRIC_LABEL = Object.freeze({ partOnly: '零件F1', connection: '连接F1', partColor: '颜色', position: '位置' });
/** 表内指标顺序：零件F1 / 连接F1 / 颜色 / 位置。 */
const TABLE_ORDER = Object.freeze(['partOnly', 'connection', 'partColor', 'position']);
const orderKeys = (four) => TABLE_ORDER.map((k) => fmt(four?.[k]));
const orderDelta = (four) => TABLE_ORDER.map((k) => {
  const v = four?.[k];
  if (!isFiniteNumber(v)) return '—';
  const signed = `${v > 0 ? '+' : ''}${v.toFixed(4)}`;
  return v > 0 ? `**${signed}**` : signed;
});
const selectionText = (branch) => {
  if (!branch) return '—';
  if (branch.abstained) return '弃权（保持生产）';
  return `\`${escapeCell(branch.selectedId)}\``;
};

/** 中文 Markdown 简表：逐样本逐配置的原、新选择与四指标、对生产基线的差值、退化披露、36 候选归因与局限。 */
export function formatRankingMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const okSamples = samples.filter((s) => s.ok === true);
  const summary = report.summary ?? {};
  const lines = [];
  lines.push(`# Phase 18-D 离线补拍「原 B3 vs 新决策」对照（${report.models.map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  lines.push(`- 模式：${report.traceOnly ? '**--trace-only（只统计原算法 B3，不产生新决策）**' : '原 B3 与新决策（D2/D3/D4）并列'}`);
  lines.push(`- 样本：${report.models.map((m) => `\`${m}\``).join(' / ')}；补拍方图后端 ${report.renderSize}×${report.renderSize}`);
  lines.push(`- 成功：${okSamples.length} / ${samples.length}`
    + ((summary.failed ?? []).length ? `；失败：${summary.failed.map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push('');
  lines.push('> 口径：每一配置都用同一个 `selectBySeams`；本工具**先跑原 B3**，再只把当前这一步的');
  lines.push('> `replay` / `grid` / `catalog` / `rows` 交给 D2/D3/D4 得到新决策，原选择原样返回 C 管线。');
  lines.push('> 七次选择全部完成后，才从 C 报告 join 真值指标；`metrics` / `covered` / `target` 均为严格事后字段。');
  lines.push('> 新决策只允许是「旧行 eligible + 物理可行的 split」或 `null`（撤回 `replay.selected`），且选中模型必须通过双审计。');
  lines.push('');

  lines.push('## 逐配置：原、新选择与四指标（Δ 相对无补拍生产基线 `replay.selected`）');
  lines.push('');
  lines.push('| 样本 | 配置 | 分支 | 选择 | 零件F1 | 连接F1 | 颜色 | 位置 | Δ零件F1 | Δ连接F1 | Δ颜色 | Δ位置 | 相较生产基线 |');
  lines.push('|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | **失败** | — | — | — | — | — | — | — | — | — | — | — |`);
      continue;
    }
    for (const c of s.configurations) {
      for (const branchKey of ['original', 'proposed']) {
        const branch = c[branchKey];
        if (branchKey === 'proposed' && !branch) {
          lines.push(`| \`${escapeCell(s.id)}\` | \`${c.key}\` | 新 | （trace-only，不产生新决策） | — | — | — | — | — | — | — | — | — |`);
          continue;
        }
        const label = branchKey === 'original' ? '原(B3)' : '新(18-D)';
        const verdict = branch.regressed.length ? `**退化**：${branch.regressed.map((k) => METRIC_LABEL[k]).join('、')}`
          : (METRIC_KEYS.every((k) => branch.delta?.[k] === 0) ? '持平' : '无退化');
        lines.push(`| \`${escapeCell(s.id)}\` | \`${c.key}\` | ${label} | ${selectionText(branch)} | `
          + `${orderKeys(branch.metrics).join(' | ')} | ${orderDelta(branch.delta).join(' | ')} | ${verdict} |`);
      }
    }
  }
  lines.push('');
  lines.push('- `弃权（保持生产）` = `selectedId: null`，分数按定义等于生产基线、差值为 0，**不是提升**。');
  lines.push('- `**退化**`：该分支任一指标严格低于无补拍生产基线；原支也可能退化，不隐藏。');
  lines.push('');

  if (!report.traceOnly) {
    lines.push('## 新旧排序对照（新 − 原）');
    lines.push('');
    lines.push('| 样本 | 配置 | 原选择 | 新选择 | previousId | 翻转 | Δ零件F1 | Δ连接F1 | Δ颜色 | Δ位置 | 新决策理由 | 双审计 |');
    lines.push('|---|---|---|---|---|---|---:|---:|---:|---:|---|---|');
    for (const s of okSamples) {
      for (const c of s.configurations) {
        const p = c.proposed;
        const flipped = (c.original.selectedId ?? null) !== (p.selectedId ?? null) ? '是' : '否';
        lines.push(`| \`${escapeCell(s.id)}\` | \`${c.key}\` | ${selectionText(c.original)} | ${selectionText(p)} | `
          + `${p.previousId ? `\`${escapeCell(p.previousId)}\`` : '—'} | ${flipped} | `
          + `${orderDelta(p.deltaVsOriginal).join(' | ')} | \`${escapeCell(String(p.reason).slice(0, 80))}\` | `
          + `${p.audit ? (p.audit.ok ? '通过' : `**未通过**：${escapeCell(p.audit.errors.join(','))}`) : '—（弃权，无新模型）'} |`);
      }
    }
    lines.push('');
    lines.push('- `previousId` 为同一分支上一步的**新**决策；0 张配置是 fixed / recommended 两支的共同起点，弃权不当作已有选择。');
    lines.push('');
  }

  lines.push('## 退化披露');
  lines.push('');
  const regressions = summary.regressions ?? [];
  if (!regressions.length) {
    lines.push(`- 没有任何分支指标低于无补拍生产基线（${report.traceOnly ? '只含原支' : '原、新两支都算'}）。`);
  } else {
    for (const r of regressions) {
      lines.push(`- \`${r.sample}\` / \`${r.key}\` / ${r.branch === 'original' ? '原(B3)' : '新(18-D)'}：`
        + `低于生产基线的指标 ${r.metrics.map((k) => METRIC_LABEL[k]).join('、')}`);
    }
  }
  lines.push('');

  lines.push(`## ${TRACE_CONFIG} 覆盖且 target 的候选归因（严格事后）`);
  lines.push('');
  lines.push(`- 「覆盖」取 C 的 \`coverage.actual.coveredIds\`（实测几何覆盖），「target」取 C 的 \`targets.ids\``);
  lines.push('  （物理可行 split 且 Part-only 与连接**同时**高于真值基线）。二者交集才是本节口径，');
  lines.push('  **不能把所有可选候选当成目标**。');
  lines.push(`- 合计 ${fmt(summary.coveredTarget, 0)} 个候选（覆盖 ∩ target）；其中原 B3 标 eligible 的 ${fmt(summary.originalEligibleAmongCoveredTarget, 0)} 个，`
    + `被拒 ${fmt(summary.originalRejectedAmongCoveredTarget, 0)} 个。`);
  lines.push('');
  lines.push('| 样本 | 覆盖∩target | 原 eligible | 原 eligible 落选 | 原选中（子集内） | 原 B3 本次选择 | 原 B3 拒因分布 |');
  lines.push('|---|---:|---:|---:|---:|---|---|');
  for (const s of okSamples) {
    const t = s.trace;
    lines.push(`| \`${escapeCell(s.id)}\` | ${fmt(t.coveredTarget, 0)} | ${fmt(t.original.eligible, 0)} | `
      + `${fmt(t.original.eligibleLost, 0)} | ${fmt(t.original.selected, 0)} | `
      + `${t.original.selectedId === null ? '弃权（保持生产）' : `\`${escapeCell(t.original.selectedId)}\``} | `
      + `${Object.keys(t.original.reasonCounts).length ? `\`${escapeCell(JSON.stringify(t.original.reasonCounts))}\`` : '（无）'} |`);
  }
  lines.push('');
  lines.push('- 「原选中（子集内）」= 原 B3 的 `selectedId` **且**落在「覆盖 ∩ target」内；若 B3 选中了子集之外的候选，');
  lines.push('  这里为 0，并在一旁列出本次实际选择。弃权同样不是「选中」。');
  lines.push('');
  if (!report.traceOnly) {
    lines.push('| 样本 | 新选中（子集内） | 新判据排名落选 | 新判据拒因 | 新决策本次选择 | 新拒因分布 |');
    lines.push('|---|---:|---:|---:|---|---|');
    for (const s of okSamples) {
      const p = s.trace.proposed ?? {};
      lines.push(`| \`${escapeCell(s.id)}\` | ${fmt(p.selected, 0)} | ${fmt(p.rankedLost, 0)} | ${fmt(p.rejectedByNew, 0)} | `
        + `${p.selectedId ? `\`${escapeCell(p.selectedId)}\`` : '弃权（保持生产）'} | `
        + `${Object.keys(p.reasonCounts ?? {}).length ? `\`${escapeCell(JSON.stringify(p.reasonCounts))}\`` : '（无）'} |`);
    }
    lines.push('');
    lines.push('- 同口径：「新选中（子集内）」只数落在「覆盖 ∩ target」内的新选择；子集之外的选择列在「新决策本次选择」。');
    lines.push('')
  }
  lines.push('逐条明细（每条只在 `覆盖 ∩ target` 内判定，拒因与排名落选分列）：');
  lines.push('');
  for (const s of okSamples) {
    const config = s.configurations.find((c) => c.key === TRACE_CONFIG);
    const outcomes = config?.outcomes;
    if (!outcomes) continue;
    lines.push(`### \`${s.id}\`（${outcomes.universe} 条）`);
    lines.push('');
    if (!outcomes.universe) { lines.push('- 该样本没有「覆盖 ∩ target」的候选。'); lines.push(''); continue; }
    lines.push('| 候选 | 原 eligible | 原 B3 拒因 | 原结论 | 新结论 |');
    lines.push('|---|---|---|---|---|');
    const pickedOriginal = new Set(outcomes.original.selected);
    const lostOriginal = new Set(outcomes.original.eligibleLost);
    const rejectedOriginal = new Map(outcomes.original.rejectedByB3.map((r) => [r.id, r.reason]));
    const pickedNew = new Set(outcomes.proposed?.selected ?? []);
    const lostNew = new Set(outcomes.proposed?.rankedLost ?? []);
    const rejectedNew = new Map((outcomes.proposed?.rejectedByNew ?? []).map((r) => [r.id, r.reason]));
    const rows = config.rows.filter((r) => r.covered && r.target);
    for (const row of rows) {
      const origVerdict = pickedOriginal.has(row.id) ? '**选中**'
        : lostOriginal.has(row.id) ? 'eligible 排名落选'
          : `B3 拒选：${escapeCell(rejectedOriginal.get(row.id) ?? (row.reason || 'unspecified'))}`;
      const newVerdict = report.traceOnly ? '—（trace-only）'
        : pickedNew.has(row.id) ? '**选中**'
          : lostNew.has(row.id) ? '新排名落选'
            : `新判据拒绝：${escapeCell(rejectedNew.get(row.id) ?? 'not-ranked')}`;
      lines.push(`| \`${escapeCell(row.id)}\` | ${row.eligible ? '是' : '否'} | ${escapeCell(row.reason || '—')} | ${origVerdict} | ${newVerdict} |`);
    }
    lines.push('');
  }

  lines.push('## 逐样本明细');
  lines.push('');
  for (const s of samples) {
    lines.push(`### \`${s.id}\``);
    lines.push('');
    if (s.ok !== true) { lines.push(`- **失败**：${s.error}`); lines.push(''); continue; }
    const src = s.source ?? {};
    if (src.photos) lines.push(`- 来源：\`${src.photos}\` / \`${src.dir ?? '—'}\`；尺寸 \`${src.dimsText ?? '—'}\`；性质 ${src.nature ?? src.note ?? '—'}`);
    lines.push(`- 候选 ${fmt(s.counts?.total, 0)}（物理可行 ${fmt(s.counts?.valid, 0)}）；target ${fmt(s.targets?.count, 0)}；`
      + `生产基线 Part-only ${fmt(s.production.partOnly)} / 连接 ${fmt(s.production.connection)}`);
    for (const c of s.configurations) {
      const extra = (c.extraPoses ?? []).map((p) => `${p.photoId}(az=${p.az},el=${p.el})`).join('、') || '—';
      lines.push(`- \`${c.key}\`：追加 ${c.views?.extra ?? 0} 张（${escapeCell(extra)}）；覆盖 ${fmt(c.coverage?.actual?.covered, 0)}/${fmt(c.coverage?.actual?.total, 0)}；`
        + `覆盖∩target ${fmt(c.coverageTarget?.coveredTarget, 0)}；原选择 ${selectionText(c.original)}${c.proposed ? `；新选择 ${selectionText(c.proposed)}` : ''}`);
    }
    lines.push('');
  }

  lines.push('## 失败样本');
  lines.push('');
  if (!(summary.failed ?? []).length) lines.push('- 无。');
  else for (const id of summary.failed) lines.push(`- \`${id}\`：${samples.find((s) => s.id === id)?.error ?? '—'}`);
  lines.push('');
  lines.push('## 离线口径与局限');
  lines.push('');
  for (const note of report.offlineLimits ?? OFFLINE_LIMITS) lines.push(`- ${note}`);
  lines.push('');
  return `${lines.join('\n')}\n`;
}

/** 终端摘要（简短，明细在 JSON / Markdown）。 */
export function formatStdoutSummary(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const summary = report.summary ?? {};
  const lines = [];
  lines.push(`Phase 18-D 补拍排序对照${report.traceOnly ? '（--trace-only：只统计原算法）' : ''}：${(report.models ?? []).join(' / ')}`);
  lines.push(`- 成功 ${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + ((summary.failed ?? []).length ? `；失败：${summary.failed.join('、')}` : ''));
  lines.push(`- ${TRACE_CONFIG} 覆盖 ∩ target：${fmt(summary.coveredTarget, 0)} 个，原 eligible ${fmt(summary.originalEligibleAmongCoveredTarget, 0)} 个`
    + `，原 B3 拒因 ${JSON.stringify(summary.originalRejectionReasons ?? {})}`);
  if (!report.traceOnly && summary.proposed) {
    lines.push(`- 新支：选中 ${summary.proposed.selected}，排名落选 ${summary.proposed.rankedLost}，新判据拒因 ${summary.proposed.rejectedByNew}`);
  }
  lines.push(`- 低于生产基线的分支：${(summary.regressions ?? []).length} 处`);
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
    fs.writeFileSync(target, formatRankingMarkdown(report), 'utf8');
    written.push(target);
  }
  return written;
}

// ── CLI ─────────────────────────────────────────────────────────────────────

/** 取出本工具独有的 `--trace-only`，其余交给 C 的参数解析（未知参数仍然显式报错）。 */
export function splitTraceOnly(argv = []) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  return { traceOnly: list.includes('--trace-only'), rest: list.filter((a) => a !== '--trace-only') };
}

function commandOf(args, traceOnly) {
  const parts = ['node', 'tools/eval-retake-ranking.mjs', '--suite'];
  if (traceOnly) parts.push('--trace-only');
  if (args.models?.length) parts.push('--models', args.models.join(','));
  if (args.json) parts.push('--json', args.json);
  if (args.md) parts.push('--md', args.md);
  return parts.join(' ');
}

const isMain = () => Boolean(process.argv[1])
  && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain()) {
  try {
    const { traceOnly, rest } = splitTraceOnly(process.argv.slice(2));
    const args = parseCliArgs(rest);
    if (args.help) {
      process.stdout.write(USAGE);
    } else {
      if (!args.suite) throw new Error('缺少 --suite：本工具只支持七配置离线对照模式（见 --help）');
      const report = await runRankingEval({ models: args.models, traceOnly, command: commandOf(args, traceOnly) });
      assertNoHeavy(report, REPORT_SCHEMA);
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-retake-ranking: ${String(err?.message ?? err)}`);
    process.exitCode = 2;
  }
}
