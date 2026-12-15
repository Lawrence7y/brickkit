#!/usr/bin/env node
/** Read-only by default CLI for the general through-seam candidate planner. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts } from '../src/core/core.js';
import { proposeSeamRepairs } from '../src/core/repair/seam.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const USAGE = `用法: node tools/repair-seam.mjs <model.brick.json> [选项]

选项:
  --lock <id,id,...>       锁定件（可重复）
  --max-candidates <n>     最多输出候选数（默认 5）
  --max-evaluations <n>    最多完整 validate 次数（默认 64）
  --max-external-expansion <n> 允许相邻端点层最多外伸 n 格（仅 0 或 1，默认 0）
  --out <path>             显式写出排序第一的候选
  --include-models         报告包含候选模型
  --pretty                 美化 JSON
  --help                   打印本说明
`;

export function parseArgs(argv = []) {
  const out = { positionals: [], lockedIds: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = String(argv[i]);
    if (arg === '--help') { out.help = true; continue; }
    if (arg === '--pretty') { out.pretty = true; continue; }
    if (arg === '--include-models') { out.includeModels = true; continue; }
    if (!arg.startsWith('--')) { out.positionals.push(arg); continue; }
    const key = arg.slice(2);
    if (!['lock', 'max-candidates', 'max-evaluations', 'max-external-expansion', 'out'].includes(key)) { out.error = `未知选项 ${arg}`; break; }
    const value = argv[++i];
    if (value === undefined || String(value).startsWith('--')) { out.error = `选项 ${arg} 缺少取值`; break; }
    if (key === 'lock') out.lockedIds.push(...String(value).split(',').map((id) => id.trim()).filter(Boolean));
    else out[key] = String(value);
  }
  return out;
}

function integer(value, fallback, label) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${label} 必须是非负整数`);
  return n;
}

function loadCatalog(root) {
  const read = (name) => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
  const curated = read('catalog/parts.json').parts;
  const extPath = path.join(root, 'catalog/parts-ldraw.json');
  const ext = fs.existsSync(extPath) ? JSON.parse(fs.readFileSync(extPath, 'utf8')).parts : {};
  return { parts: mergeCatalogParts(ext, curated), colors: read('catalog/colors.json').colors };
}

export function runCli(argv = process.argv.slice(2), { cwd = process.cwd(), catalog = null } = {}) {
  const args = parseArgs(argv);
  if (args.help) return { exitCode: 0, stdout: USAGE };
  if (args.error) return { exitCode: 2, stderr: `${args.error}\n\n${USAGE}` };
  if (args.positionals.length !== 1) return { exitCode: 2, stderr: `需要且只需要一个模型路径\n\n${USAGE}` };
  const modelPath = path.resolve(cwd, args.positionals[0]);
  if (!fs.existsSync(modelPath)) return { exitCode: 2, stderr: `模型文件不存在：${modelPath}` };
  let model;
  try { model = JSON.parse(fs.readFileSync(modelPath, 'utf8')); }
  catch (err) { return { exitCode: 2, stderr: `模型读取失败：${err.message}` }; }
  try {
    const cat = catalog ?? loadCatalog(ROOT);
    const result = proposeSeamRepairs(model, cat, {
      lockedIds: args.lockedIds,
      maxCandidates: integer(args['max-candidates'], 5, '--max-candidates'),
      maxEvaluations: integer(args['max-evaluations'], 64, '--max-evaluations'),
      maxExternalExpansion: integer(args['max-external-expansion'], 0, '--max-external-expansion'),
    });
    if (args.out && result.candidates[0]) {
      const outPath = path.resolve(cwd, args.out);
      if (outPath === modelPath) return { exitCode: 2, stderr: '拒绝覆盖输入模型' };
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, `${JSON.stringify(result.candidates[0].model, null, 2)}\n`);
    }
    const report = {
      tool: 'brickkit repair-seam',
      ...result,
      candidates: args.includeModels ? result.candidates : result.candidates.map(({ model: _model, ...rest }) => rest),
      input: { path: modelPath, parts: model.parts?.length ?? 0 },
      output: args.out && result.candidates[0] ? path.resolve(cwd, args.out) : null,
    };
    return { exitCode: result.candidates.length ? 0 : 1, stdout: JSON.stringify(report, null, args.pretty ? 2 : 0) };
  } catch (err) { return { exitCode: 2, stderr: err.message }; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = runCli();
  if (result.stdout) process.stdout.write(`${result.stdout}\n`);
  if (result.stderr) process.stderr.write(`${result.stderr}\n`);
  process.exitCode = result.exitCode;
}
