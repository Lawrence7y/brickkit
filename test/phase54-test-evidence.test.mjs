// Phase 54 P54-2：测试证据生产者（tools/test-evidence.mjs）→ 正式门禁 --tests-report 往返。
//
// 边界（硬要求）：
//   · 只用 os.tmpdir() 下的临时目录与真实的 node --test 子进程；测完即清理；
//   · 不写仓库 out/、不写 ledger/plan/dataset、不读 holdout 真值、不联网；
//   · 通过/失败/损坏/空选/合成标记五种路径全部钉死为 fail-closed；
//   · 仓库默认 formal 结论必须仍是 pending / exit 4。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  TEST_EVIDENCE_FORMAT,
  TEST_EVIDENCE_EXIT,
  buildTestEvidence,
  parseTapSummary,
  runTestEvidence,
  runTestEvidenceCli,
} from '../tools/test-evidence.mjs';
import { inspectFormalEvidence } from '../tools/formal-release-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-p54-test-evidence-'));
test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

const writeTemp = (name, content) => {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, content, 'utf8');
  return file;
};

const PASSING_TEST = `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('p54 tiny pass', () => { assert.equal(1 + 1, 2); });\n`;
const FAILING_TEST = `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('p54 tiny fail', () => { assert.equal(1, 2); });\n`;
const SKIPPED_TEST = `import test from 'node:test';\ntest('p54 tiny skip', { skip: 'demo' }, () => {});\n`;

// ───────────────────────────────────────────── 1. 真实通过运行

test('P54-2a: a real passing node --test run produces a gate-consumable summary', () => {
  const file = writeTemp('pass.test.mjs', PASSING_TEST);
  const { usage, evidence } = runTestEvidence({ files: [file], cwd: ROOT });
  assert.equal(usage, false);
  assert.equal(evidence.ok, true);
  assert.equal(evidence.format, TEST_EVIDENCE_FORMAT);
  assert.equal(evidence.identityAccepted, false);
  assert.equal(evidence.applied, 0);
  assert.equal(evidence.counts.pass, 1);
  assert.equal(evidence.counts.fail, 0);
  assert.equal(evidence.counts.skip, 0);
  assert.equal(evidence.exitCode, 0);
  assert.equal(evidence.error, null);
  // 摘要里不得出现可被读成「状态声明」的字段：门禁只认 ok + 计数。
  assert.equal('status' in evidence, false);
  assert.equal('verdict' in evidence, false);

  // 往返：同一份摘要喂给正式门禁 tests 门 → passed，且整体仍 pending（别的门没证据）。
  const result = inspectFormalEvidence({ testsReport: evidence });
  assert.equal(result.gates.tests.status, 'passed');
  assert.equal(result.verdict, 'pending');
  assert.equal(result.exitCode, 4);
});

// ───────────────────────────────────────────── 2. 真实失败运行（含 skip 计数）

test('P54-2b: a real failing run fails closed and the gate must not pass on it', () => {
  const file = writeTemp('fail.test.mjs', FAILING_TEST);
  const { evidence } = runTestEvidence({ files: [file], cwd: ROOT });
  assert.equal(evidence.ok, false);
  assert.equal(evidence.error.code, 'tests-failed');
  assert.equal(evidence.counts.fail, 1);
  assert.equal(evidence.counts.pass, 0);
  const result = inspectFormalEvidence({ testsReport: evidence });
  assert.equal(result.gates.tests.status, 'failed');
  assert.equal(result.verdict, 'release-blocked');
});

test('P54-2c: skipped tests are counted separately and do not satisfy the gate alone', () => {
  const file = writeTemp('skip.test.mjs', SKIPPED_TEST);
  const { evidence } = runTestEvidence({ files: [file], cwd: ROOT });
  // 只有 skip 没有 pass：即便 exit 0、fail 0，也不算通过（pass>0 是硬条件）。
  assert.equal(evidence.counts.skip, 1);
  assert.equal(evidence.counts.pass, 0);
  assert.equal(evidence.ok, false, 'skip-only run must not count as a passing run');
  const result = inspectFormalEvidence({ testsReport: evidence });
  assert.equal(result.gates.tests.status, 'failed');
});

// ───────────────────────────────────────────── 3. 损坏/非 TAP 输出

test('P54-2d: malformed non-TAP output fails closed with tap-unparseable', () => {
  const { evidence } = runTestEvidence({
    exec: 'node -e "process.stdout.write(\'hello not tap at all\')"',
    cwd: ROOT,
  });
  assert.equal(evidence.ok, false);
  assert.equal(evidence.error.code, 'tap-unparseable');
  const result = inspectFormalEvidence({ testsReport: evidence });
  assert.equal(result.gates.tests.status, 'failed');
});

test('P54-2e: TAP with internally inconsistent counts fails closed (tap-count-mismatch)', () => {
  const parsed = parseTapSummary('# tests 5\n# pass 2\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n');
  assert.equal(parsed.ok, false);
  assert.equal(parsed.error.code, 'tap-count-mismatch');
  const evidence = buildTestEvidence({ command: 'x', exitCode: 0, tapText: '# tests 5\n# pass 2\n# fail 0\n# skipped 0\n# cancelled 0\n# todo 0\n' });
  assert.equal(evidence.ok, false);
  assert.equal(inspectFormalEvidence({ testsReport: evidence }).gates.tests.status, 'failed');
});

// ───────────────────────────────────────────── 4. 空选与用法错误

test('P54-2f: empty selection is a usage error, produces no summary and exit 2', () => {
  assert.equal(runTestEvidenceCli([]), TEST_EVIDENCE_EXIT.usage);
  assert.equal(runTestEvidenceCli(['--unknown-flag']), TEST_EVIDENCE_EXIT.usage);
  // runTestEvidence 编程接口同样拒绝空选。
  const empty = runTestEvidence({ files: [], cwd: ROOT });
  assert.equal(empty.usage, true);
});

// ───────────────────────────────────────────── 5. 手写/合成标记摘要不能替代真实运行

test('P54-3a: producer-format summaries with inconsistent internal fields fail closed', () => {
  const base = {
    format: TEST_EVIDENCE_FORMAT,
    command: 'node --test --test-concurrency=2',
    exitCode: 0,
    ok: true,
    counts: { pass: 12, fail: 0, skip: 0 },
    error: null,
  };
  const inconsistent = [
    { ...base, exitCode: 1 },                                  // ok:true 但退出码非 0
    { ...base, error: { code: 'tests-failed' } },              // ok:true 但带 error
    { ...base, counts: { pass: 12, fail: 1, skip: 0 } },       // ok:true 但有失败
    { ...base, counts: { pass: 0, fail: 0, skip: 12 } },       // 只有 skip 不算通过
    { ...base, command: '' },                                  // 缺 command 出处
    { ...base, exitCode: null },                               // 缺 exitCode
    { ...base, counts: { pass: 12 } },                         // 缺 fail 计数
    { ...base, error: 'boom' },                                // error 必须是 null 或 {code}
    { ...base, ok: false },                                    // ok:false 直接失败
  ];
  for (const testsReport of inconsistent) {
    const r = inspectFormalEvidence({ testsReport });
    assert.equal(r.gates.tests.status, 'failed', JSON.stringify(testsReport));
    assert.ok(r.gates.tests.reasonCodes.some((c) =>
      ['tests-report-inconsistent', 'tests-report-failed', 'tests-report-schema-invalid'].includes(c)),
      JSON.stringify(r.gates.tests.reasonCodes));
  }
  // 自洽的全形摘要（真实生产者产出这个形状）能通过；这是 P54-2a 往返的纯函数对照。
  assert.equal(inspectFormalEvidence({ testsReport: base }).gates.tests.status, 'passed');
});

test('P54-2g: hand-written legacy or synthetic-marked summaries can never pass the tests gate', () => {
  // P54-3 起：旧的手写友好形状（{ok,counts} / {ok,passed,failed}）不再被接受 —— 没有真实
  // 运行背书的摘要一律 fail closed（reason: tests-report-legacy-shape）。
  const legacyShapes = [
    { ok: true, counts: { pass: 12, fail: 0 } },
    { ok: true, passed: 12, failed: 0 },
  ];
  for (const testsReport of legacyShapes) {
    const r = inspectFormalEvidence({ testsReport });
    assert.equal(r.gates.tests.status, 'failed', JSON.stringify(testsReport));
    assert.ok(r.gates.tests.reasonCodes.includes('tests-report-legacy-shape'));
  }
  // 带任何合成/夹具标记的摘要（哪怕套上生产者 format）依旧 fail closed。
  const producerShapedBase = {
    format: TEST_EVIDENCE_FORMAT,
    command: 'node --test --test-concurrency=2',
    exitCode: 0,
    ok: true,
    counts: { pass: 12, fail: 0, skip: 0 },
    error: null,
  };
  for (const marker of [
    { synthetic: true },
    { evidenceClass: 'protocol-fixture' },
    { fixture: true },
    { realEvidence: false },
    { runId: 'fixture-run-1' },
  ]) {
    const r = inspectFormalEvidence({ testsReport: { ...producerShapedBase, ...marker } });
    assert.equal(r.gates.tests.status, 'failed', JSON.stringify(marker));
    assert.ok(r.gates.tests.reasonCodes?.includes('tests-report-synthetic') || r.gates.tests.reasonCodes?.length > 0);
  }
  // 已知的信任边界（无法在本协议内消除，见 docs/phase54-test-evidence.md §信任边界）：
  // 一份**完整仿造生产者形状**且内部自洽的手写摘要仍能通过形状与一致性核对 ——
  // 门禁验证的是形状与自洽，不是出处。运行规则：正式报告必须由 tools/test-evidence.mjs
  // 在可信环境里真实运行产出。这里显式钉住这一边界，防止后来者误以为它已被解决。
  const boundary = inspectFormalEvidence({ testsReport: producerShapedBase });
  assert.equal(boundary.gates.tests.status, 'passed');
});

// ───────────────────────────────────────────── 6. TAP 解析的happy path 与 CLI 退出码

test('P54-2h: parseTapSummary reads node --test summary lines; CLI exit codes map to run outcome', () => {
  const parsed = parseTapSummary('# tests 3\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n# duration_ms 12\n');
  assert.equal(parsed.ok, true);
  assert.deepEqual(parsed.summary, { tests: 3, pass: 2, fail: 0, skipped: 1, cancelled: 0, todo: 0 });

  const file = writeTemp('cli.test.mjs', PASSING_TEST);
  const outJson = path.join(TMP, 'cli-evidence.json');
  const code = runTestEvidenceCli(['--out', outJson, file]);
  assert.equal(code, TEST_EVIDENCE_EXIT.passed);
  const onDisk = JSON.parse(fs.readFileSync(outJson, 'utf8'));
  assert.equal(onDisk.ok, true);
  assert.equal(onDisk.identityAccepted, false);

  const badFile = writeTemp('cli-fail.test.mjs', FAILING_TEST);
  const badOut = path.join(TMP, 'cli-bad-evidence.json');
  const badCode = runTestEvidenceCli(['--out', badOut, badFile]);
  assert.equal(badCode, TEST_EVIDENCE_EXIT.failed);
  const badDisk = JSON.parse(fs.readFileSync(badOut, 'utf8'));
  assert.equal(badDisk.ok, false, 'failed run still writes its summary file, but ok:false');
});

// ───────────────────────────────────────────── 7. 仓库默认 formal 结论不被本任务改变

test('P54-2i: repository default formal check stays pending with exit 4', () => {
  const r = inspectFormalEvidence();
  assert.equal(r.verdict, 'pending');
  assert.equal(r.exitCode, 4);
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});
