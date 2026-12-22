// Phase 52E：独立会话循环合成基准测试。
// 覆盖 8 个合成场景的真实 HTTP/执行器验证、安全字段、无路径泄漏、显式时间戳与 A-D 诚实探测。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  BENCH_FORMAT,
  SCENARIO_IDS,
  assertNoPathLeak,
  probeIntegrations,
  runSessionCycleBench,
  sanitizeReport,
} from '../tools/bench-session-cycle.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BENCH_CLI = path.join(ROOT, 'tools', 'bench-session-cycle.mjs');

test('52E-1: 基准脚本导出 8 个必需场景且 import 无副作用', () => {
  assert.equal(BENCH_FORMAT, 'brickkit-session-cycle-bench/1');
  assert.ok(SCENARIO_IDS.length >= 8);
  for (const id of [
    'initial-review',
    'retake-success',
    'retake-params-rejected',
    'confirm-after-review',
    'user-rejected',
    'model-version-changed',
    'photo-version-changed',
    'task-interrupt-failed-recovery',
  ]) {
    assert.ok(SCENARIO_IDS.includes(id), `缺少场景：${id}`);
  }
});

test('52E-2: assertNoPathLeak 与 sanitizeReport 拦截路径与敏感字段', () => {
  assert.equal(assertNoPathLeak({ ok: true, id: 'syn-01' }).ok, true);
  assert.equal(assertNoPathLeak({ msg: 'C:\\Users\\secret\\file.png' }).ok, false);
  assert.equal(assertNoPathLeak({ msg: '/tmp/bk-secret/model.json' }).ok, false);
  assert.equal(assertNoPathLeak({ msg: 'leak-dir' }, ['leak-dir']).ok, false);

  const cleaned = sanitizeReport({
    ok: true,
    truth: { secret: 1 },
    holdout: [1, 2],
    rawFrame: 'abc',
    buffer: 'xyz',
    pathLike: 'D:\\Project\\brickkit\\secret.json',
    nested: { safe: 'syn-h1', unix: '/private/var/foo' },
  });
  assert.equal('truth' in cleaned, false);
  assert.equal('holdout' in cleaned, false);
  assert.equal('rawFrame' in cleaned, false);
  assert.equal('buffer' in cleaned, false);
  assert.equal(cleaned.pathLike, '<path>');
  assert.equal(cleaned.nested.unix, '<path>');
  assert.equal(cleaned.nested.safe, 'syn-h1');
});

test('52E-3: probeIntegrations 诚实报告 A-D 模块可用性，不伪造缺失模块', async () => {
  const integrations = await probeIntegrations();
  for (const key of ['cycleCore', 'interventionMetrics', 'cycleReportCli', 'cycleExecutors', 'viewerCycleUi']) {
    assert.ok(integrations[key], `缺少模块探测项：${key}`);
    assert.ok(['available', 'pending-integration'].includes(integrations[key].status));
    if (integrations[key].status === 'pending-integration') {
      assert.deepEqual(integrations[key].exports, []);
    } else {
      assert.ok(integrations[key].exports.length > 0);
    }
  }
});

test('52E-4: 运行全部 8 个合成场景并验证安全字段、双 SHA、显式时间戳与零路径泄漏', async () => {
  const report = await runSessionCycleBench();
  assert.equal(report.format, BENCH_FORMAT);
  assert.equal(report.synthetic, true);
  assert.equal(report.identityAccepted, false);
  assert.equal(report.applied, 0);
  assert.equal(report.summary.totalScenarios, 8);
  assert.equal(report.summary.passedScenarios, 8, JSON.stringify(report.scenarios.filter((s) => !s.ok)));
  assert.equal(report.summary.failedScenarios, 0);
  assert.equal(report.summary.allChecksPassed, true);

  const rawText = JSON.stringify(report);
  assert.equal(assertNoPathLeak(rawText).ok, true, '报告中不得包含绝对路径');
  assert.doesNotMatch(rawText, /"truth"\s*:|"holdout"\s*:|"rawFrame"\s*:|"buffer"\s*:/i);

  for (const s of report.scenarios) {
    assert.equal(s.synthetic, true);
    assert.equal(s.neutralIds, true);
    assert.equal(s.ok, true, `场景失败：${s.id}`);
    assert.equal(s.identityAccepted, false);
    assert.equal(s.applied, 0);
    assert.match(s.dualSha.modelSha, /^[0-9a-f]{64}$/);
    assert.match(s.dualSha.photoHash, /^[0-9a-f]{64}$/);
    assert.match(s.dualSha.photoFileSha256, /^[0-9a-f]{64}$/);
    assert.ok(s.events.length >= 2, `场景 ${s.id} 至少应有 2 个显式事件`);

    // 显式事件时间戳严格递增
    let prev = -Infinity;
    for (const ev of s.events) {
      assert.match(ev.eventId, /^syn-evt-/);
      const ts = Date.parse(ev.at);
      assert.ok(Number.isFinite(ts), `无效时间戳：${ev.at}`);
      assert.ok(ts > prev, `场景 ${s.id} 事件时间戳未严格递增`);
      prev = ts;
    }

    for (const [checkName, value] of Object.entries(s.checks)) {
      assert.equal(value, true, `场景 ${s.id} 校验未通过：${checkName}`);
    }
  }
});

test('52E-5: CLI --help 正常退出并列出全部场景', async () => {
  const { stdout } = await execFileAsync(process.execPath, [BENCH_CLI, '--help']);
  assert.match(stdout, /bench-session-cycle\.mjs/);
  for (const id of SCENARIO_IDS) {
    assert.ok(stdout.includes(id), `--help 缺少场景 ${id}`);
  }
});
