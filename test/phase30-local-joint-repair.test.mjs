import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts, partBoxes, unionBox, validate } from '../src/core/core.js';
import { planRepair } from '../src/core/repair/planner.js';
import { proposeLocalJointRepairs, verifyLocalJointCandidate, verifyLocalJointConsolidation } from '../src/core/repair/local-joint.js';
import { runCli } from '../tools/plan-repair.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (relative) => JSON.parse(fs.readFileSync(path.join(ROOT, relative), 'utf8'));
const curated = read('catalog/parts.json');
const extended = read('catalog/parts-ldraw.json');
const CAT = {
  parts: mergeCatalogParts(extended.parts, curated.parts),
  colors: read('catalog/colors.json').colors,
};
const OPTIONS = { seamAudit: true, motionAudit: true };
const withoutElapsed = (report) => {
  const copy = JSON.parse(JSON.stringify(report));
  delete copy.elapsedMs;
  return copy;
};

function duplicateFixture({ module = undefined, subassemblies = undefined } = {}) {
  const duplicate = (id) => ({
    id, part: '3001', color: 4, at: [0, 3, 0], rot: 0, step: 2,
    ...(module === undefined ? {} : { module }),
  });
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase30 duplicate overlap', front: '+z' },
    parts: [
      { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      duplicate('dup-a'),
      duplicate('dup-b'),
    ],
    ...(subassemblies ? { subassemblies } : {}),
  };
}

function partialOverlapFixture({ colorB = 4, partB = '3004' } = {}) {
  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase30 partial overlap', front: '+z' },
    parts: [
      { id: 'base', part: '3002', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'left', part: '3004', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
      { id: 'right', part: partB, color: colorB, at: [1, 3, 0], rot: 0, step: 2 },
    ],
  };
}

function localDiagnostics(report) {
  return report.search.familyDiagnostics.flatMap((depth) => depth.families)
    .find((family) => family.family === 'visible')?.localJointRepair ?? null;
}

test('默认保持自动保护；显式局部模式只等价合并完全重合的自动锁定普通砖', () => {
  const input = duplicateFixture();
  const snapshot = JSON.stringify(input);
  const baseline = validate(input, CAT, OPTIONS);
  assert.deepEqual(baseline.errors.map((error) => error.code), ['overlap']);
  const noCandidateBudget = proposeLocalJointRepairs(input, CAT, { maxCandidates: 0 });
  assert.equal(noCandidateBudget.candidates.length, 0, '直接候选接口必须服从零候选上限');
  assert.equal(noCandidateBudget.evaluations, 0, '零候选上限不得扫描或评估');

  const defaultPlan = planRepair(input, CAT, { includeModel: true, maxDepth: 1 });
  assert.equal(defaultPlan.status, 'no-solution');
  assert.equal(defaultPlan.noSolution.reason, 'locks-block-all');
  assert.equal(defaultPlan.policy.autoProtect, true);
  assert.equal(Object.hasOwn(defaultPlan.policy, 'localJointRepair'), false, '默认策略不启用新动作');
  assert.deepEqual(defaultPlan.steps, []);

  const options = { localJointRepair: true, includeModel: true, maxDepth: 1 };
  const first = planRepair(input, CAT, options);
  const second = planRepair(input, CAT, options);
  assert.deepEqual(withoutElapsed(first), withoutElapsed(second), '显式模式预算与候选顺序必须确定');
  assert.equal(first.status, 'solved');
  assert.equal(first.policy.autoProtect, true, '修复进展不能依赖关闭自动保护');
  assert.equal(first.policy.localJointRepair, true);
  assert.ok(first.policy.locks.autoUncertain.includes('dup-a'));
  assert.ok(first.policy.locks.autoUncertain.includes('dup-b'));
  assert.equal(first.steps.length, 1);
  assert.match(first.steps[0].reason, /完全重合/);
  assert.equal(first.steps[0].localJointRepair.action, 'equivalent-coalescence');
  assert.deepEqual(first.steps[0].localJointRepair.autoLockExceptions, ['dup-b']);
  assert.ok(first.steps[0].localJointRepair.proof.includes('identical-connectors'));
  assert.deepEqual(first.retention.removed, ['dup-b'], '这是在保留完全相同几何/连接器后的等价合并');
  assert.equal(first.retention.after, first.retention.before - 1);
  assert.equal(localDiagnostics(first)?.evaluations, 1);
  assert.equal(localDiagnostics(first)?.candidates, 1);
  assert.deepEqual(validate(first.model, CAT, OPTIONS).errors, []);
  assert.deepEqual(validate(first.model, CAT, OPTIONS).warnings, []);
  assert.equal(JSON.stringify(input), snapshot, '规划不得修改调用方模型');

  const exhausted = planRepair(input, CAT, {
    localJointRepair: true, includeModel: true, maxDepth: 1, maxFamilyEvaluations: 0,
  });
  assert.equal(localDiagnostics(exhausted)?.status, 'budget-exhausted');
  assert.equal(localDiagnostics(exhausted)?.evaluations, 0);
  assert.equal(exhausted.search.familyEvaluations, 0);

  const originalBox = unionBox(input.parts.slice(1).flatMap((part) => partBoxes(part, CAT.parts[part.part])));
  const retainedBox = partBoxes(first.model.parts.find((part) => part.id === 'dup-a'), CAT.parts['3001'])[0];
  assert.deepEqual(retainedBox, originalBox, '外部可见占用包络须逐坐标不变');
});

test('显式局部模式可把同色同步部分重叠砖重铺为两个保留 ID 的等价矩形', () => {
  const input = partialOverlapFixture();
  const snapshot = JSON.stringify(input);
  const before = validate(input, CAT, OPTIONS);
  assert.deepEqual(before.errors.map((error) => error.code), ['overlap']);

  const defaultPlan = planRepair(input, CAT, { includeModel: true, maxDepth: 1 });
  assert.equal(defaultPlan.status, 'no-solution');
  assert.equal(defaultPlan.noSolution.reason, 'locks-block-all');

  const proposal = proposeLocalJointRepairs(input, CAT, {});
  const retile = proposal.candidates.find((candidate) => candidate.source.kind === 'two-piece-overlap-retile');
  assert.ok(retile, JSON.stringify(proposal.diagnostics));
  assert.equal(verifyLocalJointCandidate(input, retile.model, CAT, retile.source), true);
  assert.deepEqual(retile.source.proof, [
    'same-color-and-step', 'same-course-height', 'plain-upright-rectangles',
    'disjoint-exact-cell-union', 'same-connector-point-set', 'same-external-snaps',
  ]);

  const options = { localJointRepair: true, includeModel: true, maxDepth: 1 };
  const first = planRepair(input, CAT, options);
  const second = planRepair(input, CAT, options);
  assert.deepEqual(withoutElapsed(first), withoutElapsed(second));
  assert.equal(first.status, 'solved');
  assert.equal(first.policy.autoProtect, true);
  assert.equal(first.steps[0].localJointRepair.action, 'two-piece-retile');
  assert.deepEqual(first.steps[0].localJointRepair.sourceIds, ['left', 'right']);
  assert.deepEqual(first.retention.removed, []);
  assert.deepEqual(first.retention.added, []);
  assert.equal(first.model.parts.length, input.parts.length);
  assert.deepEqual(validate(first.model, CAT, OPTIONS).errors, []);
  assert.deepEqual(validate(first.model, CAT, OPTIONS).warnings, []);

  const originalCells = new Set(input.parts.slice(1).flatMap((part) => {
    const box = partBoxes(part, CAT.parts[part.part])[0];
    const cells = [];
    for (let x = box.x0; x < box.x1; x++) for (let z = box.z0; z < box.z1; z++) cells.push(`${x},${z}`);
    return cells;
  }));
  const afterCells = new Set(first.model.parts.slice(1).flatMap((part) => {
    const box = partBoxes(part, CAT.parts[part.part])[0];
    const cells = [];
    for (let x = box.x0; x < box.x1; x++) for (let z = box.z0; z < box.z1; z++) cells.push(`${x},${z}`);
    return cells;
  }));
  assert.deepEqual([...afterCells].sort(), [...originalCells].sort(), '重铺须保持 exact 实体格位并集');
  assert.equal(JSON.stringify(input), snapshot, '规划不得修改输入模型');
});

test('两件重铺尊重手工锁，并拒绝不同颜色/高度及被篡改的无效改排', () => {
  const input = partialOverlapFixture();
  const manual = planRepair(input, CAT, {
    localJointRepair: true, lockedIds: ['right'], includeModel: true, maxDepth: 1,
  });
  assert.equal(manual.status, 'no-solution');
  assert.deepEqual(manual.steps, []);
  assert.ok(manual.policy.locks.manual.includes('right'));
  assert.equal(localDiagnostics(manual)?.rejected.protected, 1);

  const differentColor = proposeLocalJointRepairs(partialOverlapFixture({ colorB: 14 }), CAT, {});
  assert.equal(differentColor.candidates.length, 0);
  assert.equal(differentColor.diagnostics.rejected.incompatible, 1);

  const differentHeight = proposeLocalJointRepairs(partialOverlapFixture({ partB: '3024' }), CAT, {});
  assert.equal(differentHeight.candidates.length, 0);
  assert.equal(differentHeight.diagnostics.rejected.incompatible, 1);

  const cross = {
    format: 'brickbuild', version: '0.2', meta: { name: 'non-tileable cross', front: '+z' },
    parts: [
      { id: 'horizontal', part: '3622', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
      { id: 'vertical', part: '3622', color: 4, at: [1, 0, -1], rot: 90, step: 1 },
    ],
  };
  assert.ok(validate(cross, CAT, OPTIONS).errors.some((error) => error.code === 'overlap'));
  const untileable = proposeLocalJointRepairs(cross, CAT, {});
  assert.equal(untileable.candidates.length, 0, '五格十字并集不能由恰好两块矩形无交叠铺满');
  assert.equal(untileable.diagnostics.rejected.incompatible, 1);

  const generated = proposeLocalJointRepairs(input, CAT, {}).candidates
    .find((candidate) => candidate.source.kind === 'two-piece-overlap-retile');
  assert.ok(generated);
  const invalid = structuredClone(generated.model);
  invalid.parts.find((part) => part.id === 'right').at = [0, 3, 0];
  assert.equal(verifyLocalJointCandidate(input, invalid, CAT, generated.source), false,
    '被篡改后产生重叠的改排必须在局部证明层拒绝');
});

test('手工证据锁和子组件语义锁不参与局部等价合并', () => {
  const input = duplicateFixture();
  const manual = planRepair(input, CAT, {
    localJointRepair: true, lockedIds: ['dup-b'], includeModel: true, maxDepth: 1,
  });
  assert.equal(manual.status, 'no-solution');
  assert.deepEqual(manual.steps, []);
  assert.ok(manual.policy.locks.manual.includes('dup-b'));
  assert.equal(localDiagnostics(manual)?.candidates, 0);
  assert.equal(localDiagnostics(manual)?.rejected.protected, 1);

  const declaredInput = duplicateFixture({ subassemblies: [{ id: 'body', parts: ['dup-b'] }] });
  const declared = planRepair(declaredInput, CAT, {
    localJointRepair: true, includeModel: true, maxDepth: 1,
  });
  assert.equal(declared.status, 'no-solution');
  assert.deepEqual(declared.steps, []);
  assert.equal(localDiagnostics(declared)?.candidates, 0);
  assert.equal(localDiagnostics(declared)?.rejected.protected, 1);
});

test('仅显式模式可按完全相同的实体盒与连接器处理 non-upright 几何冻结', () => {
  const input = {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'phase30 non-upright duplicate', front: '+z' },
    parts: ['side-a', 'side-b'].map((id) => ({
      id, part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '-x', step: 1,
    })),
  };
  assert.ok(validate(input, CAT, OPTIONS).errors.some((error) => error.code === 'overlap'));
  const result = planRepair(input, CAT, {
    autoProtect: false, localJointRepair: true, includeModel: true, maxDepth: 1,
  });
  assert.equal(result.status, 'solved');
  assert.deepEqual(result.steps[0].localJointRepair.geometryFreezeReasons, ['non-upright']);
  assert.deepEqual(validate(result.model, CAT, OPTIONS).errors, []);
  assert.deepEqual(validate(result.model, CAT, OPTIONS).warnings, []);
});

test('局部模式拒绝非完全重合、带语义字段或伪造的替换模型', () => {
  const input = duplicateFixture({ module: 'body' });
  const semantic = planRepair(input, CAT, { localJointRepair: true, includeModel: true, maxDepth: 1 });
  assert.equal(semantic.status, 'no-solution');
  assert.equal(localDiagnostics(semantic)?.candidates, 0);
  assert.equal(localDiagnostics(semantic)?.rejected.incompatible, 1);

  const shifted = duplicateFixture();
  shifted.parts[2].at = [1, 3, 0];
  const partialOverlap = planRepair(shifted, CAT, { localJointRepair: true, includeModel: true, maxDepth: 1 });
  assert.equal(localDiagnostics(partialOverlap)?.candidates, 0, '部分相交不具备相同的外部形状证明');

  const before = duplicateFixture();
  const after = structuredClone(before);
  after.parts = after.parts.filter((part) => part.id !== 'dup-b');
  const source = {
    kind: 'exact-coincident-equivalence',
    ids: ['dup-a', 'dup-b'],
    retainedId: 'dup-a',
    removedId: 'dup-b',
  };
  assert.equal(verifyLocalJointConsolidation(before, after, CAT, source), true);
  after.parts.find((part) => part.id === 'dup-a').color = 14;
  assert.equal(verifyLocalJointConsolidation(before, after, CAT, source), false, '来源元数据不能授权额外改模');
});

test('CLI 仅通过显式 --local-joint-repair 开启新动作', (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-phase30-'));
  t.after(() => {
    const resolved = path.resolve(tempRoot);
    const safePrefix = path.resolve(os.tmpdir(), 'brickkit-phase30-');
    if (!resolved.startsWith(safePrefix)) throw new Error('拒绝清理临时目录之外的路径');
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const inputPath = path.join(tempRoot, 'model.brick.json');
  fs.writeFileSync(inputPath, `${JSON.stringify(duplicateFixture(), null, 2)}\n`);

  const defaultResult = runCli([inputPath, '--json'], { cwd: tempRoot, catalog: CAT });
  const enabledResult = runCli([inputPath, '--local-joint-repair', '--json'], { cwd: tempRoot, catalog: CAT });
  const enabledText = runCli([inputPath, '--local-joint-repair'], { cwd: tempRoot, catalog: CAT });
  assert.equal(defaultResult.exitCode, 1);
  assert.equal(JSON.parse(defaultResult.stdout).noSolution.reason, 'locks-block-all');
  assert.equal(enabledResult.exitCode, 0);
  const enabledReport = JSON.parse(enabledResult.stdout);
  assert.equal(enabledReport.policy.localJointRepair, true);
  assert.match(enabledText.stdout, /局部等价合并 dup-a\+dup-b/);
  assert.match(enabledText.stdout, /等价合并 1 个重复实例/);
  assert.equal(fs.existsSync(path.join(tempRoot, 'fixed.brick.json')), false, '只读报告模式不写模型');
});
