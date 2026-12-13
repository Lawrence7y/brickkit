#!/usr/bin/env node
/**
 * @fileoverview Phase 18-B 离线 A/B 评测 CLI：把 Phase 18-B 的「砖缝证据选择器」当成
 * **生产链路的替换臂**离线跑一遍，和 Phase 17-G 的生产单步选择做同输入 A/B 对比，
 * 输出可机读 JSON 与中文 Markdown 汇总。
 *
 * ## 它回答什么问题
 *
 * A = 生产 `searchStructure` 实际选中的模型（`replay.selected`）；B = 砖缝选择器
 * `selectedId` 指向的那个**完整候选**；`selectedId === null` 表示选择器**弃权**，B 保持 A。
 * 两者用同一真值、同一目录独立评分，逐指标看差值。
 *
 * ## 三条诚实性铁律
 *
 * · **选择在前，真值在后**：每个样本的顺序是「诊断（只读照片 + 声明尺寸）→ 重放候选 →
 *   仅凭几何与照片选择 B → 审计 B → **才读真值** → 独立评分」。真值、18-A 旧报告或任何
 *   `out/` 产物都不参与选择；选择器只能看到 `replay` / `catalog` / `grid` 与注入的两个
 *   像素测量函数。测试用调用日志钉住这个顺序。
 * · **不复算指标**：A 的指标取 `scoreReplay(...).selected`，B 与候选的指标取
 *   `scoreReplay(...).candidates[].metrics`，本工具**不再**调用任何评分实现、不二次取整。
 * · **判据 / 对齐异常必须失败**：Visual Hull 缺失或降级、重放回包不符接口、重放改写了输入
 *   基线、选择器 rows 与候选不是一一对应、`selectedId` 不在候选里 / 未标 eligible / 物理不可行、
 *   实际 B 的双审计（结构错误、多连通、新增结构告警）不通过、候选与基线件数不守恒——任一出现
 *   即记该样本失败并让退出码非 0。**没有提升**相反是正常输出，不改退出码。
 *
 * ## 模块边界（运行时动态 import + 测试注入）
 *
 * 三个 Phase 18-B 模块由其它任务并行实现，本 CLI 只在**函数内**动态 `import`：
 * `./seam-selection.mjs`（`selectBySeams`）、`./seam-visibility.mjs`（`inspectCandidateSeams`）、
 * `./seam-profile.mjs`（`measureSeamProfile`）。三者缺席时报 `MODULE_MISSING`（退出码 2），
 * 缺一个都不会被静默当成「弃权」。
 *
 * ## 用法
 *
 *   node tools/eval-seam-selection.mjs --suite --json out/phase18b/report.json --md out/phase18b/report.md
 *   node tools/eval-seam-selection.mjs --suite --models lantern,cottage --json out/phase18b/report.json
 *   node tools/eval-seam-selection.mjs --help
 *
 * 只写 `--json` / `--md` 指定的文件（必要时创建父目录），不碰其它文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { validate } from '../src/core/core.js';
import {
  ROOT, METRIC_KEYS, SUITE_MODELS,
  parseCliArgs, selectSpecs, diagnoseSample, loadSuiteCatalog,
  validateVisualHull, validateReplay, validateScore, assertBaselineUnchanged,
  partSignature, stripHeavy, assertNoHeavy, readJSON,
} from './eval-candidate-reachability.mjs';

export { ROOT, METRIC_KEYS, SUITE_MODELS, selectSpecs, diagnoseSample, loadSuiteCatalog,
  validateVisualHull, parseCliArgs };

export const REPORT_SCHEMA = 'brickkit-phase18-seam-eval/1';

/** 必须同时就位的三个 18-B 模块（文件名 → 导出函数名）。 */
export const SEAM_MODULES = Object.freeze([
  Object.freeze({ file: 'seam-selection.mjs', export: 'selectBySeams' }),
  Object.freeze({ file: 'seam-visibility.mjs', export: 'inspectCandidateSeams' }),
  Object.freeze({ file: 'seam-profile.mjs', export: 'measureSeamProfile' }),
]);

/** 与 `tools/candidate-replay.mjs` 同口径的双审计开关（接缝审计 + 运动/重力审计）。 */
export const AUDIT = Object.freeze({ seamAudit: true, motionAudit: true });

/**
 * 允许出现在候选模型上的告警码：`format` 与 `step-order` 是基线固有的装配序/格式告警，
 * 换成「保留并披露」而不是判失败；再加上基线本次已存在的全部告警码。其余任何新告警码
 * （含全部接缝审计码）都算「实际 B 引入了新问题」→ 样本失败。
 */
export const BASELINE_WARNING_CODES = Object.freeze(['format', 'step-order']);

/** 选择器可以给出的两种缝变化方向。 */
export const GROUP_CHANGES = Object.freeze(['new', 'gone']);
/** `inspectCandidateSeams` 的原始观测状态。 */
export const OBSERVATION_STATES = Object.freeze(['strong', 'flat', 'unclear', 'unusable']);
/** `measureSeamProfile` 的结论状态。 */
export const PROFILE_STATES = Object.freeze(['seam', 'flat', 'unclear', 'unusable']);

/**
 * 每条候选在 JSON 里保留的**原始观测**上限。取值 = B1 单步候选可能产生的上限：
 * 每条候选最多 `(96 新增缝 + 48 消失缝) × 8 机位 = 1152` 条观测。因此实际运行**不截断**，
 * 逐机位观测与像素测量结论完整保留，漏选原因可以逐条核对。
 *
 * 这里保留上限只为防御异常巨量输出：真触发时逐组写 `omitted` 与 `observationsTruncated`，
 * 并且同一条候选的状态 / 测量结论计数（`stateCounts` / `profileCounts`）**始终完整**。
 */
export const MAX_OBS_PER_ROW = (96 + 48) * 8;

/** Markdown 逐候选表上限：完整逐候选明细在 JSON。 */
export const MD_CANDIDATE_LIMIT = 30;

/**
 * 18-A 的参照数字：三个样本里「Part-only 与连接双指标同时严格提升、且物理可行」的候选
 * 合计 60（lantern 17 / cottage 30 / mecha 13）。本工具用它做**自检锚点**，逐候选从
 * `scoreReplay` 的 `metrics` 现场重算并对照；数字不符就写进报告，不静默忽略。
 */
export const PHASE18A_BOTH_IMPROVED_VALID = Object.freeze({ lantern: 17, cottage: 30, mecha: 13, total: 60 });

/**
 * 离线口径声明（JSON 与 Markdown 同源）。这里明确写下**不能声称**的事：弃权和离线上限
 * 都不是自动提分。
 */
export const OFFLINE_LIMITS = Object.freeze([
  'A 是生产 Phase 17-G 单步候选搜索的实际选择（replay.selected），B 是砖缝选择器给出的候选或「维持 A」；本工具只做同一输入下的离线 A/B 对比。',
  '选择只使用照片像素与几何（replay / catalog / grid + 注入的缝诊断与像素测量）；真值在选择完成之后才读取，仅供独立评分。',
  '离线评测会把生产照片证据阶段过滤掉的候选也交给选择器；「可选」不等于「生产会采纳」，也不等于重建精度提升。',
  '选择器弃权（selectedId = null）是正常输出，此时 B 与 A 完全同分，差值 0；本工具绝不把弃权或离线上限说成自动提分。',
]);

export const USAGE = `Phase 18-B 离线砖缝选择 A/B 评测 CLI

用法：
  node tools/eval-seam-selection.mjs --suite [--models <ids>] [--json <path>] [--md <path>] [--pretty]
  node tools/eval-seam-selection.mjs --help

参数：
  --suite            必选。跑离线 A/B 套件（唯一模式）。
  --models <ids>     可选。逗号分隔的子集，已知 id：${SUITE_MODELS.map((m) => m.id).join(', ')}。
                     省略 = 全部三个样本；显式空集（如 --models ""）会报错。
  --json <path>      可选。写机读报告（含逐候选缝诊断与指标，不含模型、网格、像素）。
  --md <path>        可选。写中文 Markdown 汇总。
  --pretty           可选。JSON 缩进 2 空格（默认也是 2 空格；保留旗标仅为显式表达）。
  --help, -h         打印本帮助并退出 0。

退出码：
  0  跑完且每个样本都成功选择并评分（B 未超过 A 也是 0）
  1  跑完但有样本输入无效 / 选择判据不符 / 双审计或评分失败
  2  参数错误、18-B 模块缺失等运行失败

口径：
  - 诊断只用照片 + 声明尺寸（partAccurate:true，无 BOM、无提示），与 18-A 同尺寸同输入。
  - 每样本：诊断 → 重放 → 仅凭几何与照片选择 B → 审计 B → 读真值 → 独立评分。
  - A = replay.selected；B = selectedId 指向的完整候选；selectedId 为 null 时 B 保持 A。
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

function hasColorViews(grid) {
  return Array.isArray(grid?.colorViews) && grid.colorViews.some((v) => v && v.colorImg);
}

/** 按原因计数（reason 为空/空白归入 unspecified），用于「拒因分布」。 */
export function reasonCounts(rows = []) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row?.eligible === true) continue;
    const reason = String(row?.reason ?? '').trim() || 'unspecified';
    map.set(reason, (map.get(reason) || 0) + 1);
  }
  const out = {};
  for (const reason of [...map.keys()].sort()) out[reason] = map.get(reason);
  return out;
}

// ── 选择器回包校验（只校验形状，不重写他人实现）──────────────────────────────

function failSelection(sampleId, msg) {
  throw new Error(`样本 ${sampleId} 的砖缝选择结果无效：${msg}`);
}

/** 把一条观测压成报告允许的字段；不可用状态必须 frame:null（由选择器保证，这里只核对）。 */
export function slimObservation(observation, sampleId = 'sample') {
  if (!isPlainObject(observation)) failSelection(sampleId, '观测不是对象');
  const { photoId, dir, state, why, profile } = observation;
  if (typeof photoId !== 'string' || !photoId) failSelection(sampleId, `观测缺少 photoId（收到 ${JSON.stringify(photoId)}）`);
  if (!isXYZ(dir)) failSelection(sampleId, `观测 ${photoId} 的 dir 不是三元数值向量`);
  if (!OBSERVATION_STATES.includes(state)) failSelection(sampleId, `观测 ${photoId} 的 state 不在 ${OBSERVATION_STATES.join('/')}：${String(state)}`);
  if (typeof why !== 'string') failSelection(sampleId, `观测 ${photoId} 的 why 不是字符串`);
  const slim = { photoId, dir: [dir[0], dir[1], dir[2]], state, why, profile: null };
  if (profile !== null && profile !== undefined) {
    if (!isPlainObject(profile)) failSelection(sampleId, `观测 ${photoId} 的 profile 既不是 null 也不是对象`);
    if (!PROFILE_STATES.includes(profile.state)) failSelection(sampleId, `观测 ${photoId} 的 profile.state 不在 ${PROFILE_STATES.join('/')}：${String(profile.state)}`);
    if (!isFiniteNumber(profile.score)) failSelection(sampleId, `观测 ${photoId} 的 profile.score 不是有限数`);
    if (typeof profile.reason !== 'string') failSelection(sampleId, `观测 ${photoId} 的 profile.reason 不是字符串`);
    if (!(profile.offsetPx === null || profile.offsetPx === undefined || isFiniteNumber(profile.offsetPx))) {
      failSelection(sampleId, `观测 ${photoId} 的 profile.offsetPx 既不是 null 也不是有限数`);
    }
    slim.profile = {
      state: profile.state,
      score: profile.score,
      reason: profile.reason,
      offsetPx: isFiniteNumber(profile.offsetPx) ? profile.offsetPx : null,
    };
  }
  // 状态与测量结论不强制绑定：`inspectCandidateSeams` 的观测状态与 `measureSeamProfile` 的结论
  // 各自由 B1 / B2 定义，本工具只核对两者的取值在枚举内、以及 profile 形状合法。
  return slim;
}

/** 把一条候选的缝诊断压成报告字段：观测数受 MAX_OBS_PER_ROW 限制，超出只记 omitted 与总数。 */
export function slimSeamRow(row, sampleId = 'sample') {
  const groups = Array.isArray(row?.groups) ? row.groups : [];
  const stateCounts = {};
  const profileCounts = {};
  let budget = MAX_OBS_PER_ROW;
  let observationCount = 0;
  const slimGroups = groups.map((group, gi) => {
    if (!isPlainObject(group)) failSelection(sampleId, `groups[${gi}] 不是对象`);
    if (typeof group.key !== 'string' || !group.key) failSelection(sampleId, `groups[${gi}].key 不是非空字符串`);
    if (!GROUP_CHANGES.includes(group.change)) failSelection(sampleId, `groups[${gi}].change 不在 ${GROUP_CHANGES.join('/')}：${String(group.change)}`);
    if (!Array.isArray(group.observations)) failSelection(sampleId, `groups[${gi}].observations 不是数组`);
    const observations = [];
    let omitted = 0;
    for (const observation of group.observations) {
      observationCount++;
      // 计数始终完整；只有在预算内才保留原始明细。
      const slimObs = slimObservation(observation, sampleId);
      stateCounts[slimObs.state] = (stateCounts[slimObs.state] || 0) + 1;
      const p = slimObs.profile === null ? "none" : slimObs.profile.state;
      profileCounts[p] = (profileCounts[p] || 0) + 1;
      if (budget <= 0) { omitted++; continue; }
      observations.push(slimObs);
      budget--;
    }
    const slim = { key: group.key, change: group.change, observations };
    if (omitted) slim.omitted = omitted;
    return slim;
  });
  const out = {
    eligible: row.eligible === true,
    reason: String(row.reason ?? ''),
    score: row.score,
    groups: slimGroups,
    observationCount,
    stateCounts,
    profileCounts,
  };
  if (observationCount > MAX_OBS_PER_ROW) out.observationsTruncated = true;
  return out;
}

/**
 * 校验 `selectBySeams` 的回包：`rows` 必须与 `replay.candidates` **一一对应**，`selectedId`
 * 必须是 `null` 或某个候选 id，且该候选的行标 eligible、候选本身物理可行。
 */
export function validateSeamSelection(selection, replay, sampleId = 'sample') {
  if (!isPlainObject(selection)) failSelection(sampleId, '选择器没有返回对象');
  const { selectedId, rows } = selection;
  if (!Array.isArray(rows)) failSelection(sampleId, 'rows 不是数组');
  const candidates = Array.isArray(replay?.candidates) ? replay.candidates : [];
  if (rows.length !== candidates.length) {
    failSelection(sampleId, `rows 与候选不是一一对应（rows=${rows.length}，候选=${candidates.length}）`);
  }
  const candidateIds = new Set(candidates.map((c) => c.id));
  const seen = new Set();
  for (const [i, row] of rows.entries()) {
    if (!isPlainObject(row)) failSelection(sampleId, `rows[${i}] 不是对象`);
    if (typeof row.id !== 'string' || !row.id) failSelection(sampleId, `rows[${i}].id 不是非空字符串`);
    if (!candidateIds.has(row.id)) failSelection(sampleId, `rows[${i}].id ${row.id} 不在候选里（rows 必须覆盖全部候选）`);
    if (seen.has(row.id)) failSelection(sampleId, `rows 里 id 重复：${row.id}`);
    seen.add(row.id);
    if (typeof row.eligible !== 'boolean') failSelection(sampleId, `rows[${i}]（${row.id}）.eligible 不是布尔值`);
    if (typeof row.reason !== 'string') failSelection(sampleId, `rows[${i}]（${row.id}）.reason 不是字符串`);
    if (!isFiniteNumber(row.score)) failSelection(sampleId, `rows[${i}]（${row.id}）.score 不是有限数`);
    if (!Array.isArray(row.groups)) failSelection(sampleId, `rows[${i}]（${row.id}）.groups 不是数组`);
    slimSeamRow(row, sampleId); // 顺带校验组/观测/测量的形状与状态自洽
  }
  if (!(selectedId === null || (typeof selectedId === 'string' && selectedId))) {
    failSelection(sampleId, `selectedId 必须是 null 或非空候选 id，收到 ${JSON.stringify(selectedId)}`);
  }
  if (selectedId !== null) {
    const row = rows.find((r) => r.id === selectedId);
    if (!row) failSelection(sampleId, `selectedId ${selectedId} 不在 rows 里`);
    if (row.eligible !== true) failSelection(sampleId, `selectedId ${selectedId} 的行未标 eligible（选中者必须可选）`);
    const candidate = candidates.find((c) => c.id === selectedId);
    if (candidate?.physical?.valid !== true) failSelection(sampleId, `selectedId ${selectedId} 的候选 physical.valid 不为 true`);
  }
  return selection;
}

/**
 * 实际 B 的双审计：`validate`（接缝审计 + 运动审计）、单连通、无结构错误码、
 * 除基线固有告警（format / step-order 及基线本次已有的告警码）外不得新增告警。
 */
export function auditModel({ model, catalog, baselineWarnings = null, sampleId = 'sample' }) {
  const report = validate(model, catalog, AUDIT);
  const errors = [...new Set((report.errors || []).map((e) => e.code))];
  const warnings = {};
  for (const w of report.warnings || []) warnings[w.code] = (warnings[w.code] || 0) + 1;
  const allowed = new Set([...BASELINE_WARNING_CODES, ...Object.keys(baselineWarnings || {})]);
  const newWarningCodes = [...new Set(Object.keys(warnings).filter((code) => !allowed.has(code)))].sort();
  const components = Number.isSafeInteger(report.stats?.connectedComponents)
    ? report.stats.connectedComponents : null;
  const reasons = [...errors];
  if (components !== null && components !== 1) reasons.push(`disconnected(${components})`);
  for (const code of newWarningCodes) reasons.push(`new-warning:${code}`);
  return {
    ok: reasons.length === 0,
    sampleId,
    errors,
    connectedComponents: components,
    warnings,
    newWarningCodes,
    reasons,
  };
}

/**
 * 选择器与实际 B 的「对齐」检查：候选模型必须恰好是「基线去掉 removedIds + 加上 addedIds」。
 * 件数不守恒或 id 对不上，说明选择行与模型没对齐（或重放器回了别的候选），必须失败。
 */
export function assertCandidateAlignsWithBaseline(baseline, candidate, sampleId = 'sample') {
  const bad = (msg) => { throw new Error(`样本 ${sampleId} 的候选 ${candidate?.id ?? '—'} 与基线未对齐：${msg}`); };
  const removed = new Set(candidate?.removedIds || []);
  const added = candidate?.addedIds || [];
  const baselineParts = Array.isArray(baseline?.parts) ? baseline.parts : [];
  const parts = Array.isArray(candidate?.model?.parts) ? candidate.model.parts : [];
  const kept = baselineParts.filter((p) => !removed.has(p.id));
  const expected = kept.length + added.length;
  if (parts.length !== expected) bad(`件数不守恒（保留 ${kept.length} + 新增 ${added.length} = ${expected}，实际 ${parts.length}）`);
  const ids = new Set(parts.map((p) => p.id));
  const missing = kept.filter((p) => !ids.has(p.id)).map((p) => p.id);
  if (missing.length) bad(`removedIds 之外的基线件在候选模型里消失：${missing.slice(0, 5).join(', ')}`);
  const absent = added.filter((id) => !ids.has(id));
  if (absent.length) bad(`addedIds 声明的件在候选模型里不存在：${absent.slice(0, 5).join(', ')}`);
  return true;
}

// ── 动态加载 18-B 模块 ───────────────────────────────────────────────────────

/**
 * 在**函数内**动态加载三个 18-B 模块。只把「文件不存在」归为缺模块（`MODULE_MISSING`）；
 * 文件存在但 import 内部出错或导出名不符，原样报错，绝不伪装成「模块没写」。
 */
export async function loadSeamModules({ dir = path.dirname(fileURLToPath(import.meta.url)) } = {}) {
  const loaded = {};
  const missing = [];
  for (const { file, export: name } of SEAM_MODULES) {
    const target = path.join(dir, file);
    if (!fs.existsSync(target)) { missing.push(file); continue; }
    const mod = await import(pathToFileURL(target).href);
    if (typeof mod[name] !== 'function') {
      throw new Error(`${file} 没有导出函数 ${name}（Phase 18-B 模块接口不符）`);
    }
    loaded[name] = mod[name];
  }
  if (missing.length) {
    const err = new Error(`缺少 Phase 18-B 模块 ${missing.join('、')}（目录 ${dir}）；`
      + '离线 A/B 评测需要 seam-selection.mjs、seam-visibility.mjs、seam-profile.mjs 同时就位');
    err.code = 'MODULE_MISSING';
    throw err;
  }
  return loaded;
}

/**
 * 把三个模块函数按 `selectBySeams` 的契约接到一起：两个测量函数**直接转发**给选择器，
 * 本 CLI 不参与排序、不缓存、不读真值。单独导出以便测试核对注入的实参。
 */
export function bindSeamSelect({ selectBySeams, inspectCandidateSeams, measureSeamProfile }) {
  for (const [key, fn] of Object.entries({ selectBySeams, inspectCandidateSeams, measureSeamProfile })) {
    if (typeof fn !== 'function') throw new Error(`接线缺少函数 ${key}`);
  }
  return ({ replay, catalog, grid }) => selectBySeams({
    replay, catalog, grid, inspectCandidateSeams, measureSeamProfile,
  });
}

async function defaultDeps() {
  const mods = await loadSeamModules();
  return {
    diagnoseSample,
    replayCandidates: (await import('./candidate-replay.mjs')).replayCandidates,
    scoreReplay: (await import('./candidate-metrics.mjs')).scoreReplay,
    selectBySeams: bindSeamSelect(mods),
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

function buildSample({ spec, diagnosis, replay, selection, score, audit, baselineWarnings }) {
  const rowsById = new Map(selection.rows.map((r) => [r.id, r]));
  const scoredById = new Map(score.candidates.map((c) => [c.id, c]));
  const production = metricsOf(score.selected);
  const picked = selection.selectedId === null ? null : scoredById.get(selection.selectedId);
  const experiment = metricsOf(picked ? picked.metrics : score.selected);
  const slimById = new Map(selection.rows.map((r) => [r.id, slimSeamRow(r, spec.id)]));
  const tally = (key) => {
    const map = new Map();
    for (const row of slimById.values()) {
      for (const [k, n] of Object.entries(row[key] || {})) map.set(k, (map.get(k) || 0) + n);
    }
    const out = {};
    for (const k of [...map.keys()].sort()) out[k] = map.get(k);
    return out;
  };
  const candidates = score.candidates.map((c) => {
    const bothImprovedValid = c.physical?.valid === true
      && c.metrics.partOnly > score.baseline.partOnly
      && c.metrics.connection > score.baseline.connection;
    return {
      id: c.id,
      kind: c.kind,
      removedIds: [...c.removedIds],
      addedIds: [...c.addedIds],
      evidence: { ...c.evidence },
      physical: { valid: c.physical.valid, reasons: [...c.physical.reasons] },
      metrics: metricsOf(c.metrics),
      improved: c.improved,
      validImproved: c.validImproved,
      missed: c.missed,
      bothImprovedValid,
      seam: slimById.get(c.id) ?? null,
    };
  });
  const chosenRow = selection.selectedId === null ? null : rowsById.get(selection.selectedId);
  const reference = candidates.filter((c) => c.bothImprovedValid);
  const referenceEligible = reference.filter((c) => c.seam.eligible);
  const counts = score.counts || {};
  return {
    id: spec.id,
    ok: true,
    source: sourceOf(spec),
    diagnosis,
    // 生产 search 统计（attempted/examined/accepted/rejected/regions），用于说明 A 的来源。
    search: stripHeavy(replay.search),
    production: { id: null, label: 'A（生产单步选择 replay.selected）', metrics: production },
    experiment: {
      selectedId: selection.selectedId,
      abstained: selection.selectedId === null,
      label: 'B（砖缝选择器）',
      metrics: experiment,
      target: selection.selectedId === null ? null : {
        id: selection.selectedId,
        eligible: chosenRow?.eligible === true,
        reason: chosenRow?.reason ?? '',
        score: chosenRow?.score ?? null,
        physicalValid: picked?.physical?.valid === true,
        kind: picked?.kind ?? null,
      },
    },
    delta: deltaOf(production, experiment),
    gain: {
      partOnly: isFiniteNumber(experiment.partOnly) && isFiniteNumber(production.partOnly)
        ? experiment.partOnly > production.partOnly : false,
      connection: isFiniteNumber(experiment.connection) && isFiniteNumber(production.connection)
        ? experiment.connection > production.connection : false,
    },
    baseline: { ...score.baseline },
    counts: { ...score.counts },
    rejections: { ...score.rejections },
    seam: {
      rows: selection.rows.length,
      eligible: selection.rows.filter((r) => r.eligible === true).length,
      rejectionReasons: reasonCounts(selection.rows),
      groups: selection.rows.reduce((acc, r) => acc + (Array.isArray(r.groups) ? r.groups.length : 0), 0),
      observations: selection.rows.reduce((acc, r) => acc + (Array.isArray(r.groups)
        ? r.groups.reduce((n, g) => n + g.observations.length, 0) : 0), 0),
      // 全部候选的观测状态 / 测量结论计数（完整；逐行原始明细按上限截断但计数不截断）。
      stateCounts: tally('stateCounts'),
      profileCounts: tally('profileCounts'),
      rowsTruncated: [...slimById.values()].filter((r) => r.observationsTruncated === true).length,
    },
    audit: {
      baselineWarnings,
      applied: audit,
    },
    phase18a: {
      // 18-A 参照集：双指标提升且物理可行；本样本内的 id 逐一列出，便于与 18-A 对照。
      bothImprovedValid: reference.length,
      expected: PHASE18A_BOTH_IMPROVED_VALID[spec.id] ?? null,
      matchesExpected: PHASE18A_BOTH_IMPROVED_VALID[spec.id] === undefined
        ? null : PHASE18A_BOTH_IMPROVED_VALID[spec.id] === reference.length,
      eligible: referenceEligible.length,
      eligibleIds: referenceEligible.map((c) => c.id),
      selected: selection.selectedId !== null && reference.some((c) => c.id === selection.selectedId)
        ? selection.selectedId : null,
      // 只统计「18-A 参照集里被本轮砖缝判据拒掉」的原因（按选择器自己的 reason 计）。
      rejectedReasons: reasonCounts(reference
        .filter((c) => c.seam.eligible !== true)
        .map((c) => ({ eligible: false, reason: c.seam.reason }))),
    },
    countsConsistency: {
      missedWithinValidImproved: Number(counts.missed) <= Number(counts.validImproved),
      validImprovedWithinImproved: Number(counts.validImproved) <= Number(counts.improved),
      // 与 scoreReplay 自带的 bothMetricsImprovedValid 对齐（防止本侧定义漂移）。
      bothImprovedValidMatches: score.bothMetricsImprovedValid === reference.length,
    },
    candidates,
  };
}

const FAILED_SAMPLE = (spec, error) => ({ id: spec.id, ok: false, source: sourceOf(spec), error });

/**
 * 跑整套离线 A/B 套件。所有外部依赖都可注入（`deps`），便于在没有真实照片 / 18-B 模块时
 * 做单元测试。
 *
 * 每个样本严格按「诊断 → 重放 → 选择 B → 审计 B → 读真值 → 评分」推进；单样本失败记为
 * `samples[id].ok === false` 并计入 `summary.failed`，其余样本继续；参数 / 模块级失败直接抛出。
 *
 * @param {object} [opts]
 * @param {string[]|null} [opts.models=null] 只要这些模型 id
 * @param {object[]|null} [opts.specs=null] 直接给样本定义（测试用，优先于 models）
 * @param {object|null} [opts.catalog=null] 复用目录
 * @param {object|null} [opts.deps=null] 注入 {diagnoseSample,replayCandidates,selectBySeams,readTruth,scoreReplay}
 * @param {() => string} [opts.now] 生成时间（测试可固定）
 * @param {string|null} [opts.command=null] 复现命令
 * @returns {Promise<object>} 报告
 */
export async function runSeamSuite({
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
  for (const key of ['diagnoseSample', 'replayCandidates', 'selectBySeams', 'readTruth', 'scoreReplay']) {
    if (typeof d[key] !== 'function') throw new Error(`运行依赖缺少函数 ${key}`);
  }

  const startedAt = Date.now();
  const samples = {};
  const failed = [];
  for (const spec of chosen) {
    try {
      // 1) 诊断：只读照片 + 声明尺寸（无 BOM、无提示），不读真值。
      const diagnosis = await d.diagnoseSample({ spec, catalog: cat });
      const visualHull = diagnosis?.visualHull;
      const diagnosisMeta = validateVisualHull(visualHull, spec.id);

      // 2) 重放候选（纯几何 + 照片证据），并核对它没有改写输入基线。
      const replay = d.replayCandidates({ model: visualHull.model, catalog: cat, grid: visualHull.grid });
      validateReplay(replay, spec.id);
      assertBaselineUnchanged(visualHull.model, replay.baseline, spec.id);
      if (replay.candidates.length && !hasColorViews(visualHull.grid)) {
        throw new Error(`样本 ${spec.id} 的网格缺少彩色视角（grid.colorViews），砖缝像素测量无从进行（拒绝把缺输入当成弃权）`);
      }
      const baselineWarnings = auditModel({ model: replay.baseline, catalog: cat }).warnings;

      // 3) 仅凭几何与照片选择 B。真值此刻尚未读取，18-A 旧报告也未被读取。
      const selection = d.selectBySeams({ replay, catalog: cat, grid: visualHull.grid });
      validateSeamSelection(selection, replay, spec.id);

      // 4) 审计实际 B：生产已接受单步改动时不得被改选；候选必须与基线对齐，双审计必须通过。
      const picked = selection.selectedId === null ? null
        : replay.candidates.find((c) => c.id === selection.selectedId);
      if (replay.search.accepted === 1) {
        if (picked && partSignature(picked.model) !== partSignature(replay.selected)) {
          throw new Error(`样本 ${spec.id} 的砖缝选择在生产已接受单步改动时改选了别的候选（选择判据异常）`);
        }
      }
      if (picked) assertCandidateAlignsWithBaseline(replay.baseline, picked, spec.id);
      const appliedModel = picked ? picked.model : replay.selected;
      const applied = auditModel({ model: appliedModel, catalog: cat, baselineWarnings, sampleId: spec.id });
      if (!applied.ok) {
        throw new Error(`实际 B（${picked ? selection.selectedId : '维持 A'}）双审计未通过：${applied.reasons.join('; ')}`);
      }

      // 5) 选择完成之后才读真值；6) 独立评分（指标直接复用，不重算）。
      const truth = d.readTruth(spec);
      if (!isPlainObject(truth) || !Array.isArray(truth.parts) || truth.parts.length === 0) {
        throw new Error(`样本 ${spec.id} 的真值无效：${spec.truth}（选择完成后读取的真值缺失或为空）`);
      }
      const score = d.scoreReplay({ replay, truth, catalog: cat });
      validateScore(score, spec.id);

      samples[spec.id] = buildSample({
        spec, diagnosis: diagnosisMeta, replay, selection, score, audit: applied, baselineWarnings,
      });
    } catch (err) {
      failed.push(spec.id);
      samples[spec.id] = FAILED_SAMPLE(spec, String(err?.message || err));
    }
  }

  const ok = Object.values(samples).filter((s) => s.ok === true);
  const sum = (key) => ok.reduce((acc, s) => acc + (Number(s.counts?.[key]) || 0), 0);
  const report = {
    schema: REPORT_SCHEMA,
    generatedAt: now(),
    elapsedMs: Date.now() - startedAt,
    command,
    models: chosen.map((s) => s.id),
    offlineLimits: [...OFFLINE_LIMITS],
    summary: {
      samples: chosen.length,
      scored: ok.length,
      failed,
      totalCandidates: sum('total'),
      physicalValid: sum('valid'),
      eligible: ok.reduce((acc, s) => acc + s.seam.eligible, 0),
      bothImprovedValid: ok.reduce((acc, s) => acc + s.phase18a.bothImprovedValid, 0),
      bothImprovedValidEligible: ok.reduce((acc, s) => acc + s.phase18a.eligible, 0),
      bothImprovedValidMatches18A: (() => {
        const ref = ok.filter((s) => s.phase18a.expected !== null && s.phase18a.expected !== undefined);
        return ref.length ? ref.every((s) => s.phase18a.matchesExpected === true) : null;
      })(),
      picks: ok.filter((s) => s.experiment.abstained !== true).map((s) => ({ sample: s.id, id: s.experiment.selectedId })),
      abstained: ok.filter((s) => s.experiment.abstained === true).map((s) => s.id),
      anyGain: ok.some((s) => s.gain.partOnly || s.gain.connection),
      noGain: ok.filter((s) => !s.gain.partOnly && !s.gain.connection).map((s) => s.id),
      rejectionReasons: (() => {
        const map = new Map();
        for (const s of ok) {
          for (const [reason, n] of Object.entries(s.seam.rejectionReasons || {})) {
            map.set(reason, (map.get(reason) || 0) + n);
          }
        }
        const out = {};
        for (const reason of [...map.keys()].sort()) out[reason] = map.get(reason);
        return out;
      })(),
    },
    samples,
  };
  assertNoHeavy(report, REPORT_SCHEMA);
  return report;
}

// ── Markdown / stdout 渲染（纯函数，零 I/O）───────────────────────────────────

function assertReport(report) {
  if (!isPlainObject(report)) throw new Error('report 必须是 runSeamSuite 的返回');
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

/**
 * 中文 Markdown 汇总：A/B 四指标与差值、候选/可行/可选计数、18-A 60 个的定位与新拒因分布、
 * 双审计与基线告警披露、逐候选明细与局限。绝不含模型、网格或像素。
 */
export function formatSeamMarkdown(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const okSamples = samples.filter((s) => s.ok === true);
  const summary = report.summary || {};
  const lines = [];
  lines.push(`# Phase 18-B 离线砖缝选择 A/B 汇总（${report.models.map((m) => `\`${m}\``).join(' / ')}）`);
  lines.push('');
  lines.push(`- 生成时间：\`${report.generatedAt}\``);
  if (report.command) lines.push(`- 复现命令：\`${report.command}\``);
  lines.push(`- 样本：${report.models.map((m) => `\`${m}\``).join(' / ')}`);
  lines.push(`- 成功：${okSamples.length} / ${samples.length}`
    + ((summary.failed || []).length ? `；失败：${(summary.failed || []).map((x) => `\`${x}\``).join(' / ')}` : ''));
  if (Number.isFinite(report.elapsedMs)) lines.push(`- 耗时：${(report.elapsedMs / 1000).toFixed(1)}s`);
  lines.push('');
  lines.push('> 口径：**A** = 生产单步搜索的实际选择（`replay.selected`）；**B** = 砖缝选择器给出的候选，');
  lines.push('> `selectedId` 为 `null` 时表示**弃权**、B 与 A 相同。选择只使用照片像素与几何，');
  lines.push('> 真值在选择完成之后才读取，仅用于独立评分。四指标直接复用 `scoreReplay` 的结果，本工具不重算。');
  lines.push('');

  lines.push('## A / B 四指标与差值');
  lines.push('');
  lines.push('| 模型 | 口径 | Part-only | Part+Color | Connection | Position |');
  lines.push('|---|---|---:|---:|---:|---:|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | **失败** | — | — | — | — |`);
      continue;
    }
    const model = `\`${escapeCell(s.id)}\``;
    lines.push(`| ${model} | A 生产选择 | ${metricCells(s.production.metrics).join(' | ')} |`);
    const bLabel = s.experiment.abstained
      ? 'B 弃权（维持 A）'
      : `B 选择 \`${escapeCell(s.experiment.selectedId)}\``;
    lines.push(`| ${model} | ${bLabel} | ${metricCells(s.experiment.metrics).join(' | ')} |`);
    lines.push(`| ${model} | 差值（B − A） | ${deltaCells(s.delta).join(' | ')} |`);
  }
  lines.push('');
  lines.push('- **没有提升是正常结果**：差值全为 0 或含负值都只说明本轮的砖缝证据没有带来更好的选择；'
    + '本工具不声称能自动提分。');
  lines.push('');

  lines.push('## 候选、可行与可选计数');
  lines.push('');
  lines.push('| 模型 | 候选总数 | 物理可行 | 可选（eligible） | 双指标提升且可行 | 其中可选 | 选中 | 选择器拒因分布 |');
  lines.push('|---|---:|---:|---:|---:|---:|---|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | — | — | — | — | — | — | — |`);
      continue;
    }
    const c = s.counts || {};
    const reasons = Object.keys(s.seam.rejectionReasons || {}).length
      ? `\`${escapeCell(JSON.stringify(s.seam.rejectionReasons))}\`` : '（无）';
    lines.push(`| \`${escapeCell(s.id)}\` | ${fmt(c.total, 0)} | ${fmt(c.valid, 0)} | ${fmt(s.seam.eligible, 0)} | `
      + `${fmt(s.phase18a.bothImprovedValid, 0)} | ${fmt(s.phase18a.eligible, 0)} | `
      + `${s.experiment.abstained ? '弃权' : `\`${escapeCell(s.experiment.selectedId)}\``} | ${reasons} |`);
  }
  lines.push('');
  lines.push('- `候选总数` / `物理可行`：来自 `scoreReplay().counts.total` 与 `.valid`（与 18-A 同口径）。');
  lines.push('- `可选（eligible）`：砖缝选择器标为可选、并且提供可靠新增缝证据的候选数。');
  lines.push('- `双指标提升且可行`：Part-only 与连接 F1 **同时严格高于**基线且 `physical.valid` 的候选数。');
  lines.push('- `选择器拒因分布`：本轮**未**标可选的候选按选择器给出的原因计数（含 18-A 旧拒因之外的新判据）。');
  lines.push('');

  lines.push('## 18-A 的 60 个候选的定位');
  lines.push('');
  lines.push('| 模型 | 双指标提升且可行 | 18-A 参照 | 一致 | 其中可选 | 被选中 | 未选中的新拒因 |');
  lines.push('|---|---:|---:|---|---:|---|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | — | — | — | — | — | — |`);
      continue;
    }
    const p = s.phase18a || {};
    const verdict = p.matchesExpected === null ? '（无参照）' : (p.matchesExpected ? '是' : '**否**');
    const rejected = Object.keys(p.rejectedReasons || {}).length
      ? `\`${escapeCell(JSON.stringify(p.rejectedReasons))}\`` : '（无）';
    lines.push(`| \`${escapeCell(s.id)}\` | ${fmt(p.bothImprovedValid, 0)} | ${p.expected === null || p.expected === undefined ? '—' : fmt(p.expected, 0)} | `
      + `${verdict} | ${fmt(p.eligible, 0)} | ${p.selected ? `\`${escapeCell(p.selected)}\`` : '—'} | ${rejected} |`);
  }
  lines.push('');
  const both = summary.bothImprovedValid;
  const bothOk = summary.bothImprovedValidMatches18A;
  lines.push(`- 合计「双指标提升且物理可行」：**${fmt(both, 0)}**（18-A 参照 ${PHASE18A_BOTH_IMPROVED_VALID.total}；`
    + `逐样本一致：${bothOk === null || bothOk === undefined ? '（无参照）' : bothOk ? '是' : '**否**，见上表'}）。`);
  const pickedInReference = okSamples.filter((s) => s.phase18a.selected).length;
  lines.push(`- 这 ${fmt(both, 0)} 个候选里，砖缝选择器标为可选 ${fmt(summary.bothImprovedValidEligible, 0)} 个、`
    + `实际选中 ${pickedInReference} 个；其余按上表「未选中的新拒因」分布。`);
  lines.push('- 参照数字仅作**自检锚点**：它由本工具从 `scoreReplay` 的逐候选指标现场重算，不读取 18-A 的任何产物。');
  lines.push('');

  lines.push('## 双审计与基线告警披露');
  lines.push('');
  lines.push('| 模型 | 实际 B | 结构错误 | 连通分量 | B 告警 | 新增告警码 | 基线固有告警（保留披露） |');
  lines.push('|---|---|---|---:|---|---|---|');
  for (const s of samples) {
    if (s.ok !== true) {
      lines.push(`| \`${escapeCell(s.id)}\` | — | — | — | — | — | — |`);
      continue;
    }
    const a = s.audit?.applied || {};
    const base = s.audit?.baselineWarnings || {};
    const warnText = (obj) => (Object.keys(obj || {}).length ? `\`` + escapeCell(JSON.stringify(obj)) + '`' : '（无）');
    lines.push(`| \`${escapeCell(s.id)}\` | ${s.experiment.abstained ? '维持 A' : `\`${escapeCell(s.experiment.selectedId)}\``} | `
      + `${(a.errors || []).length ? `\`${escapeCell((a.errors || []).join(','))}\`` : '无'} | ${a.connectedComponents ?? '—'} | `
      + `${warnText(a.warnings)} | ${(a.newWarningCodes || []).length ? `\`${escapeCell((a.newWarningCodes || []).join(','))}\`` : '无'} | ${warnText(base)} |`);
  }
  lines.push('');
  lines.push('- 实际 B 用 `validate(..., {seamAudit:true, motionAudit:true})` 复核：必须无结构错误、单连通；');
  lines.push('- 基线固有的 `format` / `step-order` 等告警**保留并披露**，不作为失败；只有新增的结构性告警码才判失败。');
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
    if (src.nature === 'real-photos') {
      lines.push(`- 样本性质：**真实照片**；参考类型 \`${src.truthKind ?? '—'}\`：${src.note ?? ''}`);
    } else if (src.nature === 'synthetic-photos') {
      lines.push('- 样本性质：**合成照片**（由真值模型无头渲染的控制图），真值即生成源，不能代表实拍难度。');
    } else if (src.note) {
      lines.push(`- 样本性质：${src.note}`);
    }
    if (s.ok !== true) {
      lines.push(`- **失败**：${s.error}`);
      lines.push('');
      continue;
    }
    const dg = s.diagnosis || {};
    lines.push(`- 诊断：Visual Hull 已启用、未降级；产物件数 ${fmt(dg.parts, 0)}；体素 ${fmt(dg.voxelCount, 0)}；`
      + `网格 \`${dg.gridDims?.xStuds ?? '—'}x${dg.gridDims?.zStuds ?? '—'}x${dg.gridDims?.yPlates ?? '—'}\``);
    const se = s.search || {};
    lines.push(`- 生产 search：attempted=${fmt(se.attempted, 0)}，examined=${fmt(se.examined, 0)}，`
      + `accepted=${fmt(se.accepted, 0)}；拒因 \`${escapeCell(JSON.stringify(se.rejected || {}))}\``);
    lines.push(`- 选择器：rows=${fmt(s.seam.rows, 0)}，缝组=${fmt(s.seam.groups, 0)}，观测=${fmt(s.seam.observations, 0)}，`
      + `可选=${fmt(s.seam.eligible, 0)}；`
      + `${s.experiment.abstained ? '**弃权**（B 维持 A）'
        : `选中 \`${escapeCell(s.experiment.selectedId)}\`（eligible=${s.experiment.target?.eligible}，`
          + `physical.valid=${s.experiment.target?.physicalValid}，score=${fmt(s.experiment.target?.score)}）`}`);
    const pc = s.seam.profileCounts || {};
    const sc = s.seam.stateCounts || {};
    lines.push(`- 观测状态计数（全部候选）：\`${escapeCell(JSON.stringify(sc))}\`；`
      + `测量结论计数：\`${escapeCell(JSON.stringify(pc))}\``
      + (s.seam.rowsTruncated > 0
        ? `；**原始明细截断 ${fmt(s.seam.rowsTruncated, 0)} 条候选**（超上限，计数不截断，见 JSON 的 omitted）`
        : `；逐候选原始观测完整保留（默认上限 ${MAX_OBS_PER_ROW}，本轮未触发）`));
    lines.push('');

    const cands = Array.isArray(s.candidates) ? s.candidates : [];
    if (!cands.length) {
      lines.push('- 逐候选：**没有可评估候选**（生产该轮没有产出候选）。');
      lines.push('');
      continue;
    }
    const num = (v) => (isFiniteNumber(v) ? v : -Infinity);
    const shown = [...cands]
      .filter((c) => c.seam.eligible === true || c.bothImprovedValid === true)
      .sort((a, b) => num(b.metrics?.partOnly) - num(a.metrics?.partOnly)
        || num(b.metrics?.connection) - num(a.metrics?.connection)
        || String(a.id).localeCompare(String(b.id)))
      .slice(0, MD_CANDIDATE_LIMIT);
    if (!shown.length) {
      lines.push('- 逐候选：本轮没有可选候选（全部未通过砖缝判据）；完整拒因分布见上表。');
      lines.push('');
      continue;
    }
    lines.push('| 候选 | kind | 物理可行 | 选择器分 | Part-only | Connection | ΔPart-only | ΔConnection | 双指标提升且可行 | 选择器理由 |');
    lines.push('|---|---|---|---:|---:|---:|---:|---:|---|---|');
    for (const c of shown) {
      const dp = isFiniteNumber(c.metrics?.partOnly) && isFiniteNumber(s.production.metrics?.partOnly)
        ? round4(c.metrics.partOnly - s.production.metrics.partOnly) : null;
      const dc = isFiniteNumber(c.metrics?.connection) && isFiniteNumber(s.production.metrics?.connection)
        ? round4(c.metrics.connection - s.production.metrics.connection) : null;
      lines.push(`| \`${escapeCell(c.id)}\` | ${escapeCell(c.kind ?? '—')} | ${c.physical?.valid === true ? '可行' : '不可行'} | `
        + `${fmt(c.seam?.score)} | ${fmt(c.metrics?.partOnly)} | ${fmt(c.metrics?.connection)} | ${fmt(dp)} | ${fmt(dc)} | `
        + `${c.bothImprovedValid ? '是' : '否'} | ${escapeCell(c.seam?.reason ?? '—')} |`);
    }
    lines.push('');
    lines.push(`> 只列**可选**或**属于 18-A 参照集（双指标提升且可行）**的候选（按 Part-only、Connection 降序，`
      + `id 稳定决胜，最多 ${MD_CANDIDATE_LIMIT} 条）；全部 ${cands.length} 条候选的逐机位缝诊断与指标见 JSON。`);
    lines.push('');
  }

  lines.push('## 离线口径与局限');
  lines.push('');
  for (const note of report.offlineLimits || OFFLINE_LIMITS) lines.push(`- ${note}`);
  lines.push('');

  lines.push('## 样本性质与不声称的事');
  lines.push('');
  for (const s of okSamples) {
    const src = s.source || {};
    if (src.nature === 'real-photos') {
      lines.push(`- \`${s.id}\`：真实照片；参考为重建模型（\`${src.truthKind ?? '—'}\`），不是独立采样的真值，评分只能作参照。`);
    } else if (src.nature === 'synthetic-photos') {
      lines.push(`- \`${s.id}\`：合成照片（由真值模型渲染的控制图），真值即生成源，不能代表实拍难度。`);
    } else {
      lines.push(`- \`${s.id}\`：${src.note ?? '来源未标注'}`);
    }
  }
  lines.push('- 本工具**不声称**提升生产重建精度：A/B 只是同一输入下的离线对比，「可选」不等于「生产会采纳」。');
  lines.push('- 选择器弃权（`selectedId = null`）时 B 与 A 完全同分，差值全为 0，这不构成任何改进证据。');
  lines.push('- 未验证项：三个 18-B 模块内部的缝判据与像素测量实现不在本工具校验范围内；本工具只校验其接口形状、');
  lines.push('  选中者可达性（eligible + `physical.valid`）、候选与基线的对齐，以及实际 B 的双审计。');
  lines.push('');

  return `${lines.join('\n')}\n`;
}

/** 终端摘要（简短；明细写入 Markdown / JSON）。 */
export function formatStdoutSummary(report) {
  assertReport(report);
  const samples = Object.values(report.samples);
  const summary = report.summary || {};
  const lines = [];
  lines.push(`Phase 18-B 离线砖缝选择 A/B：${report.models.join(' / ')}`);
  lines.push(`- 成功：${samples.filter((s) => s.ok === true).length} / ${samples.length}`
    + ((summary.failed || []).length ? `；失败：${(summary.failed || []).join('、')}` : ''));
  for (const s of samples) {
    if (s.ok !== true) { lines.push(`- ${s.id}：**失败** ${s.error}`); continue; }
    const a = s.production.metrics;
    const b = s.experiment.metrics;
    lines.push(`- ${s.id}：A Part-only ${fmt(a.partOnly)} / 连接 ${fmt(a.connection)} → `
      + `B ${s.experiment.abstained ? '弃权（维持 A）' : s.experiment.selectedId}：`
      + `Part-only ${fmt(b.partOnly)} / 连接 ${fmt(b.connection)}；`
      + `候选 ${fmt(s.counts?.total, 0)}，可行 ${fmt(s.counts?.valid, 0)}，可选 ${fmt(s.seam.eligible, 0)}，`
      + `双指标提升且可行 ${fmt(s.phase18a.bothImprovedValid, 0)}`);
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
    const text = formatSeamMarkdown(report);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, 'utf8');
    written.push(target);
  }
  return written;
}

function commandOf(args) {
  const parts = ['node', 'tools/eval-seam-selection.mjs', '--suite'];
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
      if (!args.suite) throw new Error('缺少 --suite：本工具只支持离线 A/B 套件模式（见 --help）');
      const report = await runSeamSuite({ models: args.models, command: commandOf(args) });
      writeReportFiles(report, { json: args.json, md: args.md });
      process.stdout.write(formatStdoutSummary(report));
      if (args.json) process.stdout.write(`JSON 已写入 ${args.json}\n`);
      if (args.md) process.stdout.write(`Markdown 已写入 ${args.md}\n`);
      if (report.summary.failed.length) process.exitCode = 1;
    }
  } catch (err) {
    console.error(`eval-seam-selection: ${String(err?.message || err)}`);
    process.exitCode = 2;
  }
}
