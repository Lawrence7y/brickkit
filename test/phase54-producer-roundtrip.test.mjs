// Phase 54 P54-1: producer-to-formal-gate round-trip conformance.
//
// 目的：证明仓库里真实的证据生产者产出的 JSON 形状能被 tools/formal-release-check.mjs
// 正确识别（不是 schema-invalid），同时继续证明合成/协议夹具不能把正式门推到 release-ready。
//
// 边界（硬要求）：
//   · 只读：不写 out/、不写 ledger/plan/dataset、不创建任何「正式证据」文件；
//   · 只用仓库里已存在或被隔离临时目录产出的 producer 输出；
//   · 不读 holdout 真值、不读原图、不联网、不启动浏览器；
//   · 合成/夹具证据（synthetic / protocol-fixture）断言仍然 blocked；
//   · 仓库当前默认 formal 结论必须仍是 pending / exit 4。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { inspectFormalEvidence } from '../tools/formal-release-check.mjs';
import { checkBeta } from '../tools/check-beta.mjs';
import { selectStages } from '../bench/run-photo-benchmark.mjs';
import { hashFile } from '../bench/lib/blob-hash.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const abs = (rel) => path.join(ROOT, rel);

/** 读一个已经存在的 producer 输出（只读）；不存在就返回 null 让测试按在位分支。 */
const readIfPresent = (rel) => {
  try {
    return JSON.parse(fs.readFileSync(abs(rel), 'utf8'));
  } catch {
    return null;
  }
};

// ───────────────────────────────────────────── 1. beta 包报告：真实的 check-beta 生产者

test('P54-1a: real check-beta producer output is recognized by the beta-package gate (not schema-invalid)', async () => {
  const betaDir = abs('out/beta');
  if (!fs.existsSync(betaDir)) {
    // 生产者还没跑过构建时不能伪造一份；如实跳过并说明。
    return;
  }
  const report = await checkBeta('out/beta', { browser: false, verifySources: false });
  assert.equal(report.ok, true, JSON.stringify(report.failures).slice(0, 400));
  assert.ok(Array.isArray(report.checks) && report.checks.length > 0);
  assert.equal(typeof report.ok, 'boolean');
  assert.equal(typeof report.counts?.pass, 'number');
  assert.equal(typeof report.counts?.fail, 'number');

  const result = inspectFormalEvidence({ betaReport: report });
  assert.equal(result.gates['beta-package'].status, 'passed',
    JSON.stringify(result.gates['beta-package'].reasonCodes ?? []));
  // beta 报告不能顺带把 bench-passed 也点亮，也不能单独推出 release-ready。
  assert.equal(result.gates['bench-passed'].status, 'pending');
  assert.notEqual(result.verdict, 'release-ready');
  assert.equal(result.exitCode, 4);
});

// ───────────────────────────────────────────── 2. 构建清单 + 目录报告：真实产物

test('P54-1b: real build manifest and catalog verification feed build-and-catalog without schema mismatch', () => {
  const manifest = readIfPresent('out/beta/.beta-build.json');
  const catalog = readIfPresent('catalog/ldraw/verification.json');
  if (!manifest || !catalog) return; // 产物不在位则不伪造

  const result = inspectFormalEvidence({ buildManifest: manifest, catalogReport: catalog });
  const gate = result.gates['build-and-catalog'];
  assert.equal(gate.status, 'passed', JSON.stringify(gate.reasonCodes ?? []));
  // 构建/目录通过也不能让其它门变绿。
  assert.equal(result.gates['blind-test-passed'].status, 'pending');
  assert.equal(result.gates['physical-reassembly-passed'].status, 'pending');
  assert.notEqual(result.verdict, 'release-ready');
});

// ───────────────────────────────────────────── 3. bench 生产者：完整 run 的 only:['all'] 是完整语义

test('P54-1c: bench producer full-run sentinel only:[all] is accepted; real subset runs stay blocked', () => {
  // 连生产者的 selectStages 语义一起钉死：'all' 与缺省完全等价（同为 9 个测量阶段）。
  assert.equal(selectStages(['all'], false).length, selectStages([], false).length);

  // 找一份真实存在的「完整 run + bench-passed」summary.json（不造新的）。
  const benchRunsDir = abs('out/bench-runs');
  let full = null;
  if (fs.existsSync(benchRunsDir)) {
    for (const runId of fs.readdirSync(benchRunsDir).sort()) {
      const summary = readIfPresent(path.join('out/bench-runs', runId, 'summary.json'));
      if (!summary || summary.kind !== 'brickkit-photo-benchmark-run') continue;
      if (summary.verdict?.code !== 'bench-passed') continue;
      if (summary.requested?.fast !== false || summary.requested?.record !== false) continue;
      if (Array.isArray(summary.requested?.only) && summary.requested.only[0] === 'all') {
        full = summary;
        break;
      }
    }
  }
  if (!full) return; // 没有完整 run 时跳过（不造一份假的）

  // P54-10：bench 报告的 manifest.blob 会与仓库内 manifest 文件实时重算比对。
  // 老的完整 run 若在 manifest 被 re-freeze 之后才被复核，就是过期证据 → 必须以
  // bench-manifest-blob-drift 失败关闭；只有 manifest 仍未漂移的完整 run 才能通过。
  const liveBlob = hashFile(ROOT, full.manifest.path).blob;
  const accepted = inspectFormalEvidence({ benchReport: full });
  if (full.manifest?.blob === liveBlob) {
    assert.equal(accepted.gates['bench-passed'].status, 'passed',
      JSON.stringify(accepted.gates['bench-passed'].reasonCodes ?? []));
    // 即使 bench 通过，缺 holdout/physical 时整体仍是 pending exit 4。
    assert.equal(accepted.verdict, 'pending');
    assert.equal(accepted.exitCode, 4);
  } else {
    assert.equal(accepted.gates['bench-passed'].status, 'failed');
    assert.ok(accepted.gates['bench-passed'].reasonCodes?.includes('bench-manifest-blob-drift'),
      JSON.stringify(accepted.gates['bench-passed'].reasonCodes ?? []));
  }

  // 子集 run（only:['hash']）即使 verdict 通过，也必须继续 blocked，绝不能被 'all' 的修复顺带放行。
  const subsetBench = {
    kind: 'brickkit-photo-benchmark-run', schemaVersion: '1.0', runId: 'cottage.v1-20261208T113723Z',
    manifest: { path: 'bench/manifests/cottage.v1.json', blob: 'a'.repeat(40), id: 'cottage.v1', expectationDigest: 'b'.repeat(40) },
    runtime: { node: '22.22.2', platform: 'win32 x64', startedAt: '2026-12-08T11:37:23.924Z', finishedAt: '2026-12-08T11:37:24.259Z' },
    requested: { only: ['hash'], fast: false, record: false },
    stages: [{ name: 'hash', status: 'passed' }],
    verdict: { ok: true, exitCode: 0, code: 'bench-passed', failures: [] },
  };
  const blocked = inspectFormalEvidence({ benchReport: subsetBench });
  assert.equal(blocked.gates['bench-passed'].status, 'failed');
  assert.ok(blocked.gates['bench-passed'].reasonCodes?.includes('bench-only-subset'));
});

// ───────────────────────────────────────────── 4. 合成/协议夹具永远不能当正式证据

test('P54-1d: synthetic and protocol-fixture producer output can never make the gate release-ready', () => {
  const syntheticBench = {
    kind: 'brickkit-photo-benchmark-run', schemaVersion: '1.0', runId: 'synthetic-fixture-run',
    synthetic: true, evidenceClass: 'protocol-fixture', realEvidence: false,
    manifest: { path: 'bench/manifests/cottage.v1.json', blob: 'a'.repeat(40), id: 'cottage.v1', expectationDigest: 'b'.repeat(40) },
    runtime: { startedAt: '2026-12-08T11:37:23.924Z', finishedAt: '2026-12-08T11:37:24.259Z' },
    requested: { only: ['all'], fast: false, record: false },
    stages: [{ name: 'hash', status: 'passed' }],
    verdict: { ok: true, exitCode: 0, code: 'bench-passed', failures: [] },
  };
  const r = inspectFormalEvidence({
    benchReport: syntheticBench,
    betaReport: { ok: true, counts: { pass: 5, fail: 0, skip: 0 }, checks: [{ id: 'x', status: 'pass' }], failures: [], synthetic: true },
    testsReport: { ok: true, counts: { pass: 5, fail: 0 }, synthetic: true },
  });
  assert.equal(r.gates['bench-passed'].status, 'failed');
  assert.equal(r.gates['beta-package'].status, 'failed');
  assert.equal(r.gates.tests.status, 'failed');
  assert.notEqual(r.verdict, 'release-ready');
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});

// ───────────────────────────────────────────── 5. 仓库当前默认状态不能被上面的修复改变

test('P54-1e: repository default formal result stays pending with exit 4', () => {
  const r = inspectFormalEvidence();
  assert.equal(r.verdict, 'pending');
  assert.equal(r.exitCode, 4);
  assert.equal(r.identityAccepted, false);
  assert.equal(r.applied, 0);
});

// ───────────────────────────────────────────── 6. tests 摘要：仓库没有专门的 producer，钉住文档化形状

test('P54-1f: tests gate requires the producer format; legacy/synthetic/failed summaries fail closed', () => {
  // P54-3 起：只有 tools/test-evidence.mjs 的 brickkit-test-evidence/1 形状能过 tests 门。
  const producerShaped = inspectFormalEvidence({
    testsReport: {
      format: 'brickkit-test-evidence/1', command: 'node --test --test-concurrency=2',
      exitCode: 0, ok: true, counts: { pass: 12, fail: 0, skip: 1 }, error: null,
    },
  });
  assert.equal(producerShaped.gates.tests.status, 'passed');

  // 旧文档化形状（P54-1 时代）没有真实运行背书：改为 fail closed（不再是 passed）。
  const shapeA = inspectFormalEvidence({ testsReport: { ok: true, counts: { pass: 12, fail: 0, skip: 1 } } });
  assert.equal(shapeA.gates.tests.status, 'failed');
  assert.ok(shapeA.gates.tests.reasonCodes.includes('tests-report-legacy-shape'));
  const shapeB = inspectFormalEvidence({ testsReport: { ok: true, passed: 12, failed: 0 } });
  assert.equal(shapeB.gates.tests.status, 'failed');
  assert.ok(shapeB.gates.tests.reasonCodes.includes('tests-report-legacy-shape'));

  // 失败/synthetic 摘要必须 fail closed，不得放行。
  const failed = inspectFormalEvidence({
    testsReport: {
      format: 'brickkit-test-evidence/1', command: 'node --test',
      exitCode: 1, ok: false, counts: { pass: 12, fail: 1 }, error: { code: 'tests-failed' },
    },
  });
  assert.equal(failed.gates.tests.status, 'failed');
  const synthetic = inspectFormalEvidence({
    testsReport: {
      format: 'brickkit-test-evidence/1', command: 'node --test',
      exitCode: 0, ok: true, counts: { pass: 12, fail: 0 }, error: null, synthetic: true,
    },
  });
  assert.equal(synthetic.gates.tests.status, 'failed');
  // 缺摘要时保持 pending，而不是 failed 或 passed。
  assert.equal(inspectFormalEvidence().gates.tests.status, 'pending');
});
