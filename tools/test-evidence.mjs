#!/usr/bin/env node
/**
 * Phase 54 P54-2：测试证据生产者（`brickkit-test-evidence/1`）。
 *
 * 目的：把**一次真实发生的测试运行**变成 `tools/formal-release-check.mjs` `--tests-report`
 * 可消费的最小摘要 —— 不存在任何「手写一份 status/verdict 就能过 tests 门」的入口：
 *   · 本工具只接受要跑的测试文件（或显式 `--exec` 命令），自己 spawn 真实的
 *     `node --test`，从它的 TAP 汇总行（`# tests / # pass / # fail / # skipped /
 *     # cancelled / # todo`）解析计数，exit code 与 TAP 双重一致才可能 `ok:true`；
 *   · `ok:true` 的充要条件：进程 exit 0、TAP 可解析、`pass > 0`、`fail === 0`、
 *     `cancelled === 0`、且 `pass + fail + skipped + cancelled + todo === tests`
 *     （计数自洽，防止截断/拼接的输出被当成一次完整运行）；
 *   · 失败/损坏/空选一律 fail closed：`ok:false` + 结构化 `error.code`，退出码 1；
 *     用法错误（没有任何测试文件、未知参数）退出码 2，不产生任何摘要；
 *   · 默认只把摘要写到 stdout；只有显式 `--out <file>` 才落盘，且默认绝不写 `out/`
 *     下的正式证据路径 —— 调用方必须自己指定目标；
 *   · 摘要里没有 status / verdict / score 字段，也没有任何可被下游当「通过」读的
 *     自由文本；固定 `identityAccepted:false`、`applied:0`。
 *
 * 不改变任何门槛/rubric/holdout/ledger/catalog 语义；不读取真值；不联网。
 *
 * 用法：
 *   node tools/test-evidence.mjs --out <file> -- <test files...>
 *   node tools/test-evidence.mjs --concurrency 2 <test files...>
 *   node tools/test-evidence.mjs --exec "node -e ..." --out <file>
 *
 * 退出码：0 = 运行通过且摘要已产出；1 = 运行失败/输出损坏（摘要 `ok:false`）；
 *         2 = 用法错误（没有运行任何东西，不产生摘要）。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TEST_EVIDENCE_FORMAT = 'brickkit-test-evidence/1';
export const TEST_EVIDENCE_EXIT = Object.freeze({ passed: 0, failed: 1, usage: 2 });
const FIXED_IDENTITY = Object.freeze({ identityAccepted: false, applied: 0 });
const DEFAULT_TIMEOUT_SEC = 1800;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 与 tools/formal-evidence-snapshot.mjs 的 redactText 同口径：抹掉已知根目录与常见绝对路径，
// 统一替换为 <redacted-path>，避免 temp/仓库绝对路径从命令字段或写入错误里泄露。
const ABS_PATH_RE = /(?:[A-Za-z]:[\\/][^\s"'<>|,;()]*|\\\\[^\s"'<>|,;()]*|\/(?:home|Users|tmp|var|etc|opt|mnt|root)\/[^\s"'<>|,;()]*)/g;

/** 脱敏单值文本：只接受字符串，返回 null 表示不适用（与 redactText 行为一致）。 */
export function redactEvidenceText(value, roots = []) {
  if (typeof value !== 'string') return null;
  // 先抹掉整条绝对路径，再处理已知根目录：否则仅替换根目录前缀会留下相对后缀（secret-dir/...）。
  let out = value.replace(ABS_PATH_RE, '<redacted-path>');
  for (const r of roots) {
    if (!r) continue;
    const norm = path.resolve(r);
    for (const candidate of [norm, norm.split(path.sep).join('/'), norm.split(path.sep).join('\\')]) {
      if (candidate && out.includes(candidate)) out = out.split(candidate).join('<redacted-path>');
    }
  }
  return out;
}

const USAGE = `用法：node tools/test-evidence.mjs [选项] <test files...>

把一次真实的 node --test 运行变成正式门禁可消费的测试证据摘要
（{ok, counts:{pass,fail,skip}}，格式 brickkit-test-evidence/1）。
只统计真实运行：没有运行就没有摘要；失败或输出损坏一律 ok:false。

选项：
  --out <file>        摘要写入该文件（默认只写 stdout；不会自动写 out/ 下任何路径）
  --concurrency N     node --test 并发（默认 2）
  --exec "<command>"  运行调用方显式给出的测试命令（按空格分词、shell:false）；
                      给了 --exec 时位置参数测试文件被忽略
  --timeout-sec N     单次运行超时（默认 ${DEFAULT_TIMEOUT_SEC}；超时按失败关闭处理）
  --json              （默认即 JSON，仅为可读性保留）
  -h, --help          显示本帮助

退出码：0 = 通过；1 = 失败/损坏（fail closed）；2 = 用法错误（未运行、无摘要）。

示例：
  node tools/test-evidence.mjs test/core.test.mjs
  node tools/test-evidence.mjs --out /tmp/test-evidence.json -- test/core.test.mjs test/diff.test.mjs`;

const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;

/** 解析 node --test 的 TAP 汇总行；返回 {ok, counts, summary, error}。 */
export function parseTapSummary(text) {
  const counts = {};
  const re = /^#\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+(\d+)\s*$/gm;
  let match;
  while ((match = re.exec(String(text ?? ''))) !== null) counts[match[1]] = Number(match[2]);
  const missing = ['tests', 'pass', 'fail', 'skipped', 'cancelled', 'todo'].filter((k) => !isNonNegInt(counts[k]));
  if (missing.length > 0) {
    return { ok: false, counts: null, summary: null, error: { code: 'tap-unparseable', missing } };
  }
  const sum = counts.pass + counts.fail + counts.skipped + counts.cancelled + counts.todo;
  if (sum !== counts.tests) {
    return {
      ok: false, counts: null, summary: null,
      error: { code: 'tap-count-mismatch', tests: counts.tests, accounted: sum },
    };
  }
  return {
    ok: true,
    counts: null,
    summary: {
      tests: counts.tests, pass: counts.pass, fail: counts.fail,
      skipped: counts.skipped, cancelled: counts.cancelled, todo: counts.todo,
    },
    error: null,
  };
}

/** 由一次真实运行的原始结果组装摘要（唯一入口：ok 只能由运行事实推导）。 */
export function buildTestEvidence({ command, files = null, exitCode, tapText, spawnError, timedOut }) {
  const parsed = parseTapSummary(tapText);
  const base = {
    format: TEST_EVIDENCE_FORMAT,
    ...FIXED_IDENTITY,
    command,
    ...(Array.isArray(files) && files.length > 0 ? { files: [...files] } : {}),
    exitCode: isNonNegInt(exitCode) ? exitCode : null,
    ok: false,
    counts: { pass: 0, fail: 0, skip: 0 },
    error: null,
  };
  if (timedOut) {
    return { ...base, error: { code: 'run-timeout' } };
  }
  if (spawnError) {
    return { ...base, error: { code: 'spawn-error' } };
  }
  if (!parsed.ok) {
    return { ...base, error: { code: parsed.error.code, ...(parsed.error.missing ? { missing: parsed.error.missing } : {}), ...(parsed.error.tests !== undefined ? { tests: parsed.error.tests, accounted: parsed.error.accounted } : {}) } };
  }
  const s = parsed.summary;
  const counts = { pass: s.pass, fail: s.fail, skip: s.skipped };
  const failed = {
    ...base,
    counts,
    // 失败时保留解析出的计数供人排查；ok 仍为 false（fail closed）。
    error: {
      code:
        s.fail > 0 ? 'tests-failed'
          : s.cancelled > 0 ? 'tests-cancelled'
            : s.tests === 0 ? 'no-tests-run'
              : 'command-exit-nonzero',
    },
  };
  const pass = exitCode === 0 && s.fail === 0 && s.cancelled === 0 && s.tests > 0 && s.pass > 0;
  if (!pass) return failed;
  return { ...base, ok: true, counts };
}

/** 运行一次真实测试并产出摘要；exec 为 null 时走默认 node --test。 */
export function runTestEvidence({
  files = [], exec = null, concurrency = 2, timeoutSec = DEFAULT_TIMEOUT_SEC, cwd,
} = {}) {
  // 测试文件按调用方的工作目录解析（CLI 使用者与编程调用一致），再以绝对路径交给 node --test。
  const root = cwd ?? process.cwd();
  let command;
  let args;
  if (exec !== null && exec !== undefined) {
    if (typeof exec !== 'string' || exec.trim() === '') {
      return { usage: true, message: '--exec 需要一个非空命令字符串' };
    }
    args = exec.trim().split(/\s+/);
    command = args[0];
  } else {
    if (!Array.isArray(files) || files.length === 0) {
      return { usage: true, message: '必须给出至少一个测试文件（或用 --exec 显式给出命令）' };
    }
    const conc = Number.isInteger(concurrency) && concurrency >= 1 ? concurrency : 2;
    const absFiles = files.map((f) => path.resolve(root, String(f)));
    args = [process.execPath, '--test', `--test-concurrency=${conc}`, ...absFiles];
    command = `node --test --test-concurrency=${conc}`;
  }
  const timeoutMs = Number.isInteger(timeoutSec) && timeoutSec >= 1 ? timeoutSec * 1000 : DEFAULT_TIMEOUT_SEC * 1000;
  // 剔除外层 node --test 注入的 NODE_TEST_CONTEXT：否则被嵌套调用的内层 node --test
  // 会误判为「递归 run()」而静默跳过所有文件（stdout 空 TAP）—— 那会被当成损坏输出。
  const childEnv = { ...process.env, FORCE_COLOR: '0' };
  delete childEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(args[0], args.slice(1), {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    shell: false,
    timeout: timeoutMs,
    env: childEnv,
  });
  // 把原始 TAP 原样转给调用方的 stderr：失败时人要能看到具体哪条红了；
  // 摘要里只留计数，不带自由文本（可能含路径）。
  if (res.stdout) process.stderr.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  const tapText = typeof res.stdout === 'string' ? res.stdout : '';
  const evidence = buildTestEvidence({
    // 直接来自 --exec 的命令字符串可能带绝对路径；在进入 JSON 前脱敏，保持 schema 不变。
    command: redactEvidenceText(exec !== null && exec !== undefined ? exec.trim() : command, [ROOT]) ?? '',
    files: exec !== null && exec !== undefined ? null : files,
    exitCode: res.status,
    tapText,
    spawnError: Boolean(res.error),
    timedOut: res.signal === 'SIGTERM' || res.signal === 'SIGKILL',
  });
  return { usage: false, evidence };
}

export function parseArgs(argv) {
  const opts = { out: null, concurrency: 2, exec: null, timeoutSec: DEFAULT_TIMEOUT_SEC, help: false, files: [], errors: [] };
  // P54-15C：单值旗标重复即用法错误（exit 2），在 spawn/写盘之前 fail closed。
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--') { opts.files.push(...argv.slice(i + 1)); break; }
    if (a === '-h' || a === '--help') { opts.help = true; continue; }
    if (a === '--json') continue; // 输出恒为 JSON，保留兼容
    if (a === '--out' || a === '--exec') {
      if (seen.has(a)) { opts.errors.push(`${a}（参数重复）`); break; }
      const val = argv[i + 1];
      if (val === undefined || val === '') { opts.errors.push(`${a} 缺少取值`); break; }
      seen.add(a);
      if (a === '--out') opts.out = val; else opts.exec = val;
      i += 1;
      continue;
    }
    if (a === '--concurrency' || a === '--timeout-sec') {
      if (seen.has(a)) { opts.errors.push(`${a}（参数重复）`); break; }
      const val = argv[i + 1];
      const n = Number(val);
      if (val === undefined || !Number.isInteger(n) || n < 1) { opts.errors.push(`${a} 需要 ≥1 的整数`); break; }
      seen.add(a);
      if (a === '--concurrency') opts.concurrency = n; else opts.timeoutSec = n;
      i += 1;
      continue;
    }
    if (a.startsWith('--')) { opts.errors.push(`无法识别的参数：${a}`); continue; }
    opts.files.push(a);
  }
  if (!opts.help && opts.exec === null && opts.files.length === 0) {
    opts.errors.push('没有给出任何测试文件（空选不产生摘要，也不会当成通过）');
  }
  return opts;
}

export function runTestEvidenceCli(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help && opts.errors.length === 0) { console.log(USAGE); return TEST_EVIDENCE_EXIT.usage; }
  if (opts.errors.length > 0) {
    for (const e of opts.errors) console.error(e);
    console.error(USAGE);
    return TEST_EVIDENCE_EXIT.usage;
  }
  const started = runTestEvidence({
    files: opts.files, exec: opts.exec, concurrency: opts.concurrency, timeoutSec: opts.timeoutSec,
  });
  if (started.usage) {
    console.error(started.message);
    console.error(USAGE);
    return TEST_EVIDENCE_EXIT.usage;
  }
  const evidence = { ...started.evidence, generatedAt: new Date().toISOString() };
  if (opts.out) {
    const outAbs = path.resolve(opts.out);
    try {
      fs.mkdirSync(path.dirname(outAbs), { recursive: true });
      fs.writeFileSync(outAbs, `${JSON.stringify(evidence, null, 2)}\n`, 'utf8');
    } catch (err) {
      // 写盘错误可能带绝对目标路径 / errno 文本；脱敏后再输出，保留失败事实但不泄露路径。
      console.error(redactEvidenceText(`摘要写入失败：${outAbs}：${err.message}`, [ROOT, outAbs, path.dirname(outAbs)]));
      return TEST_EVIDENCE_EXIT.failed;
    }
  } else {
    console.log(JSON.stringify(evidence, null, 2));
  }
  const ok = evidence.ok === true;
  console.error(`[test-evidence] ${ok ? '通过' : `失败（${evidence.error?.code ?? 'unknown'}）`}：pass=${evidence.counts.pass} fail=${evidence.counts.fail} skip=${evidence.counts.skip}`);
  return ok ? TEST_EVIDENCE_EXIT.passed : TEST_EVIDENCE_EXIT.failed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = runTestEvidenceCli();
}
