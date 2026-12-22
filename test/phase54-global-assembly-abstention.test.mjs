// Phase 54 P54-5：锁定 P51C 全局装配求解器在既有五个合成控制场景上的诚实弃权行为。
//
// 事实（2026-12-20 实测，`node tools/bench-global-assembly.mjs --suite quick`）：
//   · 五个 `SUITES.quick` 场景全部 `decision: 'ambiguous'`、`abstention.truncated: true`、
//     `abstention.bestId: null`、`abstention.abstained: true`；
//   · 没有任何一个场景给出唯一 `review-candidate`；
//   · `identityAccepted: false` / `applied: 0`。
//
// 这是**协议安全 + 弃权**结果：证据门（独立视角组支持票、截断、冲突）在当前合成控制上
// 无法满足唯一建议条件，求解器如实弃权。它**不是**准确率结论，也不是 formal release 证据，
// 不能与 holdout / 实物复拼证据混用。
//
// 边界（硬要求）：
//   · 只调用既有 producer（tools/bench-global-assembly.mjs 的 runBenchmark），复用其
//     既有场景与夹具，不另建一套不兼容夹具；
//   · 只读：bench 自己把夹具建在 os.tmpdir() 并在 finally 清理；本测试不写仓库 out/、
//     不写 ledger/plan/dataset、不读 holdout 真值、不碰 catalog；
//   · 不改进求解器语义、不改阈值、不强行要求推荐、不把 ambiguous 变成通过/失败精度。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SUITES,
  runBenchmark,
} from '../tools/bench-global-assembly.mjs';
import { inspectFormalEvidence } from '../tools/formal-release-check.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QUICK = Object.freeze(['ambiguousAbstain', 'noChange', 'technicLegal', 'translationBom', 'wrongConnection']);

let cachedQuick = null;
/** 只跑一次真实 producer（~16s），各断言共用同一份报告。 */
const quickReport = async () => {
  if (!cachedQuick) cachedQuick = await runBenchmark({ suite: 'quick' });
  return cachedQuick;
};

test('P54-5a: quick suite still maps exactly the five existing synthetic controls', async () => {
  assert.deepEqual([...SUITES.quick].slice().sort(), [...QUICK].slice().sort(),
    'SUITES.quick 必须仍是这五个既有场景（不另建不兼容夹具集）');
  const report = await quickReport();
  assert.equal(report.suite, 'quick');
  assert.equal(report.synthetic, true);
  assert.equal(report.available, true, `bench 不可用：${report.unavailableReason ?? 'unknown'}`);
  assert.equal(report.status, 'completed');
  assert.equal(report.summary.totalCases, QUICK.length);
  assert.equal(report.summary.ranCases, QUICK.length);
  assert.equal(report.summary.failedCases, 0, JSON.stringify(report.failures));
  assert.deepEqual([...report.scenarios.map((s) => s.id)].sort(), [...QUICK].sort());
  assert.equal(report.generator, 'phase51-global-assembly-bench/1');
  assert.match(String(report.disclaimer), /SYNTHETIC/);
});

test('P54-5b: all five controls remain honest abstentions with exact observed decision fields', async () => {
  const report = await quickReport();
  const byId = new Map(report.scenarios.map((s) => [s.id, s]));

  for (const id of QUICK) {
    const s = byId.get(id);
    assert.ok(s, `缺少场景 ${id}`);
    // 观测到的 decision 字段：全部 ambiguous，不是 review-candidate / keep / insufficient。
    assert.equal(s.decision, 'ambiguous', `${id} 必须仍是 ambiguous 弃权`);
    assert.equal(s.status, 'ran', `${id} 必须跑完且未被当作失败`);
    assert.ok(s.abstention, `${id} 必须带 abstention 记录`);
    assert.equal(s.abstention.abstained, true, `${id} 必须 abstained`);
    assert.equal(s.abstention.decision, 'ambiguous', `${id} abstention.decision`);
    assert.equal(s.abstention.bestId, null, `${id} 不得有 bestId`);
    assert.equal(s.abstention.truncated, true, `${id} 必须如实披露 truncated`);
    // 没有任何 review-candidate 建议。
    assert.notEqual(s.decision, 'review-candidate', `${id} 不得出现 review-candidate`);
    assert.equal(s.abstention.decision === 'review-candidate', false, `${id} abstention 不得为 review-candidate`);
    // 期望弃权字段：只有 ambiguousAbstain 显式预期弃权；其余四个也仍然弃权（这是本次锁定的事实）。
    assert.equal(s.abstention.expectedAbstention, id === 'ambiguousAbstain', `${id} expectedAbstention`);
  }

  assert.equal(report.summary.abstentionCases, QUICK.length, '五个控制场景全部计入弃权');
  assert.equal(report.abstentions.length, QUICK.length);
  for (const a of report.abstentions) {
    assert.equal(a.abstained, true);
    assert.equal(a.bestId, null);
    assert.equal(a.decision, 'ambiguous');
    assert.equal(a.truncated, true);
  }
  // 整份报告文本里不得出现 review-candidate 或任何 formal 通过声明。
  const text = JSON.stringify(report);
  for (const claim of ['review-candidate', 'blind-test-passed', 'formal-accepted', 'release-ready']) {
    assert.equal(text.includes(claim), false, `报告不得出现 ${claim}`);
  }
});

test('P54-5c: abstentions keep bounded output, identity safety and no path leak', async () => {
  const report = await quickReport();
  const byId = new Map(report.scenarios.map((s) => [s.id, s]));

  for (const id of QUICK) {
    const s = byId.get(id);
    assert.ok(s.safety, `${id} 必须带 safety`);
    assert.equal(s.safety.identityAccepted, false, `${id} identityAccepted 必须 false`);
    assert.equal(s.safety.applied, 0, `${id} applied 必须 0`);
    assert.equal(s.safety.ok, true, `${id} safety.ok`);
    assert.equal(s.safety.unchangedOnDisk, true, `${id} 夹具不得被改写`);
    assert.deepEqual(s.safety.pathLeaks, [], `${id} 输出不得泄漏路径`);
    // 有界输出：hypotheses 数量受预算限制，CLI 明确披露 truncated。
    assert.equal(s.cli.truncated, true, `${id} CLI 必须披露 truncated`);
    assert.equal(s.cli.ok, true, `${id} CLI 报告 ok`);
    assert.ok(Number.isInteger(s.cli.hypothesesCount) && s.cli.hypothesesCount >= 0 && s.cli.hypothesesCount <= 64,
      `${id} hypothesesCount 必须在有界范围内：${s.cli.hypothesesCount}`);
  }

  // 报告整体不泄漏仓库或 tmpdir 绝对路径。
  const text = JSON.stringify(report);
  assert.equal(text.includes(JSON.stringify(ROOT).slice(1, -1)), false, '不得泄漏仓库路径');
  assert.equal(/[A-Za-z]:\\\\/.test(text), false, '不得泄漏盘符绝对路径');
});

test('P54-5d: the abstention bench result cannot satisfy any formal release gate', async () => {
  const report = await quickReport();
  // 这份合成控制报告不是 holdout / 物理 / 测试 / 构建证据；即使被当成 bench-report 也不能
  // 让正式门禁 release-ready（它 kind 不是 brickkit-photo-benchmark-run，且带 synthetic）。
  const r = inspectFormalEvidence({ benchReport: report });
  assert.equal(r.gates['bench-passed'].status, 'failed');
  assert.notEqual(r.verdict, 'release-ready');
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
  // 仓库默认 formal 结论仍是 pending / exit 4。
  const d = inspectFormalEvidence();
  assert.equal(d.verdict, 'pending');
  assert.equal(d.exitCode, 4);
  // 不产生任何正式 out/ 文件。
  assert.equal(fs.existsSync(path.join(ROOT, 'out', 'phase54-global-assembly-abstention.json')), false);
});
