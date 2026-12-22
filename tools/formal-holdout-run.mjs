#!/usr/bin/env node
/**
 * Phase 53C：正式 holdout 盲测的一次性运行编排薄层（位于 tools/eval-holdout.mjs 之上）。
 *
 * 定位（不要越界）：
 *   · 本文件只做「预检 + 委派 + 记账边界」，不重写 eval-holdout 的任何判定：
 *     门槛一律取 `DEFAULT_HOLDOUT_RUBRIC`（本工具**不提供 --rubric**，正式入口不存在
 *     「调低门槛」这个选项）；评估一律委派给 `runHoldout`，退出码与 verdict 逐字继承
 *     （0/1/2/3/4 语义见 eval-holdout 头注释与 docs/holdout-run-protocol.md §4.1）。
 *   · `--dry-run`：只读预检 —— 依次核对参数、dataset/plan 读取、清单校验、分组/跨基准泄漏、
 *     方案交叉验证（`holdoutReadiness`）、预测逐对象绑定（`resolvePredictionBinding`）、
 *     ledger 完整性与一次性消费（`loadLedger` / `checkConsumption`）。
 *     不读真值、不写 ledger、不产生任何分数、不消费 runId/family。
 *     就绪时 exit 0（verdict: 'ready'）——含义是「可以发起正式运行」，**不是**盲测通过。
 *   · 正式入口（无 --dry-run）：必须显式 `--run-id`，并给 `--pred`（单对象）或
 *     `--pred-manifest`（多对象逐对象绑定）。预检通过后委派 `runHoldout` 执行真实评估并
 *     **原样返回其退出码**；预检未通过时只落一份预检报告（无分数）并以同样的继承退出码
 *     结束，绝不触碰 ledger。完整 diff 是正式通过（exit 0）的唯一路径：`--no-diff` 只会
 *     得到继承的 partial-evaluation（exit 3），永远不是 blind-test-passed，且照样消耗
 *     runId/family（§5.2）。
 *   · 未采集（空 plan）：dry-run 与正式调用都 exit 4、报告无分数、ledger 字节不变 ——
 *     与 `eval-holdout` 的诚实 pending 完全一致。
 *   · 报告必须写显式 `--report`（不接受仓库 `out/` 或既有文件，语义同快照契约）：本工具
 *     没有默认报告路径，也绝不把任何报告（含 dry-run 预检报告）默认写进仓库 `out/`。
 *     输出路径不合法时不读输入、不写任何字节，直接 exit 2。
 *
 * 检查顺序刻意镜像 `runHoldout` 内部的既有顺序（plan-unreadable 2 → 数据/泄漏 1 →
 * holdout-invalid-plan 2 → holdout-not-collected 4 → 绑定/账本 2），保证 dry-run 报告的
 * 「第一个阻断」与正式运行会撞上的第一个阻断是同一个。真值（truth.modelPath）在预检里
 * 从头到尾不被读取；绑定错误必须发生在任何真值读取之前（继承 eval-holdout 的硬序）。
 *
 * 协议与字段说明：docs/holdout-run-protocol.md
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_HOLDOUT_RUBRIC, HOLDOUT_EXIT,
  checkConsumption, collectBenchLeaks, describeReadFailure, loadLedger, readJsonFile,
  resolveExplicitReportFile, resolvePredictionBinding, runHoldout,
} from './eval-holdout.mjs';
import { holdoutReadiness } from '../src/core/optimize/holdout.js';
import { detectGroupLeakage, validateDataset } from '../src/core/optimize/dataset.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 预检报告 schema；dry-run 与「正式运行被预检拦下」共用这一份结构。 */
export const FORMAL_PREFLIGHT_SCHEMA = 'brickkit-formal-holdout-preflight/1';

export const FORMAL_DEFAULT_LEDGER = 'bench/fixtures/holdout.run.v1.ledger.jsonl';
export const FORMAL_DEFAULT_BENCH_DIR = 'bench/manifests';

/** 预检可达的结论集合：ready 之外全部逐字继承 eval-holdout 的 verdict 命名，不另立一套。 */
export const FORMAL_VERDICTS = Object.freeze([
  'ready', 'holdout-not-collected', 'holdout-blocked', 'holdout-invalid-plan', 'holdout-already-consumed',
]);

/** 预检项的固定顺序；报告里的 checks 数组按此排列，未执行到的项显式标 not-reached。 */
export const FORMAL_CHECK_IDS = Object.freeze([
  'dataset-readable', 'plan-readable', 'dataset-valid', 'group-leakage-clean', 'bench-leakage-clean',
  'plan-cross-validated', 'run-id-provided', 'prediction-bound', 'ledger-readable',
  'run-id-available', 'families-available',
]);

// ------------------------------------------------------------------ 小工具

const sha256Of = (value) => crypto
  .createHash('sha256')
  .update(typeof value === 'string' ? value : JSON.stringify(value))
  .digest('hex');

const resolveFrom = (p) => path.resolve(ROOT, p);

/**
 * 路径展示口径：与 tools/eval-holdout.mjs 的 displayPathOf 逐字一致 ——
 * 仓库内用相对路径，仓库外用绝对路径（统一 `/` 分隔）。
 */
function displayPathOf(file) {
  const abs = path.resolve(file);
  const rel = path.relative(ROOT, abs);
  const insideRoot = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
  return (insideRoot ? rel : abs).split(path.sep).join('/');
}

/** eval-holdout 的正式门槛（冻结只读）：本工具不提供任何覆盖入口。 */
export const FORMAL_RUBRIC = DEFAULT_HOLDOUT_RUBRIC;
export const FORMAL_RUBRIC_DIGEST = sha256Of({ ...DEFAULT_HOLDOUT_RUBRIC });

const CHECK_IDS_AFTER = (id) => FORMAL_CHECK_IDS.slice(FORMAL_CHECK_IDS.indexOf(id) + 1);

const notReachedChecks = (afterId) => CHECK_IDS_AFTER(afterId).map((id) => ({
  id, ok: false, code: 'not-reached', msg: '前序检查未通过，未执行',
}));

// ------------------------------------------------------------------ 预检（只读）

/**
 * 正式运行前的只读预检：不读真值、不写 ledger、不消费任何凭据。
 *
 * 返回 `{ ok, exitCode, verdict, blockedBy, ... 上下文字段, checks }`：
 *   · ok=true / exitCode=0 / verdict='ready'：正式运行可以发起（dry-run 就绪即到此为止）；
 *   · ok=false：exitCode/verdict/blockedBy 给出继承自 eval-holdout 语义的第一个阻断。
 *
 * 与 runHoldout 的顺序逐条对齐：plan-unreadable(2) → dataset-invalid/group-leakage/
 * bench-leakage(1) → holdout-invalid-plan(2) → holdout-not-collected(4) → run-id/pred
 * 缺失(2) → 绑定失败(2) → ledger-corrupt(2) → already-consumed(2) → ready(0)。
 */
export function preflightFormalHoldoutRun({
  datasetPath, planPath, predPath = null, predManifestPath = null, runId = null,
  ledgerPath = FORMAL_DEFAULT_LEDGER, benchDir = FORMAL_DEFAULT_BENCH_DIR, diff = true,
} = {}) {
  const checks = [];
  const mark = (id, ok, code = null, msg = '') => {
    checks.push({ id, ok: Boolean(ok), ...(code ? { code } : {}), ...(msg ? { msg } : {}) });
    return Boolean(ok);
  };
  const stop = (afterId, { exitCode, verdict, blockedBy, pendingReasons = null, context = {} }) => ({
    ok: false, exitCode, verdict, blockedBy, pendingReasons,
    dataset: null, plan: null, readiness: null, validation: null, leakage: null, bench: null,
    rubric: { ...DEFAULT_HOLDOUT_RUBRIC }, rubricDigest: FORMAL_RUBRIC_DIGEST,
    binding: null, ledger: null, runId: { provided: typeof runId === 'string' && runId.trim() !== '', available: false },
    plannedDiff: Boolean(diff), plannedScope: diff ? 'full' : 'partial',
    holdoutObjectIds: [], checks: [...checks, ...notReachedChecks(afterId)],
    ...context,
  });

  // —— 参数完整性（编程调用也守同一条，镜像 runHoldout 的守卫） ——
  if (typeof datasetPath !== 'string' || datasetPath === '' || typeof planPath !== 'string' || planPath === '') {
    return stop('dataset-readable', {
      exitCode: HOLDOUT_EXIT.usage, verdict: 'holdout-blocked',
      blockedBy: { code: 'dataset-or-plan-missing', msg: '必须提供 datasetPath 与 planPath' },
    });
  }
  if (predPath && predManifestPath) {
    return stop('dataset-readable', {
      exitCode: HOLDOUT_EXIT.usage, verdict: 'holdout-blocked',
      blockedBy: {
        code: 'pred-and-pred-manifest-mutually-exclusive',
        msg: '--pred 与 --pred-manifest 互斥：单对象用 --pred，多对象必须用 --pred-manifest 逐对象绑定',
      },
    });
  }

  // —— 输入读取：任何一处读不到都是 exit 2（参数/schema 问题），不是 pending ——
  let dataset = null;
  let datasetReadError = null;
  try {
    dataset = readJsonFile(resolveFrom(datasetPath));
  } catch (err) {
    // 脱敏：系统错误文本内含绝对路径，绝不进入预检报告或 CLI 输出（与 eval-holdout 同一描述函数）。
    datasetReadError = describeReadFailure(err, 'dataset');
  }
  if (!mark('dataset-readable', !datasetReadError, datasetReadError ? 'dataset-unreadable' : null,
    datasetReadError ?? '')) {
    return stop('dataset-readable', {
      exitCode: HOLDOUT_EXIT.usage, verdict: 'holdout-blocked',
      blockedBy: { code: 'dataset-unreadable', msg: datasetReadError },
    });
  }

  let plan = null;
  let planReadError = null;
  try {
    plan = readJsonFile(resolveFrom(planPath));
  } catch (err) {
    planReadError = describeReadFailure(err, 'plan');
  }
  if (!mark('plan-readable', !planReadError, planReadError ? 'plan-unreadable' : null,
    planReadError ?? '')) {
    // 镜像 runHoldout：plan 读不到优先于数据/泄漏判定（先算好上下文再拦）。
    const readiness = holdoutReadiness(dataset, null);
    const validation = validateDataset(dataset);
    const leakage = detectGroupLeakage(dataset);
    const bench = collectBenchLeaks(dataset, resolveFrom(benchDir));
    return stop('plan-readable', {
      exitCode: HOLDOUT_EXIT.usage, verdict: 'holdout-blocked',
      blockedBy: { code: 'plan-unreadable', msg: planReadError },
      context: { readiness, validation, leakage, bench },
    });
  }

  // —— 数据/泄漏阻断：必须在评估（以及绑定、账本核对）之前拒绝 ——
  const validation = validateDataset(dataset);
  const leakage = detectGroupLeakage(dataset);
  const bench = collectBenchLeaks(dataset, resolveFrom(benchDir));
  const readiness = holdoutReadiness(dataset, plan);

  mark('dataset-valid', validation.ok, validation.ok ? null : 'dataset-invalid',
    validation.ok ? '' : `清单校验有 ${validation.errors.length} 个 error`);
  mark('group-leakage-clean', leakage.ok, leakage.ok ? null : 'group-leakage',
    leakage.ok ? '' : `分组泄漏 ${leakage.leaks.length} 处`);
  mark('bench-leakage-clean', bench.leaks.length === 0, bench.leaks.length > 0 ? 'bench-leakage' : null,
    bench.leaks.length > 0 ? `holdout 照片/真值出现在已公开基准 ${bench.leaks.length} 处` : '');
  if (!validation.ok || !leakage.ok || bench.leaks.length > 0) {
    return stop('bench-leakage-clean', {
      exitCode: HOLDOUT_EXIT.failed, verdict: 'holdout-blocked',
      blockedBy: {
        code: !validation.ok ? 'dataset-invalid' : (!leakage.ok ? 'group-leakage' : 'bench-leakage'),
        validationErrors: validation.errors.length,
        groupLeaks: leakage.leaks.length,
        benchLeaks: bench.leaks.length,
      },
      context: { readiness, validation, leakage, bench },
    });
  }

  // —— 方案与清单交叉验证不合法：绑定/schema 漂移，exit 2（invalid 不降级成 pending） ——
  const holdoutObjects = (Array.isArray(dataset.objects) ? dataset.objects : [])
    .filter((object) => object && object.split === 'holdout');
  const holdoutObjectIds = holdoutObjects.map((object) => object.objectId);
  const planDigest = sha256Of(plan);
  const planInfo = { id: plan?.id ?? null, path: String(planPath), status: plan?.status ?? null, digest: planDigest };
  mark('plan-cross-validated', readiness.state === 'collected',
    readiness.state === 'invalid' ? 'holdout-invalid-plan' : (readiness.state === 'collected' ? null : 'holdout-plan-not-collected'),
    readiness.state === 'invalid' ? `方案与清单交叉验证失败：${readiness.reasons.join('；')}` : '');
  if (readiness.state === 'invalid') {
    return stop('plan-cross-validated', {
      exitCode: HOLDOUT_EXIT.usage, verdict: 'holdout-invalid-plan',
      blockedBy: { code: 'holdout-plan-invalid', reasons: readiness.reasons },
      context: {
        readiness, validation, leakage, bench,
        dataset: { id: dataset?.id ?? null, path: String(datasetPath), digest: sha256Of(dataset) },
        plan: planInfo, holdoutObjectIds,
      },
    });
  }

  // —— 诚实 pending：不读真值、不核对绑定与账本、不输出分数 ——
  if (readiness.verdict !== 'holdout-ready') {
    return stop('plan-cross-validated', {
      exitCode: HOLDOUT_EXIT.notCollected, verdict: 'holdout-not-collected',
      blockedBy: null, pendingReasons: readiness.reasons,
      context: {
        readiness, validation, leakage, bench,
        dataset: { id: dataset?.id ?? null, path: String(datasetPath), digest: sha256Of(dataset) },
        plan: planInfo, holdoutObjectIds,
      },
    });
  }

  // —— 已采集：正式入口必须显式给一次性凭据与预测来源（与 runHoldout 的 collected 分支同码） ——
  const runIdOk = typeof runId === 'string' && runId.trim() !== '';
  mark('run-id-provided', runIdOk, runIdOk ? null : 'pred-or-run-id-missing',
    runIdOk ? '' : '正式入口必须显式提供 --run-id（一次性评估 id，写入 ledger）');
  if (!runIdOk) {
    return stop('run-id-provided', {
      exitCode: HOLDOUT_EXIT.usage, verdict: 'holdout-blocked',
      blockedBy: {
        code: 'pred-or-run-id-missing',
        msg: 'collected holdout 的正式运行需要 --run-id，以及 --pred（单对象）或 --pred-manifest（多对象逐对象绑定）',
      },
      context: {
        readiness, validation, leakage, bench,
        dataset: { id: dataset?.id ?? null, path: String(datasetPath), digest: sha256Of(dataset) },
        plan: planInfo, holdoutObjectIds,
      },
    });
  }
  // 缺预测来源与缺 run-id 同码（镜像 runHoldout 的 collected 分支守卫）：
  // 不能把 null 传进 resolvePredictionBinding（单对象会在 path.resolve 处 TypeError），
  // 更不能让「预检就绪」漏报一个必然 exit 2 的正式调用。
  const predSourceOk = Boolean(predPath || predManifestPath);
  if (!predSourceOk) {
    // 不能把 null 传进 resolvePredictionBinding（单对象会在 path.resolve 处 TypeError），
    // 更不能让「预检就绪」漏报一个必然 exit 2 的正式调用。
    mark('prediction-bound', false, 'pred-or-run-id-missing',
      'collected holdout 需要 --pred（单对象）或 --pred-manifest（多对象逐对象绑定）');
    return stop('prediction-bound', {
      exitCode: HOLDOUT_EXIT.usage, verdict: 'holdout-blocked',
      blockedBy: {
        code: 'pred-or-run-id-missing',
        msg: 'collected holdout 的正式运行需要 --run-id，以及 --pred（单对象）或 --pred-manifest（多对象逐对象绑定）',
      },
      context: {
        readiness, validation, leakage, bench,
        dataset: { id: dataset?.id ?? null, path: String(datasetPath), digest: sha256Of(dataset) },
        plan: planInfo, holdoutObjectIds,
      },
    });
  }

  // —— 预测绑定：缺漏/多余/无效预测在读任何真值之前拒绝（resolvePredictionBinding 不碰真值文件） ——
  const binding = resolvePredictionBinding({ holdoutObjects, predPath, predManifestPath });
  mark('prediction-bound', binding.ok,
    binding.ok ? null : `pred-binding-${binding.blockedBy.code}`,
    binding.ok ? '' : binding.blockedBy.msg);
  if (!binding.ok) {
    return stop('prediction-bound', {
      exitCode: HOLDOUT_EXIT.usage, verdict: 'holdout-blocked',
      blockedBy: binding.blockedBy,
      context: {
        readiness, validation, leakage, bench,
        dataset: { id: dataset?.id ?? null, path: String(datasetPath), digest: sha256Of(dataset) },
        plan: planInfo, holdoutObjectIds,
      },
    });
  }

  // —— ledger 完整性与一次性消费 ——
  const ledgerFile = resolveFrom(ledgerPath);
  const ledger = loadLedger(ledgerFile);
  mark('ledger-readable', ledger.ok, ledger.ok ? null : 'ledger-corrupt',
    ledger.ok ? '' : `ledger 存在 ${ledger.errors.length} 条坏行`);
  const ledgerInfo = ledger.ok
    ? {
      file: displayPathOf(ledgerFile),
      entryCount: ledger.entries.length,
      usedRunIds: [],
      usedFamilies: [],
      errors: [],
    }
    : { file: displayPathOf(ledgerFile), entryCount: 0, usedRunIds: [], usedFamilies: [], errors: ledger.errors };
  if (!ledger.ok) {
    return stop('ledger-readable', {
      exitCode: HOLDOUT_EXIT.usage, verdict: 'holdout-blocked',
      blockedBy: { code: 'ledger-corrupt', errors: ledger.errors },
      context: {
        readiness, validation, leakage, bench,
        dataset: { id: dataset?.id ?? null, path: String(datasetPath), digest: sha256Of(dataset) },
        plan: planInfo, holdoutObjectIds, binding: sanitizeBinding(binding), ledger: ledgerInfo,
      },
    });
  }

  const familyIds = [...new Set(holdoutObjects.map((o) => o.familyId).filter((x) => typeof x === 'string'))];
  const consumption = checkConsumption(ledger.entries, { runId, familyIds });
  ledgerInfo.usedRunIds = consumption.usedRunIds;
  ledgerInfo.usedFamilies = consumption.usedFamilies;
  mark('run-id-available', !consumption.reasons.some((r) => r.startsWith('runId 已被消费')),
    consumption.reasons.some((r) => r.startsWith('runId 已被消费')) ? 'holdout-already-consumed' : null,
    consumption.reasons.filter((r) => r.startsWith('runId 已被消费')).join('；'));
  mark('families-available', !consumption.reasons.some((r) => r.startsWith('family 已被消费')),
    consumption.reasons.some((r) => r.startsWith('family 已被消费')) ? 'holdout-already-consumed' : null,
    consumption.reasons.filter((r) => r.startsWith('family 已被消费')).join('；'));
  if (!consumption.ok) {
    return stop('families-available', {
      exitCode: HOLDOUT_EXIT.usage, verdict: 'holdout-already-consumed',
      blockedBy: { code: 'holdout-already-consumed', reasons: consumption.reasons },
      context: {
        readiness, validation, leakage, bench,
        dataset: { id: dataset?.id ?? null, path: String(datasetPath), digest: sha256Of(dataset) },
        plan: planInfo, holdoutObjectIds, binding: sanitizeBinding(binding), ledger: ledgerInfo,
      },
    });
  }

  return {
    ok: true, exitCode: HOLDOUT_EXIT.passed, verdict: 'ready', blockedBy: null, pendingReasons: null,
    dataset: { id: dataset?.id ?? null, path: String(datasetPath), digest: sha256Of(dataset) },
    plan: planInfo,
    readiness, validation, leakage, bench,
    rubric: { ...DEFAULT_HOLDOUT_RUBRIC }, rubricDigest: FORMAL_RUBRIC_DIGEST,
    binding: sanitizeBinding(binding), ledger: ledgerInfo,
    runId: { provided: true, available: true },
    plannedDiff: Boolean(diff), plannedScope: diff ? 'full' : 'partial',
    holdoutObjectIds,
    checks: [...checks, {
      id: 'formal-diff-scope', ok: true, code: null,
      msg: diff ? '正式运行将执行完整轮廓对账（唯一可达 blind-test-passed 的路径）'
        : '已计划 --no-diff：结论最高 partial-evaluation（exit 3），不是 blind-test-passed，且照样消耗 runId/family',
    }],
  };
}

/** 绑定结果的脱敏序列化：只留 path/digest/source 等审计字段，不带预测模型本体。 */
function sanitizeBinding(binding) {
  if (!binding || !binding.ok) return null;
  return {
    mode: binding.mode,
    model: binding.model,
    predManifest: binding.manifest,
    predictions: binding.predictions.map((p) => ({ ...p })),
  };
}

/** 预检报告（dry-run 与「正式被预检拦下」共用）：无任何分数字段，也绝不含真值 payload。 */
export function buildPreflightReport(pf, { mode = 'dry-run' } = {}) {
  return {
    schema: FORMAL_PREFLIGHT_SCHEMA,
    generatedAt: new Date().toISOString(),
    mode,
    executed: false,
    delegatedTo: 'tools/eval-holdout.mjs',
    identityAccepted: false,
    applied: 0,
    runId: pf.runId ? { ...pf.runId } : null,
    plannedDiff: pf.plannedDiff,
    plannedScope: pf.plannedScope,
    dataset: pf.dataset,
    plan: pf.plan,
    rubric: pf.rubric,
    rubricDigest: pf.rubricDigest,
    validation: pf.validation
      ? {
        ok: pf.validation.ok,
        errorCount: pf.validation.errors.length,
        warningCount: pf.validation.warnings.length,
        errors: pf.validation.errors,
        warnings: pf.validation.warnings,
      }
      : null,
    leakage: pf.leakage,
    benchLeaks: pf.bench?.leaks ?? [],
    benchChecked: pf.bench?.checked ?? [],
    readiness: pf.readiness,
    holdoutObjectIds: pf.holdoutObjectIds,
    binding: pf.binding,
    ledger: pf.ledger,
    checks: pf.checks,
    verdict: pf.verdict,
    ...(pf.blockedBy ? { blockedBy: pf.blockedBy } : {}),
    ...(pf.pendingReasons ? { pendingReasons: pf.pendingReasons } : {}),
    scoreNote: '预检报告不含任何分数（没有 part F1 / diff score / scale verdict），也不是盲测结果；'
      + 'dry-run 未读真值、未写 ledger、未消费 runId/family。',
  };
}

// ------------------------------------------------------------------ 编排入口

/**
 * 正式 holdout 运行入口（CLI 与测试共用）。
 *
 * @param {object} opts
 *   - `dryRun: true`：只读预检，产出预检报告，绝不评估、绝不写 ledger。
 *   - `dryRun: false`（默认，正式入口）：预检通过后委派 `runHoldout` 执行真实评估；
 *     预检不通过时只落预检报告（无分数、不碰 ledger），退出码与 eval-holdout 语义一致。
 *   - `diff: false` 等价于 `--no-diff`：结论最高 partial-evaluation（exit 3），继承 eval-holdout。
 * @returns {{mode: 'dry-run'|'formal', delegated: boolean, exitCode: number, report: object,
 *   reportFile: string, preflight: object, holdout: {exitCode, report, reportFile}|null}}
 */
export async function runFormalHoldout({
  dryRun = false, datasetPath, planPath, predPath = null, predManifestPath = null, runId = null,
  reportPath = null, ledgerPath = FORMAL_DEFAULT_LEDGER,
  benchDir = FORMAL_DEFAULT_BENCH_DIR, diff = true,
} = {}) {
  // 输出路径先于任何输入读取：不合法（缺省/指向仓库 out//已存在/父目录缺失）→ exit 2，
  // 不读 dataset/plan/pred/ledger，也不写任何字节（不落报告、不碰真值、不碰 ledger）。
  const target = resolveExplicitReportFile(reportPath);
  if (!target.ok) {
    return {
      mode: dryRun ? 'dry-run' : 'formal', delegated: false, exitCode: HOLDOUT_EXIT.usage,
      report: null, reportFile: null, preflight: null, holdout: null,
      error: { code: target.code, msg: target.msg },
    };
  }
  const reportFile = target.abs;
  const pf = preflightFormalHoldoutRun({
    datasetPath, planPath, predPath, predManifestPath, runId, ledgerPath, benchDir, diff,
  });

  if (!dryRun && pf.ok) {
    // 委派真实评估：门槛/判定/记账全部是 runHoldout 的职责，本层不复读、不改写、不兜底。
    const out = await runHoldout({
      datasetPath, planPath, predPath, predManifestPath, runId, rubricOverrides: null,
      reportPath: reportFile, ledgerPath, benchDir, diff,
    });
    return {
      mode: 'formal', delegated: true, exitCode: out.exitCode, report: out.report,
      reportFile: out.reportFile, preflight: pf, holdout: out,
      // runHoldout 的失败关闭分支（如 object-id-unsafe）不写报告，只回结构化 error：原样上抛给 CLI。
      ...(out.error ? { error: out.error } : {}),
    };
  }

  const report = buildPreflightReport(pf, { mode: dryRun ? 'dry-run' : 'formal' });
  fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  return {
    mode: dryRun ? 'dry-run' : 'formal', delegated: false, exitCode: pf.exitCode,
    report, reportFile, preflight: pf, holdout: null,
  };
}

// ------------------------------------------------------------------ CLI

function parseArgs(argv) {
  const opts = {
    dataset: null, plan: null, pred: null, predManifest: null, runId: null,
    report: null, ledger: FORMAL_DEFAULT_LEDGER, benchDir: FORMAL_DEFAULT_BENCH_DIR,
    dryRun: false, diff: true, json: false, help: false, unknown: [],
  };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => {
      if (seen.has(arg)) { opts.unknown.push(`${arg}（参数重复）`); return null; }
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) { opts.unknown.push(`${arg}（缺少取值）`); return null; }
      seen.add(arg);
      i += 1;
      return value;
    };
    switch (arg) {
      case '--dataset': opts.dataset = take(); break;
      case '--plan': opts.plan = take(); break;
      case '--pred': opts.pred = take(); break;
      case '--pred-manifest': opts.predManifest = take(); break;
      case '--run-id': opts.runId = take(); break;
      case '--report': opts.report = take() ?? opts.report; break;
      case '--ledger': opts.ledger = take() ?? opts.ledger; break;
      case '--bench-dir': opts.benchDir = take() ?? opts.benchDir; break;
      case '--dry-run': opts.dryRun = true; break;
      case '--no-diff': opts.diff = false; break;
      case '--json': opts.json = true; break;
      case '-h': case '--help': opts.help = true; break;
      default: opts.unknown.push(arg);
    }
  }
  return opts;
}

export const FORMAL_USAGE = `用法：node tools/formal-holdout-run.mjs --dataset <ds.json> --plan <plan.json> [选项]

正式 holdout 盲测的编排薄层：预检通过后委派 tools/eval-holdout.mjs 执行，退出码与门槛逐字继承。
本工具不提供 --rubric：正式口径固定为 eval-holdout 的 DEFAULT_HOLDOUT_RUBRIC，不可调低。

必填：
  --dataset <file>     评测清单（brickkit-eval-dataset/1）
  --plan <file>        holdout 方案（brickkit-holdout-plan/1）
  --report <file>      报告落盘路径（必须显式给出；无默认路径）—— 必须是仓库 out/ 之外、尚不存在的
                       新文件，父目录必须已存在；拒绝指向仓库 out/ 或覆盖已有文件（exit 2）

正式运行（省略 --dry-run 时）：
  --run-id <id>        必须显式提供的一次性评估 id（写入 ledger；重复即被拒绝）
  --pred <model>       单对象 holdout 的复原模型；多对象必须改用 --pred-manifest（两者互斥）
  --pred-manifest <f>  多对象预测清单 {"predictions":{"<objectId>":"<file.brick.json>"}}
  --no-diff            跳过轮廓对账：结论最高 partial-evaluation（exit 3），不是 blind-test-passed，
                       且照样消耗 runId/family —— 正式通过（exit 0）只能来自完整 diff

预检：
  --dry-run            只读预检（readiness）：不读真值、不写 ledger、不产生分数、不消费凭据。
                       exit 0 = 预检就绪（可以发起正式运行），不是盲测通过

其它：
  --ledger <file>      append-only 账本（默认 bench/fixtures/holdout.run.v1.ledger.jsonl）
  --bench-dir <dir>    跨基准泄漏检查的 manifest 目录（默认 bench/manifests）
  --json               只输出 JSON
  -h, --help           显示本帮助

退出码（逐字继承 eval-holdout）：
  0  预检就绪（--dry-run），或完整评估完成且全部门槛达标（blind-test-passed）
  1  校验 error / 分组泄漏 / 跨基准泄漏 / 评估未达标（holdout-blocked 或 blind-test-failed）
  2  参数或 schema 错误、报告路径缺失/指向仓库 out//已存在、预测绑定缺漏/多余/无效/互斥/缺失、
     plan 与 dataset 交叉验证不一致、缺少 --run-id / 预测来源、ledger 损坏、runId 或 family 已被消费、
     objectId 不能安全用作 diff 输出目录名（object-id-unsafe，不写任何文件）；
     读取失败的错误消息均为脱敏后的原因码描述，不含绝对路径
  3  partial-evaluation：--no-diff 跳过了轮廓对账（不是失败，也绝不是正式通过）
  4  holdout 尚未采集（holdout-not-collected）——默认诚实结论，重跑不变

示例（当前仓库状态：尚未采集，dry-run 与正式调用都 exit 4）：
  node tools/formal-holdout-run.mjs --dataset bench/fixtures/dataset.dev.v1.json \\
    --plan bench/fixtures/holdout.plan.v1.json --report <out-of-tree-new-file.json> --dry-run --json`;

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(FORMAL_USAGE);
    process.exit(0);
  }
  if (opts.unknown.length > 0 || !opts.dataset || !opts.plan) {
    for (const item of opts.unknown) console.error(`无法识别的参数：${item}`);
    if (!opts.dataset) console.error('缺少 --dataset');
    if (!opts.plan) console.error('缺少 --plan');
    console.error(FORMAL_USAGE);
    process.exit(HOLDOUT_EXIT.usage);
  }
  // 报告路径：必须先于任何输入读取校验（输出路径缺失/指向仓库 out//已存在 → exit 2，不写任何东西）。
  const reportTarget = resolveExplicitReportFile(opts.report);
  if (!reportTarget.ok) {
    console.error(`${reportTarget.code}：${reportTarget.msg}`);
    console.error(FORMAL_USAGE);
    process.exit(HOLDOUT_EXIT.usage);
  }
  // 互斥：用法错误，不入报告、不碰 ledger（preflight 内部也守同一条）。
  if (opts.pred && opts.predManifest) {
    console.error('--pred 与 --pred-manifest 互斥：单对象用 --pred，多对象必须用 --pred-manifest 逐对象绑定');
    console.error(FORMAL_USAGE);
    process.exit(HOLDOUT_EXIT.usage);
  }
  const out = await runFormalHoldout({
    dryRun: opts.dryRun,
    datasetPath: opts.dataset,
    planPath: opts.plan,
    predPath: opts.pred,
    predManifestPath: opts.predManifest,
    runId: opts.runId,
    reportPath: opts.report,
    ledgerPath: opts.ledger,
    benchDir: opts.benchDir,
    diff: opts.diff,
  });
  if (opts.json) {
    console.log(JSON.stringify(out.report, null, 2));
  } else if (out.error) {
    console.error(`${out.error.code}：${out.error.msg}`);
    console.error(FORMAL_USAGE);
  } else if (out.delegated) {
    const r = out.report;
    console.log(`formal holdout 评估完成：${r.verdict}（exit ${out.exitCode}，报告 ${displayPathOf(out.reportFile)}）`);
    console.log(`dataset=${r.dataset?.id ?? '-'} · plan.status=${r.plan?.status ?? '-'} · runId=${r.runId ?? '-'}`);
    if (r.verdictNote) console.log(`结论说明：${r.verdictNote}`);
    if (r.predictions?.length) {
      console.log('预测绑定：');
      for (const p of r.predictions) console.log(`  ${p.objectId} → ${p.path}（${p.digest.slice(0, 12)}…，${p.source}）`);
    }
  } else {
    const pf = out.preflight;
    console.log(`formal holdout 预检（${out.mode}）：${pf.verdict}（exit ${out.exitCode}，报告 ${displayPathOf(out.reportFile)}）`);
    if (out.mode === 'dry-run') {
      console.log('dry-run 只读预检：未读真值、未写 ledger、未产生分数；exit 0（ready）表示可以发起正式运行，不是盲测结果。');
    } else {
      console.log('正式运行未发起（预检未通过）：未读真值、未写 ledger、未消费 runId/family。');
    }
    if (pf.plannedScope === 'partial') {
      console.log('注意：--no-diff 已列入计划：正式结论最高 partial-evaluation（exit 3），不是 blind-test-passed。');
    }
    if (pf.pendingReasons?.length) {
      console.log('pending 原因：');
      for (const reason of pf.pendingReasons) console.log(`  - ${reason}`);
    }
    if (pf.blockedBy) console.log(`阻断：${JSON.stringify(pf.blockedBy)}`);
    console.log('检查项：');
    for (const c of pf.checks) {
      console.log(`  ${c.ok ? '✓' : '✗'} ${c.id}${c.code ? `（${c.code}）` : ''}${c.msg ? `：${c.msg}` : ''}`);
    }
  }
  process.exit(out.exitCode);
}
