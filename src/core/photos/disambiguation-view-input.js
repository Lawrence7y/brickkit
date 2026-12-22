/**
 * Phase 43C 辅助：消歧补拍规划的输入归一化与「并列领先对」判定（纯同步、只读）。
 *
 * 只做三件事：
 *   1. 把 43A 的 disambiguation / ranking 与 41C 同形的 hypotheses / contexts 归一成受限结构；
 *   2. 把 43B 的 selection.ambiguities 与 photoSet.photos 中已知的整机视向抽成方向集合，
 *      用于排除重复机位（重复 SHA 的条目同样计入，绝不因去重而漏排角度）；
 *   3. 判定「实际最高分接近的领先候选对」，供主模块优先区分，而不是只与基线比较。
 *
 * 本文件不读 DAT、不投影、不写盘、不联网，也不产生任何身份结论。
 */

export const DISAMBIGUATION_INPUT_VERSION = '1.0';

export const BASELINE_VARIANT_ID = 'baseline';
export const DISAMBIGUATION_DECISIONS = Object.freeze([
  'review-candidate', 'ambiguous', 'insufficient', 'keep', 'unique', 'resolved', 'disambiguated',
]);
const UNIQUE_DECISIONS = new Set(['keep', 'unique', 'resolved', 'disambiguated']);
const BASELINE_ROW_IDS = new Set(['baseline', 'base', 'model', 'original']);
const WHOLE_MODEL_PHOTO_KINDS = new Set(['exterior', 'top', 'bottom', 'manual']);
const LOCK_KEYS = ['locked', 'frozen', 'effectiveLocked'];

/** 硬上限（只能收紧，不接受 options 放大）。 */
export const DISAMBIGUATION_INPUT_LIMITS = Object.freeze({
  partIds: 3,
  hypotheses: 32,
  geometryHypotheses: 7, // 基线另占一个变体；与 FINE_VIEW_LIMITS.maxVariants=8 对齐
  changesPerHypothesis: 3,
  ranked: 16,
  contexts: 128,
  ambiguities: 16,
  ambiguityPartIds: 3,
  ambiguityDirections: 12,
  photos: 512,
  text: 240,
  sameDirectionDeg: 20,
  sameDirectionEpsDeg: 1e-6,
  rankTieEpsilon: 0.05,
  scoreTieEpsilon: 0.05,
  adjacentRankTieScoreEpsilon: 0.25,
});

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function norm360(value) {
  const r = value % 360;
  return r < 0 ? r + 360 : r;
}

export function viewDirection(az, el) {
  const a = (az * Math.PI) / 180;
  const e = (el * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}

export function directionAngleDeg(a, b) {
  const dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  return (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
}

export function isNearDirection(a, b) {
  return directionAngleDeg(a, b)
    <= DISAMBIGUATION_INPUT_LIMITS.sameDirectionDeg + DISAMBIGUATION_INPUT_LIMITS.sameDirectionEpsDeg;
}

export function clipText(value) {
  const s = typeof value === 'string' ? value : String(value ?? '');
  const clean = s.replace(/[\r\n\t]+/g, ' ').trim();
  return clean.length > DISAMBIGUATION_INPUT_LIMITS.text
    ? `${clean.slice(0, DISAMBIGUATION_INPUT_LIMITS.text - 1)}…`
    : clean;
}

export function createIssueSink() {
  const errors = [];
  const warnings = [];
  const seenErrors = new Set();
  const seenWarnings = new Set();
  const push = (list, seen, item) => {
    const key = `${item.code}\u0000${item.msg}\u0000${item.partId ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push(item);
  };
  return {
    errors,
    warnings,
    error(code, msg, extra = {}) {
      const item = { code, msg: clipText(msg) };
      if (typeof extra.partId === 'string' && extra.partId) item.partId = extra.partId;
      push(errors, seenErrors, item);
    },
    warn(code, msg, extra = {}) {
      const item = { code, msg: clipText(msg) };
      if (typeof extra.partId === 'string' && extra.partId) item.partId = extra.partId;
      push(warnings, seenWarnings, item);
    },
  };
}

function normalizeModel(model, sink) {
  if (!isRecord(model) || !Array.isArray(model.parts)) {
    sink.error('model-invalid', '模型必须是含 parts 数组的对象');
    return null;
  }
  const byId = new Map();
  for (let i = 0; i < model.parts.length; i++) {
    const p = model.parts[i];
    if (!isRecord(p) || typeof p.id !== 'string' || !p.id) {
      sink.error('model-part-invalid', `模型第 ${i} 个零件缺少合法实例编号`);
      return null;
    }
    if (byId.has(p.id)) {
      sink.error('model-part-duplicate', `模型实例编号重复：${p.id}`);
      return null;
    }
    byId.set(p.id, p);
  }
  return byId;
}

export function isLockedPart(part) {
  if (!isRecord(part)) return false;
  return LOCK_KEYS.some((key) => part[key] === true);
}

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function normalizePartIds(raw, byId, sink) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    sink.error('part-ids-invalid', 'options.partIds 必须是字符串数组（允许空选 []）');
    return [];
  }
  const out = [];
  for (const id of raw) {
    if (typeof id !== 'string' || !id) {
      sink.warn('part-id-ignored', 'partIds 中的非字符串实例编号已忽略');
      continue;
    }
    if (!byId.has(id)) {
      sink.warn('part-id-unknown', `疑点实例 ${id} 不在模型中，已忽略`, { partId: id });
      continue;
    }
    if (out.includes(id)) continue;
    if (out.length >= DISAMBIGUATION_INPUT_LIMITS.partIds) {
      sink.warn('part-id-budget', `疑点实例超过预算 ${DISAMBIGUATION_INPUT_LIMITS.partIds}，其余未参与规划`);
      break;
    }
    out.push(id);
  }
  return out;
}

function normalizeHypotheses(raw, byId, sink) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    sink.error('hypotheses-invalid', 'options.hypotheses 必须是数组');
    return [];
  }
  const out = [];
  const seen = new Set();
  for (let i = 0; i < raw.length; i++) {
    if (out.length >= DISAMBIGUATION_INPUT_LIMITS.hypotheses) {
      sink.warn('hypothesis-input-budget', `候选数 ${raw.length} 超过输入预算 ${DISAMBIGUATION_INPUT_LIMITS.hypotheses}，其余未参与排名关联`);
      break;
    }
    const h = raw[i];
    if (!isRecord(h) || typeof h.id !== 'string' || !h.id) {
      sink.warn('hypothesis-invalid', `第 ${i} 个候选缺少合法 id，已忽略`);
      continue;
    }
    if (seen.has(h.id)) {
      sink.warn('hypothesis-duplicate', `候选 id 重复：${h.id}，已忽略`);
      continue;
    }
    seen.add(h.id);
    const changes = [];
    if (Array.isArray(h.changes)) {
      for (let j = 0; j < h.changes.length && changes.length < DISAMBIGUATION_INPUT_LIMITS.changesPerHypothesis; j++) {
        const c = h.changes[j];
        if (!isRecord(c) || typeof c.partId !== 'string' || !c.partId || !isRecord(c.after)) {
          sink.warn('hypothesis-change-invalid', `候选 ${h.id} 第 ${j} 项变更缺少 partId/after，已忽略`);
          continue;
        }
        if (!byId.has(c.partId)) {
          sink.warn('hypothesis-part-unknown', `候选 ${h.id} 引用了模型中不存在的实例，已忽略`, { partId: c.partId });
          continue;
        }
        changes.push({ partId: c.partId, after: cloneJson(c.after) });
      }
      if (h.changes.length > DISAMBIGUATION_INPUT_LIMITS.changesPerHypothesis) {
        sink.warn('hypothesis-change-budget', `候选 ${h.id} 的变更数超过预算 ${DISAMBIGUATION_INPUT_LIMITS.changesPerHypothesis}，其余已截断`);
      }
    } else if (h.changes !== undefined && h.changes !== null) {
      sink.warn('hypothesis-changes-invalid', `候选 ${h.id} 的 changes 不是数组，按空变更处理`);
    }
    out.push({ id: h.id, changes });
  }
  return out;
}

function normalizeRankRow(raw, index, sink) {
  if (!isRecord(raw) || typeof raw.id !== 'string' || !raw.id) {
    sink.warn('ranked-row-invalid', `disambiguation.ranked 第 ${index} 行缺少合法 id，已忽略`);
    return null;
  }
  return {
    id: raw.id,
    rank: isFiniteNum(raw.rank) ? raw.rank : null,
    baseRank: isFiniteNum(raw.baseRank) ? raw.baseRank : null,
    delta: isFiniteNum(raw.delta) ? raw.delta : null,
    score: isFiniteNum(raw.score) ? raw.score : null,
    support: isFiniteNum(raw.support) ? raw.support : null,
    regress: isFiniteNum(raw.regress) ? raw.regress : null,
    reasons: Array.isArray(raw.reasons) ? raw.reasons.filter((r) => typeof r === 'string').slice(0, 8) : [],
  };
}

function normalizeRanked(raw, sink, source) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    sink.warn('ranked-invalid', `${source}.ranked 必须是数组，按空排名处理`);
    return [];
  }
  const rows = [];
  for (let i = 0; i < raw.length; i++) {
    const row = normalizeRankRow(raw[i], i, sink);
    if (!row) continue;
    rows.push(row);
    if (rows.length >= DISAMBIGUATION_INPUT_LIMITS.ranked) {
      sink.warn('ranked-budget', `${source}.ranked 超过预算 ${DISAMBIGUATION_INPUT_LIMITS.ranked}，其余未参与领先对判定`);
      break;
    }
  }
  return rows;
}

function normalizeDisambiguation(raw, ranking, sink) {
  const dis = isRecord(raw) ? raw : {};
  if (raw !== undefined && raw !== null && !isRecord(raw)) {
    sink.warn('disambiguation-invalid', 'options.disambiguation 必须是对象，按空消歧诊断处理');
  }
  const decisionRaw = dis.decision ?? ranking?.decision ?? null;
  const decision = DISAMBIGUATION_DECISIONS.includes(decisionRaw) ? decisionRaw : null;
  if (decisionRaw !== null && decision === null) {
    sink.warn('disambiguation-decision-invalid', '消歧决策未知，按 ambiguous 保守处理');
  }
  const bestId = typeof dis.bestId === 'string' && dis.bestId
    ? dis.bestId
    : (typeof ranking?.bestId === 'string' && ranking.bestId ? ranking.bestId : null);
  const rankedRaw = dis.ranked !== undefined && dis.ranked !== null
    ? dis.ranked
    : (ranking?.ranked ?? ranking?.rows ?? []);
  const ranked = normalizeRanked(rankedRaw, sink, 'disambiguation');
  const reasons = Array.isArray(dis.reasons)
    ? dis.reasons.filter((r) => typeof r === 'string').slice(0, 8)
    : [];
  return {
    decision: decision ?? 'ambiguous',
    bestId,
    ranked,
    usedFine: dis.usedFine === true,
    truncated: dis.truncated === true,
    reasons,
    uniqueDecision: decision !== null && UNIQUE_DECISIONS.has(decision),
  };
}

function normalizePose(raw) {
  if (!isRecord(raw)) return null;
  const pose = isRecord(raw.pose) ? raw.pose : (isRecord(raw.registration?.pose) ? raw.registration.pose : raw);
  const azRaw = isFiniteNum(pose.az) ? pose.az : (isFiniteNum(raw.azimuth) ? raw.azimuth : null);
  const elRaw = isFiniteNum(pose.el) ? pose.el : (isFiniteNum(raw.elevation) ? raw.elevation : null);
  if (azRaw === null || elRaw === null || Math.abs(elRaw) > 90) return null;
  return { az: norm360(azRaw), el: Math.max(-90, Math.min(90, elRaw)) };
}

function normalizeContexts(raw, sink) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    sink.error('contexts-invalid', 'options.contexts 必须是数组');
    return [];
  }
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    if (out.length >= DISAMBIGUATION_INPUT_LIMITS.contexts) {
      sink.warn('context-budget', `已登记视角数超过预算 ${DISAMBIGUATION_INPUT_LIMITS.contexts}，仅前若干个参与近向去重`);
      break;
    }
    const row = raw[i];
    if (!isRecord(row)) continue;
    const pose = normalizePose(row.frame ?? row.registration ?? row);
    if (!pose) {
      sink.warn('context-pose-invalid', `第 ${i} 个上下文缺少合法机位角，已忽略`);
      continue;
    }
    out.push({ ...pose, direction: viewDirection(pose.az, pose.el) });
  }
  return out;
}

/**
 * photoSet.photos 中已知整机视向：只看方位/俯仰都有限的整机类照片。
 * 重复 SHA 的条目依然计入排除集合（证据去重与机位去重是两件事）。
 */
function normalizePhotoDirections(raw, sink) {
  const out = [];
  if (raw === undefined || raw === null) return { directions: out, duplicateShaIncluded: 0 };
  if (!isRecord(raw) || !Array.isArray(raw.photos)) {
    sink.warn('photo-set-invalid', 'photoSet 必须是含 photos 数组的对象，已知视向未参与去重');
    return { directions: out, duplicateShaIncluded: 0 };
  }
  const seenSha = new Set();
  let duplicateShaIncluded = 0;
  for (let i = 0; i < raw.photos.length && i < DISAMBIGUATION_INPUT_LIMITS.photos; i++) {
    const photo = raw.photos[i];
    if (!isRecord(photo)) continue;
    const kind = typeof photo.kind === 'string' ? photo.kind : '';
    if (kind && !WHOLE_MODEL_PHOTO_KINDS.has(kind)) continue;
    const pose = normalizePose(photo.frame ?? photo);
    if (!pose) continue;
    if (typeof photo.sha256 === 'string' && photo.sha256) {
      if (seenSha.has(photo.sha256)) duplicateShaIncluded += 1;
      else seenSha.add(photo.sha256);
    }
    out.push({ ...pose, direction: viewDirection(pose.az, pose.el) });
  }
  if (raw.photos.length > DISAMBIGUATION_INPUT_LIMITS.photos) {
    sink.warn('photo-set-budget', `照片清单超过预算 ${DISAMBIGUATION_INPUT_LIMITS.photos}，其余已知视向未参与去重`);
  }
  return { directions: out, duplicateShaIncluded };
}

function normalizeAmbiguities(raw, byId, sink) {
  if (raw === undefined || raw === null) return [];
  if (!isRecord(raw) || !Array.isArray(raw.ambiguities)) {
    sink.warn('selection-invalid', 'selection.ambiguities 必须是数组，按无未消歧区域处理');
    return [];
  }
  const out = [];
  for (let i = 0; i < raw.ambiguities.length; i++) {
    if (out.length >= DISAMBIGUATION_INPUT_LIMITS.ambiguities) {
      sink.warn('ambiguity-budget', `未消歧区域超过预算 ${DISAMBIGUATION_INPUT_LIMITS.ambiguities}，其余未参与规划`);
      break;
    }
    const row = raw.ambiguities[i];
    if (!isRecord(row)) continue;
    const partIds = [];
    if (Array.isArray(row.partIds)) {
      for (const id of row.partIds) {
        if (typeof id !== 'string' || !id || !byId.has(id)) continue;
        if (!partIds.includes(id)) partIds.push(id);
        if (partIds.length >= DISAMBIGUATION_INPUT_LIMITS.ambiguityPartIds) break;
      }
    }
    const directions = [];
    if (Array.isArray(row.directions)) {
      for (const d of row.directions) {
        if (directions.length >= DISAMBIGUATION_INPUT_LIMITS.ambiguityDirections) break;
        const pose = normalizePose(d);
        if (pose) directions.push({ ...pose, direction: viewDirection(pose.az, pose.el) });
      }
    }
    out.push({
      index: i,
      partIds,
      views: isFiniteNum(row.views) && row.views >= 0 ? Math.floor(row.views) : 0,
      pixels: isFiniteNum(row.pixels) && row.pixels >= 0 ? Math.floor(row.pixels) : 0,
      directions,
      reasons: Array.isArray(row.reasons) ? row.reasons.filter((r) => typeof r === 'string').slice(0, 6) : [],
    });
  }
  return out;
}

function normalizeMaxRetakes(raw, sink) {
  if (raw === undefined || raw === null) return 3;
  if (!Number.isInteger(raw) || raw < 0 || raw > 5) {
    sink.warn('max-retakes-default', 'maxRetakes 必须是 0..5 的整数，已回退默认 3');
    return 3;
  }
  return raw;
}

export function pairKey(a, b) {
  return byString(a, b) < 0 ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * 把排名行映射回参与投影的模型变体：只有显式基线 id 才映射基线；未知 id 返回 null。
 * 绝不把任意无法关联的 id 当成基线，避免虚构有效候选或错误并列。
 */
export function rowVariantId(row, hypothesisIds) {
  if (!row || typeof row.id !== 'string' || !row.id) return null;
  if (hypothesisIds.has(row.id)) return row.id;
  return BASELINE_ROW_IDS.has(row.id) ? BASELINE_VARIANT_ID : null;
}

function rankComparator(a, b) {
  const rankA = a.rank ?? Number.POSITIVE_INFINITY;
  const rankB = b.rank ?? Number.POSITIVE_INFINITY;
  if (rankA !== rankB) return rankA - rankB;
  const deltaA = a.delta ?? (a.score ?? Number.NEGATIVE_INFINITY);
  const deltaB = b.delta ?? (b.score ?? Number.NEGATIVE_INFINITY);
  if (deltaA !== deltaB) return deltaB - deltaA;
  return byString(a.id, b.id);
}

/** 排名中可关联到真实候选的 id，按实际 rank/delta 排序（排除基线与未知 id）。 */
export function rankedHypothesisOrder(ranked, hypothesisIds) {
  const seen = new Set();
  const out = [];
  for (const row of ranked.slice().sort(rankComparator)) {
    if (typeof row.id !== 'string' || !hypothesisIds.has(row.id) || seen.has(row.id)) continue;
    seen.add(row.id);
    out.push(row.id);
  }
  return out;
}

function nearTieRow(best, row, bestScoreKey) {
  const th = DISAMBIGUATION_INPUT_LIMITS;
  const rankGap = best.rank !== null && row.rank !== null ? Math.abs(best.rank - row.rank) : null;
  const deltaGap = best.delta !== null && row.delta !== null ? Math.abs(best.delta - row.delta) : null;
  const scoreGap = bestScoreKey
    && best[bestScoreKey] !== null && row[bestScoreKey] !== null
    ? Math.abs(best[bestScoreKey] - row[bestScoreKey])
    : null;
  if (rankGap !== null && rankGap <= 1) {
    if (deltaGap !== null && deltaGap > th.adjacentRankTieScoreEpsilon) return false;
    if (scoreGap !== null && scoreGap > th.adjacentRankTieScoreEpsilon) return false;
    return true;
  }
  if (deltaGap !== null && deltaGap <= th.rankTieEpsilon) return true;
  if (scoreGap !== null && scoreGap <= th.scoreTieEpsilon) return true;
  return false;
}

/**
 * 领先且未决的候选对（可含基线）。rank 缺失时退回 delta/score；
 * 命中精确平分、相邻名次分差很小、或 delta 差很小都算并列领先。
 */
export function computeFocusPairs(ranked, hypothesisIds, decision, bestId) {
  const recognized = ranked
    .map((row) => ({ row, variantId: rowVariantId(row, hypothesisIds) }))
    .filter((entry) => entry.variantId !== null);
  const rows = recognized.sort((a, b) => rankComparator(a.row, b.row));
  if (!rows.length) return { pairs: new Set(), variantIds: [], unique: false, topIds: [] };
  const best = rows[0].row;
  const bestScoreKey = best.delta !== null ? 'delta' : 'score';
  const topRows = rows.filter((entry) => nearTieRow(best, entry.row, bestScoreKey));
  const variantIds = [...new Set(topRows.map((entry) => entry.variantId))];
  const pairs = new Set();
  for (let i = 0; i < variantIds.length; i++) {
    for (let j = i + 1; j < variantIds.length; j++) pairs.add(pairKey(variantIds[i], variantIds[j]));
  }
  const topIds = topRows.map((entry) => entry.row.id);
  const unique = topRows.length < 2 && (decision === null || !['ambiguous', 'insufficient'].includes(decision))
    && Boolean(bestId);
  return { pairs, variantIds, unique, topIds };
}

/**
 * 先按真实排名（聚焦候选优先）保留几何候选，再应用基线共占的几何预算。
 * 输入顺序与生成顺序都不决定保留结果；所有截断与未知关联都显式披露。
 */
export function selectRankedHypotheses(hypotheses, ranked, focusPairs, hypothesisIds, maxHypotheses, sink) {
  const byId = new Map(hypotheses.map((h) => [h.id, h]));
  const generatedIds = hypotheses.map((h) => h.id);
  const rankedOrder = rankedHypothesisOrder(ranked, hypothesisIds);
  const focusIds = [];
  for (const key of focusPairs) {
    for (const id of key.split('|')) {
      if (id !== BASELINE_VARIANT_ID && byId.has(id) && !focusIds.includes(id)) focusIds.push(id);
    }
  }
  const ordered = [];
  const seen = new Set();
  const push = (id) => {
    if (!byId.has(id) || seen.has(id)) return;
    seen.add(id);
    ordered.push(id);
  };
  for (const id of rankedOrder) if (focusIds.includes(id)) push(id);
  for (const id of rankedOrder) push(id);
  for (const id of generatedIds) push(id);
  const limit = Math.max(0, Math.floor(maxHypotheses));
  const selectedIds = ordered.slice(0, limit);
  const droppedIds = ordered.slice(limit);
  const selected = selectedIds.map((id) => byId.get(id));
  const focusRetained = focusIds.filter((id) => selectedIds.includes(id));
  const focusDropped = focusIds.filter((id) => !selectedIds.includes(id));
  const stats = {
    total: hypotheses.length,
    prepared: selected.length,
    truncated: droppedIds.length,
    droppedIds,
    focusTotal: focusIds.length,
    focusRetained,
    focusDropped,
    rankedMatched: rankedOrder.length,
    rankedUnknown: ranked.filter((row) => !hypothesisIds.has(row.id) && !BASELINE_ROW_IDS.has(row.id)).length,
  };
  if (droppedIds.length) {
    sink.warn('hypothesis-budget', `候选数 ${hypotheses.length} 超过几何预算（基线另占 1 个变体），按排名优先保留 ${selected.length} 个；其余 ${droppedIds.length} 个未参与几何比较且不冒充领先对`);
  }
  if (focusDropped.length) {
    sink.warn('focus-hypothesis-dropped', `聚焦候选 ${focusDropped.join('、')} 超出几何预算被裁掉，无法据此声称领先对可分`);
  }
  return { selected, stats };
}

/**
 * 一次性归一化全部输入；不修改 model / catalog / options。
 */
export function normalizeDisambiguationInputs(model, catalog, options, sink) {
  if (!isRecord(options)) {
    sink.error('options-invalid', 'options 必须是对象');
    return null;
  }
  const byId = normalizeModel(model, sink);
  if (!byId) return null;
  if (!isRecord(catalog)) sink.error('catalog-invalid', 'catalog 必须是含 parts 表的对象');

  const partIds = normalizePartIds(options.partIds, byId, sink);
  const hypotheses = normalizeHypotheses(options.hypotheses, byId, sink);
  const ranking = isRecord(options.ranking) ? options.ranking : null;
  const disambiguation = normalizeDisambiguation(options.disambiguation, ranking, sink);
  const contexts = normalizeContexts(options.contexts, sink);
  const photoSet = normalizePhotoDirections(options.photoSet, sink);
  const ambiguities = normalizeAmbiguities(options.selection, byId, sink);
  const maxRetakes = normalizeMaxRetakes(options.maxRetakes, sink);

  const hypothesisIds = new Set(hypotheses.map((h) => h.id));
  const unknownRankIds = disambiguation.ranked
    .filter((row) => !hypothesisIds.has(row.id) && !BASELINE_ROW_IDS.has(row.id))
    .map((row) => row.id);
  if (unknownRankIds.length) {
    sink.warn('ranked-unknown-id', `排名中 ${unknownRankIds.length} 个 id 无法关联到候选或显式基线，已忽略且不映射为基线`);
  }
  const focus = computeFocusPairs(disambiguation.ranked, hypothesisIds, disambiguation.decision, disambiguation.bestId);

  return {
    byId,
    partIds,
    hypotheses,
    hypothesisIds,
    disambiguation,
    contexts,
    photoDirections: photoSet.directions,
    duplicateShaIncluded: photoSet.duplicateShaIncluded,
    ambiguities,
    maxRetakes,
    focusPairs: focus.pairs,
    focusVariantIds: focus.variantIds,
    focusUnique: focus.unique || disambiguation.uniqueDecision,
    focusTopIds: focus.topIds,
    unknownRankIds,
    totalHypotheses: Array.isArray(options.hypotheses) ? options.hypotheses.length : 0,
  };
}

/** 目标实例集合：显式 partIds 优先；空选时退到未消歧区域涉及的实例（仍受 1..3 与锁约束）。 */
export function resolveTargetIds(input) {
  const unlocked = (id) => !isLockedPart(input.byId.get(id));
  const explicit = input.partIds.filter(unlocked);
  if (explicit.length) return explicit;
  const fromAmbiguity = [];
  for (const amb of input.ambiguities) {
    for (const id of amb.partIds) {
      if (unlocked(id) && !fromAmbiguity.includes(id)) fromAmbiguity.push(id);
      if (fromAmbiguity.length >= DISAMBIGUATION_INPUT_LIMITS.partIds) return fromAmbiguity;
    }
  }
  return fromAmbiguity;
}

export function allTargetsLocked(input) {
  const ids = [...input.partIds];
  for (const amb of input.ambiguities) for (const id of amb.partIds) if (!ids.includes(id)) ids.push(id);
  if (!ids.length) return false;
  return ids.every((id) => isLockedPart(input.byId.get(id)));
}
