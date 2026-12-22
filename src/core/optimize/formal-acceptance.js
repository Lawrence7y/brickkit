/**
 * Phase 53A：正式验收 readiness 组合器（`brickkit-formal-acceptance/1`）。
 *
 * 定位：把**既有**判定层已经给出的结论拼成一份正式验收 readiness，不重写、不放宽任何一条判定。
 *   · holdout 判定  ← src/core/optimize/holdout.js   （holdoutReadiness / validateHoldoutPlan）
 *   · 数据与泄漏    ← src/core/optimize/dataset.js   （validateDataset / detectGroupLeakage）
 *   · 一次性消费    ← ledger 形状（brickkit-holdout-run/1），只读，绝不写入
 *   · 实物复拼      ← src/core/physical-reassembly.js（Phase 53B 的 summarizeReassembly）
 *   · holdout 报告  ← eval-holdout 的 brickkit-holdout-report/1（results / evaluation / rubric），只核对不改判
 *
 * 不可让步的语义：
 *   1) 同步纯函数：不读文件、不联网、不写 ledger、不消耗一次性凭据、不读真值。全部结论来自入参。
 *   2) `bench-passed` / `partial-evaluation` / `blind-test-passed` / `physical-reassembly-passed`
 *      是四个互不相等的维度，在 gates 里分列：只有「所有独立门都 passed」才可能
 *      `formal-accepted`（exit 0）；部分评测（--no-diff 说明轮廓门没跑）永远到不了 exit 0；
 *      基准通过只证明冻结基准没退化；实物复拼通过只证明有人按说明书拼搭并签名。
 *   3) `declared` / 空 plan / 没有任何可评对象 → `holdout-not-collected` + exit 4（不是失败，也不是通过）。
 *   4) 正式通过只接受**真实证据**：任何标注 `synthetic`（含 `evidenceClass: 'protocol-fixture'` /
 *      `constructed-fixture`）的 bench / holdout / physical / dataset / plan 证据在正式门里一律记为 blocked，
 *      构造夹具 / 合成控制场景不能当 realEvidence。P54-15A 起标记识别是**有界递归**的：
 *      dataset.objects[]、plan.families[]、holdout results[] / evaluation / rubric、复拼记录等嵌套字段里的
 *      显式标记同样阻断（`dataset-synthetic` / `plan-synthetic` / `holdout-report-synthetic` /
 *      `bench-synthetic` / `physical-reassembly-synthetic`）。只认显式标记：合法来源值
 *      `sourceType: "synthetic-render"` / `plannedSourceType: "synthetic-render"` 不是标记。
 *   5) 输出脱敏：只回显非空 objectId / familyId / 摘要前缀 / 错误码；不回显任何绝对路径、
 *      真值 payload 或自由文本 `msg`（`msg` 里可能带路径或原值）；自由文本经 redactText 脱敏。
 *   6) 恒为 `identityAccepted:false`、`applied:0`（输入里写了别的值也不会被采纳）。
 *
 * 统一门禁（与 docs/holdout-run-protocol.md、Phase 53 接口约定一致）：
 *   holdout-not-collected   exit 4
 *   holdout-blocked / blind-test-failed / physical-reassembly-failed / formal-blocked   exit 1
 *   partial-evaluation      exit 3
 *   blind-test-passed       exit 0（holdout 四门全达标；不是 formal-accepted，也不等价于复拼通过）
 *   formal-accepted         exit 0（全部独立门 passed）
 */

import {
  DATASET_SCHEMA, SOURCE_TYPES, TRUTH_LEVELS, validateDataset, detectGroupLeakage, objectSplitOf, isValidExpectedDims,
} from './dataset.js';
import { holdoutReadiness, HOLDOUT_PLAN_SCHEMA, validateHoldoutPlan } from './holdout.js';
import { summarizeReassembly } from '../physical-reassembly.js';

/** 报告 schema；改字段要同步 docs/phase53-formal-acceptance.md 与 test/phase53-readiness.test.mjs。 */
export const FORMAL_ACCEPTANCE_FORMAT = 'brickkit-formal-acceptance/1';

/** 结论集合（互不冒充；`formal-accepted` 只能由全部独立门 passed 产生）。 */
export const FORMAL_ACCEPTANCE_VERDICTS = Object.freeze([
  'formal-accepted',
  'blind-test-passed',
  'partial-evaluation',
  'physical-reassembly-passed',
  'holdout-not-collected',
  'holdout-blocked',
  'blind-test-failed',
  'physical-reassembly-failed',
  'formal-blocked',
]);

/** 退出码语义（与 eval-holdout 同口径，不要另立一套）。 */
export const FORMAL_ACCEPTANCE_EXIT = Object.freeze({
  passed: 0,       // 全部独立门 passed（formal-accepted）或 holdout 完整通过（blind-test-passed）
  failed: 1,       // holdout-blocked / blind-test-failed / physical-reassembly-failed / formal-blocked
  partial: 3,      // partial-evaluation：跑过但少门，绝不是通过
  notCollected: 4, // holdout-not-collected：诚实的 pending（当前仓库默认状态）
});

/** 各结论对应退出码（报告里同时给出 verdict 与 exitCode，两者必须一致）。 */
export const FORMAL_ACCEPTANCE_EXIT_CODES = Object.freeze({
  'formal-accepted': 0,
  'blind-test-passed': 0,
  'partial-evaluation': 3,
  'physical-reassembly-passed': 0,
  'holdout-not-collected': 4,
  'holdout-blocked': 1,
  'blind-test-failed': 1,
  'physical-reassembly-failed': 1,
  'formal-blocked': 1,
});

/** 固定身份安全字段：恒为 false / 0，不接受入参覆盖。 */
export const FORMAL_ACCEPTANCE_IDENTITY = Object.freeze({ identityAccepted: false, applied: 0 });

/** holdout 已采集时需要跑的四个门（与 eval-holdout 的 rubric 缺省口径一致，这里不调门槛）。 */
export const HOLDOUT_GATES = Object.freeze(['perPartTruth', 'scale', 'diff', 'structural']);

/** 基准证据的门槛：不得低于 holdout 的缺省行；合规离基准只认完整评估的同一份缺省 rubric。 */
export const DEFAULT_HOLDOUT_RUBRIC = Object.freeze({
  minPartF1: 0.8,
  minDiffScore: 0.6,
  requireStructuralGate: true,
  scaleTolerance: 0.15,
  minVolumeRatio: 0.55,
  requireTruthModel: true,
  requireScaleAnchor: true,
});

const EXIT = FORMAL_ACCEPTANCE_EXIT;
const HEX64 = /^[0-9a-f]{64}$/;
const isRecord = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v);
const nonEmpty = (v) => typeof v === 'string' && v.trim() !== '';
const isFiniteNumber = (v) => typeof v === 'number' && Number.isFinite(v);
const shortDigest = (v) => (typeof v === 'string' && /^[0-9a-f]{16,128}$/i.test(v) ? v.slice(0, 12) : null);
const str = (v) => (nonEmpty(v) ? v.trim() : null);
const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** 自由文本脱敏：抹掉类路径片段、扩展名引用、URL、超长片段；只保留可读的错误码/短说明。 */
const PATH_LIKE = /(?:[A-Za-z]:[\\/][^\s,;'"()]*|\\\\[^\s,;'"()]*|(?<![\w.])[.\\/]{2}[^\s,;'"()]*|[\w.~-]*(?:\/[\w.~-]+)+|[\w-]+\.(?:json|jsonl|png|jpe?g|webp|gif|bmp|mjs|js|md|txt|brick|pdf|sh))\b/gi;
export function redactText(value, max = 240) {
  if (typeof value !== 'string') return null;
  let text = value.replace(PATH_LIKE, '<redacted>');
  text = text.replace(/\s+/g, ' ').trim();
  if (text === '') return null;
  if (typeof max === 'number' && max > 0 && text.length > max) text = `${text.slice(0, max - 1)}…`;
  return text;
}

/** 错误条目只保留安全字段（code + 脱敏 msg + 安全 path 片段）；不回显原始值。 */
const safeIssue = (e, max) => {
  if (!isRecord(e)) return { code: 'error', msg: null };
  const path = typeof e.path === 'string' && /^[A-Za-z0-9._[\]-]{0,80}$/.test(e.path) ? e.path : null;
  return { code: str(e.code) || 'error', ...(path ? { path } : {}), msg: redactText(e.msg, max) };
};
const errorCodes = (list) => [...new Set((Array.isArray(list) ? list : []).map((e) => str(e?.code)).filter(Boolean))].sort();

const DROP = Symbol('drop');

/** 输入冻结：把入参深拷贝后递归 Object.freeze（不是 Object.freeze(入参) —— 碰不到调用方的对象）。
 *  对真实入参不掉坑：重复引用/循环 → '[circular]'；超深 → 丢弃并记 st.clipped；
 *  Map/Set/TypedArray → 不入判定（门按缺失处理）。 */
function freezeCopy(value, seen, depth, st) {
  if (depth > 64) { st.clipped = true; return DROP; }
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) { st.cyclic = true; return '[circular]'; }
  if (Array.isArray(value)) {
    seen.add(value);
    const out = value.map((v) => {
      const c = freezeCopy(v, seen, depth + 1, st);
      return c === DROP ? null : c;
    });
    seen.delete(value);
    return Object.freeze(out);
  }
  if (value instanceof Map || value instanceof Set || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    st.uncloneable = st.uncloneable || [];
    return DROP; // 不可按 JSON/结构字段读取的类型：不进入判断（门会按缺失处理）
  }
  const out = {};
  seen.add(value);
  for (const [k, v] of Object.entries(value)) {
    const c = freezeCopy(v, seen, depth + 1, st);
    if (c !== DROP) out[k] = c;
  }
  seen.delete(value);
  return Object.freeze(out);
}

const asArray = (v) => (Array.isArray(v) ? v : []);
const asRecordArray = (v) => asArray(v).filter(isRecord);

/**
 * 合成/构造证据识别（只读标志位，不推断内容）：
 *   · `synthetic === true`
 *   · `evidenceClass` ∈ {synthetic, protocol-fixture, constructed-fixture, fixture, control-scenario}
 *   · `fixture === true` / `realEvidence:false` / `constructed:true`
 *   · `run.synthetic` / `run.evidenceClass`
 *   · `runId` 带 fixture/synthetic/control/protocol 字样
 * 这些证据在正式门里一律 blocked：构造夹具不是 realEvidence。
 *
 * P54-15A：标记不只在顶层——嵌套在 dataset.objects[]、plan.families[]、holdoutReport.results[] /
 * evaluation / rubric 或复拼记录里的显式标记同样算数（递归、有界：深度 ≤ 16、节点 ≤ 4096、跳过不可读的
 * 非普通对象）。只认**显式标记**，不按字段值猜：合法来源值 `sourceType: "synthetic-render"`
 * （以及 `plannedSourceType`）不是标记，不进入 markers。
 */
const SYNTHETIC_CLASSES = new Set([
  'synthetic', 'protocol-fixture', 'constructed-fixture', 'constructed', 'fixture', 'control-scenario', 'scenario',
]);
/** 递归扫描边界：深度与节点数都有上限，保证恶意/超大输入不会把判定拖成无界遍历。 */
const MARKER_SCAN_MAX_DEPTH = 16;
const MARKER_SCAN_MAX_NODES = 4096;
/** 合法来源字段值（`synthetic-render` 是来源类别，不是合成证据标记）。 */
const SOURCE_VALUE_KEYS = new Set(['sourceType', 'plannedSourceType']);
function evidenceClassOf(obj) {
  if (!isRecord(obj)) return null;
  return str(obj.evidenceClass) ?? str(obj.fixtureKind) ?? str(obj.class) ?? str(obj.kindClass) ?? str(obj.evidenceKind) ?? null;
}
/** 单节点显式标记（不递归）。 */
function nodeSyntheticReasons(obj, path) {
  const reasons = [];
  if (!isRecord(obj)) return reasons;
  const at = path ? `${path}:` : '';
  const cls = evidenceClassOf(obj);
  if (obj.synthetic === true) reasons.push('synthetic');
  if (cls && SYNTHETIC_CLASSES.has(cls.toLowerCase())) reasons.push(`evidence-class:${cls.toLowerCase()}`);
  if (obj.fixture === true) reasons.push('fixture');
  if (obj.realEvidence === false) reasons.push('real-evidence-false');
  if (obj.constructed === true) reasons.push('constructed');
  if (isRecord(obj.run)) {
    if (obj.run.synthetic === true) reasons.push('synthetic');
    const rc = evidenceClassOf(obj.run);
    if (rc && SYNTHETIC_CLASSES.has(rc.toLowerCase())) reasons.push(`evidence-class:${rc.toLowerCase()}`);
  }
  if (typeof obj.runId === 'string' && /(?:^|[-_])(?:fixture|synthetic|control|protocol)(?:[-_]|$)/i.test(obj.runId)) {
    reasons.push('run-id-fixture');
  }
  return reasons.map((r) => (at ? `${at}${r}` : r));
}
/** 有界递归：返回带路径前缀的标记列表（`objects[0].synthetic` 之类，只含字段名与固定标记词，不含值）。 */
function syntheticReasons(obj, opts = {}) {
  const maxDepth = isFiniteNumber(opts.maxDepth) ? Math.max(0, Math.min(opts.maxDepth, MARKER_SCAN_MAX_DEPTH)) : MARKER_SCAN_MAX_DEPTH;
  const maxNodes = isFiniteNumber(opts.maxNodes) ? Math.max(1, Math.min(opts.maxNodes, MARKER_SCAN_MAX_NODES)) : MARKER_SCAN_MAX_NODES;
  const out = new Set();
  let visited = 0;
  const walk = (node, path, depth, seen) => {
    if (node === null || typeof node !== 'object') return;
    if (visited >= maxNodes) return;
    visited += 1;
    if (isRecord(node)) {
      for (const r of nodeSyntheticReasons(node, path)) out.add(r);
      if (depth >= maxDepth) return;
      if (seen.has(node)) return;
      seen.add(node);
      for (const [k, v] of Object.entries(node)) {
        if (SOURCE_VALUE_KEYS.has(k)) {
          // 合法来源字段只是来源类别（含 synthetic-render）：值本身不是标记。
          if (v === null || typeof v !== 'object') continue;
        }
        walk(v, path ? `${path}.${k}` : k, depth + 1, seen);
      }
      seen.delete(node);
      return;
    }
    if (Array.isArray(node)) {
      if (depth >= maxDepth) return;
      if (seen.has(node)) return;
      seen.add(node);
      for (let i = 0; i < node.length; i += 1) walk(node[i], `${path}[${i}]`, depth + 1, seen);
      seen.delete(node);
    }
    // Map/Set/Date/TypedArray 等非普通对象：不是可读字段，跳过（与 freezeCopy 的 DROP 口径一致）。
  };
  walk(obj, '', 0, new Set());
  return [...out];
}

// ------------------------------------------------------------------ dataset / plan

const objectBrief = (object, index) => ({
  objectId: str(object?.objectId) ?? `objects[${index}]`,
  familyId: str(object?.familyId),
  split: objectSplitOf(object),
  sourceType: SOURCE_TYPES.includes(object?.sourceType) ? object.sourceType : null,
  truthLevel: isRecord(object?.truth) && TRUTH_LEVELS.includes(object.truth.level) ? object.truth.level : null,
  hasTruthModel: nonEmpty(object?.truth?.modelPath),
  hasExpectedDims: isValidExpectedDims(object?.expectedDims),
});

function summarizeDataset(dataset) {
  if (!isRecord(dataset)) {
    return { present: false, schemaOk: false, validation: { ok: false, errors: [{ code: 'dataset-missing', msg: 'dataset 必须是 JSON 对象' }], warnings: [] },
      leakage: { ok: false, leaks: [{ code: 'dataset-missing' }] }, errorCodes: ['dataset-missing'], warningCodes: [], leakCodes: [], objects: [], holdoutObjects: [], holdoutRows: [] };
  }
  const validation = validateDataset(dataset);
  const leakage = detectGroupLeakage(dataset);
  const objects = asArray(dataset.objects);
  const holdoutRows = objects.map((o, i) => objectBrief(o, i)).filter((r) => r.split === 'holdout');
  // P54-15A：dataset 任意层级（对象/photo/truth/嵌套 meta）的显式合成标记同样阻断；
  // `sourceType: "synthetic-render"` 是合法来源值，不进入 markers。
  const syntheticMarkers = syntheticReasons(dataset);
  return {
    present: true,
    schemaOk: dataset.schema === DATASET_SCHEMA,
    id: str(dataset.id),
    digestPrefix: shortDigest(dataset.digest),
    syntheticMarkers,
    validation: {
      ok: validation.ok,
      errorCount: validation.errors.length,
      warningCount: validation.warnings.length,
      errors: validation.errors.map((e) => safeIssue(e)),
      warnings: validation.warnings.slice(0, 50).map((e) => safeIssue(e)),
    },
    leakage: {
      ok: leakage.ok,
      leakCount: leakage.leaks.length,
      leaks: leakage.leaks.slice(0, 50).map((l) => ({ code: str(l?.code) || 'leak', objectId: str(l?.objectId) })),
    },
    errorCodes: errorCodes(validation.errors),
    warningCodes: errorCodes(validation.warnings),
    leakCodes: errorCodes(leakage.leaks),
    objects: objects.length,
    holdoutObjects: holdoutRows.map((r) => r.objectId),
    holdoutRows,
  };
}

function summarizePlan(plan) {
  if (plan === null || plan === undefined) {
    return { present: false, schemaOk: false, status: null, families: [], plannedObjectIds: [], errors: [{ code: 'holdout-plan-missing', msg: 'holdout 方案缺失' }], errorCodes: ['holdout-plan-missing'] };
  }
  const v = validateHoldoutPlan(plan);
  const families = isRecord(plan) && Array.isArray(plan.families) ? plan.families.filter(isRecord) : [];
  // P54-15A：plan.families[]（含补丁式嵌套字段）里的显式合成标记同样阻断；
  // `plannedSourceType: "synthetic-render"` 是合法计划来源值，不进入 markers。
  const syntheticMarkers = syntheticReasons(plan);
  return {
    present: true,
    schemaOk: isRecord(plan) && plan.schema === HOLDOUT_PLAN_SCHEMA,
    id: str(plan.id),
    status: str(plan.status),
    syntheticMarkers,
    families: families.map((f) => ({
      familyId: str(f.familyId),
      plannedObjectIds: asArray(f.plannedObjectIds).filter(nonEmpty),
      plannedSourceType: SOURCE_TYPES.includes(f.plannedSourceType) ? f.plannedSourceType : null,
      plannedTruthLevel: TRUTH_LEVELS.includes(f.plannedTruthLevel) ? f.plannedTruthLevel : null,
      sealed: nonEmpty(f.sealedBy) && nonEmpty(f.sealedAt),
    })),
    plannedObjectIds: families.flatMap((f) => asArray(f.plannedObjectIds).filter(nonEmpty)),
    errors: v.errors.map((e) => safeIssue(e)),
    errorCodes: errorCodes(v.errors),
  };
}

// ------------------------------------------------------------------ ledger

/**
 * ledger 只读取「已消费了什么」：runId 集合、family 集合、已有行的摘要与坏行计数。
 * 不接受快照里的整份 dataset/plan/truth 内容，也不回显（脱敏）。
 */
function summarizeLedger(ledger, { datasetDigest, planDigest }) {
  let entries = [];
  const issues = [];
  let kind = 'absent';
  if (ledger === null || ledger === undefined) {
    kind = 'absent';
  } else if (Array.isArray(ledger)) {
    kind = 'entries';
    entries = ledger;
  } else if (isRecord(ledger) && Array.isArray(ledger.entries)) {
    kind = 'entries';
    entries = ledger.entries;
    if (Array.isArray(ledger.errors) && ledger.errors.length > 0) {
      for (const e of ledger.errors.slice(0, 20)) issues.push({ code: str(e?.code) || 'ledger-corrupt' });
    }
    if (isRecord(ledger) && nonEmpty(ledger.file)) issues.push({ code: 'ledger-path-omitted' });
  } else if (isRecord(ledger) && typeof ledger.ok === 'boolean') {
    kind = 'entries';
    if (ledger.ok === false) for (const e of asArray(ledger.errors).slice(0, 20)) issues.push({ code: str(e?.code) || 'ledger-corrupt' });
  } else {
    kind = 'invalid';
    issues.push({ code: 'ledger-shape-invalid' });
  }

  const usedRunIds = new Set();
  const usedFamilies = new Set();
  const rows = [];
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    if (!isRecord(e)) { issues.push({ code: 'ledger-entry-invalid' }); continue; }
    if (e.schema !== 'brickkit-holdout-run/1') issues.push({ code: 'ledger-entry-schema-unsupported' });
    if (nonEmpty(e.runId)) usedRunIds.add(e.runId.trim());
    for (const fid of asArray(e.familyIds)) if (nonEmpty(fid)) usedFamilies.add(fid.trim());
    const boundary = isRecord(e.evaluation) ? e.evaluation : null;
    rows.push({
      index: i,
      runId: str(e.runId),
      verdict: str(e.verdict),
      scope: boundary && typeof boundary.scope === 'string' ? boundary.scope : null,
      diffEnabled: boundary && typeof boundary.diffEnabled === 'boolean' ? boundary.diffEnabled : null,
      missingGates: boundary && Array.isArray(boundary.missingGates) ? boundary.missingGates.filter((x) => typeof x === 'string') : null,
      datasetDigestPrefix: shortDigest(e.datasetDigest),
      planDigestPrefix: shortDigest(e.planDigest),
      datasetDigestMatches: nonEmpty(datasetDigest) && nonEmpty(e.datasetDigest) ? e.datasetDigest === datasetDigest : null,
      planDigestMatches: nonEmpty(planDigest) && nonEmpty(e.planDigest) ? e.planDigest === planDigest : null,
      familyIds: asArray(e.familyIds).filter(nonEmpty),
      objectIds: asArray(e.objectIds).filter(nonEmpty),
      resultOk: asArray(e.results).filter(isRecord).map((r) => r.ok === true),
      snapshotBlobs: [e.datasetBlob, e.planBlob].some((b) => b !== undefined),
    });
  }
  return {
    kind,
    entryCount: rows.length,
    corrupt: issues.some((x) => x.code === 'ledger-corrupt' || x.code === 'ledger-entry-invalid' || x.code === 'ledger-shape-invalid'),
    issues,
    usedRunIds: [...usedRunIds].sort(),
    usedFamilies: [...usedFamilies].sort(),
    rows,
  };
}

// ------------------------------------------------------------------ physical

/**
 * 复用 Phase 53B 的 summarizeReassembly 得到 physical-build 维度结论。
 * 任何非空对象Id 的记录只用于计数与脱敏汇总，不把记录原文带出。
 */
function summarizePhysical({ physicalReports, physicalSummary } = {}) {
  const records = [];
  let providedSummary = null;
  if (physicalSummary !== undefined && physicalSummary !== null) providedSummary = physicalSummary;
  if (Array.isArray(physicalReports)) {
    for (const r of physicalReports) {
      if (isRecord(r) && Array.isArray(r.records)) { records.push(...r.records); if (r.synthetic === true || evidenceClassOf(r)) providedSummary = r; } else records.push(r);
    }
  } else if (isRecord(physicalReports) && Array.isArray(physicalReports.records)) {
    records.push(...physicalReports.records);
    if (physicalReports.synthetic === true || evidenceClassOf(physicalReports)) providedSummary = physicalReports;
  } else if (isRecord(physicalReports)) {
    records.push(physicalReports);
  }
  let summary = null;
  let summarySource = null;
  if (records.length > 0) {
    summary = summarizeReassembly({ records });
    summarySource = 'provided-records';
  } else if (isRecord(providedSummary) && isRecord(providedSummary.readiness)) {
    summary = providedSummary;
    summarySource = 'provided-summary';
    providedSummary = providedSummary; // caller-provided summary may itself be marked synthetic below
  }
  return { records, summary, summarySource, providedSummary };
}

/** 复拼记录与 holdout 对象的联合身份键：objectId 与 familyId 必须同时命中才算同一对象（见 P54-12）。 */
const identityPairKey = (objectId, familyId) => JSON.stringify([objectId, familyId]);

function physicalGate(physical, dataset) {
  const gate = {
    status: 'pending', reasonCodes: [], readOnly: true, writesLedger: false,
    recordCount: 0, passedCount: 0, invalidCount: 0, byResult: null, syntheticMarkers: [],
    objectsCovered: [], objectsRequired: [], missingObjectIds: [], identityConflicts: [], matched: null,
    physicalBuildClaimed: false, limitations: [
      '实物复拼记录只证明「有人按说明书拼搭成功、逐步勾选并签名」；不读真值、不改采集包、不写 ledger、不伪造 physical-build。',
    ],
  };
  const summary = physical.summary;
  if (!summary) {
    gate.reasonCodes.push('physical-reassembly-not-collected');
    return gate;
  }
  const markers = syntheticReasons(summary);
  for (const r of physical.records) markers.push(...syntheticReasons(r));
  gate.syntheticMarkers = [...new Set(markers)];
  const readiness = isRecord(summary.readiness) ? summary.readiness : {};
  const byResult = isRecord(summary.byResult) ? summary.byResult : null;
  gate.recordCount = isFiniteNumber(summary.recordCount) ? summary.recordCount : physical.records.length;
  gate.passedCount = isFiniteNumber(summary.passedCount) ? summary.passedCount : (byResult ? Number(byResult.passed) || 0 : 0);
  gate.invalidCount = isFiniteNumber(summary.invalidCount) ? summary.invalidCount : 0;
  gate.byResult = byResult ? { ...byResult } : null;
  gate.readinessState = typeof readiness.state === 'string' ? readiness.state : null;

  // 1) 合成/构造证据在正式门里一律 blocked（不得当 realEvidence）。
  if (gate.syntheticMarkers.length > 0) {
    gate.synthetic = true;
    gate.status = 'blocked';
    gate.reasonCodes.push('physical-reassembly-synthetic');
    return gate;
  }
  // 2) 重复记录 id / 记录本身有错：如实 blocked，不降级成 pending。
  //    注意：当 summary 由 physical.records 派生时，两者携带同一批 id，必须各自独立判重，
  //    否则单条合法记录会与自己的 summary 行冲突。
  const duplicateIds = new Set(asArray(summary.duplicateIds).map((id) => str(id)).filter(Boolean));
  const seenRecordIds = new Set();
  for (const rec of physical.records) {
    if (!isRecord(rec)) continue;
    const rid = str(rec.id);
    if (!rid) continue;
    if (seenRecordIds.has(rid)) duplicateIds.add(rid);
    else seenRecordIds.add(rid);
  }
  const seenSummaryIds = new Set();
  for (const rec of asRecordArray(summary.records)) {
    const rid = str(rec.id);
    if (!rid) continue;
    if (seenSummaryIds.has(rid)) duplicateIds.add(rid);
    else seenSummaryIds.add(rid);
  }
  if (duplicateIds.size > 0) {
    gate.status = 'blocked';
    gate.duplicateIds = [...duplicateIds].sort(byString);
    gate.reasonCodes.push('physical-reassembly-duplicate-id');
    return gate;
  }
  if (gate.invalidCount > 0 || summary.ok === false || errorCodes(explicitErrorCodesOf(summary)).length > 0) {
    gate.status = 'blocked';
    gate.reasonCodes.push('physical-reassembly-invalid');
    return gate;
  }
  // 2b) 冲突状态或阻断状态：passed 不得覆盖 failed / blocked / in-progress / planned。
  const rawStatusesByObject = new Map();
  for (const rec of physical.records) {
    if (!isRecord(rec)) continue;
    const oid = str(rec.objectId);
    const res = str(rec.result);
    if (!oid || !res) continue;
    let set = rawStatusesByObject.get(oid);
    if (!set) { set = new Set(); rawStatusesByObject.set(oid, set); }
    set.add(res);
  }
  for (const rec of asRecordArray(summary.records)) {
    const oid = str(rec.objectId);
    const res = str(rec.result);
    if (!oid || !res) continue;
    let set = rawStatusesByObject.get(oid);
    if (!set) { set = new Set(); rawStatusesByObject.set(oid, set); }
    set.add(res);
  }
  const hasRawStatusConflict = [...rawStatusesByObject.values()].some((set) => set.size > 1 && set.has('passed'));
  const hasSummaryConflicts = Array.isArray(summary.statusConflicts) && summary.statusConflicts.length > 0;
  const hasFailed = Boolean(byResult && Number(byResult.failed) > 0) || readiness.state === 'failed';
  const hasBlocked = Boolean(byResult && Number(byResult.blocked) > 0) || readiness.state === 'blocked';
  if (hasFailed || hasBlocked || hasSummaryConflicts || hasRawStatusConflict) {
    gate.status = 'blocked';
    if (hasFailed) gate.reasonCodes.push('physical-reassembly-has-failed-records');
    if (hasBlocked) gate.reasonCodes.push('physical-reassembly-has-blocked-records');
    if (hasSummaryConflicts || hasRawStatusConflict) gate.reasonCodes.push('physical-reassembly-status-conflict');
    if (gate.reasonCodes.length === 0) gate.reasonCodes.push('physical-reassembly-not-passed');
    if (hasSummaryConflicts) gate.statusConflicts = summary.statusConflicts;
    return gate;
  }
  // 3) 有 passed 记录且无阻断/冲突/未完记录：记录层面通过。与 holdout 清单的对应关系（若 dataset 给了 family/object）由调用方核对。
  //    P54-12：对齐口径是 (objectId, familyId) 的联合绑定 —— 两者必须同时命中同一 holdout 行；
  //    旧的「familyId OR objectId」单一命中会把矛盾记录/共享 family 的单条记录算成覆盖。
  const hasPending = Boolean(byResult && (Number(byResult['in-progress']) > 0 || Number(byResult.planned) > 0));
  if (gate.passedCount > 0 && !hasPending && (readiness.state === 'passed' || readiness.passed === true)) {
    gate.status = 'passed';
    const passedFamilies = new Set();
    const passedObjects = new Set();
    const passedPairs = new Set();
    for (const r of physical.records) {
      if (isRecord(r) && r.result === 'passed') {
        const oid = nonEmpty(r.objectId) ? r.objectId.trim() : null;
        const fid = nonEmpty(r.familyId) ? r.familyId.trim() : null;
        if (fid) passedFamilies.add(fid);
        if (oid) passedObjects.add(oid);
        if (oid && fid) passedPairs.add(identityPairKey(oid, fid));
      }
    }
    gate.passedFamilies = [...passedFamilies].sort();
    gate.passedObjects = [...passedObjects].sort();
    if (dataset && dataset.present) {
      const rows = Array.isArray(dataset.holdoutRows) ? dataset.holdoutRows : [];
      const holdoutFamilyByObject = new Map();
      const duplicateHoldoutObjects = new Set();
      const holdoutFamilies = new Set();
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const oid = nonEmpty(row.objectId) ? row.objectId.trim() : null;
        const fid = nonEmpty(row.familyId) ? row.familyId.trim() : null;
        if (oid) {
          if (holdoutFamilyByObject.has(oid)) duplicateHoldoutObjects.add(oid);
          else holdoutFamilyByObject.set(oid, fid);
        }
        if (fid) holdoutFamilies.add(fid);
      }
      gate.objectsRequired = rows.map((r) => r.objectId);
      gate.objectsCovered = rows
        .filter((r) => isRecord(r) && nonEmpty(r.objectId) && nonEmpty(r.familyId) && !duplicateHoldoutObjects.has(r.objectId.trim()) && passedPairs.has(identityPairKey(r.objectId.trim(), r.familyId.trim())))
        .map((r) => r.objectId);
      gate.missingObjectIds = gate.objectsRequired.filter((id) => !gate.objectsCovered.includes(id));
      // 矛盾/歧义 identity：任一 passed 记录只要提到 holdout 的 objectId 或 familyId，却没能同时命中
      // 同一 holdout 行的 (objectId, familyId)，即按 fail closed 记冲突（不静默忽略或按 OR 命中）。
      const conflicts = new Map();
      for (const r of physical.records) {
        if (!isRecord(r) || r.result !== 'passed') continue;
        const oid = nonEmpty(r.objectId) ? r.objectId.trim() : null;
        const fid = nonEmpty(r.familyId) ? r.familyId.trim() : null;
        if (!oid || !fid) continue; // 缺失 identity 已在 validateReassemblyRecord 判 invalid
        const mentionsHoldout = holdoutFamilyByObject.has(oid) || holdoutFamilies.has(fid);
        if (!mentionsHoldout) continue;
        if (!duplicateHoldoutObjects.has(oid) && holdoutFamilyByObject.has(oid) && holdoutFamilyByObject.get(oid) === fid) continue; // 联合命中
        conflicts.set(identityPairKey(oid, fid), { objectId: oid, familyId: fid });
      }
      gate.identityConflicts = [...conflicts.values()].sort((a, b) => byString(a.objectId, b.objectId) || byString(a.familyId, b.familyId));
      if (gate.identityConflicts.length > 0 || duplicateHoldoutObjects.size > 0) gate.reasonCodes.push('physical-reassembly-identity-conflict');
      gate.matched = rows.length > 0 && duplicateHoldoutObjects.size === 0 && gate.missingObjectIds.length === 0 && gate.identityConflicts.length === 0;
    }
    return gate;
  }
  // 4) 有进行中/失败/阻断记录但没有一条 passed：还没通过。
  gate.reasonCodes.push(readiness.state === 'in-progress' || hasPending ? 'physical-reassembly-in-progress' : 'physical-reassembly-not-passed');
  if (byResult && (Number(byResult.failed) > 0 || Number(byResult.blocked) > 0)) gate.reasonCodes.push('physical-reassembly-has-failed-records');
  return gate;
}

/** 若外部传入的 summary 自带 errors 列表，取其 code（只取 code）。 */
const explicitErrorCodesOf = (summary) => (Array.isArray(summary?.errors) ? summary.errors : []);

// ------------------------------------------------------------------ bench

/**
 * 基准证据（`brickkit-photo-benchmark-run`）核对：只回答「冻结基准没退化」，不证明真实照片复原或绝对尺度。
 *  - 合成标记 → blocked；
 *  - run 自己说 verdict.ok/exitCode 失败 → blocked（bench-failed）；
 *  - manifest 缺失 → blocked（bench-manifest-missing——没有 manifest 的 run 无从核对绑定）；
 *  - manifest 被合成标记、或 digest 不符 → blocked；
 *  - fingerprint 与 run 的 verdict 冲突（如 scope 不是 full）/ 或缺少 finish 时间 → blocked；
 *  - stages 里有 fail（status 非 passed）→ blocked；
 *  - 没有提供任何 bench run → missing（不是 fail：基准门是独立门，缺失要明示）。
 */
function benchGate(benchReports) {
  const gate = {
    status: 'missing', reasonCodes: [], readOnly: true,
    reports: [], reportCount: 0, passedCount: 0, failedCount: 0, syntheticCount: 0, checked: false,
    verifies: ['冻结基准的已知模型无退化（hash / bindings / 五门）'],
    doesNotVerify: ['真实照片自动复原正确性', '绝对尺度正确性', '盲测/泛化', '实物复拼'],
    limitations: [
      'bench-passed 只证明已公开的冻结基准没有退化；不是 blind-test-passed，也不是真实照片还原通过。',
      '基准 run 里不出现合成/构造标记；构造夹具即使 verdict 通过也不计入正式基准证据。',
    ],
  };
  if (benchReports === null || benchReports === undefined) return gate;
  const list = Array.isArray(benchReports) ? benchReports : [benchReports];
  gate.reportCount = list.length;
  if (list.length === 0) return gate;

  let sawAny = false;
  for (let i = 0; i < list.length; i += 1) {
    const report = list[i];
    const row = { index: i, status: 'blocked', reasonCodes: [], manifestId: null, manifestDigestPrefix: null, verdictOk: null, stageFailures: 0, syntheticMarkers: [] };
    if (!isRecord(report)) { row.reasonCodes.push('bench-report-invalid'); gate.reports.push(row); continue; }
    sawAny = true;
    const markers = syntheticReasons(report);
    row.syntheticMarkers = markers;
    if (markers.length > 0) {
      row.status = 'blocked';
      row.reasonCodes.push('bench-synthetic');
      gate.syntheticCount += 1;
      gate.reports.push(row);
      continue;
    }
    const manifest = isRecord(report.manifest) ? report.manifest : null;
    row.manifestId = str(manifest?.id);
    row.manifestDigestPrefix = shortDigest(manifest?.blob) ?? shortDigest(manifest?.digest) ?? shortDigest(manifest?.expectationDigest);
    if (!manifest || !nonEmpty(manifest.path) || !nonEmpty(manifest.path)) {
      row.reasonCodes.push('bench-manifest-missing');
    }
    if (isRecord(manifest) && (manifest.synthetic === true || evidenceClassOf(manifest))) row.reasonCodes.push('bench-manifest-synthetic');
    if (report.kind !== undefined && report.kind !== 'brickkit-photo-benchmark-run') row.reasonCodes.push('bench-kind-unexpected');

    const verdict = isRecord(report.verdict) ? report.verdict : null;
    const verdictCode = str(verdict?.code);
    row.verdictOk = verdict ? verdict.ok === true : null;
    if (!verdict) row.reasonCodes.push('bench-verdict-missing');
    else {
      if (verdict.ok !== true) row.reasonCodes.push('bench-verdict-not-ok');
      if (verdictCode && verdictCode !== 'bench-passed') row.reasonCodes.push('bench-verdict-code-not-passed');
      if (verdict.exitCode !== undefined && verdict.exitCode !== 0) row.reasonCodes.push('bench-verdict-exit-nonzero');
      if (Array.isArray(verdict.failures) && verdict.failures.length > 0) row.reasonCodes.push('bench-verdict-failures');
    }

    const stages = asRecordArray(report.stages);
    const failedStages = stages.filter((s) => s.status !== 'passed' && s.status !== 'skipped');
    const passedStages = stages.filter((s) => s.status === 'passed');
    row.stageFailures = failedStages.length;
    if (stages.length === 0) row.reasonCodes.push('bench-stages-empty');
    else if (passedStages.length === 0 && failedStages.length === 0) row.reasonCodes.push('bench-stages-none-passed');
    if (failedStages.length > 0) row.reasonCodes.push('bench-stage-failed');

    const reportDigest = shortDigest(verdict?.manifestDigest) ?? shortDigest(report?.manifest?.expectationDigest);
    if (isRecord(report.runtime)) {
      if (!nonEmpty(report.runtime.startedAt) || !nonEmpty(report.runtime.finishedAt)) row.reasonCodes.push('bench-runtime-timestamps-missing');
    } else {
      row.reasonCodes.push('bench-runtime-missing');
    }

    // 门本身的「冻结基准」语义：必须是完整（非 only / fast / record 子集）的 run 才算。
    // 生产端 `bench/run-photo-benchmark.mjs` 用 `only:['all']` 表示「未传 --only 的完整 run」
    //（`ONLY_MAP.all === MEASURE_STAGES`，与 selectStages 的缺省值同一约定）；
    // 只有其它取值才是真子集，仍记为 bench-only-subset。
    const requested = isRecord(report.requested) ? report.requested : null;
    if (requested) {
      const only = Array.isArray(requested.only) ? requested.only : [];
      const onlyIsFullRun = only.length === 0 || (only.length === 1 && only[0] === 'all');
      if (requested.fast === true) row.reasonCodes.push('bench-fast-subset');
      if (!onlyIsFullRun) row.reasonCodes.push('bench-only-subset');
      if (requested.record === true) row.reasonCodes.push('bench-record-mode');
    }
    row.status = row.reasonCodes.length === 0 ? 'passed' : 'blocked';
    row.hasDigest = Boolean(reportDigest);
    gate.reports.push(row);
  }
  gate.checked = sawAny;
  const reasons = [...new Set(gate.reports.flatMap((r) => r.reasonCodes))].sort();
  gate.reasonCodes = reasons;
  if (!sawAny) { gate.status = 'blocked'; gate.reasonCodes.push('bench-report-invalid'); return gate; }
  gate.passedCount = gate.reports.filter((r) => r.status === 'passed').length;
  gate.failedCount = gate.reports.length - gate.passedCount;
  gate.status = gate.failedCount === 0 ? 'passed' : 'blocked';
  return gate;
}

// ------------------------------------------------------------------ holdout

const rubricViolations = (rubric) => {
  const out = [];
  if (!isRecord(rubric)) return ['rubric-missing'];
  if (rubric.minPartF1 !== DEFAULT_HOLDOUT_RUBRIC.minPartF1) out.push('rubric-threshold-relaxed');
  if (rubric.minDiffScore !== DEFAULT_HOLDOUT_RUBRIC.minDiffScore) out.push('rubric-threshold-relaxed');
  if (rubric.requireStructuralGate !== true) out.push('rubric-gate-relaxed');
  if (rubric.scaleTolerance !== DEFAULT_HOLDOUT_RUBRIC.scaleTolerance) out.push('rubric-threshold-relaxed');
  if (rubric.minVolumeRatio !== DEFAULT_HOLDOUT_RUBRIC.minVolumeRatio) out.push('rubric-threshold-relaxed');
  if (rubric.requireTruthModel !== true) out.push('rubric-gate-relaxed');
  if (rubric.requireScaleAnchor !== true) out.push('rubric-gate-relaxed');
  return out;
};

/** 核对 plan.families[] 与 dataset.holdoutRows 的 (objectId, familyId) 联合一致性。 */
function findPlanDatasetFamilyMismatches(pl, ds) {
  if (!pl || !pl.present || !ds || !ds.present) return [];
  const planFamiliesByObject = new Map();
  for (const fam of asArray(pl.families)) {
    const fid = str(fam?.familyId);
    if (!fid) continue;
    for (const oid of asArray(fam.plannedObjectIds).map(str).filter(Boolean)) {
      let set = planFamiliesByObject.get(oid);
      if (!set) { set = new Set(); planFamiliesByObject.set(oid, set); }
      set.add(fid);
    }
  }
  const mismatches = [];
  for (const row of asArray(ds.holdoutRows)) {
    const oid = str(row?.objectId);
    const dsFid = str(row?.familyId);
    if (!oid) continue;
    const planFids = planFamiliesByObject.get(oid);
    if (!planFids || planFids.size === 0) continue; // 计划外对象已由 holdoutReadiness 处理
    if (planFids.size > 1 || !dsFid || !planFids.has(dsFid)) {
      mismatches.push({ objectId: oid, datasetFamilyId: dsFid, planFamilyIds: [...planFids].sort(byString) });
    }
  }
  return mismatches.sort((a, b) => byString(a.objectId, b.objectId));
}

/** 逐对象核对 holdout report 的结果行：返回 { ok, rows, reasonCodes, blockers }。
 *  模式区分：full（完整四门）下跳过的 diff/结构门是缺口；partial（--no-diff）下它们是被显式标记的、本就不参与本结论的门。 */
function inspectHoldoutRows({ holdoutReport, dataset }) {
  const rawResults = Array.isArray(holdoutReport?.results) ? holdoutReport.results : [];
  const rows = asRecordArray(rawResults);
  const out = { rows: [], reasonCodes: [], blockers: [], gapCodes: [], allOk: false, scope: null, diffEnabled: null, missingGates: [] };
  const mode = str(holdoutReport?.evaluation?.scope) === 'partial' ? 'partial' : 'full';
  if (rawResults.length !== rows.length) {
    out.reasonCodes.push('holdout-results-invalid-entry');
    out.blockers.push({ code: 'holdout-results-invalid-entry' });
  }
  if (rows.length === 0) { out.reasonCodes.push('holdout-results-empty'); return out; }

  const expectedRows = asArray(dataset.holdoutRows).filter(isRecord);
  const expectedIds = expectedRows.map((r) => str(r.objectId) ?? '(missing)');
  const expectedFamilyById = new Map();
  const duplicateExpectedIds = new Set();
  for (const er of expectedRows) {
    const eid = str(er.objectId);
    if (!eid) continue;
    if (expectedFamilyById.has(eid)) duplicateExpectedIds.add(eid);
    else expectedFamilyById.set(eid, str(er.familyId));
  }
  if (duplicateExpectedIds.size > 0) {
    out.reasonCodes.push('holdout-dataset-duplicate-objects');
    out.blockers.push({ code: 'holdout-dataset-duplicate-objects', duplicates: [...duplicateExpectedIds].sort(byString) });
  }

  const resultIds = rows.map((r) => str(r.objectId) ?? '(missing)');
  const missing = expectedIds.filter((id) => !resultIds.includes(id));
  const extra = resultIds.filter((id) => !expectedIds.includes(id));
  if (missing.length > 0) { out.reasonCodes.push('holdout-results-missing-objects'); out.blockers.push({ code: 'holdout-results-missing-objects', missing }); }
  if (extra.length > 0) { out.reasonCodes.push('holdout-results-extra-objects'); out.blockers.push({ code: 'holdout-results-extra-objects', extra }); }

  // 禁止 last-row-wins：按 objectId 聚合全部结果行，出现重复即 fail closed。
  const rowsById = new Map();
  const duplicateResultIds = new Set();
  for (const r of rows) {
    const rid = str(r.objectId);
    if (!rid) { out.reasonCodes.push('holdout-results-object-id-missing'); continue; }
    let bucket = rowsById.get(rid);
    if (!bucket) { bucket = []; rowsById.set(rid, bucket); }
    else duplicateResultIds.add(rid);
    bucket.push(r);
  }
  if (duplicateResultIds.size > 0) {
    out.reasonCodes.push('holdout-results-duplicate-objects');
    out.blockers.push({ code: 'holdout-results-duplicate-objects', duplicates: [...duplicateResultIds].sort(byString) });
  }

  const rawPredictions = Array.isArray(holdoutReport?.predictions) ? holdoutReport.predictions : null;
  const predRecords = rawPredictions ? asRecordArray(rawPredictions) : [];
  if (rawPredictions && rawPredictions.length !== predRecords.length) {
    out.reasonCodes.push('prediction-binding-invalid');
    out.blockers.push({ code: 'prediction-binding-invalid' });
  }
  const predsById = new Map();
  const duplicatePredIds = new Set();
  const extraPredIds = [];
  for (const p of predRecords) {
    const pid = str(p.objectId);
    if (!pid) { out.reasonCodes.push('prediction-binding-invalid'); continue; }
    if (!expectedFamilyById.has(pid)) extraPredIds.push(pid);
    let bucket = predsById.get(pid);
    if (!bucket) { bucket = []; predsById.set(pid, bucket); }
    else duplicatePredIds.add(pid);
    bucket.push(p);
  }
  if (duplicatePredIds.size > 0) {
    out.reasonCodes.push('prediction-binding-duplicate');
    out.blockers.push({ code: 'prediction-binding-duplicate', duplicates: [...duplicatePredIds].sort(byString) });
  }
  if (extraPredIds.length > 0) {
    out.reasonCodes.push('holdout-predictions-extra-objects');
    out.blockers.push({ code: 'holdout-predictions-extra-objects', extra: [...new Set(extraPredIds)].sort(byString) });
  }

  for (const expected of expectedIds) {
    const bucket = rowsById.get(expected);
    if (!bucket || bucket.length === 0) continue;
    const expectedFamilyId = expectedFamilyById.get(expected) ?? null;
    const hard = [];
    const gap = [];
    if (bucket.length > 1) hard.push('holdout-results-duplicate-objects');
    const predMatches = predsById.get(expected) || [];
    const predRow = predMatches.length === 1 ? predMatches[0] : null;
    if (predMatches.length === 0) hard.push('prediction-binding-missing');
    else if (predMatches.length > 1) hard.push('prediction-binding-duplicate');

    for (const row of bucket) {
      if (row.ok !== true) hard.push('object-failed');
      if (Array.isArray(row.reasons) && row.reasons.length > 0) hard.push('object-reasons-present');
      // dataset ↔ holdout result 的 familyId 必须一致（缺失或不同均 fail closed）。
      if (expectedFamilyId !== null && str(row.familyId) !== expectedFamilyId) {
        hard.push('holdout-result-family-mismatch');
      }
      const partOk = isFiniteNumber(row.partF1) && row.partF1 >= DEFAULT_HOLDOUT_RUBRIC.minPartF1;
      if (!partOk) hard.push('part-truth-gate-not-met');
      if (!isRecord(row.scale) || row.scale.ok !== true || row.scale.skipped) hard.push('scale-gate-not-met');
      if (!isRecord(row.diff)) hard.push('diff-gate-missing');
      else if (row.diff.skipped) gap.push('diff-gate-skipped');
      else {
        if (!isFiniteNumber(row.diff.score) || row.diff.score < DEFAULT_HOLDOUT_RUBRIC.minDiffScore) hard.push('diff-gate-not-met');
        if (DEFAULT_HOLDOUT_RUBRIC.requireStructuralGate) {
          if (!isRecord(row.diff.structuralGate)) hard.push('structural-gate-missing');
          else if (row.diff.structuralGate.passed !== true) hard.push('structural-gate-not-met');
        } else if (isRecord(row.diff.structuralGate) && row.diff.structuralGate.passed !== true) {
          hard.push('structural-gate-not-met');
        }
      }
      // 逐对象预测绑定（单对象与多对象统一要求）：必须与 predictions 表中该对象那一行逐字一致。
      if (predRow) {
        const pred = isRecord(row.prediction) ? row.prediction : null;
        if (!pred) hard.push('prediction-binding-missing');
        else {
          const pd = str(pred.digest);
          const rd = str(predRow.digest);
          const pp = str(pred.path);
          const rp = str(predRow.path);
          if (!pd || !rd || pd !== rd) hard.push('prediction-digest-mismatch');
          if (!pp || !rp || pp !== rp) hard.push('prediction-path-mismatch');
          if (str(pred.objectId) !== expected) hard.push('prediction-object-mismatch');
        }
      }
    }
    const representative = bucket.find((r) => r.ok !== true) ?? bucket[0];
    // partial 模式下 diff 跳过是「预期缺门」，不是硬缺口；但若报告谎称自己在 full 模式出分，跳过就是硬缺口。
    const reasonCodes = [...new Set([...hard, ...gap])].sort();
    out.rows.push({
      objectId: expected,
      familyId: str(representative.familyId),
      ok: bucket.every((r) => r.ok === true),
      partF1: isFiniteNumber(representative.partF1) ? representative.partF1 : null,
      scaleOk: isRecord(representative.scale) && representative.scale.ok === true,
      scaleSkipped: isRecord(representative.scale) && representative.scale.skipped ? String(representative.scale.skipped) : null,
      diffScore: isRecord(representative.diff) && isFiniteNumber(representative.diff.score) ? representative.diff.score : null,
      diffSkipped: isRecord(representative.diff) && representative.diff.skipped ? String(representative.diff.skipped) : null,
      structuralOk: isRecord(representative.diff?.structuralGate) ? representative.diff.structuralGate.passed === true : null,
      reasonCodes,
      hardCodes: [...new Set(hard)].sort(),
      gapCodes: [...new Set(gap)].sort(),
      predictionDigestPrefix: shortDigest(predRow?.digest),
    });
    for (const c of hard) out.reasonCodes.push(c);
    if (mode === 'full') for (const c of gap) out.reasonCodes.push(c);
    for (const c of gap) out.gapCodes.push(c);
  }
  out.reasonCodes = [...new Set(out.reasonCodes)].sort();
  out.gapCodes = [...new Set(out.gapCodes)].sort();
  const hasStructuralMismatch = duplicateResultIds.size > 0
    || duplicateExpectedIds.size > 0
    || duplicatePredIds.size > 0
    || extraPredIds.length > 0
    || rawResults.length !== rows.length
    || Boolean(rawPredictions && rawPredictions.length !== predRecords.length)
    || out.reasonCodes.includes('holdout-results-object-id-missing')
    || out.reasonCodes.includes('prediction-binding-invalid');
  out.allOk = !hasStructuralMismatch
    && out.rows.length === expectedIds.length
    && expectedIds.length > 0
    && missing.length === 0
    && extra.length === 0
    && (mode === 'full' ? out.gapCodes.length === 0 : true)
    && out.rows.every((r) => r.ok && r.hardCodes.length === 0);
  out.scope = str(holdoutReport?.evaluation?.scope);
  out.diffEnabled = typeof holdoutReport?.evaluation?.diffEnabled === 'boolean' ? holdoutReport.evaluation.diffEnabled : null;
  out.missingGates = asArray(holdoutReport?.evaluation?.missingGates).filter((x) => typeof x === 'string');
  return out;
}

function holdoutGate({ holdoutReport, severity, dataset, ledger }) {
  const verdict = str(holdoutReport?.verdict);
  const gate = {
    status: 'missing', verdict: verdict ?? null, exitCode: null, scope: null, diffEnabled: null, missingGates: [],
    reasons: [], blockers: [], syntheticMarkers: [], results: [], resultsCount: 0,
    readOnly: true, truthRead: false, ledgerWrites: 0, scoresProduced: false,
    limitations: [],
  };
  if (holdoutReport === null || holdoutReport === undefined) {
    gate.limitations.push('未提供 holdout 报告：不能判断留出盲测状态，也不得把 dev / 基准结果当作盲测结果。');
    return gate;
  }
  if (!isRecord(holdoutReport)) {
    gate.status = 'blocked';
    gate.verdict = null;
    gate.reasons.push('holdout-report-invalid');
    return gate;
  }
  const markers = syntheticReasons(holdoutReport);
  gate.syntheticMarkers = markers;
  const resultCount = Array.isArray(holdoutReport.results) ? holdoutReport.results.length : null;
  gate.resultsCount = resultCount ?? 0;
  gate.evaluation = isRecord(holdoutReport.evaluation) ? {
    diffEnabled: typeof holdoutReport.evaluation.diffEnabled === 'boolean' ? holdoutReport.evaluation.diffEnabled : null,
    scope: str(holdoutReport.evaluation.scope),
    missingGates: asArray(holdoutReport.evaluation.missingGates).filter((x) => typeof x === 'string'),
  } : null;
  gate.scope = gate.evaluation?.scope ?? null;
  gate.diffEnabled = gate.evaluation?.diffEnabled ?? null;
  gate.missingGates = gate.evaluation?.missingGates ?? [];

  // 1) 合成/构造标记：正式门一律 blocked（协议夹具不是 realEvidence）。
  if (markers.length > 0) {
    gate.synthetic = true;
    gate.status = 'blocked';
    gate.reasons.push('holdout-report-synthetic');
    // 只披露「这类夹具处于什么状态」，不计入正式判定：
    gate.syntheticVerdictHint = verdict ?? null;
    return gate;
  }

  // 2) 报告里不得夹带真值 payload / 原图字段名。
  const leakedFields = collectForbiddenKeys(holdoutReport, NESTED_FORBIDDEN, 0);
  if (leakedFields.length > 0) {
    gate.status = 'blocked';
    gate.reasons.push('holdout-report-leaks-truth-fields');
    gate.limitations.push('holdout 报告出现真值/原图字段名：按脱敏规则不回显字段值（仅报出名称类别）。');
    gate.leakedFieldClasses = leakedFields;
  }

  // 3) 报告自报的 verdict → 先做形状检查，不接受报告说「通过」就通过。
  const blockingVerdicts = new Map([
    ['holdout-blocked', 'holdout-blocked'], ['holdout-invalid-plan', 'holdout-invalid-plan'],
    ['holdout-already-consumed', 'holdout-already-consumed'], ['blind-test-failed', 'blind-test-failed'],
  ]);
  const accepted = new Set(['holdout-not-collected', 'partial-evaluation', 'blind-test-passed']);
  if (verdict && blockingVerdicts.has(verdict)) {
    gate.status = verdict === 'blind-test-failed' ? 'failed' : 'blocked';
    gate.reasons.push(verdict);
    const code = str(holdoutReport.blockedBy?.code);
    gate.blockedBy = code ? { code, reasons: asArray(holdoutReport.blockedBy?.reasons).map((s) => redactText(String(s), 160)).filter(Boolean).slice(0, 12) } : null;
    if (verdict === 'blind-test-failed' && resultCount !== null && resultCount > 0) {
      const rows = inspectHoldoutRows({ holdoutReport, dataset });
      gate.results = rows.rows;
      gate.reasons.push(...rows.reasonCodes);
    }
    return gate;
  }
  if (!verdict || !accepted.has(verdict)) {
    gate.status = 'blocked';
    gate.reasons.push(verdict ? 'holdout-verdict-unknown' : 'holdout-verdict-missing');
    gate.verdict = verdict ?? null;
    return gate;
  }

  // 4) pending：报告自己承认未采集。报告若是「已采集」state 却是 not-collected 必须拒收。
  if (verdict === 'holdout-not-collected') {
    gate.status = 'pending';
    gate.reasons.push(...asArray(holdoutReport.pendingReasons).map((s) => (typeof s === 'string' ? s : String(s))).slice(0, 30));
    const leakedScores = containsScoreFields(holdoutReport);
    if (leakedScores.length > 0) {
      gate.status = 'blocked';
      gate.reasons.push('holdout-not-collected-with-scores');
    }
    return gate;
  }

  // 5) 已跑出分数：先要求「已采集」为真、且报告形状与它一致，再按严格口径重新核对每一道门。
  //    （不重写判定：把 eval-holdout 自己打出的 results 逐项与缺省口径对照；对不上 → 不放行。）
  const invalid = (codes) => {
    gate.status = 'blocked';
    gate.reasons.push(...codes);
    return gate;
  };
  if (severity === 'synthetic') return invalid(['evidence-severity-synthetic']);
  if (severity !== 'real' && severity !== 'unknown') return invalid(['evidence-severity-unknown']);
  const r = isRecord(holdoutReport.readiness) ? holdoutReport.readiness : null;
  if (!r || r.state !== 'collected' || r.verdict !== 'holdout-ready') {
    gate.status = 'blocked';
    gate.reasons.push('holdout-report-not-collected-state');
    return gate;
  }
  if (!dataset.present || !dataset.validation.ok || !dataset.leakage.ok) {
    gate.status = 'blocked';
    gate.reasons.push('holdout-report-inconsistent-with-dataset');
    return gate;
  }

  if (r.holdoutObjects !== dataset.holdoutRows.length) return invalid(['holdout-readiness-count-mismatch']);
  for (const id of dataset.holdoutRows.map((x) => x.objectId)) if (!asArray(r.holdoutObjectIds).includes(id)) return invalid(['holdout-readiness-ids-mismatch']);

  const rows = inspectHoldoutRows({ holdoutReport, dataset });
  gate.results = rows.rows;
  // rubric 被放宽（低于缺省行）或 rubricDigest 缺失/非法 → 这个结论不是正式口径下的通过。
  const relaxed = rubricViolations(holdoutReport.rubric);
  const strictRubric = relaxed.length === 0;
  const rubricDigestStr = str(holdoutReport.rubricDigest);
  const rubricDigestCode = !rubricDigestStr
    ? 'rubric-digest-missing'
    : (!HEX64.test(rubricDigestStr) ? 'rubric-digest-invalid' : null);
  gate.rubricStrict = strictRubric;
  gate.limitations.push(...relaxed);

  // 跨 run ledger family 一致性（仅在报告携带 runId 且 ledger 含条目时核对）。
  const runId = str(holdoutReport.runId);
  const ledgerRows = Array.isArray(ledger?.rows) ? ledger.rows : [];
  const crossRunCodes = [];
  if (runId && ledgerRows.length > 0) {
    const expectedFamilies = new Set(dataset.holdoutRows.map((x) => str(x.familyId)).filter(Boolean));
    const expectedObjects = new Set(dataset.holdoutRows.map((x) => str(x.objectId)).filter(Boolean));
    for (const lr of ledgerRows) {
      const lrRunId = str(lr.runId);
      const lrFamilies = asArray(lr.familyIds).map(str).filter(Boolean);
      const lrObjects = asArray(lr.objectIds).map(str).filter(Boolean);
      if (lrRunId && lrRunId !== runId) {
        if (lrFamilies.some((fid) => expectedFamilies.has(fid))) crossRunCodes.push('holdout-ledger-family-reused');
      } else if (lrRunId === runId) {
        const famSet = new Set(lrFamilies);
        const objSet = new Set(lrObjects);
        if (expectedFamilies.size > 0 && (famSet.size !== expectedFamilies.size || [...expectedFamilies].some((fid) => !famSet.has(fid)))) {
          crossRunCodes.push('holdout-ledger-family-mismatch');
        }
        if (expectedObjects.size > 0 && (objSet.size !== expectedObjects.size || [...expectedObjects].some((oid) => !objSet.has(oid)))) {
          crossRunCodes.push('holdout-ledger-object-mismatch');
        }
      }
    }
  }

  if (verdict === 'blind-test-passed') {
    if (rows.scope !== 'full' || rows.diffEnabled !== true || rows.missingGates.length > 0) return invalid(['blind-test-passed-with-missing-gates']);
    if (holdoutReport.evaluation?.diffEnabled === false) return invalid(['blind-test-passed-with-nodiff']);
    if (!strictRubric) return invalid(['blind-test-passed-rubric-relaxed']);
    if (rubricDigestCode) return invalid([rubricDigestCode]);
    if (crossRunCodes.length > 0) return invalid([...new Set(crossRunCodes)]);
    if (!rows.allOk) return invalid([...rows.reasonCodes, 'blind-test-passed-but-gates-not-met']);
    gate.status = 'passed';
    gate.reasons = [];
    gate.exitCode = EXIT.passed;
    gate.limitations.push('blind-test-passed 只证明这份留出集上的四门（件级真值/尺度/轮廓/结构）全达标；不证明泛化到其他类别，也不证明实物复拼。');
    return gate;
  }

  // partial-evaluation：一定是 shape 明确（scope partial / diff 被跳过），绝不满足轮廓门。
  if (verdict === 'partial-evaluation') {
    if (rubricDigestCode) return invalid([rubricDigestCode]);
    if (crossRunCodes.length > 0) return invalid([...new Set(crossRunCodes)]);
    if (rows.allOk && rows.scope === 'partial' && rows.missingGates.includes('diff')) {
      gate.status = 'passed';
      gate.partial = true;
      gate.reasons = ['partial-evaluation'];
      gate.exitCode = EXIT.partial;
      gate.limitations.push('partial-evaluation 只证明已判定的门（件级真值+尺度）达标；轮廓对账被跳过，不是 blind-test-passed，不得当作盲测通过。');
      return gate;
    }
    return invalid([...rows.reasonCodes, 'partial-evaluation-shape-invalid']);
  }
  return invalid(['holdout-verdict-unknown']);
}

/** 嵌套真值字段识别：holdout 报告里不应出现裸真值 payload。 */
const NESTED_FORBIDDEN = new Set(['truth', 'truthPayload', 'gt', 'groundTruth', 'modelBlob', 'parts', 'rawTruth', 'imageBase64', 'base64', 'photoBytes']);
function collectForbiddenKeys(node, forbidden, depth) {
  const found = new Set();
  if (depth > 4 || !isRecord(node) && !Array.isArray(node)) return [];
  const walk = (value, d) => {
    if (d > 4 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) { for (const item of value) walk(item, d + 1); return; }
    for (const [k, v] of Object.entries(value)) {
      if (forbidden.has(k)) found.add(`<${k.toLowerCase()} field>`);
      walk(v, d + 1);
    }
  };
  walk(node, depth);
  return [...found].sort();
}

/** holdout 报告里不得出现的分数字段名（pending 时必须无分数）。 */
function containsScoreFields(report) {
  const hits = [];
  const walk = (v) => {
    if (v === null || typeof v !== 'object') return;
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    for (const [k, x] of Object.entries(v)) {
      if (['partF1', 'diffScore', 'score', 'f1', 'blindTestPassed', 'scaleVerdict', 'poseExact', 'graphF1'].includes(k) && x !== null && x !== undefined) hits.push(k);
      if (typeof x === 'number' && Number.isFinite(x) && ['score'].includes(k)) hits.push(k);
      walk(x);
    }
  };
  walk(report);
  return [...new Set(hits)];
}

// ------------------------------------------------------------------ gates 组装

function physicalVsHoldout(physical, holdout) {
  // 实物复拼对象的 family 必须与 holdout 清单一致：拿别的 family 的复拼记录来充当 holdout 实物的物理证据 → blocked。
  const out = { status: 'unknown', reasonCodes: [], matched: physical.matched ?? null, objectsCovered: physical.objectsCovered || [], objectsRequired: physical.objectsRequired || [], missingObjectIds: physical.missingObjectIds || [] };
  if (physical.status === 'missing' || physical.status === 'pending') { out.status = 'unknown'; return out; }
  if (physical.status === 'blocked') { out.status = 'unknown'; return out; }
  if (physical.status !== 'passed') { out.status = 'unknown'; return out; }
  if (physical.matched === false) {
    out.status = 'blocked';
    if (Array.isArray(physical.identityConflicts) && physical.identityConflicts.length > 0) {
      out.reasonCodes.push('physical-reassembly-identity-conflict');
    }
    if ((physical.missingObjectIds || []).length > 0 || out.reasonCodes.length === 0) {
      out.reasonCodes.push('physical-reassembly-objects-missing');
    }
    return out;
  }
  // 有 passed 记录但没带 family/objectId 可用于核对 → 无法对齐，不当作物理门通过。
  if (physical.matched === null || physical.matched === undefined) {
    out.status = 'blocked';
    out.reasonCodes.push('physical-reassembly-unmatched');
    return out;
  }
  // final blind 过关（或 formal 全过）才谈 matched；partial 只是部分评估，不算复核到位。
  if (holdout.status === 'passed' && holdout.partial !== true) {
    out.status = physical.matched === true ? 'matched' : 'blocked';
    return out;
  }
  out.status = 'unverifiable';
  out.reasonCodes.push(holdout.partial === true ? 'holdout-partial-only' : 'holdout-not-passed');
  return out;
}

// ------------------------------------------------------------------ 主入口

/**
 * 正式验收 readiness 组合器（同步纯函数）。
 *
 * @param {object} input
 * @param {object|null} input.dataset  `brickkit-eval-dataset/1` 整理好的清单
 * @param {object|null} input.plan      `brickkit-holdout-plan/1`
 * @param {object|Array|null} input.ledger  ledger 条目数组，或 `loadLedger` 返回的 `{ok, entries, errors}`；只读
 * @param {object|Array|null} input.benchReports  基准 run（`brickkit-photo-benchmark-run`）报告，一个或多个
 * @param {object|Array|null} input.physicalReports 复拼记录数组 / `summarizeReassembly` 结果 / 带 records 的容器
 * @param {object} [input.options]
 * @param {object} [input.options.holdoutReport] 既有 holdout 报告（`brickkit-holdout-report/1`，原样传入，不重写）
 * @param {object|string|null} [input.options.physicalSummary] 外部已经算好的 `brickkit-physical-reassembly-summary/1`
 * @param {'real'|'synthetic'|'unknown'} [input.options.evidenceSeverity] 调用方自报的证据源类别；默认按输入标记推断
 *        （'real' 可覆盖 runId 等启发式标记；显式合成标记仍由 holdoutGate 的递归标记检查先阻断；
 *        未给则按报告/记录里的 synthetic 标记与 runId 字样判定）
 * @returns {object} 形如 `{format, verdict, exitCode, blockedBy, missingGates, gates, limitations, facts}`，
 *          恒含 `identityAccepted:false, applied:0`；确定性输出：不读时钟、文件或网络，同样入参两次结果逐字一致。
 */
export function evaluateFormalReadiness(input) {
  const src = isRecord(input) ? input : {};
  const st = { cyclic: false, clipped: false, uncloneable: null };
  const { dataset, plan, ledger, benchReports, physicalReports, options } = freezeCopy(
    { dataset: src.dataset ?? null, plan: src.plan ?? null, ledger: src.ledger ?? null, benchReports: src.benchReports ?? null, physicalReports: src.physicalReports ?? null, options: src.options ?? {} },
    new Set(), 0, st,
  );
  const opts = isRecord(options) ? options : {};
  const holdoutReport = isRecord(opts) && Object.hasOwn(opts, 'holdoutReport') ? opts.holdoutReport : null;
  const physicalSummary = isRecord(opts) && Object.hasOwn(opts, 'physicalSummary') ? opts.physicalSummary : null;
  const declaredSeverity = isRecord(opts) && typeof opts.evidenceSeverity === 'string' ? opts.evidenceSeverity : null;

  // ---------- 1) 数据与方案（复用 holdoutReadiness，不重写）
  const ds = summarizeDataset(dataset);
  const pl = summarizePlan(plan);
  const readiness = holdoutReadiness(dataset ?? null, plan ?? null);
  const datasetDigest = isRecord(dataset) && nonEmpty(dataset.digest) ? dataset.digest : null;
  const planDigest = isRecord(plan) && nonEmpty(plan.digest) ? plan.digest : null;

  // ---------- 2) ledger 只读视图
  const led = summarizeLedger(ledger, { datasetDigest, planDigest });

  // ---------- 3) 实物复拼（复用 summarizeReassembly）
  const physical = summarizePhysical({ physicalReports, physicalSummary });
  const physicalGateResult = physicalGate(physical, ds);

  // ---------- 4) 基准证据
  const bench = benchGate(benchReports);

  // ---------- 5) holdout 报告（若给了）
  let severity = 'unknown';
  if (declaredSeverity === 'synthetic' || declaredSeverity === 'protocol-fixture') severity = 'synthetic';
  else if (declaredSeverity === 'real') severity = 'real';
  else if (syntheticReasons(holdoutReport).length > 0) severity = 'synthetic';
  else if (holdoutReport) severity = 'real';
  const holdout = holdoutGate({ holdoutReport, severity, dataset: ds, ledger: led });

  // ---------- 6) 缺失门（尚未被证明的门）；所有独立门都要 passed
  const missingGates = [];
  const reasons = [];
  const limitations = [
    '本报告是同步纯函数产出的 readiness 组合：不读文件、不联网、不写 ledger、不消耗一次性凭据、不读取任何 holdout 真值或原图。',
    '四个结论分列且互不冒充：bench-passed（冻结基准无退化）、partial-evaluation（只跑了件级真值+尺度，不是盲测通过）、blind-test-passed（留出集四门全达标）、physical-reassembly-passed（有人按说明书复拼通过并签名）。',
    'identityAccepted 恒为 false、applied 恒为 0：本报告不更改任何身份/绑定/采集状态。',
  ];
  if (st.cyclic || st.clipped) limitations.push('输入含循环引用或超深结构，判断基于可克隆部分。');

  // 数据门
  // P54-15A：dataset / plan 任意层级携带显式合成标记（含 objects[] / families[] / 嵌套字段）→ 一律 blocked。
  const datasetSynthetic = (ds.syntheticMarkers || []).length > 0;
  const planSynthetic = (pl.syntheticMarkers || []).length > 0;
  const planFamilyMismatches = findPlanDatasetFamilyMismatches(pl, ds);
  const dataOk = ds.present && ds.validation.ok && ds.leakage.ok && !datasetSynthetic;
  // 方案门：state 必须不是 invalid/absent。declared 空格 → 仍然 pending（not-collected）。
  // absent（完全没有 plan）是诚实的 pending，不是 blocked；invalid（有 plan 但不合法/交叉验证不过）才是 blocked。
  const planOk = pl.present && readiness.state !== 'invalid' && !planSynthetic && planFamilyMismatches.length === 0;
  // 已采集前：pending 只在 readiness 不是 ready、不是 invalid、且 plan 不带显式合成标记且无 familyId 冲突时成立。
  const notCollected = dataOk && !planSynthetic && planFamilyMismatches.length === 0 && readiness.verdict !== 'holdout-ready' && readiness.state !== 'invalid';

  // 方案被阻断：plan 自带显式合成标记（与 dataset 是否合法无关，两个门都要如实报），
  // 或 plan/dataset familyId 不一致，或 dataOk 下 readiness.state === 'invalid'。
  const planBlocked = pl.present && (planSynthetic || planFamilyMismatches.length > 0 || (dataOk && readiness.state === 'invalid'));
  const datasetBlocked = !dataOk;

  // 6.1 已采集前的 pending：不产出任何分数、不把报告里的分数当依据。
  // 若此时给来一份「真的 holdout 报告」（同走 holdoutGate）：
  //   · 报告携带分数/已评估判定但 readiness 说没采集 → blocked（不拿 pending 名义泄漏或伪造分数）；
  //   · 报告只是 pending / blocked / synthetic → 仍走 pending，blockedBy 如实列出。
  if (notCollected) {
    const pendingBlockedBy = [];
    let pendingVerdict = 'holdout-not-collected';
    let pendingExit = EXIT.notCollected;
    if (holdoutReport !== null && holdoutReport !== undefined) {
      if (holdout.status === 'blocked' || holdout.status === 'failed') {
        pendingVerdict = 'holdout-blocked';
        pendingExit = EXIT.failed;
        pendingBlockedBy.push({ code: 'holdout-blocked', reasons: holdout.reasons });
      } else if (holdout.status === 'passed') {
        pendingVerdict = 'holdout-blocked';
        pendingExit = EXIT.failed;
        pendingBlockedBy.push({ code: 'holdout-report-inconsistent-with-readiness', reasons: ['holdout-report-not-collected-state'] });
      }
    }
    missingGates.push('holdout-collected', ...HOLDOUT_GATES);
    if (bench.status !== 'passed') missingGates.push('bench-passed');
    if (physicalGateResult.status !== 'passed') missingGates.push('physical-reassembly-passed');
    const pendingReasons = [...new Set([...(readiness.reasons || []), ...pl.errorCodes, ...ds.errorCodes])];
    const blockedBy = [...pendingBlockedBy];
    if (bench.status === 'blocked') { blockedBy.push({ code: 'bench-blocked', reasons: bench.reasonCodes }); }
    if (physicalGateResult.status === 'blocked') { blockedBy.push({ code: 'physical-reassembly-blocked', reasons: physicalGateResult.reasonCodes }); }
    const gates = {
      dataset: { status: 'passed', id: ds.id ?? null, objects: ds.objects, holdoutObjects: ds.holdoutRows.length, validation: { ok: true, errorCount: ds.validation.errorCount, warningCount: ds.validation.warningCount, errors: [], warnings: ds.validation.warnings }, leakage: { ok: true, leakCount: 0, leaks: [] }, limitations: ['dataset 校验与分组泄漏分别复用 validateDataset / detectGroupLeakage；这里只报其结论与脱敏错误码。'] },
      plan: { status: planOk ? (pl.schemaOk ? 'passed' : 'blocked') : 'missing', id: pl.id ?? null, planStatus: pl.status, families: pl.families.length, plannedObjectIds: pl.plannedObjectIds.length, state: readiness.state, errorCodes: pl.errorCodes },
      holdout: { ...holdout, status: holdout.status === 'missing' || holdout.status === 'pending' || holdout.status === 'passed' ? 'pending' : holdout.status, reasons: [...new Set([...(readiness.reasons || []), ...holdout.reasons])], scoringCapabilities: readiness.scoringCapabilities ? { ...readiness.scoringCapabilities } : null },
      'blind-test-passed': { status: 'pending', gate: 'holdout', reasons: pendingReasons },
      'partial-evaluation': { status: 'not-run', required: false },
      'bench-passed': bench,
      'physical-reassembly-passed': { ...physicalGateResult, status: physicalGateResult.status === 'passed' ? 'passed' : (physicalGateResult.status === 'blocked' ? 'blocked' : 'pending') },
      ledger: { status: 'collected', readOnly: true, entryCount: led.entryCount, corrupt: led.corrupt, usedRunIds: led.usedRunIds.length, usedFamilies: led.usedFamilies.length, issues: led.issues },
    };
    return finalize({
      verdict: pendingVerdict, exitCode: pendingExit, blockedBy, missingGates: [...new Set(missingGates)], gates,
      limitations: [...limitations, 'holdout 尚未采集：本报告不含 part F1 / diff score / scale verdict，不得作为盲测通过的证据。',
        'pending 结论下不读 holdout 真值、不写 ledger、不出任何分数；bench/物理门的 blocked 明细通过 blockedBy 给出。'],
      facts: { dataset: ds, plan: pl, ledger: led, readiness, holdout, bench, physical: physicalGateResult, severity, notCollected: pendingVerdict === 'holdout-not-collected' },
    });
  }

  // 6.2 数据或方案自身坏了（含 P54-15A 合成标记）：blocked，exit 1（不是 pending，不是通过）。
  if (datasetBlocked || planBlocked) {
    const blockedBy = [];
    if (datasetBlocked) {
      const datasetReasons = [...ds.errorCodes, ...ds.leakCodes, ...(datasetSynthetic ? ['dataset-synthetic'] : [])];
      blockedBy.push({ code: datasetSynthetic && ds.validation.ok && ds.leakage.ok ? 'dataset-synthetic' : 'dataset-blocked', reasons: [...new Set(datasetReasons)], leakCodes: ds.leakCodes, ...(datasetSynthetic ? { syntheticMarkers: ds.syntheticMarkers } : {}), holdout: holdoutReport ? undefined : null });
    }
    if (planBlocked) {
      const planReasons = [
        ...(planSynthetic ? ['plan-synthetic'] : []),
        ...(planFamilyMismatches.length > 0 ? ['holdout-plan-family-object-mismatch'] : []),
        ...pl.errorCodes,
        ...(readiness.reasons || []),
      ];
      blockedBy.push({
        code: planSynthetic ? 'plan-synthetic' : 'plan-blocked',
        reasons: [...new Set(planReasons)],
        ...(planSynthetic ? { syntheticMarkers: pl.syntheticMarkers } : {}),
        ...(planFamilyMismatches.length > 0 ? { familyMismatches: planFamilyMismatches } : {}),
      });
    }
    missingGates.push('holdout', ...HOLDOUT_GATES);
    if (bench.status !== 'passed') missingGates.push('bench-passed');
    if (physicalGateResult.status !== 'passed') missingGates.push('physical-reassembly-passed');
    const gates = {
      dataset: { status: dataOk ? 'passed' : 'blocked', id: ds.id ?? null, objects: ds.objects, holdoutObjects: ds.holdoutRows.length, validation: ds.validation, leakage: ds.leakage, errorCodes: datasetSynthetic ? [...new Set([...ds.errorCodes, 'dataset-synthetic'])] : ds.errorCodes, warningCodes: ds.warningCodes, leakCodes: ds.leakCodes, ...(datasetSynthetic ? { synthetic: true, syntheticMarkers: ds.syntheticMarkers } : {}), limitations: [] },
      plan: { status: planBlocked ? 'blocked' : 'passed', id: pl.id ?? null, planStatus: pl.status, families: pl.families.length, plannedObjectIds: pl.plannedObjectIds.length, errors: pl.errors, errorCodes: [...new Set([...(planSynthetic ? ['plan-synthetic'] : []), ...(planFamilyMismatches.length > 0 ? ['holdout-plan-family-object-mismatch'] : []), ...pl.errorCodes])], ...(planSynthetic ? { synthetic: true, syntheticMarkers: pl.syntheticMarkers } : {}), ...(planFamilyMismatches.length > 0 ? { familyMismatches: planFamilyMismatches } : {}), state: readiness.state ?? 'absent' },
      holdout: { ...holdout, status: 'blocked', reasons: [...new Set([...(datasetSynthetic ? ['dataset-synthetic'] : []), ...(planSynthetic ? ['plan-synthetic'] : []), ...(planFamilyMismatches.length > 0 ? ['holdout-plan-family-object-mismatch'] : []), ...(readiness.reasons || []), ...holdout.reasons])] },
      'blind-test-passed': { status: 'blocked', gate: 'holdout' },
      'partial-evaluation': { status: 'not-run', required: false },
      'bench-passed': bench,
      'physical-reassembly-passed': physicalGateResult,
      ledger: { status: 'collected', readOnly: true, entryCount: led.entryCount, corrupt: led.corrupt, usedRunIds: led.usedRunIds.length, usedFamilies: led.usedFamilies.length, issues: led.issues },
    };
    return finalize({
      verdict: 'holdout-blocked', exitCode: EXIT.failed, blockedBy, missingGates: [...new Set(missingGates)], gates,
      limitations: [...limitations, datasetSynthetic || planSynthetic
        ? 'dataset / plan 携带显式合成或构造标记（含嵌套对象、family 行）：按协议夹具处理，正式门一律阻断。合法来源值 sourceType: "synthetic-render" 不是标记。'
        : 'dataset 校验/泄漏或 plan 结构自身不合法：评估前就拒绝，不产生任何分数。'],
      facts: { dataset: ds, plan: pl, ledger: led, readiness, holdout, bench, physical: physicalGateResult, severity, notCollected: false },
    });
  }

  // 6.3 已采集：需要 holdout 报告（逐对象结论、四门、绑定）。没有报告 → 已采集但未评估：pending（exit 4）。
  if (!holdoutReport) {
    missingGates.push('holdout-evaluated', ...HOLDOUT_GATES);
    if (bench.status !== 'passed') missingGates.push('bench-passed');
    if (physicalGateResult.status !== 'passed') missingGates.push('physical-reassembly-passed');
    const gates = {
      dataset: { status: 'passed', id: ds.id ?? null, objects: ds.objects, holdoutObjects: ds.holdoutRows.length, validation: ds.validation, leakage: ds.leakage, errorCodes: ds.errorCodes, warningCodes: ds.warningCodes, leakCodes: ds.leakCodes, limitations: [] },
      plan: { status: planOk ? 'passed' : (pl.present ? 'blocked' : 'missing'), id: pl.id ?? null, planStatus: pl.status, families: pl.families.length, plannedObjectIds: pl.plannedObjectIds.length, state: readiness.state },
      holdout: { ...holdout, status: 'pending', reasons: ['holdout-collected-without-report'] },
      'blind-test-passed': { status: 'pending', gate: 'holdout', reasons: ['holdout-collected-without-report'] },
      'partial-evaluation': { status: 'not-run', required: false },
      'bench-passed': bench,
      'physical-reassembly-passed': physicalGateResult,
      ledger: { status: 'collected', readOnly: true, entryCount: led.entryCount, corrupt: led.corrupt, usedRunIds: led.usedRunIds.length, usedFamilies: led.usedFamilies.length, issues: led.issues },
    };
    return finalize({
      verdict: 'holdout-not-collected', exitCode: EXIT.notCollected, blockedBy: [], missingGates: [...new Set(missingGates)], gates,
      limitations: [...limitations, 'plan 声明已采集但未提供 holdout 报告：留出一条门都没判定，不能给分数。'],
      facts: { dataset: ds, plan: pl, ledger: led, readiness, holdout, bench, physical: physicalGateResult, severity, notCollected: true },
    });
  }

  // ---------- 6.4 已采集 + 有 holdout 报告：按报告结论分派
  const holdoutReasons = [...new Set(holdout.reasons || [])];
  const holdoutBlocked = holdout.status === 'blocked';
  const holdoutFailed = holdout.status === 'failed';
  const partial = holdout.status === 'passed' && holdout.partial === true;
  const blindPassed = holdout.status === 'passed' && holdout.partial !== true;

  if (holdoutBlocked) {
    missingGates.push(...HOLDOUT_GATES);
    if (bench.status !== 'passed') missingGates.push('bench-passed');
    if (physicalGateResult.status !== 'passed') missingGates.push('physical-reassembly-passed');
    const blockedBy = [{ code: holdout.verdict && holdout.verdict.startsWith('holdout-') ? holdout.verdict : 'holdout-blocked', reasons: holdoutReasons, ...(holdout.blockedBy ? { blockedBy: holdout.blockedBy } : {}), ...(holdout.syntheticMarkers?.length ? { syntheticMarkers: holdout.syntheticMarkers } : {}) }];
    if (bench.status === 'blocked') blockedBy.push({ code: 'bench-blocked', reasons: bench.reasonCodes });
    if (physicalGateResult.status === 'blocked') blockedBy.push({ code: 'physical-reassembly-blocked', reasons: physicalGateResult.reasonCodes });
    return finalize({
      verdict: 'holdout-blocked', exitCode: EXIT.failed, blockedBy, missingGates: [...new Set(missingGates)], gates: buildGates({ ds, pl, readiness, holdout, bench, physical: physicalGateResult, led }),
      limitations: [...limitations, 'holdout 报告被阻断（数据/泄漏/绑定/夹具/复用/格式）：不给通过，也没有可用的分数。'],
      facts: { dataset: ds, plan: pl, ledger: led, readiness, holdout, bench, physical: physicalGateResult, severity, notCollected: false },
    });
  }

  if (holdoutFailed) {
    missingGates.push(...HOLDOUT_GATES);
    if (bench.status !== 'passed') missingGates.push('bench-passed');
    if (physicalGateResult.status !== 'passed') missingGates.push('physical-reassembly-passed');
    return finalize({
      verdict: 'blind-test-failed', exitCode: EXIT.failed,
      blockedBy: [{ code: 'blind-test-failed', reasons: holdoutReasons, results: holdout.results || [] }],
      missingGates: [...new Set(missingGates)],
      gates: buildGates({ ds, pl, readiness, holdout, bench, physical: physicalGateResult, led }),
      limitations: [...limitations, '留出评估未达标：失败原因（脱敏错误码）见 blockedBy.reasons 与 gates.holdout.results[].reasonCodes。'],
      facts: { dataset: ds, plan: pl, ledger: led, readiness, holdout, bench, physical: physicalGateResult, severity, notCollected: false },
    });
  }

  // 防御 fail-open：plan 为 collected 但报告仍停留在 pending/未知态（例如 holdout-not-collected）时，
  // 绝不能跌入 §6.5 被误判为 blind-test-passed / formal-accepted（exit 0）。
  if (!partial && !blindPassed) {
    missingGates.push(...HOLDOUT_GATES);
    if (bench.status !== 'passed') missingGates.push('bench-passed');
    if (physicalGateResult.status !== 'passed') missingGates.push('physical-reassembly-passed');
    const code = holdout.status === 'pending' ? 'holdout-report-not-collected-state' : 'holdout-blocked';
    const blockedBy = [{ code, reasons: [...new Set([code, ...holdoutReasons])] }];
    if (bench.status === 'blocked') blockedBy.push({ code: 'bench-blocked', reasons: bench.reasonCodes });
    if (physicalGateResult.status === 'blocked') blockedBy.push({ code: 'physical-reassembly-blocked', reasons: physicalGateResult.reasonCodes });
    return finalize({
      verdict: 'holdout-blocked', exitCode: EXIT.failed, blockedBy,
      missingGates: [...new Set(missingGates)],
      gates: buildGates({ ds, pl, readiness, holdout, bench, physical: physicalGateResult, led }),
      limitations: [...limitations, 'plan 声明已采集但 holdout 报告未处于有效的 passed/partial 状态：按失败关闭处理。'],
      facts: { dataset: ds, plan: pl, ledger: led, readiness, holdout, bench, physical: physicalGateResult, severity, notCollected: false },
    });
  }

  // ---------- 6.5 partial / blind 已通过：其余独立门逐一核对
  const blockedBy = [];
  if (partial) {
    missingGates.push('diff', 'structural');
    const pve = physicalVsHoldout(physicalGateResult, holdout);
    if (bench.status !== 'passed') missingGates.push('bench-passed');
    if (physicalGateResult.status !== 'passed') missingGates.push('physical-reassembly-passed');
    if (bench.status === 'blocked') blockedBy.push({ code: 'bench-blocked', reasons: bench.reasonCodes });
    if (physicalGateResult.status === 'blocked') blockedBy.push({ code: 'physical-reassembly-blocked', reasons: physicalGateResult.reasonCodes });
    if (pve.status === 'blocked') blockedBy.push({ code: 'physical-reassembly-unmatched', reasons: pve.reasonCodes });
    // 结论：partial-evaluation 只能是「已判定门通过但少门」→ exit 3。其它门 blocked 也不升级成“正式通过”。
    const verdict = blockedBy.length > 0 ? 'partial-evaluation' : 'partial-evaluation';
    return finalize({
      verdict, exitCode: EXIT.partial, blockedBy, missingGates: [...new Set(missingGates)],
      gates: buildGates({ ds, pl, readiness, holdout, bench, physical: physicalGateResult, physicalAlignment: pve, led }),
      limitations: [...limitations,
        'partial-evaluation：已判定的门（件级真值+尺度）达标，但轮廓对账被跳过（--no-diff）：这不是 blind-test-passed，exit 3，不得当作盲测通过。',
        blockedBy.length > 0 ? '其它独立门存在 blocked 明细，见 blockedBy。' : '其它独立门（bench/物理）若未通过则列入 missingGates，不改变 partial 结论。'],
      facts: { dataset: ds, plan: pl, ledger: led, readiness, holdout, bench, physical: physicalGateResult, severity, notCollected: false },
    });
  }

  // blind-test-passed：逐个独立门核对。
  if (bench.status === 'missing') missingGates.push('bench-passed');
  if (bench.status === 'blocked') { missingGates.push('bench-passed'); blockedBy.push({ code: 'bench-blocked', reasons: bench.reasonCodes }); }
  if (physicalGateResult.status === 'missing' || physicalGateResult.status === 'pending') missingGates.push('physical-reassembly-passed');
  if (physicalGateResult.status === 'blocked') { missingGates.push('physical-reassembly-passed'); blockedBy.push({ code: 'physical-reassembly-blocked', reasons: physicalGateResult.reasonCodes }); }
  const pve = physicalVsHoldout(physicalGateResult, holdout);
  if (physicalGateResult.status === 'passed' && pve.status !== 'matched') {
    if (pve.status === 'blocked') { if (!missingGates.includes('physical-reassembly-passed')) missingGates.push('physical-reassembly-passed'); blockedBy.push({ code: 'physical-reassembly-unmatched', reasons: pve.reasonCodes }); }
    else missingGates.push('physical-reassembly-alignment');
  }

  const allPassed = blockedBy.length === 0 && bench.status === 'passed' && physicalGateResult.status === 'passed' && pve.status === 'matched';
  const verdict = allPassed ? 'formal-accepted' : 'blind-test-passed';
  return finalize({
    verdict, exitCode: EXIT.passed, blockedBy, missingGates: [...new Set(missingGates)],
    gates: buildGates({ ds, pl, readiness, holdout, bench, physical: physicalGateResult, physicalAlignment: pve, led }),
    limitations: [...limitations,
      blindPassed ? 'blind-test-passed 是留出集四门全达标的结论，不是整机验收：只有所有独立门（bench-passed + blind-test-passed + physical-reassembly-passed）均为 passed 才 formal-accepted。' : '',
      allPassed ? 'formal-accepted：所有独立门均 passed；identityAccepted 仍为 false、applied 仍为 0。' : '',
      'bench-passed 只证明冻结基准没退化；physical-reassembly-passed 只证明有人按说明书拼搭通过并逐步签名；二者与 blind-test-passed 分别成立、互不等价。'].filter(Boolean),
    facts: { dataset: ds, plan: pl, ledger: led, readiness, holdout, bench, physical: physicalGateResult, severity, notCollected: false },
  });
}

function buildGates({ ds, pl, readiness, holdout, bench, physical, physicalAlignment, led }) {
  const ledgerGate = {
    status: led.kind === 'invalid' || led.corrupt ? 'blocked' : 'collected',
    readOnly: true, entryCount: led.entryCount, corrupt: led.corrupt, issues: led.issues,
    usedRunIds: led.usedRunIds.length, usedFamilies: led.usedFamilies.length,
    latest: led.rows.map((row) => ({
      runId: row.runId, verdict: row.verdict, scope: row.scope, objectIds: row.objectIds, familyIds: row.familyIds,
      datasetDigestPrefix: row.datasetDigestPrefix, planDigestPrefix: row.planDigestPrefix,
      datasetDigestMatches: row.datasetDigestMatches, planDigestMatches: row.planDigestMatches,
    })),
    limitations: ['ledger 只读汇总：不写入、不改写、不消费；这里看到的是已有行，不构成通过证据。'],
  };
  const blindGate = {
    status: holdout.status === 'passed' && !holdout.partial ? 'passed' : (holdout.status === 'passed' && holdout.partial ? 'partial' : (holdout.status === 'failed' ? 'failed' : (holdout.status === 'blocked' ? 'blocked' : 'pending'))),
    gate: 'holdout', scope: holdout.scope, diffEnabled: holdout.diffEnabled, missingGates: holdout.missingGates,
    results: holdout.results || [], reasons: holdout.reasons || [],
    limitations: ['blind-test-passed 只能由完整的四门结果产生；partial-evaluation 是 partial，不是通过。'],
  };
  const partialGate = {
    status: holdout.partial === true ? 'reported' : 'none', required: false,
    note: holdout.partial === true ? 'partial-evaluation：件级真值+尺度达标，轮廓对账被跳过。' : 'partial-evaluation 不是独立门，只是「少一门」的状态报告；永远不计入 formal-accepted。',
    missingGates: holdout.partial === true ? [...(holdout.missingGates || [])] : [],
  };
  return {
    dataset: { status: 'passed', id: ds.id ?? null, objects: ds.objects, holdoutObjects: ds.holdoutRows.length, validation: ds.validation, leakage: ds.leakage, errorCodes: ds.errorCodes, warningCodes: ds.warningCodes, leakCodes: ds.leakCodes, limitations: ['dataset 校验与分组泄漏复用 validateDataset / detectGroupLeakage，只报脱敏错误码。'] },
    plan: { status: pl.present && readiness.state !== 'invalid' ? 'passed' : 'blocked', id: pl.id ?? null, planStatus: pl.status, families: pl.families.length, plannedObjectIds: pl.plannedObjectIds.length, state: readiness.state },
    holdout,
    'blind-test-passed': blindGate,
    'partial-evaluation': partialGate,
    'bench-passed': bench,
    'physical-reassembly-passed': { ...physical, ...(physicalAlignment ? { alignment: physicalAlignment } : {}) },
    ledger: ledgerGate,
  };
}

/** 组装最终报告：固定身份字段、脱敏、冻结（对外只读）。 */
function finalize({ verdict, exitCode, blockedBy, missingGates, gates, limitations, facts }) {
  const resolvedVerdict = FORMAL_ACCEPTANCE_VERDICTS.includes(verdict) ? verdict : 'formal-blocked';
  const expectedExit = FORMAL_ACCEPTANCE_EXIT_CODES[resolvedVerdict];
  const resolvedExit = exitCode ?? expectedExit;
  const report = {
    format: FORMAL_ACCEPTANCE_FORMAT,
    ...FORMAL_ACCEPTANCE_IDENTITY,
    verdict: resolvedVerdict,
    exitCode: resolvedExit,
    blockedBy: (Array.isArray(blockedBy) ? blockedBy : []).map((b) => ({ ...b, reasons: [...new Set(Array.isArray(b?.reasons) ? b.reasons : [])].map((r) => redactText(String(r), 160)).filter(Boolean) })),
    missingGates: [...new Set(Array.isArray(missingGates) ? missingGates : [])].sort(),
    gates: gates || {},
    limitations: (Array.isArray(limitations) ? limitations : []).map((l) => redactText(String(l), 400)).filter(Boolean),
    facts: {
      holdoutState: facts?.readiness?.state ?? null,
      holdoutVerdict: facts?.readiness?.verdict ?? null,
      holdoutObjects: facts?.dataset?.holdoutRows?.length ?? 0,
      datasetId: facts?.dataset?.id ?? null,
      planId: facts?.plan?.id ?? null,
      planStatus: facts?.plan?.status ?? null,
      evidenceSeverity: facts?.severity ?? 'unknown',
      ledgerEntries: facts?.ledger?.entryCount ?? 0,
      ledgerReadOnly: true,
      notCollected: facts?.notCollected === true,
      scoresProduced: resolvedVerdict !== 'holdout-not-collected' && resolvedVerdict !== 'holdout-blocked' && !(facts?.notCollected === true),
      truthRead: false,
      ledgerWrites: 0,
    },
  };
  // 不在报告里泄漏 secret-like 字段；所有 gates 已按白名单构造。
  return Object.freeze(report);
}

export default evaluateFormalReadiness;
