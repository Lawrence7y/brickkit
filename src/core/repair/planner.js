/**
 * 通用多步修复规划器：在**有限预算**内，从整模诊断出发做确定性的 beam 搜索，
 * 给出「连续多个动作」组成的修复计划（而不是单步候选列表）。
 *
 * 为什么需要它：`repair-visible`（单步落位/删除）、`repair/seam`（跨缝重铺）、
 * `repair/hinge`（杆夹接口 + 转轴）各自只回答「这一步能做什么」。真实模型上的问题往往是
 * **耦合**的：先修 A 才让 B 的候选成立，或两处独立错误各需一步。把它们串成计划要解决
 * 三件事——门禁（每步都必须完整校验且不新增问题）、预算（组合爆炸必须截断且诚实报出）、
 * 稳定性（同一输入必须得到同一份计划）。
 *
 * 硬约束（与 AGENTS.md 四大红线同口径，逐条可由 `test/general-planner.test.mjs` 复核）：
 *   1. **只读输入**：`planRepair` 全程在 `JSON.parse(JSON.stringify(...))` 的副本上工作，
 *      返回前用输入串比对，一旦被改就地抛错。
 *   2. **每步全量校验 + 严格家族审计**：`validate(model, catalog, VALIDATE_OPTS)`
 *      （`seamAudit + motionAudit` 全开）+ `auditHingeCompatibility`，并按**逐件问题键**
 *      与根基线比较，新增任何键即拒绝该候选。绝不改阈值、不伪造 `allowFloat`：
 *      候选若改动了 `parts/mechanisms/subassemblies` 之外的顶层字段（例如 `meta` 里的
 *      校验开关）直接判 `drift` 拒绝；候选若给原本没有 `allowFloat` 的零件加上该字段，
 *      判 `forgedAllowFloat` 拒绝。
 *   3. **锁定优先于一切**：`lockedIds`（调用方显式锁）永远生效；`autoProtect: true`
 *      （默认）再把可见 + 不确定件并入锁集合；`autoProtect: false` 只关闭自动那一层，
 *      **不能绕过手工锁**。声明了 `allowFloat` 的零件同样并入锁集合——那是调用方给的容差，
 *      计划不擅自改动它。
 *   4. **默认不删除**：`allowRemove` 默认 `false`（删除必须显式打开），默认策略下
 *      任何候选都不会减少零件数。
 *
 * 预算三维（宽 / 深 / 评估数）全部有界，且「用尽」与「没有候选」在报告里分开写：
 *   · `maxDepth` —— 最多连续动作数；
 *   · `beamWidth` —— 每层保留的状态数（按 错误数 → 警告数 → 步数 排序，键序稳定）；
 *   · `maxEvaluations` —— 门禁评估次数（一次 = 一次完整 `validate` + 铰链审计）；
 *   · `maxFamilyEvaluations` —— 族内候选生成评估次数（`repair/seam`、`repair/hinge` 的
 *     `evaluations` 计数；它们内部也会跑 `validate`）。
 *
 * 报告默认**不含模型**（`includeModel: false`）：默认只出报告，写出新模型是调用方的显式动作。
 */
import { validate } from '../core.js';
import { modelFingerprint } from '../diff-provenance.js';
import { auditHingeCompatibility, proposeHingeRepairs } from './hinge.js';
import { proposeLocalJointRepairs, verifyLocalJointCandidate } from './local-joint.js';
import { proposeSeamRepairs } from './seam.js';
import { detectVisibleParts, visibilityLocks } from './visibility.js';
import {
  LOCK_REASONS, VALIDATE_OPTS, diffParts, diagnoseFaults, issueKeysOf, newIssueKeys,
  repairVisible, resolveLocks,
} from '../repair-visible.js';
import { PLAN_FAMILIES, describeStep } from './planner-steps.js';

/** 报告 `format`：与模型 `format: "brickbuild"` 明确区分。 */
export const PLAN_FORMAT = 'brickkit-repair-plan';
/** 报告契约版本：字段增删必须同步 docs/plan-repair.md 与 test/general-planner*.test.mjs。 */
export const PLAN_VERSION = '1.0';

/** 预算默认值（全部是**搜索期**上限，不改变任何物理判据，只保证耗时与报告规模有界）。
 *
 * `maxExternalExpansion` 不是预算，而是接缝族（T1）的结构性开关：`0` 只允许在**原占地内**重铺，
 * `1` 额外允许端点层轮廓外扩一格（换成轴向多一格的普通砖/板）。它被显式地透传给
 * `proposeSeamRepairs` 并写进 `policy.seam`，默认 `0`，绝不隐式打开。
 */
export const PLAN_LIMITS = Object.freeze({
  maxDepth: 4,               // 最多连续动作数
  beamWidth: 4,              // 每层保留状态数
  maxEvaluations: 48,        // 门禁评估（完整 validate + 铰链审计）次数上限
  maxFamilyEvaluations: 128, // 族内候选生成评估次数上限
  candidatesPerFamily: 4,    // 每个族每层最多接收的候选数
  maxExternalExpansion: 0,   // 接缝族端点层外扩：0（默认）|1
});

/** 允许候选改动的顶层字段：零件、机关声明、子组件声明。其余字段一律判 drift。 */
const MUTABLE_MODEL_KEYS = Object.freeze(['parts', 'mechanisms', 'subassemblies']);
/** 每一族的展示名（报告 `search.familyDiagnostics`）。 */
export const PLAN_FAMILY_LABELS = Object.freeze({ visible: '可见件', seam: '接缝', hinge: '铰链' });
export { PLAN_FAMILIES };

/* ─────────────────────────── 小工具 ─────────────────────────── */

const clone = (value) => JSON.parse(JSON.stringify(value));
const sumCounts = (map) => {
  let n = 0;
  for (const count of map?.values?.() ?? []) n += count;
  return n;
};
const totalsOf = (keys) => ({ errors: sumCounts(keys?.errors), warnings: sumCounts(keys?.warnings) });
const countCodes = (list) => {
  const out = {};
  for (const item of Array.isArray(list) ? list : []) out[item?.code ?? 'unknown'] = (out[item?.code ?? 'unknown'] ?? 0) + 1;
  return out;
};
const sortedUnique = (list) => [...new Set((Array.isArray(list) ? list : []).filter((x) => typeof x === 'string' && x))].sort();

function assertModel(model) {
  if (!model || typeof model !== 'object' || Array.isArray(model)) throw new TypeError('planRepair: model 必须是模型对象');
  if (!Array.isArray(model.parts)) throw new TypeError('planRepair: model.parts 必须是数组');
}
function assertCatalog(catalog) {
  if (!catalog || typeof catalog !== 'object' || !catalog.parts || typeof catalog.parts !== 'object') {
    throw new TypeError('planRepair: 缺少零件目录 catalog（需要 { parts }）');
  }
}

/** 读取预算：支持 `{ limits: {...} }` 与扁平写法两种（CLI 用扁平，库调用用嵌套）。 */
function pickLimits(options = {}) {
  const limits = {};
  for (const key of Object.keys(PLAN_LIMITS)) {
    const raw = options.limits && options.limits[key] !== undefined ? options.limits[key] : options[key];
    const value = raw === undefined ? PLAN_LIMITS[key] : raw;
    if (!Number.isInteger(value) || value < 0) throw new TypeError(`${key} 必须是非负整数（收到 ${raw}）`);
    limits[key] = value;
  }
  // 接缝族的外扩开关只有两档；其它值必须显式报错，不能悄悄按 0 处理。
  if (limits.maxExternalExpansion !== 0 && limits.maxExternalExpansion !== 1) {
    throw new TypeError(`maxExternalExpansion 只能是 0 或 1（收到 ${limits.maxExternalExpansion}）`);
  }
  return limits;
}

/**
 * 一份模型的审计快照：完整 `validate` + 铰链族严格审计 + 两者的逐件问题键。
 *
 * 为什么两套键都要留：`validate` 的问题码与 `auditHingeCompatibility` 的问题码不在同一张表里
 * （后者只回答「杆夹齿型/轴线是否互补」），只比其中一套都会漏掉「修好了悬空、却把铰链族改坏」。
 */
function auditModel(model, catalog) {
  const report = validate(model, catalog, VALIDATE_OPTS);
  const hingeCompatibility = auditHingeCompatibility(model, catalog);
  const byId = new Map((model.parts ?? []).filter((p) => p?.id).map((p) => [p.id, p]));
  const validateKeys = issueKeysOf(report, byId);
  const hingeKeys = {
    errors: issueKeysOf({ errors: hingeCompatibility.errors ?? [], warnings: [] }, byId).errors,
    warnings: issueKeysOf({ errors: [], warnings: hingeCompatibility.warnings ?? [] }, byId).warnings,
  };
  const validateTotals = totalsOf(validateKeys);
  const hingeTotals = totalsOf(hingeKeys);
  return {
    report,
    hingeCompatibility,
    keys: { validate: validateKeys, hinge: hingeKeys },
    totals: {
      errors: validateTotals.errors + hingeTotals.errors,
      warnings: validateTotals.warnings + hingeTotals.warnings,
    },
    validate: validateTotals,
    hinge: hingeTotals,
  };
}

const isClean = (audit) => audit.totals.errors === 0 && audit.totals.warnings === 0;

function makeState(model, catalog, path = [], depth = 0) {
  return { model, audit: auditModel(model, catalog), key: modelFingerprint(model).hash, path, depth };
}

/** 状态排序：错误数 → 警告数 → 步数 → 指纹（最后一项保证同分时也确定）。 */
function compareStates(a, b) {
  return a.audit.totals.errors - b.audit.totals.errors
    || a.audit.totals.warnings - b.audit.totals.warnings
    || a.path.length - b.path.length
    || a.key.localeCompare(b.key);
}

function isBetter(a, b) {
  if (a.audit.totals.errors !== b.audit.totals.errors) return a.audit.totals.errors < b.audit.totals.errors;
  if (a.audit.totals.warnings !== b.audit.totals.warnings) return a.audit.totals.warnings < b.audit.totals.warnings;
  return a.path.length < b.path.length;
}

/** 候选是否改到了不该改的顶层字段（例如给 `meta` 塞校验开关来「降低门槛」）。 */
function topLevelDrift(before, after) {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const out = [];
  for (const key of [...keys].sort()) {
    if (MUTABLE_MODEL_KEYS.includes(key)) continue;
    if (JSON.stringify(before?.[key] ?? null) !== JSON.stringify(after?.[key] ?? null)) out.push(key);
  }
  return out;
}

/** 姿态比较容差：小于 1e-6 格的位移不当作真实改动（族模块浮点推导会留下 2e-15 级噪声）。 */
const POSE_EPS = 1e-6;

/**
 * 「真有改动」的几何判据：新增/删除/换件/换色/旋转/SNOT 层级变化都算；
 * 但**亚 EPS 的位移**与只改 `snap` 声明的候选不算——它们在实物上是同一个位置，
 * 只是浮点推导或记录口径变了。这类候选必须当 `noChange` 拒掉，不能让它占一个「修好了」的步骤。
 */
function effectivePartsChange(beforeParts, afterParts, changes) {
  if (changes.added.length || changes.removed.length || changes.replaced.length || changes.recolored.length) return true;
  const beforeById = new Map((beforeParts ?? []).filter((p) => p?.id).map((p) => [p.id, p]));
  const afterById = new Map((afterParts ?? []).filter((p) => p?.id).map((p) => [p.id, p]));
  for (const id of changes.edited) {
    const a = beforeById.get(id), b = afterById.get(id);
    if (!a || !b) return true;
    if ((a.rot ?? 0) !== (b.rot ?? 0) || (a.up ?? '+y') !== (b.up ?? '+y') || (a.snot ?? 0) !== (b.snot ?? 0)) return true;
    if (!Array.isArray(a.at) || !Array.isArray(b.at) || a.at.length !== b.at.length) return true;
    for (let i = 0; i < a.at.length; i++) {
      if (Math.abs(Number(a.at[i]) - Number(b.at[i])) > POSE_EPS) return true;
    }
  }
  return false;
}

/** 候选是否给原本没有 `allowFloat` 的零件伪造了该声明（等价于「伪造豁免」）。 */
function forgedAllowFloat(before, after) {
  const prevById = new Map((before.parts ?? []).filter((p) => p?.id).map((p) => [p.id, p]));
  const out = [];
  for (const part of after.parts ?? []) {
    if (!part?.allowFloat) continue;
    const prev = prevById.get(part.id);
    if (!prev || !prev.allowFloat) out.push(part.id);
  }
  return out.sort();
}

/**
 * 声明成员表：`机构（mechanisms）` 与 `子组件（subassemblies）` 的成员 → 它们所属的声明行 id。
 *
 * 为什么单独抽一张表：声明的 `pivot/axis` 是按这一组的几何算好的。把组员挪走却不重算声明，
 * 等于留一句「这个机关围着已经不存在的位置转」——`validate` 未必报得出，但实物上就是假声明。
 * 所以「动了声明成员」必须同时「更新了它所在声明的 pivot/axis」，否则拒绝；
 * 铰链族正是这么做的（`putAxisAndPivot`），所以铰链接入不会被这条门禁卡死。
 */
function declaredMemberRows(model) {
  const rows = new Map();
  const add = (rowId, members) => {
    for (const id of Array.isArray(members) ? members : []) {
      if (typeof id !== 'string' || !id) continue;
      if (!rows.has(id)) rows.set(id, new Set());
      rows.get(id).add(rowId);
    }
  };
  for (const row of Array.isArray(model?.mechanisms) ? model.mechanisms : []) {
    add(row?.id ?? 'mechanism', row?.parts);
    for (const group of Array.isArray(row?.groups) ? row.groups : []) add(row?.id ?? 'mechanism', group);
  }
  for (const row of Array.isArray(model?.subassemblies) ? model.subassemblies : []) add(row?.id ?? 'subassembly', row?.parts);
  return rows;
}

/** 候选自己声明「更新了哪些声明行的 pivot/axis」。 */
function updatedDeclarationRows(candidate) {
  const updated = new Set();
  for (const change of Array.isArray(candidate?.changes) ? candidate.changes : []) {
    if (!change || typeof change.id !== 'string') continue;
    if (change.field === 'pivot' || change.field === 'axis') updated.add(change.id);
  }
  return updated;
}

/** 声明引用的零件被删掉就会变成悬空引用（模型里有声明、模型里没那件零件）。 */
function danglingReferences(before, after) {
  const beforeIds = new Set((before.parts ?? []).map((p) => p?.id).filter(Boolean));
  const afterIds = new Set((after.parts ?? []).map((p) => p?.id).filter(Boolean));
  const referenced = new Set();
  const add = (id) => { if (typeof id === 'string' && id) referenced.add(id); };
  for (const row of Array.isArray(after?.mechanisms) ? after.mechanisms : []) {
    for (const id of Array.isArray(row?.parts) ? row.parts : []) add(id);
    for (const group of Array.isArray(row?.groups) ? row.groups : []) for (const id of Array.isArray(group) ? group : []) add(id);
  }
  for (const row of Array.isArray(after?.subassemblies) ? after.subassemblies : []) for (const id of Array.isArray(row?.parts) ? row.parts : []) add(id);
  for (const row of Array.isArray(after?.restSupports) ? after.restSupports : []) { add(row?.part); add(row?.on); }
  for (const row of Array.isArray(after?.groundSupports) ? after.groundSupports : []) { add(row?.part); add(row?.on); }
  for (const row of Array.isArray(after?.illegalLinks) ? after.illegalLinks : []) { add(row?.a); add(row?.b); }
  for (const row of Array.isArray(after?.assemblyAccess) ? after.assemblyAccess : []) {
    for (const id of Array.isArray(row?.lift?.parts) ? row.lift.parts : []) add(id);
    for (const item of Array.isArray(row?.insertions) ? row.insertions : []) add(item?.part);
  }
  for (const part of after.parts ?? []) { add(part?.snap?.on); add(part?.mount); add(part?.subassemblyAnchor); }
  const out = [];
  for (const id of referenced) if (beforeIds.has(id) && !afterIds.has(id)) out.push(id);
  return out.sort();
}

/* ─────────────────────────── 候选采集（三族） ─────────────────────────── */

const VISIBLE_REASON = Object.freeze({
  snap: '按凸点/底孔落位移动',
  remove: '删除孤立件',
  'remove-cluster': '整簇删除',
});

function visibleReason(candidate) {
  const kind = VISIBLE_REASON[candidate?.kind] ?? candidate?.kind ?? '单步改动';
  const parts = Array.isArray(candidate?.parts) ? candidate.parts.join(',') : '?';
  return `${kind}：修复 ${candidate?.faultCode ?? 'fault'} 故障 ${parts}`;
}

/**
 * 采集当前状态下三个族各自给出的候选，并把族内评估计入**独立的**预算。
 *
 * 为什么家族预算要独立：族模块内部每次评估也是一次完整 `validate`（`seam`/`hinge` 都是），
 * 把它们混进门禁预算会让「评估了 48 次」变成一个无法解释的数字；分开报，
 * 报告才能诚实说明「门禁跑了几次、生成候选跑了几次」。
 */
function gatherPool(state, catalog, ctx) {
  const pool = [];
  const familyDiagnostics = [];
  const note = (family, patch) => {
    const row = { family, label: PLAN_FAMILY_LABELS[family] ?? family, ...patch };
    familyDiagnostics.push(row);
    return row;
  };
  const remaining = Math.max(0, ctx.limits.maxFamilyEvaluations - ctx.familyEvaluations);
  if (remaining === 0) {
    ctx.familyTruncated = true;
    for (const family of PLAN_FAMILIES) {
      const row = note(family, { status: 'budget-exhausted', evaluations: 0, candidates: 0, truncated: true });
      if (family === 'visible' && ctx.localJointRepair) {
        row.localJointRepair = { status: 'budget-exhausted', evaluations: 0, candidates: 0, overlapPairs: null, rejected: { protected: 0, incompatible: 0, invalid: 0 }, truncated: true };
      }
      ctx.familySignals.truncatedFamilies.push(family);
    }
    return { pool, familyDiagnostics };
  }
  const lockedIds = [...ctx.locks].sort();
  const perFamily = Math.min(remaining, Math.max(4, ctx.limits.candidatesPerFamily * 4));
  // Explicit local mode reserves a small, deterministic slice of the visible
  // family's budget; default planning keeps the legacy allocation unchanged.
  const localJointBudget = ctx.localJointRepair
    ? Math.min(perFamily, Math.max(8, ctx.limits.candidatesPerFamily * 3))
    : 0;
  const visibleBudget = perFamily - localJointBudget;

  // ① 可见件族：悬空 / 扣合偏差 / 碰撞 的单步落位（删除只在显式 allowRemove 时开放）
  try {
    const result = repairVisible(state.model, catalog, {
      locked: lockedIds,
      allowRemove: ctx.allowRemove,
      includeModel: true,
      limits: {
        maxEvaluations: visibleBudget,
        maxCandidates: ctx.limits.candidatesPerFamily,
        perFault: ctx.limits.candidatesPerFamily,
      },
    });
    const used = Number(result.stats?.evaluations ?? 0);
    ctx.familyEvaluations += used;
    if (result.stats?.truncated) ctx.familyTruncated = true;
    ctx.familyRejectedLocked += (result.rejected ?? []).filter((item) => item?.reason === 'locked').length;
    ctx.familySignals.familyLockRejections += (result.rejected ?? []).filter((item) => item?.reason === 'locked').length;
    for (const row of result.noSolution?.perFault ?? []) {
      for (const [reasonCode, count] of Object.entries(row.rejected ?? {})) {
        if (reasonCode === 'new-error' || reasonCode === 'new-warning') ctx.familySignals.familyInvalid += Number(count) || 0;
      }
    }
    if (result.stats?.truncated) ctx.familySignals.truncatedFamilies.push('visible');
    ctx.familySignals.statuses.visible = result.status ?? 'unknown';
    const visibleNote = note('visible', {
      status: result.status ?? 'unknown',
      evaluations: used,
      candidates: result.candidates?.length ?? 0,
      faults: result.faults?.length ?? 0,
      rejected: result.stats?.rejected ?? 0,
      truncated: Boolean(result.stats?.truncated),
    });
    for (const candidate of result.candidates ?? []) {
      if (!candidate?.model) continue;
      pool.push({ family: 'visible', model: candidate.model, changes: candidate.changes, reason: visibleReason(candidate), source: { id: candidate.id, kind: candidate.kind, faultId: candidate.faultId, faultCode: candidate.faultCode } });
    }
    if (ctx.localJointRepair && localJointBudget === 0) {
      visibleNote.localJointRepair = {
        status: ctx.limits.candidatesPerFamily === 0 ? 'candidate-budget-zero' : 'budget-exhausted',
        evaluations: 0,
        candidates: 0,
        overlapPairs: null,
        rejected: { protected: 0, incompatible: 0, invalid: 0 },
        truncated: ctx.limits.candidatesPerFamily !== 0,
      };
    } else if (ctx.localJointRepair) {
      try {
        const local = proposeLocalJointRepairs(state.model, catalog, {
          blockedIds: [...ctx.localHardLocks].sort(),
          maxCandidates: Math.max(0, ctx.limits.candidatesPerFamily - (result.candidates?.length ?? 0)),
          maxEvaluations: localJointBudget,
        });
        ctx.familyEvaluations += local.evaluations;
        if (local.truncated) ctx.familyTruncated = true;
        visibleNote.localJointRepair = {
          status: local.diagnostics.status,
          evaluations: local.evaluations,
          candidates: local.candidates.length,
          overlapPairs: local.diagnostics.overlapPairs,
          searchNodes: local.diagnostics.searchNodes ?? 0,
          shoulder: local.diagnostics.shoulder ?? null,
          rejected: local.diagnostics.rejected,
          truncated: local.truncated,
        };
        if (local.truncated) ctx.familySignals.truncatedFamilies.push('local-joint-repair');
        for (const candidate of local.candidates) {
          pool.push({
            family: 'visible',
            model: candidate.model,
            changes: candidate.changes,
            reason: candidate.reason.message ?? candidate.reason,
            source: candidate.source,
          });
        }
      } catch (error) {
        ctx.familyErrors.push({ family: 'visible', message: `localJointRepair: ${String(error?.message ?? error)}` });
        visibleNote.localJointRepair = { status: 'family-error', evaluations: 0, candidates: 0, truncated: false };
      }
    }
  } catch (error) {
    ctx.familyErrors.push({ family: 'visible', message: String(error?.message ?? error) });
    note('visible', { status: 'family-error', evaluations: 0, candidates: 0, truncated: false });
  }

  // ② 接缝族（T1）：跨缝重铺
  const seamBudget = Math.min(perFamily, Math.max(0, ctx.limits.maxFamilyEvaluations - ctx.familyEvaluations));
  if (seamBudget === 0) {
    ctx.familyTruncated = true;
    ctx.familySignals.truncatedFamilies.push('seam');
    note('seam', { status: 'budget-exhausted', evaluations: 0, candidates: 0, truncated: true });
  } else {
    try {
      const result = proposeSeamRepairs(state.model, catalog, {
        lockedIds,
        maxCandidates: ctx.limits.candidatesPerFamily,
        maxEvaluations: seamBudget,
        maxExternalExpansion: ctx.maxExternalExpansion,
      });
      const used = Number(result.evaluations ?? 0);
      ctx.familyEvaluations += used;
      if (result.truncated) ctx.familyTruncated = true;
      ctx.familyRejectedLocked += Number(result.diagnostics?.rejected?.locked ?? 0);
      const seamRejected = result.diagnostics?.rejected ?? {};
      ctx.familySignals.familyLockRejections += Number(seamRejected.locked ?? 0);
      ctx.familySignals.seamLockRejections += Number(seamRejected.locked ?? 0);
      ctx.familySignals.familyInvalid += Number(seamRejected.invalid ?? 0);
      ctx.familySignals.familyNoImprovement += Number(seamRejected.noImprovement ?? 0);
      ctx.familySignals.geometryRejectedPairs += Number(seamRejected.incompatibleReasons?.geometry ?? 0);
      ctx.familySignals.semanticsRejectedPairs += Number(seamRejected.incompatibleReasons?.semantics ?? 0);
      ctx.familySignals.referencesRejectedPairs += Number(seamRejected.incompatibleReasons?.references ?? 0);
      if (result.truncated) ctx.familySignals.truncatedFamilies.push('seam');
      ctx.familySignals.statuses.seam = result.diagnostics?.status ?? 'unknown';
      ctx.familySignals.lastSeam = {
        throughSeams: result.diagnostics?.baseline?.verticalThroughSeams ?? 0,
        incompatibleExamples: (seamRejected.incompatibleExamples ?? []).slice(0, 4),
        generated: seamRejected.generated ?? result.diagnostics?.generated ?? 0,
      };
      note('seam', {
        status: result.diagnostics?.status ?? 'unknown',
        evaluations: used,
        candidates: result.candidates?.length ?? 0,
        throughSeams: result.diagnostics?.baseline?.verticalThroughSeams ?? 0,
        maxExternalExpansion: ctx.maxExternalExpansion,
        rejected: result.diagnostics?.rejected ?? undefined,
        truncated: Boolean(result.truncated),
      });
      for (const candidate of result.candidates ?? []) {
        if (!candidate?.model) continue;
        pool.push({ family: 'seam', model: candidate.model, changes: candidate.changes, reason: candidate.reason?.message ?? '跨缝重铺', source: { kind: candidate.reason?.kind ?? 'exact-envelope-retile', seam: candidate.reason?.seam ?? null } });
      }
    } catch (error) {
      ctx.familyErrors.push({ family: 'seam', message: String(error?.message ?? error) });
      note('seam', { status: 'family-error', evaluations: 0, candidates: 0, truncated: false });
    }
  }

  // ③ 铰链族（T2）：杆夹接口与转轴重算
  const hingeBudget = Math.min(perFamily, Math.max(0, ctx.limits.maxFamilyEvaluations - ctx.familyEvaluations));
  if (hingeBudget === 0) {
    ctx.familyTruncated = true;
    ctx.familySignals.truncatedFamilies.push('hinge');
    note('hinge', { status: 'budget-exhausted', evaluations: 0, candidates: 0, truncated: true });
  } else {
    try {
      const result = proposeHingeRepairs(state.model, catalog, {
        lockedIds,
        maxCandidates: ctx.limits.candidatesPerFamily,
        maxEvaluations: hingeBudget,
      });
      const used = Number(result.evaluations ?? 0);
      ctx.familyEvaluations += used;
      if (result.truncated) ctx.familyTruncated = true;
      if (result.truncated) ctx.familySignals.truncatedFamilies.push('hinge');
      ctx.familySignals.statuses.hinge = result.candidates?.length ? 'candidates-found' : 'no-validated-candidate';
      note('hinge', {
        status: result.candidates?.length ? 'candidates-found' : 'no-validated-candidate',
        evaluations: used,
        candidates: result.candidates?.length ?? 0,
        diagnostics: result.diagnostics ?? undefined,
        truncated: Boolean(result.truncated),
      });
      for (const candidate of result.candidates ?? []) {
        if (!candidate?.model) continue;
        pool.push({ family: 'hinge', model: candidate.model, changes: candidate.changes, reason: candidate.reason ?? '铰链接口/转轴重算', source: { kind: 'hinge-interface-fit' } });
      }
    } catch (error) {
      ctx.familyErrors.push({ family: 'hinge', message: String(error?.message ?? error) });
      note('hinge', { status: 'family-error', evaluations: 0, candidates: 0, truncated: false });
    }
  }

  return { pool, familyDiagnostics };
}

/* ─────────────────────────── 单候选门禁 ─────────────────────────── */

/**
 * 候选门禁（顺序固定，任一不过即拒绝；拒绝码与计数进入报告）：
 *   无改动 → 锁定 → 顶层漂移 → 伪造 allowFloat → 重复状态 → 预算 → 新增问题。
 *
 * 顺序有讲究：前四项都是**不花钱**的检查，先做才不会把预算浪费在明显违规的候选上；
 * 「重复状态」放在花钱校验之前，也是同一理由（同一指纹的重复候选不需要再验一次）。
 */
function gateCandidate(parent, candidate, root, catalog, ctx) {
  const changes = diffParts(parent.model.parts ?? [], candidate.model.parts ?? []);
  const declarationChanged = Array.isArray(candidate.changes) && candidate.changes.some((ch) => typeof ch?.id === 'string'
    && !(parent.model.parts ?? []).some((p) => p?.id === ch.id));
  if ((!changes.changedIds.length && !declarationChanged)
    || (!declarationChanged && !effectivePartsChange(parent.model.parts, candidate.model.parts, changes))) {
    return { ok: false, code: 'noChange', detail: changes.changedIds.length ? ['sub-epsilon-pose'] : null };
  }

  const localJointVerified = ctx.localJointRepair
    && candidate.family === 'visible'
    && verifyLocalJointCandidate(parent.model, candidate.model, catalog, candidate.source);
  const localJointLockExceptions = new Set();
  if (localJointVerified && candidate.source.ids.every((id) => !ctx.localHardLocks.has(id))) {
    for (const id of changes.changedIds) {
      if (ctx.autoLockIds.has(id) && ctx.locks.has(id)) localJointLockExceptions.add(id);
    }
  }
  const touched = changes.changedIds.filter((id) => ctx.locks.has(id) && !localJointLockExceptions.has(id));
  if (touched.length) return { ok: false, code: 'locked', detail: touched.slice(0, 8) };

  const declaredTouch = changes.changedIds.filter((id) => ctx.declaredRows.has(id));
  if (declaredTouch.length) {
    const updated = updatedDeclarationRows(candidate);
    const uncovered = declaredTouch.filter((id) => [...ctx.declaredRows.get(id)].some((rowId) => !updated.has(rowId)));
    if (uncovered.length) return { ok: false, code: 'declaredMember', detail: uncovered.slice(0, 8) };
  }

  const dangling = danglingReferences(parent.model, candidate.model);
  if (dangling.length) return { ok: false, code: 'danglingReference', detail: dangling.slice(0, 8) };

  const drift = topLevelDrift(parent.model, candidate.model);
  if (drift.length) return { ok: false, code: 'drift', detail: drift };

  const forged = forgedAllowFloat(parent.model, candidate.model);
  if (forged.length) return { ok: false, code: 'forgedAllowFloat', detail: forged.slice(0, 8) };

  const key = modelFingerprint(candidate.model).hash;
  if (ctx.visited.has(key)) return { ok: false, code: 'duplicate', detail: [key.slice(0, 12)], key };

  if (ctx.evaluations >= ctx.limits.maxEvaluations) return { ok: false, code: 'budget' };

  ctx.evaluations += 1;
  const audit = auditModel(candidate.model, catalog);
  const newIssues = [
    ...newIssueKeys(root.audit.keys.validate.errors, audit.keys.validate.errors),
    ...newIssueKeys(root.audit.keys.validate.warnings, audit.keys.validate.warnings),
    ...newIssueKeys(root.audit.keys.hinge.errors, audit.keys.hinge.errors),
    ...newIssueKeys(root.audit.keys.hinge.warnings, audit.keys.hinge.warnings),
  ];
  if (newIssues.length) return { ok: false, code: 'newIssue', detail: newIssues.slice(0, 6), audit, key };
  return {
    ok: true,
    key,
    audit,
    changes,
    localJointVerified,
    localJointLockExceptions: [...localJointLockExceptions].sort(),
  };
}

/* ─────────────────── 未解原因的**单源**推导（reason 与 detail 同源） ─────────────────── */

/**
 * 把故障目标件分成三档，给出**逐件**证据（不依赖族内抽样计数）：
 *   · `byPolicyLock`：落在策略锁集合里（手工锁 / 自动可见保护 / allowFloat 声明件）；
 *   · `frozen`：没被策略锁，但按结构规则不可移动（侧装、SNOT、非整数落位、姿势链……）；
 *   · `movable`：既不锁也能动 —— 这类件如果仍没修好，说明问题不在锁定上。
 *
 * 为什么要分三档：旧代码只要看到「任意 locked 拒绝」就写 `locks-block-all`，
 * 把「策略锁」和「结构上根本不能挪的声明件」混成一句话，也把几何不兼容/校验否决一起盖掉。
 * 这里按件给出真实归属，`detail` 才能说清楚到底卡在哪一层。
 */
function classifyFaultTargets(faults, locks, resolved) {
  const seen = new Set();
  const targets = [];
  for (const fault of Array.isArray(faults) ? faults : []) {
    const ids = fault?.code === 'collision' ? (fault.parts ?? []) : (fault?.parts ?? []).slice(0, 1);
    for (const id of ids) {
      if (typeof id !== 'string' || !id || seen.has(id)) continue;
      seen.add(id);
      targets.push(id);
    }
  }
  const byPolicyLock = [];
  const frozen = [];
  const movable = [];
  const frozenReasonCounts = {};
  for (const id of targets) {
    if (locks.has(id)) { byPolicyLock.push(id); continue; }
    if (!resolved.movable(id)) {
      frozen.push(id);
      const why = resolved.reasons?.get?.(id) ?? 'frozen';
      frozenReasonCounts[why] = (frozenReasonCounts[why] ?? 0) + 1;
      continue;
    }
    movable.push(id);
  }
  return { targets, byPolicyLock, frozen, movable, frozenReasonCounts };
}

/** 单类原因 → `noSolution.reason` 码。多类并存时统一给 `mixed-causes`。 */
/** 属于「锁定」这一大类的原因码：它们可以合并成一句「锁定挡住可行路径」，但仍逐条列证据。 */
const LOCK_CAUSES = new Set(['locks', 'seam-locked']);

const CAUSE_TO_REASON = Object.freeze({
  locks: 'locks-block-all',
  'seam-locked': 'locks-block-all',
  'frozen-structural': 'frozen-structural',
  'geometry-incompatible': 'geometry-incompatible',
  'semantics-incompatible': 'semantics-incompatible',
  'references-incompatible': 'references-incompatible',
  'family-invalid': 'family-invalid',
  'family-no-improvement': 'family-no-improvement',
  'no-effective-change': 'no-effective-candidate',
  'gate-rejected': 'gate-rejected',
  'family-budget-exhausted': 'family-budget-exhausted',
});

/** 把「这一轮到底因为什么没出解」拆成逐条原因（每条都带可核对的计数/ID）。 */
function buildNoSolutionCauses({ rejections, signals, targets, limits, lockTiers }) {
  const causes = [];
  const lockIds = [...targets.byPolicyLock];
  if (lockIds.length) {
    causes.push({
      code: 'locks',
      count: lockIds.length,
      ids: lockIds.slice(0, 12),
      note: `策略锁（手工锁 / 自动可见保护 / allowFloat 声明件）落在 ${lockIds.length} 个故障目标件上：${lockIds.slice(0, 6).join(',')}${lockIds.length > 6 ? ' …' : ''}`,
    });
  }
  if (targets.frozen.length) {
    const labels = Object.entries(targets.frozenReasonCounts)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([why, count]) => `${LOCK_REASONS[why] ?? why}×${count}`)
      .join('、');
    causes.push({
      code: 'frozen-structural',
      count: targets.frozen.length,
      ids: targets.frozen.slice(0, 12),
      reasons: { ...targets.frozenReasonCounts },
      note: `另有 ${targets.frozen.length} 个故障目标件按结构规则不可移动（${labels}）：移动它们要同步姿势链 / SNOT 层级 / 声明，不是解除锁定能解决的`,
    });
  }
  if (signals.seamLockRejections > 0) {
    const tiers = lockTiers ?? {};
    const tierText = Object.entries({ manual: '手工锁', autoVisible: '自动可见保护', autoUncertain: '自动不确定件', allowFloat: 'allowFloat 声明件' })
      .filter(([key]) => (tiers[key] ?? 0) > 0)
      .map(([key, label]) => `${label} ${tiers[key]} 件`)
      .join(' / ');
    causes.push({
      code: 'seam-locked',
      count: signals.seamLockRejections,
      note: `接缝族有 ${signals.seamLockRejections} 对可重铺相邻件因锁定被放弃（生效锁 ${tiers.effective ?? 0} 件${tierText ? `：${tierText}；各档可重叠` : ''}）`,
    });
  }
  if (signals.geometryRejectedPairs > 0) {
    const examples = Array.isArray(signals.lastSeam?.incompatibleExamples) ? signals.lastSeam.incompatibleExamples : [];
    const pairText = examples.slice(0, 3)
      .map((item) => (Array.isArray(item.ids) ? item.ids.join('+') : ''))
      .filter(Boolean)
      .join('、');
    causes.push({
      code: 'geometry-incompatible',
      count: signals.geometryRejectedPairs,
      note: `接缝族有 ${signals.geometryRejectedPairs} 对相邻件不是普通矩形包络（特殊接口 / 非满格）${pairText ? `，例如 ${pairText}` : ''}——按规则它们不参与重铺`,
    });
  }
  if (signals.semanticsRejectedPairs > 0) {
    causes.push({
      code: 'semantics-incompatible',
      count: signals.semanticsRejectedPairs,
      note: `接缝族有 ${signals.semanticsRejectedPairs} 对件语义不一致（朝向 / step / module 不同），按规则不重铺`,
    });
  }
  if (signals.referencesRejectedPairs > 0) {
    causes.push({
      code: 'references-incompatible',
      count: signals.referencesRejectedPairs,
      note: `接缝族有 ${signals.referencesRejectedPairs} 对件被外部声明引用（拆动会破坏引用），按规则不重铺`,
    });
  }
  if (signals.familyInvalid > 0) {
    causes.push({
      code: 'family-invalid',
      count: signals.familyInvalid,
      note: `族内**已生成** ${signals.familyInvalid} 个候选，但全部被完整 validate 否决（新增错误 / 警告）——这不是「没生成候选」`,
    });
  }
  if (signals.familyNoImprovement > 0) {
    causes.push({
      code: 'family-no-improvement',
      count: signals.familyNoImprovement,
      note: `族内 ${signals.familyNoImprovement} 个候选没能减少目标问题（对通缝无改善），按规则丢弃`,
    });
  }
  if (rejections.noChange > 0) {
    causes.push({
      code: 'no-effective-change',
      count: rejections.noChange,
      note: `${rejections.noChange} 个候选只是亚 EPS（<1e-6 格）位移或仅改 snap 声明，按「无实质改动」拒绝`,
    });
  }
  const gateInvalid = rejections.newIssue + rejections.declaredMember + rejections.danglingReference
    + rejections.drift + rejections.forgedAllowFloat;
  if (gateInvalid > 0) {
    const breakdown = {};
    for (const key of ['newIssue', 'declaredMember', 'danglingReference', 'drift', 'forgedAllowFloat']) {
      if (rejections[key]) breakdown[key] = rejections[key];
    }
    causes.push({
      code: 'gate-rejected',
      count: gateInvalid,
      breakdown,
      note: `门禁拒绝了 ${gateInvalid} 个候选（${Object.entries(breakdown).map(([key, count]) => `${key}×${count}`).join('、')}）：新增问题 / 动到声明成员 / 悬空引用 / 顶层漂移 / 伪造 allowFloat`,
    });
  }
  if (signals.truncatedFamilies.length) {
    const families = [...new Set(signals.truncatedFamilies)];
    const chunk = Math.max(4, limits.candidatesPerFamily * 4);
    causes.push({
      code: 'family-budget-exhausted',
      count: families.length,
      families,
      note: `族内扫描被切分上限截断（${families.join(',')}；每族每层上限 max(4, candidatesPerFamily×4)=${chunk}，总上限 ${limits.maxFamilyEvaluations}）——预算内没扫完，不等于没有候选`,
    });
  }
  return causes;
}

/**
 * `noSolution` 的**唯一**推导入口：`reason` 与 `detail` 都从同一份原因清单生成，
 * 不再出现「reason 说全锁、detail 说预算」这种自相矛盾。
 *
 * 语义约束（本函数就是它的实现）：
 *   · 只有**确实**存在策略锁落在故障目标件上时才会出现 `locks-block-all`；
 *   · `frozen`（按结构规则不可移动的声明件）与策略锁分成两条原因，不混写；
 *   · 几何不兼容 / 族内已生成但被校验否决 / 亚 EPS 无实质改动 / 族扫描截断 都有各自的计数；
 *   · 多类原因并存时给 `mixed-causes`，detail 逐条列证据，不给「盲目解锁」的建议。
 */
function explainNoSolution({ clean, searchDisabled, gateBudgetExhausted, rejections, signals, targets, limits, lockTiers = null }) {
  const emptyEvidence = {
    causes: [],
    faultTargets: { total: 0, policyLocked: [], frozen: [], movable: [] },
    frozenReasons: {},
    familyStatuses: { ...signals.statuses },
  };
  if (clean) {
    return { reason: 'already-clean', detail: '模型已通过全部结构与机构审计。', evidence: emptyEvidence };
  }
  if (searchDisabled) {
    return {
      reason: 'search-disabled',
      detail: '搜索被禁用（beamWidth 或 maxDepth 为 0）：本报告只做了根状态诊断，没有任何候选被验证，不代表无解。',
      evidence: emptyEvidence,
    };
  }
  const causes = buildNoSolutionCauses({ rejections, signals, targets, limits, lockTiers });
  const evidence = {
    causes: causes.map(({ code, count, ids, reasons, breakdown, families }) => ({
      code, count,
      ...(ids ? { ids } : {}),
      ...(reasons ? { reasons } : {}),
      ...(breakdown ? { breakdown } : {}),
      ...(families ? { families } : {}),
    })),
    faultTargets: {
      total: targets.targets.length,
      policyLocked: targets.byPolicyLock,
      frozen: targets.frozen,
      movable: targets.movable,
    },
    frozenReasons: { ...targets.frozenReasonCounts },
    familyStatuses: { ...signals.statuses },
    familySignals: {
      geometryRejectedPairs: signals.geometryRejectedPairs,
      semanticsRejectedPairs: signals.semanticsRejectedPairs,
      referencesRejectedPairs: signals.referencesRejectedPairs,
      familyInvalid: signals.familyInvalid,
      familyNoImprovement: signals.familyNoImprovement,
      truncatedFamilies: [...new Set(signals.truncatedFamilies)],
      familyLockRejections: signals.familyLockRejections,
      seamLockRejections: signals.seamLockRejections,
    },
    gateRejections: { ...rejections },
    seam: signals.lastSeam ? { ...signals.lastSeam } : null,
    limits: { maxEvaluations: limits.maxEvaluations, maxFamilyEvaluations: limits.maxFamilyEvaluations, candidatesPerFamily: limits.candidatesPerFamily },
  };
  if (gateBudgetExhausted) {
    return {
      reason: 'budget-exhausted',
      detail: `门禁评估预算 ${limits.maxEvaluations} 已用尽：还有候选没被完整 validate 验证（这不等于「没有候选」）。`
        + (causes.length ? `同时已观察到的原因：${causes.map((cause) => cause.note).join('；')}。` : ''),
      evidence,
    };
  }
  if (!causes.length) {
    return {
      reason: 'no-candidate',
      detail: '三族在预算内都没有生成任何候选（逐层族诊断见 search.familyDiagnostics.evidence）。',
      evidence,
    };
  }
  // 锁定类原因（策略锁住故障目标 + 接缝族因锁定放弃候选）可以合并成「锁定挡住可行路径」，
  // 但仍然是逐条列证据；且只有**故障目标件全部落在策略锁里**才配叫「全部锁定」。
  if (causes.every((cause) => LOCK_CAUSES.has(cause.code))) {
    const lockNote = causes.map((cause) => cause.note).join('；');
    if (targets.movable.length > 0) {
      return {
        reason: 'locks-partial',
        detail: `${lockNote}；另有 ${targets.movable.length} 个故障目标件既没有被锁、结构上也可以移动，却没能生成通过门禁的候选——原因不在锁定上（逐层族诊断见 search.familyDiagnostics）。`,
        evidence,
      };
    }
    return { reason: 'locks-block-all', detail: `${lockNote}。`, evidence };
  }
  if (causes.length === 1) {
    const cause = causes[0];
    return {
      reason: CAUSE_TO_REASON[cause.code] ?? 'no-candidate',
      detail: `${cause.note}。`,
      evidence,
    };
  }
  return {
    reason: 'mixed-causes',
    detail: `未解原因有 ${causes.length} 类并存：${causes.map((cause) => cause.note).join('；')}。这些原因互不替代——只解除锁定不会让几何不兼容 / 校验否决 / 预算截断消失。`,
    evidence,
  };
}

/* ─────────────────────────── 主入口 ─────────────────────────── */

/**
 * 规划一次多步修复。
 *
 * @param {object} model `.brick.json` 模型对象（**只读**，全程在副本上工作）
 * @param {object} catalog 目录（`{ parts, colors }`；`parts` 必须存在）
 * @param {object} [options]
 * @param {string[]} [options.lockedIds] 手工锁（永远生效，`autoProtect: false` 也不能绕过）
 * @param {boolean} [options.autoProtect=true] 是否把可见 + 不确定件自动加锁
 * @param {boolean} [options.allowRemove=false] 是否允许族模块删除零件（默认禁止）
 * @param {boolean} [options.includeModel=false] 报告里是否附上最终模型（默认不附：只出报告）
 * @param {object} [options.visibility] 传给 `detectVisibleParts` 的参数（视角/分辨率等）
 * @param {object|number} [options.limits] 预算（也可扁平传 `maxDepth` 等）
 * @returns {object} 计划报告（形状见 docs/plan-repair.md 第 3 节）
 */
export function planRepair(model, catalog, options = {}) {
  assertModel(model);
  assertCatalog(catalog);
  if (options === null || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('planRepair: options 必须是对象');
  const limits = pickLimits(options);
  const searchDisabled = limits.beamWidth === 0 || limits.maxDepth === 0;
  const autoProtect = options.autoProtect !== false;
  const allowRemove = options.allowRemove === true;
  if (options.localJointRepair !== undefined && typeof options.localJointRepair !== 'boolean') {
    throw new TypeError('localJointRepair 必须是 boolean');
  }
  const localJointRepair = options.localJointRepair === true;
  const includeModel = options.includeModel === true;
  const manualLocks = sortedUnique(options.lockedIds ?? options.locked ?? []);
  const started = Date.now();
  const inputJson = JSON.stringify(model);
  const base = clone(model);

  // ① 自动保护（可见 + 不确定件）与锁定集合
  let visibility = null;
  let autoLockIds = [];
  if (autoProtect) {
    visibility = detectVisibleParts(base, catalog, options.visibility ?? {});
    autoLockIds = visibilityLocks(visibility);
  }
  const locks = new Set([...manualLocks, ...autoLockIds]);
  const allowFloatIds = base.parts.filter((p) => p?.allowFloat).map((p) => p.id).filter(Boolean);
  for (const id of allowFloatIds) locks.add(id);

  // ② 锁定理由（报告自己解释「为什么这只零件动不了」，不要求人去翻文档）
  const resolved = resolveLocks(base, { locked: manualLocks });
  const visibleSet = new Set(visibility?.visibleIds ?? []);
  const uncertainSet = new Set(visibility?.uncertainIds ?? []);
  const lockReasons = {};
  for (const id of manualLocks) lockReasons[id] = LOCK_REASONS.evidence;
  for (const id of autoLockIds) {
    if (lockReasons[id]) continue;
    lockReasons[id] = visibleSet.has(id) ? '自动保护：六面正交投影判定为可见件' : uncertainSet.has(id) ? '自动保护：可见性未证伪（不确定件）' : '自动保护：可见性检测结果';
  }
  for (const id of allowFloatIds) if (!lockReasons[id]) lockReasons[id] = LOCK_REASONS['allow-float'];
  for (const [id, why] of resolved.reasons) if (!lockReasons[id]) lockReasons[id] = LOCK_REASONS[why] ?? why;
  const declaredRows = declaredMemberRows(base);
  const exactGeometryFreezeIds = new Set(resolved.frozen.filter((id) => resolved.reasons.get(id) === 'non-upright'));
  const localHardLocks = new Set([
    ...manualLocks,
    ...allowFloatIds,
    ...resolved.structural,
    ...resolved.frozen.filter((id) => !exactGeometryFreezeIds.has(id)),
    ...declaredRows.keys(),
  ]);

  // ③ 根状态：基线诊断
  const root = makeState(base, catalog);
  const rootDiagnosis = diagnoseFaults(base, catalog);
  const ctx = {
    locks, limits, allowRemove, localJointRepair,
    autoLockIds: new Set(autoLockIds),
    localHardLocks,
    maxExternalExpansion: limits.maxExternalExpansion,
    evaluations: 0,
    familyEvaluations: 0,
    familyTruncated: false,
    familyRejectedLocked: 0,
    familyErrors: [],
    visited: new Set([root.key]),
    beamWidth: limits.beamWidth,
    declaredRows,
    // 分项证据：族内到底因为什么没出候选（锁定 / 几何不兼容 / 校验否决 / 扫描截断），逐项累加，
    // 后面「未解原因」只从这份证据推导，不再按「有任意锁定就写全部锁定」拍脑袋。
    familySignals: {
      familyLockRejections: 0,
      seamLockRejections: 0,
      familyInvalid: 0,
      familyNoImprovement: 0,
      geometryRejectedPairs: 0,
      semanticsRejectedPairs: 0,
      referencesRejectedPairs: 0,
      truncatedFamilies: [],
      statuses: {},
    },
  };
  const rejections = { noChange: 0, locked: 0, declaredMember: 0, danglingReference: 0, drift: 0, forgedAllowFloat: 0, duplicate: 0, budget: 0, newIssue: 0 };
  const rejectionExamples = [];
  const reject = (code, family, detail) => {
    rejections[code] = (rejections[code] ?? 0) + 1;
    if (rejectionExamples.length < 12) rejectionExamples.push({ code, family: family ?? null, detail: detail ?? null });
  };
  const familyDiagnosticsAll = [];

  // ④ beam 搜索
  let best = root;
  let beam = limits.beamWidth > 0 ? [root] : [];
  let solved = isClean(root.audit);
  let depthReached = 0;
  let statesAccepted = 0;
  let budgetExhausted = false;
  let truncated = false;

  for (let depth = 1; depth <= limits.maxDepth && beam.length && !solved; depth++) {
    depthReached = depth;
    const next = [];
    for (const state of beam) {
      if (solved) break;
      const gathered = gatherPool(state, catalog, ctx);
      familyDiagnosticsAll.push({ depth, stateKey: state.key.slice(0, 12), families: gathered.familyDiagnostics });
      for (const candidate of gathered.pool) {
        const decision = gateCandidate(state, candidate, root, catalog, ctx);
        if (!decision.ok) {
          reject(decision.code, candidate.family, decision.detail);
          if (decision.code === 'budget') { budgetExhausted = true; truncated = true; break; }
          continue;
        }
        ctx.visited.add(decision.key);
        const step = describeStep({
          index: state.path.length + 1,
          family: candidate.family,
          reason: candidate.reason ?? null,
          candidate,
          beforeModel: state.model,
          afterModel: candidate.model,
          auditFrom: state.audit,
          auditTo: decision.audit,
          catalog,
        });
        if (decision.localJointVerified) {
          step.localJointRepair = candidate.source.kind === 'exact-coincident-equivalence'
            ? {
              action: 'equivalent-coalescence',
              sourceIds: [...candidate.source.ids],
              retainedId: candidate.source.retainedId,
              removedId: candidate.source.removedId,
              proof: [...(candidate.source.proof ?? [])],
              geometryFreezeReasons: [...(candidate.source.geometryFreezeReasons ?? [])],
              autoLockExceptions: decision.localJointLockExceptions,
            }
            : candidate.source.kind === 'two-piece-overlap-retile'
              ? {
              action: 'two-piece-retile',
              sourceIds: [...candidate.source.ids],
              tiles: candidate.source.tiles.map((tile) => ({ ...tile, at: [...tile.at] })),
              proof: [...(candidate.source.proof ?? [])],
              geometryFreezeReasons: [],
              autoLockExceptions: decision.localJointLockExceptions,
              }
              : {
                action: 'complementary-hinge-group',
                sourceIds: [...candidate.source.ids],
                plates: candidate.source.plates ?? [],
                interfaces: candidate.source.members.map((member) => ({
                  targetId: member.targetId,
                  anchorId: member.anchorId,
                  oldPart: member.oldPart,
                  clipPart: member.clipPart,
                  at: [...member.at],
                  rot: member.rot,
                  up: member.up,
                  collisionPairs: member.collisionPairs.map((ids) => [...ids]),
                })),
                proof: [...(candidate.source.proof ?? [])],
                geometryFreezeReasons: candidate.source.members.filter((member) => member.up !== '+y').map(() => 'non-upright'),
                autoLockExceptions: decision.localJointLockExceptions,
              };
          if (decision.localJointLockExceptions.length) {
            step.reason = `${step.reason}；本步按显式局部连接器/几何证明处理自动保护锁 ${decision.localJointLockExceptions.join(',')}，手工锁与语义锁仍生效`;
          }
        }
        const child = {
          model: candidate.model,
          audit: decision.audit,
          key: decision.key,
          path: [...state.path, step],
          depth,
        };
        statesAccepted += 1;
        next.push(child);
        if (isBetter(child, best)) best = child;
        if (isClean(decision.audit)) { solved = true; best = child; break; }
      }
      if (solved || budgetExhausted) break;
    }
    if (budgetExhausted) truncated = true;
    if (!next.length || solved || budgetExhausted) break;
    next.sort(compareStates);
    beam = next.slice(0, limits.beamWidth);
  }
  if (ctx.familyTruncated) truncated = true;
  if (budgetExhausted) truncated = true;

  // ⑤ 报告
  const finalAudit = best.audit;
  const finalParts = best.model.parts ?? [];
  const rootIds = new Set((base.parts ?? []).map((p) => p?.id).filter(Boolean));
  const finalIds = new Set(finalParts.map((p) => p?.id).filter(Boolean));
  const removedIds = [...rootIds].filter((id) => !finalIds.has(id)).sort();
  const addedIds = [...finalIds].filter((id) => !rootIds.has(id)).sort();
  const status = solved ? 'solved' : best.path.length ? 'partial' : 'no-solution';

  const notes = [];
  if (!autoProtect) notes.push('自动保护已关闭：仅显式 lockedIds 的零件受保护，可见/不确定件的自动锁不再生效。');
  if (allowRemove) notes.push('allowRemove=true：族模块可以删除零件，删除属于破坏性动作（默认禁止）。');
  if (truncated) notes.push('预算已截断（truncated=true）：搜索未穷尽，报告里的步骤只是当前最优，不等于「不存在可行计划」。');
  if (budgetExhausted) notes.push(`门禁评估预算 ${limits.maxEvaluations} 已用尽：仍有候选未验证。`);
  const familyChunk = Math.max(4, limits.candidatesPerFamily * 4);
  if (ctx.familyTruncated && !budgetExhausted) notes.push(`族内生成预算被切分上限用尽（总上限 ${limits.maxFamilyEvaluations}，每族每层切分上限 max(4, candidatesPerFamily×4)=${familyChunk}）：部分族的候选未扫描完，提高 --candidates-per-family / --max-family-evaluations 可扩大。`);
  if (status === 'partial') notes.push('仅找到部分计划（partial）：剩余问题见 result.remaining，未解的理由见 result.remaining 与 search.rejected。');
  if (!best.path.length && isClean(root.audit)) notes.push('模型本身已通过全部结构与机构审计，无需修复。');
  if (searchDisabled && !isClean(root.audit)) notes.push('搜索被禁用（beamWidth 或 maxDepth 为 0）：只做了根状态诊断，不代表无解。');
  if (!solved && limits.maxExternalExpansion === 0
    && root.audit.report.warnings.some((warning) => warning.code === 'vertical-through-seam')) {
    notes.push('接缝族当前限定在原占地内重铺（maxExternalExpansion=0）；端点层轮廓外扩需显式 --max-external-expansion 1，且扩展候选仍须通过全量 validate。');
  }
  for (const error of ctx.familyErrors) notes.push(`族 ${error.family} 抛错：${error.message}`);
  if (allowFloatIds.length) notes.push(`模型自带 allowFloat 声明件 ${allowFloatIds.length} 个，已并入锁集合（计划不擅自改动调用方声明的容差）。`);

  const noSolution = solved || best.path.length ? null : explainNoSolution({
    clean: isClean(root.audit),
    searchDisabled,
    gateBudgetExhausted: budgetExhausted,
    rejections,
    signals: ctx.familySignals,
    targets: classifyFaultTargets(rootDiagnosis.faults, locks, resolved),
    limits,
    lockTiers: {
      manual: manualLocks.length,
      autoVisible: visibleSet.size,
      autoUncertain: uncertainSet.size,
      allowFloat: allowFloatIds.length,
      effective: locks.size,
    },
  });

  if (JSON.stringify(model) !== inputJson) throw new Error('planner 内部错误：输入模型被修改（计划器必须只读）');

  const report = {
    format: PLAN_FORMAT,
    version: PLAN_VERSION,
    status,
    ok: solved,
    input: {
      fingerprint: modelFingerprint(base),
      parts: base.parts.length,
      name: typeof base.meta?.name === 'string' ? base.meta.name : null,
    },
    policy: {
      autoProtect,
      allowRemove,
      includeModel,
      lockedIds: [...locks].sort(),
      ...(localJointRepair ? { localJointRepair: true } : {}),
      locks: {
        manual: manualLocks,
        autoVisible: [...visibleSet].sort(),
        autoUncertain: [...uncertainSet].sort(),
        allowFloat: allowFloatIds.slice().sort(),
        structural: resolved.structural,
        frozen: resolved.frozen,
        declared: [...ctx.declaredRows.keys()].sort(),
        effective: locks.size,
        reasons: lockReasons,
      },
      validate: { ...VALIDATE_OPTS },
      families: [...PLAN_FAMILIES],
      seam: { maxExternalExpansion: limits.maxExternalExpansion },
      limits: { ...limits },
    },
    diagnosis: {
      ok: root.audit.report.ok,
      errors: root.audit.report.errors,
      warnings: root.audit.report.warnings,
      codes: { errors: countCodes(root.audit.report.errors), warnings: countCodes(root.audit.report.warnings) },
      hingeCompatibility: root.audit.hingeCompatibility,
      localFaults: rootDiagnosis.faults,
      localFaultsTruncated: Boolean(rootDiagnosis.truncated),
      visibility: visibility ? {
        visibleIds: visibility.visibleIds,
        uncertainIds: visibility.uncertainIds,
        hiddenIds: visibility.hiddenIds,
        counts: visibility.counts,
        degenerateViews: visibility.degenerateViews,
      } : null,
    },
    steps: best.path,
    result: {
      solved,
      partial: status === 'partial',
      errors: finalAudit.report.errors.length,
      warnings: finalAudit.report.warnings.length,
      hingeErrors: finalAudit.hingeCompatibility.errors.length,
      hingeWarnings: finalAudit.hingeCompatibility.warnings.length,
      remaining: {
        errors: finalAudit.report.errors,
        warnings: finalAudit.report.warnings,
        hingeCompatibility: finalAudit.hingeCompatibility,
      },
    },
    retention: {
      before: base.parts.length,
      after: finalParts.length,
      removed: removedIds,
      added: addedIds,
      rate: base.parts.length ? finalParts.length / base.parts.length : 1,
    },
    search: {
      maxDepth: limits.maxDepth,
      beamWidth: limits.beamWidth,
      maxEvaluations: limits.maxEvaluations,
      maxFamilyEvaluations: limits.maxFamilyEvaluations,
      candidatesPerFamily: limits.candidatesPerFamily,
      evaluations: ctx.evaluations,
      familyEvaluations: ctx.familyEvaluations,
      statesVisited: ctx.visited.size,
      statesAccepted,
      depthReached,
      truncated,
      budgetExhausted,
      rejected: rejections,
      familyRejectedLocked: ctx.familyRejectedLocked,
      rejectionExamples,
      familyDiagnostics: familyDiagnosticsAll,
      familyErrors: ctx.familyErrors,
    },
    noSolution,
    notes,
    elapsedMs: Date.now() - started,
  };
  if (includeModel) report.model = clone(best.model);
  return report;
}
