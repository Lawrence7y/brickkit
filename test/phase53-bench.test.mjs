// Phase 53E：独立正式验收协议基准测试。
// 所有场景均使用 os.tmpdir() 下自造的 constructed-fixture / protocol-fixture 合成夹具，
// 绝不读取隔离真值、不修改真实 plan/dataset/ledger、不把合成结果当成真实盲测通过证据。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  BENCH_SCHEMA,
  REQUIRED_SCENARIO_IDS,
  runBenchScenarios,
  checkRealRepoHoldout,
  evaluateFixtureRejection,
} from '../tools/bench-formal-acceptance.mjs';
import { inspectFormalEvidence } from '../tools/formal-release-check.mjs';
import { withHeavyLock, heavyLockHeld } from './helpers/heavy-test-lock.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'tools/bench-formal-acceptance.mjs');
const ABS_WIN_PATH_RE = /[A-Za-z]:[\\/][^\s"'<>|]+/;

test('runBenchScenarios: >=8 个 protocol-fixture 场景全部通过且严格脱敏', async () => {
  // 与 phase53-holdout-run 的完整 diff 以及本文件 CLI spawn 串行：三者都是 20s+ 重负载，
  // 在 `--test-concurrency=2` 下并发会把彼此拉到撞 60s 护栏（见 helpers/heavy-test-lock.mjs）。
  const report = await withHeavyLock(() => runBenchScenarios(), { label: 'phase53-bench:scenarios' });
  assert.equal(report.schema, BENCH_SCHEMA);
  assert.equal(report.synthetic, true);
  assert.equal(report.fixtureKind, 'protocol-fixture');
  assert.equal(report.evidenceClass, 'constructed-fixture');
  assert.equal(report.realEvidence, false);
  assert.equal(report.identityAccepted, false);
  assert.equal(report.applied, 0);
  assert.ok(report.scenarioCount >= 8, `scenarioCount=${report.scenarioCount} 必须 >= 8`);
  assert.equal(report.ok, true, JSON.stringify(report.scenarios.filter((s) => !s.passed), null, 2));
  assert.equal(report.failedCount, 0);

  const ids = new Set(report.scenarios.map((s) => s.id));
  for (const requiredId of REQUIRED_SCENARIO_IDS) {
    assert.ok(ids.has(requiredId), `缺少必需场景：${requiredId}`);
  }

  for (const s of report.scenarios) {
    assert.equal(s.synthetic, true, `${s.id} 必须标记 synthetic: true`);
    assert.equal(s.fixtureKind, 'protocol-fixture', `${s.id} fixtureKind`);
    assert.equal(s.evidenceClass, 'constructed-fixture', `${s.id} evidenceClass`);
    assert.equal(s.realEvidence, false, `${s.id} realEvidence 必须为 false`);
    assert.equal(s.identityAccepted, false, `${s.id} identityAccepted 必须为 false`);
    assert.equal(s.applied, 0, `${s.id} applied 必须为 0`);
    assert.equal(s.passed, true, `${s.id} checks=${JSON.stringify(s.checks)}`);
    assert.equal(s.inputsUnchanged, true, `${s.id} 输入文件必须不变`);
    assert.equal(s.outputSanitized, true, `${s.id} 输出必须脱敏`);
    assert.equal(s.ledger.ok, true, `${s.id} ledger 检查失败：${JSON.stringify(s.ledger)}`);
  }

  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes(ROOT), false, '报告不得包含仓库绝对路径');
  assert.equal(ABS_WIN_PATH_RE.test(serialized), false, '报告不得包含盘符绝对路径');
});

test('constructed-fixture blind-test-passed 不得被生产 formal release check 当作 realEvidence', () => {
  const fakePassedFixture = {
    schema: 'brickkit-holdout-report/1',
    synthetic: true,
    fixtureKind: 'protocol-fixture',
    evidenceClass: 'constructed-fixture',
    realEvidence: false,
    identityAccepted: false,
    applied: 0,
    verdict: 'blind-test-passed',
    status: 'blind-test-passed',
  };
  const check = evaluateFixtureRejection(fakePassedFixture, inspectFormalEvidence);
  assert.equal(check.checkedWithReleaseTool, true);
  assert.equal(check.rejectedAsRealEvidence, true);
  assert.notEqual(check.blindGateStatus, 'passed');
  assert.notEqual(check.releaseVerdict, 'release-ready');
});

test('当前仓库真实 holdout 命令必须保持 holdout-not-collected exit 4 且不改计划/账本', async () => {
  const real = await checkRealRepoHoldout();
  assert.equal(real.ok, true, JSON.stringify(real));
  assert.equal(real.exitCode, 4);
  assert.equal(real.verdict, 'holdout-not-collected');
  assert.equal(real.hasScoreNote, true);
  assert.equal(real.inputsUnchanged, true);
  assert.equal(real.ledgerUnchanged, true);
  assert.equal(real.identityAccepted, false);
  assert.equal(real.applied, 0);
});

test('CLI: --json --include-real 退出 0 并输出合法脱敏 JSON', async () => {
  // 子进程会重跑整套基准（~21–23s 空载）；与其它重负载测试文件串行，避免并发把墙钟推过 60s 护栏。
  const r = await withHeavyLock(() => spawnSync(process.execPath, [CLI, '--json', '--include-real'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
  }), { label: 'phase53-bench:cli' });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.synthetic, true);
  assert.equal(parsed.realEvidence, false);
  assert.equal(parsed.realRepoHoldoutCheck?.verdict, 'holdout-not-collected');
  assert.equal(parsed.realRepoHoldoutCheck?.exitCode, 4);
  assert.equal(ABS_WIN_PATH_RE.test(r.stdout), false, 'CLI stdout 不得包含盘符绝对路径');
});

// 重负载串行闸门自身的轻量回归（不跑任何基准/渲染，毫秒级）。
// 用独立的 temp 锁目录，绝不碰共享的 HEAVY_LOCK.dir（并发文件可能正持有它）。
test('heavy-test-lock: 互斥生效、异常也释放、陈旧锁被回收', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-heavy-lock-unit-'));
  const lockDir = path.join(tmp, 'lock');
  const opts = (label) => ({ label, lockDir });
  try {
    // 1) 持锁期间锁目录存在；释放后不残留。
    await withHeavyLock(async () => {
      assert.equal(heavyLockHeld(lockDir), true);
      await new Promise((r) => setTimeout(r, 40));
    }, opts('unit-a'));
    assert.equal(heavyLockHeld(lockDir), false, '释放后不得残留锁目录');

    // 2) fn 抛错也要释放。
    await assert.rejects(() => withHeavyLock(() => { throw new Error('boom'); }, opts('unit-b')), /boom/);
    assert.equal(heavyLockHeld(lockDir), false, '抛错后也必须释放锁');

    // 3) 陈旧锁（已死 pid）被回收，不等待、不报错。
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: 2147483647, label: 'dead', at: new Date().toISOString() }));
    const started = Date.now();
    const ran = await withHeavyLock(() => 'ran', opts('unit-c'));
    assert.equal(ran, 'ran');
    assert.ok(Date.now() - started < 5000, '陈旧锁应被快速回收');
    assert.equal(heavyLockHeld(lockDir), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
