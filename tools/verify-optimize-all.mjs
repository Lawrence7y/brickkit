#!/usr/bin/env node
// tools/verify-optimize-all.mjs —— 一次跑完本轮 S00–S10 的**全部验收证据**。
//
// 分两组，耗时差别很大：
//   · fast（默认）：协议/策略/数据框架单测 + 证据失效 + 负例/CAS/恢复 —— 约 1 分钟，不启浏览器。
//   · full（--full）：额外跑真实渲染闭环（两轮接受的完整轨迹）与真实浏览器链路 —— 约 6–10 分钟。
//
// 用法：
//   node tools/verify-optimize-all.mjs            # fast
//   node tools/verify-optimize-all.mjs --full     # 全量证据（含真实渲染 + 浏览器）
//
// 这个脚本只**运行并汇总**既有验证器，不自己实现断言——避免出现「第二套判定口径」。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FULL = process.argv.includes('--full');
const LOG_DIR = path.join(ROOT, 'audit-run');

const steps = [
  {
    id: 'unit-protocol',
    label: 'S02 快照/策略/回执 + S06 对称 + S03 数据框架（单测）',
    cmd: [process.execPath, '--test', '--test-concurrency=1',
      'test/optimize-snapshot.test.mjs', 'test/optimize-policy.test.mjs',
      'test/optimize-dataset.test.mjs', 'test/optimize-loop.test.mjs',
      'test/revise-symmetry.test.mjs'],
    full: false,
  },
  {
    id: 'rule-evidence',
    label: 'S04/S05 逐规则证据门控（真实 render 诊断夹具：R1/R2 可执行、R4 如实不可执行）',
    cmd: [process.execPath, '--test', 'test/photo-revise-rule-evidence.test.mjs'],
    full: false,
  },
  {
    id: 'exit-codes',
    label: '真实 CLI 退出码：converged/budget=0、needs-input=3、用法错误=2',
    cmd: [process.execPath, '--test', 'test/photo-optimize-exit-codes.test.mjs'],
    full: false,
  },
  {
    id: 'noise',
    label: 'S08 重复渲染波动标定 + `runOptimize` 真的消费标定（含显式优先/宽度退回）',
    cmd: [process.execPath, '--test', 'test/optimize-noise-calibration.test.mjs', 'test/optimize-noise-wiring.test.mjs'],
    full: false,
  },
  {
    id: 'evidence',
    label: 'AC-01 证据失效（真实会话文件：模型/照片字节/机位/库存/目录/策略）',
    cmd: [process.execPath, 'tools/verify-evidence-invalidation.mjs'],
    full: false,
  },
  {
    id: 'negative',
    label: 'AC-04/06/09/10 退步淘汰 + CAS 并发 + 崩溃恢复（真实文件）',
    cmd: [process.execPath, 'tools/verify-optimize-negative.mjs'],
    full: false,
  },
  {
    id: 'http',
    label: 'AC-02/14 HTTP 任务链路（默认执行器，CPU-only 不得正式采纳）',
    cmd: [process.execPath, '--test', 'test/photo-optimize-http.test.mjs'],
    full: false,
  },
  {
    id: 'bench',
    label: '冻结基准：lantern GT4 分数不变（attribution 新增字段未改评分）',
    cmd: [process.execPath, '--test', 'test/photo-benchmark.test.mjs'],
    full: false,
  },
  {
    id: 'browser',
    label: 'AC-14 真实浏览器链路（dist/viewer.html 产物 + 面板采纳）',
    cmd: [process.execPath, 'tools/verify-optimize-ui.mjs'],
    full: true,
  },
  {
    id: 'symmetry-real',
    label: 'S06 真实链路对称补件被采纳（渲染照片 + 真实多视角比较，约 2 分钟）',
    cmd: [process.execPath, '--test', 'test/photo-optimize-symmetry-real.test.mjs'],
    full: true,
  },
];

fs.mkdirSync(LOG_DIR, { recursive: true });
const results = [];
let failed = 0;

for (const step of steps) {
  if (step.full && !FULL) {
    results.push({ id: step.id, status: 'skipped', label: step.label });
    continue;
  }
  process.stdout.write(`\n=== ${step.id} — ${step.label}\n`);
  const started = Date.now();
  const r = spawnSync(step.cmd[0], step.cmd.slice(1), {
    cwd: ROOT, encoding: 'utf8', timeout: 30 * 60 * 1000, shell: false,
  });
  const ms = Date.now() - started;
  const out = `${r.stdout || ''}${r.stderr || ''}`;
  fs.writeFileSync(path.join(LOG_DIR, `verify-${step.id}.log`), out);
  const pass = r.status === 0;
  if (!pass) failed += 1;
  const summary = (out.match(/^# (tests|pass|fail) \d+/gm) || []).join(' ');
  results.push({ id: step.id, status: pass ? 'pass' : 'fail', label: step.label, ms, summary: summary || null, log: `audit-run/verify-${step.id}.log` });
  console.log(`${pass ? 'ok  ' : 'FAIL'} ${step.id}（${Math.round(ms / 1000)}s）${summary ? ` ${summary.replace(/\n/g, ' ')}` : ''}`);
}

console.log('\n================ 汇总 ================');
for (const r of results) {
  console.log(`${r.status.padEnd(8)} ${r.id.padEnd(18)} ${r.label}`);
}
if (!FULL) console.log('\n（--full 未执行：真实渲染闭环与浏览器链路被跳过，不能声称已验证）');
console.log(failed ? `\n${failed} 项失败` : '\n全部已执行项通过');
process.exitCode = failed ? 1 : 0;
