/**
 * 通用多步修复规划器（`src/core/repair/planner.js`）的回归测试。
 *
 * 覆盖任务验收里的每一条：
 *   1. 两个独立错误至少需要两步（且最终状态通过完整审计）；
 *   2. 锁定不可解（手工锁 / 自动可见保护），且 `autoProtect: false` **不能**绕过手工锁；
 *   3. 无解与预算诚实（`truncated` / `budgetExhausted` / `evaluations ≤ 上限`）；
 *   4. 稳定重放（同一输入 → 逐字相同报告，除 `elapsedMs`）；
 *   5. 输入模型不被修改（含 astra 只读夹具）；
 *   6. 跨缝（T1 `repair/seam`）与铰链（T2 `repair/hinge`）候选接入计划的集成用例；
 *   7. 重复状态去重（`visited = accepted + 1` 且 `rejected.duplicate > 0`）。
 *
 * 夹具说明（很重要，否则会得到互相矛盾的结论）：
 *   · `catalogFrom()` = 精选目录 + LDraw 扩展（CLI 与 `brickkit validate` 的同一份，也是真实路径）；
 *   · `curatedCatalog()` = **只有**精选目录：用来钉住「原精选路径逐字保留」。
 *   接缝族（T1）在合并目录下也已可用——只额外放行**可证满格**的数值 `studs`
 *   （`studs === size[0]*size[1]` + 实算连接器铺满顶面 + 只有底孔 + 单实体盒，见
 *   `test/general-seam.test.mjs` 与 `docs/general-seam.md`）；非满格/特殊接口件继续拒绝。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { planRepair, PLAN_FORMAT, PLAN_VERSION, PLAN_LIMITS } from '../src/core/repair/planner.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

function catalogFrom() {
  const curated = read('catalog/parts.json');
  const extended = read('catalog/parts-ldraw.json');
  return { parts: mergeCatalogParts(extended.parts, curated.parts), colors: read('catalog/colors.json').colors };
}
function curatedCatalog() {
  return { parts: read('catalog/parts.json').parts, colors: read('catalog/colors.json').colors };
}
const CAT = catalogFrom();
const CURATED = curatedCatalog();
const VALIDATE_OPTS = { seamAudit: true, motionAudit: true };

const model = (parts, extra = {}) => ({ format: 'brickbuild', version: '0.2', meta: { name: 'fixture', front: '+z' }, parts, ...extra });
const withoutElapsed = (report) => {
  const copy = JSON.parse(JSON.stringify(report));
  delete copy.elapsedMs;
  return copy;
};

/** 两块相距很远、各自悬空的 1×2 砖：任何单步改动都只能修一处，必须两步。 */
const twoIndependentFaults = () => model([
  { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
  { id: 'f1', part: '3004', color: 0, at: [-3, 3, 0], rot: 0, step: 2 },
  { id: 'f2', part: '3004', color: 0, at: [6, 3, 0], rot: 0, step: 2 },
]);

test('默认只出报告：不含 model 字段，报告契约字段齐全', () => {
  const input = twoIndependentFaults();
  const report = planRepair(input, CAT, { autoProtect: false });
  assert.equal(report.format, PLAN_FORMAT);
  assert.equal(report.version, PLAN_VERSION);
  assert.equal(Object.hasOwn(report, 'model'), false, '默认不得附带模型（只出报告）');
  assert.ok(['solved', 'partial', 'no-solution'].includes(report.status));
  assert.equal(report.input.parts, 3);
  assert.deepEqual(report.policy.validate, VALIDATE_OPTS, '校验开关必须是 seamAudit+motionAudit 全开');
  assert.equal(report.policy.allowRemove, false, '删除必须默认关闭');
  assert.deepEqual(report.policy.families, ['visible', 'seam', 'hinge']);
  // T1 的端点层外扩开关作为规划器显式参数记录，默认必须是 0（绝不隐式打开）。
  assert.equal(report.policy.seam.maxExternalExpansion, 0);
  assert.equal(report.policy.limits.maxExternalExpansion, 0);
  assert.equal(typeof report.retention.rate, 'number');
  assert.ok(Array.isArray(report.steps));
  assert.ok(Array.isArray(report.notes));
  assert.ok(report.search.evaluations <= PLAN_LIMITS.maxEvaluations);
  assert.ok(report.search.familyEvaluations <= PLAN_LIMITS.maxFamilyEvaluations);
  // includeModel 是显式开关
  const withModel = planRepair(input, CAT, { autoProtect: false, includeModel: true });
  assert.ok(withModel.model && Array.isArray(withModel.model.parts));
  assert.deepEqual(validate(withModel.model, CAT, VALIDATE_OPTS).errors, []);
});

test('两个独立错误需要至少两步，且每步都不新增问题键', () => {
  const input = twoIndependentFaults();
  const baseline = validate(input, CAT, VALIDATE_OPTS);
  assert.ok(baseline.errors.some((e) => e.code === 'floating'), '夹具必须先从「悬空」开始');
  const report = planRepair(input, CAT, {
    autoProtect: false, includeModel: true, maxDepth: 4, beamWidth: 4, maxEvaluations: 64,
  });
  assert.equal(report.status, 'solved', JSON.stringify({ steps: report.steps.length, remaining: report.result.remaining }));
  assert.ok(report.steps.length >= 2, `两步才能修完两处独立错误（实际 ${report.steps.length}）`);
  assert.ok(report.steps.every((step) => step.family === 'visible'));
  // 每步都必须真的减少逐件问题键（否则「串起来」没有意义）
  for (const step of report.steps) {
    assert.ok(step.delta.issueKeyErrors[1] < step.delta.issueKeyErrors[0]
      || step.delta.issueKeyWarnings[1] < step.delta.issueKeyWarnings[0], JSON.stringify(step.delta));
    assert.equal(step.audit.hingeErrors, 0, '铰链族审计必须每步都是 0');
  }
  const finalReport = validate(report.model, CAT, VALIDATE_OPTS);
  assert.deepEqual(finalReport.errors, [], '最终模型必须通过完整校验');
  assert.deepEqual(finalReport.warnings, []);
  assert.equal(report.result.errors, 0);
  assert.equal(report.result.warnings, 0);
  assert.equal(report.retention.rate, 1, '默认策略不得删除零件');
  assert.deepEqual(report.retention.removed, []);
});

test('重复状态去重：同一终态只能进入 beam 一次', () => {
  // 三处独立悬空 + 宽度足够 → 两个顺序不同的两步计划会到达同一个模型，必须按指纹去重。
  const input = model([
    { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'f1', part: '3004', color: 0, at: [-3, 3, 0], rot: 0, step: 2 },
    { id: 'f2', part: '3004', color: 0, at: [6, 3, 0], rot: 0, step: 2 },
    { id: 'f3', part: '3004', color: 0, at: [0, 3, 4], rot: 0, step: 2 },
  ]);
  const report = planRepair(input, CAT, {
    autoProtect: false, beamWidth: 6, maxDepth: 2, maxEvaluations: 96, maxFamilyEvaluations: 192,
  });
  assert.ok(report.search.rejected.duplicate > 0, `应检出重复状态（duplicate=${report.search.rejected.duplicate}）`);
  assert.equal(report.search.statesVisited, report.search.statesAccepted + 1, '根状态之外不得有重复状态进入搜索');
});

test('稳定重放与输入只读：同一输入两次计划逐字相同', () => {
  const input = twoIndependentFaults();
  const snapshot = JSON.stringify(input);
  const first = planRepair(input, CAT, { autoProtect: false, includeModel: true });
  const second = planRepair(input, CAT, { autoProtect: false, includeModel: true });
  assert.equal(JSON.stringify(input), snapshot, '计划器必须只读输入模型');
  assert.deepEqual(withoutElapsed(first), withoutElapsed(second), '同一输入必须得到同一份计划');
  // 夹具对象被调用方复用也不能被就地改写
  const reuse = JSON.parse(snapshot);
  planRepair(reuse, CAT, { autoProtect: false });
  assert.equal(JSON.stringify(reuse), snapshot);
});

test('锁定不可解：手工锁覆盖全部故障件时明确报 locks-block-all，且一步都不动', () => {
  const input = twoIndependentFaults();
  const report = planRepair(input, CAT, { autoProtect: false, lockedIds: ['f1', 'f2'], includeModel: true });
  assert.deepEqual(report.policy.locks.manual, ['f1', 'f2']);
  assert.equal(report.steps.length, 0);
  assert.equal(report.status, 'no-solution');
  assert.equal(report.noSolution.reason, 'locks-block-all');
  assert.deepEqual(report.retention.removed, []);
  assert.deepEqual(report.model.parts, input.parts, '无解计划不能返回改动过的模型');
  // 纯锁定正例：证据必须**只**支持「锁定」这一类原因，且故障目标件全部落在策略锁里（没有 frozen / 可动件）。
  assert.deepEqual(report.noSolution.evidence.causes.map((cause) => cause.code), ['locks']);
  assert.equal(report.noSolution.evidence.causes[0].count, 2);
  assert.deepEqual(report.noSolution.evidence.faultTargets.policyLocked, ['f1', 'f2']);
  assert.deepEqual(report.noSolution.evidence.faultTargets.frozen, []);
  assert.deepEqual(report.noSolution.evidence.faultTargets.movable, []);
  assert.deepEqual(report.noSolution.evidence.frozenReasons, {});
  assert.doesNotMatch(report.noSolution.detail, /缩小锁定范围/, '不得建议盲目解锁');
  assert.doesNotMatch(report.noSolution.detail, /预算/, '证据只有锁定，不该出现预算');
});

test('混合反例：锁定与几何不兼容并存时不得声称「全部锁定」', () => {
  const parts = [];
  for (const [course, y] of [[0, 0], [1, 3], [2, 6]]) {
    for (const [i, x] of [[0, 0], [1, 2]]) parts.push({ id: `mixed${course}${i}`, part: '3004', color: 4, at: [x, y, 0], rot: 0, step: 1 });
  }
  parts.push({ id: 'stray', part: '3004', color: 0, at: [40, 3, 0], rot: 0, step: 2 });
  // 同一份尺寸/高度，只多一个侧接口 → 墙几何不变、通缝照旧，但接缝族按几何拒绝；
  // stray 悬空且被手工锁住 → 可见件族按锁定拒绝。两类原因真实并存。
  const strictCatalog = { parts: { ...CAT.parts, '3004': { ...CAT.parts['3004'], sideFaces: ['+x'] } }, colors: CAT.colors };
  const report = planRepair(model(parts), strictCatalog, { autoProtect: false, lockedIds: ['stray'], includeModel: true });
  assert.equal(report.steps.length, 0);
  assert.equal(report.noSolution.reason, 'mixed-causes', JSON.stringify(report.noSolution.evidence.causes));
  const codes = report.noSolution.evidence.causes.map((cause) => cause.code).sort();
  assert.deepEqual(codes, ['geometry-incompatible', 'locks']);
  assert.deepEqual(report.noSolution.evidence.faultTargets.policyLocked, ['stray']);
  assert.ok(report.noSolution.evidence.causes.every((cause) => cause.count > 0), '每条原因都必须带真实计数');
  assert.match(report.noSolution.detail, /策略锁/);
  assert.match(report.noSolution.detail, /不是普通矩形包络/);
  assert.doesNotMatch(report.noSolution.detail, /全部落在不可动的集合上/, '不得把混合原因写成全部锁定');
  assert.doesNotMatch(report.noSolution.detail, /缩小锁定范围/, '不得建议盲目解锁');
});

test('部分锁定：有可动件同样没出候选时，原因精确到「部分锁定」而不是全锁', () => {
  const input = model([
    { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'held', part: '3004', color: 0, at: [-3, 3, 0], rot: 0, step: 2 },
    { id: 'far', part: '3004', color: 0, at: [40, 3, 0], rot: 0, step: 2 },
  ]);
  const report = planRepair(input, CAT, { autoProtect: false, lockedIds: ['held'] });
  assert.equal(report.noSolution.reason, 'locks-partial');
  assert.deepEqual(report.noSolution.evidence.faultTargets.policyLocked, ['held']);
  assert.deepEqual(report.noSolution.evidence.faultTargets.movable, ['far']);
  assert.match(report.noSolution.detail, /原因不在锁定上/);
  assert.doesNotMatch(report.noSolution.detail, /缩小锁定范围/);
});

test('只锁一件：计划只修未锁的另一件，partial 且锁定件零改动', () => {
  const input = twoIndependentFaults();
  const report = planRepair(input, CAT, { autoProtect: false, lockedIds: ['f1'], includeModel: true });
  assert.equal(report.status, 'partial');
  assert.ok(report.steps.length >= 1);
  const touched = new Set(report.steps.flatMap((step) => step.changes.map((change) => change.id)));
  assert.equal(touched.has('f1'), false, '锁定件不得出现在任何改动里');
  const kept = report.model.parts.find((part) => part.id === 'f1');
  assert.deepEqual(kept.at, [-3, 3, 0]);
  assert.ok(report.result.remaining.errors.length > 0, '剩下一处悬空仍未解');
});

test('自动保护锁住可见件；显式关闭后才可动，但手工锁依然不可绕过', () => {
  const input = twoIndependentFaults();
  const automatic = planRepair(input, CAT, { includeModel: true });
  assert.equal(automatic.policy.autoProtect, true);
  assert.equal(automatic.policy.locks.effective, 3, '三件都是可见件 → 全部自动锁定');
  assert.equal(automatic.steps.length, 0);
  assert.equal(automatic.noSolution.reason, 'locks-block-all');
  assert.ok(Object.values(automatic.policy.locks.reasons).every((text) => typeof text === 'string' && text.length > 0));

  const manualOff = planRepair(input, CAT, { autoProtect: false });
  assert.equal(manualOff.status, 'solved', '关闭自动保护后必须能修');

  const manualStillLocked = planRepair(input, CAT, { autoProtect: false, lockedIds: ['f2'] });
  assert.equal(manualStillLocked.policy.autoProtect, false);
  assert.deepEqual(manualStillLocked.policy.locks.manual, ['f2']);
  const touched = new Set(manualStillLocked.steps.flatMap((step) => step.changes.map((change) => change.id)));
  assert.equal(touched.has('f2'), false, '关闭自动保护不得绕过手工锁');
});

test('禁止默认删除：只能删的解默认无解，显式 allowRemove 才删且保留率下降', () => {
  const input = model([
    { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'orphan', part: '3004', color: 0, at: [40, 3, 0], rot: 0, step: 2 },
  ]);
  assert.ok(validate(input, CAT, VALIDATE_OPTS).errors.some((e) => e.code === 'floating'));
  const safe = planRepair(input, CAT, { autoProtect: false, includeModel: true });
  assert.equal(safe.steps.length, 0);
  assert.equal(safe.status, 'no-solution');
  assert.equal(safe.policy.allowRemove, false);
  assert.deepEqual(safe.retention.removed, []);

  const destructive = planRepair(input, CAT, { autoProtect: false, allowRemove: true, includeModel: true });
  assert.equal(destructive.status, 'solved');
  assert.equal(destructive.policy.allowRemove, true);
  assert.deepEqual(destructive.retention.removed, ['orphan']);
  assert.equal(destructive.retention.rate, 0.5);
  assert.ok(destructive.steps[0].changes.some((change) => change.action === 'remove'));
  assert.ok(destructive.notes.some((note) => note.includes('allowRemove=true')));
});

test('预算诚实：评估上限被截断时报告 truncated/budgetExhausted 且不虚报解', () => {
  const input = model([
    { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'f1', part: '3004', color: 0, at: [-3, 3, 0], rot: 0, step: 2 },
    { id: 'f2', part: '3004', color: 0, at: [6, 3, 0], rot: 0, step: 2 },
    { id: 'f3', part: '3004', color: 0, at: [0, 3, 4], rot: 0, step: 2 },
  ]);
  const report = planRepair(input, CAT, { autoProtect: false, maxEvaluations: 1, maxDepth: 4, beamWidth: 3 });
  assert.equal(report.search.evaluations, 1);
  assert.equal(report.search.budgetExhausted, true);
  assert.equal(report.search.truncated, true);
  assert.equal(report.status, 'partial', '预算截断不等于 solved');
  assert.ok(report.search.rejected.budget > 0);
  assert.ok(report.notes.some((note) => note.includes('预算')));

  // 族内预算耗尽同样要写明，且不能被当成「没有候选」——原因码要精确到「族内扫描截断」
  const familyBudget = planRepair(input, CAT, { autoProtect: false, maxFamilyEvaluations: 0, maxDepth: 2 });
  assert.equal(familyBudget.search.familyEvaluations, 0);
  assert.equal(familyBudget.search.truncated, true);
  assert.equal(familyBudget.noSolution.reason, 'family-budget-exhausted');
  assert.deepEqual(familyBudget.noSolution.evidence.familySignals.truncatedFamilies, ['visible', 'seam', 'hinge']);
  assert.equal(familyBudget.noSolution.evidence.causes[0].code, 'family-budget-exhausted');
});

test('集成：合并目录（LDraw 实测 studs）的接缝族也能进入计划', () => {
  // 回归：`catalog/parts-ldraw.json` 给普通砖/板补的数值 studs 曾把整个接缝族在合并目录下堵死；
  // 规划器用的正是合并目录（`catalogFrom`），所以这条用例直接覆盖真实 CLI 的目录路径。
  const parts = [];
  for (const [course, y] of [[0, 0], [1, 3], [2, 6]]) {
    for (const [i, x] of [[0, 0], [1, 2]]) parts.push({ id: `m${course}${i}`, part: '3004', color: 4, at: [x, y, 0], rot: 0, step: 1 });
  }
  const input = model(parts);
  const baseline = validate(input, CAT, VALIDATE_OPTS);
  assert.ok(baseline.warnings.some((w) => w.code === 'vertical-through-seam'));
  const report = planRepair(input, CAT, {
    autoProtect: false, includeModel: true, maxDepth: 3, beamWidth: 3, maxEvaluations: 48, maxFamilyEvaluations: 128,
  });
  assert.equal(report.status, 'solved', JSON.stringify({ steps: report.steps.length, remaining: report.result.remaining }));
  assert.ok(report.steps.some((step) => step.family === 'seam'), JSON.stringify(report.steps.map((s) => s.family)));
  assert.deepEqual(validate(report.model, CAT, VALIDATE_OPTS).warnings.filter((w) => w.code === 'vertical-through-seam'), []);
});

test('maxExternalExpansion 显式透传、记录且默认 0（0 不开外扩，1 才允许端点层增格）', () => {
  const body = [];
  for (const [course, y] of [[0, 0], [1, 3], [2, 6]]) {
    for (const [i, x] of [[0, 0], [1, 2]]) body.push({ id: `body${course}${i}`, part: '3004', color: 4, at: [x, y, 0], rot: 0, step: 1 });
  }
  body.push({ id: 'upperBridge', part: '3023', color: 4, at: [2, 9, 0], rot: 0, step: 1 });
  const input = model(body);
  const lockedIds = body.filter((part) => part.id.startsWith('body')).map((part) => part.id);

  const strict = planRepair(input, CAT, { autoProtect: false, lockedIds, includeModel: true });
  assert.equal(strict.policy.seam.maxExternalExpansion, 0);
  assert.equal(strict.search.truncated, false);
  assert.equal(strict.steps.length, 0, '默认 0 不得移动端点层轮廓');
  assert.ok(strict.notes.some((note) => note.includes('--max-external-expansion 1')), '必须提示外扩开关存在');

  const expanded = planRepair(input, CAT, { autoProtect: false, lockedIds, includeModel: true, maxExternalExpansion: 1 });
  assert.equal(expanded.policy.seam.maxExternalExpansion, 1);
  assert.equal(expanded.status, 'solved');
  const seamStep = expanded.steps.find((step) => step.family === 'seam');
  assert.ok(seamStep, JSON.stringify(expanded.steps.map((s) => s.family)));
  assert.deepEqual(seamStep.changes.map((change) => change.id), ['upperBridge']);
  for (const id of lockedIds) assert.deepEqual(expanded.model.parts.find((part) => part.id === id), input.parts.find((part) => part.id === id));
  const familyNote = expanded.search.familyDiagnostics
    .flatMap((entry) => entry.families)
    .find((family) => family.family === 'seam' && family.candidates > 0);
  assert.equal(familyNote?.maxExternalExpansion, 1, '逐层族诊断也要记录本次使用的外扩档位');

  assert.throws(() => planRepair(input, CAT, { maxExternalExpansion: 2 }), /0 或 1/);
  assert.throws(() => planRepair(input, CAT, { maxExternalExpansion: 'x' }), /非负整数/);
});

test('集成：接缝族（T1）候选进入计划并修掉竖直通缝', () => {
  // 精选目录用例：钉住「原精选路径逐字保留」。合并目录下的同类用例见上一条
  // （合并目录只额外放行可证满格的数值 studs，非满格/特殊接口件照样拒绝）。
  const parts = [];
  for (const [course, y] of [[0, 0], [1, 3], [2, 6]]) {
    for (const [i, x] of [[0, 0], [1, 2]]) parts.push({ id: `w${course}${i}`, part: '3004', color: 4, at: [x, y, 0], rot: 0, step: 1 });
  }
  const input = model(parts);
  const baseline = validate(input, CURATED, VALIDATE_OPTS);
  assert.ok(baseline.warnings.some((w) => w.code === 'vertical-through-seam'), '夹具必须带竖直通缝');
  const report = planRepair(input, CURATED, {
    autoProtect: false, includeModel: true, maxDepth: 3, beamWidth: 3, maxEvaluations: 48, maxFamilyEvaluations: 128,
  });
  assert.ok(report.steps.length >= 1);
  assert.ok(report.steps.some((step) => step.family === 'seam'), `应至少一步来自 seam 族：${JSON.stringify(report.steps.map((s) => s.family))}`);
  const seamStep = report.steps.find((step) => step.family === 'seam');
  assert.ok(seamStep.changes.length > 0);
  assert.ok(seamStep.reason && seamStep.reason.length > 0, '接缝步骤必须带可读理由');
  const finalReport = validate(report.model, CURATED, VALIDATE_OPTS);
  assert.equal(finalReport.warnings.filter((w) => w.code === 'vertical-through-seam').length, 0);
  assert.deepEqual(finalReport.errors, [], '接缝重铺不得引入新错误');
  assert.equal(report.result.warnings, 0);
});

test('集成：铰链族（T2）候选进入计划，重算 pivot/axis 且不破坏机关声明', () => {
  const input = model([
    { id: 'static', part: '48336', color: 0, at: [0, 0, 0], step: 1 },
    { id: 'moving', part: '60470', color: 0, at: [0, 0, 0], rot: 0, step: 1 },
  ], { mechanisms: [{ id: 'hinge', type: 'hinge', parts: ['moving'], groups: [['moving']], pivot: [0, 0, 0], axis: [0, 1, 0], range: [0, 45] }] });
  const baseline = validate(input, CAT, VALIDATE_OPTS);
  assert.ok(baseline.errors.length > 0, '夹具必须先有机关轴/扫掠错误');
  const report = planRepair(input, CAT, {
    autoProtect: false, includeModel: true, maxDepth: 3, beamWidth: 3, maxEvaluations: 32, maxFamilyEvaluations: 128, candidatesPerFamily: 3,
  });
  const hingeStep = report.steps.find((step) => step.family === 'hinge');
  assert.ok(hingeStep, `应至少一步来自 hinge 族：${JSON.stringify(report.steps.map((s) => s.family))}`);
  assert.ok(hingeStep.declarationChanges.some((change) => change.fields.includes('pivot')
    || change.fields.includes('axis')), '铰链步骤必须带上 pivot/axis 声明更新');
  const finalReport = validate(report.model, CAT, VALIDATE_OPTS);
  assert.deepEqual(finalReport.errors, [], '计划结束后机关校验必须零错误');
  assert.equal(report.result.errors, 0);
  assert.deepEqual(report.search.rejected.declaredMember, 0, '铰链族更新了声明，不该被「动到声明成员」拒绝');
  const finalMechanism = report.model.mechanisms.find((row) => row.id === 'hinge');
  assert.deepEqual(finalMechanism.range, [0, 45], '声明里的行程范围必须原样保留');
});

test('声明成员与悬空引用门禁：删掉子组件成员会被拒绝', () => {
  const input = model([
    { id: 'base', part: '3001', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'wing', part: '3023', color: 0, at: [40, 3, 0], rot: 0, step: 2 },
  ], { subassemblies: [{ id: 'wing-row', parts: ['wing'], axis: [0, 1, 0], pivot: [40, 3, 0], restAngle: 0 }] });
  const report = planRepair(input, CAT, { autoProtect: false, allowRemove: true, includeModel: true, maxDepth: 2 });
  assert.ok(report.search.rejected.declaredMember > 0 || report.search.rejected.danglingReference > 0,
    JSON.stringify(report.search.rejected));
  assert.deepEqual(report.retention.removed, [], '声明里引用的零件不得被删成悬空引用');
  assert.ok(report.model.subassemblies[0].parts.every((id) => report.model.parts.some((part) => part.id === id)));
});

test('参数与输入校验：非法预算与缺目录必须抛中文 TypeError', () => {
  const input = twoIndependentFaults();
  assert.throws(() => planRepair(input, CAT, { maxDepth: 1.5 }), /非负整数/);
  assert.throws(() => planRepair(input, CAT, { maxEvaluations: -1 }), /非负整数/);
  assert.throws(() => planRepair({ parts: 'nope' }, CAT), /parts/);
  assert.throws(() => planRepair(input, null), /catalog/);
  assert.throws(() => planRepair(input, CAT, []), /options/);
});

test('只读评测：test/fixtures/astra-mecha/raw/model.brick.json', () => {
  const fixture = path.join(ROOT, 'test/fixtures/astra-mecha/raw/model.brick.json');
  const bytes = fs.readFileSync(fixture);
  const input = JSON.parse(bytes.toString('utf8'));
  const snapshot = JSON.stringify(input);

  // ① 默认策略（自动保护开 + 禁止删除）：如实报告无解，而不是硬造一个「修好了」的假象。
  const automatic = planRepair(input, CAT, {});
  assert.equal(automatic.input.parts, 96);
  assert.equal(automatic.policy.autoProtect, true);
  assert.ok(automatic.policy.locks.effective > 0);
  assert.ok(['no-solution', 'partial', 'solved'].includes(automatic.status));
  if (automatic.status === 'no-solution') {
    assert.equal(automatic.steps.length, 0);
    assert.ok(automatic.noSolution.reason);
    assert.ok(automatic.notes.length > 0, '无解必须给出可读说明');
  }
  assert.ok(automatic.search.evaluations <= PLAN_LIMITS.maxEvaluations);
  assert.ok(automatic.search.familyEvaluations <= PLAN_LIMITS.maxFamilyEvaluations);
  assert.equal(automatic.retention.rate, 1, '默认策略下零件数不得变化');

  // ② 关闭自动保护后重放两次：必须稳定，且从不触碰自动锁之外的已知声明件
  const off = { autoProtect: false, maxDepth: 3, beamWidth: 3, maxEvaluations: 24, maxFamilyEvaluations: 64, candidatesPerFamily: 3 };
  const first = planRepair(input, CAT, { ...off, includeModel: true });
  const second = planRepair(input, CAT, { ...off, includeModel: true });
  assert.deepEqual(withoutElapsed(first), withoutElapsed(second), 'astra 夹具必须可稳定重放');
  if (first.model) {
    const finalReport = validate(first.model, CAT, VALIDATE_OPTS);
    const baseline = validate(input, CAT, VALIDATE_OPTS);
    assert.ok(finalReport.errors.length <= baseline.errors.length, '计划不得增加错误条数');
    assert.ok(finalReport.warnings.length <= baseline.warnings.length, '计划不得增加警告条数');
  }
  assert.ok(first.steps.every((step) => step.changes.length > 0), '每个步骤都必须有真实改动');
  assert.deepEqual(first.retention.removed, [], '未显式 allowRemove 的计划不得删除零件');

  // ③ 文件本身逐字未变（只读评测）
  assert.deepEqual(fs.readFileSync(fixture), bytes, '夹具文件必须逐字未变');
  assert.equal(JSON.stringify(input), snapshot);
});
