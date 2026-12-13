/**
 * @fileoverview Phase 20-D：多步增量局部修复与物理复验（编排层，不含任何模型/真值）。
 *
 * 本模块**只做编排与验收**，三件事全部由上层注入，且注入方都看不到参考真值：
 *   1. `proposeShapeRepairs({model, catalog, grid, index, limit})` —— 20-A 的外形增删提案；
 *   2. `proposeVariantRepairs({model, catalog, grid, index, limit})` —— 20-C 的特殊件检索提案；
 *   3. `scoreShapeRepair({model, candidate, catalog, grid})` —— 20-B 的照片证据判定。
 *
 * 每个提案只描述「相对同一份输入拆哪些件、补哪些件」：`{kind, removedIds, addedParts}`，
 * 纯增 / 纯删允许空一侧。本模块负责把它变成**独立、完整、已复验**的候选模型。
 *
 * ## 多步循环
 *
 * 每轮以当前**已验证**模型 `selected` 为基线，向两个提案源各要一批提案，逐条构造成完整候选并
 * 做物理复验，再交给照片证据打分；每轮最多采纳一处（分数最高者，同分取先出现者）。采纳后以
 * 新模型进入下一轮；任一轮**没有任何可采纳候选就立即停止**，`selected` 保持上一轮已验证结果。
 * 提案源拿到的是当轮基线（旧 grid 只作照片证据），因此第二轮自然在**新模型**上重生成候选。
 *
 * ## 预算（默认三步 160/64/32，总上限 256）
 *
 * 「一次尝试」= 一个真正被构造并跑完物理复验的候选；物理不合法同样计一次，因为复验已经花掉
 * 了预算。硬上限 `limit`（默认 256、最多 256）同时是总尝试上限；每轮预算按权重 `[5,2,1]`
 * （三步）或几何递减（其它步数）分配，并保证每步至少 2、两源各拿到非零额度。
 *
 * 若某轮一个候选都没采纳而总预算还有剩余，允许**继续扩大同一基线的候选池并重新决策**：
 * 保持基线不变、只把两源的 `limit` 放大，重新要一批提案；已经尝试过的提案按确定性签名
 * 跳过（绝不重复计数），新提案照常占用预算。扩大轮数有界（每步最多 3 波），预算耗尽或没有
 * 新提案即停。停止时仍未采纳的，`stats.disclosure` 逐条披露「只用了首步额度 / 剩余多少
 * 没用」这类事实，`stats` 里的尝试数一律是**实际发生**的尝试数。
 *
 * ## 物理复验口径（全部复用既有机制，不重造）
 *
 * · 锁定与保留件：`protectedIds`（用户锁、侧装、组件、活动件、引用件…）一律只作障碍，命中即拒。
 *   已采纳的新件、以及和它们有真实扣合的邻件，在后续轮次加入锁定集，防止反复拆回、来回振荡。
 *   未改动的保留件逐字复制（浅拷贝 + `at` 副本），内容不改。
 * · 网格与碰撞：新件必须整颗落在声明网格内；用 `partBoxes`（含多盒分解）与 `boxesCollide` 做
 *   真实多盒碰撞，先比新件↔保留件，再比新件↔新件。
 * · 接触守恒：**等体积替换**（拆掉的实体体积 == 补回的实体体积）必须保持对外接触集合不变
 *   （`contacts` 逐键包含）；**纯增 / 纯删 / 体积不同的扩缩**允许接触增删，但每颗新件都必须
 *   通过真实连接器扣合（`partConnectors` + `connectorPairMatches`，经 `contacts`）连到保留模型
 *   或经其它新件连到保留模型 —— 不把「接触集合变了」当成拒绝理由。
 * · 结构：`validate(candidate, catalog, {seamAudit:true, motionAudit:true})` 必须零错误、
 *   `connectedComponents === 1`、六个结构审计码全 0，且告警按 `warningKeys` 计的多重集不得比
 *   基线多出任何键（`noNewWarnings`，拆合出的新件回映射到它替换的原件）。
 *   基线本身不可用（`usable` 不通过：有错误、断连、结构审计告警）时一件都不改。
 * · 装配循环护栏：以「件号 + 颜色 + 落位 + 朝向 + 转角 + SNOT」的稳定几何签名记录入参基线与
 *   每个已采纳状态；结果几何与其中任一完全相同即判 `geometry-revert` 并拒绝。它专门挡住
 *   「这一轮删掉、下一轮原地加回」的来回振荡，与物理判定相互独立（拒绝码单独列出）。
 *
 * ## 照片证据门槛（与 20-B `repair-evidence.mjs` 的真实接口对齐）
 *
 * 20-B 的 `scoreShapeRepair` 返回的 `evidence` 就是**确实支持该候选的 `photoId` 数组**
 * （`supporting.map((r) => r.photoId)`）。本模块按同一口径收票，逐条卡死：
 *
 *   1. **只认精确 photoId**：证据项必须与 `grid.colorViews[].photoId` **完全相同**（逐字符相等）
 *      才计一票。不做 trim、不做子串、不看嵌入文本 —— `"wall_1 "`、`"xwall_1"`、
 *      `"photoId=wall_1"`、`"wall_1 (dir=…)"` 一律不计票，避免 `wall_1` 的票被记到 `wall_10` 头上。
 *   2. **方向只取真实 `cam.dir`**：绝不接受调用方自造方向（`dir=dx,dy,dz` 之类）。视角没有
 *      可归一化的 `cam.dir` 就整条不计票，杜绝用伪造视线绕过非共线门槛。
 *   3. **同一 photoId 重复出现不重复计票**；至少要有 **2 条不同 photoId**，
 *      且其中至少一对归一化 **|cos| ≤ 0.9（非共线）**，阈值与 20-B / structure-evidence 一致。
 *   4. 此外仍要求 `supported === true` 且分数在 (0, 1] 内；打分器抛错、证据为空、视角不足、
 *      全部共线、只有单视角，一律保守不采纳，绝不把评分失败冒充成照片支持。
 *
 * **同包络替身恒不自动采纳**：`variant` / `round` 不改变可辨外形，照片上无法区分它与原件，
 * 因此即使打分器声称 `supported === true`、证据里也有两条真实非共线机位，候选仍**保留在候选池**
 * （`physical.valid` 可以是 true）、`evidence.supported` 置 false 并给出
 * `indistinguishable-kind：… 不自动采纳（候选保留待人工确认）` 的明确不可辨识原因。
 *
 * ## 边界（诚实声明）
 *
 * · 纯同步、零 I/O、不联网、不读任何 out 结果 / 参考模型 / 分数；不修改任何入参。
 * · 本模块不判断「照片里到底有没有这条缝」——那是注入的 `scoreShapeRepair` 的事；它也不自己
 *   发明提案（20-A / 20-C 的事）。它只保证返回的模型**都跑过完整物理复验**。
 * · 新件 id 由 `localIds` 分配（`local-N`，跳过模型已占用的号）；同一轮内跨候选用同一计数器，
 *   因此编号稳定、不撞号，但不承诺在候选之间复用同一号。
 * · 每轮最多采纳一处；不做跨轮联合优化，也不回滚已采纳的轮次（要回滚请用上一轮基线重跑）。
 *
 * ## 返回结构
 *
 * · `baseline`：入参模型本身（原样，未复制、未改动）；
 * · `selected`：最终采纳的**已验证**模型；一件都没采纳时就是 `baseline` 本身；
 * · `rounds[i]`：`{baseline, selected, selectedId, candidates}`；`candidates[j]` 为
 *   `{id, kind, model, removedIds, addedIds, physical:{valid, reasons}, evidence:{supported, score, reason, evidence}}`。
 *   物理不合格者也保留在表里：`physical.reasons` 是拒绝码，`evidence.reason` 为 `physics-invalid-not-scored`。
 *   这份结构可直接当 `tools/local-part-truth.mjs` 的 `replay`（`baseline` + `candidates`）。
 * · `stats`：`attempted / valid / invalid / accepted / acceptedIds / rejected（按原因计数）/ proposals /
 *   proposalsRejected / skippedDuplicate / widenings / stepBudgets / stepUsage / remainingBudget /
 *   disclosure / errors / limitations`。`attempted` 恒等于「真正跑完物理复验的候选数」，也是唯一消耗预算的动作。
 */

import { boxesCollide, partBoxes } from '../src/core/collision/boxes.js';
import { partConnectors } from '../src/core/connectors/matching.js';
import { validate } from '../src/core/core.js';
import { ROTS } from '../src/core/geom/transforms.js';
import { STRUCTURAL_CODES } from '../src/core/optimize/evaluate.js';
import {
  contacts, localIds, noNewWarnings, protectedIds, usable, warningKeys,
} from '../src/core/convert/choices/local-search.js';

const AUDIT = Object.freeze({ seamAudit: true, motionAudit: true });
const MAX_LIMIT = 256;
const MAX_STEPS_HARD = 6;
const DEFAULT_MAX_STEPS = 3;
const DEFAULT_LIMIT = 256;
/** 三步的推荐配额（与题面 160/64/32 一致：权重 5:2:1）。 */
const STEP_WEIGHTS = Object.freeze([5, 2, 1]);
const MAX_WAVES = 3;
/** 两条视线 |cos| 超过它即视为共线（与 structure-evidence / multilayer-evidence 同口径）。 */
const NONCOLLINEAR_COS = 0.9;
const MIN_VIEWS = 2;
const KINDS = new Set(['grow', 'trim', 'add', 'remove', 'variant', 'round']);
const STRUCTURAL = new Set(STRUCTURAL_CODES);
const VOLUME_EPS = 1e-9;
const GRID_EPS = 1e-6;

const loInt = (v) => Math.ceil(v - GRID_EPS) + 0;
const hiInt = (v) => Math.floor(v + GRID_EPS) + 0;
const unit = (v) => {
  if (!Array.isArray(v) || v.length !== 3 || !v.every((n) => typeof n === 'number' && Number.isFinite(n))) return null;
  const len = Math.hypot(v[0], v[1], v[2]);
  return len > 1e-9 ? [v[0] / len, v[1] / len, v[2] / len] : null;
};
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// ───────────────────────────── 入参校验 ─────────────────────────────

function validModel(model, catalog) {
  return Array.isArray(model?.parts) && model.parts.length > 0
    && model.parts.every((p) => p && typeof p.id === 'string' && p.id.trim().length > 0
      && typeof p.part === 'string' && Object.hasOwn(catalog.parts, p.part) && catalog.parts[p.part]
      && Array.isArray(p.at) && p.at.length === 3 && p.at.every(Number.isFinite));
}

function validGrid(grid) {
  if (!grid?.data || typeof grid.get !== 'function' || typeof grid.idx !== 'function'
    || typeof grid.inBounds !== 'function') return false;
  if (!['xStuds', 'yPlates', 'zStuds'].every((k) => Number.isSafeInteger(grid[k]) && grid[k] > 0)) return false;
  return grid.data.length === grid.xStuds * grid.yPlates * grid.zStuds;
}

function validIndex(index) {
  return Boolean(index) && typeof index === 'object' && Array.isArray(index.variants) && typeof index.at === 'function';
}

function validLimit(limit) {
  return typeof limit === 'number' && Number.isFinite(limit) && limit >= 0;
}

function validMaxSteps(maxSteps) {
  return Number.isSafeInteger(maxSteps) && maxSteps >= 1;
}

// ───────────────────────────── 提案归一化 ─────────────────────────────

const addedKey = (a) => JSON.stringify([a.part, a.color, a.at[0], a.at[1], a.at[2], a.rot, a.step ?? null]);

/** 提案签名：与顺序无关，用于「同一基线上的同一提案只算一次」。 */
function proposalSignature(p) {
  return JSON.stringify([p.kind, [...p.removedIds].sort(), p.addedParts.map(addedKey).sort()]);
}

/**
 * 提案 → 规范化形态。结构不成立（kind 未知、两侧全空、件号不在目录、坐标非法）直接丢，
 * 不进候选表：那连「候选模型」都构造不出来，谈不上物理不合格。
 */
function normalizeProposal(raw, catalog) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'proposal-shape' };
  if (typeof raw.kind !== 'string' || !KINDS.has(raw.kind)) return { error: 'proposal-kind' };
  const removedIds = raw.removedIds === undefined ? [] : raw.removedIds;
  if (!Array.isArray(removedIds) || removedIds.some((id) => typeof id !== 'string' || !id)) {
    return { error: 'proposal-removed' };
  }
  const rawAdded = raw.addedParts === undefined ? [] : raw.addedParts;
  if (!Array.isArray(rawAdded)) return { error: 'proposal-added' };
  const addedParts = [];
  for (const a of rawAdded) {
    if (!a || typeof a !== 'object') return { error: 'proposal-added-part' };
    if (typeof a.part !== 'string' || !Object.hasOwn(catalog.parts, a.part) || !catalog.parts[a.part]) {
      return { error: 'proposal-part' };
    }
    if (!Number.isSafeInteger(a.color)) return { error: 'proposal-color' };
    if (!Array.isArray(a.at) || a.at.length !== 3 || !a.at.every(Number.isSafeInteger)) return { error: 'proposal-at' };
    const rot = a.rot ?? 0;
    if (!ROTS.includes(rot)) return { error: 'proposal-rot' };
    const step = a.step ?? null;
    if (step !== null && !(Number.isSafeInteger(step) && step >= 1)) return { error: 'proposal-step' };
    // id 一律由本模块分配（提案源不写 id），status 只接受 'inferred'。
    if (a.status !== undefined && a.status !== 'inferred') return { error: 'proposal-status' };
    addedParts.push({ part: a.part, color: a.color, at: [...a.at], rot, step, status: 'inferred' });
  }
  const removed = [...new Set(removedIds)];
  if (!removed.length && !addedParts.length) return { error: 'proposal-empty' };
  return { proposal: { kind: raw.kind, removedIds: removed, addedParts } };
}

// ─────────────────────────── 几何 / 物理复验 ───────────────────────────

/** 实体体积：所有实体盒体积之和（多盒件按盒累加）。 */
function solidVolume(parts, catalog) {
  let total = 0;
  for (const p of parts) {
    for (const b of partBoxes(p, catalog.parts[p.part])) total += (b.x1 - b.x0) * (b.y1 - b.y0) * (b.z1 - b.z0);
  }
  return total;
}

function insideGrid(p, catalog, grid) {
  for (const b of partBoxes(p, catalog.parts[p.part])) {
    if (loInt(b.x0) < 0 || loInt(b.y0) < 0 || loInt(b.z0) < 0) return false;
    if (hiInt(b.x1) > grid.xStuds || hiInt(b.y1) > grid.yPlates || hiInt(b.z1) > grid.zStuds) return false;
  }
  return true;
}

const around = (p, catalog) => ({ id: p.id, ...partConnectors(p, catalog.parts[p.part]) });

/** 两颗件之间是否有真实扣合（凸点/反凸点/轴的真实配对，站不住外部接口就不算）。 */
function glued(a, b, catalog) {
  return contacts([a], [around(b, catalog)], catalog).size > 0;
}

/** 每颗新件都必须经真实扣合连到保留模型（可直接扣上，或经其它新件连过去）。 */
function allInterlocked(added, outsideGeom, catalog) {
  const n = added.length;
  const parent = added.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (i, j) => { const a = find(i), b = find(j); if (a !== b) parent[a] = b; };
  const rooted = added.map((p) => contacts([p], outsideGeom, catalog).size > 0);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) if (glued(added[i], added[j], catalog)) union(i, j);
  }
  const rootedRoots = new Set();
  for (let i = 0; i < n; i++) if (rooted[i]) rootedRoots.add(find(i));
  return added.every((_, i) => rootedRoots.has(find(i)));
}

/** 拆合出的新件回映射到它替换的原件（3D 体素重叠最多者，平手取输入顺序）：只用于告警归属。 */
function replacementMap(added, removed, catalog) {
  const order = new Map(removed.map((p, i) => [p.id, i]));
  const back = new Map();
  const removedBoxes = removed.map((p) => ({ p, boxes: partBoxes(p, catalog.parts[p.part]) }));
  for (const p of added) {
    const boxes = partBoxes(p, catalog.parts[p.part]);
    let best = null, bestCount = 0;
    for (const { p: old, boxes: oldBoxes } of removedBoxes) {
      let count = 0;
      for (const a of boxes) for (const b of oldBoxes) {
        const dx = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
        const dy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
        const dz = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
        if (dx > GRID_EPS && dy > GRID_EPS && dz > GRID_EPS) count += dx * dy * dz;
      }
      if (count > bestCount || (count === bestCount && best !== null && order.get(old.id) < order.get(best.id))) {
        best = old;
        bestCount = count;
      }
    }
    if (best) back.set(p.id, best.id);
  }
  return back;
}

/**
 * 未给 step 时的保守推法：
 *   · 与某个被拆件实体重叠 → 取那些原件的最小步（替换不改变装配先后）；
 *   · 否则贴在某件上方 → 取它下方支撑件的最大步 + 1；
 *   · 其余从 1 起。
 */
function deriveStep(boxes, neighbours, removedSet, catalog) {
  let replaced = null, below = 0;
  for (const p of neighbours) {
    if (!Number.isSafeInteger(p.step) || p.step < 1) continue;
    for (const b of partBoxes(p, catalog.parts[p.part])) {
      for (const a of boxes) {
        const dx = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
        const dz = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
        if (dx <= GRID_EPS || dz <= GRID_EPS) continue;
        const dy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
        if (dy > GRID_EPS) {
          if (removedSet.has(p.id)) replaced = replaced === null ? p.step : Math.min(replaced, p.step);
        } else if (b.y1 <= a.y0 + GRID_EPS && p.step > below) {
          below = p.step;
        }
      }
    }
  }
  if (replaced !== null) return replaced;
  return below > 0 ? below + 1 : 1;
}

/**
 * 与 id / 步序无关的稳定装配几何签名：件号 + 颜色 + 落位 + 朝向 + 转角 + SNOT 偏移（顺序无关）。
 * 用于阻止「这一轮删掉、下一轮原地加回」这类在**已采纳状态**之间来回振荡的改动。
 */
function geometrySignature(parts) {
  return parts
    .map((p) => JSON.stringify([p.part, p.color, p.at[0], p.at[1], p.at[2], p.rot ?? 0, p.up ?? '+y', p.snot ?? 0]))
    .sort()
    .join(';');
}

/**
 * 把一条规范化提案构造成完整候选模型并跑完物理复验。
 * @returns {{model:object, removedIds:string[], addedIds:string[], physical:{valid:boolean, reasons:string[]}}|null}
 *   `null` 表示提案引用了不存在的件（旧基线残留），无从构造。
 */
function buildCandidate({ proposal, round, catalog, grid, locked, ids, counter, acceptedStates }) {
  const { model: baseline, report: baselineReport } = round;
  const byId = new Map(baseline.parts.map((p) => [p.id, p]));
  const reasons = new Set();

  const removed = [];
  for (const id of proposal.removedIds) {
    const p = byId.get(id);
    if (!p) return null;
    removed.push(p);
  }
  // 锁定口径整份复用 protectedIds（用户锁、侧装、组件、活动件、引用件与未知实例字段）。
  if (proposal.removedIds.some((id) => locked.has(id))) reasons.add('protected');

  const removedSet = new Set(proposal.removedIds);
  const rest = baseline.parts.filter((p) => !removedSet.has(p.id));
  const firstRemoved = baseline.parts.findIndex((p) => removedSet.has(p.id));
  const insertAt = firstRemoved < 0 ? rest.length
    : baseline.parts.slice(0, firstRemoved).filter((p) => !removedSet.has(p.id)).length;

  // 新件登记：id 由 localIds 分配（跳过已占号），step 缺省按重叠邻件推断。
  const specs = proposal.addedParts.map((a) => {
    const boxes = partBoxes(a, catalog.parts[a.part]);
    const step = a.step ?? deriveStep(boxes, baseline.parts, removedSet, catalog);
    return { part: a.part, color: a.color, at: [...a.at], rot: a.rot, step, status: 'inferred' };
  });
  const seenIds = new Set(ids);
  const added = localIds(specs, seenIds, counter);
  for (const p of added) seenIds.add(p.id);

  // 未改动的保留件逐字复制（顶层对象与 at 都是副本），候选之间、候选与输入之间不共享可变结构。
  const copied = rest.map((p) => ({ ...p, at: [...p.at] }));
  const parts = [...copied.slice(0, insertAt), ...added, ...copied.slice(insertAt)];
  const model = { ...baseline, parts };

  const outsideGeom = copied.map((p) => around(p, catalog));

  // 1) 网格边界
  for (const p of added) if (!insideGrid(p, catalog, grid)) reasons.add('grid-out-of-bounds');
  // 2) 真实多盒碰撞：新件↔保留件、新件↔新件
  for (let i = 0; i < added.length; i++) {
    const boxes = partBoxes(added[i], catalog.parts[added[i].part]);
    if (copied.some((q) => boxesCollide(boxes, partBoxes(q, catalog.parts[q.part])))) reasons.add('overlap');
    for (let j = i + 1; j < added.length; j++) {
      if (boxesCollide(boxes, partBoxes(added[j], catalog.parts[added[j].part]))) reasons.add('overlap');
    }
  }
  // 3) 接触：等体积替换必须保持对外接触；纯增删/变体积只要求真实扣合。
  if (removed.length && added.length) {
    const equalVolume = Math.abs(solidVolume(removed, catalog) - solidVolume(added, catalog)) <= VOLUME_EPS;
    if (equalVolume) {
      const before = contacts(removed, outsideGeom, catalog);
      const after = contacts(added, outsideGeom, catalog);
      if ([...before].some((key) => !after.has(key))) reasons.add('external-contacts-changed');
    }
  }
  if (added.length && !allInterlocked(added, outsideGeom, catalog)) reasons.add('not-interlocked');

  // 4) 装配循环护栏：结果几何与任一**已采纳状态**完全相同，等价于回退/原地加回，直接拒绝。
  //    这是循环护栏，不是物理判定；拒绝码 geometry-revert 单独列出，便于区分。
  if (acceptedStates?.has(geometrySignature(parts))) reasons.add('geometry-revert');

  // 5) 结构：零错误、单连通、六个结构审计码 0、无新增告警。
  let report = null;
  try {
    report = validate(model, catalog, AUDIT);
  } catch (err) {
    reasons.add('validate-error');
    report = null;
  }
  if (report) {
    for (const e of report.errors) reasons.add(e.code ?? 'error');
    if (report.stats?.connectedComponents !== 1) reasons.add('disconnected');
    for (const w of report.warnings) if (STRUCTURAL.has(w.code)) reasons.add(w.code);
    const after = warningKeys(report, new Map(parts.map((p) => [p.id, p])), replacementMap(added, removed, catalog));
    const before = warningKeys(baselineReport, new Map(baseline.parts.map((p) => [p.id, p])), new Map());
    if (!noNewWarnings(after, before)) {
      reasons.add('new-warning');
      for (const [key, n] of after) {
        if (n <= (before.get(key) ?? 0)) continue;
        const [code] = JSON.parse(key);
        reasons.add(`new-warning:${code}`);
      }
    }
  }

  return {
    model,
    removedIds: removed.map((p) => p.id),
    addedIds: added.map((p) => p.id),
    physical: { valid: reasons.size === 0, reasons: [...reasons] },
  };
}

// ───────────────────────────── 照片证据门槛 ─────────────────────────────

/**
 * `grid.colorViews` 里登记的 photoId → 单位视线方向。
 * 只认同时具备非空（非纯空白）字符串 `photoId` 与可归一化 `cam.dir` 的视角；同一 photoId 重复出现只留第一条。
 */
function viewDirections(grid) {
  const map = new Map();
  for (const view of Array.isArray(grid?.colorViews) ? grid.colorViews : []) {
    const id = typeof view?.photoId === 'string' && view.photoId.trim() ? view.photoId : null;
    const dir = unit(view?.cam?.dir);
    if (id && dir && !map.has(id)) map.set(id, dir);
  }
  return map;
}

/**
 * 一条证据项 → `{ identity, dir }`；只有**与已登记 photoId 完全相同**的字符串才计票。
 *
 * 不做 trim、不做子串匹配、不解析内嵌方向：注入打分器的 `evidence` 约定就是「确实支持该候选的
 * photoId 数组」（20-B 的 `repair-evidence.mjs` 正是如此返回）。允许自由文本会带来两类越界：
 * `wall_1` 的票被记到 `wall_10` 上；调用方用自造 `dir=dx,dy,dz` 顶替该视角的真实相机方向。
 * 因此方向一律取 `grid.colorViews` 里该 photoId 真实的 `cam.dir`，对不上的一律不计票。
 */
function exactView(entry, views) {
  if (typeof entry !== 'string') return null;
  const dir = views.get(entry);
  return dir ? { identity: entry, dir } : null;
}

/** 不改变可辨外形的替身：`variant` / `round`。照片上无法区分，本流程恒不自动采纳。 */
const NON_IDENTIFIABLE_KINDS = new Set(['variant', 'round']);

/**
 * 照片证据门槛：`supported === true` + 分数在 (0, 1] + 至少两条**不同 photoId**（精确匹配）且
 * |cos| ≤ 0.9（非共线）的真实机位。打分器抛错、证据为空、视角不足、全部共线、只有单条证据，
 * 以及 `variant` / `round` 这类同包络替身，一律保守不采纳。
 */
function gateEvidence(raw, views, kind) {
  const scored = raw && typeof raw === 'object' ? raw : null;
  const evidence = Array.isArray(scored?.evidence) ? scored.evidence.filter((e) => typeof e === 'string') : [];
  const score = Number(scored?.score);
  const scoreOk = Number.isFinite(score) && score > 0 && score <= 1;
  const note = typeof scored?.reason === 'string' && scored.reason ? scored.reason : '';
  const verdict = (ok, reason) => ({ supported: ok, score: ok && scoreOk ? score : 0, reason, evidence: evidence.slice() });

  // 1) 同包络替身不改变可辨外形：即使打分器声称 supported，也不得自动采纳（保留在候选池里）。
  if (NON_IDENTIFIABLE_KINDS.has(kind)) {
    return verdict(false, `indistinguishable-kind：${kind} 与原件同包络、照片上不可辨识，本流程不自动采纳（候选保留待人工确认）${note ? `；打分器称：${note}` : ''}`);
  }
  if (!scored) return verdict(false, 'scorer-missing');
  if (scored.supported !== true) return verdict(false, note || 'unsupported');
  if (!scoreOk) return verdict(false, `score-invalid${note ? `：${note}` : ''}`);
  if (!views.size) return verdict(false, 'no-calibrated-views（grid.colorViews 里没有同时具备 photoId 与 cam.dir 的视角）');

  // 2) 只认精确 photoId，方向取真实 cam.dir；同一 photoId 重复出现不重复计票。
  const rows = [];
  const seen = new Set();
  let unusable = 0;
  for (const entry of evidence) {
    const row = exactView(entry, views);
    if (!row) { unusable++; continue; }
    if (seen.has(row.identity)) continue;
    seen.add(row.identity);
    rows.push(row);
  }
  if (rows.length < MIN_VIEWS) {
    return verdict(false, `insufficient-independent-views（精确匹配到已登记 photoId 的视角 ${rows.length} 条、无法定位 ${unusable} 条，需 ${MIN_VIEWS} 条）${note ? `：${note}` : ''}`);
  }
  // 3) 至少一对不同 photoId 且非共线（阈值不变）。
  let pair = null;
  for (let i = 0; i < rows.length && !pair; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      if (Math.abs(dot(rows[i].dir, rows[j].dir)) <= NONCOLLINEAR_COS) { pair = [rows[i], rows[j]]; break; }
    }
  }
  if (!pair) return verdict(false, `collinear-views（${rows.length} 条机位视线均共线，|cos| > ${NONCOLLINEAR_COS}）${note ? `：${note}` : ''}`);
  return {
    supported: true,
    score,
    reason: `${note || 'supported'}（非共线视角：${pair.map((row) => row.identity).join(' / ')}）`,
    evidence: evidence.slice(),
  };
}

// ───────────────────────────── 预算 ─────────────────────────────

/** 每步尝试额度：三步用 5:2:1（256 → 160/64/32），其它步数几何递减；每步至少 2。 */
function allocateStepBudgets(limit, steps) {
  const weights = steps === DEFAULT_MAX_STEPS ? STEP_WEIGHTS
    : Array.from({ length: steps }, (_, i) => 2 ** (steps - 1 - i));
  const total = weights.reduce((sum, w) => sum + w, 0);
  const budgets = weights.map((w) => Math.floor((limit * w) / total));
  let assigned = budgets.reduce((sum, n) => sum + n, 0);
  budgets[0] += limit - assigned;
  for (let i = budgets.length - 1; i > 0 && steps > 1; i--) {
    if (budgets[i] >= 2) continue;
    const need = 2 - budgets[i];
    if (budgets[0] - need < 2) continue;   // 总额太小就如实少分配，由 disclosure 说明
    budgets[0] -= need;
    budgets[i] += need;
  }
  return budgets;
}

// ───────────────────────────── 主流程 ─────────────────────────────

function callProposer(fn, args, label, stats) {
  try {
    const raw = fn(args);
    if (!Array.isArray(raw)) {
      stats.rejected[`${label}-not-array`] = (stats.rejected[`${label}-not-array`] ?? 0) + 1;
      return [];
    }
    return raw;
  } catch (err) {
    stats.rejected[`${label}-threw`] = (stats.rejected[`${label}-threw`] ?? 0) + 1;
    stats.errors.push(`${label} 抛错，本轮按空提案处理：${err?.message ?? err}`);
    return [];
  }
}

function emptyResult(model, stats) {
  return { baseline: model, selected: model, rounds: [], stats };
}

/**
 * 多步增量局部修复与物理复验。
 *
 * @param {object} input
 * @param {object} input.model 基线模型（不会被改动）
 * @param {object} input.catalog 合并目录 `{ parts }`
 * @param {object} input.grid 诊断网格（`VoxelGrid`：只作照片证据与声明边界，实际占据看 model）
 * @param {object} input.index `buildMultilayerIndex(catalog)` 的结果，原样转发给提案源
 * @param {Function} input.proposeShapeRepairs 外形增删提案源（同步、纯）
 * @param {Function} input.proposeVariantRepairs 特殊件/等尺寸替换提案源（同步、纯）
 * @param {Function} input.scoreShapeRepair 照片证据打分器（同步、纯）
 * @param {number} [input.limit=256] 总尝试上限（含物理无效者，最多 256）
 * @param {number} [input.maxSteps=3] 最多几轮（最多 6）
 * @returns {{baseline:object, selected:object, rounds:Array, stats:object}}
 */
export function runProgressiveRepair({
  model, catalog, grid, index,
  proposeShapeRepairs, proposeVariantRepairs, scoreShapeRepair,
  limit = DEFAULT_LIMIT, maxSteps = DEFAULT_MAX_STEPS,
} = {}) {
  const requestedLimit = limit === undefined ? DEFAULT_LIMIT : limit;
  const clamped = validLimit(requestedLimit) ? Math.min(MAX_LIMIT, Math.floor(requestedLimit)) : 0;
  const requestedSteps = maxSteps === undefined ? DEFAULT_MAX_STEPS : maxSteps;
  const stepsRequested = validMaxSteps(requestedSteps) ? Math.min(MAX_STEPS_HARD, requestedSteps) : 0;

  const stats = {
    requestedLimit,
    limit: clamped,
    maxSteps: stepsRequested,
    baselineUsable: false,
    stepsPlanned: 0,
    stepsRun: 0,
    stepBudgets: [],
    stepUsage: [],
    attempted: 0,
    valid: 0,
    invalid: 0,
    evidenceRejected: 0,
    accepted: 0,
    acceptedIds: [],
    widenings: 0,
    proposals: 0,
    proposalsRejected: 0,
    skippedDuplicate: 0,
    remainingBudget: clamped,
    rejected: {},
    errors: [],
    disclosure: [],
    limitations: [
      `总尝试（含物理无效）上限 ${MAX_LIMIT}，本次请求 ${String(requestedLimit)}，实际生效 ${clamped}。`,
      '基线必须自身可用（usable）：零错误、单连通、除 format / step-order 外零告警；不满足则一件都不改。',
      '只采纳物理合法（零穿模、单连通、零错误、六个结构审计码 0、无新增告警）且有两条非共线独立视角证据的候选。',
      '每轮最多采纳一处，分数最高者胜；任一轮无可采纳候选即停止并保留上一轮已验证模型。',
      '锁定口径直接复用 protectedIds（用户锁、侧装、SNOT、组件、活动件、引用件与未知实例字段），命中即拒；已采纳的新件与和它们真实扣合的关联邻件在后续轮次也加入锁定集。',
      '注意：protectedIds 也会锁定 model.steps[].parts 里出现的件——真实模型若声明了完整 steps（多数成品都会），可修面会被压到接近零；这是上游口径，本模块不擅自放宽。',
      '旧 grid 只作照片证据与声明边界；候选一律在当轮 model 的 partBoxes 上重新构造并复验。',
      '证据项只认与 grid.colorViews[].photoId 完全相同的字符串，方向一律取该视角真实 cam.dir；子串、内嵌文本、自造方向一律不计票。',
      'variant / round 属同包络替身，照片不可辨识：候选保留在池里但恒不自动采纳，需人工确认。',
      'physical.reasons 里的 geometry-revert 是装配循环护栏（结果几何等于某个已采纳状态），不是物理失败。',
    ],
  };

  const inputValid = Array.isArray(model?.parts) && model.parts.length > 0
    && Boolean(catalog?.parts) && typeof catalog.parts === 'object'
    && validGrid(grid) && validIndex(index)
    && typeof proposeShapeRepairs === 'function'
    && typeof proposeVariantRepairs === 'function'
    && typeof scoreShapeRepair === 'function'
    && validLimit(requestedLimit) && validMaxSteps(requestedSteps)
    && validModel(model, catalog);
  if (!inputValid) {
    stats.rejected['input-invalid'] = 1;
    stats.disclosure.push('入参不合法（模型/目录/网格/索引/回调/limit/maxSteps 之一），未做任何改动。');
    return emptyResult(model, stats);
  }

  let baselineReport = null;
  try {
    baselineReport = validate(model, catalog, AUDIT);
  } catch (err) {
    baselineReport = null;
    stats.errors.push(`基线 validate 抛错：${err?.message ?? err}`);
  }
  if (!baselineReport || !usable(baselineReport, model)) {
    stats.rejected['baseline-unsafe'] = 1;
    stats.disclosure.push('基线本身未通过零错误 / 单连通 / 无结构审计告警，不做任何修复。');
    return emptyResult(model, stats);
  }
  stats.baselineUsable = true;

  const effectiveSteps = clamped < 2 ? 0 : Math.min(stepsRequested, Math.max(1, Math.floor(clamped / 2)));
  const stepBudgets = effectiveSteps > 0 ? allocateStepBudgets(clamped, effectiveSteps) : [];
  stats.stepsPlanned = effectiveSteps;
  stats.stepBudgets = stepBudgets.slice();
  if (effectiveSteps === 0) {
    stats.disclosure.push(`生效预算 ${clamped} 不足以让两个提案源各拿一次尝试（每步至少 2），未运行任何一轮。`);
    return emptyResult(model, stats);
  }
  if (effectiveSteps < stepsRequested) {
    stats.disclosure.push(`请求 ${stepsRequested} 轮但预算 ${clamped} 只够 ${effectiveSteps} 轮（每步至少 2 次尝试），按 ${effectiveSteps} 轮执行。`);
  }

  const locked = protectedIds(model);
  const views = viewDirections(grid);
  if (!views.size) {
    stats.errors.push('grid.colorViews 里没有同时具备 photoId 与 cam.dir 的视角：任何证据都定位不到真实机位，所有候选都会因证据不足被拒。');
  }

  let selected = model;
  let selectedReport = baselineReport;
  let remaining = clamped;
  let roundIndex = 0;
  const rounds = [];
  const attemptedSignatures = new Set();
  // 已采纳过的装配状态（含入参基线）：只增不减，用于阻止来回振荡。
  const acceptedStates = new Set([geometrySignature(model.parts)]);

  for (let step = 0; step < effectiveSteps && remaining > 0; step++) {
    const roundBaseline = selected;
    const baselineWithReport = { model: roundBaseline, report: selectedReport };
    const allocation = Math.min(stepBudgets[step], remaining);
    const ids = new Set(roundBaseline.parts.map((p) => p.id));
    const counter = { next: 1 };
    const candidates = [];
    const usage = { step: step + 1, allocated: allocation, used: 0, accepted: false, waves: 0, shapeLimit: 0 };
    stats.stepUsage.push(usage);

    let perSource = Math.max(1, Math.floor(allocation / 2));
    let waveBudget = allocation;
    let accepted = null;
    const waveBest = [];
    if (allocation < 2) {
      // 预算只够一侧：只问外形源，如实披露（不假装两源都分到了额度）。
      perSource = 1;
      waveBudget = 1;
      stats.disclosure.push(`第 ${step + 1} 轮生效额度 ${allocation} 不足两源各 1 次，只询外形提案源。`);
    }
    usage.shapeLimit = perSource;

    for (let wave = 0; wave < MAX_WAVES; wave++) {
      const waveCap = Math.min(waveBudget, remaining);
      if (waveCap <= 0) break;
      usage.waves = wave + 1;
      if (wave > 0) stats.widenings++;
      const shapeRaw = callProposer(proposeShapeRepairs,
        { model: roundBaseline, catalog, grid, index, limit: perSource }, 'proposeShapeRepairs', stats);
      const variantRaw = allocation < 2 ? []
        : callProposer(proposeVariantRepairs,
          { model: roundBaseline, catalog, grid, index, limit: perSource }, 'proposeVariantRepairs', stats);
      stats.proposals += shapeRaw.length + variantRaw.length;
      const shapeList = shapeRaw.slice(0, perSource);
      const variantList = allocation < 2 ? [] : variantRaw.slice(0, perSource);
      // 两源交替消费，避免先返回的一侧吃光额度。
      const merged = [];
      for (let i = 0; i < Math.max(shapeList.length, variantList.length); i++) {
        if (shapeList[i]) merged.push(shapeList[i]);
        if (variantList[i]) merged.push(variantList[i]);
      }

      let built = 0;
      for (const raw of merged) {
        if (built >= waveCap || remaining <= 0) break;
        const normalized = normalizeProposal(raw, catalog);
        if (normalized.error) {
          stats.proposalsRejected++;
          stats.rejected[normalized.error] = (stats.rejected[normalized.error] ?? 0) + 1;
          continue;
        }
        const signature = `${roundIndex}|${proposalSignature(normalized.proposal)}`;
        if (attemptedSignatures.has(signature)) {
          stats.skippedDuplicate++;
          continue;
        }
        attemptedSignatures.add(signature);
        const built0 = buildCandidate({
          proposal: normalized.proposal, round: baselineWithReport, catalog, grid, locked, ids, counter, acceptedStates,
        });
        if (!built0) {
          stats.proposalsRejected++;
          stats.rejected['stale-removed-id'] = (stats.rejected['stale-removed-id'] ?? 0) + 1;
          continue;
        }
        built++;
        remaining--;
        usage.used++;
        stats.attempted++;
        stats.remainingBudget = remaining;
        const id = `p20d-${step + 1}-${candidates.length + 1}`;
        const candidate = {
          id,
          kind: normalized.proposal.kind,
          model: built0.model,
          removedIds: built0.removedIds,
          addedIds: built0.addedIds,
          physical: built0.physical,
          evidence: null,
        };
        if (built0.physical.valid) {
          stats.valid++;
          let scored = null;
          try {
            scored = scoreShapeRepair({ model: roundBaseline, candidate, catalog, grid });
          } catch (err) {
            stats.rejected['scoreShapeRepair-threw'] = (stats.rejected['scoreShapeRepair-threw'] ?? 0) + 1;
            stats.errors.push(`scoreShapeRepair 抛错（按无证据处理）：${err?.message ?? err}`);
            scored = null;
          }
          candidate.evidence = gateEvidence(scored, views, normalized.proposal.kind);
          if (candidate.evidence.supported) waveBest.push(candidate);
          else {
            stats.evidenceRejected++;
            const key = `evidence:${candidate.evidence.reason.split(/[（：]/)[0]}`;
            stats.rejected[key] = (stats.rejected[key] ?? 0) + 1;
          }
        } else {
          stats.invalid++;
          for (const reason of built0.physical.reasons) stats.rejected[reason] = (stats.rejected[reason] ?? 0) + 1;
          candidate.evidence = { supported: false, score: 0, reason: 'physics-invalid-not-scored', evidence: [] };
        }
        candidates.push(candidate);
      }

      if (waveBest.length) break;            // 已有可采纳候选，不再扩大候选池
      if (built === 0) break;                // 这一波没有新提案可试，扩大也白搭
      const rest = Math.min(remaining, clamped);
      if (rest < 2) break;
      // 扩大同一基线的候选池：两源 limit 翻倍（封顶于总上限），已试过的提案按签名跳过；
      // 真正消耗的尝试数由剩余额度限定。
      perSource = Math.min(Math.max(2, perSource * 2), Math.max(1, clamped));
      waveBudget = rest;
      usage.shapeLimit = perSource;
    }

    if (usage.used > usage.allocated) {
      stats.disclosure.push(`第 ${step + 1} 轮无采纳后扩大候选池，实际用了 ${usage.used} 次尝试，超过该步配额 ${usage.allocated}（规则允许扩大到总上限）。`);
    }

    if (waveBest.length) {
      // 每轮按分数最高至多采纳一处；同分保留先出现者。
      const best = waveBest.reduce((a, b) => (b.evidence.score > a.evidence.score ? b : a));
      let report = null;
      try {
        report = validate(best.model, catalog, AUDIT);
      } catch (err) {
        report = null;
        stats.errors.push(`采纳候选二次复验抛错，整轮作废：${err?.message ?? err}`);
      }
      if (report && report.ok && report.stats?.connectedComponents === 1) {
        accepted = best;
        usage.accepted = true;
        stats.accepted++;
        stats.acceptedIds.push(best.id);
        selected = best.model;
        selectedReport = report;
        acceptedStates.add(geometrySignature(selected.parts));
      } else {
        // 已过复验的候选在二次复验里不再干净：宁可整轮作废，也不返回未验证模型。
        if (report) stats.errors.push(`采纳候选二次复验未通过（errors=${report.errors.length}，连通块=${report.stats?.connectedComponents}），整轮作废。`);
        stats.rejected['accept-recheck-failed'] = (stats.rejected['accept-recheck-failed'] ?? 0) + 1;
      }
    }

    rounds.push({
      baseline: roundBaseline,
      selected: accepted ? selected : roundBaseline,
      selectedId: accepted ? accepted.id : null,
      candidates,
    });
    roundIndex++;

    // 已采纳的新件 + 与它们有真实扣合的关联邻件一并锁定，防止下一轮拆回去、来回振荡。
    if (accepted) {
      const addedSet = new Set(accepted.addedIds);
      const addedParts = selected.parts.filter((p) => addedSet.has(p.id));
      for (const id of accepted.addedIds) locked.add(id);
      for (const p of selected.parts) {
        if (addedSet.has(p.id)) continue;
        if (contacts(addedParts, [around(p, catalog)], catalog).size > 0) locked.add(p.id);
      }
      continue;
    }
    // 本轮无采纳：立即停止（扩大候选池已在上面按预算做过）。
    stats.disclosure.push(`第 ${step + 1} 轮没有任何可采纳候选（物理合法 + 两视角非共线证据），停止并保留上一轮已验证模型。`);
    break;
  }

  stats.stepsRun = stats.stepUsage.length;
  stats.remainingBudget = remaining;
  if (remaining > 0 && stats.stepsRun === 1 && effectiveSteps > 1) {
    stats.disclosure.push(`只用了首步额度 ${stats.stepUsage[0].allocated}（${stats.stepUsage[0].used} 次尝试）：第 1 轮已终止后续轮次，总上限 ${clamped} 里剩 ${remaining} 未用。`);
  } else if (remaining > 0) {
    stats.disclosure.push(`结束时尚有 ${remaining} 次尝试额度未用（上限 ${clamped}，实际尝试 ${stats.attempted}）。`);
  }
  if (stats.stepsRun < stats.stepsPlanned) {
    stats.disclosure.push(`计划 ${stats.stepsPlanned} 轮，实际 ${stats.stepsRun} 轮；未执行轮次的额度未被挪用。`);
  }

  return { baseline: model, selected, rounds, stats };
}
