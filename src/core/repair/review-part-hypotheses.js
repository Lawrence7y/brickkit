// Phase 41 D：零件候选求解 → 视觉排名 → 补拍规划。
// 只编排与汇总：新鲜现场证据统一来自 suggest-corrections.js 的 loadFreshCorrectionContext，
// 任何阶段错误或协议畸形都失败关闭；不写回文件、不确认零件身份、不把草稿当验收。
import { loadFreshCorrectionContext, loadModules } from './suggest-corrections.js';

export const REVIEW_PART_HYPOTHESES_FORMAT = 'brickkit-review-part-hypotheses/1';

const HEX64 = /^[0-9a-fA-F]{64}$/;
const SAFE_ID = /^[\w-]+$/;
const DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'keep']);
const LIMITS = Object.freeze({
  issues: 24, hypotheses: 512, ranked: 512, suggestions: 256, views: 256,
  reasons: 32, stageWarnings: 16, depth: 12, text: 240, nodes: 200000,
  selectionSuspects: 32, selectionBlocked: 32, selectionReasons: 16, selectionAmbiguities: 32,
});
const DROP = Symbol('sanitize-drop');
// 与 suggest-corrections 相同的输出卫生：原始帧、路径、时间戳和大缓冲不得进入报告。
const DROP_KEYS = new Set([
  'owners', 'ids', 'rgba', 'mask', 'file', 'path', 'dir', 'maskDir', 'photoFile',
  'buffer', 'raw', 'bytes', 'model', 'patch', 'edits', 'snapshot', 'contexts',
  'frames', 'registration', 'timestamp', 'time', 'date', 'startedAt', 'finishedAt',
  'durationMs', '_conflictKeys',
]);
const LIMITATIONS = Object.freeze([
  '本命令只生成供人工复核的零件候选、排名与补拍草稿，不会自动修改模型、零件状态、锁或照片清单。',
  '候选可行、排名靠前或补拍建议都不等于零件身份确认，也不改变 diff / validate / 实物验收结论。',
  '只有完整通过本地原图路径、SHA-256、掩膜与视角登记校验的新鲜现场才参与证据；任何阶段错误都会失败关闭。',
  '预算为零、证据不足、保护锁定或排名并列时如实返回弃权或空建议，不代表模型已经通过验证。',
  '不上传照片或模型，不写回任何文件；报告只含紧凑摘要，不含原始帧、绝对路径或二进制缓冲。',
]);
const AUTO_LIMITATION = '自动目标选择（--auto-targets）只按已登记整机视角的轮廓几何误差定位最可疑的一个实例，不确认身份、不把无关实例拼成联合请求；未发现疑点或目标全被锁定时如实弃权，不等于复核通过。';
const FINE_LIMITATION = '精细几何证据（--fine-geometry）只作为附加只读参考返回在 fineGeometry 中，不能冒充成功、不提升原排名，也不推翻物理门禁或零件身份结论。';
const SHAPE_EVIDENCE_LIMITATION = '形状证据跨底面候选扩展（仅 --auto-targets --adaptive --disambiguate、预算>0、目标合法且原同底面候选域已被真实 candidatePartNumbers+adaptiveRounds 最大轮次证明截断时触发）按已登记独立视角二值轮廓残差筛选额外的跨底面目录件号：近似预筛仅为有界召回，支持/回退来自固定基准相机的轮廓归属评估，独立组按 SHA-256 与球面 ≤20° 去重；同底面可穷尽时不启动扫描、保持原同底面范围且不假称全目录完整；触发时的有界省略如实披露、不注入 alternatives，>32 独立组全部纳入并披露而不裁去回退视角，不把 cleaned 展示副本作为求解器输入，不求解位姿、不检查锁、不确认身份、不写回。';
const DISAMBIGUATION_LIMITATION = '候选消歧（--disambiguate）隐含精细几何证据（fineGeometry:true）但不隐含 adaptive，只把已核验精细证据用于原方盒并列/不可分/不足时的参考收窄；精细缺失、截断、缺几何、裁切、回退冲突或单方向时保守回退到原始排名并写明原因，不确认身份、不写回、不推翻物理门禁或锁。';
const FINE_GEOMETRY_MODULE = '../photos/fine-part-evidence.js';
const FINE_GEOMETRY_EXPORT = 'compareFinePartEvidence';
const DISAMBIGUATION_MODULE = '../photos/disambiguate-parts.js';
const DISAMBIGUATION_EXPORT = 'disambiguateParts';
const DISAMBIGUATION_RETAKES_MODULE = '../photos/plan-disambiguation-retakes.js';
const DISAMBIGUATION_RETAKES_EXPORT = 'planDisambiguationRetakes';
const FINE_DEFAULT_MAX_CANDIDATES = 8;
const FINE_EXPANDED_MAX_CANDIDATES = 16;
const FINE_EXPANSION_MAX_PARTS = 16;
const FINE_EXPANSION_MAX_CONTEXTS = 12;
const FINE_GEOMETRY_STAGE_LIMITATIONS = Object.freeze([
  '精细几何证据只是附加只读参考：不改变物理候选、不提升排名、不推翻物理门禁，也不确认零件身份。',
]);

/**
 * 精细几何候选预算：默认 8；仅当自适应+精细双开关同时开启、小模型（≤16 实例）且已登记
 * 视角 ≤12 时，才按实际物理合法候选数在 8..16 之间扩展（上限 16，仍低于 42B 的硬上限）。
 * 其他情况恒为 8（`options.disambiguate === true` 隐含 fineGeometry:true，但仍需显式
 * `adaptive === true` 才扩展）。预算只是 compareFinePartEvidence 的 maxCandidates，不会
 * 预切 hypotheses：全部候选原样传入，超出预算时由 42B 如实返回 truncated/available:false。
 *
 * @param {object} model read-only model
 * @param {Array} contexts fresh registered contexts
 * @param {Array} hypotheses solved physical hypotheses (full list)
 * @param {{adaptive?:boolean, fineGeometry?:boolean, disambiguate?:boolean}} [options]
 * @returns {number} maxCandidates budget
 */
export function fineGeometryCandidateBudget(model, contexts, hypotheses, options = {}) {
  const opts = isRecord(options) ? options : {};
  const fineOn = opts.fineGeometry === true || opts.disambiguate === true;
  if (opts.adaptive !== true || !fineOn) return FINE_DEFAULT_MAX_CANDIDATES;
  const partCount = Array.isArray(model?.parts) ? model.parts.length : 0;
  const contextCount = Array.isArray(contexts) ? contexts.length : 0;
  if (partCount > FINE_EXPANSION_MAX_PARTS || contextCount > FINE_EXPANSION_MAX_CONTEXTS) {
    return FINE_DEFAULT_MAX_CANDIDATES;
  }
  const count = Array.isArray(hypotheses) ? hypotheses.length : 0;
  return Math.min(FINE_EXPANDED_MAX_CANDIDATES, Math.max(FINE_DEFAULT_MAX_CANDIDATES, count));
}

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const text = (v) => (typeof v === 'string' ? v : '');
const intOrNull = (v) => (Number.isInteger(v) ? v : null);
const ABS_PATH = /[A-Za-z]:[\\/][^\s"'<>，。；：、]+|(?<![\w.])\/[^\s"'<>，。；：、]+\/[^\s"'<>，。；：、]+/g;
const scrub = (v) => text(v).slice(0, LIMITS.text).replace(ABS_PATH, '<path>');

function compactIssue(row, stage) {
  const out = {
    code: scrub(row?.code) || 'issue',
    msg: scrub(row?.msg) || scrub(row?.error) || '阶段报告错误',
  };
  if (stage) out.stage = stage;
  for (const key of ['partId', 'photoId', 'trialId', 'hypothesisId']) {
    const value = text(row?.[key]);
    if (value) out[key] = scrub(value);
  }
  return out;
}

function issueKey(row) {
  return JSON.stringify([row.code, row.msg, row.partId || '', row.photoId || '', row.trialId || '', row.hypothesisId || '', row.stage || '']);
}

function addIssues(target, seen, rows, stage) {
  let repeated = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isRecord(row) && typeof row !== 'string') { repeated += 1; continue; }
    const normalized = compactIssue(isRecord(row) ? row : { msg: row }, stage);
    const key = issueKey(normalized);
    if (seen.has(key)) { repeated += 1; continue; }
    seen.add(key);
    if (target.length < LIMITS.issues) target.push(normalized);
    else repeated += 1;
  }
  return repeated;
}

function protocolError(errors, seen, stage, code, msg) {
  addIssues(errors, seen, [{ code, msg }], stage);
}

// 紧凑保留阶段级问题：顶层 warnings 容量有限，后续阶段的弃权/截断原因不能被前 24 条证据警告淹没。
function stageIssues(rows) {
  const kept = [];
  const seen = new Set();
  let repeated = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!isRecord(row) && typeof row !== 'string') { repeated += 1; continue; }
    const normalized = compactIssue(isRecord(row) ? row : { msg: row });
    const key = issueKey(normalized);
    if (seen.has(key)) { repeated += 1; continue; }
    seen.add(key);
    if (kept.length < LIMITS.stageWarnings) kept.push(normalized);
    else repeated += 1;
  }
  return { warnings: kept, warningCount: (Array.isArray(rows) ? rows.length : 0), warningsOmitted: repeated };
}

// 语义摘要允许 null（例如未覆盖实例为 null），但绝不保留原始帧、路径或大缓冲。
function sanitize(value, depth = 0, budget = { nodes: 0, truncated: 0 }, preserveNull = false) {
  if (value === undefined || depth > LIMITS.depth) return DROP;
  budget.nodes += 1;
  if (budget.nodes > LIMITS.nodes) { budget.truncated += 1; return DROP; }
  if (value === null) return preserveNull ? null : DROP;
  if (typeof value === 'string') return scrub(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : DROP;
  if (typeof value === 'boolean') return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return DROP;
  if (Array.isArray(value)) {
    const out = [];
    for (const item of value) {
      const clean = sanitize(item, depth + 1, budget, preserveNull);
      if (clean !== DROP) out.push(clean);
    }
    return out;
  }
  if (isRecord(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (DROP_KEYS.has(key) || key.startsWith('_')) continue;
      const clean = sanitize(item, depth + 1, budget, preserveNull);
      if (clean !== DROP) out[key] = clean;
    }
    return out;
  }
  return DROP;
}

const cleaned = (value, budget, preserveNull = false) => {
  const out = sanitize(value, 0, budget, preserveNull);
  return out === DROP ? null : out;
};

// 上游若声称已确认身份、已写回或非布尔截断，必须显式拒绝；不能用 forceIdentity 抹平矛盾。
function rejectContradictions(value, stageName, errors, seen, depth = 0, budget = { nodes: 0 }) {
  if (value === null || value === undefined || depth > LIMITS.depth) return;
  budget.nodes += 1;
  if (budget.nodes > LIMITS.nodes) {
    protocolError(errors, seen, stageName, 'protocol-inspection-truncated', '阶段输出过大，无法完成协议核验');
    return;
  }
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    protocolError(errors, seen, stageName, 'protocol-buffer-rejected', '阶段输出含二进制缓冲，拒绝汇总');
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) rejectContradictions(item, stageName, errors, seen, depth + 1, budget);
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'identityAccepted' && item === true) {
      protocolError(errors, seen, stageName, 'protocol-identity-accepted', '阶段输出声称 identityAccepted=true，拒绝汇总');
    } else if (key === 'applied' && item !== 0) {
      protocolError(errors, seen, stageName, 'protocol-applied-nonzero', '阶段输出声称 applied 非 0，拒绝汇总');
    } else if (key === 'truncated' && typeof item !== 'boolean'
      && !(stageName === 'retakes' && Number.isInteger(item) && item >= 0)) {
      // Phase 43C 补拍规划在 budget.hypotheses.truncated 使用非负整数计数；只对 retakes 允许该计数。
      protocolError(errors, seen, stageName, 'protocol-truncated-invalid', '阶段输出的 truncated 必须是布尔值');
    }
    rejectContradictions(item, stageName, errors, seen, depth + 1, budget);
  }
}

function enforceIdentityFalse(value) {
  if (Array.isArray(value)) { for (const item of value) enforceIdentityFalse(item); return; }
  if (!isRecord(value)) return;
  for (const [key, item] of Object.entries(value)) {
    if (key === 'identityAccepted') value[key] = false;
    else enforceIdentityFalse(item);
  }
}

function capped(list, limit, name, stats) {
  const rows = Array.isArray(list) ? list : [];
  if (rows.length <= limit) return rows;
  stats.truncatedCollections = stats.truncatedCollections || {};
  stats.truncatedCollections[name] = { kept: limit, total: rows.length };
  return rows.slice(0, limit);
}

async function loadDisambiguationStage(errors, seen) {
  let mod = null;
  try {
    mod = await import(new URL(DISAMBIGUATION_MODULE, import.meta.url).href);
  } catch {
    mod = null;
  }
  if (!mod || typeof mod[DISAMBIGUATION_EXPORT] !== 'function') {
    protocolError(errors, seen, 'disambiguation', 'disambiguation-unavailable',
      `候选消歧组件不可用（未找到 ${DISAMBIGUATION_MODULE} 或未导出 ${DISAMBIGUATION_EXPORT}）`);
    return null;
  }
  return mod[DISAMBIGUATION_EXPORT];
}

function validateDisambiguationStage(result, hypothesisIds, errors, seen) {
  if (!isRecord(result) || typeof result.ok !== 'boolean' || !DECISIONS.has(result.decision)
    || !(result.bestId === null || typeof result.bestId === 'string')
    || !Array.isArray(result.ranked) || !Array.isArray(result.reasons)
    || result.reasons.some((r) => typeof r !== 'string')
    || typeof result.usedFine !== 'boolean' || typeof result.truncated !== 'boolean'
    || result.identityAccepted !== false || result.applied !== 0) {
    protocolError(errors, seen, 'disambiguation', 'disambiguation-invalid', '候选消歧结果不符合协议');
    return false;
  }
  rejectContradictions(result, 'disambiguation', errors, seen);
  if (result.ok !== true) {
    protocolError(errors, seen, 'disambiguation', 'disambiguation-failed', '候选消歧阶段未成功返回');
  }
  if ((result.decision === 'review-candidate') !== (result.bestId !== null)) {
    protocolError(errors, seen, 'disambiguation', 'disambiguation-best-id-mismatch', 'review-candidate 必须有 bestId，其余决策必须没有 bestId');
  }
  if (result.bestId !== null && !hypothesisIds.has(result.bestId)) {
    protocolError(errors, seen, 'disambiguation', 'disambiguation-best-id-unknown', '消歧最优候选不在本次物理候选结果中');
  }
  if (result.ranked.length !== hypothesisIds.size) {
    protocolError(errors, seen, 'disambiguation', 'disambiguation-ranked-incomplete', '消歧排序必须覆盖全部物理候选');
  }
  const seenIds = new Set();
  const ranks = new Set();
  for (const row of result.ranked) {
    const deltaOk = isRecord(row) && (row.delta === null || (typeof row.delta === 'number' && Number.isFinite(row.delta)));
    const supportOk = isRecord(row) && (row.support === null || (Number.isInteger(row.support) && row.support >= 0));
    const regressOk = isRecord(row) && (row.regress === null || (Number.isInteger(row.regress) && row.regress >= 0));
    if (!isRecord(row) || typeof row.id !== 'string' || !hypothesisIds.has(row.id) || seenIds.has(row.id)
      || !Number.isInteger(row.baseRank) || row.baseRank < 1 || row.baseRank > hypothesisIds.size
      || !Number.isInteger(row.rank) || row.rank < 1 || row.rank > hypothesisIds.size || ranks.has(row.rank)
      || !deltaOk || !supportOk || !regressOk
      || !Array.isArray(row.reasons) || row.reasons.some((r) => typeof r !== 'string')) {
      protocolError(errors, seen, 'disambiguation', 'disambiguation-row-malformed', '消歧排序行缺少合法编号、原始/新序号、精细数值或原因');
      continue;
    }
    seenIds.add(row.id);
    ranks.add(row.rank);
  }
  if (seenIds.size !== hypothesisIds.size || [...hypothesisIds].some((id) => !seenIds.has(id)) || ranks.size !== hypothesisIds.size) {
    protocolError(errors, seen, 'disambiguation', 'disambiguation-ranked-incomplete', '消歧排序必须唯一覆盖全部物理候选');
  }
  return errors.length === 0;
}

async function runDisambiguation(model, catalog, contexts, hypotheses, ranking, fine, options, errors, seen, stats) {
  const fn = await loadDisambiguationStage(errors, seen);
  if (!fn) return null;
  let result;
  try {
    result = fn(model, catalog, contexts, hypotheses, ranking, fine, options);
  } catch (e) {
    protocolError(errors, seen, 'disambiguation', 'disambiguation-stage-failed', `候选消歧阶段执行失败（内部错误已阻止继续）：${scrub(e?.message)}`);
    return null;
  }
  const hypothesisIds = new Set((Array.isArray(hypotheses) ? hypotheses : [])
    .filter((h) => isRecord(h) && typeof h.id === 'string')
    .map((h) => h.id));
  if (!validateDisambiguationStage(result, hypothesisIds, errors, seen)) return null;
  stats.stages.disambiguation = {
    ok: result.ok === true,
    decision: result.decision,
    bestId: result.bestId,
    ranked: result.ranked.length,
    usedFine: result.usedFine === true,
    truncated: result.truncated === true,
  };
  return result;
}

async function runDisambiguationRetakes(model, catalog, params, errors, seen) {
  let mod = null;
  try {
    mod = await import(new URL(DISAMBIGUATION_RETAKES_MODULE, import.meta.url).href);
  } catch {
    mod = null;
  }
  if (!mod || typeof mod[DISAMBIGUATION_RETAKES_EXPORT] !== 'function') {
    protocolError(errors, seen, 'retakes', 'plan-disambiguation-retakes-unavailable',
      `消歧补拍规划组件不可用（未找到 ${DISAMBIGUATION_RETAKES_MODULE} 或未导出 ${DISAMBIGUATION_RETAKES_EXPORT}）`);
    return null;
  }
  try {
    return mod[DISAMBIGUATION_RETAKES_EXPORT](model, catalog, params);
  } catch (e) {
    protocolError(errors, seen, 'retakes', 'retakes-stage-failed', `补拍规划阶段执行失败（内部错误已阻止继续）：${scrub(e?.message)}`);
    return null;
  }
}

function ambiguityScopeIds(ambiguities, modelIdSet) {
  const out = new Set();
  const walk = (value, depth = 0) => {
    if (depth > 8) return;
    if (typeof value === 'string') {
      if (modelIdSet.has(value)) out.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item, depth + 1);
      return;
    }
    if (isRecord(value)) {
      for (const item of Object.values(value)) walk(item, depth + 1);
    }
  };
  for (const row of Array.isArray(ambiguities) ? ambiguities : []) walk(row);
  return out.size ? out : modelIdSet;
}

function validateRetakesStage(planned, params) {
  const { opts, expectedDecision, scopeIds, errors, seen, stats, warnings } = params;
  stats.stages.retakes = {
    ok: planned?.ok === true,
    suggestions: Array.isArray(planned?.suggestions) ? planned.suggestions.length : 0,
    budget: opts.maxRetakes,
  };
  if (!isRecord(planned) || planned.ok !== true || !Array.isArray(planned.errors)
    || !Array.isArray(planned.warnings) || !Array.isArray(planned.suggestions)
    || !isRecord(planned.summary) || !isRecord(planned.budget)) {
    protocolError(errors, seen, 'retakes', 'retakes-invalid', '补拍规划结果不符合协议');
    addIssues(errors, seen, planned?.errors, 'retakes');
    return false;
  }
  rejectContradictions(planned, 'retakes', errors, seen);
  stats.repeatedIssues += addIssues(errors, seen, planned.errors, 'retakes');
  stats.repeatedIssues += addIssues(warnings, seen, planned.warnings, 'retakes');
  if (planned.suggestions.length > opts.maxRetakes) {
    protocolError(errors, seen, 'retakes', 'retakes-budget-exceeded', '补拍建议超过 maxRetakes 预算');
  }
  if (planned.summary.decision !== expectedDecision) {
    protocolError(errors, seen, 'retakes', 'retakes-summary-decision-mismatch', '补拍摘要的决策必须来自同一次排名');
  }
  if (planned.budget.maxRetakes !== opts.maxRetakes) {
    protocolError(errors, seen, 'retakes', 'retakes-budget-mismatch', '补拍预算与请求预算不一致');
  }
  for (const key of ['coveredInstances', 'uncoveredInstances', 'visibleButIndistinctInstances', 'occludedInstances']) {
    if (planned.summary[key] !== undefined) {
      const rows = planned.summary[key];
      if (!Array.isArray(rows) || rows.some((id) => typeof id !== 'string' || !scopeIds.has(id))) {
        protocolError(errors, seen, 'retakes', 'retakes-summary-instances-invalid', `补拍摘要 ${key} 只能引用本次请求的实例`);
      }
    }
  }
  for (const row of planned.suggestions) {
    if (!isRecord(row)) {
      protocolError(errors, seen, 'retakes', 'retakes-suggestion-malformed', '补拍建议必须是对象');
      continue;
    }
    if (!Array.isArray(row.partIds) || row.partIds.some((id) => typeof id !== 'string' || !scopeIds.has(id))) {
      protocolError(errors, seen, 'retakes', 'retakes-suggestion-out-of-scope', '补拍建议不得改变目标外实例');
    }
  }
  return errors.length === 0;
}

function checkOptions(model, photoSet, catalog, options) {
  const errors = [];
  const opts = isRecord(options) ? options : {};
  if (!isRecord(model) || !Array.isArray(model.parts)) errors.push({ code: 'model-invalid', msg: 'model 必须是含 parts 数组的对象' });
  if (!isRecord(photoSet) || !Array.isArray(photoSet.photos)) errors.push({ code: 'photos-invalid', msg: 'photoSet 必须是含 photos 数组的对象' });
  if (!isRecord(catalog) || !isRecord(catalog.parts)) errors.push({ code: 'catalog-invalid', msg: 'catalog 必须含 parts 表' });
  if (typeof opts.dir !== 'string' || !opts.dir.trim()) errors.push({ code: 'dir-missing', msg: '必须提供照片根目录' });
  if (opts.maskDir !== undefined && (typeof opts.maskDir !== 'string' || !opts.maskDir.trim())) {
    errors.push({ code: 'mask-dir-invalid', msg: 'maskDir 必须是非空路径' });
  }
  if (!HEX64.test(text(opts.modelSha256))) errors.push({ code: 'model-sha-invalid', msg: 'modelSha256 必须是模型文件字节的 SHA-256' });
  for (const [key, code, label] of [
    ['autoTargets', 'auto-targets-invalid', 'autoTargets'],
    ['adaptive', 'adaptive-invalid', 'adaptive'],
    ['fineGeometry', 'fine-geometry-invalid', 'fineGeometry'],
    ['disambiguate', 'disambiguate-invalid', 'disambiguate'],
  ]) {
    if (opts[key] !== undefined && typeof opts[key] !== 'boolean') errors.push({ code, msg: `${label} 必须是布尔值` });
  }
  const autoTargets = opts.autoTargets === true;
  const adaptive = opts.adaptive === true;
  const disambiguate = opts.disambiguate === true;
  // 显式 --disambiguate 隐含 fineGeometry:true，但不隐含 adaptive（自适应搜索仍需显式开启）。
  const fineGeometry = opts.fineGeometry === true || disambiguate;
  // 自动目标模式省略 partIds；默认预算沿用 CLI 的 24/3，零预算语义不变。
  const maxTrials = autoTargets && opts.maxTrials === undefined ? 24 : opts.maxTrials;
  const maxRetakes = autoTargets && opts.maxRetakes === undefined ? 3 : opts.maxRetakes;
  if (!Number.isInteger(maxTrials) || maxTrials < 0 || maxTrials > 100) {
    errors.push({ code: 'max-trials-invalid', msg: 'maxTrials 必须是 0..100 的整数' });
  }
  if (!Number.isInteger(maxRetakes) || maxRetakes < 0 || maxRetakes > 5) {
    errors.push({ code: 'max-retakes-invalid', msg: 'maxRetakes 必须是 0..5 的整数' });
  }
  const hasObservations = opts.observations !== undefined;
  if (hasObservations && !isRecord(opts.observations)) errors.push({ code: 'observations-invalid', msg: 'observations 必须是 JSON 对象' });
  const hasRegions = opts.regions !== undefined;
  if (hasRegions && !Array.isArray(opts.regions)) errors.push({ code: 'regions-invalid', msg: 'regions 必须是 JSON 数组' });
  if (opts.fieldConstraints !== undefined && !isRecord(opts.fieldConstraints)) {
    errors.push({ code: 'field-constraints-invalid', msg: 'fieldConstraints 必须是 JSON 对象' });
  }

  const ids = [];
  for (const part of Array.isArray(model?.parts) ? model.parts : []) {
    if (isRecord(part) && typeof part.id === 'string' && part.id.trim()) ids.push(part.id);
  }
  const idSet = new Set(ids);
  const alternatives = {};
  let partIds = null;
  if (autoTargets) {
    // 自动目标与手工目标互斥：不得提供 partIds 或显式替代件，也不拼联合请求。
    if (opts.partIds !== undefined) {
      errors.push({ code: 'auto-targets-part-ids-conflict', msg: 'autoTargets=true 时不得提供 partIds（与手工目标互斥）' });
    }
    if (opts.alternatives !== undefined && !(isRecord(opts.alternatives) && Object.keys(opts.alternatives).length === 0)) {
      errors.push({ code: 'auto-targets-alternatives-conflict', msg: 'autoTargets=true 时不得提供 alternatives（自动目标不接收显式替代件）' });
    }
  } else {
    partIds = opts.partIds;
    if (!Array.isArray(partIds) || partIds.length < 1 || partIds.length > 3
      || partIds.some((v) => typeof v !== 'string' || !SAFE_ID.test(v))) {
      errors.push({ code: 'part-ids-invalid', msg: 'partIds 必须是 1..3 个合法实例编号' });
    } else if (new Set(partIds).size !== partIds.length || partIds.some((v) => !idSet.has(v))) {
      errors.push({ code: 'part-ids-unknown', msg: 'partIds 不得重复且必须都在模型中' });
    }
    const rawAlternatives = opts.alternatives;
    if (rawAlternatives !== undefined && !isRecord(rawAlternatives)) {
      errors.push({ code: 'alternatives-invalid', msg: 'alternatives 必须是 {partId: [件号]} 对象' });
    } else if (isRecord(rawAlternatives)) {
      for (const [partId, list] of Object.entries(rawAlternatives)) {
        if (!Array.isArray(partIds) || !partIds.includes(partId)) {
          errors.push({ code: 'alternatives-out-of-scope', msg: 'alternatives 只能覆盖本次请求的实例', partId });
          continue;
        }
        if (!Array.isArray(list) || !list.length || list.some((v) => typeof v !== 'string' || !SAFE_ID.test(v))) {
          errors.push({ code: 'alternatives-invalid', msg: '替代件号必须是非空列表', partId });
          continue;
        }
        if (list.some((v) => !isRecord(catalog?.parts) || !Object.prototype.hasOwnProperty.call(catalog.parts, v))) {
          errors.push({ code: 'alternative-unknown', msg: '指定的替代零件号不在目录中', partId });
          continue;
        }
        alternatives[partId] = [...new Set(list)];
      }
    }
  }

  if (errors.length) return { errors, opts: null };
  return {
    errors,
    opts: {
      ...opts,
      autoTargets,
      adaptive,
      fineGeometry,
      disambiguate,
      maxTrials,
      maxRetakes,
      partIds: autoTargets ? null : [...partIds],
      alternatives,
      hasObservations,
      hasRegions,
    },
  };
}

/**
 * 只读零件候选复核编排。新鲜现场只加载一次；三个阶段都同步、都必须通过协议校验。
 * @param {object} model 模型（只读）
 * @param {object} photoSet 照片清单（只读）
 * @param {object} catalog CLI 合并后的零件目录（只读）
 * @param {object} options dir/maskDir/modelSha256/partIds/alternatives/maxTrials/maxRetakes/observations/regions/fieldConstraints/autoTargets/adaptive/fineGeometry/disambiguate
 */
export async function reviewPartHypotheses(model, photoSet, catalog, options = {}) {
  const checked = checkOptions(model, photoSet, catalog, options);
  const opts = checked.opts || {};
  const autoMode = opts.autoTargets === true;
  const fineMode = opts.fineGeometry === true;
  const disambiguateMode = opts.disambiguate === true;
  const sanitizeBudget = { nodes: 0, truncated: 0 };
  const report = {
    format: REVIEW_PART_HYPOTHESES_FORMAT,
    ok: false,
    modelSha256: null,
    errors: [],
    warnings: [],
    stats: {},
    context: { summary: {}, views: [] },
    physical: { hypotheses: [], stats: { evaluated: 0, truncated: false }, blocked: [], warnings: [], warningCount: 0, warningsOmitted: 0 },
    ranking: { decision: null, bestId: null, ranked: [], reasons: [], stats: {}, truncated: false, warnings: [], warningCount: 0, warningsOmitted: 0 },
    retakes: { suggestions: [], summary: {}, budget: {}, warnings: [], warningCount: 0, warningsOmitted: 0 },
    limitations: [
      ...LIMITATIONS,
      ...(autoMode ? [AUTO_LIMITATION] : []),
      ...(fineMode ? [FINE_LIMITATION] : []),
      ...(disambiguateMode ? [DISAMBIGUATION_LIMITATION] : []),
    ],
    applied: 0,
    identityAccepted: false,
  };
  const { errors, warnings } = report;
  const seen = new Set();
  const stats = report.stats;
  stats.reviewBudget = 0;
  stats.trialBudget = Number.isInteger(opts.maxTrials) ? opts.maxTrials : null;
  stats.retakeBudget = Number.isInteger(opts.maxRetakes) ? opts.maxRetakes : null;
  stats.budgetNote = '新鲜零件复核固定 maxTrials=0 只取候选与锁定；本命令的试换预算由 maxTrials 控制，补拍预算由 maxRetakes 控制。';
  stats.stages = {};
  stats.skipped = {};
  stats.repeatedIssues = 0;
  stats.inputs = {
    partIds: Array.isArray(opts.partIds) ? [...opts.partIds] : [],
    alternatives: Object.fromEntries(Object.entries(opts.alternatives || {}).map(([id, list]) => [id, list.length])),
    observations: { provided: opts.hasObservations === true },
    regions: { provided: opts.hasRegions === true, count: opts.hasRegions ? opts.regions.length : 0 },
    fieldConstraints: { provided: isRecord(opts.fieldConstraints), entries: isRecord(opts.fieldConstraints) ? Object.keys(opts.fieldConstraints).length : 0 },
    // 仅在启用时出现：默认手工调用的输出字段保持逐字节不变。
    ...(opts.autoTargets === true ? { autoTargets: true } : {}),
    ...(opts.adaptive === true ? { adaptive: true } : {}),
    ...(opts.fineGeometry === true ? { fineGeometry: true } : {}),
    ...(opts.disambiguate === true ? { disambiguate: true } : {}),
  };
  const finalize = (ok) => {
    const payload = {
      ...report,
      ok: ok === true && errors.length === 0,
      errors: errors.slice(0, LIMITS.issues),
      warnings: warnings.slice(0, LIMITS.issues),
      stats: { ...stats, sanitizedNodesTruncated: sanitizeBudget.truncated },
    };
    enforceIdentityFalse(payload);
    return payload;
  };
  const stop = () => finalize(false);

  for (const issue of checked.errors) addIssues(errors, seen, [issue], 'options');
  if (errors.length) return stop();

  // sink 与 loader 参数沿用 suggest-corrections.js#suggestCorrections 的真实调用约定。
  let fresh;
  try {
    fresh = await loadFreshCorrectionContext(model, photoSet, catalog, {
      dir: opts.dir,
      ...(opts.maskDir ? { maskDir: opts.maskDir } : {}),
      ...(opts.hasObservations ? { observations: opts.observations } : {}),
      ...(opts.hasRegions ? { regions: opts.regions } : {}),
      modelSha256: opts.modelSha256,
    }, { errors, warnings, seen, stats, views: report.context.views });
  } catch {
    protocolError(errors, seen, 'context', 'fresh-context-failed', '新鲜现场加载阶段执行失败（内部错误已阻止继续）');
    return stop();
  }
  if (!fresh) return stop();
  const { review, contexts } = fresh;
  report.modelSha256 = HEX64.test(text(fresh.sha)) ? text(fresh.sha).toLowerCase() : text(opts.modelSha256).toLowerCase();
  stats.contexts = contexts.length;
  report.context.views = capped(cleaned(report.context.views, sanitizeBudget), LIMITS.views, 'views', stats);
  report.context.summary = {
    review: cleaned(review?.stats ?? null, sanitizeBudget, true),
    locations: cleaned(fresh.locations?.stats ?? null, sanitizeBudget, true),
    views: report.context.views.length,
    contexts: contexts.length,
  };

  // 自动目标：只在实际复核目标确定后，才把该实例交给原物理/排名/补拍阶段。
  let targetIds = Array.isArray(opts.partIds) ? [...opts.partIds] : [];
  if (autoMode) {
    const selectionStage = await loadModules([
      ['select-review-targets', '../photos/select-review-targets.js', 'selectReviewTargets'],
    ], errors, seen);
    if (!selectionStage) return stop();
    let selected;
    try {
      selected = selectionStage['select-review-targets'](model, catalog, contexts, {
        review,
        ...(opts.hasObservations ? { observations: opts.observations } : {}),
        ...(opts.fieldConstraints !== undefined ? { fieldConstraints: opts.fieldConstraints } : {}),
        modelSha256: report.modelSha256,
        ...(disambiguateMode ? { disambiguate: true } : {}),
      });
    } catch (e) {
      protocolError(errors, seen, 'selection', 'selection-stage-failed', `自动目标选择阶段执行失败（内部错误已阻止继续）：${scrub(e?.message)}`);
      return stop();
    }
    stats.stages.selection = {
      ok: selected?.ok === true,
      views: intOrNull(selected?.stats?.usableViews),
      suspects: Array.isArray(selected?.suspects) ? selected.suspects.length : 0,
      totalSuspects: intOrNull(selected?.stats?.suspectsTotal),
      truncated: selected?.truncated === true,
      selected: Array.isArray(selected?.selectedPartIds) ? selected.selectedPartIds.length : 0,
    };
    if (!isRecord(selected) || typeof selected.ok !== 'boolean' || !Array.isArray(selected.errors)
      || !Array.isArray(selected.warnings) || !Array.isArray(selected.selectedPartIds)
      || !Array.isArray(selected.suspects) || !Array.isArray(selected.blocked)
      || !Array.isArray(selected.reasons) || typeof selected.truncated !== 'boolean'
      || !isRecord(selected.stats)) {
      protocolError(errors, seen, 'selection', 'selection-invalid', '自动目标选择结果不符合协议');
      addIssues(errors, seen, selected?.errors, 'selection');
      return stop();
    }
    rejectContradictions(selected, 'selection', errors, seen);
    stats.repeatedIssues += addIssues(errors, seen, selected.errors, 'selection');
    stats.repeatedIssues += addIssues(warnings, seen, selected.warnings, 'selection');
    if (selected.ok !== true && selected.errors.length === 0) {
      protocolError(errors, seen, 'selection', 'selection-failed', '自动目标选择失败但没有给出错误明细');
    }
    if (selected.selectedPartIds.length > 1) {
      protocolError(errors, seen, 'selection', 'selection-too-many-targets', '自动目标选择最多只能给出一个复核目标，禁止把多个实例拼成联合请求');
    }
    const suspectIds = new Set();
    const modelIdSet = new Set();
    for (const part of model.parts) {
      if (isRecord(part) && typeof part.id === 'string') modelIdSet.add(part.id);
    }
    for (const row of selected.suspects) {
      if (!isRecord(row) || typeof row.partId !== 'string' || !modelIdSet.has(row.partId)
        || suspectIds.has(row.partId) || typeof row.score !== 'number' || !Number.isFinite(row.score)
        || !Number.isInteger(row.views) || row.views < 0
        || !Array.isArray(row.reasons) || row.reasons.some((r) => typeof r !== 'string')) {
        protocolError(errors, seen, 'selection', 'selection-suspect-malformed', '自动目标疑点行缺少合法实例、分数、视角数或原因');
        continue;
      }
      suspectIds.add(row.partId);
    }
    for (const id of selected.selectedPartIds) {
      if (typeof id !== 'string' || !suspectIds.has(id)) {
        protocolError(errors, seen, 'selection', 'selection-target-unknown', '自动选出的复核目标必须来自本次疑点列表');
      }
    }
    if (selected.ambiguities !== undefined && !Array.isArray(selected.ambiguities)) {
      protocolError(errors, seen, 'selection', 'selection-ambiguities-invalid', '自动目标选择的 selection.ambiguities 必须是数组');
    }
    if (errors.length) return stop();
    targetIds = [...selected.selectedPartIds];
    report.selection = {
      selectedPartIds: [...targetIds],
      suspects: capped(cleaned(selected.suspects, sanitizeBudget), LIMITS.selectionSuspects, 'suspects', stats),
      blocked: capped(cleaned(selected.blocked, sanitizeBudget), LIMITS.selectionBlocked, 'selectionBlocked', stats),
      reasons: capped(cleaned(selected.reasons, sanitizeBudget), LIMITS.selectionReasons, 'selectionReasons', stats),
      truncated: selected.truncated === true,
      warnings: capped(cleaned(selected.warnings, sanitizeBudget), LIMITS.selectionReasons, 'selectionWarnings', stats),
      stats: cleaned(selected.stats, sanitizeBudget, true),
      limitations: capped(cleaned(selected.limitations ?? [], sanitizeBudget), LIMITS.selectionReasons, 'selectionLimitations', stats),
      ...(selected.ambiguities !== undefined
        ? { ambiguities: capped(cleaned(selected.ambiguities, sanitizeBudget, true), LIMITS.selectionAmbiguities, 'selectionAmbiguities', stats) }
        : {}),
    };
    stats.inputs.partIds = [...targetIds];
  }

  const stage = await loadModules([
    ['part-hypotheses', './part-hypotheses.js', 'solvePartHypotheses'],
    ['part-evidence', '../photos/part-hypothesis-evidence.js', 'rankPartHypotheses'],
    ...(disambiguateMode ? [] : [['part-retakes', '../photos/plan-part-retakes.js', 'planPartRetakes']]),
  ], errors, seen);
  if (!stage) return stop();

  // 无可选自动目标（无疑点或全被锁定）：如实弃权，不试换、不补拍；仍不等于复核通过。
  if (autoMode && targetIds.length === 0) {
    const abstainReason = text(report.selection?.reasons?.[0]) || 'no-auto-targets';
    const ambiguities = Array.isArray(report.selection?.ambiguities) ? report.selection.ambiguities : [];
    const emptyBlockedMsg = disambiguateMode && ambiguities.length > 0
      ? `自动目标选择为空（${abstainReason}）：未执行物理试换；补拍建议（如有）仅用于核验歧义邻接区域，不构成物理选择，也不代表候选已区分`
      : `自动目标选择为空（${abstainReason}）：未执行物理试换，不生成补拍建议`;
    stats.stages.physical = { ok: true, skipped: true, reason: abstainReason, hypotheses: 0, evaluated: 0, truncated: false };
    stats.stages.ranking = { ok: true, skipped: true, reason: abstainReason, ranked: 0, bestId: null };
    stats.stages.retakes = { ok: true, skipped: true, reason: abstainReason, suggestions: 0, budget: opts.maxRetakes };
    report.physical = {
      hypotheses: [],
      stats: { evaluated: 0, truncated: false },
      blocked: [{ code: 'auto-targets-empty', msg: emptyBlockedMsg, reason: abstainReason }],
      warnings: [], warningCount: 0, warningsOmitted: 0,
    };
    report.ranking = {
      decision: 'insufficient',
      bestId: null,
      ranked: [],
      reasons: ['no-auto-targets', abstainReason].filter((v, i, all) => all.indexOf(v) === i),
      stats: { evaluated: 0, hypotheses: 0 },
      truncated: false,
      warnings: [], warningCount: 0, warningsOmitted: 0,
    };
    report.retakes = {
      suggestions: [],
      summary: { decision: 'insufficient', planned: false, reason: abstainReason, totalSuggestions: 0 },
      budget: { maxRetakes: opts.maxRetakes, hypotheses: { total: 0, evaluated: 0 }, directions: { total: 0, scored: 0, selected: 0, existingExcluded: 0, selectedNearExcluded: 0, budgetTruncated: 0 } },
      warnings: [], warningCount: 0, warningsOmitted: 0,
    };
    if (fineMode) {
      const fineBudget = fineGeometryCandidateBudget(model, contexts, [], opts);
      stats.stages.fineGeometry = {
        ok: true, skipped: true, reason: 'no-hypotheses', available: false, rows: 0,
        budget: fineBudget, expanded: fineBudget > FINE_DEFAULT_MAX_CANDIDATES, candidates: 0,
      };
      report.fineGeometry = fineGeometrySkipped(sanitizeBudget, fineBudget);
    }
    if (disambiguateMode) {
      const emptyRanking = {
        ok: true, errors: [], warnings: [], decision: 'insufficient', bestId: null, ranked: [],
        reasons: [...report.ranking.reasons], stats: { ...report.ranking.stats }, truncated: false,
        limitations: [], identityAccepted: false, applied: 0,
      };
      const disambiguation = await runDisambiguation(
        model, catalog, contexts, [], emptyRanking, null,
        { reasons: report.ranking.reasons }, errors, seen, stats,
      );
      if (!disambiguation || errors.length) return stop();
      report.disambiguation = cleaned(disambiguation, sanitizeBudget, true);
      // 自动未选出但存在歧义邻接实例：仍调用消歧补拍规划给出保守指引，绝不当成物理选择。
      if (ambiguities.length > 0) {
        const planned = await runDisambiguationRetakes(model, catalog, {
          partIds: [],
          hypotheses: [],
          ranking: emptyRanking,
          disambiguation,
          contexts,
          maxRetakes: opts.maxRetakes,
          photoSet,
          selection: report.selection ?? null,
        }, errors, seen);
        if (!planned) return stop();
        const modelIdSet = new Set();
        for (const part of model.parts) {
          if (isRecord(part) && typeof part.id === 'string') modelIdSet.add(part.id);
        }
        if (!validateRetakesStage(planned, {
          opts, expectedDecision: disambiguation.decision,
          scopeIds: ambiguityScopeIds(ambiguities, modelIdSet),
          errors, seen, stats, warnings,
        })) return stop();
        report.retakes.suggestions = capped(cleaned(planned.suggestions, sanitizeBudget, true), LIMITS.suggestions, 'suggestions', stats);
        report.retakes.summary = cleaned(planned.summary, sanitizeBudget, true);
        report.retakes.budget = cleaned(planned.budget, sanitizeBudget, true);
        Object.assign(report.retakes, stageIssues(planned.warnings));
      }
    }
    return finalize(true);
  }

  // Phase 44D v2: gated multi-direction silhouette evidence driven cross-footprint
  // expansion.  It starts only on the automatic adaptive disambiguate path with a
  // positive budget; the real candidatePartNumbers + adaptiveRounds proof must
  // show the original same-footprint domain is necessarily truncated.  When the
  // same-footprint domain can be exhausted nothing is scanned and no shape field
  // is added (original scope/results stay unchanged, never claiming full catalog).
  let shapeEvidenceInput = null;
  if (autoMode && opts.adaptive === true && disambiguateMode && targetIds.length > 0
    && Number.isInteger(opts.maxTrials) && opts.maxTrials > 0) {
    let shapeMod = null;
    try {
      shapeMod = await import(new URL('./part-hypotheses-shape-evidence.js', import.meta.url).href);
    } catch {
      shapeMod = null;
    }
    if (!shapeMod || typeof shapeMod.shapeEvidenceCandidates !== 'function'
      || typeof shapeMod.shapeEvidenceNeeded !== 'function') {
      addIssues(warnings, seen, [{ code: 'shape-evidence-unavailable', msg: '形状证据模块不可用，保持原同底面候选域，不进行跨底面扩展' }], 'shape-evidence');
    } else {
      let needed = null;
      try {
        needed = shapeMod.shapeEvidenceNeeded(model, catalog, targetIds, opts.maxTrials);
      } catch {
        needed = null;
      }
      if (!isRecord(needed) || typeof needed.ok !== 'boolean' || typeof needed.needed !== 'boolean' || !Array.isArray(needed.targets)) {
        addIssues(warnings, seen, [{ code: 'shape-evidence-trigger-invalid', msg: '形状证据触发证明不可核验，保持原同底面候选域' }], 'shape-evidence');
      } else if (needed.ok !== true) {
        addIssues(warnings, seen, [{ code: 'shape-evidence-trigger-abstained', msg: '形状证据触发证明未通过，保持原同底面候选域' }], 'shape-evidence');
      } else if (needed.needed === true) {
        let produced = null;
        try {
          produced = shapeMod.shapeEvidenceCandidates(model, catalog, contexts, targetIds, { maxTrials: opts.maxTrials });
        } catch {
          produced = null;
        }
        const producedValid = isRecord(produced) && produced.ok === true
          && produced.format === 'brickkit-shape-evidence-candidates/1'
          && Array.isArray(produced.errors) && produced.errors.length === 0
          && Array.isArray(produced.warnings)
          && isRecord(produced.targets) && Array.isArray(produced.limitations)
          && produced.identityAccepted === false && produced.applied === 0;
        if (!producedValid) {
          addIssues(warnings, seen, [{ code: 'shape-evidence-abstained', msg: '形状证据候选扩展未成功返回，保持原候选域，不进行跨底面扩展' }], 'shape-evidence');
        } else {
          stats.repeatedIssues += addIssues(warnings, seen, produced.warnings, 'shape-evidence');
          // Solver receives ONLY this raw internal object (symbol marker); display uses cleaned copy.
          shapeEvidenceInput = produced;
          report.shapeEvidence = cleaned(produced, sanitizeBudget, true);
          report.limitations = [...report.limitations, SHAPE_EVIDENCE_LIMITATION];
          const targetStatus = [];
          for (const [id, row] of Object.entries(produced.targets)) {
            if (!isRecord(row)) continue;
            targetStatus.push({
              partId: id,
              status: typeof row.status === 'string' ? row.status : null,
              emitted: Array.isArray(row.candidates) ? row.candidates.length : 0,
              truncated: row.truncated === true,
            });
          }
          stats.stages.shapeEvidence = {
            ok: true,
            targets: targetStatus,
            emitted: Number.isInteger(produced.stats?.candidatesEmitted) ? produced.stats.candidatesEmitted : null,
            truncated: produced.stats?.truncatedTargets > 0,
            groupsOver32: produced.stats?.groupsOver32 === true,
          };
        }
      }
    }
  }

  let solved;
  try {
    solved = stage['part-hypotheses'](model, catalog, {
      partIds: targetIds,
      ...(opts.adaptive === true ? { adaptive: true } : {}),
      ...(shapeEvidenceInput ? { shapeEvidence: shapeEvidenceInput } : {}),
      ...(Object.keys(opts.alternatives).length ? { alternatives: opts.alternatives } : {}),
      maxTrials: opts.maxTrials,
      modelSha256: report.modelSha256,
      ...(opts.hasObservations ? { observations: opts.observations } : {}),
      ...(opts.fieldConstraints !== undefined ? { fieldConstraints: opts.fieldConstraints } : {}),
      review,
    });
  } catch (e) {
    protocolError(errors, seen, 'physical', 'physical-stage-failed', `物理候选求解阶段执行失败（内部错误已阻止继续）：${scrub(e?.message)}`);
    return stop();
  }
  stats.stages.physical = {
    ok: solved?.ok === true,
    hypotheses: Array.isArray(solved?.hypotheses) ? solved.hypotheses.length : 0,
    evaluated: intOrNull(solved?.stats?.evaluated),
    truncated: typeof solved?.stats?.truncated === 'boolean' ? solved.stats.truncated : null,
  };
  if (!isRecord(solved) || solved.ok !== true || !Array.isArray(solved.errors)
    || !Array.isArray(solved.warnings) || !Array.isArray(solved.hypotheses)
    || !isRecord(solved.stats) || solved.blocked === undefined) {
    protocolError(errors, seen, 'physical', 'physical-invalid', '物理候选求解结果不符合协议');
    addIssues(errors, seen, solved?.errors, 'physical');
    return stop();
  }
  rejectContradictions(solved, 'physical', errors, seen);
  stats.repeatedIssues += addIssues(errors, seen, solved.errors, 'physical');
  stats.repeatedIssues += addIssues(warnings, seen, solved.warnings, 'physical');
  if (!Number.isInteger(solved.stats.evaluated) || solved.stats.evaluated < 0 || solved.stats.evaluated > opts.maxTrials
    || typeof solved.stats.truncated !== 'boolean') {
    protocolError(errors, seen, 'physical', 'physical-budget-invalid', '物理求解预算统计不符合协议');
  }
  if (opts.fieldConstraints !== undefined && !isRecord(solved.fieldChecks)) {
    protocolError(errors, seen, 'physical', 'field-checks-missing', '字段约束已启用但物理阶段没有返回 fieldChecks，拒绝汇总未受约束的候选');
  }
  const hypothesisIds = new Set();
  for (const row of solved.hypotheses) {
    if (!isRecord(row) || typeof row.id !== 'string' || !row.id.trim() || !Array.isArray(row.changes) || hypothesisIds.has(row.id)) {
      protocolError(errors, seen, 'physical', 'physical-hypothesis-malformed', '候选缺少合法编号或变更数组');
      continue;
    }
    hypothesisIds.add(row.id);
    for (const change of row.changes) {
      if (!isRecord(change) || typeof change.partId !== 'string' || !targetIds.includes(change.partId) || !isRecord(change.after)) {
        protocolError(errors, seen, 'physical', 'physical-change-malformed', '候选变更只能作用于本次请求的实例');
      }
    }
  }
  if (errors.length) return stop();
  if (opts.adaptive === true) {
    stats.stages.physical.adaptiveRequested = true;
    const adaptiveStats = isRecord(solved.stats.adaptive) ? solved.stats.adaptive : null;
    stats.stages.physical.adaptiveReported = adaptiveStats !== null;
    if (adaptiveStats === null) {
      addIssues(warnings, seen, [{ code: 'adaptive-stats-missing', msg: '物理求解未返回 stats.adaptive 搜索统计（自适应求解可能未就位），候选仍按原协议汇总' }], 'physical');
    }
  }
  report.physical.hypotheses = capped(cleaned(solved.hypotheses, sanitizeBudget), LIMITS.hypotheses, 'hypotheses', stats);
  report.physical.stats = cleaned(solved.stats, sanitizeBudget, true);
  report.physical.blocked = cleaned(solved.blocked, sanitizeBudget, true) ?? [];
  if (solved.fieldChecks !== undefined) report.physical.fieldChecks = cleaned(solved.fieldChecks, sanitizeBudget, true);
  Object.assign(report.physical, stageIssues(solved.warnings));

  let ranked;
  try {
    ranked = stage['part-evidence'](model, catalog, contexts, solved.hypotheses, { truncated: solved.stats.truncated });
  } catch {
    protocolError(errors, seen, 'ranking', 'ranking-stage-failed', '视觉证据排名阶段执行失败（内部错误已阻止继续）');
    return stop();
  }
  stats.stages.ranking = {
    ok: ranked?.ok === true,
    ranked: Array.isArray(ranked?.ranked) ? ranked.ranked.length : 0,
    bestId: typeof ranked?.bestId === 'string' ? ranked.bestId : null,
  };
  if (!isRecord(ranked) || ranked.ok !== true || !Array.isArray(ranked.errors)
    || !Array.isArray(ranked.warnings) || !Array.isArray(ranked.ranked)
    || !Array.isArray(ranked.reasons) || !isRecord(ranked.stats)
    || !(ranked.bestId === null || typeof ranked.bestId === 'string')) {
    protocolError(errors, seen, 'ranking', 'ranking-invalid', '视觉证据排名结果不符合协议');
    addIssues(errors, seen, ranked?.errors, 'ranking');
    return stop();
  }
  rejectContradictions(ranked, 'ranking', errors, seen);
  stats.repeatedIssues += addIssues(errors, seen, ranked.errors, 'ranking');
  stats.repeatedIssues += addIssues(warnings, seen, ranked.warnings, 'ranking');
  if (typeof ranked.truncated !== 'boolean') {
    protocolError(errors, seen, 'ranking', 'ranking-truncated-invalid', '排名阶段的 truncated 必须是布尔值');
  }
  if (!DECISIONS.has(ranked.decision)) {
    protocolError(errors, seen, 'ranking', 'ranking-decision-invalid', '排名决策必须是已知枚举值');
  }
  if ((ranked.decision === 'review-candidate') !== (ranked.bestId !== null)) {
    protocolError(errors, seen, 'ranking', 'ranking-decision-best-id-mismatch', 'review-candidate 必须有 bestId，其余决策必须没有 bestId');
  }
  if (ranked.bestId !== null && !hypothesisIds.has(ranked.bestId)) {
    protocolError(errors, seen, 'ranking', 'ranking-best-id-unknown', '最优候选编号不在物理求解结果中');
  }
  const rankedIds = new Set();
  for (const row of ranked.ranked) {
    if (!isRecord(row) || typeof row.id !== 'string' || !row.id.trim() || !hypothesisIds.has(row.id)) {
      protocolError(errors, seen, 'ranking', 'ranking-row-malformed', '排名行必须引用已求解的候选编号');
      continue;
    }
    if (rankedIds.has(row.id)) {
      protocolError(errors, seen, 'ranking', 'ranking-duplicate-id', '排名行编号重复', { partId: row.id });
      continue;
    }
    rankedIds.add(row.id);
  }
  if (rankedIds.size !== hypothesisIds.size || [...hypothesisIds].some((id) => !rankedIds.has(id))) {
    protocolError(errors, seen, 'ranking', 'ranking-missing-id', '排名必须覆盖且仅覆盖物理求解的每个候选编号');
  }
  if (errors.length) return stop();
  report.ranking = {
    decision: cleaned(ranked.decision, sanitizeBudget),
    bestId: ranked.bestId,
    ranked: capped(cleaned(ranked.ranked, sanitizeBudget), LIMITS.ranked, 'ranked', stats),
    reasons: capped(cleaned(ranked.reasons, sanitizeBudget), LIMITS.reasons, 'reasons', stats),
    stats: cleaned(ranked.stats, sanitizeBudget, true),
    truncated: ranked.truncated,
    ...stageIssues(ranked.warnings),
  };
  if (ranked.limitations !== undefined) report.ranking.limitations = capped(cleaned(ranked.limitations, sanitizeBudget), LIMITS.reasons, 'rankingLimitations', stats);

  let planned;
  if (disambiguateMode) {
    // Phase 43 A：先算精细几何与候选消歧，再按需加载 43C 消歧补拍规划替代 41C 原规划；
    // 原 ranking / fineGeometry 字段保持各自原始口径，不互相覆写。
    const fineBudget = fineGeometryCandidateBudget(model, contexts, solved.hypotheses, opts);
    let rawFine = null;
    const fineResult = await runFineGeometry(model, catalog, contexts, solved, errors, seen, stats, sanitizeBudget, warnings, fineBudget, (raw) => { rawFine = raw; });
    if (errors.length) return stop();
    report.fineGeometry = fineResult;
    const disambiguationResult = await runDisambiguation(
      model, catalog, contexts, solved.hypotheses, ranked, rawFine ?? fineResult,
      { reasons: [] }, errors, seen, stats,
    );
    if (!disambiguationResult || errors.length) return stop();
    report.disambiguation = cleaned(disambiguationResult, sanitizeBudget, true);
    planned = await runDisambiguationRetakes(model, catalog, {
      partIds: targetIds,
      hypotheses: solved.hypotheses,
      ranking: ranked,
      disambiguation: disambiguationResult,
      contexts,
      maxRetakes: opts.maxRetakes,
      photoSet,
      selection: report.selection ?? null,
    }, errors, seen);
    if (!planned) return stop();
    if (!validateRetakesStage(planned, {
      opts,
      expectedDecision: disambiguationResult.decision,
      scopeIds: new Set(targetIds),
      errors, seen, stats, warnings,
    })) return stop();
    report.retakes.suggestions = capped(cleaned(planned.suggestions, sanitizeBudget, true), LIMITS.suggestions, 'suggestions', stats);
    report.retakes.summary = cleaned(planned.summary, sanitizeBudget, true);
    report.retakes.budget = cleaned(planned.budget, sanitizeBudget, true);
    Object.assign(report.retakes, stageIssues(planned.warnings));
    return finalize(true);
  }
  try {
    planned = stage['part-retakes'](model, catalog, {
      partIds: targetIds,
      hypotheses: solved.hypotheses,
      ranking: ranked,
      contexts,
      maxRetakes: opts.maxRetakes,
    });
  } catch {
    protocolError(errors, seen, 'retakes', 'retakes-stage-failed', '补拍规划阶段执行失败（内部错误已阻止继续）');
    return stop();
  }
  if (!validateRetakesStage(planned, {
    opts,
    expectedDecision: ranked.decision,
    scopeIds: new Set(targetIds),
    errors, seen, stats, warnings,
  })) return stop();
  report.retakes.suggestions = capped(cleaned(planned.suggestions, sanitizeBudget, true), LIMITS.suggestions, 'suggestions', stats);
  report.retakes.summary = cleaned(planned.summary, sanitizeBudget, true);
  report.retakes.budget = cleaned(planned.budget, sanitizeBudget, true);
  Object.assign(report.retakes, stageIssues(planned.warnings));

  if (fineMode) {
    const fineBudget = fineGeometryCandidateBudget(model, contexts, solved.hypotheses, opts);
    const fine = await runFineGeometry(model, catalog, contexts, solved, errors, seen, stats, sanitizeBudget, warnings, fineBudget);
    if (errors.length) return stop();
    report.fineGeometry = fine;
  }

  return finalize(true);
}

function fineGeometrySkipped(sanitizeBudget, maxCandidates = FINE_DEFAULT_MAX_CANDIDATES) {
  return cleaned({
    ok: false,
    available: false,
    skipped: true,
    reason: 'no-hypotheses',
    errors: [{ code: 'fine-geometry-skipped', msg: '没有物理候选，未运行精细几何比对' }],
    warnings: [],
    rows: [],
    stats: { evaluated: 0 },
    limitations: [...FINE_GEOMETRY_STAGE_LIMITATIONS],
    budget: { maxCandidates, hypotheses: 0, expanded: maxCandidates > FINE_DEFAULT_MAX_CANDIDATES },
    identityAccepted: false,
    applied: 0,
  }, sanitizeBudget, true);
}

async function runFineGeometry(model, catalog, contexts, solved, errors, seen, stats, sanitizeBudget, warnings, maxCandidates, onRawResult = null) {
  const budget = Number.isInteger(maxCandidates) && maxCandidates > 0 ? maxCandidates : FINE_DEFAULT_MAX_CANDIDATES;
  const expanded = budget > FINE_DEFAULT_MAX_CANDIDATES;
  const hypothesesCount = solved.hypotheses.length;
  let mod = null;
  try {
    mod = await import(new URL(FINE_GEOMETRY_MODULE, import.meta.url).href);
  } catch {
    mod = null;
  }
  if (!mod || typeof mod[FINE_GEOMETRY_EXPORT] !== 'function') {
    const msg = '精细几何证据组件不可用（未找到 ../photos/fine-part-evidence.js 或未导出 compareFinePartEvidence），未进行精细几何比对';
    stats.stages.fineGeometry = { ok: false, available: false, rows: 0, skipped: false, budget, expanded, candidates: hypothesesCount };
    addIssues(warnings, seen, [{ code: 'fine-geometry-unavailable', msg }], 'fine-geometry');
    return cleaned({
      ok: false,
      available: false,
      skipped: false,
      errors: [{ code: 'fine-geometry-unavailable', msg }],
      warnings: [],
      rows: [],
      stats: {},
      limitations: [...FINE_GEOMETRY_STAGE_LIMITATIONS],
      budget: { maxCandidates: budget, hypotheses: hypothesesCount, expanded },
      identityAccepted: false,
      applied: 0,
    }, sanitizeBudget, true);
  }
  let result;
  try {
    // 全部候选原样传入（绝不预切）：模块自己按 maxCandidates 如实报告截断。
    result = mod[FINE_GEOMETRY_EXPORT](model, catalog, contexts, solved.hypotheses, { maxCandidates: budget });
  } catch (e) {
    protocolError(errors, seen, 'fine-geometry', 'fine-geometry-stage-failed', `精细几何证据阶段执行失败（内部错误已阻止继续）：${scrub(e?.message)}`);
    return null;
  }
  if (!isRecord(result) || typeof result.ok !== 'boolean' || !Array.isArray(result.errors)
    || !Array.isArray(result.warnings) || typeof result.available !== 'boolean'
    || !Array.isArray(result.rows) || !isRecord(result.stats) || !Array.isArray(result.limitations)) {
    protocolError(errors, seen, 'fine-geometry', 'fine-geometry-invalid', '精细几何证据结果不符合协议');
    addIssues(errors, seen, result?.errors, 'fine-geometry');
    return null;
  }
  rejectContradictions(result, 'fine-geometry', errors, seen);
  stats.repeatedIssues += addIssues(warnings, seen, result.warnings, 'fine-geometry');
  if (result.ok === true && result.errors.length > 0) {
    protocolError(errors, seen, 'fine-geometry', 'fine-geometry-errors-contradiction', '精细几何结果 ok:true 却携带错误，协议矛盾');
  }
  if (result.ok === true && result.stats.maxCandidates !== budget) {
    protocolError(errors, seen, 'fine-geometry', 'fine-geometry-budget-mismatch', `精细几何回报的 maxCandidates 与请求预算不一致：请求 ${budget}，回报 ${String(result.stats.maxCandidates)}`);
  }
  if (result.rows.length > budget) {
    protocolError(errors, seen, 'fine-geometry', 'fine-geometry-budget-exceeded', `精细几何返回 ${result.rows.length} 行，超过 maxCandidates=${budget} 预算`);
  }
  const hypothesisIds = new Set(solved.hypotheses.map((h) => h.id));
  const seenRows = new Set();
  for (const row of result.rows) {
    // `views` 兼容整数计数或紧凑逐视角行数组（跨模块合同只约定字段名）。
    const viewsOk = Number.isInteger(row?.views)
      ? row.views >= 0
      : Array.isArray(row?.views) && row.views.every((v) => isRecord(v)
        && typeof v.verdict === 'string' && typeof v.delta === 'number' && Number.isFinite(v.delta));
    if (!isRecord(row) || typeof row.id !== 'string' || !hypothesisIds.has(row.id) || seenRows.has(row.id)
      || typeof row.delta !== 'number' || !Number.isFinite(row.delta)
      || !Number.isInteger(row.support) || row.support < 0
      || !Number.isInteger(row.regress) || row.regress < 0 || !viewsOk) {
      protocolError(errors, seen, 'fine-geometry', 'fine-geometry-row-malformed', '精细几何行必须引用已求解候选，并含有限 delta、非负整数 support/regress 与可读 views');
      continue;
    }
    seenRows.add(row.id);
  }
  if (result.ok !== true) {
    stats.repeatedIssues += addIssues(warnings, seen, result.errors, 'fine-geometry');
  }
  if (result.available === false) {
    // available:false 是模块的诚实弃权标记（如预算截断/无足够独立视角）：显式可读，不改变原排名。
    addIssues(warnings, seen, [{ code: 'fine-geometry-unavailable', msg: '精细几何证据 available:false：不足以声称精细结论，仅作为附加只读参考保留，不提升原排名' }], 'fine-geometry');
  }
  if (errors.length) return null;
  stats.stages.fineGeometry = {
    ok: result.ok === true,
    available: result.available === true,
    rows: result.rows.length,
    skipped: false,
    budget,
    expanded,
    candidates: hypothesesCount,
  };
  if (typeof onRawResult === 'function') onRawResult(result);
  return cleaned({
    ...result,
    budget: { maxCandidates: budget, hypotheses: hypothesesCount, expanded },
  }, sanitizeBudget, true);
}

export default reviewPartHypotheses;
