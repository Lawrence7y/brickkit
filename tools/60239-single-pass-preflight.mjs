#!/usr/bin/env node
// tools/60239-single-pass-preflight.mjs
//
// 60239「单次独立优化周期」准备期检查入口。**只做四段**，按固定顺序：
//   1) syntax    —— 显式枚举仓库内 .js/.mjs，逐文件 `node --check`；
//   2) unit      —— 显式列出的聚焦测试文件，一次 `node --test`；
//   3) full      —— 显式枚举 test/*.test.mjs（排序）后一次 `node --test`（绕开 Windows npm + glob 的 spawn 问题）；
//   4) benchmark —— 共享灯笼基准**完整 verify**（不带 --only；绝不 --freeze / --record / --accept-expectation-change）。
//      绑定/expectationDigest/阈值探针只是它的前置阶段；validate / diagnose / diff / 负样本
//      也必须在准备期真跑一遍，否则「共享基准仍通过」没有任何本周期证据。
//
// 绑定漂移的分类（独立记录，不混进「preflight 通过」）：
//   · 输入类绑定（模型/照片/负样本/目录/generator）漂移 → 属于真实输入变化，必须按失败处理；
//   · **代码绑定**（src/**、dist/** 等）漂移 → 只记录为 `codeBindingDrift` 并单独列出，不自动冻结，
//     也不影响其它三段的执行结论；是否重冻由集成人显式执行 `--freeze --reason`。
//
// 结构性禁止（不是靠注释承诺，而是**命令级分类器 + 正反例测试**）：
//   · `node --check <file>` 只解析语法、**不执行**被检查文件——所以生成器出现在语法检查目标里是
//     **允许**的（preflight 必须能证明它语法可解析）。旧实现用「argv 里含 --check」做子串匹配，
//     把每个 syntax 命令都判成「执行生成器」，于是 report.safety.ok 恒为 false
//     （safety.problems: arg=--check / arg=scripts/gen-60239-manual-v2.mjs）。
//   · `--check` 不是免死金牌：本机 Node 22 实测 `node --check -r preload.cjs target.mjs`
//     会**先真实执行** preload（打印 PRELOAD-RAN 后 exit 0），`--import` 同理。因此语法检查
//     禁止任何 -r/--require/--import/--loader 预加载。
//   · `node -e "import('./scripts/gen-60239-manual-v2.mjs')"` 是真实执行，且没有任何静态脚本
//     路径可查（实测会 LOADED）→ preflight 一律拒绝 -e/--eval/--print，不试图去解析源码字符串。
//   · 唯一允许的真实执行是 `bench/run-photo-benchmark.mjs` 的**完整 verify**；
//     生成器只记录存在性与 sha256，绝不 spawn / import。
//
// 用法：
//   node tools/60239-single-pass-preflight.mjs [--out <dir>] [--skip benchmark|unit|syntax|full] [--help]
//
// 退出码：0 = 四段全过；1 = 任一段失败或输入未就绪；2 = 参数错误。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { CYCLE, DEFAULT_OUT_ROOT, GENERATOR_REL, CONSTRAINTS_REL } from './60239-single-pass-evaluate.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL_ROOT = path.resolve(HERE, '..');

export const SYNTAX_DIRS = Object.freeze(['src', 'cli', 'bench', 'tools', 'scripts', 'test']);
export const SYNTAX_EXTRA_FILES = Object.freeze(['build.mjs']);
export const UNIT_TEST_FILES = Object.freeze([
  'test/60239-single-pass.test.mjs',
  'test/builder.test.mjs',
  'test/core.test.mjs',
  'test/physics-audit.test.mjs',
  'test/assembly-booklet.test.mjs',
  'test/minifig-pose.test.mjs',
  'test/rest-support.test.mjs',
]);
export const BENCHMARK_MANIFEST = 'bench/manifests/lantern-gt.v1.json';
/** benchmark 禁止的旗标：这些会改基线或绕过门禁，只能由集成人显式执行并独立审查。 */
export const BENCHMARK_FORBIDDEN_FLAGS = Object.freeze(['--freeze', '--record', '--accept-expectation-change']);

/** 语法检查允许的旗标：只解析、不执行。多给任何一个都可能变成真实执行。 */
export const SYNTAX_ALLOWED_FLAGS = Object.freeze(['--check']);
/** 会真实执行代码的旗标（即使同时出现 --check）：预加载模块在语法检查之前就跑。 */
export const PRELOAD_FLAGS = Object.freeze(['-r', '--require', '--import', '--loader', '--experimental-loader']);
/** 内联求值：没有静态脚本路径可查，源码里可以动态 import 任何东西 —— 一律拒绝。 */
export const EVAL_FLAGS = Object.freeze(['-e', '--eval', '-p', '--print']);

export const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
export const fileSha = (abs) => (fs.existsSync(abs) && fs.statSync(abs).isFile() ? sha256(fs.readFileSync(abs)) : null);
export const nowISO = () => new Date().toISOString();
const relFrom = (root, p) => path.relative(root, p).split(path.sep).join('/');

/** 递归枚举目录下的 .js/.mjs（跳过 node_modules / dist / out / 隐藏目录），按路径排序。 */
export function enumerateSourceFiles(root, dirs = SYNTAX_DIRS, extra = SYNTAX_EXTRA_FILES) {
  const out = [];
  const skip = new Set(['node_modules', 'dist', 'out', 'qa', '.git', '.tmp', '.tmpwork', '.mimosa', '.zcode', '.agents']);
  const walk = (abs) => {
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (skip.has(ent.name)) continue;
      const p = path.join(abs, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && /\.(?:js|mjs)$/i.test(ent.name)) out.push(relFrom(root, p));
    }
  };
  for (const d of dirs) {
    const abs = path.join(root, d);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) walk(abs);
  }
  for (const f of extra) {
    const abs = path.join(root, f);
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) out.push(relFrom(root, abs));
  }
  return [...new Set(out)].sort();
}

/** 显式枚举全部测试文件（排序）。 */
export function enumerateTestFiles(root) {
  const dir = path.join(root, 'test');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.test.mjs')).sort().map((f) => `test/${f}`);
}

/** 构造四段命令（纯函数，便于单测断言「不含 --freeze / 不含生成器」）。 */
export function buildCommands({ root = REAL_ROOT, syntaxFiles, unitFiles = UNIT_TEST_FILES, fullFiles, outDirRel, skip = [], nodeBin = 'node' } = {}) {
  const skipped = new Set(skip);
  const generatorAbs = path.join(root, GENERATOR_REL);
  const cmds = [];
  if (!skipped.has('syntax')) {
    cmds.push({
      stage: 'syntax', kind: 'per-file',
      files: syntaxFiles, argvFor: (f) => ['--check', f],
      label: (f) => `syntax:${f}`,
    });
  }
  if (!skipped.has('unit')) {
    cmds.push({ stage: 'unit', kind: 'spawn', argv: ['--test', '--test-concurrency=2', ...unitFiles], files: unitFiles });
  }
  if (!skipped.has('full')) {
    cmds.push({ stage: 'full', kind: 'spawn', argv: ['--test', '--test-concurrency=2', ...fullFiles], files: fullFiles });
  }
  if (!skipped.has('benchmark')) {
    // 完整 verify（不带 --only）：绑定 / expectationDigest / 阈值探针之外，还要跑
    // validate / diagnose / diff / 负样本全套 —— 「preflight 只验 hash+probes」时代
    // 灯笼基准的测量阶段从未在准备期执行过，等于把「共享基准是否仍然通过」留给了主脚本。
    cmds.push({ stage: 'benchmark', kind: 'spawn', argv: ['bench/run-photo-benchmark.mjs', '--manifest', BENCHMARK_MANIFEST], files: [BENCHMARK_MANIFEST] });
  }
  return { cmds, nodeBin, outDirRel, generator: { path: GENERATOR_REL, sha256: fileSha(generatorAbs) }, generatorSpawned: false };
}

/** 这些旗标要带取值：分类器据此跳过下一个 token，避免把取值误当脚本目标。 */
const VALUE_FLAGS = Object.freeze([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '-e', '--eval', '-p', '--print', '--input-type', '--conditions', '-C', '--title',
  '--test-reporter', '--test-reporter-destination', '--test-concurrency', '--test-name-pattern',
  '--test-timeout', '--max-old-space-size', '--experimental-specifier-resolution',
]);
const PREFLIGHT_EXEC_ALLOWLIST = Object.freeze(['bench/run-photo-benchmark.mjs']);

/**
 * 判定一条 **node 命令**（argv 不含 node 本体）究竟是「只读语法检查」还是「真实执行」。
 * 纯函数、无 IO，供 buildCommands 之后的运行时断言与单测共用。
 *
 * 口径（逐条实测于 Node v22.22.2）：
 *   · `--check <file>` / `-c <file>`           → mode:'syntax-check'，executes:false（不执行文件）
 *   · `--check -r pre.mjs <file>`              → mode:'exec'，executes:true（预加载先跑，实测打印 PRELOAD-RAN）
 *   · `--check --import pre.mjs <file>`        → mode:'exec'，executes:true（同上）
 *   · `--check -e '<code>'`                    → mode:'eval'，executes:true（Node 直接 exit 9，但语义是可执行）
 *   · `-e "import('./gen.mjs')"`               → mode:'eval'，executes:true（实测动态 import 成功）
 *   · `<script.mjs> ...` / `--test <files>`    → mode:'exec'，executes:true
 *
 * `executes` 是**保守**结论：任何无法证明「只解析」的组合都按执行处理。
 */
export function classifyNodeCommand(argv) {
  const args = (argv || []).map(String);
  const targets = [];
  const preload = [];
  const evalTokens = [];
  const unknownFlags = [];
  let hasCheck = false;
  let endOfFlags = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (endOfFlags) { targets.push(a); continue; }
    if (a === '--') { endOfFlags = true; continue; }
    if (a === '-') { targets.push(a); continue; }          // `node -` = 从 stdin 读取并执行
    // `--flag=value` 形式
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const name = eq > 0 ? a.slice(0, eq) : a;
    const inlineValue = eq > 0 ? a.slice(eq + 1) : null;
    if (name === '--check' || name === '-c') { hasCheck = true; continue; }
    if (PRELOAD_FLAGS.includes(name)) {
      if (inlineValue !== null) preload.push(inlineValue);
      else if (i + 1 < args.length) preload.push(args[++i]);
      continue;
    }
    if (EVAL_FLAGS.includes(name)) {
      if (inlineValue !== null) evalTokens.push(inlineValue);
      else if (i + 1 < args.length) evalTokens.push(args[++i]);
      continue;
    }
    if (name === '--test') { unknownFlags.push(name); continue; }   // test runner 不是「解析」开关
    if (VALUE_FLAGS.includes(name)) {
      if (inlineValue === null && i + 1 < args.length) i++;
      continue;
    }
    if (a.startsWith('-')) { unknownFlags.push(a); continue; }
    targets.push(a);
  }
  const evalMode = evalTokens.length > 0;
  // 只有「显式 --check + 恰好一个脚本目标 + 无预加载 + 无内联求值 + 无未知开关」才算纯语法检查。
  const pureSyntaxCheck = hasCheck && !preload.length && !evalMode && targets.length === 1 && unknownFlags.length === 0;
  const mode = evalMode ? 'eval' : pureSyntaxCheck ? 'syntax-check' : 'exec';
  return {
    mode,
    executes: !pureSyntaxCheck,
    hasCheck,
    targets,
    preload,
    evalTokens,
    unknownFlags,
    // 便于人类读的证据行
    why: pureSyntaxCheck ? 'node --check 只解析语法，不执行脚本'
      : evalMode ? '内联求值（-e/--eval/-p）可以动态 import 任何模块，等于可执行任意代码'
        : preload.length ? `预加载 ${preload.join(',')} 在 --check 之前真实执行`
          : '带脚本目标 = 真实执行',
  };
}

/** 断言命令里没有禁止旗标 / 没有生成器真实执行 / 没有内联求值或预加载绕过（供测试与运行时双重调用）。 */
export function assertSafeCommands(commands, { generatorRel = GENERATOR_REL, evaluateRel = 'tools/60239-single-pass-evaluate.mjs' } = {}) {
  const problems = [];
  const classified = [];
  const flat = [];
  for (const c of commands) {
    if (c.kind === 'per-file') for (const f of c.files || []) flat.push({ stage: c.stage, file: f, argv: c.argvFor(f), kind: c.kind });
    else flat.push({ stage: c.stage, argv: c.argv, kind: c.kind });
  }
  for (const { stage, argv, file, kind } of flat) {
    const cls = classifyNodeCommand(argv);
    classified.push({ stage, kind, mode: cls.mode, executes: cls.executes, targets: cls.targets, check: cls.hasCheck });
    for (const a of argv || []) {
      if (BENCHMARK_FORBIDDEN_FLAGS.includes(String(a))) problems.push({ stage, arg: a, why: '禁止在 preflight 自动改动或绕过基准门禁' });
    }
    // 内联求值：没有静态脚本路径可查，源码里可动态 import 生成器 —— 一律拒绝。
    if (cls.mode === 'eval') {
      problems.push({ stage, arg: cls.evalTokens[0] ?? '-e', why: '内联求值可动态 import 生成器，未执行任何静态目标也不允许（node -e 绕过）' });
    }
    // 预加载会让 --check 变成真实执行（实测 PRELOAD-RAN），任何阶段都不允许。
    if (cls.preload.length) {
      problems.push({ stage, arg: cls.preload[0], why: '预加载模块在 --check 之前真实执行（-r/--import/--loader）' });
    }
    if (stage === 'syntax') {
      // syntax 段唯一合法形态：node --check <单个脚本>。生成器**可以**作为被检查目标
      // —— 那正是「证明它能解析、但没运行」的证据。
      if (cls.mode !== 'syntax-check') {
        problems.push({ stage, arg: (argv || []).join(' '), why: `syntax 段必须是纯 --check 解析（实际 mode=${cls.mode}）` });
      }
      continue;
    }
    // 非 syntax 段：真实执行只允许白名单入口 + node --test。
    const isTestRunner = (argv || []).includes('--test');
    const allowed = isTestRunner || cls.targets.some((t) => PREFLIGHT_EXEC_ALLOWLIST.includes(String(t).split('\\').join('/')));
    const hitsGenerator = cls.targets.some((t) => String(t).split('\\').join('/') === generatorRel)
      || (file && String(file).split('\\').join('/') === generatorRel);
    const hitsRunner = cls.targets.some((t) => String(t).split('\\').join('/') === evaluateRel);
    if (hitsGenerator) problems.push({ stage, arg: generatorRel, why: 'preflight 不得执行生成器（只有 syntax 段可 --check 它）' });
    if (hitsRunner) problems.push({ stage, arg: evaluateRel, why: 'preflight 不得执行 runner（唯一一次完整尝试属于主脚本）' });
    if (!allowed && !hitsGenerator && !hitsRunner) problems.push({ stage, arg: (argv || []).join(' '), why: '非白名单真实执行入口' });
  }
  return { ok: problems.length === 0, problems, classified };
}

/**
 * 解析 benchmark 的 stdout。**实测**（`bench/run-photo-benchmark.mjs:1240`）最终 JSON 是
 * `JSON.stringify(..., null, 2)` 的**多行**对象，前面还混着 `[bench] …` 进度行；
 * 旧实现 `stdout.split('\n').pop()` 只能拿到 `}`，`JSON.parse` 必然失败 → `verdict: null`。
 *
 * 这里逐行从后往前找「以 `{` 开头且其后能整体解析」的片段；找不到就如实返回 null（不臆造）。
 * 同时解析 `[bench] 报告：<path>` 行（写盘日志），并取出 `runDir` / `summary` 字段。
 */
export function parseBenchmarkStdout(stdout) {
  const text = String(stdout || '');
  const lines = text.split('\n');
  let json = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trimStart().startsWith('{')) {
      const slice = lines.slice(i).join('\n').trim();
      try { json = JSON.parse(slice); break; } catch { /* 继续往前找 */ }
    }
  }
  // `报告：` 行可能带 `[bench] ` 前缀；只接受以 summary.json 结尾的路径。
  let reportPath = null;
  for (const line of lines) {
    const m = /报告[：:]\s*(.+?summary\.json)\s*$/.exec(line);
    if (m) reportPath = m[1].trim().replace(/^\[bench\]\s*/, '');
  }
  return {
    json,
    reportPath,
    runDir: json ? (json.runDir ?? null) : null,
    summaryFromJson: json ? (json.summary ?? null) : null,
    ok: json ? (json.ok ?? null) : null,
    exitCode: json ? (json.exitCode ?? null) : null,
    code: json ? (json.code ?? null) : null,
    failures: json && Array.isArray(json.failures) ? json.failures : null,
  };
}

/**
 * 从 benchmark stdout 定位本轮 summary.json。优先级：
 *   ① stdout 尾部的机器可读 JSON 里的 `runDir`/`summary`（本轮 runId 精确匹配，最可信）；
 *   ② `[bench] 报告：…` 日志行（写盘事实，成功/漂移路径都会打印）；
 *   ③ 在本轮专属 `--runs-dir` 下找最新的 summary.json（兜底，且只在这个新建目录里找）。
 * 全部落空返回 `{ path: null, source: 'none' }` —— 不猜、不拿历史 run 冒充本轮。
 */
export function locateBenchmarkSummary({ root, benchRunsDir, parsed }) {
  const abs = (rel) => path.resolve(root, String(rel));
  if (parsed?.runDir) {
    const cand = path.join(abs(parsed.runDir), 'summary.json');
    if (fs.existsSync(cand)) return { path: cand, source: 'stdout-json.runDir' };
  }
  if (parsed?.summaryFromJson) {
    const cand = abs(parsed.summaryFromJson);
    if (fs.existsSync(cand)) return { path: cand, source: 'stdout-json.summary' };
  }
  if (parsed?.reportPath) {
    const cand = abs(parsed.reportPath);
    if (fs.existsSync(cand)) return { path: cand, source: 'stdout-报告行' };
  }
  if (fs.existsSync(benchRunsDir)) {
    const dirs = fs.readdirSync(benchRunsDir)
      .map((d) => ({ d, t: fs.statSync(path.join(benchRunsDir, d)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { d } of dirs) {
      const cand = path.join(benchRunsDir, d, 'summary.json');
      if (fs.existsSync(cand)) return { path: cand, source: 'runs-dir-newest' };
    }
  }
  return { path: null, source: 'none' };
}

/** 从 summary.json 提取「本轮到底跑了哪些测量阶段」与失败断言（纯函数，便于单测）。 */
export function summarizeBenchmarkRun(summary) {
  const stages = Array.isArray(summary?.stages) ? summary.stages : [];
  const measured = stages.map((s) => s.name).filter((n) => !['hash', 'probes', 'preflight', 'preflight.bake'].includes(n));
  return {
    verdict: summary?.verdict ?? null,
    stages: stages.map((s) => ({ name: s.name, status: s.status })),
    measuredStages: measured,
    failedAssertions: stages.flatMap((s) => (s.assertions || []).filter((a) => !a.ok)
      .map((a) => ({ stage: s.name, name: a.name, expected: a.expected, actual: a.actual }))).slice(0, 50),
    drift: (stages.find((s) => s.name === 'hash')?.metrics?.drift || []).slice(),
  };
}

function parseArgs(argv) {
  const out = { out: null, skip: [], help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const need = () => {
      const v = argv[i + 1];
      if (v === undefined || String(v).startsWith('--')) throw new Error(`${a} 缺少取值`);
      i++;
      return v;
    };
    if (a === '--help' || a === '-h') out.help = true;
    else if (a === '--out') out.out = need();
    else if (a === '--skip') out.skip.push(...need().split(',').map((s) => s.trim()).filter(Boolean));
    else if (BENCHMARK_FORBIDDEN_FLAGS.includes(a)) throw new Error(`preflight 不接受 ${a}：基准冻结只能由集成人显式执行并独立审查。`);
    else throw new Error(`未知参数 ${a}`);
  }
  const known = new Set(['syntax', 'unit', 'full', 'benchmark']);
  for (const s of out.skip) if (!known.has(s)) throw new Error(`--skip 不认识 "${s}"（可选：${[...known].join(' / ')}）`);
  return out;
}

function usage() {
  return [
    '用法：node tools/60239-single-pass-preflight.mjs [--out <dir>] [--skip benchmark|unit|syntax|full]',
    '',
    '只做 syntax / unit / full tests / benchmark 四段；不执行生成器、不写 reservation、不产出 60239。',
    `默认输出：${DEFAULT_OUT_ROOT}/preflight-<unique>/`,
  ].join('\n');
}

function runNode({ root, args, env = process.env }) {
  const r = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', shell: false, maxBuffer: 256 * 1024 * 1024, env });
  return { status: r.status, signal: r.signal ?? null, error: r.error ? r.error.message : null, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

async function main(argv, { root = REAL_ROOT } = {}) {
  let args;
  try { args = parseArgs(argv); }
  catch (e) {
    process.stdout.write(JSON.stringify({ ok: false, code: 'bad-args', error: e.message, usage: usage() }, null, 2) + '\n');
    process.stderr.write(`[60239-preflight] 拒绝：${e.message}\n`);
    return 2;
  }
  if (args.help) { process.stdout.write(usage() + '\n'); return 0; }

  const unique = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const outDirRel = args.out ? String(args.out).split('\\').join('/') : `${DEFAULT_OUT_ROOT}/preflight-${unique}`;
  const outDirAbs = path.resolve(root, outDirRel);
  const logDir = path.join(outDirAbs, 'logs');
  fs.mkdirSync(logDir, { recursive: true });

  const syntaxFiles = enumerateSourceFiles(root);
  const fullFiles = enumerateTestFiles(root);
  const present = (rel) => fs.existsSync(path.join(root, rel));
  const missingInputs = [];
  if (!present(GENERATOR_REL)) missingInputs.push(GENERATOR_REL);
  if (!present(CONSTRAINTS_REL)) missingInputs.push(CONSTRAINTS_REL);
  if (!fullFiles.length) missingInputs.push('test/*.test.mjs');

  const { cmds } = buildCommands({ root, syntaxFiles, fullFiles, outDirRel, skip: args.skip });
  const safety = assertSafeCommands(cmds);
  // syntax 段逐文件断言：被检查的静态目标必须真的枚举到（否则「语法全过」是空集）。
  // `--skip syntax` 时该段本来就不构造命令，不能据此判失败。
  const syntaxTargets = new Set(safety.classified.filter((c) => c.stage === 'syntax').flatMap((c) => c.targets));
  const uncheckedSyntax = args.skip.includes('syntax') ? [] : syntaxFiles.filter((f) => !syntaxTargets.has(f));
  if (uncheckedSyntax.length) {
    safety.ok = false;
    safety.problems.push({ stage: 'syntax', arg: uncheckedSyntax.slice(0, 5).join(', '), why: '枚举到的文件没有对应的 --check 命令' });
  }
  // 把分类结果写进报告：`--check <生成器>` 会被明确记为「只解析、未执行」，
  // 而不是像旧实现那样把 `--check` 本身当成「执行生成器」的证据。
  const modeCounts = safety.classified.reduce((acc, c) => { acc[c.mode] = (acc[c.mode] || 0) + 1; return acc; }, {});
  const generatorChecked = safety.classified.some((c) => c.stage === 'syntax' && c.targets.includes(GENERATOR_REL));
  const generatorExecuted = safety.classified.some((c) => c.mode !== 'syntax-check' && c.targets.includes(GENERATOR_REL));
  const safetyReport = {
    ok: safety.ok,
    problems: safety.problems,
    commandModes: modeCounts,
    generatorSyntaxChecked: generatorChecked,
    generatorExecuted,
    note: 'node --check 只解析语法不执行；-r/--import 预加载与 -e/--eval 内联求值一律拒绝（均可绕过执行生成器）。',
  };
  // 输入就绪状态：只记录，不短路四段。
  //   理由：preflight 是**准备期**入口，生成器/约束还没落地时仍要能跑 syntax/unit/full/benchmark 拿到信号；
  //   缺失项本身会让 ok:false（退出码 1），不会因为「跑完了测试」就变成就绪。
  const readiness = { ready: missingInputs.length === 0, missing: missingInputs,
    note: '生成器与约束缺失只记录为未就绪（ok:false），不阻断四段检查；也绝不代为生成。' };

  const report = {
    schema: 'brickkit-60239-single-pass-preflight-report',
    version: '1.0.0',
    cycle: CYCLE,
    unique,
    startedAt: nowISO(),
    finishedAt: null,
    repoRoot: root,
    outDir: relFrom(root, outDirAbs),
    logsDir: relFrom(root, logDir),
    ok: null,
    stages: {},
    inputs: {
      generator: { path: GENERATOR_REL, exists: present(GENERATOR_REL), sha256: fileSha(path.join(root, GENERATOR_REL)), executed: false },
      constraints: { path: CONSTRAINTS_REL, exists: present(CONSTRAINTS_REL), sha256: fileSha(path.join(root, CONSTRAINTS_REL)) },
      note: '生成器只记录存在性与 sha256，从不 import / 从不 spawn；本 preflight 不产出任何 60239 模型。',
    },
    counters: {
      syntaxFiles: syntaxFiles.length,
      unitFiles: UNIT_TEST_FILES.filter((f) => present(f)).length,
      fullTestFiles: fullFiles.length,
    },
    missingInputs,
    safety: safetyReport,
    commands: [],
    reservationTouched: false,
    freezeExecuted: false,
    generatorExecuted,
    readiness,
    note: '四段检查；任一段失败或输入未就绪 → 退出码 1。日志完整落 logsDir。',
  };

  const record = (stage, entry) => {
    report.stages[stage] = report.stages[stage] || { status: 'running', checks: [] };
    report.stages[stage].checks.push(entry);
  };
  const logWrite = (name, text) => {
    const f = path.join(logDir, `${name}.txt`);
    fs.writeFileSync(f, text);
    return relFrom(root, f);
  };

  // 0) 安全断言（若构造出违规命令，直接失败，绝不执行）
  if (!safety.ok) {
    report.ok = false;
    report.finishedAt = nowISO();
    fs.writeFileSync(path.join(outDirAbs, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    process.stdout.write(JSON.stringify({ ok: false, runDir: report.outDir, reportPath: `${report.outDir}/report.json`, safety: safetyReport }, null, 2) + '\n');
    return 1;
  }
  // 每条真实执行的命令都再过一次分类器（防「构造时安全、执行前被替换」）：
  //   syntax 段只允许 mode='syntax-check'；其余段只允许 --test 或基准入口白名单。
  // 抛错而不是静默跳过：preflight 的性质是「宁可不动，也不能偷偷跑生成器」。
  const guard = (stage, argv) => {
    const cls = classifyNodeCommand(argv);
    if (stage === 'syntax') {
      if (cls.mode !== 'syntax-check') {
        throw new Error(`[60239-preflight] 拒绝 syntax 命令（mode=${cls.mode}：${cls.why}）：${argv.join(' ')}`);
      }
      return cls;
    }
    if (cls.mode === 'eval' || cls.preload.length) {
      throw new Error(`[60239-preflight] 拒绝 ${stage} 命令（${cls.why}）：${argv.join(' ')}`);
    }
    const isTestRunner = argv.includes('--test');
    const allowedTarget = cls.targets.some((t) => PREFLIGHT_EXEC_ALLOWLIST.includes(String(t).split('\\').join('/')));
    if (!isTestRunner && !allowedTarget) {
      throw new Error(`[60239-preflight] ${stage} 命令不在白名单内：${argv.join(' ')}`);
    }
    if (cls.targets.some((t) => String(t).split('\\').join('/') === GENERATOR_REL)) {
      throw new Error(`[60239-preflight] ${stage} 命令指向生成器：${argv.join(' ')}`);
    }
    return cls;
  };

  // 0b) 输入就绪状态见上方 readiness（只记录，不短路四段）。

  // 1) syntax：每文件独立 node --check（实测 `node --check a b` 只检查第一个文件）
  if (!args.skip.includes('syntax')) {
    report.stages.syntax = { status: 'running', files: syntaxFiles.length, failures: [], checks: [] };
    let failed = 0;
    for (const f of syntaxFiles) {
      const argv = ['--check', f];
      guard('syntax', argv);
      const r = runNode({ root, args: argv });
      if (r.error || r.status !== 0) {
        failed++;
        const log = logWrite(`syntax-${f.replace(/[\\/]/g, '__')}`, `${r.stdout}\n${r.stderr}`);
        report.stages.syntax.failures.push({ file: f, exitCode: r.status, spawnError: r.error, log });
      }
    }
    report.stages.syntax.status = failed ? 'failed' : 'passed';
    report.stages.syntax.failed = failed;
    report.commands.push(`node --check <${syntaxFiles.length} files, one process each>`);
  } else {
    report.stages.syntax = { status: 'skipped' };
  }

  // 2) unit：显式聚焦文件
  if (!args.skip.includes('unit')) {
    const files = UNIT_TEST_FILES.filter((f) => present(f));
    const absent = UNIT_TEST_FILES.filter((f) => !present(f));
    if (!files.length) {
      report.stages.unit = { status: 'failed', reason: '没有可运行的聚焦测试文件', absent };
    } else {
      const unitArgv = ['--test', '--test-concurrency=2', ...files];
      guard('unit', unitArgv);
      const r = runNode({ root, args: unitArgv });
      const stdoutLog = logWrite('unit.stdout', r.stdout), stderrLog = logWrite('unit.stderr', r.stderr);
      report.commands.push(`node --test --test-concurrency=2 ${files.join(' ')}`);
      report.stages.unit = {
        status: r.error || r.status !== 0 ? 'failed' : 'passed',
        files, absent, exitCode: r.status, spawnError: r.error,
        summary: (r.stdout.match(/# tests \d+[\s\S]*?# fail \d+/) || [''])[0].trim(),
        failingSubtests: r.stdout.split('\n').filter((l) => /^not ok\b/.test(l.trim())).map((l) => l.trim()),
        logs: { stdout: stdoutLog, stderr: stderrLog },
      };
    }
  } else {
    report.stages.unit = { status: 'skipped' };
  }

  // 3) full：显式枚举全部 test/*.test.mjs 一次跑完
  if (!args.skip.includes('full')) {
    if (!fullFiles.length) {
      report.stages.full = { status: 'failed', reason: 'test/*.test.mjs 枚举为空' };
    } else {
      const fullArgv = ['--test', '--test-concurrency=2', ...fullFiles];
      guard('full', fullArgv);
      const r = runNode({ root, args: fullArgv });
      const stdoutLog = logWrite('full.stdout', r.stdout), stderrLog = logWrite('full.stderr', r.stderr);
      report.commands.push(`node --test --test-concurrency=2 <${fullFiles.length} files>`);
      report.stages.full = {
        status: r.error || r.status !== 0 ? 'failed' : 'passed',
        enumeratedFileCount: fullFiles.length, files: fullFiles,
        exitCode: r.status, spawnError: r.error,
        summary: (r.stdout.match(/# tests \d+[\s\S]*?# fail \d+/) || [''])[0].trim(),
        failingSubtests: r.stdout.split('\n').filter((l) => /^not ok\b/.test(l.trim())).map((l) => l.trim()),
        logs: { stdout: stdoutLog, stderr: stderrLog },
        note: '显式枚举文件，不用 npm + glob（Windows 上 npm spawn 的 glob 展开不可靠）。',
      };
    }
  } else {
    report.stages.full = { status: 'skipped' };
  }

  // 4) benchmark：**完整 verify**（不带 --only），绝不 --freeze / --record / 改 expectation。
  //    实际 CLI 契约（`bench/run-photo-benchmark.mjs:791` 起 + `--help`）：
  //      node bench/run-photo-benchmark.mjs --manifest <m> [--runs-dir D] [--only …] [--fast] …
  //    默认 mode=verify；不带 --only 时 selectStages([]) 返回全部 9 个测量阶段（实测）。
  //    绑定漂移按「输入类 / 代码绑定」分开记录：输入类 = 失败；代码绑定 = 独立上报。
  if (!args.skip.includes('benchmark')) {
    const benchManifest = path.join(root, BENCHMARK_MANIFEST);
    if (!fs.existsSync(benchManifest)) {
      report.stages.benchmark = { status: 'failed', reason: `缺基准 manifest ${BENCHMARK_MANIFEST}` };
    } else {
      const benchRunsDir = path.join(outDirAbs, 'bench-runs');
      const benchArgs = ['bench/run-photo-benchmark.mjs', '--manifest', BENCHMARK_MANIFEST, '--runs-dir', benchRunsDir];
      const banned = benchArgs.filter((a) => BENCHMARK_FORBIDDEN_FLAGS.includes(a) || String(a).startsWith('--only') || a === '--fast');
      if (banned.length) {
        report.stages.benchmark = { status: 'failed', reason: `命令含禁止旗标 ${banned.join(', ')}` };
      } else {
        guard('benchmark', benchArgs);
        const r = runNode({ root, args: benchArgs });
        const stdoutLog = logWrite('benchmark.stdout', r.stdout), stderrLog = logWrite('benchmark.stderr', r.stderr);
        const parsed = parseBenchmarkStdout(r.stdout);
        const located = locateBenchmarkSummary({ root, benchRunsDir, parsed });
        let summary = null;
        let driftRows = [];
        if (located.path) {
          try {
            const s = JSON.parse(fs.readFileSync(located.path, 'utf8'));
            const summarized = summarizeBenchmarkRun(s);
            driftRows = summarized.drift;
            summary = { path: relFrom(root, located.path), source: located.source, ...summarized };
          } catch { summary = null; }
        }
        // 输入类 vs 代码绑定的分类：与 bench 的 isInputBinding() 同口径（trail 前缀 + 数据目录）。
        const INPUT_TRAIL_RE = /^(model|generator|photos\.|negatives\[\d+\]\.model|catalog\.)/;
        const DATA_PATH_RE = /^(examples|catalog|work|assets|out)\//;
        const isInput = (row) => INPUT_TRAIL_RE.test(String(row.trail || '')) || DATA_PATH_RE.test(String(row.path || ''));
        const inputDrift = driftRows.filter(isInput);
        const codeDrift = driftRows.filter((row) => !isInput(row));
        // 「完整 verify 证据」不能只靠 flag 推断：必须从 summary 里读到真跑过的测量阶段。
        // 前置阶段（hash/probes/preflight/preflight.bake）都通过、但没有任何测量阶段 → 不算完整 verify。
        const measured = summary?.measuredStages ?? null;
        const fullVerifyProven = Array.isArray(measured) && measured.length > 0;
        report.commands.push(`node ${benchArgs.join(' ')}`);
        report.stages.benchmark = {
          // 代码绑定漂移不改变 status（否则每次改源码都得先冻结才能跑 preflight），
          // 但它必须作为独立字段暴露，供集成人显式决定是否 `--freeze --reason`。
          status: r.error || r.status !== 0 ? 'failed' : 'passed',
          exitCode: r.status, spawnError: r.error,
          mode: 'verify-full',
          // 旧实现只做 `stdout.split('\n').pop()` → 多行 JSON 必然解析失败。这里记录解析来源，
          // 未解析出来就如实 null（不把「没读到」写成「通过」）。
          verdict: parsed.json
            ? { ok: parsed.json.ok ?? null, code: parsed.json.code ?? null, exitCode: parsed.json.exitCode ?? null, failures: parsed.failures ?? [] }
            : (summary?.verdict ?? null),
          stdoutJsonParsed: Boolean(parsed.json),
          summary,
          fullVerify: {
            executed: true,
            proven: fullVerifyProven,
            measuredStages: measured,
            note: '完整 verify：不带 --only / --fast；summary.json 里必须能看到测量阶段的记录。',
          },
          bindingDrift: {
            total: driftRows.length,
            inputDrift: { count: inputDrift.length, rows: inputDrift.slice(0, 50) },
            codeBindingDrift: { count: codeDrift.length, rows: codeDrift.slice(0, 50) },
            note: '输入类漂移 = 失败；代码绑定漂移只独立上报（不自动冻结、不掩盖）。重冻只能由集成人显式 --freeze --reason 执行。',
          },
          logs: { stdout: stdoutLog, stderr: stderrLog },
          freezeExecuted: false,
          driftNote: '绑定漂移原样上报；preflight 绝不 --freeze / --record / 改 expectation。是否重冻由集成人独立审查。',
        };
        report.freezeExecuted = false;
      }
    }
  } else {
    report.stages.benchmark = { status: 'skipped' };
  }

  // 结论
  const stageList = Object.entries(report.stages);
  const failedStages = stageList.filter(([, s]) => s.status === 'failed').map(([k]) => k);
  const skippedStages = stageList.filter(([, s]) => s.status === 'skipped').map(([k]) => k);
  const notRunStages = Object.keys(report.stages).length < 4 ? ['syntax', 'unit', 'full', 'benchmark'].filter((k) => !(k in report.stages)) : [];
  report.reservationTouched = fs.existsSync(path.join(root, DEFAULT_OUT_ROOT, '.reservation.json'));
  // preflight 从不执行生成器：这里做的是**断言**（分类器看到的真实执行目标里没有它），
  // 而不是写死一个 false 常量冒充证据。
  report.generatorExecuted = safety.classified.some((c) => c.mode !== 'syntax-check' && c.targets.includes(GENERATOR_REL));
  // 代码绑定漂移单独上浮：benchmark 的 hash 门在**任何**绑定漂移下都会拒绝继续测量，
  // 因此「源码改动未重冻」会把 benchmark 段判失败。这不等于输入/判据变了——
  // 把纯代码绑定漂移单独标出，避免与「基准判据失效」混为一谈；
  // 是否 `--freeze --reason` 只刷新代码绑定，由集成人显式决定（preflight 从不冻结）。
  const bench = report.stages.benchmark;
  const codeDrift = bench?.bindingDrift?.codeBindingDrift;
  const inputDrift = bench?.bindingDrift?.inputDrift;
  const codeBindingDriftOnly = Boolean(bench && bench.status === 'failed'
    && codeDrift?.count > 0 && (inputDrift?.count ?? 0) === 0
    && (bench.summary?.failedAssertions || []).every((a) => String(a.name).startsWith('binding:') || a.name === 'bindings.allMatch'));
  if (bench?.bindingDrift) {
    report.codeBindingDrift = {
      only: codeBindingDriftOnly,
      count: codeDrift?.count ?? 0,
      rows: codeDrift?.rows ?? [],
      note: '代码绑定漂移（src/**、dist/** 等）不是输入变化：不得据此改 expectation / 输入 / 负例 / 阈值；'
        + '需要刷新时只允许集成人显式执行 bench 的 --freeze --reason（bench 自身也拒绝冻结输入类绑定）。',
    };
  }
  report.ok = failedStages.length === 0
    && notRunStages.length === 0
    && skippedStages.length === 0          // 跳过 ≠ 通过：`--skip benchmark` 不得让 ok 变 true
    && missingInputs.length === 0
    && report.reservationTouched === false;
  report.failedStages = failedStages;
  report.skippedStages = skippedStages;
  report.notRunStages = notRunStages;
  if (missingInputs.length) report.code = 'not-ready';
  else if (skippedStages.length) report.code = 'stages-skipped';
  else if (codeBindingDriftOnly && failedStages.length === 1) report.code = 'code-binding-drift-only';
  report.finishedAt = nowISO();

  const reportPath = path.join(outDirAbs, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(JSON.stringify({
    ok: report.ok, code: report.code ?? null, runDir: report.outDir, reportPath: relFrom(root, reportPath), logsDir: report.logsDir,
    stages: Object.fromEntries(stageList.map(([k, v]) => [k, { status: v.status, exitCode: v.exitCode ?? null }])),
    failedStages, skippedStages, missingInputs,
    ...(report.codeBindingDrift ? { codeBindingDrift: report.codeBindingDrift } : {}),
    generatorExecuted: false, reservationTouched: report.reservationTouched, freezeExecuted: false,
  }, null, 2) + '\n');
  if (!report.ok) {
    process.stderr.write(`[60239-preflight] 未通过：stages=${failedStages.join(',') || '(none)'} missing=${missingInputs.join(',') || '(none)'}；报告 ${relFrom(root, reportPath)}\n`);
    return 1;
  }
  return 0;
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }).catch((e) => {
    process.stderr.write(`[60239-preflight] 未捕获异常：${e?.stack || e}\n`);
    process.exitCode = 1;
  });
}
