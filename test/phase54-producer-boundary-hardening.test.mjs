// Phase 54 P54-15C：生产者边界加固（test-evidence / check-beta）。
//
// 边界（硬要求）：
//   · 只用 os.tmpdir() 下的临时目录与真实子进程；测完即清理；
//   · 不写仓库 out/、不写 ledger/plan/dataset、不读 holdout 真值、不联网；
//   · 重复单值旗标必须在 spawn/写盘之前 exit 2（哨兵文件证明命令没跑、输出没写）；
//   · 命令字段与写入错误、check-beta 的 dir/缺包详情不得泄露绝对路径；
//   · 正常生产者输出形状仍被 formal-release-check 接受，仓库默认门禁仍 pending/exit 4。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { inspectFormalEvidence } from '../tools/formal-release-check.mjs';
import { TEST_EVIDENCE_EXIT, TEST_EVIDENCE_FORMAT, parseArgs, redactEvidenceText } from '../tools/test-evidence.mjs';
import { createBetaSandbox } from './helpers/beta-sandbox.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_EVIDENCE = path.join(ROOT, 'tools/test-evidence.mjs');
const CHECK_BETA = path.join(ROOT, 'tools/check-beta.mjs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-p54-15c-'));
test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

const run = (file, argv, cwd = TMP) => spawnSync(process.execPath, [file, ...argv], {
  cwd, encoding: 'utf8', windowsHide: true,
});

const writeTemp = (name, content) => {
  const file = path.join(TMP, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
  return file;
};

/** 生成一份「运行即写哨兵并输出合法 TAP」的 --exec 命令。 */
const sentinelExec = (name) => {
  const sentinel = path.join(TMP, name);
  const script = writeTemp(`${name}.mjs`,
    `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(sentinel)}, 'ran');\n`
    + `console.log('# tests 1\\n# pass 1\\n# fail 0\\n# skipped 0\\n# cancelled 0\\n# todo 0\\n');\n`);
  return { command: `node ${script}`, sentinel };
};

// ───────────────────────── 1. 重复单值旗标：exit 2，不执行、不写盘

test('P54-15C-a: duplicate --exec exits 2 before running either command or writing output', () => {
  const one = sentinelExec('dup-exec-one');
  const two = sentinelExec('dup-exec-two');
  const out = path.join(TMP, 'dup-exec-out.json');
  const res = run(TEST_EVIDENCE, ['--exec', one.command, '--exec', two.command, '--out', out]);
  assert.equal(res.status, TEST_EVIDENCE_EXIT.usage, 'duplicate --exec must be a usage error (exit 2)');
  assert.equal(fs.existsSync(one.sentinel), false, 'first command must never execute');
  assert.equal(fs.existsSync(two.sentinel), false, 'second command must never execute');
  assert.equal(fs.existsSync(out), false, 'no summary may be written on a usage error');
  assert.match(res.stderr, /参数重复/);
});

test('P54-15C-b: duplicate --out / --concurrency / --timeout-sec exit 2 without writing', () => {
  const pass = writeTemp('dup-pass.test.mjs',
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
    + "test('p54-15c dup pass', () => { assert.equal(1 + 1, 2); });\n");
  const cases = [
    ['--out', path.join(TMP, 'dup-out-a.json'), '--out', path.join(TMP, 'dup-out-b.json')],
    ['--concurrency', '2', '--concurrency', '3'],
    ['--timeout-sec', '60', '--timeout-sec', '120'],
  ];
  for (const extra of cases) {
    const out = path.join(TMP, `dup-${extra[0].slice(2)}-out.json`);
    const res = run(TEST_EVIDENCE, ['--out', out, ...extra, pass]);
    assert.equal(res.status, TEST_EVIDENCE_EXIT.usage, JSON.stringify(extra));
    assert.equal(fs.existsSync(out), false, `no output for ${extra[0]}`);
    assert.match(res.stderr, /参数重复/);
  }
  // 直接调用 parseArgs 也给出错误（不含副作用）。
  const parsed = parseArgs(['--out', 'a', '--out', 'b', pass]);
  assert.ok(parsed.errors.some((e) => e.includes('参数重复')));
});

test('P54-15C-c: a single occurrence of each flag still works (no false positive)', () => {
  const { command, sentinel } = sentinelExec('single-exec');
  const out = path.join(TMP, 'single-exec-out.json');
  const res = run(TEST_EVIDENCE, ['--exec', command, '--concurrency', '2', '--timeout-sec', '60', '--out', out]);
  assert.equal(res.status, TEST_EVIDENCE_EXIT.passed, res.stderr.slice(0, 300));
  assert.equal(fs.existsSync(sentinel), true, 'single --exec must execute');
  const ev = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(ev.ok, true);
});

// ───────────────────────── 2. test-evidence 路径脱敏

test('P54-15C-d: --exec absolute path is redacted in the produced JSON but the run still passes the gate', () => {
  const secret = writeTemp(path.join('secret-dir-p54-15c', 'run.mjs'),
    "console.log('# tests 1\\n# pass 1\\n# fail 0\\n# skipped 0\\n# cancelled 0\\n# todo 0\\n');\n");
  const out = path.join(TMP, 'redacted-command.json');
  const res = run(TEST_EVIDENCE, ['--exec', `node ${secret}`, '--out', out]);
  assert.equal(res.status, TEST_EVIDENCE_EXIT.passed, res.stderr.slice(0, 300));
  const raw = fs.readFileSync(out, 'utf8');
  assert.equal(raw.includes('secret-dir-p54-15c'), false, 'no absolute secret path in JSON');
  assert.equal(raw.includes('<redacted-path>'), true);
  const ev = JSON.parse(raw);
  assert.equal(ev.command, 'node <redacted-path>');
  assert.equal(ev.format, TEST_EVIDENCE_FORMAT);
  // 正常生产者形状依然被门禁接受。
  const gate = inspectFormalEvidence({ testsReport: ev });
  assert.equal(gate.gates.tests.status, 'passed', JSON.stringify(gate.gates.tests.reasonCodes ?? []));
  assert.equal(gate.verdict, 'pending');
  assert.equal(gate.exitCode, 4);
});

test('P54-15C-e: write failure output must not leak the absolute target path', () => {
  const dirOut = path.join(TMP, 'is-a-directory');
  fs.mkdirSync(dirOut, { recursive: true });
  const pass = writeTemp('write-fail-pass.test.mjs',
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\n"
    + "test('p54-15c write fail pass', () => { assert.equal(1, 1); });\n");
  const res = run(TEST_EVIDENCE, ['--out', dirOut, pass]);
  assert.equal(res.status, TEST_EVIDENCE_EXIT.failed);
  assert.equal(res.stderr.includes(TMP), false, 'stderr must not contain the absolute temp dir');
  assert.match(res.stderr, /摘要写入失败：<redacted-path>/);
  // redactEvidenceText 为纯函数：非字符串返回 null，稳定 reason code 不被改写。
  assert.equal(redactEvidenceText(null), null);
  assert.equal(redactEvidenceText('code: run-timeout'), 'code: run-timeout');
});

// ───────────────────────── 3. check-beta 输出脱敏

test('P54-15C-f: check-beta --json hides external absolute dir but preserves relative paths', (t) => {
  const missing = path.join(TMP, 'secret-beta-pkg-p54-15c');
  const res = run(CHECK_BETA, ['--dir', missing, '--json'], os.tmpdir());
  const raw = res.stdout;
  assert.equal(res.status, 1);
  assert.equal(raw.includes('secret-beta-pkg-p54-15c'), false, 'no absolute temp path in JSON');
  const j = JSON.parse(raw);
  assert.equal(j.dir, '<external-dir>');
  assert.equal(j.ok, false);
  const detail = j.failures.find((f) => f.id === 'files/required')?.detail ?? '';
  assert.match(detail, /不存在/);
  assert.equal(detail.includes('secret-beta-pkg-p54-15c'), false, 'missing-package detail must be redacted');

  // 正常相对路径仍保留原样（仓库内 out/beta）。
  // 本文件不写仓库 out/，所以这里搭一个**沙箱仓库根**：tools/check-beta.mjs 原样复制过去
  // （它的「仓库根」由脚本位置决定），out/beta 由真实生产者 tools/build-beta.mjs
  // --isolated-out 现场构建——包是真的，不是手搓的假包。
  const sandbox = createBetaSandbox(t, ROOT);
  const ok = spawnSync(process.execPath, [sandbox.checker, '--dir', 'out/beta', '--json'], {
    cwd: sandbox.sandbox, encoding: 'utf8', windowsHide: true, timeout: 120000,
  });
  assert.equal(ok.status, 0, ok.stdout || ok.stderr);
  const jOk = JSON.parse(ok.stdout);
  assert.equal(jOk.dir, 'out/beta');
  assert.equal(jOk.ok, true);
});

// ───────────────────────── 4. 默认门禁不受影响

test('P54-15C-g: default formal check stays pending/exit 4 with fixed identity fields', () => {
  const r = inspectFormalEvidence();
  assert.equal(r.verdict, 'pending');
  assert.equal(r.exitCode, 4);
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});
