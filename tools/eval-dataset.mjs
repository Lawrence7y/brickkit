// 评测清单校验工具：校验 S03 数据清单（字段/分组/泄漏/覆盖率），并可打印
// 「优化器实际能看到什么」，用于人工核对留出样本没有被提前暴露。
//
// 用法：
//   node tools/eval-dataset.mjs <dataset.json> [--json] [--strict]
//   node tools/eval-dataset.mjs <dataset.json> --optimizer-view <objectId> [--split dev|holdout] [--json]
//   node tools/eval-dataset.mjs <dataset.json> --check-inputs <spec.json> [--strict] [--json]
//   node tools/eval-dataset.mjs <dataset.json> --holdout-status <plan.json> [--report <out.json>] [--json]
//   node tools/eval-dataset.mjs <dataset.json> --part-f1 <eval-gt报告.json> [--ceilings <夹具>] [--floors a,b,c] [--strict]
//   node tools/eval-dataset.mjs <dataset.json> --evidence [--report <out.json>] [--json] [--strict]
//
//   --strict                 有 error 或 leakage 时退出码 1，否则 0
//   --json                   只输出 JSON（不混任何人类可读文本）
//   --evidence               **专属模式**：只输出 {evidence}（报告文件也只含 evidence），不输出 validation /
//                            leakage / scaleAnchors 等详情；只统计 dev，holdout 内容与路径不输出。
//                           不能与 optimizer-view / check-inputs / holdout-status / part-f1 等详情模式混用。
//   --optimizer-view <id>    打印 optimizerView 结果（优化器可见照片 / 被扣留照片 / 精简真值）
//   --split dev|holdout      optimizer-view 的请求分组，默认 dev
//   --check-inputs <file>    把「即将喂给优化器的 objectId/photoId/modelPath」拿去跑 holdout 硬拦截
//   --holdout-status <plan>  读 holdout 方案（brickkit-holdout-plan/1）并给出 readiness；
//                            **不会**把它读成通过：未采集时 state=declared / verdict=holdout-not-collected
//   --part-f1 <report>       对一份 `tools/eval-gt.mjs` 的报告跑 Part 级 F1 门禁
//                            （`tools/part-f1-gate.mjs`），把 verdict 写进 --report 与人类可读摘要。
//                            **缺上界一律 fail-closed（ceiling-missing）**，绝不"跳过"。
//   --ceilings <fixture>     Part 级上界夹具（缺省 bench/fixtures/part-f1-ceilings.v1.json）
//   --floors a,b,c           Part 级绝对下限，顺序 partOnlyMin,partColorMin,connMin（缺省 0.3,0.2,0.1）
//   --report <file>          普通模式写 validation / leakage / coverage / scaleAnchors（含 readiness / partF1）JSON；
//                            --evidence 专属模式只写 {generatedAt, evidence}，绝不写 holdout 详情
//
// 本工具只读取清单并做纯数据判定，不执行任何外部命令。
import fs from 'node:fs';
import path from 'node:path';
import { DATASET_SCHEMA, SPLITS, TRUTH_LEVELS, detectGroupLeakage, optimizerView, summarizeCoverage, validateDataset, assertOptimizerInputSplit } from '../src/core/optimize/dataset.js';
import { holdoutReadiness, summarizeScaleAnchors, validateHoldoutPlan } from '../src/core/optimize/holdout.js';
import { evaluatePartF1Gate, pickCeilingEntry, DEFAULT_FLOORS } from './part-f1-gate.mjs';
import { buildEvidenceReport, EVIDENCE_CLASSES, EVIDENCE_CLASS_LABELS, EVIDENCE_METRIC_LABELS } from '../src/core/optimize/dataset-evidence.js';

const DEFAULT_CEILINGS = 'bench/fixtures/part-f1-ceilings.v1.json';

const USAGE = `用法：
  node tools/eval-dataset.mjs <dataset.json> [--json] [--strict]
  node tools/eval-dataset.mjs <dataset.json> --optimizer-view <objectId> [--split dev|holdout] [--json]
  node tools/eval-dataset.mjs <dataset.json> --check-inputs <spec.json> [--strict] [--json]
  node tools/eval-dataset.mjs <dataset.json> --holdout-status <plan.json> [--report <out.json>] [--json]
  node tools/eval-dataset.mjs <dataset.json> --part-f1 <eval-gt报告.json> [--ceilings <夹具>] [--floors a,b,c] [--strict]
  node tools/eval-dataset.mjs <dataset.json> --evidence [--report <out.json>] [--json] [--strict]

选项：
  --strict                 有 error 或 leakage 时退出码 1，否则 0
  --json                   只输出 JSON
  --optimizer-view <id>    打印优化器可见范围（照片 / 被扣留照片 / 精简真值）
  --split dev|holdout      optimizer-view 的请求分组，默认 dev
  --check-inputs <file>    对「即将喂给优化器的输入」做 holdout 硬拦截（{"objectIds":[],"photoIds":[],"modelPaths":[]}）
  --holdout-status <plan>  holdout 方案就绪判定（未采集 → holdout-not-collected，绝不冒充通过）
  --part-f1 <report>       对 eval-gt 报告做 Part 级 F1 门禁（缺上界 → ceiling-missing，绝不冒充通过）
  --ceilings <fixture>     Part 级上界夹具，缺省 ${DEFAULT_CEILINGS}
  --floors a,b,c           Part 级绝对下限 partOnlyMin,partColorMin,connMin，缺省 0.3,0.2,0.1
  --evidence               开发集证据分级**专属模式**：只输出 {evidence}（或中文证据报告）；
                           只统计 dev，holdout 内容与路径一律不输出；不得与下面任何详情模式混用：
                           --optimizer-view / --split / --check-inputs / --holdout-status / --part-f1 / --ceilings / --floors。
                           --strict 仍按 error/分组泄漏给出退出码 1，但不输出其明细。
  --report <file>          普通模式写 validation/leakage/coverage/scaleAnchors(/readiness/partF1) JSON；
                           --evidence 模式只写 {generatedAt, evidence}
  --help                   打印本用法

退出码：
  0  校验完成（不加 --strict 时永远 0：本工具默认只报告、不拦截）
  1  --strict 下存在 error / 分组泄漏 / 留出泄漏、holdout 方案与清单交叉验证不一致（state=invalid），
     或 --part-f1 的 Part 级门禁不通过
  2  用法错误（参数缺失、无法识别的参数、文件无法解析）

注意：holdout「未采集」（plan.status=declared）**不会**让 --strict 返回 1 —— 那是 pending 不是错误，
它的专属退出码 4 由 tools/eval-holdout.mjs 表达。

示例：
  node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --strict
  node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --optimizer-view lantern-real-gt4 --json
  node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json \\
    --holdout-status bench/fixtures/holdout.plan.v1.json --report out/dataset.status.json --json
  node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json \\
    --part-f1 out/lantern.eval.json --ceilings bench/fixtures/part-f1-ceilings.v1.json --strict
  node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --evidence --json --strict
  node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --evidence --report out/dataset.evidence.json`;

const VALUE_FLAGS = new Set(['optimizer-view', 'split', 'check-inputs', 'holdout-status', 'report', 'part-f1', 'ceilings', 'floors']);
const BOOL_FLAGS = new Set(['json', 'strict', 'help', 'evidence']);
const EVIDENCE_CONFLICT_FLAGS = new Set([
  'optimizer-view', 'split', 'check-inputs', 'holdout-status', 'part-f1', 'ceilings', 'floors',
]);

const parseArgs = (argv) => {
  const options = {
    file: null, json: false, strict: false, help: false, evidence: false,
    flags: [],
    optimizerView: null, split: 'dev', checkInputs: null, holdoutStatus: null, report: null,
    partF1: null, ceilings: null, floors: null, unknown: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      if (options.file === null) options.file = arg;
      else options.unknown.push(arg);
      continue;
    }
    const name = arg.slice(2);
    options.flags.push(name);
    if (VALUE_FLAGS.has(name)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        options.unknown.push(`${arg}（缺少取值）`);
        continue;
      }
      i += 1;
      if (name === 'split') options.split = value;
      else if (name === 'check-inputs') options.checkInputs = value;
      else if (name === 'holdout-status') options.holdoutStatus = value;
      else if (name === 'report') options.report = value;
      else if (name === 'part-f1') options.partF1 = value;
      else if (name === 'ceilings') options.ceilings = value;
      else if (name === 'floors') options.floors = value;
      else options.optimizerView = value;
      continue;
    }
    if (BOOL_FLAGS.has(name)) {
      options[name] = true;
      continue;
    }
    options.unknown.push(arg);
  }
  return options;
};

const pad = (text, width) => `${text}${' '.repeat(Math.max(0, width - [...text].length))}`;
const countPairs = (buckets) => Object.entries(buckets).map(([key, v]) => `${pad(key, 20)}对象 ${v.objects} · 照片 ${v.photos}`);

const printList = (title, list) => {
  if (list.length === 0) return;
  console.log(`${title}：`);
  for (const item of list) {
    console.log(`  [${item.code}] ${item.path}：${item.msg}`);
  }
};

const printHuman = (manifest, validation, leakage, coverage) => {
  const title = [manifest.id, manifest.schema].filter((v) => typeof v === 'string' && v !== '').join('（') + (manifest.id && manifest.schema ? '）' : '');
  console.log(`清单：${title || '(未命名)'}`);
  console.log(`对象 ${validation.stats.objects} 个 · 照片 ${validation.stats.photos} 张`);
  console.log(`错误 ${validation.errors.length} 条 · 警告 ${validation.warnings.length} 条`);
  printList('错误', validation.errors);
  printList('警告', validation.warnings);

  console.log('按 sourceType（对象 · 照片）：');
  for (const line of countPairs(validation.stats.bySourceType)) console.log(`  ${line}`);
  console.log('按 split（对象 · 照片）：');
  for (const line of countPairs(validation.stats.bySplit)) console.log(`  ${line}`);
  console.log('按 truthLevel（对象 · 照片，覆盖率口径）：');
  for (const line of countPairs(coverage.byTruthLevel)) console.log(`  ${line}`);

  if (leakage.ok) {
    console.log('泄漏检查：未发现分组泄漏（0 条）');
  } else {
    console.log(`泄漏检查：发现 ${leakage.leaks.length} 条泄漏`);
    for (const leak of leakage.leaks) {
      console.log(`  [${leak.code}] ${leak.objectId}：${leak.detail}`);
    }
  }

  console.log(`真实数据结论：${coverage.realDataPending ? 'real-data-pending（尚无真实实拍对象）' : '已有真实实拍对象（仍可能缺留出集或逐件真值）'}`);
  if (coverage.realDataPendingReasons.length > 0) {
    console.log('  待补齐：');
    for (const reason of coverage.realDataPendingReasons) console.log(`  - ${reason}`);
  } else {
    console.log('  待补齐：（无）');
  }

  const blocking = validation.errors.length + leakage.leaks.length;
  console.log(blocking === 0 ? '闸门：通过（无 error、无泄漏）' : `闸门：未通过（${blocking} 项阻断，含 error ${validation.errors.length} 条、泄漏 ${leakage.leaks.length} 条）`);
};

const printOptimizerView = (view, objectId, split) => {
  console.log(`优化器可见范围：objectId=${objectId} · 请求 split=${split}`);
  console.log(`结论：${view.ok ? '可用' : '拒绝'}${view.reasons.length > 0 ? `（${view.reasons.join(', ')}）` : ''}`);
  console.log(`可见照片 ${view.photos.length} 张（只含 role=appearance 且 split=dev）：`);
  for (const photo of view.photos) {
    console.log(`  ${photo.id}  ${photo.file}  az=${photo.azimuth} el=${photo.elevation} role=${photo.role} split=${photo.split}`);
  }
  console.log(`被扣留照片 ${view.withheld.count} 张${view.withheld.count > 0 ? `：${view.withheld.ids.join('、')}` : ''}`);
  console.log(view.truth ? `透出真值：level=${view.truth.level} source=${view.truth.source}` : '透出真值：null（留出或无真值时不给真值细节）');
};

const printEvidenceHuman = (evidence) => {
  const s = evidence.summary;
  const classLine = EVIDENCE_CLASSES
    .filter((key) => s.byEvidenceClass[key] > 0)
    .map((key) => `${EVIDENCE_CLASS_LABELS[key]} ${s.byEvidenceClass[key]}`)
    .join(' · ') || '无';
  const truthLine = TRUTH_LEVELS
    .filter((key) => s.truthLevels[key] > 0)
    .map((key) => `${key} ${s.truthLevels[key]}`)
    .join(' · ') || '无';
  const metricLine = Object.keys(EVIDENCE_METRIC_LABELS)
    .map((key) => `${EVIDENCE_METRIC_LABELS[key]} ${s.supportedMetrics[key]}`)
    .join(' · ');

  console.log(`开发集证据报告（仅 dev；holdout 对象 ${s.holdoutObjectsExcluded} 个不进入本报告，内容与路径均不输出）`);
  console.log(`开发对象 ${s.devObjects} 个：${classLine}`);
  console.log(`人工掩膜复核：已审 ${s.maskReview.reviewed}/${s.maskReview.scoringPhotos} 张（未审 ${s.maskReview.unreviewed} 张，对象级完成 ${s.maskReview.objectsComplete}/${s.devObjects}）`);
  console.log(`尺度锚：合法 ${s.scaleAnchors.valid} · 非法 ${s.scaleAnchors.invalid} · 缺失 ${s.scaleAnchors.missing} · 来源未注明 ${s.scaleAnchors.undocumented}`);
  console.log(`真值等级：${truthLine}`);
  console.log(`可支持指标：${metricLine}`);
  console.log('逐个开发对象：');
  for (const item of evidence.objects) {
    const supported = Object.keys(EVIDENCE_METRIC_LABELS)
      .filter((key) => item.supportedMetrics[key])
      .map((key) => EVIDENCE_METRIC_LABELS[key])
      .join('/') || '无';
    const scale = !item.scaleAnchor.present ? '无锚'
      : !item.scaleAnchor.valid ? '非法'
        : item.scaleAnchor.provenance === 'documented' ? `合法/${item.scaleAnchor.sourceKind}` : '合法/来源未注明';
    console.log(`  [${item.evidenceClassLabel}] ${item.objectId}：真值 ${item.truth.level}${item.truth.independent ? '(独立来源)' : ''} · 掩膜 ${item.maskReview.reviewed}/${item.maskReview.scoringPhotos} · 尺度 ${scale} · 支持 ${supported}${item.gapCodes.length ? ` · 缺 ${item.gapCodes.join('、')}` : ''}`);
  }
  console.log('汇总缺失项与下一步：');
  if (s.gaps.length === 0) {
    console.log('  （无）');
  } else {
    for (const gap of s.gaps) console.log(`  - [${gap.code}] ${gap.count} 个对象：${gap.nextStep}`);
  }
};

/**
 * --evidence 专属模式：只产出证据报告，不进入普通模式的任何详情输出。
 * 错误/泄漏只用于 --strict 退出码，绝不把其明细（可能含 holdout 内容）写到 stdout / report / stderr。
 */
const runEvidenceMode = (manifest, options) => {
  const evidence = buildEvidenceReport(manifest);
  const validation = validateDataset(manifest);
  const leakage = detectGroupLeakage(manifest);
  const blocked = validation.errors.length > 0 || leakage.leaks.length > 0;
  const payload = { evidence };

  if (options.report) {
    const reportFile = path.resolve(process.cwd(), options.report);
    fs.mkdirSync(path.dirname(reportFile), { recursive: true });
    fs.writeFileSync(reportFile, `${JSON.stringify({ generatedAt: new Date().toISOString(), ...payload }, null, 2)}\n`, 'utf8');
    if (!options.json) console.log(`报告已写入：${options.report}`);
  }

  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    printEvidenceHuman(evidence);
    console.log(`闸门：${blocked ? '未通过' : '通过'}（error ${validation.errors.length} 条 · 分组泄漏 ${leakage.leaks.length} 条；明细不在证据模式输出）`);
  }
  process.exit(options.strict && blocked ? 1 : 0);
};

const main = () => {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (process.argv.slice(2).length === 0) {
    // 无参数：用法打到 stdout（便于管道读），退出码 2 表示「用法错误」
    console.log(USAGE);
    process.exit(2);
  }
  if (options.unknown.length > 0 || options.file === null) {
    if (options.unknown.length > 0) console.error(`无法识别的参数：${options.unknown.join('、')}`);
    else console.error('缺少清单文件路径');
    console.error(USAGE);
    process.exit(2);
  }
  if (options.evidence) {
    const conflicts = options.flags.filter((flag) => EVIDENCE_CONFLICT_FLAGS.has(flag));
    if (conflicts.length > 0) {
      console.error(`--evidence 是专属模式，不能与 ${conflicts.map((flag) => `--${flag}`).join('、')} 混用：这些模式会输出清单详情（可能含 holdout 内容）`);
      console.error(USAGE);
      process.exit(2);
    }
  }

  const file = path.resolve(process.cwd(), options.file);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    // 证据模式不回显清单路径或原始错误：它们可能带上用户本地的留出目录名。
    if (options.evidence) console.error('读取或解析清单失败：证据模式不回显路径与原始错误');
    else console.error(`读取或解析清单失败：${file}\n  ${error.message}`);
    process.exit(1);
  }

  if (options.evidence) runEvidenceMode(manifest, options);

  if (options.optimizerView !== null) {
    if (!SPLITS.includes(options.split)) {
      console.error(`--split 只接受 ${SPLITS.join(' / ')}（收到 ${options.split}）`);
      process.exit(2);
    }
    const view = optimizerView(manifest, { objectId: options.optimizerView, split: options.split });
    if (options.json) {
      console.log(JSON.stringify({ dataset: manifest.id ?? null, objectId: options.optimizerView, split: options.split, view }, null, 2));
    } else {
      printOptimizerView(view, options.optimizerView, options.split);
    }
    process.exit(view.ok ? 0 : 1);
  }

  const validation = validateDataset(manifest);
  const leakage = detectGroupLeakage(manifest);
  const coverage = summarizeCoverage(manifest);
  const scaleAnchors = summarizeScaleAnchors(manifest);
  let inputGuard = null;
  if (options.checkInputs) {
    const spec = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), options.checkInputs), 'utf8'));
    inputGuard = assertOptimizerInputSplit(manifest, spec);
  }
  // holdout 方案就绪判定：这是**独立**于 dataset 校验的一层结论。
  // 关键语义：`verdict` 只可能是 holdout-not-collected 或 holdout-ready，且后者要求方案 status=collected
  // 且 dataset 交叉验证一致。读了方案文件本身不构成任何通过证据。
  let holdout = null;
  if (options.holdoutStatus) {
    let plan = null;
    let planError = null;
    try {
      const raw = fs.readFileSync(path.resolve(process.cwd(), options.holdoutStatus), 'utf8');
      plan = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch (err) {
      planError = err;
    }
    if (planError) {
      console.error(`读取或解析 holdout 方案失败：${options.holdoutStatus}\n  ${planError.message}`);
      process.exit(2);
    }
    holdout = {
      plan: options.holdoutStatus,
      planValidation: validateHoldoutPlan(plan),
      readiness: holdoutReadiness(manifest, plan),
    };
  }

  // Part 级 F1 门禁（B2.4）：对一个**已存在的** eval-gt 报告做判定，不重跑评测。
  // 三处 fail-closed：报告读不出（exit 2，参数/文件问题）、上界缺失（ceiling-missing）、缺观测值。
  let partF1 = null;
  if (options.partF1) {
    let gtReport = null;
    try {
      const raw = fs.readFileSync(path.resolve(process.cwd(), options.partF1), 'utf8');
      gtReport = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch (err) {
      console.error(`读取或解析 eval-gt 报告失败：${options.partF1}\n  ${err.message}`);
      process.exit(2);
    }
    let fixture = null;
    const ceilingsFile = options.ceilings || DEFAULT_CEILINGS;
    try {
      const raw = fs.readFileSync(path.resolve(process.cwd(), ceilingsFile), 'utf8');
      fixture = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
    } catch (err) {
      // 夹具读不出**不是**退出码 2（用法没错），而是 ceiling-missing：门禁照旧 fail-closed。
      fixture = null;
      if (!options.json) console.error(`提示：上界夹具不可读（${ceilingsFile}）：${err.message}`);
    }
    const entry = fixture ? pickCeilingEntry(fixture, {
      // eval-gt CLI 会把真值路径写进回包的 `truthPath`；手工准备的报告可能没有，此时退回 null
      // （门禁随后以 `ceiling-missing` fail-closed，不会误判为通过）。
      truthPath: typeof gtReport?.truthPath === 'string' ? gtReport.truthPath : null,
    }) : null;
    const floors = options.floors ? parseFloors(options.floors) : null;
    if (options.floors && floors === null) {
      console.error(`--floors 解析失败：只接受 "partOnlyMin,partColorMin,connMin" 三个 0..1 的数（收到 ${options.floors}）`);
      process.exit(2);
    }
    partF1 = {
      report: options.partF1,
      ceilings: ceilingsFile,
      ceilingMatched: Boolean(entry),
      ...evaluatePartF1Gate({ gtReport, ceilings: entry, ...(floors ? { floors } : {}) }),
    };
  }

  const payload = {
    dataset: { id: manifest.id ?? null, schema: manifest.schema ?? null, createdAt: manifest.createdAt ?? null },
    validation: { ok: validation.ok, errorCount: validation.errors.length, warningCount: validation.warnings.length, errors: validation.errors, warnings: validation.warnings, stats: validation.stats },
    leakage,
    coverage,
    scaleAnchors,
    ...(holdout ? { holdout } : {}),
    ...(inputGuard ? { inputGuard } : {}),
    ...(partF1 ? { partF1 } : {}),
  };

  if (options.report) {
    const reportFile = path.resolve(process.cwd(), options.report);
    fs.mkdirSync(path.dirname(reportFile), { recursive: true });
    fs.writeFileSync(reportFile, `${JSON.stringify({ generatedAt: new Date().toISOString(), ...payload }, null, 2)}\n`, 'utf8');
    if (!options.json) console.log(`报告已写入：${options.report}`);
  }

  if (options.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    printHuman(manifest, validation, leakage, coverage);
    console.log(`尺度锚：${scaleAnchors.withExpectedDims}/${scaleAnchors.total} 个对象有 expectedDims（${scaleAnchors.undocumented} 个没有写来源说明）`);
    if (holdout) {
      const r = holdout.readiness;
      console.log(`holdout 就绪：state=${r.state} · verdict=${r.verdict}（方案 ${holdout.plan}，status=${r.planStatus ?? '缺失'}）`);
      console.log(`  holdout 对象 ${r.holdoutObjects} 个 · 计划对象 ${r.plannedObjectIds.length} 个`);
      for (const reason of r.reasons) console.log(`  - ${reason}`);
      if (r.verdict !== 'holdout-ready') {
        console.log('  说明：holdout 尚未采集时只能报 holdout-not-collected；一次性评估请用 node tools/eval-holdout.mjs（exit 4 = 未采集）。');
      }
    }
    if (inputGuard && !inputGuard.ok) {
      console.log(`优化器输入拦截：发现 ${inputGuard.violations.length} 条留出泄漏风险`);
      for (const v of inputGuard.violations) console.log(`  [${v.code}] ${v.target}：${v.detail}`);
    }
    if (partF1) {
      console.log(`Part F1 门禁：${partF1.ok ? '通过' : `未通过（${partF1.code}）`}（报告 ${partF1.report}，上界 ${partF1.ceilings}${partF1.ceilingMatched ? '' : ' · 未匹配到条目'}）`);
      console.log(`  Part-only F1 ${fmt(partF1.observed.partOnlyF1)} / 门槛 ${fmt(partF1.required.partOnlyMin)}`
        + ` · Part+Color F1 ${fmt(partF1.observed.partColorF1)} / 门槛 ${fmt(partF1.required.partColorMin)}`
        + ` · Connection F1 ${fmt(partF1.observed.connF1)} / 门槛 ${fmt(partF1.required.connMin)}`);
      for (const reason of partF1.reasons) console.log(`  - ${reason}`);
    }
  }

  const blocking = validation.errors.length > 0 || leakage.leaks.length > 0 || (inputGuard ? !inputGuard.ok : false)
    // plan 交叉验证失败（state=invalid）属于「数据坏了」：--strict 下与 error/泄漏同级。
    // pending（declared / 未采集）**不**进这一项——它不是错误，由 eval-holdout 的 exit 4 表达。
    || (holdout ? holdout.readiness.state === 'invalid' : false)
    // Part 级门禁不通过（含 ceiling-missing）：--strict 下同样是阻断。
    // 它与 holdout pending 不同——pending 是「还没采集」，而 Part F1 不达标是「采集到了但还原错了」，
    // 属于必须阻断的结论；ceiling-missing 也阻断，因为没有上界就无法声称达标。
    || (partF1 ? !partF1.ok : false);
  // 退出码口径：holdout pending **不**用 1 表达（1 是「数据坏了」）；未采集由 eval-holdout 的 exit 4 专属表达。
  process.exit(options.strict && blocking ? 1 : 0);
};

/** `--floors a,b,c` → `{ partOnlyMin, partColorMin, connMin }`；任一非法返回 null（由调用方报用法错误）。 */
function parseFloors(text) {
  const parts = String(text).split(',').map((s) => s.trim());
  if (parts.length !== 3) return null;
  const nums = parts.map((s) => (s === '' ? NaN : Number(s)));
  if (nums.some((n) => !Number.isFinite(n) || n < 0 || n > 1)) return null;
  return { partOnlyMin: nums[0], partColorMin: nums[1], connMin: nums[2] };
}

const fmt = (v) => (v === null || v === undefined ? '缺' : Number(v).toFixed(4));

main();
