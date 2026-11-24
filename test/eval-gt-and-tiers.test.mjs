import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { mergeCatalogParts } from '../src/core/core.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';
import { DATASET_SCHEMA, assertOptimizerInputSplit } from '../src/core/optimize/dataset.js';
import {
  createTierTracer, classifyFailureStage, BudgetExceededError, runTierBenchmark,
} from '../tools/bench-model-tiers.mjs';

const ROOT = process.cwd();
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

function makeTruthTower() {
  return {
    format: 'brickbuild',
    version: '0.3',
    meta: { name: 'truth-tower', front: '+z' },
    parts: [
      { id: 'g1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, step: 1, status: 'confirmed', evidence: ['ph0'] },
      { id: 'g2', part: '3004', color: 4, at: [0, 3, 0], rot: 0, step: 2, status: 'confirmed', evidence: ['ph0'] },
      { id: 'g3', part: '3004', color: 14, at: [2, 3, 0], rot: 0, step: 2, status: 'confirmed', evidence: ['ph90'] },
      { id: 'g4', part: '3005', color: 1, at: [3, 6, 0], rot: 0, step: 3, status: 'confirmed', evidence: ['ph90'] },
    ],
    steps: [{ n: 1 }, { n: 2 }, { n: 3 }],
  };
}

test('W5.1: eval-gt 零件身份/全局刚体对齐防作弊/连接图F1/证据覆盖率/equiv区域等价', (t) => {
  const gt = makeTruthTower();
  const photoSet = { format: 'brickbuild-photos', version: '0.1', photos: [{ id: 'ph0' }, { id: 'ph90' }] };

  // 1) 同模型绕 Y 轴全局顺/逆时针旋转 90° + 全局平移 [10, 0, 5]（保持刚体结构不变）
  // 绕 Y yaw=+90: (x, z) -> (z, -x) 在 eval-gt 的 transformPointXZ 逆变换等价于在原模型用旋转矩阵变换后平移
  // 直接构造一个全局平移 [+5, 0, +7] 的完全同构副本（且 g2/g3 改 id）
  const shifted = {
    ...gt,
    parts: gt.parts.map((p, idx) => ({
      ...p,
      id: `p_${idx + 1}`,
      at: [p.at[0] + 5, p.at[1], p.at[2] + 7],
    })),
  };
  const rPerfect = evaluateAgainstGroundTruth(shifted, gt, CAT, { photoSet });
  assert.equal(rPerfect.ok, true);
  assert.equal(rPerfect.partIdentity.strict.f1, 1);
  assert.equal(rPerfect.partIdentity.colorAgnostic.f1, 1);
  assert.equal(rPerfect.poseAlignment.antiCheatGlobalOnly, true);
  assert.equal(rPerfect.poseAlignment.exactPoseAccuracy, 1);
  assert.equal(rPerfect.poseAlignment.meanPositionErrorStuds, 0);
  assert.equal(rPerfect.connectionGraph.rigid.f1, 1);
  assert.equal(rPerfect.evidenceCoverage.confirmedRate, 1);
  assert.equal(rPerfect.evidenceCoverage.validEvidenceRate, 1);

  // 2) 防作弊测试：同样 4 颗件把空间打散（不能用单一全局刚体变换对齐）
  const scrambled = {
    ...gt,
    parts: [
      { id: 's1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, step: 1, status: 'inferred' },
      { id: 's2', part: '3004', color: 4, at: [20, 0, 0], rot: 90, step: 2, status: 'uncertain' },
      { id: 's3', part: '3004', color: 14, at: [0, 0, 20], rot: 0, step: 2, status: 'inferred' },
      { id: 's4', part: '3005', color: 1, at: [15, 0, 15], rot: 0, step: 3, status: 'uncertain' },
    ],
  };
  const rScram = evaluateAgainstGroundTruth(scrambled, gt, CAT, { photoSet });
  // 多重集 F1 仍是 1，但统一全局刚体位姿准确率和连接图 F1 必须大幅跌落（严禁逐件各自对齐作弊）
  assert.equal(rScram.partIdentity.strict.f1, 1);
  assert.ok(rScram.poseAlignment.exactPoseAccuracy <= 0.5, `打散位姿不得靠逐件对齐刷满：${rScram.poseAlignment.exactPoseAccuracy}`);
  assert.equal(rScram.connectionGraph.rigid.f1, 0);
  assert.equal(rScram.evidenceCoverage.uncertainRate, 0.5);

  // 3) equiv 等价区域测试：仅在显式登记组内把 g2+g3(两块 1x2) 等价替换为一块 3010(1x4) 时，equivAdjusted=1，组外严格
  const equivPred = {
    ...gt,
    parts: [
      { id: 'e1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, step: 1, status: 'confirmed', evidence: ['ph0'] },
      { id: 'e2', part: '3010', color: 4, at: [0, 3, 0], rot: 0, step: 2, status: 'confirmed', evidence: ['ph0'] },
      { id: 'e4', part: '3005', color: 1, at: [3, 6, 0], rot: 0, step: 3, status: 'confirmed', evidence: ['ph90'] },
    ],
  };
  const equivSpec = {
    groups: [{ id: 'course2-bar', predIds: ['e2'], gtIds: ['g2', 'g3'] }],
  };
  const rEq = evaluateAgainstGroundTruth(equivPred, gt, CAT, { equiv: equivSpec, photoSet });
  assert.ok(rEq.partIdentity.strict.f1 < 0.9, '未豁免严格的 strict F1 应反映件号差异');
  assert.equal(rEq.partIdentity.equivAdjusted.groups[0].equivalentVolumeMatch, true);
  assert.equal(rEq.partIdentity.equivAdjusted.combined.f1, 1);

  // 4) CLI brickkit eval-gt 实测
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-eval-gt-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const predFile = path.join(tmp, 'pred.brick.json');
  const gtFile = path.join(tmp, 'gt.brick.json');
  fs.writeFileSync(predFile, JSON.stringify(shifted));
  fs.writeFileSync(gtFile, JSON.stringify(gt));
  const cliOut = JSON.parse(execFileSync(process.execPath, [
    path.join(ROOT, 'cli/brickkit.mjs'), 'eval-gt', predFile, '--gt', gtFile,
  ], { cwd: ROOT, encoding: 'utf8' }));
  assert.equal(cliOut.ok, true);
  assert.equal(cliOut.poseAlignment.exactPoseAccuracy, 1);
  assert.equal(cliOut.connectionGraph.rigid.f1, 1);
});

test('W5.2a: AC-11 dataset holdout 留出泄漏硬拦截 (dataset.js + eval-dataset CLI)', (t) => {
  const manifest = {
    schema: DATASET_SCHEMA,
    id: 'ac11-test',
    createdAt: '2026-11-18T00:00:00Z',
    objects: [
      {
        objectId: 'fam-a-dev',
        familyId: 'fam-a',
        sourceType: 'synthetic-render',
        split: 'dev',
        truth: { level: 'part-bom', source: 'fixture', modelPath: 'examples/60239.brick.json' },
        photos: [{ id: 'dev_p1', file: 'examples/a.png', role: 'appearance', kind: 'exterior', azimuth: 0, elevation: 0 }],
      },
      {
        objectId: 'fam-b-holdout',
        familyId: 'fam-b',
        sourceType: 'synthetic-render',
        split: 'holdout',
        truth: { level: 'part-bom', source: 'fixture', modelPath: 'examples/cottage.brick.json' },
        photos: [{ id: 'hold_p1', file: 'examples/b.png', role: 'appearance', kind: 'exterior', azimuth: 0, elevation: 0 }],
      },
    ],
  };

  // dev 输入放行
  const okRes = assertOptimizerInputSplit(manifest, {
    objectIds: ['fam-a-dev'],
    photoIds: ['dev_p1'],
    modelPaths: ['examples/60239.brick.json'],
  });
  assert.equal(okRes.ok, true);

  // holdout 照片 / 对象 / 真值模型路径全部拦截
  const badRes = assertOptimizerInputSplit(manifest, {
    objectIds: ['fam-b-holdout'],
    photoIds: ['hold_p1'],
    modelPaths: ['examples/cottage.brick.json'],
  });
  assert.equal(badRes.ok, false);
  const codes = new Set(badRes.violations.map((v) => v.code));
  assert.ok(codes.has('holdout-object-exposed'));
  assert.ok(codes.has('holdout-photo-exposed'));
  assert.ok(codes.has('holdout-model-exposed'));

  // CLI tools/eval-dataset.mjs --check-inputs --strict 退出码验证
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-ac11-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dsPath = path.join(tmp, 'ds.json');
  const inpPath = path.join(tmp, 'inputs.json');
  fs.writeFileSync(dsPath, JSON.stringify(manifest));
  fs.writeFileSync(inpPath, JSON.stringify({ photoIds: ['hold_p1'] }));
  let exitCode = 0;
  try {
    execFileSync(process.execPath, [
      path.join(ROOT, 'tools/eval-dataset.mjs'), dsPath, '--check-inputs', inpPath, '--strict', '--json',
    ], { cwd: ROOT, encoding: 'utf8' });
  } catch (err) {
    exitCode = err.status;
  }
  assert.equal(exitCode, 1, '传给优化器的输入含 holdout 照片时 --strict 必须以 1 拦截');
});

test('W5.2b: S15 多档位模型固定预算评测与 MCP 工具链追踪 (bench-model-tiers.mjs)', async () => {
  // 1) 预算超限硬拦截测试
  const tracer = createTierTracer({ tier: 'budget-test', maxCalls: 1, maxTimeMs: 5000 });
  await tracer.recordCall('tool_a', { step: 1 }, async () => ({ ok: true }));
  await assert.rejects(
    () => tracer.recordCall('tool_b', { step: 2 }, async () => ({ ok: true })),
    BudgetExceededError,
  );
  assert.equal(tracer.budgetExceeded, true);
  assert.equal(classifyFailureStage({ budgetExceeded: tracer.budgetExceeded }), 'budget-exceeded');

  // 2) 真实 MCP 子进程工具链固定预算执行 + pending-live-llm-api 诚实槽位
  const bench = await runTierBenchmark({
    predPath: path.join(ROOT, 'examples/60239.brick.json'),
    gtPath: path.join(ROOT, 'examples/60239.brick.json'),
    transport: 'mcp',
    maxCalls: 8,
    maxTimeMs: 30000,
  });
  assert.equal(bench.ok, true);
  const mcpTier = bench.tiers.find((x) => x.tier === 'deterministic-mcp');
  assert.ok(mcpTier);
  assert.equal(mcpTier.status, 'executed');
  assert.equal(mcpTier.failureStage, 'ok');
  assert.equal(mcpTier.usedCalls, 3);
  assert.equal(mcpTier.gtScores.strictF1, 1);
  assert.equal(mcpTier.gtScores.poseExact, 1);
  assert.equal(mcpTier.gtScores.graphF1, 1);
  // 外部 VLM 档位必须诚实标 pending，不得伪造数据
  const vlmTiers = bench.tiers.filter((x) => x.status === 'pending-live-llm-api');
  assert.equal(vlmTiers.length, 3);
});
