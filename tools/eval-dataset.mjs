// 评测清单校验工具：校验 S03 数据清单（字段/分组/泄漏/覆盖率），并可打印
// 「优化器实际能看到什么」，用于人工核对留出样本没有被提前暴露。
//
// 用法：
//   node tools/eval-dataset.mjs <dataset.json> [--json] [--strict]
//   node tools/eval-dataset.mjs <dataset.json> --optimizer-view <objectId> [--split dev|holdout] [--json]
//
//   --strict                 有 error 或 leakage 时退出码 1，否则 0
//   --json                   只输出 JSON（不混任何人类可读文本）
//   --optimizer-view <id>    打印 optimizerView 结果（优化器可见照片 / 被扣留照片 / 精简真值）
//   --split dev|holdout      optimizer-view 的请求分组，默认 dev
//
// 本工具只读取清单并做纯数据判定，不执行任何外部命令。
import fs from 'node:fs';
import path from 'node:path';
import { DATASET_SCHEMA, SPLITS, detectGroupLeakage, optimizerView, summarizeCoverage, validateDataset, assertOptimizerInputSplit } from '../src/core/optimize/dataset.js';

const USAGE = `用法：
  node tools/eval-dataset.mjs <dataset.json> [--json] [--strict]
  node tools/eval-dataset.mjs <dataset.json> --optimizer-view <objectId> [--split dev|holdout] [--json]

选项：
  --strict                 有 error 或 leakage 时退出码 1，否则 0
  --json                   只输出 JSON
  --optimizer-view <id>    打印优化器可见范围（照片 / 被扣留照片 / 精简真值）
  --split dev|holdout      optimizer-view 的请求分组，默认 dev
  --help                   打印本用法

示例：
  node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --strict
  node tools/eval-dataset.mjs bench/fixtures/dataset.dev.v1.json --optimizer-view lantern-real-gt4 --json`;

const VALUE_FLAGS = new Set(['optimizer-view', 'split', 'check-inputs']);
const BOOL_FLAGS = new Set(['json', 'strict', 'help']);

const parseArgs = (argv) => {
  const options = { file: null, json: false, strict: false, help: false, optimizerView: null, split: 'dev', unknown: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      if (options.file === null) options.file = arg;
      else options.unknown.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (VALUE_FLAGS.has(name)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) {
        options.unknown.push(`${arg}（缺少取值）`);
        continue;
      }
      i += 1;
      if (name === 'split') options.split = value;
      else if (name === 'check-inputs') options.checkInputs = value;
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

  const file = path.resolve(process.cwd(), options.file);
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.error(`读取或解析清单失败：${file}\n  ${error.message}`);
    process.exit(1);
  }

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
  let inputGuard = null;
  if (options.checkInputs) {
    const spec = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), options.checkInputs), 'utf8'));
    inputGuard = assertOptimizerInputSplit(manifest, spec);
  }

  if (options.json) {
    console.log(JSON.stringify({
      dataset: { id: manifest.id ?? null, schema: manifest.schema ?? null, createdAt: manifest.createdAt ?? null },
      validation: { ok: validation.ok, errorCount: validation.errors.length, warningCount: validation.warnings.length, errors: validation.errors, warnings: validation.warnings, stats: validation.stats },
      leakage,
      coverage,
      ...(inputGuard ? { inputGuard } : {}),
    }, null, 2));
  } else {
    printHuman(manifest, validation, leakage, coverage);
    if (inputGuard && !inputGuard.ok) {
      console.log(`优化器输入拦截：发现 ${inputGuard.violations.length} 条留出泄漏风险`);
      for (const v of inputGuard.violations) console.log(`  [${v.code}] ${v.target}：${v.detail}`);
    }
  }

  const blocking = validation.errors.length > 0 || leakage.leaks.length > 0 || (inputGuard ? !inputGuard.ok : false);
  process.exit(options.strict && blocking ? 1 : 0);
};

main();
