/**
 * @fileoverview Phase 22-C：把 21-C 的单轮候选池冻结一次，之后只替换「观测网格」重放。
 *
 * ── 它做什么（薄封装，不重造 21-C）──────────────────────────────────────────
 *  `freezeRoundPool({model, catalog, grid, index})` 在原网格上按 21-C `runRoundSearch` 的口径
 *  **跑一次**两源（19-C 普通池 + 20-D 外形修复池，各 128 上限）拿到原始候选与旧赢家，然后交给
 *  `tools/round-search.mjs` 的 `assembleRoundSearch` 完成物理复验、21-A/21-B 圆板证据、锁/接触/
 *  碰撞/告警复验与选择。本模块**不做任何决策**：没有新门槛、没有新排序、没有按结果补候选，
 *  预算、物理审计、告警与锁定检查全部沿用 `assembleRoundSearch` 的默认实现。
 *
 *  返回 `{ candidates, replay, views, original, dependencies }`：
 *   · `candidates` 是原网格上的完整 21-C 候选（新增件 id 已被 21-C 规范化成 `r21-<行号>-<序号>`，
 *     可直接交给 22-A 规划）；
 *   · `replay(observationGrid)` 只把观测网格换掉，其余输入（同一基线、同一目录、同一两源原始候选、
 *     同一原始旧赢家、同一 21-A/21-B 函数）**原样**再装配一次，同步返回 21-C 原格式，可直接交给 21-D；
 *   · `original` 是原网格上的 21-C 回包本身（`replay(原网格)` 必须与之逐字段一致）；
 *   · `views` 是冻结时的真实机位表（`{photoId, dir}`，`dir` 是 `colorViews[].cam.dir` 原值）。
 *
 * ── 为什么内部要留「未经二次改 id」的输入 ──────────────────────────────────
 *  21-C 装配时把每个候选的新增件 id 改写成 `r21-<行号>-<序号>`。若把**改写后**的行再喂回
 *  `assembleRoundSearch`，新增件 id 会被二次改写，差集核对与 21-D 的回包校验都会漂。所以内部保留
 *  两源**原始**候选（`local-N` 那套）与原始旧赢家，每次重放都从原始输入的防御性副本重新装配；
 *  改写是确定性的，因此复放行与冻结行逐件一致（除非圆板证据真的随新观测变了）。
 *
 * ── 观测网格的硬边界（不满足一律显式失败，不当弃权）────────────────────────
 *  · `colorViews` 必须是数组，每条要有非空 `photoId` 与有限三元、可归一化的 `cam.dir`；
 *  · `photoId` 全局唯一；原有机位**全部保留**且方向不得改写（缺原机位 / 冒名方向都失败）；
 *  · 追加机位不得与任何已有机位同方向（同一相机位置的两张「新照片」不能提供独立证据）；
 *  · 机位总数 ≤ 8（补拍计入总数；21-A 本身也只吃 8 个已标定视角）；
 *  · 观测网格必须仍是**同一模型空间**：`xStuds/yPlates/zStuds` 不变、体素占据逐格不变、
 *    原网格有的方法（`projectVoxelToView` / `get` / `idx` / `inBounds` / `getColor`）不得丢失。
 *    最后这条就是「不许用 JSON 拷贝网格」：拷贝会丢闭包，`Object.create(grid)` 派生才保得住。
 *
 * ── 复放一致性（显式失败，不静默）───────────────────────────────────────────
 *  1. 基线必须原样：`result.baseline === model`，跑完再核一次 `JSON.stringify(model)` 没变；
 *  2. 候选不得漂：行数、`id`/`source`/`kind`/`removedIds`/`addedIds`/`physical` 逐行一致；
 *  3. 普通行、外形增删行、variant 行与旧赢家的**证据、可选性、颜色**一个字节都不许变
 *     （这四类行不随观测配置变化）；圆板行的证据/颜色/可选性本来就要被新观测重算，允许变；
 *  4. 原 21-C 若选中的是旧赢家（普通/外形），复放必须仍选中它；只有圆板胜出者允许被新证据换掉；
 *  5. `stats.errors` 非空、`stats` 口径（attempted/ordinary/repair/valid）漂移、回包缺字段一律失败；
 *  6. 观测网格在复放中被改写（机位表变了）同样失败。
 *
 * ── 测试注入 ────────────────────────────────────────────────────────────────
 *  `scoreRoundEvidence` / `estimateRoundColors` 可选择性注入（默认就是 21-A / 21-B 本体），
 *  只用于测试与离线对照；生产路径不要传。`__test` 只暴露漂移门禁用的纯函数。
 *
 * ── 边界 ────────────────────────────────────────────────────────────────────
 *  同步纯编排：两源与 21-A/21-B 之外零 I/O；不读 out / 真值 / 历史分数；不改任何入参（每次重放都用
 *  原始候选的防御性副本）；不改预算、审计开关、阈值或选择优先级。
 */

import { assembleRoundSearch, ORDINARY_LIMIT, REPAIR_LIMIT, TOTAL_LIMIT } from './round-search.mjs';
import { generateMultilayerCandidates } from './multilayer-solver.mjs';
import { selectMultilayer } from './multilayer-evidence.mjs';
import { runProgressiveRepair } from './progressive-repair.mjs';
import { proposeShapeRepairs } from './repair-shape.mjs';
import { proposeVariantRepairs } from './repair-variants.mjs';
import { scoreShapeRepair } from './repair-evidence.mjs';
import { scoreRoundEvidence as scoreRoundEvidenceDefault } from './round-evidence.mjs';
import { estimateRoundColors as estimateRoundColorsDefault } from './round-colors.mjs';

/** 观测网格的机位总数上限：原有视角 + 补拍一律计入，21-A 也只吃 8 个已标定视角。 */
export const MAX_OBSERVATION_VIEWS = 8;

const ROUND_KIND = 'round';
const BUDGET_CODE = 'ROUND_RETAKE_BUDGET';
/**
 * 「同一方向」的容差：只允许单位向量的重算噪声（约 0.00006°），远小于任何真实换机位。
 * 22-B 的派生网格沿用原标定，但可能重算一遍方向，不能因为浮点末位不同就判成「冒名」。
 */
const DIR_EPS = 1e-4;
/** 观测网格必须保住的网格方法（`Object.create(grid)` 派生保住，JSON 拷贝会丢）。 */
const GRID_METHODS = Object.freeze(['projectVoxelToView', 'get', 'idx', 'inBounds', 'getColor']);
const GRID_DIMS = Object.freeze(['xStuds', 'yPlates', 'zStuds']);

const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isFn = (v) => typeof v === 'function';

function errorOf(message, code = null) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

/** 把来源抛错包成带用途的显式错误；来源自带 code（预算类）原样抛出，不吞不改。 */
function must(label, fn) {
  try {
    return fn();
  } catch (err) {
    if (err?.code) throw err;
    throw errorOf(`${label} 抛错：${err?.message ?? err}`);
  }
}

const dirComponents = (dir) => (Array.isArray(dir) && dir.length >= 3
  ? [Number(dir[0]), Number(dir[1]), Number(dir[2])]
  : null);

function unitDirOf(dir) {
  const xyz = dirComponents(dir);
  if (!xyz || !xyz.every(Number.isFinite)) return null;
  const norm = Math.hypot(xyz[0], xyz[1], xyz[2]);
  if (!(norm > 1e-9)) return null;
  return [xyz[0] / norm, xyz[1] / norm, xyz[2] / norm];
}

const sameDir = (a, b) => Math.abs(a[0] - b[0]) <= DIR_EPS
  && Math.abs(a[1] - b[1]) <= DIR_EPS
  && Math.abs(a[2] - b[2]) <= DIR_EPS;

const rounded = (v) => (Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : v);
const fmtDir = (dir) => `[${dir.map(rounded).join(', ')}]`;
const short = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
};

// ── 机位表：读、校验、比对 ───────────────────────────────────────────────────

/**
 * 严格读出机位表：缺 `colorViews`、缺 `photoId`、缺/坏 `cam.dir`、`photoId` 重复、超过 8 个机位
 * 都是显式失败（不把缺输入当成「没有观测」）。
 * @returns {{byId:Map<string,{photoId:string,dir:number[],unit:number[]}>, order:string[]}}
 */
function viewTableOf(grid, label) {
  if (!isObject(grid)) throw errorOf(`${label} 不是网格对象`);
  if (!Array.isArray(grid.colorViews)) {
    throw errorOf(`${label} 缺少 colorViews 数组（原机位缺失，拒绝把缺输入当成「没有观测」）`);
  }
  const byId = new Map();
  const order = [];
  for (let i = 0; i < grid.colorViews.length; i++) {
    const view = grid.colorViews[i];
    if (!isObject(view)) throw errorOf(`${label} 的 colorViews[${i}] 不是对象（机位缺字段，显式失败）`);
    const photoId = typeof view.photoId === 'string' ? view.photoId.trim() : '';
    if (!photoId) throw errorOf(`${label} 的 colorViews[${i}] 缺少非空 photoId（机位缺字段，显式失败）`);
    if (byId.has(photoId)) throw errorOf(`${label} 的机位 ${photoId} 重复出现（重复 id，显式失败）`);
    const unit = unitDirOf(view.cam?.dir);
    if (!unit) {
      throw errorOf(`${label} 的机位 ${photoId} 缺少有限三元、可归一化的 cam.dir（机位缺字段，显式失败）`);
    }
    byId.set(photoId, { photoId, dir: dirComponents(view.cam.dir), unit });
    order.push(photoId);
  }
  if (!order.length) throw errorOf(`${label} 没有任何机位（原机位缺失，显式失败）`);
  if (order.length > MAX_OBSERVATION_VIEWS) {
    throw errorOf(`${label} 有 ${order.length} 个机位，超过上限 ${MAX_OBSERVATION_VIEWS}`
      + '（补拍计入总数，显式失败）');
  }
  return { byId, order };
}

/**
 * 观测网格的机位必须「原机位全在、方向不变、追加的机位是新的相机位置」。
 * @returns {{byId:Map, order:string[]}} 观测网格自己的机位表
 */
function assertObservationViews(frozen, grid, label) {
  const obs = viewTableOf(grid, label);
  for (const photoId of frozen.order) {
    const before = frozen.byId.get(photoId);
    const now = obs.byId.get(photoId);
    if (!now) {
      throw errorOf(`${label} 缺少原机位 ${photoId}（原视角必须全部保留，不得只把补拍附到别的网格）`);
    }
    if (!sameDir(before.dir, now.dir)) {
      throw errorOf(`${label} 的机位 ${photoId} 方向被改写（原 ${fmtDir(before.dir)} → 现 `
        + `${fmtDir(now.dir)}）：冒名方向，显式失败`);
    }
  }
  // 追加机位必须是新的相机位置：同一方向出现两次，等于一张「新照片」冒用已有机位，
  // 既不能提供独立证据，也会让非共线判定失真。
  for (const photoId of obs.order) {
    if (frozen.byId.has(photoId)) continue;
    const me = obs.byId.get(photoId);
    for (const other of obs.order) {
      if (other === photoId) continue;
      if (sameDir(me.unit, obs.byId.get(other).unit)) {
        throw errorOf(`${label} 的追加机位 ${photoId} 与 ${other} 同方向（${fmtDir(me.unit)}）：`
          + '冒名方向，显式失败');
      }
    }
  }
  return obs;
}

/** 观测网格必须还是同一模型空间：方法（闭包）不丢、尺寸不变、体素占据逐格不变。 */
function assertSameGridSpace(original, observation, label) {
  if (!isObject(observation)) throw errorOf(`${label} 不是网格对象`);
  for (const key of GRID_METHODS) {
    if (typeof original[key] === 'function' && typeof observation[key] !== 'function') {
      throw errorOf(`${label} 丢失 ${key}（疑似把网格 JSON 拷贝/浅克隆了：必须用 Object.create 之类的`
        + '派生保住原对象与投影闭包，禁止 JSON 拷贝网格）');
    }
  }
  for (const key of GRID_DIMS) {
    const before = original[key];
    const after = observation[key];
    if (Number.isFinite(Number(before)) && Number.isFinite(Number(after)) && Number(before) !== Number(after)) {
      throw errorOf(`${label} 的 ${key} 从 ${before} 变成 ${after}（观测网格必须是同一模型空间）`);
    }
  }
  const beforeData = original.data;
  const afterData = observation.data;
  if (beforeData && afterData
    && typeof beforeData.length === 'number' && typeof afterData.length === 'number') {
    if (beforeData.length !== afterData.length) {
      throw errorOf(`${label} 的体素数组长度 ${afterData.length} 与冻结网格 ${beforeData.length} 不同`
        + '（只允许替换观测，不允许改占据）');
    }
    for (let i = 0; i < beforeData.length; i++) {
      if (beforeData[i] !== afterData[i]) {
        throw errorOf(`${label} 的体素占据第 ${i} 格与冻结网格不同（只允许替换观测，不允许改占据）`);
      }
    }
  }
}

// ── 两源原始候选 / 旧赢家（按 runRoundSearch 口径，严格版）─────────────────────

function cloneCandidate(candidate, label) {
  if (!isObject(candidate)) throw errorOf(`${label} 不是对象（依赖回包缺字段，显式失败）`);
  const { id } = candidate;
  if (typeof id !== 'string' || !id) throw errorOf(`${label} 缺少非空 id（依赖回包缺字段，显式失败）`);
  if (typeof candidate.kind !== 'string' || !candidate.kind) {
    throw errorOf(`${label}（${id}）缺少 kind（依赖回包缺字段，显式失败）`);
  }
  const idList = (value, field) => {
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string' && entry)) {
      throw errorOf(`${label}（${id}）的 ${field} 必须是 id 字符串数组（依赖回包缺字段，显式失败）`);
    }
    return [...value];
  };
  const { physical } = candidate;
  if (!isObject(physical) || typeof physical.valid !== 'boolean' || !Array.isArray(physical.reasons)) {
    throw errorOf(`${label}（${id}）的 physical 必须是 {valid:boolean, reasons:[]}（依赖回包缺字段，显式失败）`);
  }
  if (!isObject(candidate.model) || !Array.isArray(candidate.model.parts) || !candidate.model.parts.length) {
    throw errorOf(`${label}（${id}）缺少完整候选模型（依赖回包缺字段，显式失败）`);
  }
  return {
    ...candidate,
    removedIds: idList(candidate.removedIds, 'removedIds'),
    addedIds: idList(candidate.addedIds, 'addedIds'),
    physical: { valid: physical.valid, reasons: [...physical.reasons] },
  };
}

/**
 * 跑一次两源，拿到**原始**候选与旧赢家。与 `runRoundSearch` 同一口径（同函数、同 128/128 预算、
 * 同 `maxSteps: 1`），差别只有一处：来源报错/回包缺字段一律抛错，不降级成空池（本 Phase 要求显式失败）。
 */
function collectSources({
  model, catalog, grid, index,
}) {
  const ordinaryOut = must('普通池 generateMultilayerCandidates', () => generateMultilayerCandidates({
    model, catalog, grid, index, limit: ORDINARY_LIMIT,
  }));
  if (!isObject(ordinaryOut) || !Array.isArray(ordinaryOut.candidates)) {
    throw errorOf('generateMultilayerCandidates 回包缺少 candidates 数组（依赖回包缺字段，显式失败）');
  }
  if (ordinaryOut.candidates.length > ORDINARY_LIMIT) {
    throw errorOf(`普通池真实行数 ${ordinaryOut.candidates.length} 超过固定上限 ${ORDINARY_LIMIT}`
      + '（不补借、不截断、不重报）', BUDGET_CODE);
  }
  const ordinaryCandidates = ordinaryOut.candidates.map((candidate, i) => cloneCandidate(
    candidate, `普通池候选 #${i + 1}`,
  ));

  const selection = must('普通池 selectMultilayer', () => selectMultilayer({
    model, catalog, grid, candidates: ordinaryCandidates,
  }));
  if (!isObject(selection) || !Array.isArray(selection.rows)) {
    throw errorOf('selectMultilayer 回包缺少 rows 数组（依赖回包缺字段，显式失败）');
  }
  selection.rows.forEach((entry, i) => {
    if (!isObject(entry) || typeof entry.id !== 'string' || !entry.id) {
      throw errorOf(`selectMultilayer 回包 rows[${i}] 缺字段（必须含非空 id，显式失败）`);
    }
  });
  const declaredOrdinary = selection.selectedId;
  if (declaredOrdinary !== null && declaredOrdinary !== undefined
    && (typeof declaredOrdinary !== 'string' || !declaredOrdinary)) {
    throw errorOf(`selectMultilayer 的 selectedId 必须是非空字符串或 null（收到 ${short(declaredOrdinary)}）`);
  }
  const ordinarySelectedId = typeof declaredOrdinary === 'string' ? declaredOrdinary : null;

  const repairOut = must('修复池 runProgressiveRepair', () => runProgressiveRepair({
    model,
    catalog,
    grid,
    index,
    proposeShapeRepairs,
    proposeVariantRepairs,
    scoreShapeRepair,
    limit: REPAIR_LIMIT,
    maxSteps: 1,
  }));
  if (!isObject(repairOut) || !Array.isArray(repairOut.rounds)) {
    throw errorOf('runProgressiveRepair 回包缺少 rounds 数组（依赖回包缺字段，显式失败）');
  }
  const repairErrors = Array.isArray(repairOut.stats?.errors) ? repairOut.stats.errors : [];
  if (repairErrors.length) {
    throw errorOf(`修复池自报 ${repairErrors.length} 条错误（stats.errors 非空，显式失败）：`
      + repairErrors.map(String).join('；'));
  }
  if (repairOut.stats?.baselineUsable === false) {
    throw errorOf('修复池判定基线不可用（stats.baselineUsable=false，显式失败）');
  }
  const firstRound = repairOut.rounds.find((round) => isObject(round)) ?? null;
  if (firstRound && !Array.isArray(firstRound.candidates)) {
    throw errorOf('runProgressiveRepair 首轮缺少 candidates 数组（依赖回包缺字段，显式失败）');
  }
  const repairCandidates = (Array.isArray(firstRound?.candidates) ? firstRound.candidates : [])
    .map((candidate, i) => cloneCandidate(candidate, `修复池候选 #${i + 1}`));
  if (repairCandidates.length > REPAIR_LIMIT) {
    throw errorOf(`修复池真实行数 ${repairCandidates.length} 超过固定上限 ${REPAIR_LIMIT}`
      + '（不补借、不截断、不重报）', BUDGET_CODE);
  }
  const declaredRepair = firstRound?.selectedId;
  if (declaredRepair !== null && declaredRepair !== undefined
    && (typeof declaredRepair !== 'string' || !declaredRepair)) {
    throw errorOf(`runProgressiveRepair 首轮 selectedId 必须是非空字符串或 null（收到 ${short(declaredRepair)}）`);
  }
  if (ordinaryCandidates.length + repairCandidates.length > TOTAL_LIMIT) {
    throw errorOf(`两源总尝试 ${ordinaryCandidates.length + repairCandidates.length} 超过硬上限 ${TOTAL_LIMIT}`
      + '（不截断、不重报）', BUDGET_CODE);
  }
  return {
    ordinaryCandidates,
    ordinarySelectedId,
    ordinaryRows: selection.rows.map((row) => ({ ...row })),
    repairCandidates,
    repairSelectedId: typeof declaredRepair === 'string' ? declaredRepair : null,
  };
}

// ── 行签名与漂移门禁 ─────────────────────────────────────────────────────────

/** 一行的**只读签名**：只有原始值与小数组副本，用来逐行比对冻结/复放。 */
function rowSignature(row) {
  return {
    id: row.id,
    source: row.source,
    kind: row.kind,
    removedIds: [...row.removedIds],
    addedIds: [...row.addedIds],
    physicalValid: row.physical.valid,
    physicalReasons: [...row.physical.reasons],
    eligible: row.eligible,
    evidence: {
      supported: row.evidence.supported,
      score: row.evidence.score,
      reason: row.evidence.reason,
      ids: [...row.evidence.evidence],
      hasViews: Object.hasOwn(row.evidence, 'views'),
    },
    colors: row.colors === null || row.colors === undefined
      ? null
      : row.colors.parts.map((entry) => ({
        id: entry.id,
        color: entry.color,
        confidence: entry.confidence,
        supported: entry.supported,
      })),
    hasColoredModel: row.coloredModel !== null && row.coloredModel !== undefined,
  };
}

/** 只留「候选是什么」的部分：同一候选在复放里必须一模一样（证据允许变）。 */
const structuralOf = (sig) => ({
  id: sig.id,
  source: sig.source,
  kind: sig.kind,
  removedIds: sig.removedIds,
  addedIds: sig.addedIds,
  physicalValid: sig.physicalValid,
  physicalReasons: sig.physicalReasons,
});

/**
 * 逐行比候选与证据：结构漂移一律失败；非圆板行（普通 / 外形增删 / variant 与旧赢家）的证据、
 * 可选性与颜色也不许随观测漂——它们按契约不随配置变化。
 */
function assertNoDrift(expected, actualRows) {
  if (!Array.isArray(actualRows)) throw errorOf('复放回包缺少 candidates 数组（依赖回包缺字段，显式失败）');
  if (actualRows.length !== expected.length) {
    throw errorOf(`候选数量漂移：冻结 ${expected.length} 行，复放 ${actualRows.length} 行（不补候选、不丢行）`);
  }
  for (let i = 0; i < expected.length; i++) {
    const want = expected[i];
    const got = rowSignature(actualRows[i]);
    if (JSON.stringify(structuralOf(want)) !== JSON.stringify(structuralOf(got))) {
      throw errorOf(`候选漂移（第 ${i + 1} 行 ${want.id}）：冻结 ${short(structuralOf(want))}，`
        + `复放 ${short(structuralOf(got))}`);
    }
    if (want.kind === ROUND_KIND) continue; // 圆板证据本来就要被新观测重算
    if (JSON.stringify(want) !== JSON.stringify(got)) {
      throw errorOf(`非圆板行/旧赢家漂移（第 ${i + 1} 行 ${want.id}，${want.source}/${want.kind}）：`
        + `观测不得改变它们的证据、可选性或颜色；冻结 ${short(want)}，复放 ${short(got)}`);
    }
  }
}

/** 原 21-C 若选中的是旧赢家，复放必须仍选中它（只有圆板胜出者允许被新证据换掉）。 */
function assertSelectionStable(expected, result) {
  if (expected.selectedIsRound !== false) return;
  if (result.selectedId !== expected.selectedId) {
    throw errorOf(`旧赢家漂移：原 21-C 选中 ${expected.selectedId}（${expected.selectedKind}），`
      + `复放变成 ${short(result.selectedId)}（普通/外形旧赢家不得被观测配置换掉）`);
  }
  if (expected.selectedJson !== null && JSON.stringify(result.selected) !== expected.selectedJson) {
    throw errorOf(`旧赢家模型漂移：原 21-C 选中的 ${expected.selectedId} 在复放里模型不同`);
  }
}

/** 冻结一次装配结果 → 期望快照（只用原始值，调用方后续改动冻结行也影响不到它）。 */
function expectationOf(original) {
  const rows = original.candidates.map(rowSignature);
  const chosen = original.selectedId === null
    ? null
    : rows.find((row) => row.id === original.selectedId) ?? null;
  return {
    rows,
    selectedId: original.selectedId,
    selectedKind: chosen ? chosen.kind : null,
    selectedIsRound: chosen ? chosen.kind === ROUND_KIND : null,
    selectedJson: original.selectedId !== null && chosen && chosen.kind !== ROUND_KIND
      ? JSON.stringify(original.selected)
      : null,
    counts: {
      attempted: original.stats.attempted,
      valid: original.stats.valid,
      ordinary: original.stats.ordinary,
      repair: original.stats.repair,
    },
  };
}

// ── 主入口 ───────────────────────────────────────────────────────────────────

/**
 * 在原网格上冻结一次 21-C 候选池，返回候选与「只换观测网格」的同步重放函数。
 *
 * @param {object} input
 * @param {object} input.model     基线完整模型（不会被改动）
 * @param {object} input.catalog   合并目录 `{ parts, colors }`
 * @param {object} input.grid      原诊断网格（含 `colorViews`，可能含不可枚举投影闭包）
 * @param {object} input.index     `buildMultilayerIndex(catalog)` 的结果
 * @param {Function} [input.scoreRoundEvidence]    测试注入用；默认 21-A 本体
 * @param {Function} [input.estimateRoundColors]   测试注入用；默认 21-B 本体
 * @returns {{candidates:Array, replay:Function, views:Array<{photoId:string,dir:number[]}>,
 *   original:object, dependencies:{scoreRoundEvidence:Function, estimateRoundColors:Function}}}
 */
export function freezeRoundPool({
  model,
  catalog,
  grid,
  index,
  scoreRoundEvidence = scoreRoundEvidenceDefault,
  estimateRoundColors = estimateRoundColorsDefault,
} = {}) {
  if (!isObject(model) || !Array.isArray(model.parts) || !model.parts.length) {
    throw errorOf('round-retake-search: 缺少有效基线模型（{parts:[]}）');
  }
  if (!isObject(catalog) || !isObject(catalog.parts)) {
    throw errorOf('round-retake-search: 缺少合并目录 {parts}');
  }
  if (!isObject(grid)) throw errorOf('round-retake-search: 缺少诊断网格');
  if (!isObject(index) || !Array.isArray(index.variants) || !isFn(index.at)) {
    throw errorOf('round-retake-search: index 必须是 buildMultilayerIndex(catalog) 的结果（含 variants 与 at）');
  }
  if (!isFn(scoreRoundEvidence) || !isFn(estimateRoundColors)) {
    throw errorOf('round-retake-search: 必须注入 scoreRoundEvidence 与 estimateRoundColors'
      + '（生产默认用 21-A/21-B 本体）');
  }

  const frozenViews = viewTableOf(grid, '原网格');
  const sources = collectSources({
    model, catalog, grid, index,
  });

  // 防御性副本：每次装配都从原始输入重新克隆，谁也别想通过改写上次的入参影响下一次重放。
  const materialize = () => ({
    ordinaryCandidates: sources.ordinaryCandidates.map((candidate, i) => cloneCandidate(
      candidate, `普通池候选 #${i + 1}`,
    )),
    ordinarySelection: {
      selectedId: sources.ordinarySelectedId,
      rows: sources.ordinaryRows.map((row) => ({ ...row })),
    },
    repairCandidates: sources.repairCandidates.map((candidate, i) => cloneCandidate(
      candidate, `修复池候选 #${i + 1}`,
    )),
    repairSelectedId: sources.repairSelectedId,
  });

  const assembleOn = (observationGrid) => {
    const material = materialize();
    return assembleRoundSearch({
      model,
      catalog,
      grid: observationGrid,
      scoreRoundEvidence,
      estimateRoundColors,
      sourceErrors: [],
      ...material,
    });
  };

  const modelSnapshot = JSON.stringify(model);
  const original = assembleOn(grid);
  if (!isObject(original) || !isObject(original.stats) || !Array.isArray(original.stats.errors)
    || !Array.isArray(original.candidates)) {
    throw errorOf('assembleRoundSearch 回包缺少 candidates/stats.errors（依赖回包缺字段，显式失败）');
  }
  if (original.stats.errors.length) {
    throw errorOf(`原网格装配记录到 ${original.stats.errors.length} 条回包/依赖错误`
      + `（stats.errors 非空，显式失败）：${original.stats.errors.map(String).join('；')}`);
  }
  if (original.baseline !== model) {
    throw errorOf('assembleRoundSearch 没有原样回传冻结基线（基线必须是同一对象）');
  }
  const expected = expectationOf(original);

  /**
   * 只替换观测网格重放一次：同一基线、同一目录、同一两源原始候选、同一旧赢家、同一 21-A/21-B。
   * @param {object} observationGrid 观测网格（原机位全在，可换更高分辨率同机位，可追加新机位）
   * @returns {object} 21-C 原格式回包 `{baseline, selected, selectedId, candidates, stats}`
   */
  function replay(observationGrid) {
    if (!isObject(observationGrid)) throw errorOf('replay: 观测网格必须是对象');
    assertSameGridSpace(grid, observationGrid, '观测网格');
    const obsViews = assertObservationViews(frozenViews, observationGrid, '观测网格');

    const result = assembleOn(observationGrid);

    if (!isObject(result) || !isObject(result.stats) || !Array.isArray(result.stats.errors)) {
      throw errorOf('replay: 回包缺少 stats.errors（依赖回包缺字段，显式失败）');
    }
    if (result.baseline !== model) {
      throw errorOf('replay: 回包没有原样引用冻结基线（不得替换基线）');
    }
    if (result.stats.errors.length) {
      throw errorOf(`replay 记录到 ${result.stats.errors.length} 条回包/依赖错误`
        + `（stats.errors 非空，显式失败）：${result.stats.errors.map(String).join('；')}`);
    }
    const counts = {
      attempted: result.stats.attempted,
      valid: result.stats.valid,
      ordinary: result.stats.ordinary,
      repair: result.stats.repair,
    };
    if (JSON.stringify(counts) !== JSON.stringify(expected.counts)) {
      throw errorOf(`预算/口径漂移：冻结 ${JSON.stringify(expected.counts)}，` +
        `复放 ${JSON.stringify(counts)}（两源各 128、不补借、不截断）`);
    }
    assertNoDrift(expected.rows, result.candidates);
    assertSelectionStable(expected, result);

    if (JSON.stringify(model) !== modelSnapshot) {
      throw errorOf('输入被改写：冻结基线模型在复放里发生了变化（模型必须原样不变）');
    }
    // 观测网格本身也不得被装配过程改写（机位表要一模一样）。
    const after = viewTableOf(observationGrid, '观测网格');
    const beforeSignature = obsViews.order.map((photoId) => `${photoId}|${fmtDir(obsViews.byId.get(photoId).dir)}`);
    const afterSignature = after.order.map((photoId) => `${photoId}|${fmtDir(after.byId.get(photoId).dir)}`);
    if (JSON.stringify(beforeSignature) !== JSON.stringify(afterSignature)) {
      throw errorOf('观测网格被改写：复放前后机位表不同（只允许读，不允许改观测网格）');
    }
    return result;
  }

  return {
    candidates: original.candidates,
    replay,
    views: frozenViews.order.map((photoId) => ({
      photoId,
      dir: frozenViews.byId.get(photoId).dir.slice(),
    })),
    original,
    dependencies: { scoreRoundEvidence, estimateRoundColors },
  };
}

/** 仅测试用：漂移门禁与机位校验的纯函数（不影响生产路径）。 */
export const __test = Object.freeze({
  rowSignature,
  structuralOf,
  assertNoDrift,
  assertSelectionStable,
  viewTableOf,
  assertObservationViews,
  assertSameGridSpace,
});

export default freezeRoundPool;
