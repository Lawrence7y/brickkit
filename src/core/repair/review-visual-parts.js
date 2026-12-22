// Phase 50 C：可视化零件对照清单编排（只读）。
//
// 职责：用与 review-structure 完全一致的新鲜现场（loadFreshCorrectionContext），
//       调用 A（recognizePartShapes，件号）与 B（trackPartColors，色号）两个并行组件，
//       再调用既有结构复核（reviewStructure），合成一份离线比较用对照清单：
//       baseline / proposed 各一件一行（多重集，可重复），只有唯一可靠建议才改变 proposed。
//
// 铁律（与四大红线同源）：
//   1. 只读：不写回模型、照片、锁或任何文件；没有 --apply。
//   2. 不确认身份：identityAccepted 恒为 false、applied 恒为 0；候选不等于实物验收，
//      对照清单只用于离线比较（配合 tools/score-visual-parts.mjs 的 truth/baseline/proposed）。
//   3. 失败关闭：A/B 封套畸形、重复行、越权身份字段、禁用键（原始帧/路径/缓冲）一律整体失败；
//      截断维度整体弃权；绝不静默降级，绝不让错误看似成功。
//   4. 保护锁与冲突：锁定实例（effectiveLocked / 模型显式锁标记）的替换建议一律弃权；
//      结构唯一可靠候选与 A/B 替换建议在同一实例上冲突时不双算——双方都弃权、保留基线、报告弃权。
//
// deps 选项仅用于测试注入确定替身（loadFresh/shapes/colors/reviewStructure 四个函数必须同时给齐）；
// 生产 CLI 不传 deps，始终走真实动态导入与真实复核组件。

import { loadFreshCorrectionContext } from './suggest-corrections.js';
import { reviewStructure } from './review-structure.js';

export const REVIEW_VISUAL_PARTS_FORMAT = 'brickkit-review-visual-parts/1';

const HEX64 = /^[0-9a-fA-F]{64}$/;
const SAFE_ID = /^[\w-]{1,64}$/;
const DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'keep']);
const COLOR_MAX = 9999; // LDraw 色号远小于此上限；0（黑）是合法候选，必须显式放行。
const ABS_PATH = /[A-Za-z]:[\\/][^\s"'<>，。；：、]+|(?<![\w.])\/[^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/g;
const LIMITS = Object.freeze({
  issues: 24, reasons: 12, text: 240, undecided: 512, baseline: 8192, removeIds: 64,
  sanitize: Object.freeze({ depth: 8, items: 64, rowKeys: 32 }),
});
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SUPPORTED_OPTIONS = new Set(['dir', 'modelSha256', 'maskDir', 'maxTrials', 'deps']);
const DEP_KEYS = new Set(['loadFresh', 'shapes', 'colors', 'reviewStructure']);
// A/B 行内禁止出现的键：原始帧、路径、缓冲、掩膜、真值都不是可复核证据。
const FORBIDDEN_ROW_KEYS = new Set([
  'frame', 'frames', 'registration', 'context', 'contexts', 'buffer', 'raw', 'bytes',
  'mask', 'masks', 'file', 'files', 'path', 'paths', 'dir', 'maskDir', 'photoFile',
  'photoSha256', 'rgba', 'image', 'images', 'pixel', 'pixels', 'snapshot', 'tmp', 'temp',
  'timestamp', 'time', 'date', 'truth', 'groundTruth',
]);
const ROW_CORE_KEYS = new Set(['partId', 'decision', 'candidate', 'supportGroups', 'reasons']);
const LOCK_LIST_FIELDS = ['lockedIds', 'locked', 'manualLocks', 'protectedPartIds', 'protected', 'lockedPartIds'];
const LOCK_RAW_FIELDS = ['locked', 'manualLock', 'userLocked', 'lock', 'frozen'];
const MODULE_SPECS = Object.freeze([
  ['shapes', '../photos/recognize-part-shapes.js', 'recognizePartShapes'],
  ['colors', '../photos/track-part-colors.js', 'trackPartColors'],
]);
const LIMITATIONS = Object.freeze([
  '本命令只生成离线对照清单（baseline/proposed 多重集，一件一行），不修改模型、照片、锁或任何文件，也没有 --apply。',
  'identityAccepted 恒为 false、applied 恒为 0：候选与对照清单都不确认零件身份，也不代表候选能物理通过安装或校验。',
  '只有 A/B 与结构三方的唯一可靠建议（review-candidate / 结构唯一 bestId）才进入对照清单；未决项一律保留基线。',
  '冲突不双算：结构唯一候选要移除的实例若同时有 A/B 替换建议，双方都弃权并保留该实例基线；锁定实例的建议一律弃权。',
  'A/B 任一结果截断时该维度整体弃权；封套畸形、重复行、禁用键或身份越权时整体失败关闭，绝不静默降级。',
  '报告不含原始帧、绝对路径、二进制缓冲或真值；结构复核按其自身语义独立重载一次新鲜现场（只读、确定性）。',
  'A/B 组件未就绪时显式报 module-unavailable（待联调），不伪造结果，也不跳过生产接线。',
]);

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v : '');
const hasOwn = (obj, key) => isRecord(obj) && Object.prototype.hasOwnProperty.call(obj, key);
const scrub = (v) => text(v).slice(0, LIMITS.text).replace(ABS_PATH, '<path>');

function normalizeColor(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= COLOR_MAX) return value;
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= COLOR_MAX) return parsed;
  }
  return null;
}

const DROP = Symbol('review-visual-parts-drop');

/**
 * 递归脱敏 A/B 嵌套诊断：scrub 路径、封顶深度/集合规模、丢弃禁用键与非有限数；
 * 所有损失计入 loss.count（只出警告，不改变决策字段）。返回值永远是纯 JSON 安全的。
 */
function sanitizeDiagnostics(value, loss, depth = 0) {
  if (depth > LIMITS.sanitize.depth) { loss.count += 1; return DROP; }
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const cleaned = scrub(value);
    if (cleaned.length !== value.length) loss.count += 1;
    return cleaned;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) { loss.count += 1; return DROP; }
    return value;
  }
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      if (out.length >= LIMITS.sanitize.items) { loss.count += 1; break; }
      const cleaned = sanitizeDiagnostics(item, loss, depth + 1);
      if (cleaned !== DROP) out.push(cleaned);
    }
    return out;
  }
  if (isRecord(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (out.length >= LIMITS.sanitize.items) { loss.count += 1; break; }
      if (FORBIDDEN_ROW_KEYS.has(key) || UNSAFE_KEYS.has(key)) { loss.count += 1; loss.forbidden += 1; continue; }
      const cleaned = sanitizeDiagnostics(item, loss, depth + 1);
      if (cleaned !== DROP) out[key] = cleaned;
    }
    return out;
  }
  loss.count += 1;
  return DROP;
}

function issueKey(row) {
  return JSON.stringify([row.code, row.msg, row.partId || '', row.dimension || '']);
}

function addIssues(target, seen, rows) {
  let repeated = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const normalized = {
      code: scrub(row?.code) || 'issue',
      msg: scrub(row?.msg) || '阶段报告错误',
      ...(row?.partId !== undefined && row?.partId !== null ? { partId: scrub(String(row.partId)) } : {}),
      ...(row?.dimension !== undefined && row?.dimension !== null ? { dimension: scrub(String(row.dimension)) } : {}),
    };
    const key = issueKey(normalized);
    if (seen.has(key)) { repeated += 1; continue; }
    seen.add(key);
    if (target.length < LIMITS.issues) target.push(normalized);
    else repeated += 1;
  }
  return repeated;
}

const addIssue = (target, seen, code, msg, extra = {}) => addIssues(target, seen, [{ code, msg, ...extra }]);

// ───────────────────────────── 参数校验（可独立测试） ─────────────────────────────

/** 严格参数校验：未支持键显式拒绝（不静默丢弃），预算 1..100（A 组件要求正整数全局预算）。 */
export function checkVisualOptions(model, photoSet, catalog, options) {
  const errors = [];
  const opts = isRecord(options) ? options : {};
  for (const key of Object.keys(opts)) {
    if (!SUPPORTED_OPTIONS.has(key)) errors.push({ code: 'options-unsupported', msg: `review-visual-parts 不支持参数 ${key}` });
  }
  if (!isRecord(model) || !Array.isArray(model.parts)) errors.push({ code: 'model-invalid', msg: 'model 必须是含 parts 数组的对象' });
  if (!isRecord(photoSet) || !Array.isArray(photoSet.photos)) errors.push({ code: 'photos-invalid', msg: 'photoSet 必须是含 photos 数组的对象' });
  if (!isRecord(catalog) || !isRecord(catalog.parts)) errors.push({ code: 'catalog-invalid', msg: 'catalog 必须含 parts 表' });
  if (typeof opts.dir !== 'string' || !opts.dir.trim()) errors.push({ code: 'dir-missing', msg: '必须提供照片根目录 dir' });
  if (!HEX64.test(text(opts.modelSha256))) errors.push({ code: 'model-sha-invalid', msg: 'modelSha256 必须是模型文件字节的 SHA-256' });
  if (opts.maskDir !== undefined && (typeof opts.maskDir !== 'string' || !opts.maskDir.trim())) {
    errors.push({ code: 'mask-dir-invalid', msg: 'maskDir 必须是非空字符串路径' });
  }
  const maxTrials = opts.maxTrials === undefined ? 24 : opts.maxTrials;
  if (!Number.isInteger(maxTrials) || maxTrials < 1 || maxTrials > 100) {
    errors.push({ code: 'max-trials-invalid', msg: 'maxTrials 必须是 1..100 的整数（A/B 与结构复核共用的正整数全局预算）' });
  }
  if (opts.deps !== undefined) {
    const keys = Object.keys(isRecord(opts.deps) ? opts.deps : {});
    if (!isRecord(opts.deps) || keys.length !== DEP_KEYS.size || [...DEP_KEYS].some((k) => typeof opts.deps[k] !== 'function')) {
      errors.push({ code: 'deps-invalid', msg: 'deps 仅用于测试注入，必须恰好提供 loadFresh/shapes/colors/reviewStructure 四个函数' });
    }
  }
  if (errors.length) return { errors, opts: null };
  return {
    errors,
    opts: {
      dir: opts.dir,
      modelSha256: text(opts.modelSha256).toLowerCase(),
      ...(opts.maskDir !== undefined ? { maskDir: opts.maskDir } : {}),
      maxTrials,
      ...(opts.deps ? { deps: opts.deps } : {}),
    },
  };
}

// ───────────────────────────── A/B 结果封套校验（可独立测试） ─────────────────────────────

function validIssueRow(row) {
  return isRecord(row) && typeof row.code === 'string' && row.code.trim() !== ''
    && typeof row.msg === 'string' && row.msg.trim() !== '';
}

/**
 * 严格校验 A/B 返回的封套并产出脱敏副本。
 * 契约：{ok:boolean, errors:[{code,msg}], truncated:boolean, rows:[…], identityAccepted:false, applied:0}；
 * 每行 {partId, decision, candidate, supportGroups, reasons, …紧凑原语诊断}。
 * 任一行违规 → 整个维度失败关闭（返回 ok:false），绝不静默修正。
 */
export function validateVisualEnvelope(result, kind, { modelIds = [], catalog = { parts: {} } } = {}) {
  const label = kind === 'shapes' ? 'shapes' : 'colors';
  const errors = [];
  const fail = () => ({ ok: false, errors, cleaned: null });
  if (result !== null && typeof result === 'object' && typeof result.then === 'function') {
    errors.push({ code: 'envelope-invalid', msg: `${label} 组件返回了 Promise，契约要求同步结果` });
    return fail();
  }
  if (!isRecord(result)) {
    errors.push({ code: 'envelope-invalid', msg: `${label} 组件未返回对象` });
    return fail();
  }
  if (typeof result.ok !== 'boolean') errors.push({ code: 'envelope-field-invalid', msg: `${label} 结果缺少布尔 ok 字段` });
  if (typeof result.truncated !== 'boolean') errors.push({ code: 'envelope-field-invalid', msg: `${label} 结果缺少布尔 truncated 字段` });
  if (result.identityAccepted !== false) {
    errors.push({ code: 'identity-accepted-violation', msg: `${label} 结果 identityAccepted 必须为 false（身份确认不在本流程权限内）` });
  }
  if (result.applied !== 0) {
    errors.push({ code: 'applied-violation', msg: `${label} 结果 applied 必须为 0（本流程不写回模型）` });
  }
  if (!Array.isArray(result.errors) || result.errors.some((row) => !validIssueRow(row))) {
    errors.push({ code: 'envelope-errors-invalid', msg: `${label} 结果 errors 必须是 {code,msg} 数组` });
  }
  if (!Array.isArray(result.rows)) {
    errors.push({ code: 'envelope-rows-invalid', msg: `${label} 结果 rows 必须是数组` });
    return fail();
  }
  const ids = new Set(modelIds);
  const seenIds = new Set();
  const rowsOut = [];
  const loss = { count: 0, forbidden: 0 };
  const lossCount = () => loss.count;
  for (const row of result.rows) {
    const reject = (code, msg) => { errors.push({ code, msg }); return fail(); };
    if (!isRecord(row)) return reject('row-malformed', `${label} 行必须是对象`);
    if (typeof row.partId !== 'string' || !SAFE_ID.test(row.partId)) return reject('row-malformed', `${label} 行缺少合法 partId（1..64 个字母数字/-/_）`);
    if (seenIds.has(row.partId)) return reject('row-duplicate', `${label} 行 partId 重复：同一实例只允许一行草稿结论`, { partId: row.partId });
    seenIds.add(row.partId);
    if (!ids.has(row.partId)) return reject('row-unknown-part', `${label} 行引用了模型中不存在的实例`, { partId: row.partId });
    if (!DECISIONS.has(row.decision)) return reject('row-malformed', `${label} 行 decision 必须是 review-candidate|ambiguous|insufficient|keep`, { partId: row.partId });
    if (!Number.isInteger(row.supportGroups) || row.supportGroups < 0) {
      return reject('row-malformed', `${label} 行 supportGroups 必须是非负整数`, { partId: row.partId });
    }
    if (!Array.isArray(row.reasons) || row.reasons.some((r) => typeof r !== 'string')) {
      return reject('row-malformed', `${label} 行 reasons 必须是字符串数组`, { partId: row.partId });
    }
    let candidate = null;
    if (row.decision === 'review-candidate') {
      if (kind === 'shapes') {
        if (typeof row.candidate !== 'string' || !SAFE_ID.test(row.candidate) || !hasOwn(catalog.parts, row.candidate)) {
          return reject('candidate-invalid', `${label} 候选件号必须是目录中存在的非空字符串`, { partId: row.partId });
        }
      } else if (!Number.isInteger(row.candidate) || row.candidate < 0 || row.candidate > COLOR_MAX) {
        return reject('candidate-invalid', `${label} 候选色号必须是 0..${COLOR_MAX} 的整数（0 是合法 LDraw 黑色，不得按假值丢弃）`, { partId: row.partId });
      }
      candidate = row.candidate;
    } else if (row.candidate !== null && row.candidate !== undefined) {
      return reject('candidate-null-required', `${label} 只有 review-candidate 行允许非空 candidate`, { partId: row.partId });
    }
    // 额外诊断字段：顶层禁用键 → 协议违规（硬失败）；其余递归脱敏（损失只计警告）。
    const extra = {};
    for (const [key, value] of Object.entries(row)) {
      if (ROW_CORE_KEYS.has(key)) continue;
      if (FORBIDDEN_ROW_KEYS.has(key)) {
        return reject('row-forbidden-key', `${label} 行不得携带禁用键 ${key}（原始帧/路径/缓冲不是可复核证据）`, { partId: row.partId });
      }
      if (UNSAFE_KEYS.has(key)) { loss.count += 1; continue; }
      if (Object.keys(extra).length >= LIMITS.sanitize.rowKeys) { loss.count += 1; continue; }
      const cleaned = sanitizeDiagnostics(value, loss, 1);
      if (cleaned !== DROP) extra[key] = cleaned;
    }
    if (row.reasons.length > LIMITS.reasons) loss.count += row.reasons.length - LIMITS.reasons;
    rowsOut.push({
      partId: row.partId,
      decision: row.decision,
      candidate,
      supportGroups: row.supportGroups,
      reasons: row.reasons.slice(0, LIMITS.reasons).map(scrub),
      ...extra,
    });
  }
  const cleaned = {
    ok: result.ok,
    errors: result.errors.slice(0, LIMITS.issues).map((row) => ({ code: scrub(row.code), msg: scrub(row.msg) })),
    truncated: result.truncated,
    rows: rowsOut,
    identityAccepted: false,
    applied: 0,
  };
  // 封套级 warnings（非契约字段）：合法 issue 行才保留，畸形则丢弃计数。
  if (result.warnings !== undefined) {
    if (Array.isArray(result.warnings) && result.warnings.every((row) => validIssueRow(row))) {
      cleaned.warnings = result.warnings.slice(0, LIMITS.issues).map((row) => {
        const out = { code: scrub(row.code), msg: scrub(row.msg) };
        for (const key of ['partId', 'photoId', 'groupId', 'trialId']) {
          if (typeof row[key] === 'string' && row[key]) out[key] = scrub(row[key]);
        }
        return out;
      });
    } else loss.count += 1;
  }
  return { ok: errors.length === 0, errors, cleaned, lossCount: lossCount(), loss };
}

// ───────────────────────────── 基线（可独立测试） ─────────────────────────────

/**
 * 从模型自身零件构建基线多重集（一件一行 {partId, partNo, color}，partId 仅供编排内部使用）。
 * 同时收集模型级显式锁标记（权威的 effectiveLocked 锁在新鲜复核行里再取并集）。
 */
export function buildBaseline(model, catalog) {
  if (!isRecord(model) || !Array.isArray(model.parts)) {
    return { ok: false, errors: [{ code: 'model-invalid', msg: 'model 必须是含 parts 数组的对象' }], rows: [], explicitLockedIds: [] };
  }
  const errors = [];
  const rows = [];
  const seen = new Set();
  const explicitLockedIds = new Set();
  const idSet = new Set();
  for (const part of model.parts) {
    if (isRecord(part) && typeof part.id === 'string' && SAFE_ID.test(part.id)) idSet.add(part.id);
  }
  for (const field of LOCK_LIST_FIELDS) {
    for (const source of [model?.[field], model?.meta?.[field]]) {
      for (const id of Array.isArray(source) ? source : []) {
        if (typeof id === 'string' && idSet.has(id)) explicitLockedIds.add(id);
      }
    }
  }
  for (const part of model.parts) {
    if (!isRecord(part) || typeof part.id !== 'string' || !SAFE_ID.test(part.id)) {
      errors.push({ code: 'baseline-id-invalid', msg: '模型零件缺少合法实例编号' });
      break;
    }
    if (seen.has(part.id)) {
      errors.push({ code: 'baseline-duplicate-id', msg: '模型实例编号重复', partId: part.id });
      break;
    }
    seen.add(part.id);
    if (typeof part.part !== 'string' || !hasOwn(catalog?.parts, part.part)) {
      errors.push({ code: 'baseline-part-unknown', msg: '模型零件件号不在目录中', partId: part.id });
      break;
    }
    const color = normalizeColor(part.color);
    if (color === null) {
      errors.push({ code: 'baseline-color-invalid', msg: '模型零件色号必须是 0..9999 的整数或数字字符串', partId: part.id });
      break;
    }
    for (const field of LOCK_RAW_FIELDS) {
      if (part[field] === true) explicitLockedIds.add(part.id);
    }
    rows.push({ partId: part.id, partNo: part.part, color });
  }
  if (rows.length > LIMITS.baseline) {
    errors.push({ code: 'baseline-too-large', msg: `模型零件数超过对照清单上限 ${LIMITS.baseline}，拒绝生成不可靠清单` });
  }
  return { ok: errors.length === 0, errors, rows, explicitLockedIds: [...explicitLockedIds] };
}

// ───────────────────────────── 合并（可独立测试的纯函数） ─────────────────────────────

/**
 * 合并 A/B/结构三方结论 → proposed 对照清单。
 * 规则：
 *   - proposed 初始等于 baseline；只有 decision==='review-candidate' 且维度未截断才改写；
 *   - 锁定实例的建议弃权（保留基线）；结构唯一候选要移除的实例若有 A/B 建议 → 冲突不双算；
 *   - 结构唯一候选在无冲突、无锁时才整体应用（removeIds 删行、addParts 追加行）；
 *   - 结构截断/失败/歧义 → 整体弃权，保留全部基线。
 */
export function buildProposed({ baseline, shapes, colors, structure, lockedIds = new Set(), catalog = { parts: {} } }) {
  const errors = [];
  const undecided = [];
  const stats = {
    shapesChanges: 0, colorsChanges: 0, kept: 0, ambiguous: 0, insufficient: 0,
    locked: 0, conflicts: 0, truncatedDimensions: 0, structureApplied: false, structureAbstained: false,
  };
  const bail = (code, msg) => {
    errors.push({ code, msg });
    return { ok: false, errors, proposed: [], undecided, stats };
  };
  if (!Array.isArray(baseline) || baseline.some((row) => !isRecord(row)
    || typeof row.partId !== 'string' || typeof row.partNo !== 'string' || !Number.isInteger(row.color))) {
    return bail('baseline-invalid', 'baseline 行必须含 partId/partNo 与整数 color');
  }
  const idx = new Map(baseline.map((row, i) => [row.partId, i]));
  const proposed = baseline.map(({ partNo, color }) => ({ partNo, color }));

  // ── 结构唯一可靠候选解析（bestId 必须能在 hypotheses 中找到，否则协议矛盾、失败关闭） ──
  let hypothesis = null;
  if (isRecord(structure)) {
    const ranking = isRecord(structure.ranking) ? structure.ranking : {};
    if (structure.ok === true && ranking.decision === 'review-candidate' && typeof ranking.bestId === 'string') {
      hypothesis = (Array.isArray(structure.hypotheses) ? structure.hypotheses : [])
        .find((h) => isRecord(h) && h.id === ranking.bestId) || null;
      if (!hypothesis) return bail('structure-best-missing', '结构报告 bestId 未出现在 hypotheses 中（协议矛盾），失败关闭');
    }
  }
  const structureReliable = hypothesis !== null;
  const removeIds = structureReliable && Array.isArray(hypothesis.removeIds) ? hypothesis.removeIds : [];
  const addParts = structureReliable && Array.isArray(hypothesis.addParts) ? hypothesis.addParts : [];
  for (const id of removeIds) {
    if (!idx.has(id)) return bail('structure-remove-unknown', '结构唯一候选要移除的实例不在模型中，失败关闭');
  }
  const removeSet = new Set(removeIds);

  // ── 收集 A/B 候选（截断维度不参与） ──
  const dimensions = [['shapes', shapes], ['colors', colors]];
  const candidates = { shapes: new Map(), colors: new Map() };
  for (const [name, result] of dimensions) {
    if (!isRecord(result) || result.ok !== true || result.truncated === true) continue;
    for (const row of result.rows) {
      if (row.decision === 'review-candidate') candidates[name].set(row.partId, row.candidate);
    }
  }

  // ── 冲突检测：结构移除集 ∩ A/B 建议实例 ──
  const conflictIds = new Set();
  if (structureReliable) {
    for (const map of [candidates.shapes, candidates.colors]) {
      for (const id of map.keys()) if (removeSet.has(id)) conflictIds.add(id);
    }
  }

  // ── 应用 A/B 候选（锁 → 弃权；冲突 → 弃权；其余改写 proposed） ──
  for (const [name, map] of [['shapes', candidates.shapes], ['colors', candidates.colors]]) {
    for (const [partId, candidate] of map) {
      if (lockedIds.has(partId)) {
        undecided.push({ partId, dimension: name, code: 'locked', reason: '实例被锁定：替换建议不进入对照清单，保留基线' });
        stats.locked += 1;
        continue;
      }
      if (conflictIds.has(partId)) {
        undecided.push({ partId, dimension: name, code: 'structure-conflict', reason: '与结构唯一候选冲突：不双算，保留基线' });
        stats.conflicts += 1;
        continue;
      }
      if (name === 'shapes') { proposed[idx.get(partId)].partNo = candidate; stats.shapesChanges += 1; }
      else { proposed[idx.get(partId)].color = candidate; stats.colorsChanges += 1; }
    }
  }

  // ── 非候选决策与维度级弃权披露 ──
  for (const [name, result] of dimensions) {
    if (!isRecord(result)) {
      undecided.push({ dimension: name, code: 'dimension-unavailable', reason: `${name} 维度未运行，保留基线` });
      continue;
    }
    if (result.ok === true) {
      for (const row of result.rows) {
        if (row.decision === 'keep') stats.kept += 1;
        else if (row.decision === 'ambiguous') {
          undecided.push({ partId: row.partId, dimension: name, code: 'ambiguous', reason: '证据歧义，不猜，保留基线' });
          stats.ambiguous += 1;
        } else if (row.decision === 'insufficient') {
          undecided.push({ partId: row.partId, dimension: name, code: 'insufficient', reason: '证据不足，不猜，保留基线' });
          stats.insufficient += 1;
        }
      }
    }
    if (result.truncated === true) {
      undecided.push({ dimension: name, code: 'truncated-evidence', reason: `${name} 结果截断，该维度整体弃权，保留基线` });
      stats.truncatedDimensions += 1;
    }
  }

  // ── 结构候选应用 / 弃权 ──
  if (!isRecord(structure)) {
    undecided.push({ dimension: 'structure', code: 'structure-not-run', reason: '结构复核未运行，保留全部基线' });
    stats.structureAbstained = true;
  } else if (!structureReliable) {
    const decision = isRecord(structure.ranking) ? structure.ranking.decision : null;
    undecided.push(structure.ok === false
      ? { dimension: 'structure', code: 'structure-unreliable', reason: '结构复核失败，保留全部基线' }
      : { dimension: 'structure', code: 'structure-no-unique', reason: `结构无唯一可靠候选（decision=${decision || 'unknown'}），保留全部基线` });
    stats.structureAbstained = true;
  } else {
    const lockedRemoves = removeIds.filter((id) => lockedIds.has(id));
    if (lockedRemoves.length) {
      undecided.push({ dimension: 'structure', code: 'locked', reason: '结构候选涉及锁定实例，整条候选弃权，保留全部基线' });
      stats.locked += 1;
      stats.structureAbstained = true;
    } else if (conflictIds.size > 0) {
      undecided.push({ dimension: 'structure', code: 'structure-conflict', reason: '结构候选与 A/B 替换建议冲突：不双算，保留全部基线' });
      stats.conflicts += 1;
      stats.structureAbstained = true;
    } else {
      const keptRows = [];
      baseline.forEach((row, i) => { if (!removeSet.has(row.partId)) keptRows.push(proposed[i]); });
      const added = [];
      for (const part of addParts) {
        if (!isRecord(part) || typeof part.part !== 'string' || !hasOwn(catalog?.parts, part.part)) {
          return bail('structure-add-malformed', '结构候选新增件缺少合法件号，失败关闭');
        }
        const color = normalizeColor(part.color);
        if (color === null) return bail('structure-add-malformed', '结构候选新增件色号必须是整数或数字字符串，失败关闭');
        added.push({ partNo: part.part, color });
      }
      proposed.length = 0;
      proposed.push(...keptRows, ...added);
      stats.structureApplied = true;
    }
  }

  if (undecided.length > LIMITS.undecided) {
    undecided.length = LIMITS.undecided;
    stats.undecidedTruncated = true;
  }
  return { ok: errors.length === 0, errors, proposed, undecided, stats };
}

// ───────────────────────────── 结构摘要（可独立测试） ─────────────────────────────

/** 结构报告 → 紧凑摘要（只挑字段、封顶数组；不含路径/帧/缓冲）。 */
export function compactStructureSummary(report) {
  if (!isRecord(report)) {
    return {
      ran: false, ok: false, decision: null, bestId: null, kind: null, removeIds: [], addCount: 0,
      ranked: 0, hypotheses: 0, reasons: [], truncated: false, errorCount: 0, firstErrors: [],
    };
  }
  const ranking = isRecord(report.ranking) ? report.ranking : {};
  const hypotheses = Array.isArray(report.hypotheses) ? report.hypotheses : [];
  const best = typeof ranking.bestId === 'string'
    ? hypotheses.find((h) => isRecord(h) && h.id === ranking.bestId) || null : null;
  const rawErrors = Array.isArray(report.errors) ? report.errors : [];
  return {
    ran: true,
    ok: report.ok === true,
    decision: typeof ranking.decision === 'string' ? ranking.decision : null,
    bestId: ranking.bestId ?? null,
    kind: best ? best.kind : null,
    removeIds: best && Array.isArray(best.removeIds) ? best.removeIds.slice(0, LIMITS.removeIds) : [],
    addCount: best && Array.isArray(best.addParts) ? best.addParts.length : 0,
    ranked: Array.isArray(ranking.ranked) ? ranking.ranked.length : 0,
    hypotheses: hypotheses.length,
    reasons: Array.isArray(ranking.reasons) ? ranking.reasons.slice(0, LIMITS.reasons).map(scrub) : [],
    truncated: isRecord(report.stats) && report.stats.truncated === true,
    errorCount: rawErrors.length,
    firstErrors: rawErrors.slice(0, 3).map((row) => ({ code: scrub(row?.code), msg: scrub(row?.msg) })),
  };
}

// ───────────────────────────── 锁集合（可独立测试） ─────────────────────────────

/**
 * 汇总锁定实例：新鲜复核行的 effectiveLocked 是权威来源；模型显式锁标记做防御性并集。
 * 复核行畸形（缺 partId）返回 null → 协议失败关闭。
 */
export function collectLockedIds(model, reviewParts) {
  if (!Array.isArray(reviewParts)) return null;
  const locked = new Set();
  const rows = [];
  for (const row of reviewParts) {
    if (!isRecord(row) || typeof row.partId !== 'string') return null;
    rows.push(row);
  }
  for (const row of rows) {
    if (row.effectiveLocked === true) locked.add(row.partId);
  }
  if (isRecord(model) && Array.isArray(model.parts)) {
    const idSet = new Set(model.parts.filter((p) => isRecord(p) && typeof p.id === 'string').map((p) => p.id));
    for (const field of LOCK_LIST_FIELDS) {
      for (const source of [model?.[field], model?.meta?.[field]]) {
        for (const id of Array.isArray(source) ? source : []) {
          if (typeof id === 'string' && idSet.has(id)) locked.add(id);
        }
      }
    }
    for (const part of model.parts) {
      if (!isRecord(part) || typeof part.id !== 'string') continue;
      for (const field of LOCK_RAW_FIELDS) if (part[field] === true) locked.add(part.id);
    }
  }
  return locked;
}

// ───────────────────────────── 主编排 ─────────────────────────────

async function loadVisualModules(errors, seen) {
  const loaded = {};
  for (const [key, file, exportName] of MODULE_SPECS) {
    let ns;
    try {
      ns = await import(new URL(file, import.meta.url).href);
    } catch {
      addIssue(errors, seen, 'module-unavailable', `${file} 组件不可用（Phase 50 A/B 并行任务待联调）：${exportName}`);
      return null;
    }
    if (typeof ns?.[exportName] !== 'function') {
      addIssue(errors, seen, 'module-missing-export', `${file} 未导出同步函数 ${exportName}`);
      return null;
    }
    loaded[key] = ns[exportName];
  }
  return loaded;
}

/**
 * 主入口：reviewVisualParts(model, photoSet, catalog, options) → 报告对象（纯 JSON，可序列化）。
 * options: {dir, modelSha256, maskDir?, maxTrials?, deps?}；deps 仅测试注入。
 * ok:true  = 流程完成（含全部弃权、proposed 与 baseline 相同）；ok:false = 阶段/协议失败。
 */
export async function reviewVisualParts(model, photoSet, catalog, options = {}) {
  const errors = [];
  const warnings = [];
  const seen = new Set();
  const freshSeen = new Set();
  const report = {
    format: REVIEW_VISUAL_PARTS_FORMAT,
    ok: false,
    modelSha256: null,
    errors,
    warnings,
    stats: {
      contexts: 0,
      budget: { maxTrials: null, note: 'A/B 与结构复核共用全局预算，默认 24，范围 1..100' },
      baselineCount: 0,
      proposedCount: 0,
      shapesChanges: 0,
      colorsChanges: 0,
      kept: 0,
      ambiguous: 0,
      insufficient: 0,
      locked: 0,
      conflicts: 0,
      truncatedDimensions: 0,
      structureUsed: false,
      uncoveredInstances: 0,
      stages: {},
      skipped: {},
      repeatedIssues: 0,
    },
    identityAccepted: false,
    applied: 0,
    shapes: null,
    colors: null,
    structure: { ran: false, ok: false, decision: null, bestId: null, kind: null, removeIds: [], addCount: 0, ranked: 0, hypotheses: 0, reasons: [], truncated: false, errorCount: 0, firstErrors: [] },
    baseline: [],
    proposed: [],
    undecided: [],
    limitations: [...LIMITATIONS],
  };
  const fail = () => {
    report.baseline = [];
    report.proposed = [];
    report.undecided = [];
    report.ok = false;
    report.applied = 0;
    report.identityAccepted = false;
    return report;
  };

  const checked = checkVisualOptions(model, photoSet, catalog, options);
  addIssues(errors, seen, checked.errors);
  if (checked.errors.length) return fail();
  const opts = checked.opts;
  report.stats.budget.maxTrials = opts.maxTrials;
  report.modelSha256 = opts.modelSha256;

  // ── 基线（含模型级显式锁并集） ──
  const baseline = buildBaseline(model, catalog);
  addIssues(errors, seen, baseline.errors);
  if (!baseline.ok) return fail();
  report.baseline = baseline.rows.map(({ partNo, color }) => ({ partNo, color }));
  report.stats.baselineCount = baseline.rows.length;
  const modelIds = baseline.rows.map((row) => row.partId);
  const lockedIds = new Set(baseline.explicitLockedIds);

  // ── A/B 组件加载（生产路径：真实动态导入；deps 注入仅测试） ──
  let shapesFn;
  let colorsFn;
  let freshFn;
  let structureFn;
  if (opts.deps) {
    ({ loadFresh: freshFn, shapes: shapesFn, colors: colorsFn, reviewStructure: structureFn } = opts.deps);
  } else {
    const modules = await loadVisualModules(errors, seen);
    if (!modules) return fail();
    shapesFn = modules.shapes;
    colorsFn = modules.colors;
    freshFn = loadFreshCorrectionContext;
    structureFn = reviewStructure;
  }

  // ── 新鲜现场（与 review-structure 同一入口、同一校验链） ──
  let fresh;
  try {
    fresh = await freshFn(model, photoSet, catalog, {
      dir: opts.dir,
      modelSha256: opts.modelSha256,
      ...(opts.maskDir !== undefined ? { maskDir: opts.maskDir } : {}),
    }, { errors, warnings, seen: freshSeen, stats: report.stats, views: [] });
  } catch {
    addIssue(errors, seen, 'fresh-context-failed', '新鲜现场加载阶段执行失败（内部错误已阻止继续）');
    return fail();
  }
  if (!fresh || errors.length) {
    if (!errors.length) addIssue(errors, seen, 'fresh-context-failed', '新鲜现场加载未返回合法结果');
    return fail();
  }
  const contexts = Array.isArray(fresh.contexts) ? fresh.contexts : [];
  report.stats.contexts = contexts.length;
  report.stats.stages.fresh = {
    ok: true,
    contexts: contexts.length,
    views: Array.isArray(fresh.views) ? fresh.views.length : 0,
    reviewOk: isRecord(fresh.review) && fresh.review.ok === true,
    locationsOk: isRecord(fresh.locations) && fresh.locations.ok === true,
  };
  if (contexts.length === 0) {
    addIssue(errors, seen, 'contexts-empty', '没有可用于比对的已登记视角');
    return fail();
  }

  // ── 锁集合：新鲜复核行 effectiveLocked 为权威，模型显式标记并集 ──
  const reviewParts = isRecord(fresh.review) && Array.isArray(fresh.review.parts) ? fresh.review.parts : null;
  if (reviewParts === null) {
    addIssue(errors, seen, 'review-locks-invalid', '新鲜复核结果缺少 parts 数组，无法读取锁定标记');
    return fail();
  }
  const freshLocks = collectLockedIds(model, reviewParts);
  if (freshLocks === null) {
    addIssue(errors, seen, 'review-locks-invalid', '新鲜复核行缺少合法 partId，锁定标记不可信');
    return fail();
  }
  for (const id of freshLocks) lockedIds.add(id);
  report.stats.stages.locks = { locked: lockedIds.size };

  // ── A：件号识别（同步调用；ok:false → 失败；truncated → 弃权）。
  // A 契约要求 options.review 携带新鲜复核结果，以便独立核验新鲜复核锁（fail closed）。 ──
  let shapesResult;
  try {
    shapesResult = shapesFn(model, catalog, contexts, { maxTrials: opts.maxTrials, review: fresh.review });
  } catch {
    addIssue(errors, seen, 'shapes-stage-failed', 'shapes 组件执行失败（内部错误已阻止继续）');
    return fail();
  }
  const shapesCheck = validateVisualEnvelope(shapesResult, 'shapes', { modelIds, catalog });
  addIssues(errors, seen, shapesCheck.errors);
  if (!shapesCheck.ok) return fail();
  report.shapes = shapesCheck.cleaned;
  if (shapesCheck.cleaned.ok !== true) {
    addIssue(errors, seen, 'shapes-failed', 'shapes 组件报告自身失败（其 errors 已附在本报告）');
    for (const row of shapesCheck.cleaned.errors.slice(0, 3)) addIssues(errors, seen, [{ ...row, code: `shapes:${row.code}` }]);
    return fail();
  }
  if (shapesCheck.lossCount > 0) addIssue(warnings, seen, 'row-diagnostics-sanitized', `shapes 行诊断脱敏/封顶 ${shapesCheck.lossCount} 处${shapesCheck.loss.forbidden ? `（含禁用键 ${shapesCheck.loss.forbidden} 处）` : ''}（决策字段不受影响）`);

  // ── B：色号追踪（同 A 的严格口径；review 透传以备 B 侧核验，B 忽略未知键） ──
  let colorsResult;
  try {
    colorsResult = colorsFn(model, catalog, contexts, { maxTrials: opts.maxTrials, review: fresh.review });
  } catch {
    addIssue(errors, seen, 'colors-stage-failed', 'colors 组件执行失败（内部错误已阻止继续）');
    return fail();
  }
  const colorsCheck = validateVisualEnvelope(colorsResult, 'colors', { modelIds, catalog });
  addIssues(errors, seen, colorsCheck.errors);
  if (!colorsCheck.ok) return fail();
  report.colors = colorsCheck.cleaned;
  if (colorsCheck.cleaned.ok !== true) {
    addIssue(errors, seen, 'colors-failed', 'colors 组件报告自身失败（其 errors 已附在本报告）');
    for (const row of colorsCheck.cleaned.errors.slice(0, 3)) addIssues(errors, seen, [{ ...row, code: `colors:${row.code}` }]);
    return fail();
  }
  if (colorsCheck.lossCount > 0) addIssue(warnings, seen, 'row-diagnostics-sanitized', `colors 行诊断脱敏/封顶 ${colorsCheck.lossCount} 处${colorsCheck.loss.forbidden ? `（含禁用键 ${colorsCheck.loss.forbidden} 处）` : ''}（决策字段不受影响）`);

  // ── 既有结构复核（独立重载新鲜现场；失败 → 弃权 + 警告，不冒充成功） ──
  let structureReport = null;
  try {
    structureReport = await structureFn(model, photoSet, catalog, {
      dir: opts.dir,
      modelSha256: opts.modelSha256,
      maxTrials: opts.maxTrials,
    });
  } catch {
    structureReport = null;
    addIssue(warnings, seen, 'structure-stage-failed', '结构复核阶段执行失败，本维度弃权并保留全部基线');
  }
  report.structure = compactStructureSummary(structureReport);
  if (isRecord(structureReport) && structureReport.ok !== true) {
    addIssue(warnings, seen, 'structure-abstained', `结构复核未通过（ok:false），本维度弃权并保留全部基线：${report.structure.firstErrors.map((row) => row.code).join(',') || 'no-error-detail'}`);
  }

  // ── 合并 → 对照清单 ──
  const merged = buildProposed({
    baseline: baseline.rows,
    shapes: report.shapes,
    colors: report.colors,
    structure: structureReport,
    lockedIds,
    catalog,
  });
  addIssues(errors, seen, merged.errors);
  if (!merged.ok) return fail();
  report.proposed = merged.proposed;
  report.undecided = merged.undecided;
  Object.assign(report.stats, {
    proposedCount: merged.proposed.length,
    shapesChanges: merged.stats.shapesChanges,
    colorsChanges: merged.stats.colorsChanges,
    kept: merged.stats.kept,
    ambiguous: merged.stats.ambiguous,
    insufficient: merged.stats.insufficient,
    locked: merged.stats.locked,
    conflicts: merged.stats.conflicts,
    truncatedDimensions: merged.stats.truncatedDimensions,
    undecidedTruncated: merged.stats.undecidedTruncated === true,
    structureUsed: merged.stats.structureApplied === true,
  });
  const covered = new Set([...(report.shapes?.rows || []), ...(report.colors?.rows || [])].map((row) => row.partId));
  report.stats.uncoveredInstances = modelIds.filter((id) => !covered.has(id)).length;

  report.ok = errors.length === 0;
  report.applied = 0;
  report.identityAccepted = false;
  return report;
}

export default reviewVisualParts;
