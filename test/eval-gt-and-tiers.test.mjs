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
  FAILURE_STAGES, runPlaybookSuiteBenchmark, isSelfCompare, PLAYBOOK_SUITE_SAMPLES, summarizePartF1,
} from '../tools/bench-model-tiers.mjs';
import { runHoldout } from '../tools/eval-holdout.mjs';
import { evaluatePartF1Gate, pickCeilingEntry } from '../tools/part-f1-gate.mjs';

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

// ---------------------------------------------------------------- P3：holdout 输入侧拦截

test('P3 档位评测带 --dataset 时，holdout 输入必须在 MCP 前被拒', async () => {
  // 失败分类表必须包含 holdout-exposed：它既不是 tool-error，也不是 budget-exceeded，
  // 否则会被读成「工具链偶发失败，重跑可能就好了」。
  assert.ok(FAILURE_STAGES.includes('holdout-exposed'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-tier-holdout-'));
  try {
    const dsPath = path.join(dir, 'dataset.json');
    fs.writeFileSync(dsPath, JSON.stringify({
      schema: DATASET_SCHEMA, id: 'holdout-test', createdAt: '2026-12-03',
      objects: [{
        objectId: 'hold-cottage', familyId: 'cottage-holdout', sourceType: 'real-photo',
        capturedAt: '2026-12-03', split: 'holdout',
        photos: [{
          id: 'p1', file: 'photos/p1.png', kind: 'exterior', azimuth: 0, elevation: 0,
          roll: 0, poseSource: 'measured', sha256: 'a'.repeat(64), maskReviewed: true, role: 'appearance',
        }],
        // 真值模型就是套组里会打开的 cottage 模型：这一条必须被拦
        truth: { level: 'part-bom', source: 'test', modelPath: 'examples/cottage.brick.json' },
      }],
    }));
    const bench = await runPlaybookSuiteBenchmark({ datasetPath: dsPath });
    assert.equal(bench.ok, false);
    assert.equal(bench.failureStage, 'holdout-exposed');
    assert.equal(bench.tiers.length, 0, '被拒时不得产生任何档位数据（跑了就等于泄漏了一次）');
    assert.ok(bench.violations.some((v) => v.code === 'holdout-model-exposed' && v.target === 'examples/cottage.brick.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3 档位评测的 --dataset 只含 dev 时照常放行（拦截不能误伤正常基准）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-tier-dev-'));
  try {
    const dsPath = path.join(dir, 'dataset.json');
    fs.writeFileSync(dsPath, JSON.stringify({
      schema: DATASET_SCHEMA, id: 'dev-test', createdAt: '2026-12-03',
      objects: [{
        objectId: 'cottage-dev', familyId: 'cottage', sourceType: 'synthetic-render',
        capturedAt: '2026-12-03', split: 'dev',
        photos: [{
          id: 'p1', file: 'photos/p1.png', kind: 'exterior', azimuth: 0, elevation: 0,
          roll: 0, poseSource: 'measured', sha256: 'b'.repeat(64), maskReviewed: true, role: 'appearance',
        }],
        truth: { level: 'part-bom', source: 'test', modelPath: 'examples/cottage.brick.json' },
      }],
    }));
    // 走到真正的评测：只要能进 MCP，说明 guard 放行了。这里不关心分数，只关心没被拦。
    const bench = await runPlaybookSuiteBenchmark({ datasetPath: dsPath, maxCallsPerSample: 4, maxTimeMs: 60000 });
    assert.notEqual(bench.failureStage, 'holdout-exposed');
    assert.ok(Array.isArray(bench.samples) && bench.samples.length > 0, '放行后必须真的跑了样本');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('P3 eval-holdout 的 pending 路径不会因为「跑过一次」就变成通过', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-evalholdout-pending-'));
  try {
    const dsPath = path.join(dir, 'ds.json');
    const planPath = path.join(dir, 'plan.json');
    const ledgerPath = path.join(dir, 'ledger.jsonl');
    const reportPath = path.join(dir, 'report.json');
    fs.writeFileSync(dsPath, JSON.stringify({
      schema: DATASET_SCHEMA, id: 'dev-only', createdAt: '2026-12-03',
      objects: [{
        objectId: 'o-dev', familyId: 'fam-dev', sourceType: 'real-photo', capturedAt: '2026-12-03', split: 'dev',
        photos: [{
          id: 'p1', file: 'photos/p1.png', kind: 'exterior', azimuth: 0, elevation: 0,
          roll: 0, poseSource: 'measured', sha256: 'c'.repeat(64), maskReviewed: true, role: 'appearance',
        }],
        truth: { level: 'appearance-only', source: 'visual-only' },
      }],
    }));
    fs.writeFileSync(planPath, JSON.stringify({ schema: 'brickkit-holdout-plan/1', id: 'p', status: 'declared', families: [] }));

    const first = await runHoldout({ datasetPath: dsPath, planPath, ledgerPath, reportPath, runId: 'r1', predPath: dsPath });
    // 报告契约拒绝覆盖已有文件：第二次待采集调用用另一份新报告。
    const second = await runHoldout({ datasetPath: dsPath, planPath, ledgerPath, reportPath: path.join(dir, 'report-2.json'), runId: 'r1', predPath: dsPath });
    assert.equal(first.exitCode, 4);
    assert.equal(second.exitCode, 4);
    assert.equal(first.report.verdict, 'holdout-not-collected');
    assert.equal(second.report.verdict, 'holdout-not-collected');
    assert.equal(fs.existsSync(ledgerPath), false, 'pending 路径永远不写 ledger，重复跑也不会被记成一次评估');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});


// ---------------------------------------------------------------- B2.2：partOnly 别名

test('W5.1b: partIdentity 同时给出 colorAgnostic 与 partOnly 别名（同一份数字）', () => {
  const gt = makeTruthTower();
  const r = evaluateAgainstGroundTruth(gt, gt, CAT, {});
  assert.equal(r.partIdentity.partOnly.f1, r.partIdentity.colorAgnostic.f1);
  assert.equal(r.partIdentity.partOnly.precision, r.partIdentity.colorAgnostic.precision);
  assert.equal(r.partIdentity.partOnly.recall, r.partIdentity.colorAgnostic.recall);
  assert.equal(r.partIdentity.partOnly.tp, r.partIdentity.colorAgnostic.tp);
  // 别名必须是同一对象引用：分别重算两遍必然漂移
  assert.equal(r.partIdentity.partOnly, r.partIdentity.colorAgnostic);
});

test('W5.1b: 零件对、颜色全错时 partOnly = 1 而 strict < 1（别名不能"顺手"把颜色也放宽）', () => {
  const gt = makeTruthTower();
  const recolored = {
    ...gt,
    parts: gt.parts.map((p) => ({ ...p, color: p.color === 1 ? 2 : 1 })),
  };
  const r = evaluateAgainstGroundTruth(recolored, gt, CAT, {});
  assert.equal(r.partIdentity.partOnly.f1, 1);
  assert.equal(r.partIdentity.colorAgnostic.f1, 1);
  assert.equal(r.partIdentity.strict.f1, 0);
});

// ---------------------------------------------------------------- B2.3：套组自比缺陷

test('P4: 套组规格表不得含自比（每条有 gt 的样本必须 pred ≠ gt，且没有 gt 的必须给 pendingReason）', () => {
  for (const spec of PLAYBOOK_SUITE_SAMPLES) {
    if (spec.gtPath) {
      assert.notEqual(spec.predPath, spec.gtPath, `${spec.id} 的 pred 与 gt 是同一路径（自比，F1 恒为 1）`);
      assert.ok(fs.existsSync(path.join(ROOT, spec.predPath)), `${spec.id} 的 pred ${spec.predPath} 不存在`);
      assert.ok(fs.existsSync(path.join(ROOT, spec.gtPath)), `${spec.id} 的 gt ${spec.gtPath} 不存在`);
      // 内容也不能相同：mecha 那对就是两份不同路径、parts 逐字相同的文件
      assert.equal(
        isSelfCompare(readJSON(spec.predPath), readJSON(spec.gtPath), spec.predPath, spec.gtPath),
        false,
        `${spec.id} 的 pred 与 gt 内容逐字相同（自比）`,
      );
    } else {
      assert.ok(typeof spec.pendingReason === 'string' && spec.pendingReason.length > 0,
        `${spec.id} 没有真值时必须写明 pendingReason，不许静默留一条 F1 恒为 1 的假绿样本`);
    }
  }
});

test('P4: isSelfCompare 认得出「同路径」「不同路径但 parts 逐字相同」两种自比', () => {
  const a = readJSON('examples/mecha.brick.json');
  const b = readJSON('examples/mecha.reconstructed.brick.json');
  assert.equal(isSelfCompare(a, b), true, 'mecha 那对内容相同，必须判为自比');
  assert.equal(isSelfCompare(a, a), true);
  assert.equal(isSelfCompare(a, readJSON('examples/cottage.brick.json')), false);
  // 坐标挪 1 格就不再是自比（签名含 at）
  const moved = { ...a, parts: a.parts.map((p) => ({ ...p, at: [p.at[0] + 1, p.at[1], p.at[2]] })) };
  assert.equal(isSelfCompare(a, moved), false);
});

test('P4: lantern 的真值改为 v10（v9 已被推翻），且 reconstruction 与 v10 内容是同一份', () => {
  const spec = PLAYBOOK_SUITE_SAMPLES.find((s) => s.id === 'lantern');
  assert.ok(spec, 'lantern 样本必须存在');
  assert.equal(spec.gtPath, 'examples/lantern.reconstructed.v10.brick.json');
  assert.notEqual(spec.gtPath, 'examples/lantern.reconstructed.v9.brick.json', 'v9 已被 v10 推翻，不得再当真值');
  // reconstructed（非 v10 后缀的那份）与 v10 逐字相同 → 拿它当 pred 仍是自比，所以选了 symmetric 那份
  assert.equal(
    isSelfCompare(readJSON('examples/lantern.reconstructed.brick.json'), readJSON('examples/lantern.reconstructed.v10.brick.json')),
    true,
    'lantern.reconstructed.brick.json 与 v10 内容相同，不能当 pred',
  );
  assert.equal(
    isSelfCompare(readJSON(spec.predPath), readJSON(spec.gtPath), spec.predPath, spec.gtPath),
    false,
    'lantern 的 pred( symmetric ) 与 gt( v10 ) 必须是真正不同的两份',
  );
});

test('P4: 套组必须回包 part-only F1 与连接 F1，且门禁结论与数字一致', async () => {
  const bench = await runPlaybookSuiteBenchmark({ maxCallsPerSample: 6, maxTimeMs: 60000 });
  assert.ok(Number.isFinite(bench.meanPartOnlyF1), 'meanPartOnlyF1 必须是有限数');
  assert.ok(Number.isFinite(bench.meanGraphF1), 'meanGraphF1 必须是有限数');
  assert.ok(Array.isArray(bench.evaluatedSamples) && Array.isArray(bench.pendingSamples));
  assert.equal(bench.evaluatedSamples.length + bench.pendingSamples.length, bench.samples.length,
    '每个样本要么被评过、要么明确 pending，不许两边都不算');
  assert.deepEqual(bench.selfCompareSamples, [], '套组里不得出现自比样本');

  for (const s of bench.samples || []) {
    if (s.pendingTruthModel) {
      assert.equal(s.gt.partOnlyF1, null, `${s.id}: pending 样本的分数必须是 null，不得写 0 或 1`);
      assert.equal(s.gt.graphF1, null, `${s.id}: pending 样本的连接 F1 必须是 null`);
      assert.equal(s.failureStage, 'pending-truth-model', `${s.id}: pending 样本必须标 pending-truth-model`);
      assert.equal(s.partF1Gate, undefined, `${s.id}: pending 样本不得给出门禁结论（没数就没有结论）`);
      continue;
    }
    assert.ok(Number.isFinite(s.gt.partOnlyF1), `${s.id}: 评过的样本必须回包 partOnlyF1`);
    assert.ok(Number.isFinite(s.gt.graphF1), `${s.id}: 评过的样本必须回包 graphF1`);
    // 既有阈值口径不动：strictF1 < 0.8 → part-id-error
    if (s.gt.strictF1 < 0.8) assert.equal(s.failureStage, 'part-id-error', `${s.id}: failureStage 与 strictF1 不自洽`);
    if (s.partF1Gate) {
      assert.equal(typeof s.partF1Gate.ok, 'boolean');
      if (!s.partF1Gate.ok) assert.ok(s.partF1Gate.code, `${s.id}: 门禁不通过必须给 code`);
    }
  }

  // 门禁汇总必须带上"评过几条"：ok:true 而 evaluated 只占少数不等于套组全绿
  assert.equal(bench.partF1Gate.evaluated, bench.evaluatedSamples.length);
  assert.deepEqual(bench.partF1Gate.notEvaluated, bench.pendingSamples);

  // `--pred-dir` 是新增的可选模式：不传时既有回包口径必须竞字段不变（新增字段只能在 predDir 模式下出现）
  assert.equal(Object.prototype.hasOwnProperty.call(bench, 'predDir'), false, '默认模式不得输出 predDir');
  assert.equal(Object.prototype.hasOwnProperty.call(bench, 'partF1Summary'), false, '默认模式不得输出 partF1Summary；逐模型门禁汇总只在 --pred-dir 模式下出现');
  for (const s of bench.samples) {
    assert.equal(Object.prototype.hasOwnProperty.call(s, 'predSource'), false, `${s.id}: 默认模式不得输出 predSource`);
    assert.equal(Object.prototype.hasOwnProperty.call(s.gt, 'partColorF1'), false, `${s.id}: 默认模式不得输出 gt.partColorF1`);
    assert.equal(Object.prototype.hasOwnProperty.call(s.gt, 'connF1'), false, `${s.id}: 默认模式不得输出 gt.connF1`);
  }
});

test('P4: 套组汇总的均值只在「真的评过」的样本上取（pending 不得稀释成 0）', async () => {
  const bench = await runPlaybookSuiteBenchmark({ maxCallsPerSample: 6, maxTimeMs: 60000 });
  const evaluated = bench.samples.filter((s) => !s.pendingTruthModel);
  assert.ok(evaluated.length > 0, '至少要有 1 条真评样本，否则这条断言没有意义');
  const manualMean = +(evaluated.reduce((s, x) => s + x.gt.partOnlyF1, 0) / evaluated.length).toFixed(4);
  assert.equal(bench.meanPartOnlyF1, manualMean, 'pending 样本不得进分母（否则均值被稀释成"看起来跑崩了"）');
  assert.equal(bench.evaluatedCount, evaluated.length);
  assert.equal(bench.sampleCount, bench.samples.length);
});

// ---------------------------------------------------------------- B2.4：eval-dataset --part-f1

test('P4: eval-dataset --part-f1 能对一份 eval-gt 报告给出 ok/code（人类可读 + JSON）', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-partf1-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const reportPath = path.join(tmp, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify({
    truthPath: 'examples/lantern.reconstructed.v10.brick.json',
    partIdentity: { strict: { f1: 0.02 }, colorAgnostic: { f1: 0.05 }, partOnly: { f1: 0.05 } },
    connectionGraph: { overall: { f1: 0.001 } },
  }));

  const out = JSON.parse(execFileSync(process.execPath, [
    path.join(ROOT, 'tools/eval-dataset.mjs'), 'bench/fixtures/dataset.dev.v1.json',
    '--part-f1', reportPath, '--json',
  ], { cwd: ROOT, encoding: 'utf8' }));
  assert.ok(out.partF1, 'payload 必须带 partF1');
  assert.equal(out.partF1.ok, false);
  assert.equal(out.partF1.code, 'part-only-low', '低分报告必须被判 part-only-low');
  assert.equal(out.partF1.ceilingMatched, true, 'truthPath 能匹配到夹具条目');
  assert.ok(out.partF1.required.partOnlyMin > 0.3, 'lantern 上界 0.977 × 0.40 应当高于下限');

  // --strict 下不通过必须 exit 1
  let exitCode = 0;
  try {
    execFileSync(process.execPath, [
      path.join(ROOT, 'tools/eval-dataset.mjs'), 'bench/fixtures/dataset.dev.v1.json',
      '--part-f1', reportPath, '--json', '--strict',
    ], { cwd: ROOT, encoding: 'utf8' });
  } catch (err) {
    exitCode = err.status;
  }
  assert.equal(exitCode, 1, '--strict 且 Part 门禁不通过 → exit 1');
});

test('P4: eval-dataset --part-f1 缺上界 → ceiling-missing 且 --strict exit 1（不得"跳过"）', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-partf1-missing-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const reportPath = path.join(tmp, 'report.json');
  // 满分报告 + 匹配不到的上界 → 仍然必须不通过
  fs.writeFileSync(reportPath, JSON.stringify({
    truthPath: 'examples/no-such-truth.brick.json',
    partIdentity: { strict: { f1: 1 }, colorAgnostic: { f1: 1 }, partOnly: { f1: 1 } },
    connectionGraph: { overall: { f1: 1 } },
  }));

  let exitCode = 0;
  let out = null;
  try {
    const raw = execFileSync(process.execPath, [
      path.join(ROOT, 'tools/eval-dataset.mjs'), 'bench/fixtures/dataset.dev.v1.json',
      '--part-f1', reportPath, '--json', '--strict',
    ], { cwd: ROOT, encoding: 'utf8' });
    out = JSON.parse(raw);
  } catch (err) {
    exitCode = err.status;
    out = JSON.parse(err.stdout || '{}');
  }
  assert.equal(out.partF1?.ok, false, '满分报告缺上界也不得判通过');
  assert.equal(out.partF1?.code, 'ceiling-missing');
  assert.equal(exitCode, 1);
});

test('P4: eval-dataset --part-f1 的 --floors 能覆盖默认下限，非法值 exit 2', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-partf1-floors-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const reportPath = path.join(tmp, 'report.json');
  fs.writeFileSync(reportPath, JSON.stringify({
    truthPath: 'examples/lantern.reconstructed.v10.brick.json',
    partIdentity: { strict: { f1: 0.5 }, colorAgnostic: { f1: 0.6 }, partOnly: { f1: 0.6 } },
    connectionGraph: { overall: { f1: 0.3 } },
  }));

  const ok = JSON.parse(execFileSync(process.execPath, [
    path.join(ROOT, 'tools/eval-dataset.mjs'), 'bench/fixtures/dataset.dev.v1.json',
    '--part-f1', reportPath, '--json',
  ], { cwd: ROOT, encoding: 'utf8' }));
  assert.equal(ok.partF1.ok, true, '0.6 / 0.5 / 0.3 应当越过默认门槛');

  const raised = JSON.parse(execFileSync(process.execPath, [
    path.join(ROOT, 'tools/eval-dataset.mjs'), 'bench/fixtures/dataset.dev.v1.json',
    '--part-f1', reportPath, '--floors', '0.9,0.9,0.9', '--json',
  ], { cwd: ROOT, encoding: 'utf8' }));
  assert.equal(raised.partF1.ok, false);
  assert.equal(raised.partF1.required.partOnlyMin, 0.9, '--floors 必须抬高门槛');
  assert.equal(raised.partF1.code, 'part-only-low');

  let exitCode = 0;
  try {
    execFileSync(process.execPath, [
      path.join(ROOT, 'tools/eval-dataset.mjs'), 'bench/fixtures/dataset.dev.v1.json',
      '--part-f1', reportPath, '--floors', '0.9,0.9', '--json',
    ], { cwd: ROOT, encoding: 'utf8' });
  } catch (err) {
    exitCode = err.status;
  }
  assert.equal(exitCode, 2, '--floors 不是三个数 → 用法错误 exit 2');
});

// ---------------------------------------------------------------- B2.2：eval-gt --ceilings

test('P4: eval-gt --ceilings 回包 partF1Gate，不通过时 exit 1；不给 --ceilings 时回包逐字段不变', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-evalgt-ceilings-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const predPath = path.join(tmp, 'pred.json');
  fs.writeFileSync(predPath, JSON.stringify(makeTruthTower()));

  // 不给 --ceilings：没有 partF1Gate（既有回包只多了 `truthPath` 这一个"这是谁的真值"标注）
  const plain = JSON.parse(execFileSync(process.execPath, [
    path.join(ROOT, 'tools/eval-gt.mjs'), predPath, '--gt', 'examples/lantern.reconstructed.v10.brick.json',
  ], { cwd: ROOT, encoding: 'utf8' }));
  assert.equal(plain.partF1Gate, undefined);
  assert.equal(plain.truthPath, 'examples/lantern.reconstructed.v10.brick.json');
  assert.ok(plain.partIdentity.partOnly, 'partOnly 别名在任何调用路径下都要有');

  // 给了 --ceilings 但对不上真值 → ceiling-missing + exit 1（满分也不放行）
  let exitCode = 0;
  let gated = null;
  try {
    const raw = execFileSync(process.execPath, [
      path.join(ROOT, 'tools/eval-gt.mjs'), predPath, '--gt', 'examples/lantern.reconstructed.v10.brick.json',
      '--ceilings', path.join(ROOT, 'bench/fixtures/part-f1-ceilings.v1.json'),
    ], { cwd: ROOT, encoding: 'utf8' });
    gated = JSON.parse(raw);
  } catch (err) {
    exitCode = err.status;
    gated = JSON.parse(err.stdout || '{}');
  }
  assert.equal(gated.truthPath, 'examples/lantern.reconstructed.v10.brick.json');
  assert.equal(gated.ceilingsSource.matched, true);
  assert.equal(gated.partF1Gate.ok, false, '四件塔 vs 88 件灯笼，绝不可能过门禁');
  assert.equal(exitCode, 1);
});

test('P4: 真实上界条目必须能被 pickCeilingEntry 从真值路径反查到（三模型齐全）', () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/fixtures/part-f1-ceilings.v1.json'), 'utf8'));
  const cases = [
    ['examples/lantern.reconstructed.v10.brick.json', 'B1a'],
    ['examples/cottage.brick.json', 'B1b'],
    ['examples/mecha.brick.json', 'B2'],
  ];
  for (const [truth, tier] of cases) {
    const entry = pickCeilingEntry(fixture, { truthPath: truth });
    assert.ok(entry, `${truth} 必须在夹具里有上界条目`);
    assert.equal(entry.tier, tier);
    // 拿真实的 "零件全错" 报告跑门禁，必须诚实报不通过
    const v = evaluatePartF1Gate({
      gtReport: {
        partIdentity: { strict: { f1: 0.0 }, colorAgnostic: { f1: 0.13 }, partOnly: { f1: 0.13 } },
        connectionGraph: { overall: { f1: 0.0 } },
      },
      ceilings: entry,
    });
    assert.equal(v.ok, false);
    assert.ok(['part-only-low', 'part-color-low', 'conn-low'].includes(v.code));
  }
});

// ---------------------------------------------------------------- B2.2b：--pred-dir 独立产物逐件评测

test('P4b: --pred-dir 独立产物加载 / .brick.json 约定 / 自比拒绝 / 缺失保持 pending / 门禁透传', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-preddir-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 1) 真·独立产物：lantern 的 pa 产物（与 v10 真值不是同一份文件）→ 必须走真评测
  fs.copyFileSync(
    path.join(ROOT, 'examples/lantern.reconstructed.symmetric.brick.json'),
    path.join(dir, 'lantern.pa.brick.json'),
  );
  // 2) `<id>.brick.json` 约定的回落 + 自比拒绝：把 cottage 的参考模型原样复制成「重建产物」。
  //    文件名命中不算独立产物——内容与真值 parts 逐字相同，必须被 isSelfCompare 拦下。
  fs.copyFileSync(path.join(ROOT, 'examples/cottage.brick.json'), path.join(dir, 'cottage.brick.json'));
  // 3) 60239 / mecha 在目录里没有产物 → 必须继续诚实标 pending-truth-model

  const ceilingsPath = path.join(ROOT, 'bench/fixtures/part-f1-ceilings.v1.json');
  const bench = await runPlaybookSuiteBenchmark({
    predDir: dir, ceilingsPath, maxCallsPerSample: 6, maxTimeMs: 60000,
  });

  // 报告级证据块：目录 + 哪几条真从目录里拿到了产物
  assert.equal(typeof bench.predDir, 'string');
  assert.ok(bench.predDir.split('/').pop() === path.basename(dir), `predDir 应指回传入目录：${bench.predDir}`);
  assert.deepEqual([...bench.predDirSamples].sort(), ['cottage', 'lantern']);

  // ── 独立产物：真评 + 三个 KPI + 门禁透传
  const lantern = bench.samples.find((s) => s.id === 'lantern');
  assert.equal(lantern.predSource, 'pred-dir');
  assert.equal(lantern.predFile, 'lantern.pa.brick.json', '.pa.brick.json 优先于 .brick.json');
  assert.ok(lantern.pred.endsWith('lantern.pa.brick.json'), `pred 必须指向目录里的产物：${lantern.pred}`);
  assert.equal(lantern.gt.gtPath, 'examples/lantern.reconstructed.v10.brick.json', '独立产物 + truthPath 才算非自比评测');
  assert.equal(lantern.pendingTruthModel, false);
  assert.equal(lantern.selfCompare, undefined);
  assert.notEqual(lantern.failureStage, 'pending-truth-model');
  for (const key of ['partOnlyF1', 'partColorF1', 'connF1']) {
    assert.ok(Number.isFinite(lantern.gt[key]), `lantern 的 gt.${key} 必须是真评出来的数`);
  }
  // 两个新别名与既有字段同源同值：分别重算两遍必然漂移
  assert.equal(lantern.gt.partColorF1, lantern.gt.strictF1);
  assert.equal(lantern.gt.connF1, lantern.gt.graphF1);
  // 既有阈值口径一行未改：strictF1 < 0.8 → part-id-error
  if (lantern.gt.strictF1 < 0.8) assert.equal(lantern.failureStage, 'part-id-error');

  // ── 门禁透传：lantern 的上界条目被 pickCeilingEntry 按真值路径命中，门槛按 max(floor, ratio×ceiling) 算
  const entry = readJSON('bench/fixtures/part-f1-ceilings.v1.json').models.lantern;
  const round4 = (v) => Math.round(v * 10000) / 10000;
  assert.ok(lantern.partF1Gate, '有 ceilings 时评过的样本必须透出 partF1Gate');
  assert.equal(lantern.partF1Gate.observed.partOnlyF1, lantern.gt.partOnlyF1, '门禁看的必须是与回包同一份数字');
  assert.equal(lantern.partF1Gate.required.partOnlyMin, round4(Math.max(0.3, 0.4 * entry.partOnlyMax)));
  assert.equal(lantern.partF1Gate.required.partColorMin, round4(Math.max(0.2, 0.22 * entry.partColorMax)));
  assert.equal(lantern.partF1Gate.ok, lantern.gt.partOnlyF1 >= lantern.partF1Gate.required.partOnlyMin
    && lantern.gt.partColorF1 >= lantern.partF1Gate.required.partColorMin
    && lantern.gt.connF1 >= lantern.partF1Gate.required.connMin);

  // ── 自比拒绝：文件存在且文件名命中，但内容就是真值 → 不给分、不给门禁结论
  const cottage = bench.samples.find((s) => s.id === 'cottage');
  assert.equal(cottage.selfCompare, true, '把真值复制进 --pred-dir 必须判自比');
  assert.equal(cottage.predSource, 'pred-dir');
  assert.equal(cottage.pendingTruthModel, true);
  assert.equal(cottage.failureStage, 'pending-truth-model');
  assert.equal(cottage.gt.partOnlyF1, null, '自比样本不得有分（哪怕 F1 恒为 1）');
  assert.equal(cottage.gt.partColorF1, null);
  assert.equal(cottage.gt.connF1, null);
  assert.equal(cottage.partF1Gate, undefined, '没数就没有门禁结论');

  // ── 缺失产物：文件不存在 → 退回规格表自带 pred，继续 pending，不退化成"跑过了"
  for (const id of ['60239', 'mecha']) {
    const s = bench.samples.find((x) => x.id === id);
    assert.equal(s.predSource, 'suite-default', `${id}: 目录里没有产物时必须退回规格表自带 pred`);
    assert.equal(s.pendingTruthModel, true);
    assert.equal(s.failureStage, 'pending-truth-model');
    assert.equal(s.gt.partOnlyF1, null);
    assert.equal(s.gt.partColorF1, null);
    assert.equal(s.gt.connF1, null);
    assert.equal(s.partF1Gate, undefined);
    assert.ok(typeof s.pendingReason === 'string' && s.pendingReason.length > 0, `${id}: 保持 pending 必须写理由`);
  }
  assert.deepEqual([...bench.evaluatedSamples].sort(), ['lantern']);
  assert.deepEqual([...bench.selfCompareSamples].sort(), ['cottage']);
  assert.equal(bench.ok, false, '样本里出现自比时报告不得自称 ok（自比是假绿，不是通过情况之一）');

  // ── partF1Gate 的 fail-closed 透传：`--ceilings -` 表示"没有上界" → ceiling-missing，分数仍照实
  const noCeil = await runPlaybookSuiteBenchmark({
    predDir: dir, ceilingsPath: '-', maxCallsPerSample: 6, maxTimeMs: 60000,
  });
  const lanternNoCeil = noCeil.samples.find((s) => s.id === 'lantern');
  assert.ok(lanternNoCeil.partF1Gate, '没有上界时也必须给出门禁结论（fail-closed）');
  assert.equal(lanternNoCeil.partF1Gate.ok, false);
  assert.equal(lanternNoCeil.partF1Gate.code, 'ceiling-missing');
  assert.equal(lanternNoCeil.gt.partOnlyF1, lantern.gt.partOnlyF1, '上界缺失不得改变分数，只改变门禁结论');
  assert.ok(noCeil.partF1Gate.failing.some((x) => x.id === 'lantern' && x.code === 'ceiling-missing'));

  // ── partF1Summary：与样本门禁结论必须同一份数字，且三名单互斥不漏
  const summary = bench.partF1Summary;
  assert.ok(summary, '--pred-dir 模式必须回包 partF1Summary');
  const gatedSamples = bench.samples.filter((s) => s.partF1Gate);
  assert.equal(summary.evaluated, gatedSamples.length, 'evaluated 必须等于有门禁结论的样本数');
  assert.deepEqual(summary.passedModels, gatedSamples.filter((s) => s.partF1Gate.ok).map((s) => s.id));
  assert.deepEqual(
    summary.failedModels.map((m) => m.id),
    gatedSamples.filter((s) => !s.partF1Gate.ok).map((s) => s.id),
    'failedModels 必须逐条对上样本里 ok:false 的门禁结论',
  );
  assert.deepEqual([...summary.pendingModels].sort(), ['60239', 'cottage', 'mecha'], 'pendingModels 是「没有结论」的名单（自比与缺产物同属此类）');
  for (const id of summary.pendingModels) {
    assert.equal(bench.samples.find((s) => s.id === id).partF1Gate, undefined, `${id}: pending 名单里的样本不得有门禁结论`);
  }
  assert.equal(summary.allEvaluatedPassed, summary.evaluated > 0 && summary.failedModels.length === 0,
    'allEvaluatedPassed 必须是「至少评过一条且评过的全过」，不能拿 0 条当全绿');

  // 明细：实测 vs 门限两侧都要有，且门限的上界来源可追溯
  assert.deepEqual(summary.models.map((m) => m.id), gatedSamples.map((s) => s.id));
  const lanternSummary = summary.models.find((m) => m.id === 'lantern');
  assert.deepEqual(lanternSummary.observed, lantern.partF1Gate.observed, '汇总与样本门禁必须看同一份实测值');
  assert.deepEqual(lanternSummary.required, lantern.partF1Gate.required, '汇总与样本门禁必须看同一份门限');
  assert.deepEqual(lanternSummary.ceilings, {
    partOnlyMax: entry.partOnlyMax,
    partColorMax: entry.partColorMax,
    connMax: entry.connMax,
    truth: entry.truth,
  }, '汇总必须带上门限用的是哪一条上界');
  assert.deepEqual(lanternSummary.reasons, lantern.partF1Gate.reasons);

  // 没有上界时：门禁 ceiling-missing → 汇总里也是 failed，allEvaluatedPassed 必须 false
  const noCeilSummary = noCeil.partF1Summary;
  assert.ok(noCeilSummary, '没有上界时也必须有汇总（fail-closed，不是字段消失）');
  assert.equal(noCeilSummary.allEvaluatedPassed, false);
  assert.deepEqual(noCeilSummary.failedModels.map((m) => m.code), ['ceiling-missing']);
  assert.deepEqual([...noCeilSummary.pendingModels].sort(), ['60239', 'cottage', 'mecha']);
});

test('P4b-2: summarizePartF1 是纯函数；0 条评过不得算全绿，pending 一律不进分母', () => {
  const empty = summarizePartF1([]);
  assert.deepEqual(empty, {
    evaluated: 0, passedModels: [], failedModels: [], pendingModels: [], allEvaluatedPassed: false, models: [],
  });

  const samples = [
    { id: 'a', partF1Gate: { ok: true, code: null, observed: { partOnlyF1: 0.9 }, required: { partOnlyMin: 0.4 }, reasons: [] } },
    { id: 'b', partF1Gate: { ok: false, code: 'part-only-low', observed: { partOnlyF1: 0.1 }, required: { partOnlyMin: 0.4 }, reasons: ['Part-only F1 0.1 < 门槛 0.4'] } },
    { id: 'c', pendingTruthModel: true, gt: { partOnlyF1: null } },
  ];
  const summary = summarizePartF1(samples, { ceilingsByModel: { a: { partOnlyMax: 1, partColorMax: 1, connMax: 1 } } });
  assert.equal(summary.evaluated, 2);
  assert.deepEqual(summary.passedModels, ['a']);
  assert.deepEqual(summary.failedModels, [{ id: 'b', code: 'part-only-low', reasons: ['Part-only F1 0.1 < 门槛 0.4'] }]);
  assert.deepEqual(summary.pendingModels, ['c']);
  assert.equal(summary.allEvaluatedPassed, false);
  assert.deepEqual(summary.models[0].ceilings, { partOnlyMax: 1, partColorMax: 1, connMax: 1 });
  assert.equal(summary.models[1].ceilings, null, '没有上界条目时必须显式 null，不能凭空补一个 1');

  const allPass = summarizePartF1([samples[0]]);
  assert.equal(allPass.allEvaluatedPassed, true);
});
