#!/usr/bin/env node
/**
 * `plan-repair` 命令行入口：**默认只出报告**，写模型必须显式 `--out`。
 *
 * 护栏（与 docs/plan-repair.md 第 2 节逐条对应）：
 *   · stdout 默认是人读的文本报告；`--json` 才输出机器可解析的 JSON；
 *   · `--out` 只写**新文件**：目标等于输入模型、或目标已存在，一律拒绝（防止覆盖原稿）；
 *   · 计划没有任何步骤时拒绝写模型（写一份与输入逐字相同的副本没有任何意义）；
 *   · `--lock` 的手工锁永远生效；`--no-auto-protect` 只关自动保护那一层。
 *
 * 退出码：0 = solved（计划完成且模型通过全部审计）；1 = partial / no-solution
 * （报告仍然可用，只是没修完或没找到）；2 = 用法 / 读文件 / 写文件错误。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts } from '../src/core/core.js';
import { diagnosePivots } from '../src/core/repair/pivot-check.js';
import { planRepair } from '../src/core/repair/planner.js';
import { renderPlanText } from '../src/core/repair/planner-steps.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const USAGE = `用法: node tools/plan-repair.mjs <model.brick.json> [选项]

默认只打印报告（人读文本），不写模型。选项:
  --out <path>                显式写出计划模型（只写新文件；等于输入或已存在即拒绝）
  --report <path>             把 JSON 报告写到新文件（同样不覆盖）
  --json                      把 JSON 报告打到 stdout（配合 --pretty 美化）
  --pretty                    美化 JSON 输出
  --lock <id,id,...>          手工锁定零件（可重复；autoProtect 关闭时仍生效）
  --no-auto-protect           关闭「可见 + 不确定件」自动保护（手工锁不受影响）
  --pivot-check               在 JSON 报告中只读检查计划结果的转轴、支撑和采样行程
  --local-joint-repair        显式启用局部等价合并、重铺和互补合页联合修复（手工/结构/语义锁仍生效）
  --allow-remove              显式允许族模块删除零件（默认禁止删除）
  --max-depth <n>             最多连续动作数（默认 4）
  --beam-width <n>            每层保留状态数（默认 4）
  --max-evaluations <n>       门禁评估次数上限（默认 48）
  --max-family-evaluations <n> 族内候选生成评估次数上限（默认 128）
  --candidates-per-family <n> 每族每层最多接收的候选数（默认 4）
  --max-external-expansion <0|1> 接缝族（T1）端点层外扩开关（默认 0；1 = 允许轴向多一格的普通砖/板）
  --help                      显示本说明

退出码: 0 = solved；1 = partial / no-solution；2 = 用法或读写错误。
`;

const BOOLEAN_FLAGS = new Set(['help', 'json', 'pretty', 'no-auto-protect', 'allow-remove', 'local-joint-repair', 'pivot-check']);
const VALUE_FLAGS = new Set([
  'out', 'report', 'lock', 'max-depth', 'beam-width', 'max-evaluations',
  'max-family-evaluations', 'candidates-per-family', 'max-external-expansion',
]);

/** 解析 argv（纯函数，便于测试；不读文件系统）。 */
export function parseArgs(argv = []) {
  const args = { positionals: [], lockedIds: [] };
  for (let i = 0; i < argv.length; i++) {
    const token = String(argv[i]);
    if (!token.startsWith('--')) { args.positionals.push(token); continue; }
    const key = token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) { args[key] = true; continue; }
    if (!VALUE_FLAGS.has(key)) { args.error = `未知选项 ${token}`; break; }
    const value = argv[++i];
    if (value === undefined || String(value).startsWith('--')) { args.error = `选项 ${token} 缺少取值`; break; }
    if (key === 'lock') args.lockedIds.push(...String(value).split(',').map((x) => x.trim()).filter(Boolean));
    else args[key] = String(value);
  }
  return args;
}

const intOption = (value, fallback, name) => {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} 必须是非负整数（收到 ${value}）`);
  return n;
};

/** 与 `brickkit validate` 同一份合并目录（精选 + LDraw 扩展），基线不漂移。 */
export function catalogFrom(root = ROOT) {
  const read = (rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
  const curated = read('catalog/parts.json');
  const extended = read('catalog/parts-ldraw.json');
  return {
    parts: mergeCatalogParts(extended.parts, curated.parts),
    colors: read('catalog/colors.json').colors,
  };
}

const realOrNull = (file) => (fs.existsSync(file) ? fs.realpathSync(file) : null);

/** 只写新文件：拒绝覆盖输入模型 / 已存在的目标（防覆盖原稿）。 */
function safeWrite(targetPath, inputPath, data) {
  const target = path.resolve(targetPath);
  const inputReal = realOrNull(inputPath);
  const targetReal = realOrNull(target);
  if (target === path.resolve(inputPath) || (inputReal && targetReal && inputReal === targetReal)) {
    throw new Error(`拒绝覆盖输入模型：${target}`);
  }
  if (targetReal) throw new Error(`目标已存在，拒绝覆盖：${target}`);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `${JSON.stringify(data, null, 2)}\n`);
  return target;
}

/**
 * CLI 主体。返回 `{ exitCode, stdout, stderr }` 而不直接打印，测试可以直接断言。
 * @param {string[]} [argv]
 * @param {{cwd?:string, catalog?:object, clock?:()=>number}} [env]
 */
export function runCli(argv = process.argv.slice(2), env = {}) {
  const cwd = env.cwd ?? process.cwd();
  const args = parseArgs(argv);
  if (args.help) return { exitCode: 0, stdout: USAGE };
  if (args.error) return { exitCode: 2, stderr: `${args.error}\n\n${USAGE}` };
  if (args.positionals.length !== 1) return { exitCode: 2, stderr: `需要且只需要一个模型路径\n\n${USAGE}` };
  const input = path.resolve(cwd, args.positionals[0]);
  if (!fs.existsSync(input)) return { exitCode: 2, stderr: `模型文件不存在：${input}` };
  if (args.out && args.report && path.resolve(cwd, args.out) === path.resolve(cwd, args.report)) {
    return { exitCode: 2, stderr: '--out 与 --report 不能是同一个路径' };
  }

  let plan;
  try {
    const model = JSON.parse(fs.readFileSync(input, 'utf8'));
    const limits = {
      maxDepth: intOption(args['max-depth'], undefined, '--max-depth'),
      beamWidth: intOption(args['beam-width'], undefined, '--beam-width'),
      maxEvaluations: intOption(args['max-evaluations'], undefined, '--max-evaluations'),
      maxFamilyEvaluations: intOption(args['max-family-evaluations'], undefined, '--max-family-evaluations'),
      candidatesPerFamily: intOption(args['candidates-per-family'], undefined, '--candidates-per-family'),
      maxExternalExpansion: intOption(args['max-external-expansion'], undefined, '--max-external-expansion'),
    };
    for (const key of Object.keys(limits)) if (limits[key] === undefined) delete limits[key];
    const catalog = env.catalog ?? catalogFrom();
    plan = planRepair(model, catalog, {
      lockedIds: args.lockedIds,
      autoProtect: !args['no-auto-protect'],
      allowRemove: Boolean(args['allow-remove']),
      localJointRepair: Boolean(args['local-joint-repair']),
      includeModel: Boolean(args.out || args['pivot-check']),
      limits,
    });
    if (args['pivot-check']) {
      plan.pivotCheck = diagnosePivots(plan.model, catalog, { lockedIds: args.lockedIds });
      if (!args.out) {
        delete plan.model;
        plan.policy.includeModel = false;
      }
    }
  } catch (error) {
    return { exitCode: 2, stderr: `规划失败：${error?.message ?? error}` };
  }

  const outputs = { model: null, report: null };
  try {
    if (args.out) {
      if (!plan.steps.length) throw new Error('计划没有任何步骤，拒绝写出模型（默认只出报告）');
      outputs.model = safeWrite(path.resolve(cwd, args.out), input, plan.model);
    }
    if (args.report) {
      const { model, ...rest } = plan;
      outputs.report = safeWrite(path.resolve(cwd, args.report), input, { ...rest, input: { ...rest.input, path: input }, outputs });
    }
  } catch (error) {
    return { exitCode: 2, stderr: String(error?.message ?? error) };
  }

  const exitCode = plan.status === 'solved' ? 0 : 1;
  if (args.json) {
    const { model, ...rest } = plan;
    return {
      exitCode,
      stdout: JSON.stringify({ ...rest, input: { ...rest.input, path: input }, outputs }, null, args.pretty ? 2 : 0),
    };
  }
  let text = renderPlanText(plan);
  if (plan.pivotCheck) {
    text += `转轴只读诊断（${plan.pivotCheck.samples} 个采样姿态，未应用对齐）\n`;
    for (const row of plan.pivotCheck.groups) {
      const offsets = row.axes.map(a => `${a.edge.join('↔')} ${a.offsetStuds?.toFixed(3) ?? '?'} 格`);
      text += `  ${row.id} ${offsets.join(', ') || '无已证接口'} · ${row.decision} ${row.reasons.join(', ')}\n`;
    }
  }
  if (outputs.model) text += `已写出模型：${outputs.model}\n`;
  if (outputs.report) text += `已写出报告：${outputs.report}\n`;
  return { exitCode, stdout: text };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = runCli();
  if (result.stdout) process.stdout.write(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`);
  if (result.stderr) process.stderr.write(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`);
  process.exitCode = result.exitCode;
}
