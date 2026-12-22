/**
 * @fileoverview Phase 41C：面向不可区分候选的定向补拍规划（纯同步、输入只读）。
 *
 * 与 `photos/fuse-locations.js` 的区别：后者只按「有没有从某个方向拍过」覆盖方向；
 * 本模块用 `repair/visibility.js` 的**固定基准投影 + 唯一可见归属**，
 * 逐个候选与基线、候选与候选之间比较目标实例的**可见轮廓差**，
 * 只推荐真正能区分候选、目标件无遮挡/无并列、且能覆盖多个疑点的少量新机位。
 *
 * 边界（不可越）：
 *   · 不输出像素、完整输入、私有路径；不读照片、不确认身份、不制造实拍证据。
 *   · 不修改 model / catalog / options / 锁；`identityAccepted` 恒为 false，`applied` 恒为 0。
 *   · 并列遮挡（owners === -2）与旁观件（非疑点实例）不参与区分打分。
 *   · 已有与已选机位按**单位球面 20°**去重：同时防极点坍缩与 0°/360° 绕回重复。
 *   · 候选预算与机位网格固定且有界；超预算只报告，不静默吞掉。
 */
import {
  createBaselineProjectionFrame,
  projectVisibleOwnersWithFrame,
} from '../repair/visibility.js';

export const PLAN_PART_RETAKES_VERSION = '1.0';
export const PLAN_PART_RETAKES_THRESHOLDS = Object.freeze({
  sameDirectionDeg: 20,
  sameDirectionEpsDeg: 1e-6,
  minVisiblePixels: 6,
  minDiffPixels: 4,
  tieRatioMax: 0.35,
  tieScoreEpsilon: 0.05,
});

/** 硬预算：不是可调旋钮，触界即截断并如实报告。 */
const LIMITS = Object.freeze({
  partIds: 64,
  hypotheses: 12,
  changesPerHypothesis: 32,
  ranked: 64,
  contexts: 256,
  outputSuggestions: 16,
  text: 240,
});
const RASTER = Object.freeze({ w: 64, h: 64, pad: 0.2 });
const GRID = Object.freeze(
  [0, 35, -35, 75, -75].flatMap((el) => [0, 45, 90, 135, 180, 225, 270, 315].map((az) => Object.freeze({ az, el }))),
);
const DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'keep']);
const DETAIL_FEATURES = new Set(['厚度', '接口品种', '侧接口', '底孔', '外形尺寸', '局部接口细节']);

/* ───────────────────────────── 基础工具 ───────────────────────────── */

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function norm360(value) {
  const r = value % 360;
  return r < 0 ? r + 360 : r;
}

function angleDeltaDeg(a, b) {
  let d = norm360(a) - norm360(b);
  if (d > 180) d -= 360;
  if (d < -180) d += 360;
  return d;
}

/** 与 fuse-locations / visibility 同一口径的视方向（不依赖 roll）。 */
function viewDirection(az, el) {
  const a = (az * Math.PI) / 180;
  const e = (el * Math.PI) / 180;
  return [Math.sin(a) * Math.cos(e), Math.sin(e), Math.cos(a) * Math.cos(e)];
}

function directionAngleDeg(v1, v2) {
  const dot = v1[0] * v2[0] + v1[1] * v2[1] + v1[2] * v2[2];
  return (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
}

function roundNumber(value, digits = 4) {
  const f = 10 ** digits;
  return Math.round(value * f) / f;
}

function clipText(value) {
  const s = typeof value === 'string' ? value : String(value ?? '');
  const clean = s.replace(/[\r\n\t]+/g, ' ').trim();
  return clean.length > LIMITS.text ? `${clean.slice(0, LIMITS.text - 1)}…` : clean;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function createSink() {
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

/* ───────────────────────────── 输入归一化（只读） ───────────────────────────── */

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

function normalizePartIds(raw, byId, sink) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    sink.error('part-ids-invalid', 'options.partIds 必须是字符串数组');
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const id of raw) {
    if (typeof id !== 'string' || !id) {
      sink.warn('part-id-ignored', 'partIds 中的非字符串实例编号已忽略');
      continue;
    }
    if (!byId.has(id)) {
      sink.warn('part-id-unknown', `疑点实例 ${id} 不在模型中，已忽略`, { partId: id });
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= LIMITS.partIds) {
      sink.warn('part-id-budget', `疑点实例超过预算 ${LIMITS.partIds}，其余未参与规划`);
      break;
    }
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
    if (out.length >= LIMITS.hypotheses) {
      sink.warn('hypothesis-budget', `候选数 ${raw.length} 超过透明预算 ${LIMITS.hypotheses}，仅评估前 ${LIMITS.hypotheses} 个`);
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
    if (!Array.isArray(h.changes)) {
      sink.warn('hypothesis-changes-invalid', `候选 ${h.id} 的 changes 不是数组，按空变更处理`);
    } else {
      for (let j = 0; j < h.changes.length && changes.length < LIMITS.changesPerHypothesis; j++) {
        const c = h.changes[j];
        if (!isRecord(c) || typeof c.partId !== 'string' || !c.partId || !isRecord(c.after)) {
          sink.warn('hypothesis-change-invalid', `候选 ${h.id} 第 ${j} 项变更缺少 partId/after，已忽略`);
          continue;
        }
        const after = cloneJson(c.after);
        after.id = c.partId;
        changes.push({ partId: c.partId, after });
      }
      if (h.changes.length > LIMITS.changesPerHypothesis) {
        sink.warn('hypothesis-change-budget', `候选 ${h.id} 的变更数超过预算 ${LIMITS.changesPerHypothesis}，其余已截断`);
      }
    }
    out.push({ id: h.id, changes });
  }
  return out;
}

function normalizeRankingViews(raw, rowId, sink) {
  if (raw === undefined || raw === null) return { count: 0, array: false, directions: [] };
  if (Array.isArray(raw)) {
    const directions = [];
    for (const view of raw) {
      if (!isRecord(view)) continue;
      const pose = isRecord(view.pose) ? view.pose : view;
      const az = isFiniteNumber(pose.az) ? pose.az : (isFiniteNumber(view.azimuth) ? view.azimuth : null);
      const el = isFiniteNumber(pose.el) ? pose.el : (isFiniteNumber(view.elevation) ? view.elevation : null);
      if (az !== null && el !== null) directions.push(viewDirection(norm360(az), el));
    }
    return { count: raw.length, array: true, directions };
  }
  if (isFiniteNumber(raw)) return { count: raw, array: false, directions: [] };
  sink.warn('ranking-views-invalid', `候选 ${rowId} 的 views 既不是数组也不是数字，按空视角处理`);
  return { count: 0, array: false, directions: [] };
}

function normalizeRanking(raw, sink) {
  if (raw === undefined || raw === null) raw = {};
  if (!isRecord(raw)) {
    sink.error('ranking-invalid', 'options.ranking 必须是对象');
    return { decision: 'insufficient', bestId: null, ranked: [] };
  }
  const decision = DECISIONS.has(raw.decision) ? raw.decision : null;
  if (!decision) {
    sink.error('ranking-decision-invalid', 'ranking.decision 必须是 review-candidate/ambiguous/insufficient/keep 之一');
  }
  const bestId = typeof raw.bestId === 'string' && raw.bestId ? raw.bestId : null;
  const ranked = [];
  if (raw.ranked !== undefined && raw.ranked !== null) {
    if (!Array.isArray(raw.ranked)) {
      sink.error('ranking-ranked-invalid', 'ranking.ranked 必须是数组');
    } else {
      for (let i = 0; i < raw.ranked.length; i++) {
        const row = raw.ranked[i];
        if (!isRecord(row) || typeof row.id !== 'string' || !row.id) {
          sink.warn('ranking-row-invalid', `ranking.ranked 第 ${i} 行缺少合法 id，已忽略`);
          continue;
        }
        ranked.push({
          id: row.id,
          score: isFiniteNumber(row.score) ? row.score : null,
          support: isFiniteNumber(row.support) ? row.support : null,
          regress: isFiniteNumber(row.regress) ? row.regress : null,
          views: normalizeRankingViews(row.views, row.id, sink),
        });
        if (ranked.length >= LIMITS.ranked) {
          sink.warn('ranking-budget', `ranking.ranked 超过预算 ${LIMITS.ranked}，其余未参与判定`);
          break;
        }
      }
    }
  }
  return { decision: decision ?? 'insufficient', bestId, ranked };
}

function normalizeContexts(raw, sink) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    sink.error('contexts-invalid', 'options.contexts 必须是数组');
    return [];
  }
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    if (out.length >= LIMITS.contexts) {
      sink.warn('context-budget', `已登记视角数超过预算 ${LIMITS.contexts}，仅前 ${LIMITS.contexts} 个参与近向去重`);
      break;
    }
    const row = raw[i];
    if (!isRecord(row) || !isRecord(row.frame) || !isRecord(row.registration)) {
      sink.warn('context-invalid', `第 ${i} 个上下文缺少 frame/registration，已忽略`);
      continue;
    }
    const pose = isRecord(row.registration.pose) ? row.registration.pose : row.frame;
    const az = isFiniteNumber(pose.az) ? pose.az : (isFiniteNumber(row.frame.az) ? row.frame.az : null);
    const el = isFiniteNumber(pose.el) ? pose.el : (isFiniteNumber(row.frame.el) ? row.frame.el : null);
    if (az === null || el === null || Math.abs(el) > 90) {
      sink.warn('context-pose-invalid', `第 ${i} 个上下文缺少合法机位角，已忽略`);
      continue;
    }
    out.push({
      az: norm360(az),
      el: Math.max(-90, Math.min(90, el)),
      status: typeof row.registration.status === 'string' ? row.registration.status : null,
      direction: viewDirection(norm360(az), el),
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

/* ───────────────────────────── 候选模型（内存克隆，不写输入） ───────────────────────────── */

function buildCandidateModels(model, hypotheses) {
  const models = [{ id: null, model }];
  for (const h of hypotheses) {
    const copy = cloneJson(model);
    const positions = new Map(copy.parts.map((p, i) => [p.id, i]));
    for (const change of h.changes) {
      const after = cloneJson(change.after);
      after.id = change.partId;
      const at = positions.get(change.partId);
      if (at === undefined) copy.parts.push(after);
      else copy.parts[at] = after;
    }
    models.push({ id: h.id, model: copy });
  }
  return models;
}

function partOf(model, id) {
  return model.parts.find((p) => p.id === id) ?? null;
}

/** 与 41A 同口径：单位球面视向夹角 ≤20°（含容差）视为同一方向。 */
function isNearDirection(a, b) {
  return directionAngleDeg(a, b) <= PLAN_PART_RETAKES_THRESHOLDS.sameDirectionDeg + PLAN_PART_RETAKES_THRESHOLDS.sameDirectionEpsDeg;
}

/** 独立方向数：把 ranked.views 中 ≤20° 的近向视角归并，防止重复方向冒充多视角支持。 */
function independentDirectionCount(directions) {
  const kept = [];
  for (const d of directions) {
    if (!kept.some((k) => isNearDirection(k, d))) kept.push(d);
  }
  return kept.length;
}

/**
 * ranking 是否仍在并列：与最高分落入同一容差的名次数 ≥2 即并列。
 * 包括所有分数完全相等（精确平分）的情形；同时把近向视角归并后的独立方向数纳入保守判定。
 */
function isTiedRanking(ranked) {
  if (ranked.length < 2) return false;
  const scores = ranked.map((r) => (r.score === null ? 0 : r.score));
  const top = Math.max(...scores);
  const nearTop = scores.filter((s) => Math.abs(s - top) <= PLAN_PART_RETAKES_THRESHOLDS.tieScoreEpsilon).length;
  if (nearTop >= 2) return true;
  // 分数未并列但全部候选的支撑都来自同一（≤20°）方向时，同样没有可比的多视角证据。
  const independent = ranked.map((r) => independentDirectionCount(r.views.directions));
  return independent.every((n) => n <= 1);
}

function needsPlanning(ranking, hypotheses) {
  if (ranking.decision === 'keep') return false;
  if (!hypotheses.length) return false;
  if (ranking.decision === 'review-candidate' && ranking.bestId && !isTiedRanking(ranking.ranked)) return false;
  return true;
}

/* ───────────────────────────── 固定基准投影下的轮廓区分 ───────────────────────────── */

/**
 * 真正的**外轮廓**差异：只计一边是唯一可见目标、另一边是真空背景（-1）的像素。
 * 不把 owner 编号互换、遮挡归属转移、并列像素（-2）或旁观件变化冒充轮廓差。
 * 两个方向互斥，因此同一像素不会被重复记账。
 */
function backgroundContourDiff(a, b) {
  if (!a || !b || !a.owners || !b.owners) return 0;
  const ai = a.idx ?? -1;
  const bi = b.idx ?? -1;
  let diff = 0;
  for (let i = 0; i < a.owners.length; i++) {
    if (ai >= 0 && a.owners[i] === ai && b.owners[i] === -1) diff += 1;
    if (bi >= 0 && b.owners[i] === bi && a.owners[i] === -1) diff += 1;
  }
  return diff;
}

/**
 * 在一个机位上比较「基线 + 全部候选」对目标实例的可见轮廓。
 * `distinguished` 只收轮廓在背景边界上确实变化的实例；
 * `visibleUndistinguished` 收可见但轮廓不可判别的实例，供局部补拍指引使用。
 */
function scoreDirection(entry, targetIds, model, catalog, models) {
  const th = PLAN_PART_RETAKES_THRESHOLDS;
  let baselineFrame;
  try {
    baselineFrame = createBaselineProjectionFrame(model, catalog, {
      az: entry.az, el: entry.el, w: RASTER.w, h: RASTER.h, pad: RASTER.pad,
    });
  } catch {
    return null;
  }
  const projections = [];
  for (const candidate of models) {
    try {
      projections.push(projectVisibleOwnersWithFrame(
        candidate.model, catalog, baselineFrame,
        targetIds.length ? { targetPartIds: targetIds } : {},
      ));
    } catch {
      return null;
    }
  }

  let score = 0;
  const distinguished = [];
  const visibleUndistinguished = [];
  const separatedCandidates = new Set();
  const pairKeys = [];
  let distinguishedPairs = 0;
  for (const id of targetIds) {
    const entries = projections.map((p) => {
      const idx = p.ids.indexOf(id);
      return { owners: p.owners, idx, front: idx >= 0 ? (p.front[idx] ?? 0) : 0, tie: idx >= 0 ? (p.tiePixels[idx] ?? 0) : 0 };
    });
    const visible = entries.some((e) => e.front >= th.minVisiblePixels);
    if (!visible) continue;                 // 所有模型里都没露面：遮挡，不参与区分
    const uncertain = entries.some((e) => {
      const total = e.front + e.tie;
      return total > 0 && e.tie / total > th.tieRatioMax;
    });

    let pairSum = 0;
    let strong = 0;
    const pairTotal = (entries.length * (entries.length - 1)) / 2;
    for (let i = 0; i < entries.length; i++) {
      for (let j = i + 1; j < entries.length; j++) {
        const diff = backgroundContourDiff(entries[i], entries[j]);
        pairSum += diff;
        if (!uncertain && diff >= th.minDiffPixels) {
          strong += 1;
          distinguishedPairs += 1;
          pairKeys.push(`${i}-${j}`);
        }
      }
    }
    if (strong && !uncertain) {
      for (let i = 1; i < entries.length; i++) {
        if (backgroundContourDiff(entries[0], entries[i]) >= th.minDiffPixels) separatedCandidates.add(models[i].id);
      }
      const meanDiff = pairTotal ? pairSum / pairTotal : 0;
      const visibility = 0.5 + 0.5 * Math.min(1, Math.max(...entries.map((e) => e.front)) / 32);
      score += meanDiff * (1 + 0.2 * (strong - 1)) * visibility;
      distinguished.push(id);
    } else {
      visibleUndistinguished.push(id);
    }
  }
  if (distinguished.length > 1) score *= 1 + 0.25 * (distinguished.length - 1);
  return {
    az: entry.az,
    el: entry.el,
    score: distinguished.length ? roundNumber(score) : 0,
    distinguished,
    visibleUndistinguished,
    distinguishedPairs,
    pairKeys,
    separatedCandidates: [...separatedCandidates].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    direction: viewDirection(entry.az, entry.el),
  };
}

/* ───────────────────────────── 局部补拍指引（不可伪造机位/身份/实拍） ───────────────────────────── */

function catalogDef(catalog, partNumber) {
  if (typeof partNumber !== 'string') return null;
  const parts = isRecord(catalog?.parts) ? catalog.parts : catalog;
  const def = parts?.[partNumber];
  return isRecord(def) ? def : null;
}

function stableKey(value) {
  return value === undefined ? null : JSON.stringify(value);
}

/**
 * 局部提示只依据目录的真实件号定义（kind / h / size / 接口字段），
 * 不根据坐标高度或旋转变化臆测「厚度」「斜面」。
 */
function detailFeatures(id, baseModel, models, catalog) {
  const base = partOf(baseModel, id);
  const features = new Set();
  for (const entry of models.slice(1)) {
    const candidate = partOf(entry.model, id);
    if (!candidate || !base) continue;
    const baseDef = catalogDef(catalog, base.part);
    const candDef = catalogDef(catalog, candidate.part);
    if (baseDef && candDef) {
      if (baseDef.h !== candDef.h) features.add('厚度');
      if (baseDef.kind !== candDef.kind) features.add('接口品种');
      if (stableKey(baseDef.size) !== stableKey(candDef.size)) features.add('外形尺寸');
      const baseSide = stableKey(baseDef.sideFaces ?? baseDef.sideStuds);
      const candSide = stableKey(candDef.sideFaces ?? candDef.sideStuds);
      if (baseSide !== candSide) features.add('侧接口');
      const baseRec = stableKey(baseDef.recs ?? baseDef.receptors);
      const candRec = stableKey(candDef.recs ?? candDef.receptors);
      if (baseRec !== candRec) features.add('底孔');
    } else if (candidate.part !== base.part) {
      features.add('接口品种');
    }
  }
  const usable = [...features].filter((f) => DETAIL_FEATURES.has(f));
  return usable.length ? usable : ['局部接口细节'];
}

function detailSuggestion(id, baseModel, models, catalog, blocked) {
  const features = detailFeatures(id, baseModel, models, catalog);
  const situation = blocked
    ? '该实例在可行机位中未形成唯一可见归属（遮挡或并列）'
    : '该实例虽可见，但候选间的可见轮廓差低于可判定门槛';
  const reason = `零件 ${id}：${situation}；按目录件号定义仅能保守核对${features.join('、')}差异。建议对该实例（${id}）的上述局部做特写补拍并保持光线与尺度稳定，供人工复核；仅为几何预测与拍摄建议，不确认身份、不修改模型或锁定状态。`;
  return { kind: 'detail', partIds: [id], azimuth: null, elevation: null, reason: clipText(reason) };
}

/* ───────────────────────────── 主入口 ───────────────────────────── */

/**
 * 为不可区分的零件候选规划少量定向补拍。
 *
 * @param {object} model 基线模型（只读）
 * @param {object} catalog 目录（只读）
 * @param {object} [options] 见文件头契约
 * @returns {{ok:boolean,errors:object[],warnings:object[],suggestions:object[],identityAccepted:false,applied:0,budget:object,summary:object}}
 */
export function planPartRetakes(model, catalog, options = {}) {
  const sink = createSink();
  if (!isRecord(options)) {
    sink.error('options-invalid', 'options 必须是对象');
    return {
      ok: false, errors: sink.errors, warnings: sink.warnings, suggestions: [],
      identityAccepted: false, applied: 0,
      budget: { maxRetakes: 3, hypotheses: { total: 0, evaluated: 0 }, directions: { scored: 0, selected: 0 } },
      summary: { decision: 'insufficient', planned: false },
    };
  }
  const byId = normalizeModel(model, sink);
  if (!byId) {
    return {
      ok: false, errors: sink.errors, warnings: sink.warnings, suggestions: [],
      identityAccepted: false, applied: 0,
      budget: { maxRetakes: 3, hypotheses: { total: 0, evaluated: 0 }, directions: { scored: 0, selected: 0 } },
      summary: { decision: 'insufficient', planned: false },
    };
  }
  if (!isRecord(catalog)) sink.error('catalog-invalid', 'catalog 必须是含 parts 表的对象');

  const partIds = normalizePartIds(options.partIds, byId, sink);
  const hypotheses = normalizeHypotheses(options.hypotheses, byId, sink);
  const ranking = normalizeRanking(options.ranking, sink);
  const contexts = normalizeContexts(options.contexts, sink);
  const maxRetakes = normalizeMaxRetakes(options.maxRetakes, sink);
  const totalHypotheses = Array.isArray(options.hypotheses) ? options.hypotheses.length : 0;

  const changedIds = new Set();
  for (const h of hypotheses) for (const c of h.changes) changedIds.add(c.partId);
  let targetIds = partIds.filter((id) => changedIds.has(id));
  if (!targetIds.length) targetIds = partIds.slice();
  if (!targetIds.length) {
    for (const id of changedIds) if (byId.has(id)) targetIds.push(id);
  }
  targetIds.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const budget = {
    maxRetakes,
    hypotheses: { total: totalHypotheses, evaluated: hypotheses.length, capped: totalHypotheses > LIMITS.hypotheses },
    partIds: { total: Array.isArray(options.partIds) ? options.partIds.length : 0, used: targetIds.length },
    directions: { total: GRID.length, scored: 0, selected: 0, existingExcluded: 0, selectedNearExcluded: 0, budgetTruncated: 0 },
  };
  const suggestions = [];
  const planned = sink.errors.length === 0 && needsPlanning(ranking, hypotheses) && targetIds.length > 0;

  if (!planned) {
    if (sink.errors.length === 0 && !hypotheses.length) {
      sink.warn('no-candidates', '没有可区分的候选假设，不生成补拍机位（不代表模型已通过验证）');
    } else if (sink.errors.length === 0 && !needsPlanning(ranking, hypotheses)) {
      sink.warn('no-retake-needed', '排名唯一明确或决策为 keep，未发现必须补拍的并列疑点，不强制增加机位');
    }
    return {
      ok: sink.errors.length === 0, errors: sink.errors, warnings: sink.warnings, suggestions,
      identityAccepted: false, applied: 0, budget,
      summary: { decision: ranking.decision, planned: false, reason: 'no-doubt-or-no-candidate' },
    };
  }

  if (maxRetakes === 0) {
    sink.warn('zero-retake-budget', 'maxRetakes=0，按预算不生成任何补拍建议');
    return {
      ok: true, errors: sink.errors, warnings: sink.warnings, suggestions,
      identityAccepted: false, applied: 0, budget,
      summary: { decision: ranking.decision, planned: false, reason: 'zero-budget' },
    };
  }

  const models = buildCandidateModels(model, hypotheses);
  const scored = [];
  const visibleAnywhere = new Set();
  const distinguishableAnywhere = new Set();
  for (const entry of GRID) {
    const row = scoreDirection(entry, targetIds, model, catalog, models);
    if (!row) continue;
    for (const id of row.visibleUndistinguished) visibleAnywhere.add(id);
    for (const id of row.distinguished) {
      visibleAnywhere.add(id);
      distinguishableAnywhere.add(id);
    }
    if (row.score > 0) scored.push(row);
  }
  budget.directions.scored = scored.length;

  const contextDirections = contexts.map((c) => c.direction);
  const pool = scored.slice();
  const usedDirections = contextDirections.slice();
  const coveredTargets = new Set();
  const coveredPairs = new Set();
  const selected = [];
  let existingExcluded = 0;
  let budgetTruncated = 0;

  for (const row of pool) {
    if (contextDirections.some((d) => isNearDirection(row.direction, d))) existingExcluded += 1;
  }
  while (pool.length) {
    if (selected.length >= maxRetakes || selected.length >= LIMITS.outputSuggestions) {
      budgetTruncated = pool.filter((row) => !contextDirections.some((d) => isNearDirection(row.direction, d))).length;
      break;
    }
    let pick = -1;
    let bestRow = null;
    let bestTargets = -1;
    let bestPairs = -1;
    let bestScore = -1;
    let bestAz = 0;
    let bestEl = 0;
    let available = 0;
    for (let i = 0; i < pool.length; i++) {
      const row = pool[i];
      if (usedDirections.some((d) => isNearDirection(row.direction, d))) continue;
      available += 1;
      const newTargets = row.distinguished.filter((id) => !coveredTargets.has(id)).length;
      const newPairs = row.pairKeys.filter((key) => !coveredPairs.has(key)).length;
      const better = bestRow === null
        || newTargets > bestTargets
        || (newTargets === bestTargets && (newPairs > bestPairs
          || (newPairs === bestPairs && (row.score > bestScore
            || (row.score === bestScore && (row.az < bestAz || (row.az === bestAz && row.el < bestEl)))))));
      if (better) {
        pick = i;
        bestRow = i;
        bestTargets = newTargets;
        bestPairs = newPairs;
        bestScore = row.score;
        bestAz = row.az;
        bestEl = row.el;
      }
    }
    if (pick < 0 || available === 0) break;
    const row = pool.splice(pick, 1)[0];
    selected.push(row);
    for (const id of row.distinguished) coveredTargets.add(id);
    for (const key of row.pairKeys) coveredPairs.add(key);
    usedDirections.push(row.direction);
  }
  budget.directions.selected = selected.length;
  budget.directions.existingExcluded = existingExcluded;
  budget.directions.selectedNearExcluded = pool.filter((row) => selected.some((s) => isNearDirection(row.direction, s.direction))).length;
  budget.directions.budgetTruncated = budgetTruncated;
  if (existingExcluded > 0) {
    sink.warn('existing-direction-covered', `可区分机位中 ${existingExcluded} 个与已有视角球面夹角 ≤20°，已排除（不算预算截断）`);
  }
  if (budgetTruncated > 0) {
    sink.warn('retake-budget', `另有 ${budgetTruncated} 个可区分机位因 maxRetakes=${maxRetakes} 未采用（预算截断）`);
  }

  for (const [index, row] of selected.entries()) {
    const ids = row.distinguished.slice();
    suggestions.push({
      kind: 'view',
      partIds: ids,
      azimuth: row.az,
      elevation: row.el,
      reason: clipText(
        `零件 ${ids.join('、')} 在固定基准正交投影预测中，可见轮廓于真空背景边界处出现可判定变化（${row.distinguishedPairs} 组候选对比达标），建议从 az=${row.az}°/el=${row.el}° 补拍独立整模视角供人工复核；该预测只覆盖此机位下可见且非并列的目标，不保证实拍每个像素无遮挡或无并列，不确认身份、不改模型或锁。`,
      ),
      order: index + 1,
      score: row.score,
      visibleButIndistinct: row.visibleUndistinguished.slice(),
      separatedCandidates: row.separatedCandidates.slice(),
    });
  }

  // maxRetakes 是全部建议（view + detail）的硬上限；预算不足的疑点写进摘要，不丢弃。
  const unresolvedViews = targetIds.filter((id) => !coveredTargets.has(id));
  for (const id of unresolvedViews) {
    if (suggestions.length >= maxRetakes || suggestions.length >= LIMITS.outputSuggestions) break;
    suggestions.push(detailSuggestion(id, model, models, catalog, !visibleAnywhere.has(id)));
  }

  const coveredInstances = new Set();
  for (const s of suggestions) for (const id of s.partIds) coveredInstances.add(id);
  const uncoveredInstances = targetIds.filter((id) => !coveredInstances.has(id));
  const viewCount = suggestions.filter((s) => s.kind === 'view').length;
  const detailCount = suggestions.length - viewCount;
  if (uncoveredInstances.length) {
    sink.warn('retake-budget-instances', `预算不足，实例 ${uncoveredInstances.join('、')} 未被任何建议覆盖，已保留在摘要中`);
  }

  return {
    ok: sink.errors.length === 0,
    errors: sink.errors,
    warnings: sink.warnings,
    suggestions,
    identityAccepted: false,
    applied: 0,
    budget,
    summary: {
      decision: ranking.decision,
      planned: true,
      maxRetakes,
      viewSuggestions: viewCount,
      detailSuggestions: detailCount,
      totalSuggestions: suggestions.length,
      coveredInstances: [...coveredInstances].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
      uncoveredInstances,
      visibleButIndistinctInstances: targetIds.filter((id) => !distinguishableAnywhere.has(id) && visibleAnywhere.has(id)),
      occludedInstances: targetIds.filter((id) => !visibleAnywhere.has(id)),
      truncatedByBudget: uncoveredInstances.length > 0,
      distinction: 'predicted-geometry-only',
    },
  };
}
