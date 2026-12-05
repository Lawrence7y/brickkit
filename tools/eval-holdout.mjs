#!/usr/bin/env node
/**
 * 一次性 holdout 盲测运行器（最小 Holdout 框架 §5.2.5）。
 *
 * 这个工具的全部价值在于**它能诚实地说「还没采」**：
 *   · 未采集 → `verdict: 'holdout-not-collected'` + exit 4，报告里不出现任何分数、件 F1、diff 分；
 *   · 泄漏 / 校验 error → exit 1 `holdout-blocked`，评估开始前就拒绝；
 *   · 已消费的 runId / family → exit 2 `holdout-already-consumed`，ledger 只追加不覆盖；
 *   · 真正完成一次合法评估 → 才可能 exit 0 `blind-test-passed`。
 *
 * 与既有工具的分工：dataset 校验与泄漏判定在 `src/core/optimize/dataset.js`，
 * holdout 语义在 `src/core/optimize/holdout.js`，件级真值在 `tools/eval-gt.mjs`，
 * 轮廓对账在 `src/core/diff.js`，绝对尺度在 `src/core/convert/scale-gate.js`。
 * 本文件只做编排与记账，不重写任何一条判定逻辑，也不产生任何 fallback 分数。
 *
 * 协议与字段说明：docs/holdout-run-protocol.md
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { applyMinifigCavityCalibration } from '../src/core/minifig-native-interfaces.js';
import { runDiff } from '../src/core/diff.js';
import { computeModelSpan } from '../src/core/convert/layer-profile.js';
import { evaluateScaleGate } from '../src/core/convert/scale-gate.js';
import { validateDataset, detectGroupLeakage, summarizeCoverage } from '../src/core/optimize/dataset.js';
import { holdoutReadiness, evaluationView, linkBenchManifest } from '../src/core/optimize/holdout.js';
import { evaluateAgainstGroundTruth } from './eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 报告 schema；改字段要同步 docs/holdout-run-protocol.md。 */
export const HOLDOUT_REPORT_SCHEMA = 'brickkit-holdout-report/1';
/** ledger 每行 schema；append-only，一行一次已完成的评估。 */
export const HOLDOUT_LEDGER_SCHEMA = 'brickkit-holdout-run/1';

/**
 * 默认验收口径。门槛不在这里「可调低」——改它必须同时改协议文档并重跑整份 holdout。
 *
 * 两个**显式**策略开关（不是隐藏的硬规则）：
 *   · `requireTruthModel`：没有真值模型（`truth.modelPath`）就判这条对象不通过。
 *     理由：没有真值就只剩 diff，而 diff 会按掩膜面积归一 —— 那正是「均匀偏小也高分」的来源。
 *     如果确实只想报外观，把它设为 false，`rubricDigest` 会记下这个选择。
 *   · `requireScaleAnchor`：没有 `expectedDims` 就判这条对象不通过。理由同上，且更硬：
 *     一次性盲测的机会只消费一次，不该在「尺寸根本没量过」时被判通过。
 */
export const DEFAULT_HOLDOUT_RUBRIC = Object.freeze({
  minPartF1: 0.8,
  minDiffScore: 0.6,
  requireStructuralGate: true,
  scaleTolerance: 0.15,
  minVolumeRatio: 0.55,
  requireTruthModel: true,
  requireScaleAnchor: true,
});

/** 退出码语义（与 spec §5.2.5 一致，不要在别处另立一套）。 */
export const HOLDOUT_EXIT = Object.freeze({
  passed: 0,
  failed: 1,       // 校验/泄漏/评估未达标
  usage: 2,        // 参数、schema、绑定漂移、ledger 已消费
  notCollected: 4, // 诚实的 pending
});

export const USAGE = `用法：node tools/eval-holdout.mjs --dataset <ds.json> --plan <plan.json> [选项]

必填：
  --dataset <file>     评测清单（brickkit-eval-dataset/1）
  --plan <file>        holdout 方案（brickkit-holdout-plan/1）

正式评估（仅在 plan.status=collected 且 dataset 交叉验证一致时需要）：
  --pred <model>       待评估的复原模型（.brick.json）
  --run-id <id>         本次一次性评估 id（写入 ledger；第二次同名会被拒绝）
  --rubric <json>      覆盖默认门槛：{minPartF1,minDiffScore,requireStructuralGate,scaleTolerance,minVolumeRatio}
  --no-diff            跳过轮廓对账（只做件级真值 + 尺度），跑得更快但结论更弱

其它：
  --report <file>      报告落盘路径（默认 out/holdout-report.json）
  --ledger <file>      append-only 账本（默认 bench/fixtures/holdout.run.v1.ledger.jsonl）
  --bench-dir <dir>    跨基准泄漏检查的 manifest 目录（默认 bench/manifests）
  --json               只输出 JSON
  -h, --help           显示本帮助

退出码：
  0  真实 holdout 评估完成且达标（report.verdict=blind-test-passed）
  1  校验 error / 分组泄漏 / 跨基准泄漏 / 评估未达标（holdout-blocked 或 blind-test-failed）
  2  参数或 schema 错误、绑定漂移、runId 或 family 已被消费（holdout-already-consumed）
  4  holdout 尚未采集（holdout-not-collected）——这是默认诚实结论，不是失败

示例（当前仓库状态：尚未采集，exit 4）：
  node tools/eval-holdout.mjs --dataset bench/fixtures/dataset.dev.v1.json \\
    --plan bench/fixtures/holdout.plan.v1.json --report out/holdout-pending.json --json`;

// ------------------------------------------------------------------ 小工具

const sha256Of = (value) => crypto
  .createHash('sha256')
  .update(typeof value === 'string' ? value : JSON.stringify(value))
  .digest('hex');

const resolveFrom = (p) => path.resolve(ROOT, p);

export function readJsonFile(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  return JSON.parse(text);
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function parseArgs(argv) {
  const opts = {
    dataset: null, plan: null, pred: null, runId: null, rubric: null,
    report: 'out/holdout-report.json', ledger: 'bench/fixtures/holdout.run.v1.ledger.jsonl',
    benchDir: 'bench/manifests', diff: true, json: false, help: false, unknown: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) { opts.unknown.push(`${arg}（缺少取值）`); return null; }
      i += 1;
      return value;
    };
    switch (arg) {
      case '--dataset': opts.dataset = take(); break;
      case '--plan': opts.plan = take(); break;
      case '--pred': opts.pred = take(); break;
      case '--run-id': opts.runId = take(); break;
      case '--rubric': opts.rubric = take(); break;
      case '--report': opts.report = take() ?? opts.report; break;
      case '--ledger': opts.ledger = take() ?? opts.ledger; break;
      case '--bench-dir': opts.benchDir = take() ?? opts.benchDir; break;
      case '--no-diff': opts.diff = false; break;
      case '--json': opts.json = true; break;
      case '-h': case '--help': opts.help = true; break;
      default: opts.unknown.push(arg);
    }
  }
  return opts;
}

function normalizeRubric(overrides) {
  const rubric = { ...DEFAULT_HOLDOUT_RUBRIC, ...(overrides && typeof overrides === 'object' ? overrides : {}) };
  return rubric;
}

/**
 * 读 append-only ledger。坏行**不丢弃**：静默跳过坏行等于让「已消费」记录凭空消失，
 * 那正是重放保护最不该失守的地方。返回错误让调用方以 exit 2 拒绝。
 */
export function loadLedger(file) {
  if (!fs.existsSync(file)) return { ok: true, entries: [], errors: [] };
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/).map((line, index) => ({ line: line.trim(), no: index + 1 })).filter((x) => x.line);
  const entries = [];
  const errors = [];
  for (const { line, no } of lines) {
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        errors.push({ code: 'ledger-entry-invalid', msg: `第 ${no} 行不是 JSON 对象` });
        continue;
      }
      entries.push(parsed);
    } catch (err) {
      errors.push({ code: 'ledger-corrupt', msg: `第 ${no} 行无法解析：${err.message}` });
    }
  }
  return { ok: errors.length === 0, entries, errors };
}

/**
 * 一次性消费检查：同一个 `runId` 不能重跑，同一 family 也不能再以 holdout 身份评估
 * （否则「看完一次结果再调参再报第二次」就绕过了盲测的全部意义）。
 */
export function checkConsumption(ledgerEntries, { runId, familyIds = [] }) {
  const reasons = [];
  const usedRunIds = new Set(ledgerEntries.map((e) => e?.runId).filter((x) => typeof x === 'string'));
  const usedFamilies = new Set(ledgerEntries.flatMap((e) => (Array.isArray(e?.familyIds) ? e.familyIds : [])));
  if (usedRunIds.has(runId)) reasons.push(`runId 已被消费：${runId}`);
  for (const familyId of familyIds) {
    if (usedFamilies.has(familyId)) reasons.push(`family 已被消费：${familyId}（若据其结果调参，必须转为 dev 并在方案里记录）`);
  }
  return {
    ok: reasons.length === 0,
    reasons,
    usedRunIds: [...usedRunIds],
    usedFamilies: [...usedFamilies],
  };
}

function loadCatalog() {
  const cat = {
    parts: mergeCatalogParts(
      readJsonFile(path.join(ROOT, 'catalog/parts-ldraw.json')).parts,
      readJsonFile(path.join(ROOT, 'catalog/parts.json')).parts,
    ),
    colors: readJsonFile(path.join(ROOT, 'catalog/colors.json')).colors,
  };
  applyMinifigCavityCalibration(cat);
  return cat;
}

/** 跨所有已公开 bench manifest 核对 holdout 照片/真值有没有混进去。 */
export function collectBenchLeaks(dataset, benchDir) {
  if (!fs.existsSync(benchDir)) return { checked: [], leaks: [] };
  const checked = [];
  const leaks = [];
  for (const name of fs.readdirSync(benchDir).sort()) {
    if (!name.endsWith('.json')) continue;
    // 期望锚（*.expectation.sha256）不是 manifest；.json 里只有 *.<ver>.json 才是。
    let manifest = null;
    try { manifest = readJsonFile(path.join(benchDir, name)); } catch { continue; }
    if (!manifest || typeof manifest !== 'object' || manifest.kind !== 'brickkit-photo-benchmark') continue;
    checked.push(name);
    for (const leak of linkBenchManifest(dataset, manifest).leaks) {
      leaks.push({ ...leak, benchmark: name });
    }
  }
  return { checked, leaks };
}

const blankCapabilities = {
  appearance: false, perPart: false, connectionGraph: false, physicalBuild: false, scale: false,
};

/**
 * 一次 holdout 评估（CLI 与测试共用的唯一入口）。
 * 所有分支都先写报告再返回退出码：报告是给人看的，退出码是给脚本看的，两者必须一致。
 */
export async function runHoldout({
  datasetPath, planPath, predPath = null, runId = null, rubricOverrides = null,
  reportPath = 'out/holdout-report.json', ledgerPath = 'bench/fixtures/holdout.run.v1.ledger.jsonl',
  benchDir = 'bench/manifests', diff = true,
} = {}) {
  const reportFile = resolveFrom(reportPath);
  const finish = (exitCode, report) => {
    writeJson(reportFile, report);
    return { exitCode, report, reportFile };
  };

  // 编程调用也守同一条：缺必需输入是用法错误（exit 2），不能靠 path.resolve 抛 TypeError。
  if (typeof datasetPath !== 'string' || datasetPath === '' || typeof planPath !== 'string' || planPath === '') {
    return finish(HOLDOUT_EXIT.usage, {
      schema: HOLDOUT_REPORT_SCHEMA, generatedAt: new Date().toISOString(), verdict: 'holdout-blocked',
      blockedBy: { code: 'dataset-or-plan-missing', msg: '必须提供 datasetPath 与 planPath' },
      scoringCapabilities: { ...blankCapabilities }, results: [],
    });
  }

  // —— 输入读取：任何一处读不到都是 exit 2（参数/schema 问题），不是 pending ——
  let dataset;
  let plan;
  try {
    dataset = readJsonFile(resolveFrom(datasetPath));
  } catch (err) {
    return finish(HOLDOUT_EXIT.usage, {
      schema: HOLDOUT_REPORT_SCHEMA, generatedAt: new Date().toISOString(), verdict: 'holdout-blocked',
      blockedBy: { code: 'dataset-unreadable', msg: String(err.message || err) },
      scoringCapabilities: { ...blankCapabilities }, results: [],
    });
  }
  let planReadError = null;
  try {
    plan = readJsonFile(resolveFrom(planPath));
  } catch (err) {
    plan = null;
    planReadError = { code: 'plan-unreadable', msg: String(err.message || err) };
  }

  const validation = validateDataset(dataset);
  const leakage = detectGroupLeakage(dataset);
  const readiness = holdoutReadiness(dataset, plan);
  const coverage = summarizeCoverage(dataset);
  const rubric = normalizeRubric(rubricOverrides);
  const bench = collectBenchLeaks(dataset, resolveFrom(benchDir));

  const baseReport = {
    schema: HOLDOUT_REPORT_SCHEMA,
    generatedAt: new Date().toISOString(),
    dataset: { id: dataset?.id ?? null, path: String(datasetPath), digest: sha256Of(dataset) },
    plan: { id: plan?.id ?? null, path: String(planPath), status: plan?.status ?? null, digest: plan ? sha256Of(plan) : null },
    rubric,
    rubricDigest: sha256Of(rubric),
    validation: {
      ok: validation.ok,
      errorCount: validation.errors.length,
      warningCount: validation.warnings.length,
      errors: validation.errors,
      warnings: validation.warnings,
      stats: validation.stats,
    },
    leakage,
    benchLeaks: bench.leaks,
    benchChecked: bench.checked,
    readiness,
    coverage,
    scaleAnchors: readiness.scaleAnchors,
    scoringCapabilities: readiness.scoringCapabilities,
  };

  if (planReadError) {
    return finish(HOLDOUT_EXIT.usage, { ...baseReport, verdict: 'holdout-blocked', blockedBy: planReadError, results: [] });
  }

  // —— 阻断：数据/泄漏问题必须评估前就拒绝 ——
  if (!validation.ok || !leakage.ok || bench.leaks.length > 0) {
    return finish(HOLDOUT_EXIT.failed, {
      ...baseReport,
      verdict: 'holdout-blocked',
      blockedBy: {
        code: !validation.ok ? 'dataset-invalid' : (!leakage.ok ? 'group-leakage' : 'bench-leakage'),
        validationErrors: validation.errors.length,
        groupLeaks: leakage.leaks.length,
        benchLeaks: bench.leaks.length,
      },
      results: [],
    });
  }

  // —— 方案本身不合法：绑定/schema 漂移，exit 2 ——
  if (readiness.state === 'invalid') {
    return finish(HOLDOUT_EXIT.usage, {
      ...baseReport,
      verdict: 'holdout-invalid-plan',
      blockedBy: { code: 'holdout-plan-invalid', reasons: readiness.reasons },
      results: [],
    });
  }

  // —— 诚实 pending：这是当前仓库的真实结论，不许被读成通过 ——
  if (readiness.verdict !== 'holdout-ready') {
    return finish(HOLDOUT_EXIT.notCollected, {
      ...baseReport,
      verdict: 'holdout-not-collected',
      pendingReasons: readiness.reasons,
      // 明确写出「本报告没有任何分数」：下游读 JSON 时不必去猜字段为什么缺失。
      scoreNote: 'holdout 尚未采集：本报告不含 part F1 / diff score / scale verdict，不得作为盲测证据。',
      results: [],
    });
  }

  // —— 已采集：必须给待评估模型 + 一次性凭据 ——
  if (!predPath || !runId) {
    return finish(HOLDOUT_EXIT.usage, {
      ...baseReport,
      verdict: 'holdout-blocked',
      blockedBy: { code: 'pred-or-run-id-missing', msg: 'collected holdout 需要 --pred 与 --run-id' },
      results: [],
    });
  }

  const ledgerFile = resolveFrom(ledgerPath);
  const ledger = loadLedger(ledgerFile);
  if (!ledger.ok) {
    return finish(HOLDOUT_EXIT.usage, {
      ...baseReport,
      verdict: 'holdout-blocked',
      blockedBy: { code: 'ledger-corrupt', errors: ledger.errors },
      results: [],
    });
  }

  const holdoutObjects = (Array.isArray(dataset.objects) ? dataset.objects : [])
    .filter((object) => object && object.split === 'holdout');
  const familyIds = [...new Set(holdoutObjects.map((o) => o.familyId).filter((x) => typeof x === 'string'))];
  const consumption = checkConsumption(ledger.entries, { runId, familyIds });
  if (!consumption.ok) {
    return finish(HOLDOUT_EXIT.usage, {
      ...baseReport,
      verdict: 'holdout-already-consumed',
      runId,
      blockedBy: { code: 'holdout-already-consumed', reasons: consumption.reasons },
      results: [],
    });
  }

  let pred;
  try {
    pred = readJsonFile(resolveFrom(predPath));
  } catch (err) {
    return finish(HOLDOUT_EXIT.usage, {
      ...baseReport, verdict: 'holdout-blocked',
      blockedBy: { code: 'pred-unreadable', msg: String(err.message || err) }, results: [],
    });
  }

  const cat = loadCatalog();
  const modelDigest = sha256Of(pred);
  const results = [];

  for (const object of holdoutObjects) {
    const view = evaluationView(dataset, { objectId: object.objectId, attestation: { oneShot: true, runId } });
    const row = { objectId: object.objectId, familyId: object.familyId ?? null, ok: false, reasons: [], partF1: null, scale: null, diff: null };
    if (!view.ok) {
      row.reasons.push(...view.reasons);
      results.push(row);
      continue;
    }

    const truth = view.truth?.modelPath ? readJsonFile(resolveFrom(view.truth.modelPath)) : null;
    if (!truth) {
      // 没有真值模型就不能报件级 F1；留出集至少要能报外观 + 尺度，否则这条对象无法评估。
      // 是否因此判不通过由 rubric.requireTruthModel 决定（默认 true，理由见 DEFAULT_HOLDOUT_RUBRIC）。
      if (rubric.requireTruthModel) row.reasons.push('truth-model-required');
      else row.notes = [...(row.notes || []), 'truth-model-unavailable'];
    } else {
      const gt = evaluateAgainstGroundTruth(pred, truth, cat);
      row.partF1 = gt?.partIdentity?.strict?.f1 ?? null;
      row.poseExact = gt?.poseAlignment?.exactPoseAccuracy ?? null;
      row.graphF1 = gt?.connectionGraph?.overall?.f1 ?? null;
      if (typeof row.partF1 === 'number' && row.partF1 < rubric.minPartF1) {
        row.reasons.push(`partF1 ${row.partF1} < ${rubric.minPartF1}`);
      }
    }

    if (!view.expectedDims) {
      // 没有尺度锚 → 不许给 scale 结论；标 skipped 并明确这条对象「尺度未核验」。
      // 是否因此判不通过由 rubric.requireScaleAnchor 决定（默认 true：一次性机会不赌在「没量过」上）。
      row.scale = { ok: false, skipped: 'expected-dims-missing' };
      if (rubric.requireScaleAnchor) row.reasons.push('expected-dims-required');
      else row.notes = [...(row.notes || []), 'expected-dims-missing'];
    } else {
      let built = null;
      try {
        const span = computeModelSpan(pred, cat);
        built = { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates };
      } catch (err) {
        row.reasons.push(`model-span-failed:${String(err.message || err)}`);
      }
      row.scale = evaluateScaleGate({
        reconstructed: built,
        expected: view.expectedDims,
        tolerance: rubric.scaleTolerance,
        minVolumeRatio: rubric.minVolumeRatio,
        label: object.objectId,
      });
      if (!row.scale.ok) row.reasons.push('scale-gate-failed');
    }

    const photoFiles = (view.photos || []).map((p) => (typeof p.file === 'string' ? p.file : null)).filter(Boolean);
    const missingFiles = photoFiles.filter((f) => !fs.existsSync(path.isAbsolute(f) ? f : path.join(ROOT, f)));
    if (photoFiles.length === 0) {
      row.reasons.push('holdout-photos-empty');
    } else if (missingFiles.length > 0) {
      // 文件不在盘上：宁可不打分，也不拿 0 分冒充分数。
      row.reasons.push(`holdout-photos-missing:${missingFiles.join(',')}`);
    } else if (diff) {
      const report = await runDiff(pred, cat, { photos: view.photos }, ROOT, {
        outDir: path.join(path.dirname(reportFile), `${object.objectId}-diff`),
        mode: 'joint',
      });
      const score = report?.overall?.score ?? null;
      row.diff = { score, structuralGate: report?.structuralGate ?? null };
      if (typeof score !== 'number' || score < rubric.minDiffScore) {
        row.reasons.push(`diffScore ${score} < ${rubric.minDiffScore}`);
      }
      if (rubric.requireStructuralGate && report?.structuralGate?.passed !== true) {
        row.reasons.push('structuralGate.passed !== true');
      }
    }

    row.ok = row.reasons.length === 0;
    results.push(row);
  }

  const passed = results.length > 0 && results.every((r) => r.ok);
  const verdict = passed ? 'blind-test-passed' : 'blind-test-failed';
  const entry = {
    schema: HOLDOUT_LEDGER_SCHEMA,
    runId,
    at: new Date().toISOString(),
    verdict,
    datasetId: baseReport.dataset.id,
    planId: baseReport.plan.id,
    datasetDigest: baseReport.dataset.digest,
    datasetBlob: dataset,
    planDigest: baseReport.plan.digest,
    planBlob: plan,
    rubricDigest: baseReport.rubricDigest,
    rubric,
    modelDigest,
    modelPath: String(predPath),
    familyIds,
    objectIds: results.map((r) => r.objectId),
    results,
  };
  fs.mkdirSync(path.dirname(ledgerFile), { recursive: true });
  fs.appendFileSync(ledgerFile, `${JSON.stringify(entry)}\n`, 'utf8');

  return finish(passed ? HOLDOUT_EXIT.passed : HOLDOUT_EXIT.failed, {
    ...baseReport,
    runId,
    model: { path: String(predPath), digest: modelDigest },
    verdict,
    ledger: { file: path.relative(ROOT, ledgerFile).split(path.sep).join('/'), appended: true },
    results,
  });
}

// ------------------------------------------------------------------ CLI

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (opts.unknown.length > 0 || !opts.dataset || !opts.plan) {
    for (const item of opts.unknown) console.error(`无法识别的参数：${item}`);
    if (!opts.dataset) console.error('缺少 --dataset');
    if (!opts.plan) console.error('缺少 --plan');
    console.error(USAGE);
    process.exit(HOLDOUT_EXIT.usage);
  }
  let rubricOverrides = null;
  if (opts.rubric) {
    try {
      rubricOverrides = readJsonFile(resolveFrom(opts.rubric));
    } catch (err) {
      console.error(`--rubric 读取失败：${err.message}`);
      process.exit(HOLDOUT_EXIT.usage);
    }
  }
  const out = await runHoldout({
    datasetPath: opts.dataset,
    planPath: opts.plan,
    predPath: opts.pred,
    runId: opts.runId,
    rubricOverrides,
    reportPath: opts.report,
    ledgerPath: opts.ledger,
    benchDir: opts.benchDir,
    diff: opts.diff,
  });
  if (opts.json) {
    console.log(JSON.stringify(out.report, null, 2));
  } else {
    const r = out.report;
    console.log(`holdout 结论：${r.verdict}（exit ${out.exitCode}，报告 ${path.relative(ROOT, out.reportFile)}）`);
    console.log(`dataset=${r.dataset?.id ?? '-'} · plan.status=${r.plan?.status ?? '-'} · readiness=${r.readiness?.state ?? '-'}`);
    if (r.pendingReasons?.length) {
      console.log('pending 原因：');
      for (const reason of r.pendingReasons) console.log(`  - ${reason}`);
    }
    if (r.blockedBy) console.log(`阻断：${JSON.stringify(r.blockedBy)}`);
    if (r.results?.length) {
      for (const row of r.results) {
        console.log(`  ${row.objectId}：${row.ok ? '通过' : `未通过（${row.reasons.join('；')}）`}`);
      }
    }
  }
  process.exit(out.exitCode);
}
