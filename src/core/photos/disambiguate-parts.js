/**
 * Phase 43 A: 用可靠精细几何证据做**候选消歧**（`disambiguateParts`）。
 *
 * 定位：只消费同一批物理可行候选（`solvePartHypotheses`）的原始方盒排名
 * （`rankPartHypotheses`）与已核验固定相机精细几何证据（`compareFinePartEvidence`），
 * 在原方盒并列 / 不可分 / 证据不足时收窄参考排序；绝不重新求解物理候选、不重跑相机、
 * 不改写原始 `ranking` / `fineGeometry`、不确认身份（`identityAccepted` 恒 false、
 * `applied` 恒 0）、不写盘。
 *
 * 契约：
 *   disambiguateParts(model, catalog, contexts, hypotheses, ranking, fine, options = {})
 *     → { ok, decision, bestId,
 *         ranked: [{ id, baseRank, rank, delta, support, regress, reasons }],
 *         reasons: string[], usedFine: boolean, truncated: boolean,
 *         identityAccepted: false, applied: 0 }
 *
 * 保守门禁（不满足即回退到原始方盒排名，`usedFine:false` 并写明原因）：
 *   · `fine` 必须 `ok:true` / `errors:[]` / `available:true` / `stats.truncated:false`；
 *   · `stats.candidatesSkipped` 为空（缺几何/缺 DAT 一律不当 0 分）；
 *   · `stats.candidates === candidatesEvaluated === hypotheses.length`，且 `rows`
 *     与候选取交集后**全量且无重复**（禁止未评竞争者 / 未知竞争者）；
 *   · 每行 `views` 必须给出合法 `group`（非负整数）与 `verdict`
 *     （support/regression/neutral/unusable），`support` / `regress` 必须与按独立组
 *     重建的语义一致；
 *   · `stats.independentViewGroups >= 2` 且 `usableViews >= 2`（单方向 / 重复帧不足）。
 *
 * 判定：只有满足以下条件的候选才可能成为唯一 `review-candidate`：
 *   · 原始方盒排名与该候选均无显著回退（regress=0 / 非 regressed）；
 *   · 精细行无回归、无裁切（clipped）、无可视不可用（unusable），supportGroups >= 2；
 *   · 对每个其它候选：对方不支持任何领先者不支持的独立组，且在至少 2 个独立组上
 *     逐组 delta 领先 ≥ `minGroupDeltaMargin`、总 delta 领先 ≥ `minTotalDeltaMargin`。
 * 微小总分差、重复方向、缺失行、裁切、单方向或同形同证据都不会被当成唯一；
 * 与原始方盒结论冲突时保守降级为 `ambiguous`，仍如实给出参考排序。
 */

import { readFineProjectionEquivalence } from './fine-projection-equivalence.js';

export const DISAMBIGUATE_PARTS_FORMAT = 'brickkit-disambiguate-parts/1';
export const DISAMBIGUATE_PARTS_VERSION = '1.0';

export const DISAMBIGUATE_THRESHOLDS = Object.freeze({
  /** 精细证据至少需要多少个独立视角组才能参与消歧。 */
  minIndependentGroups: 2,
  /** 可唯一胜者至少需要多少个独立支持组。 */
  minSupportGroups: 2,
  /** 相对每个其它候选，至少要有多少个独立组呈现可辨优势。 */
  minDiscriminativeGroups: 2,
  /** 单个独立组的逐组 delta 优势噪声余量（像素）。 */
  minGroupDeltaMargin: 8,
  /** 相对每个其它候选的总 delta 优势噪声余量（像素）。 */
  minTotalDeltaMargin: 16,
});

export const DISAMBIGUATE_LIMITATIONS = Object.freeze([
  '只做候选消歧：输入固定为同一批物理可行候选的原始方盒排名与已核验固定相机精细几何证据，不重新求解物理候选、不重配准相机、不修改原始 ranking / fineGeometry。',
  '只能在方盒并列、不可分或证据不足时收窄参考排序；与原始方盒结论冲突、精细缺失、截断、缺几何、裁切、重复方向或单方向时保守回退，绝不以未评竞争者或缺失数据当 0 分。',
  '唯一 review-candidate 要求至少 2 个独立视角组存在超出噪声余量的逐组可辨优势，不按微小总分差或 ID 稳定排序宣称唯一；不确认零件身份（identityAccepted 恒 false、applied 恒 0）。',
]);

const DECISIONS = new Set(['review-candidate', 'ambiguous', 'insufficient', 'keep']);
const VIEW_VERDICTS = new Set(['support', 'regression', 'neutral', 'unusable']);
const MAX_REASONS = 24;

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isFiniteNum = (v) => typeof v === 'number' && Number.isFinite(v);

function uniquePush(list, value, limit = MAX_REASONS) {
  if (typeof value === 'string' && value && !list.includes(value) && list.length < limit) list.push(value);
}

function uniqueList(values) {
  const out = [];
  for (const value of values) uniquePush(out, value);
  return out;
}

function emptyResult(reasons, truncated = false) {
  return {
    ok: true,
    decision: 'insufficient',
    bestId: null,
    ranked: [],
    reasons: uniqueList(['no-hypotheses', ...reasons]),
    usedFine: false,
    truncated,
    identityAccepted: false,
    applied: 0,
  };
}

function invalidResult(reasons, ids, truncated = false) {
  const ranked = ids.map((id, index) => ({
    id,
    baseRank: null,
    rank: index + 1,
    delta: null,
    support: null,
    regress: null,
    reasons: ['invalid-input'],
  }));
  return {
    ok: false,
    decision: 'insufficient',
    bestId: null,
    ranked,
    reasons: uniqueList(reasons),
    usedFine: false,
    truncated,
    identityAccepted: false,
    applied: 0,
  };
}

function readHypotheses(hypotheses) {
  if (!Array.isArray(hypotheses)) return { ok: false, ids: [], issues: ['invalid-hypotheses'] };
  const ids = [];
  const seen = new Set();
  const issues = [];
  for (const row of hypotheses) {
    if (!isRecord(row) || typeof row.id !== 'string' || !row.id.trim() || seen.has(row.id)) {
      issues.push('invalid-hypotheses');
      continue;
    }
    if (!Array.isArray(row.changes) || row.changes.length < 1) {
      issues.push('invalid-hypotheses');
      continue;
    }
    seen.add(row.id);
    ids.push(row.id);
  }
  return { ok: issues.length === 0, ids, issues };
}

function readBaseRanking(ranking, ids) {
  const issues = [];
  if (!isRecord(ranking)) return { ok: false, issues: ['ranking-missing'], rowsById: new Map(), order: [] };
  if (ranking.ok !== undefined && ranking.ok !== true) issues.push('ranking-invalid');
  if (Array.isArray(ranking.errors) && ranking.errors.length > 0) issues.push('ranking-invalid');
  if (ranking.identityAccepted === true
    || (ranking.applied !== undefined && ranking.applied !== 0)) issues.push('ranking-identity-contradiction');
  if (!DECISIONS.has(ranking.decision)) issues.push('ranking-invalid');
  if (!(ranking.bestId === null || typeof ranking.bestId === 'string')) issues.push('ranking-invalid');
  if ((ranking.decision === 'review-candidate') !== (ranking.bestId !== null)) issues.push('ranking-invalid');
  if (typeof ranking.bestId === 'string' && !ids.includes(ranking.bestId)) issues.push('ranking-invalid');
  if (!Array.isArray(ranking.ranked)) {
    issues.push('ranking-invalid');
    return { ok: false, issues: uniqueList(issues), rowsById: new Map(), order: [] };
  }
  if (ranking.ranked.length !== ids.length) issues.push('ranking-incomplete');
  const idSet = new Set(ids);
  const rowsById = new Map();
  const order = [];
  for (let i = 0; i < ranking.ranked.length; i += 1) {
    const row = ranking.ranked[i];
    if (!isRecord(row) || typeof row.id !== 'string' || !idSet.has(row.id) || rowsById.has(row.id)) {
      issues.push('ranking-invalid');
      continue;
    }
    const reasons = Array.isArray(row.reasons)
      ? row.reasons.filter((r) => typeof r === 'string').slice(0, 12)
      : [];
    rowsById.set(row.id, {
      id: row.id,
      baseRank: i + 1,
      verdict: typeof row.verdict === 'string' ? row.verdict : null,
      support: Number.isInteger(row.support) ? row.support : null,
      regress: Number.isInteger(row.regress) ? row.regress : null,
      reasons,
    });
    order.push(row.id);
  }
  if (rowsById.size !== ids.length || ids.some((id) => !rowsById.has(id))) issues.push('ranking-incomplete');
  return { ok: issues.length === 0, issues: uniqueList(issues), rowsById, order };
}

function groupAverageDelta(group) {
  const usable = group.views.filter((v) => v.verdict !== 'unusable');
  if (!usable.length) return null;
  let sum = 0;
  for (const v of usable) sum += v.delta;
  return sum / usable.length;
}

function inspectFineRow(row, expectedIds, th, issues) {
  if (!isRecord(row) || typeof row.id !== 'string' || !expectedIds.has(row.id)) {
    issues.push('fine-unknown-candidate');
    return null;
  }
  if (row.skipped === true || row.unavailable === true) {
    issues.push('fine-candidates-skipped');
    return null;
  }
  if (!isFiniteNum(row.delta) || !Number.isInteger(row.support) || row.support < 0
    || !Number.isInteger(row.regress) || row.regress < 0 || !Array.isArray(row.views) || row.views.length < 1) {
    issues.push('fine-row-malformed');
    return null;
  }
  const groups = new Map();
  let clippedAny = false;
  let unusableAny = false;
  let malformedView = false;
  for (const view of row.views) {
    if (!isRecord(view) || !Number.isInteger(view.group) || view.group < 0
      || !VIEW_VERDICTS.has(view.verdict) || !isFiniteNum(view.delta)
      || (view.clipped !== undefined && typeof view.clipped !== 'boolean')) {
      malformedView = true;
      continue;
    }
    if (view.clipped === true) clippedAny = true;
    if (view.verdict === 'unusable') unusableAny = true;
    let group = groups.get(view.group);
    if (!group) {
      group = { id: view.group, views: [], anyRegress: false, anySupport: false };
      groups.set(view.group, group);
    }
    group.views.push({ verdict: view.verdict, delta: view.delta });
    if (view.verdict === 'regression') group.anyRegress = true;
    if (view.verdict === 'support') group.anySupport = true;
  }
  if (malformedView) {
    issues.push('fine-view-malformed');
    return null;
  }
  const supportGroups = new Set();
  const regressGroups = new Set();
  for (const group of groups.values()) {
    if (group.anyRegress) regressGroups.add(group.id);
    else if (group.anySupport) supportGroups.add(group.id);
  }
  if (supportGroups.size !== row.support || regressGroups.size !== row.regress) {
    issues.push('fine-view-semantics-mismatch');
    return null;
  }
  const groupDeltas = new Map();
  for (const [gid, group] of groups) groupDeltas.set(gid, groupAverageDelta(group));
  return {
    id: row.id,
    delta: row.delta,
    support: row.support,
    regress: row.regress,
    supportGroups,
    regressGroups,
    groupDeltas,
    clippedAny,
    unusableAny,
    usableGroupCount: supportGroups.size,
    hasStrongSupport: supportGroups.size >= th.minSupportGroups,
  };
}

function inspectFine(fine, ids, th) {
  const issues = [];
  const rowsById = new Map();
  if (!isRecord(fine)) return { ok: false, issues: ['fine-missing'], rowsById };
  if (fine.ok !== true) issues.push('fine-not-ok');
  if (Array.isArray(fine.errors) && fine.errors.length > 0) issues.push('fine-errors');
  if (fine.available !== true) issues.push('fine-unavailable');
  if (fine.identityAccepted === true
    || (fine.applied !== undefined && fine.applied !== 0)) issues.push('fine-identity-contradiction');
  if (fine.truncated === true || (isRecord(fine.budget) && fine.budget.truncated === true)) issues.push('fine-truncated');
  const stats = isRecord(fine.stats) ? fine.stats : null;
  if (!stats) {
    issues.push('fine-stats-missing');
  } else {
    if (stats.truncated !== false) issues.push('fine-truncated');
    if (!Array.isArray(stats.candidatesSkipped)) issues.push('fine-candidates-skipped');
    else if (stats.candidatesSkipped.length > 0) issues.push('fine-candidates-skipped');
    if (stats.candidates !== ids.length || stats.candidatesEvaluated !== ids.length) issues.push('fine-incomplete');
    if (!Number.isInteger(stats.independentViewGroups)
      || stats.independentViewGroups < th.minIndependentGroups) issues.push('fine-insufficient-independent-groups');
    if (!Number.isInteger(stats.usableViews) || stats.usableViews < th.minIndependentGroups) issues.push('fine-insufficient-usable-views');
  }
  if (!Array.isArray(fine.rows)) {
    issues.push('fine-rows-missing');
  } else {
    if (fine.rows.length !== ids.length) issues.push('fine-incomplete');
    const idSet = new Set(ids);
    for (const row of fine.rows) {
      if (!isRecord(row) || typeof row.id !== 'string') {
        issues.push('fine-row-malformed');
        continue;
      }
      if (!idSet.has(row.id)) {
        issues.push('fine-unknown-candidate');
        continue;
      }
      if (rowsById.has(row.id)) {
        issues.push('fine-duplicate-candidate');
        continue;
      }
      const info = inspectFineRow(row, idSet, th, issues);
      if (info) rowsById.set(row.id, info);
    }
    if (rowsById.size !== ids.length) issues.push('fine-incomplete');
  }
  const unique = uniqueList(issues);
  return { ok: unique.length === 0 && rowsById.size === ids.length, issues: unique, rowsById };
}

function isDisqualified(info) {
  return info.baseRegressed === true
    || info.regress > 0
    || info.clippedAny === true
    || info.unusableAny === true;
}

function isNeutralEquivalentGroup(isEquivGroup, a, b, gid, aDelta, bDelta) {
  if (typeof isEquivGroup !== 'function') return false;
  if (aDelta !== bDelta) return false;
  if (a.regressGroups.has(gid) || b.regressGroups.has(gid)) return false;
  const aViews = a.groupViews.get(gid) || [];
  const bViews = b.groupViews.get(gid) || [];
  if (aViews.length === 0 || aViews.length !== bViews.length) return false;
  for (let i = 0; i < aViews.length; i++) {
    const va = aViews[i];
    const vb = bViews[i];
    if (!va || !vb) return false;
    if (va.verdict !== 'support' || vb.verdict !== 'support') return false;
    if (va.clipped === true || vb.clipped === true) return false;
    if (!isFiniteNum(va.delta) || !isFiniteNum(vb.delta) || va.delta !== vb.delta) return false;
  }
  return isEquivGroup(a.id, b.id, gid) === true;
}

function dominates(a, b, th, isEquivGroup = null) {
  if (a.id === b.id) return false;
  if (isDisqualified(a) || !a.hasStrongSupport) return false;
  for (const gid of b.supportGroups) {
    if (!a.supportGroups.has(gid)) return false;
  }
  let discriminative = 0;
  for (const gid of a.supportGroups) {
    const aDelta = a.groupDeltas.get(gid);
    const bDelta = b.groupDeltas.get(gid);
    if (!isFiniteNum(aDelta) || !isFiniteNum(bDelta)) continue;
    // B 在该组不可用（unusable）时不能把缺失数据当 0 分，跳过该组。
    const bViews = b.groupViews.get(gid) || [];
    if (bViews.some((v) => v.verdict === 'unusable')) continue;
    const margin = aDelta - bDelta;
    if (margin >= th.minGroupDeltaMargin) discriminative += 1;
    // 对方同一组也支持时必须是领先者明确占优，避免冲突证据被判成唯一；
    // 仅当本次精细几何实际生成的逐视角 warped mask 逐像素完全一致且每视角分数相等无矛盾无裁切时，
    // 该组才作为中性组不予否决（仍不计入区分票，仍严格保留 >=2 个其它区分组和总分差要求）。
    if (b.supportGroups.has(gid) && margin < th.minGroupDeltaMargin) {
      if (!isNeutralEquivalentGroup(isEquivGroup, a, b, gid, aDelta, bDelta)) return false;
    }
  }
  if (discriminative < th.minDiscriminativeGroups) return false;
  if (a.delta - b.delta < th.minTotalDeltaMargin) return false;
  return true;
}

/**
 * 候选消歧（同步、只读、确定性）。
 *
 * @param {object} model 只读模型（仅用于结构校验；不修改）
 * @param {object} catalog 只读目录（保留与其它阶段一致的签名；不修改）
 * @param {Array} contexts 已核验固定相机上下文（由 fine 证据消费，本模块不再重跑）
 * @param {Array} hypotheses 同一批物理可行候选
 * @param {object} ranking 原始方盒排名结果（rankPartHypotheses 输出）
 * @param {object} fine 已核验精细几何证据（compareFinePartEvidence 输出）
 * @param {{reasons?: string[]}} [options] 仅接受附加说明 reasons（不透传任何写入/身份选项）
 * @returns {{ok:boolean, decision:string, bestId:string|null, ranked:Array, reasons:string[],
 *   usedFine:boolean, truncated:boolean, identityAccepted:false, applied:0}}
 */
export function disambiguateParts(model, catalog, contexts, hypotheses, ranking, fine, options = {}) {
  const th = DISAMBIGUATE_THRESHOLDS;
  const opts = isRecord(options) ? options : {};
  const extraReasons = Array.isArray(opts.reasons)
    ? opts.reasons.filter((r) => typeof r === 'string' && r).slice(0, MAX_REASONS)
    : [];
  const truncatedHint = isRecord(ranking) && ranking.truncated === true;

  if (!isRecord(model) || !Array.isArray(model.parts)) {
    return invalidResult(['invalid-model', ...extraReasons], [], truncatedHint);
  }
  const parsedHyp = readHypotheses(hypotheses);
  if (!parsedHyp.ok) {
    return invalidResult([...parsedHyp.issues, ...extraReasons], parsedHyp.ids, truncatedHint);
  }
  const ids = parsedHyp.ids;
  if (ids.length === 0) {
    return emptyResult(extraReasons, truncatedHint);
  }

  const base = readBaseRanking(ranking, ids);
  if (!base.ok) {
    return invalidResult([...base.issues, ...extraReasons], ids, truncatedHint);
  }
  const baseTruncated = ranking.truncated === true;
  const baseDecision = ranking.decision;
  const baseBestId = ranking.bestId;
  const baseReasons = Array.isArray(ranking.reasons)
    ? ranking.reasons.filter((r) => typeof r === 'string' && r).slice(0, MAX_REASONS)
    : [];

  const fineInfo = inspectFine(fine, ids, th);
  const fineTruncated = isRecord(fine)
    && ((isRecord(fine.stats) && fine.stats.truncated === true)
      || fine.truncated === true
      || (isRecord(fine.budget) && fine.budget.truncated === true));
  const truncated = baseTruncated || fineTruncated;

  const buildFallback = (reasons) => {
    const rows = base.order.map((id) => {
      const row = base.rowsById.get(id);
      return {
        id,
        baseRank: row.baseRank,
        rank: row.baseRank,
        delta: null,
        support: null,
        regress: null,
        reasons: uniqueList([...row.reasons, 'fine-fallback']),
      };
    });
    let decision = baseDecision;
    let bestId = baseDecision === 'review-candidate' ? baseBestId : null;
    const allReasons = uniqueList([
      ...baseReasons,
      ...reasons,
      ...(baseTruncated ? ['base-ranking-truncated'] : []),
      ...(truncated ? ['truncated-pruning'] : []),
      ...extraReasons,
    ]);
    if (truncated && decision === 'review-candidate') {
      decision = 'ambiguous';
      bestId = null;
      uniquePush(allReasons, 'truncated-pruning');
    }
    return {
      ok: true,
      decision,
      bestId,
      ranked: rows,
      reasons: allReasons,
      usedFine: false,
      truncated,
      identityAccepted: false,
      applied: 0,
    };
  };

  // 精细证据不可用 / 截断：显式说明回退到原始方盒口径，缺失数据一律 null 而非 0。
  if (!fineInfo.ok) {
    return buildFallback([...fineInfo.issues, 'fallback-base-ranking']);
  }
  if (baseTruncated) {
    return buildFallback(['base-ranking-truncated', 'fallback-base-ranking']);
  }

  // 精细证据可用：融合为逐候选的资格与独立组优势。
  const infos = new Map();
  for (const id of ids) {
    const fineRow = fineInfo.rowsById.get(id);
    const baseRow = base.rowsById.get(id);
    const baseRegressed = baseRow.verdict === 'regressed'
      || (Number.isInteger(baseRow.regress) && baseRow.regress > 0);
    const groupViews = new Map();
    // 逐组保留原始语义（inspectFineRow 已校验过语义一致性）。
    const viewsRaw = fine.rows.find((r) => r?.id === id)?.views || [];
    for (const view of viewsRaw) {
      if (!isRecord(view) || !Number.isInteger(view.group)) continue;
      let list = groupViews.get(view.group);
      if (!list) {
        list = [];
        groupViews.set(view.group, list);
      }
      list.push({ verdict: view.verdict, delta: view.delta, clipped: view.clipped === true });
    }
    const info = {
      ...fineRow,
      baseRow,
      baseRegressed,
      groupViews,
    };
    info.strongSupport = !isDisqualified(info) && fineRow.hasStrongSupport;
    // 仅看精细侧是否强支持（不因方盒 regressed 被抹掉），用于识别“方盒 keep vs 精细支持”的冲突。
    info.fineStrongSupport = fineRow.hasStrongSupport && info.regress === 0 && !info.clippedAny && !info.unusableAny;
    infos.set(id, info);
  }

  const isEquivGroup = readFineProjectionEquivalence(fine);

  // 唯一候选：对每个其它候选都满足独立组优势与噪声余量（N=1 时只需自身强支持且无回退/裁切）。
  const dominators = ids.filter((id) => {
    const a = infos.get(id);
    if (isDisqualified(a) || !a.hasStrongSupport) return false;
    return ids.every((other) => {
      if (other === id) return true;
      return dominates(a, infos.get(other), th, isEquivGroup);
    });
  });

  let decision;
  let bestId = null;
  const decisionReasons = [];
  if (baseDecision === 'keep') {
    const anyStrong = ids.some((id) => infos.get(id).fineStrongSupport);
    if (anyStrong) {
      decision = 'ambiguous';
      uniquePush(decisionReasons, 'box-fine-conflict');
      uniquePush(decisionReasons, 'base-keep-conflict');
    } else {
      decision = 'keep';
      uniquePush(decisionReasons, 'base-keep-preserved');
    }
  } else if (baseDecision === 'review-candidate') {
    const winner = infos.get(baseBestId);
    const winnerDisqualified = isDisqualified(winner);
    const otherStrong = ids.filter((id) => id !== baseBestId && infos.get(id).fineStrongSupport);
    const fineAgrees = winner.fineStrongSupport
      && otherStrong.every((id) => dominates(winner, infos.get(id), th, isEquivGroup));
    if (winnerDisqualified || (otherStrong.length > 0 && !fineAgrees)) {
      decision = 'ambiguous';
      uniquePush(decisionReasons, 'box-fine-conflict');
      uniquePush(decisionReasons, winnerDisqualified ? 'base-winner-disqualified' : 'fine-different-dominator');
      if (winner.clippedAny) uniquePush(decisionReasons, 'fine-clipped');
      if (winner.unusableAny) uniquePush(decisionReasons, 'fine-unusable-view');
      if (winner.regress > 0) uniquePush(decisionReasons, 'fine-regress');
      if (winner.baseRegressed) uniquePush(decisionReasons, 'box-regressed');
    } else {
      decision = 'review-candidate';
      bestId = baseBestId;
      uniquePush(decisionReasons, 'base-review-candidate-kept');
      uniquePush(decisionReasons, 'fine-no-conflict');
      if (winner.strongSupport) uniquePush(decisionReasons, 'fine-supported');
    }
  } else if (dominators.length === 1) {
    decision = 'review-candidate';
    bestId = dominators[0];
    uniquePush(decisionReasons, 'resolved-by-fine');
    uniquePush(decisionReasons, 'fine-discriminative-groups');
  } else if (dominators.length > 1) {
    decision = 'ambiguous';
    uniquePush(decisionReasons, 'conflicting-dominance');
    uniquePush(decisionReasons, 'no-unique-winner');
  } else {
    decision = baseDecision === 'insufficient' ? 'insufficient' : 'ambiguous';
    uniquePush(decisionReasons, 'no-unique-fine-dominator');
    uniquePush(decisionReasons, 'no-discriminative-margin');
    const strongly = ids.filter((id) => infos.get(id).strongSupport);
    if (strongly.length > 1) uniquePush(decisionReasons, 'fine-conflicting-evidence');
    if (strongly.length === 0) uniquePush(decisionReasons, 'no-fine-strong-support');
    if (ids.some((id) => infos.get(id).clippedAny)) uniquePush(decisionReasons, 'fine-clipped-candidate');
    if (ids.some((id) => infos.get(id).unusableAny)) uniquePush(decisionReasons, 'fine-unusable-candidate');
    if (ids.some((id) => infos.get(id).regress > 0)) uniquePush(decisionReasons, 'fine-regress-candidate');
  }

  if (truncated && decision === 'review-candidate') {
    decision = 'ambiguous';
    bestId = null;
    uniquePush(decisionReasons, 'truncated-pruning');
  }

  const rows = base.order.map((id) => {
    const info = infos.get(id);
    const rowReasons = [];
    for (const r of info.baseRow.reasons) uniquePush(rowReasons, r);
    if (info.baseRegressed) uniquePush(rowReasons, 'box-regressed');
    if (info.regress > 0) uniquePush(rowReasons, 'fine-regress');
    if (info.clippedAny) uniquePush(rowReasons, 'fine-clipped');
    if (info.unusableAny) uniquePush(rowReasons, 'fine-unusable-view');
    if (info.support > 0) uniquePush(rowReasons, info.hasStrongSupport ? 'fine-supported' : 'fine-insufficient-support');
    else uniquePush(rowReasons, 'fine-no-support');
    if (id === bestId) uniquePush(rowReasons, 'fine-dominant');
    return {
      id,
      baseRank: info.baseRow.baseRank,
      rank: 0,
      delta: info.delta,
      support: info.support,
      regress: info.regress,
      reasons: rowReasons,
    };
  });
  const qualified = (row) => !isDisqualified(infos.get(row.id));
  rows.sort((a, b) => {
    if (bestId !== null) {
      if (a.id === bestId && b.id !== bestId) return -1;
      if (b.id === bestId && a.id !== bestId) return 1;
    }
    const qa = qualified(a) ? 0 : 1;
    const qb = qualified(b) ? 0 : 1;
    if (qa !== qb) return qa - qb;
    if (b.support !== a.support) return b.support - a.support;
    if (a.regress !== b.regress) return a.regress - b.regress;
    if (b.delta !== a.delta) return b.delta - a.delta;
    if (a.baseRank !== b.baseRank) return a.baseRank - b.baseRank;
    return byString(a.id, b.id);
  });
  rows.forEach((row, index) => { row.rank = index + 1; });

  const reasons = uniqueList([
    ...baseReasons,
    ...decisionReasons,
    ...extraReasons,
  ]);

  return {
    ok: true,
    decision,
    bestId: decision === 'review-candidate' ? bestId : null,
    ranked: rows,
    reasons,
    usedFine: true,
    truncated,
    identityAccepted: false,
    applied: 0,
  };
}

export default disambiguateParts;
