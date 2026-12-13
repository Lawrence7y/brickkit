/**
 * @fileoverview Phase 18-D / 任务 D4 —— 逐张补拍的稳健选择与撤回规则（离线纯函数）。
 *
 * ── 它回答什么 ──────────────────────────────────────────────────────────────
 * 上游已经各自给出半张答案：
 *  · `candidate-replay`（A/18-A）给出候选的物理可行性与生产搜索结果 `search.accepted`；
 *  · `seam-selection`（B3）按多视角砖缝证据给出逐候选行 `{ id, eligible, reason, score }`；
 *  · D2/D3 两个新通道按 id 给出「多机位证据质量」`calibrated` 与「反事实视觉支持」
 *    `alternatives`，均为 0..1、越高越好。
 * 本模块只做**最后一道裁决**：在这三份证据一致的前提下至多选一个候选，或明确撤回
 * （`selectedId: null`，语义是同 `seam-selection`：维持 `replay.selected` 的生产选择）。
 *
 * ── 硬门槛（任一不满足即不可选，直接不进 `ranking`）────────────────────────
 *  · B3 行 `eligible === true`（含其自身最弱缝、平坦反证等全部保守判据，本模块不重算）；
 *  · `candidate.kind === 'split'` 且 `candidate.physical.valid === true`（不看 `replay.selected`）；
 *  · `calibrated[i].valid === true` 且 `alternatives[i].valid === true`；
 *  · `replay.search.accepted >= 1` 时生产已采纳过新改动，一律保留生产、不覆盖选择。
 *
 * ── 综合评分：取两通道的**最弱项** ─────────────────────────────────────────
 * `consensus = min(calibrated.score, alternatives.score)`。
 *  1. 这是「一致性」最直接的表达：任何一条通道接近零，综合分就接近零，单强项无法掩盖
 *     近零支持（若改用求和或均值，0.99 + 0.01 会被抬成 0.5，等于让一条通道给另一条背书）；
 *  2. 它也等价于「先把两通道各自的门槛都过一遍」，不引入新量纲；
 *  3. 仅当最弱项相同时才比较两通道之和作为次级偏好（(0.6,0.9) 优于 (0.6,0.6)），
 *     即先看短板、再看长板，不改变「短板优先」的主序。
 *
 * ── 阈值与确定性决胜（不依评测结果，只按证据口径定义）──────────────────────
 *  · `ADOPT_FLOOR = 0.55`：B2/B3 已把 `0.5` 定为「可靠窄缝」线，采纳要求两条新通道都
 *    严格高于一条通道的可靠线（固定 0.05 余量），既不会因 0.5 边界抖动而在及格线上反复
 *    横跳，也不会把「唯一候选且证据明确」的可靠情形永远拒之门外。
 *  · `SWITCH_MARGIN = 0.05`：0..1 的粗粒度证据摘要能分辨的最小差距量级。上一步已有选择、
 *    且它仍然合法并达到门槛时，只要新最佳领先不超过该量级就沿用旧选择（避免无意义翻转）；
 *    一旦领先超过该量级（强新证据）就明确切换。旧选择被反证 / 不再合法 / 低于门槛时一律
 *    不得强留（切换或撤回）。
 *  · 排序完全确定：`consensus` 降序 → 两通道之和降序 → `id` 升序（UTF-16 代码单元比较，
 *    与区域设置、输入顺序均无关）。同分同名不可能出现（id 已查重），故排序是全序。
 *  · 弃权只发生在「没有任何候选通过硬门槛」或「最佳候选未达证据门槛」；不得因实现省事
 *    而恒返回 `null`。
 *
 * ── 硬约束 ──────────────────────────────────────────────────────────────────
 *  · 同步纯函数：不改入参、不读文件、不联网、无随机、无模块级可变状态；结果可 JSON 序列化。
 *  · `rows` / `calibrated` / `alternatives` / `replay.candidates` 必须按 id 严格一一对应：
 *    缺漏、重复、id 不在同一集合、分数非有限或越界，全部显式抛错，绝不静默降级成假分数。
 *  · `ranking` 只含通过硬门槛的候选（用于区分「被拒」与「排名落选」），不带模型、网格、
 *    像素或任何真值指标。
 */

/** 采纳门槛：两条通道的最弱项必须严格高于 B2/B3 的可靠线（0.5）+ 固定余量。 */
const ADOPT_FLOOR = 0.55;
/** 切换滞回量：领先幅度不超过它时沿用上一步选择，避免近似分数互踢。 */
const SWITCH_MARGIN = 0.05;
const EPS = 1e-12;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.length > 0;
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);

function inputFail(message) {
  throw new TypeError(message);
}

function rangeFail(message) {
  throw new RangeError(message);
}

/** 重放候选表：`candidate-replay` 的输出。`search.accepted` 决定生产是否已改过。 */
function readCandidates(replay) {
  if (!isPlainObject(replay) || !Array.isArray(replay.candidates)) {
    inputFail('缺少重放候选列表 (input-invalid)');
  }
  if (!isPlainObject(replay.search) || !isFiniteNumber(replay.search.accepted)) {
    inputFail('replay.search.accepted 必须是有限数值 (input-invalid)');
  }
  const byId = new Map();
  replay.candidates.forEach((candidate, index) => {
    if (!isPlainObject(candidate) || !isNonEmptyString(candidate.id)) {
      inputFail(`replay.candidates[${index}] 缺少非空 id (input-invalid)`);
    }
    if (byId.has(candidate.id)) inputFail(`replay.candidates 出现重复 id ${candidate.id} (input-invalid)`);
    byId.set(candidate.id, candidate);
  });
  return byId;
}

/** B3 行表：只信它的 `eligible` 结论，本模块不重算也不放宽任何缝证据判据。 */
function readRows(rows) {
  if (!Array.isArray(rows)) inputFail('rows 必须是 seam-selection 的行数组 (input-invalid)');
  const byId = new Map();
  rows.forEach((row, index) => {
    if (!isPlainObject(row) || !isNonEmptyString(row.id)) {
      inputFail(`rows[${index}] 缺少非空 id (input-invalid)`);
    }
    if (typeof row.eligible !== 'boolean') {
      inputFail(`rows[${index}] (${row.id}) 的 eligible 必须是布尔值 (input-invalid)`);
    }
    if (byId.has(row.id)) inputFail(`rows 出现重复 id ${row.id} (input-invalid)`);
    byId.set(row.id, row);
  });
  return byId;
}

/** 新评分表（calibrated / alternatives 共用）：按 id 逐条查重复、类型与 0..1 有限分数。 */
function readScores(list, label) {
  if (!Array.isArray(list)) inputFail(`${label} 必须是按 id 一一对应的数组 (input-invalid)`);
  const byId = new Map();
  list.forEach((entry, index) => {
    if (!isPlainObject(entry) || !isNonEmptyString(entry.id)) {
      inputFail(`${label}[${index}] 缺少非空 id (input-invalid)`);
    }
    if (typeof entry.valid !== 'boolean') {
      inputFail(`${label} (${entry.id}) 的 valid 必须是布尔值 (input-invalid)`);
    }
    if (typeof entry.score !== 'number') {
      inputFail(`${label} (${entry.id}) 的 score 必须是数值 (input-invalid)`);
    }
    if (!Number.isFinite(entry.score) || entry.score < 0 || entry.score > 1) {
      rangeFail(`${label} (${entry.id}) 的 score 必须是 0..1 的有限数值`);
    }
    if (byId.has(entry.id)) inputFail(`${label} 出现重复 id ${entry.id} (input-invalid)`);
    byId.set(entry.id, entry);
  });
  return byId;
}

/** 严格一一对应：两个方向都查，缺漏与多余一律抛错，不做「缺的当无效」这类静默降级。 */
function assertSameIds(base, other, otherLabel) {
  for (const id of base.keys()) {
    if (!other.has(id)) inputFail(`${otherLabel} 缺少 rows 中的 id ${id} (input-invalid)`);
  }
  for (const id of other.keys()) {
    if (!base.has(id)) inputFail(`${otherLabel} 含 rows 中不存在的 id ${id} (input-invalid)`);
  }
}

/**
 * 四条硬门槛。`rows.eligible` 为假已经涵盖物理、类型与缝证据，但这里仍按 id 各自复核
 * `kind` / `physical.valid`：上游任一层若把某个候选误标为可直接采纳，本模块不再背书。
 */
function admissible(row, candidate, calibrated, alternative) {
  return row.eligible === true
    && candidate?.kind === 'split'
    && candidate?.physical?.valid === true
    && calibrated.valid === true
    && alternative.valid === true;
}

/** 确定性全序：最弱通道降序 → 两通道之和降序 → id 升序（代码单元比较）。 */
function compareRanking(a, b) {
  if (a.score !== b.score) return b.score - a.score;
  const sumA = a.calibrated + a.alternatives;
  const sumB = b.calibrated + b.alternatives;
  if (sumA !== sumB) return sumB - sumA;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * 逐张补拍的稳健选择与撤回。
 *
 * @param {object} input
 * @param {object} input.replay       `tools/candidate-replay.mjs` 的返回（`selected` / `search` / `candidates`）
 * @param {Array}  input.rows         `tools/seam-selection.mjs` `selectBySeams` 的行数组
 * @param {Array}  input.calibrated   与 rows 按 id 一一对应的多机位证据质量 `{ id, valid, score, reason }`
 * @param {Array}  input.alternatives 与 rows 按 id 一一对应的反事实视觉支持 `{ id, valid, score, reason }`
 * @param {string|null} [input.previousId] 同一分支上一步选中的 id；`null` 表示没有历史选择
 * @returns {{selectedId: string|null, reason: string, ranking: Array}} 同步、可 JSON 序列化
 */
export function decideRetake({
  replay, rows, calibrated, alternatives, previousId = null,
} = {}) {
  const candidates = readCandidates(replay);
  const rowById = readRows(rows);
  const calibratedById = readScores(calibrated, 'calibrated');
  const alternativesById = readScores(alternatives, 'alternatives');
  assertSameIds(rowById, candidates, 'replay.candidates');
  assertSameIds(rowById, calibratedById, 'calibrated');
  assertSameIds(rowById, alternativesById, 'alternatives');
  if (!(previousId === null || previousId === undefined || isNonEmptyString(previousId))) {
    inputFail('previousId 必须是 null 或非空字符串 (input-invalid)');
  }
  const prevId = isNonEmptyString(previousId) ? previousId : null;

  // ranking 只收通过硬门槛的候选：被拒者完全不出现，排名落选者出现在 ranking 中但未被选中。
  const ranking = [];
  for (const [id, row] of rowById) {
    const calibratedEntry = calibratedById.get(id);
    const alternativeEntry = alternativesById.get(id);
    if (!admissible(row, candidates.get(id), calibratedEntry, alternativeEntry)) continue;
    ranking.push({
      id,
      score: Math.min(calibratedEntry.score, alternativeEntry.score),
      calibrated: calibratedEntry.score,
      alternatives: alternativeEntry.score,
    });
  }
  ranking.sort(compareRanking);

  // 生产已采纳一处新改动：只报告证据顺序，选择权留给生产。
  if (replay.search.accepted >= 1) {
    return { selectedId: null, reason: 'production-accepted', ranking };
  }

  const best = ranking[0] ?? null;
  if (!best) return { selectedId: null, reason: 'no-admissible-candidate', ranking };

  // 上一步选择只在「仍合法且证据仍充分」时享有滞回保护；被反证 / 不再合法时不得强留。
  const previous = prevId === null ? null : ranking.find((entry) => entry.id === prevId) ?? null;
  if (previous && previous.score >= ADOPT_FLOOR - EPS) {
    if (best.score - previous.score <= SWITCH_MARGIN + EPS) {
      return { selectedId: previous.id, reason: 'previous-retained', ranking };
    }
    return { selectedId: best.id, reason: 'switched-stronger-evidence', ranking };
  }

  if (best.score < ADOPT_FLOOR - EPS) {
    return { selectedId: null, reason: 'abstain-below-floor', ranking };
  }
  if (prevId === null) return { selectedId: best.id, reason: 'adopted-best', ranking };
  if (previous) return { selectedId: best.id, reason: 'switched-previous-weak', ranking };
  return { selectedId: best.id, reason: 'switched-previous-refuted', ranking };
}
