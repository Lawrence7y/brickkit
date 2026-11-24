// test/60239-manual-generator-audit.test.mjs
//
// scripts/gen-60239-manual-v2.mjs 的**生成报告路径**最小可验证测试。
//
// 覆盖三件事，全部实跑、全部用真实目录 + 真实 builder，不 mock 几何：
//   ① 历史崩溃点（原 :1180 `b.getPart(...)`，`b` 只在 makeEngine 内部）：用真实 builder fixture
//      覆盖「从 builder 当前实例读姿态 → poseAmbiguity」这条分支，证明它不再依赖外层 `b`，
//      且姿态**只**来自实例而不是 trace 里抄的值。
//   ② auditTracePlacements：请求 ↔ 实际（父件 / 接口 kind / 朝向 / 扣合数 / 页面 sha256）逐项对账，
//      每个判定都配一个**真实可复现的反例**（手工把实例或 trace 改坏，看它是否如实报漂移）。
//   ③ 按印刷步停在首次失败（makeEngine({ stopAtFirstFailedStep, atomicSteps })）：
//      同一步多件先全部尝试、停点=最早失败步、原子模式整步回滚但不删 trace 证据。
//
// 纪律：本文件**不调用 generateModel()**、不跑 CLI、不产出 model.brick.json；
// 只在局部切片（throughStep ≤ 15）与合成 fixture 上断言，失败的构造一律如实失败。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseArgs, parseThroughStep, loadCatalog, makeEngine, buildPlan,
  poseRowsFromTrace, poseAmbiguityFromBuilder, auditTracePlacements,
} from '../scripts/gen-60239-manual-v2.mjs';
import { createBuilder } from '../src/core/builder.js';
import { partConnectors } from '../src/core/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSTRAINTS = path.join(ROOT, 'examples/60239.manual-constraints.v2.json');
const catalog = loadCatalog();
const constraints = JSON.parse(fs.readFileSync(CONSTRAINTS, 'utf8'));

/** 两条印刷步的最小 constraints：页号 / sha256 都可控，用于页面漂移反例。 */
const STEP_DOC = {
  steps: [
    { step: 1, page: 5, pageSha256: 'a'.repeat(64) },
    { step: 2, page: 6, pageSha256: 'b'.repeat(64) },
  ],
};

/** 真实平台 fixture：3001 作父件，3023b 真实扣在其顶凸点上（2 点扣合）。 */
function plateRig() {
  const b = createBuilder({ catalog, meta: { name: 'audit-rig' } });
  b.add('3001', 0, { at: [0, 0, 0], step: 1, id: 'base' });
  const r = b.tryAdd('3023b', 15, {
    on: 'base', requireStudKinds: ['top'], requireReceptorKinds: ['antistud'],
    minEngagedConnectors: 2, step: 2, id: 'plate',
  });
  assert.equal(r.ok, true, `fixture 落位失败：${r.message}`);
  return { b, plateSnap: r.part.snap, plateAt: [...r.part.at] };
}

/** 与 plateRig 完全一致的 trace（请求 = 实际）。 */
function plateTrace({ page = 6, pageSha256 = 'b'.repeat(64), minEngaged = 2, parents = ['base'] } = {}) {
  return [
    {
      step: 1, page: 5, pageSha256: 'a'.repeat(64), part: '3001', color: 0,
      requested: { at: [0, 0, 0] }, attempts: [{ ok: true, contract: { at: [0, 0, 0] } }],
      status: 'placed', actual: { id: 'base', at: [0, 0, 0] },
    },
    {
      step: 2, page, pageSha256, part: '3023b', color: 15, settledTier: 0,
      requested: { parents, requireStudKinds: ['top'], requireReceptorKinds: ['antistud'], minEngaged },
      attempts: [{ ok: true, contract: { parents, requireStudKinds: ['top'], requireReceptorKinds: ['antistud'], minEngaged } }],
      status: 'placed', actual: { id: 'plate', parent: 'base' },
    },
  ];
}

// ---------------------------------------------------------------- ① 参数入口

test('[GA-1] --through-step 解析：正整数；0 / 负数 / 小数 / 文本一律拒绝', () => {
  assert.deepEqual(parseArgs(['--out', 'a', '--trace-out', 'b', '--constraints', 'c', '--through-step', '8']).throughStep, 8);
  assert.equal(parseThroughStep('13'), 13);
  for (const bad of ['0', '-1', '1.5', 'abc', '']) {
    assert.throws(() => parseThroughStep(bad), /--through-step 必须是 ≥1 的整数/, `${bad} 必须被拒绝`);
  }
  assert.throws(() => parseArgs(['--out', 'a', '--trace-out', 'b', '--constraints', 'c', '--through-step']), /--through-step 缺少取值/);
});

test('[GA-2] --atomic-steps 必须与 --stop-at-first-failed-step 同用（单独给直接拒绝，不静默降级）', () => {
  const base = ['--out', 'a', '--trace-out', 'b', '--constraints', 'c'];
  assert.throws(() => parseArgs([...base, '--atomic-steps']), /--atomic-steps 必须与 --stop-at-first-failed-step 一起用/);
  const ok = parseArgs([...base, '--stop-at-first-failed-step', '--atomic-steps']);
  assert.equal(ok.stopAtFirstFailedStep, true);
  assert.equal(ok.atomicSteps, true);
});

// ---------------------------------------------------------------- ② 姿态分支（原 :1180 崩溃点）

test('[GA-3] 姿态只从 builder 实例读：同一 (件号,颜色) 的两种姿态必须被诊断为 ambiguous', () => {
  // 真实件 73200 有登记 pose 'seated-v1'（src/core/part-pose.js:80），两种姿态可以在同一模型里共存。
  const b = createBuilder({ catalog, meta: { name: 'pose-rig' } });
  const stand = b.tryAdd('73200', 272, { at: [0, 0, 0], allowFloat: true, step: 1, id: 'hipsStand' });
  const seat = b.tryAdd('73200', 272, { at: [3, 0, 0], allowFloat: true, pose: 'seated-v1', step: 2, id: 'hipsSeat' });
  assert.equal(stand.ok, true, stand.message);
  assert.equal(seat.ok, true, seat.message);

  // trace 里**故意**把 pose 抄成同一个值：诊断不得信 trace，必须读实例。
  const trace = [
    { step: 1, part: '73200', color: 272, status: 'placed', actual: { id: 'hipsStand', parent: 'base', stud: 0 } },
    { step: 2, part: '73200', color: 272, status: 'placed', actual: { id: 'hipsSeat', parent: 'base', stud: 1 } },
  ];
  const rows = poseRowsFromTrace(b, trace);
  assert.equal(rows.size, 2);
  assert.equal(rows.get('hipsStand').pose, null, '站姿件实例上没有 pose 字段');
  assert.equal(rows.get('hipsSeat').pose, 'seated-v1', '坐姿件的 pose 必须来自实例');

  const findings = poseAmbiguityFromBuilder(b, trace);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].key, '73200|272');
  assert.deepEqual([...findings[0].poses].sort(), ['seated-v1', 'stand-v1']);
  assert.equal(findings[0].ambiguous, true, '两种姿态 + 不同接口 → 必须 ambiguous');

  // 反例：把 trace 里的 id 指向不存在的件 → 实例读不到，不能凭空返回一个 pose。
  const ghostRows = poseRowsFromTrace(b, [{ step: 1, part: '73200', color: 272, status: 'placed', actual: { id: 'ghost' } }]);
  assert.equal(ghostRows.get('ghost').pose, null, '实例不存在时不得回填任何姿态');
});

test('[GA-4] 回滚过的件不参与姿态诊断（rolledBack 必须在读实例前被排除）', () => {
  const b = createBuilder({ catalog, meta: { name: 'rollback-rig' } });
  const r = b.tryAdd('73200', 272, { at: [0, 0, 0], allowFloat: true, pose: 'seated-v1', step: 1, id: 'gone' });
  assert.equal(r.ok, true, r.message);
  b.remove('gone');
  const trace = [{ step: 1, part: '73200', color: 272, status: 'placed', rolledBack: true, actual: { id: 'gone' } }];
  assert.equal(poseRowsFromTrace(b, trace).size, 0, '回滚件不得进入姿态诊断');
  assert.deepEqual(poseAmbiguityFromBuilder(b, trace), []);
});

// ---------------------------------------------------------------- ③ 逐印刷步对账

test('[GA-5] 对账基线：请求 = 实际时逐项 ok（父件 / kind / 朝向 / 扣合数 / 页面）', () => {
  const { b } = plateRig();
  const audit = auditTracePlacements({ builder: b, catalog, trace: plateTrace(), constraints: STEP_DOC });
  assert.equal(audit.ok, true, JSON.stringify(audit.rows.filter((r) => !r.ok)));
  assert.equal(audit.parts, 2);
  assert.equal(audit.firstDriftedStep, null);
  const plate = audit.rows.find((r) => r.id === 'plate');
  assert.deepEqual(plate.checks, { parent: 'ok', interfaceKinds: 'ok', orientation: 'ok', engagement: 'ok', page: 'ok' });
  assert.equal(plate.fallback, null, '第一档就落位不应报降档');
});

test('[GA-6] 反例·扣合数：契约要求 4 点、实际只有 2 点 → engagement drift，首个漂移步=2', () => {
  const { b } = plateRig();
  const audit = auditTracePlacements({ builder: b, catalog, trace: plateTrace({ minEngaged: 4 }), constraints: STEP_DOC });
  assert.equal(audit.ok, false);
  assert.equal(audit.firstDriftedStep, 2);
  const plate = audit.rows.find((r) => r.id === 'plate');
  assert.equal(plate.checks.engagement, 'drift');
  assert.match(plate.drift.join(' '), /engaged:2<4/);
});

test('[GA-7] 反例·父件：实际扣在 base 上、契约点名 other → parent drift 且列出实际与点名集合', () => {
  const { b } = plateRig();
  const trace = plateTrace();
  // 契约点名另一个父件（fixture 里的真实件，避免"父件不存在"把原因盖成 missing）
  b.add('3001', 0, { at: [0, 9, 0], step: 1, id: 'other' });
  trace[1].requested = { ...trace[1].requested, parents: ['other'] };
  trace[1].attempts[0].contract = { ...trace[1].attempts[0].contract, parents: ['other'] };
  const audit = auditTracePlacements({ builder: b, catalog, trace, constraints: STEP_DOC });
  const plate = audit.rows.find((r) => r.id === 'plate');
  assert.equal(plate.checks.parent, 'drift');
  assert.match(plate.drift.join(' '), /parent:base∉\[other\]/);
});

test('[GA-8] 反例·接口 kind：契约要求 side 凸点、实际是 top → interfaceKinds drift', () => {
  const { b } = plateRig();
  const trace = plateTrace();
  trace[1].requested = { ...trace[1].requested, requireStudKinds: ['side'] };
  trace[1].attempts[0].contract = { ...trace[1].attempts[0].contract, requireStudKinds: ['side'] };
  const audit = auditTracePlacements({ builder: b, catalog, trace, constraints: STEP_DOC });
  const plate = audit.rows.find((r) => r.id === 'plate');
  assert.equal(plate.checks.interfaceKinds, 'drift');
  assert.match(plate.drift.join(' '), /kinds:parent=top\(\["side"\]\)/);
});

test('[GA-9] 反例·朝向：把实例的 up 改坏 → orientation drift（判据来自锚点 dir，不是自证）', () => {
  const { b } = plateRig();
  // 真实 3023b 顶面扣合时 up='+y'；改成 '-y' 后 snap 关系仍在，但朝向与锚点不符。
  const p = b.getPart('plate');
  assert.equal(p.up, '+y');
  const marker = { ...p, up: '-y' };
  const fake = {
    ...b,
    getPart: (id) => (id === 'plate' ? marker : b.getPart(id)),
  };
  const audit = auditTracePlacements({ builder: fake, catalog, trace: plateTrace(), constraints: STEP_DOC });
  const plate = audit.rows.find((r) => r.id === 'plate');
  assert.equal(plate.checks.orientation, 'drift');
  // 注意：改 up 会连带把子件受体 dir 也翻成 -y，所以判据里两侧都会偏离锚点 dir ——
  // 报错文案必须锚定在**父件锚点**上（anchor.dir 固定为目录里的真实 +y），这才不是自证。
  assert.match(plate.drift.join(' '), /anchor\.dir:\+y/);
  assert.match(plate.drift.join(' '), /^up:-y/);
});

test('[GA-10] 反例·页面：页号或页面 sha256 与 constraints 不符 → page drift（防挪步/挪页）', () => {
  const { b } = plateRig();
  const wrongPage = auditTracePlacements({ builder: b, catalog, trace: plateTrace({ page: 7 }), constraints: STEP_DOC });
  assert.equal(wrongPage.rows.find((r) => r.id === 'plate').checks.page, 'drift');
  assert.match(wrongPage.rows.find((r) => r.id === 'plate').drift.join(' '), /page:7≠6/);

  const wrongSha = auditTracePlacements({ builder: b, catalog, trace: plateTrace({ pageSha256: 'c'.repeat(64) }), constraints: STEP_DOC });
  assert.equal(wrongSha.rows.find((r) => r.id === 'plate').checks.page, 'drift');
  assert.match(wrongSha.rows.find((r) => r.id === 'plate').drift.join(' '), /pageSha256/);
});

test('[GA-11] 反例·父件被上游删掉：parent-missing-in-builder 必须报出（不能当作已通过）', () => {
  const { b } = plateRig();
  const trace = plateTrace();
  b.remove('plate');   // 模拟后来被回滚/改名的实例
  const audit = auditTracePlacements({ builder: b, catalog, trace, constraints: STEP_DOC });
  assert.equal(audit.ok, false);
  const plate = audit.rows.find((r) => r.id === 'plate');
  assert.match(plate.drift.join(' '), /part-missing-in-builder/);
});

test('[GA-12] 降档可见：第二档契约胜出时 fallback 必须带出首选父件与首选门槛', () => {
  const { b } = plateRig();
  const trace = plateTrace();
  trace[1].settledTier = 1;
  trace[1].attempts = [
    { ok: false, contract: { parents: ['other'], requireStudKinds: ['side'], minEngaged: 4 } },
    { ok: true, contract: { parents: ['base'], requireStudKinds: ['top'], requireReceptorKinds: ['antistud'], minEngaged: 2 } },
  ];
  const audit = auditTracePlacements({ builder: b, catalog, trace, constraints: STEP_DOC });
  const plate = audit.rows.find((r) => r.id === 'plate');
  assert.equal(plate.ok, true, '胜出档自身仍必须满足，降档不等于几何错');
  assert.equal(plate.settledTier, 1);
  assert.ok(plate.fallback, '必须报出降档');
  assert.deepEqual(plate.fallback.primaryParents, ['other']);
  assert.equal(plate.fallback.primaryMinEngaged, 4);
  assert.equal(plate.fallback.actualMinEngaged, 2);
  assert.equal(plate.fallback.actualParent, 'base');
});

test('[GA-13] 显式 at 件：at 与请求不一致 → drift；一致 → ok（基座 / 车外地面件的唯一两种形态）', () => {
  const { b } = plateRig();
  const trace = plateTrace();
  trace[0].attempts[0].contract = { at: [0, 3, 0] };   // 请求写在别处
  const bad = auditTracePlacements({ builder: b, catalog, trace, constraints: STEP_DOC });
  assert.match(bad.rows.find((r) => r.id === 'base').drift.join(' '), /at:\[0,0,0\]≠\[0,3,0\]/);

  const good = auditTracePlacements({ builder: b, catalog, trace: plateTrace(), constraints: STEP_DOC });
  assert.equal(good.rows.find((r) => r.id === 'base').ok, true);
});

test('[GA-14] 轴向接口（pin/axle）按同轴判朝向，不要求 up === 锚点 dir（真实 18892 ↔ 11208）', () => {
  const b = createBuilder({ catalog, meta: { name: 'axial-rig' } });
  b.add('28324', 15, { at: [0, 0, 0], step: 1, id: 'chassis' });
  const axle = b.tryAdd('18892', 0, {
    on: 'chassis', under: true, requireStudKinds: ['top'], requireReceptorKinds: ['antistud'],
    minEngagedConnectors: 2, rot: 90, step: 2, id: 'axle',
  });
  assert.equal(axle.ok, true, axle.message);
  const pins = partConnectors(axle.part, catalog.parts['18892']).studs.filter((s) => s.kind === 'pin');
  assert.ok(pins.length >= 1, '18892 应提供 pin');
  // 轴向接口必须用 findCandidates 求解 up（销沿 ±z，轮盘 up 不必等于 dir）——
  // 这正是「显式 on+stud+receptor 分支不读接口筛选」的坑，写死 up: '+y' 会 snap 失败。
  const cands = b.findCandidates('11208', {
    on: 'axle', requireStudKinds: ['pin'], requireReceptorKinds: ['axle'], minEngagedConnectors: 1,
  });
  assert.ok(cands.length > 0, '轮辋必须在 pin 上找到候选');
  const cand = cands.find((c) => c.up !== pins[0].dir) ?? cands[0];
  const rim = b.tryAdd('11208', 71, {
    on: 'axle', stud: cand.stud, receptor: cand.receptor, rot: cand.rot, up: cand.up,
    requireStudKinds: ['pin'], requireReceptorKinds: ['axle'], minEngagedConnectors: 1, step: 3, id: 'rim',
  });
  assert.equal(rim.ok, true, rim.message);
  // 真实几何下轮辋的 up 可能不等于 pin 的 dir（销沿 ±z，轮盘 up 沿 ±y），这正是轴向接口的常态。
  const rimPart = b.getPart('rim');
  assert.notEqual(rimPart.up, pins[0].dir, 'fixture 自检：本轮必须落在「up ≠ 锚点 dir」的轴向姿态上，否则测不到该分支');
  const trace = [
    { step: 2, page: 6, pageSha256: 'b'.repeat(64), part: '18892', color: 0, settledTier: 0, status: 'placed',
      requested: { parents: ['chassis'], under: true, requireStudKinds: ['top'], requireReceptorKinds: ['antistud'], minEngaged: 2 },
      attempts: [{ ok: true, contract: { parents: ['chassis'], under: true, requireStudKinds: ['top'], requireReceptorKinds: ['antistud'], minEngaged: 2 } }],
      actual: { id: 'axle' } },
    { step: 99, page: 6, pageSha256: 'b'.repeat(64), part: '11208', color: 71, settledTier: 0, status: 'placed',
      requested: { parents: ['axle'], requireStudKinds: ['pin'], requireReceptorKinds: ['axle'], minEngaged: 1 },
      attempts: [{ ok: true, contract: { parents: ['axle'], requireStudKinds: ['pin'], requireReceptorKinds: ['axle'], minEngaged: 1 } }],
      actual: { id: 'rim' } },
  ];
  const doc = { steps: [{ step: 2, page: 6, pageSha256: 'b'.repeat(64) }] };
  const audit = auditTracePlacements({ builder: b, catalog, trace, constraints: doc });
  const rimRow = audit.rows.find((r) => r.id === 'rim');
  assert.equal(rimRow.checks.orientation, 'ok', `轴向接口不得按 up===dir 判：${rimRow.drift.join(' ')}`);
  assert.equal(rimRow.checks.interfaceKinds, 'ok');
  assert.equal(rimRow.checks.engagement, 'ok');
  // 第 2 条（step 99）不在 constraints 里 → page 记 no-step，不判失败
  assert.equal(rimRow.checks.page, 'no-step');
  assert.equal(rimRow.ok, true);
});

// ---------------------------------------------------------------- ④ 按印刷步停在首次失败

test('[GA-15] 停点 = 最早失败印刷步：同一步 4 件先全部尝试，停点后不再请求后续步', () => {
  // 真实切片：Step14 的 4× 50745 里第 4 件在目录契约下确实无解（实跑 no-valid-interface）。
  // 闸门必须停在 Step14，而不是更晚的 Step16 才停。
  const E = makeEngine({ catalog, constraints, throughStep: 15, stopAtFirstFailedStep: true });
  const plan = buildPlan(E);
  assert.equal(plan.gated, true, '必须报「按步停」而不是静默返回');
  assert.equal(plan.stopStep, 14, `停点应为最早的失败步 14，实际 ${plan.stopStep}`);
  assert.deepEqual(plan.failedParts.map((p) => p.part), ['50745']);
  assert.equal(plan.failedParts[0].code, 'no-valid-interface');

  // 同一步的 4 件都被尝试过（3 件落位 + 1 件失败），不是「第一件失败就停」
  const step14 = E.trace.filter((t) => t.step === 14);
  assert.equal(step14.length, 4, `Step14 的 4 件必须都尝试，实际 ${step14.length}`);
  assert.equal(step14.filter((t) => t.status === 'placed').length, 3);

  // 停点之后一个落位请求都不许再出现
  const maxPlacedStep = Math.max(...E.trace.filter((t) => t.status === 'placed').map((t) => t.step));
  assert.equal(maxPlacedStep, 14, '停点步内的成功件保留；更晚步骤不得再落位');
  assert.deepEqual([...new Set(E.trace.map((t) => t.step))].filter((s) => s > 14), [],
    '停点之后不得出现任何 trace 条目');
});

test('[GA-16] 默认（不按步停）仍然走完全程取最大诊断：失败件不阻断后续步骤', () => {
  const E = makeEngine({ catalog, constraints, throughStep: 20, stopAtFirstFailedStep: false });
  const plan = buildPlan(E);
  assert.equal(plan.gated, undefined, '默认模式没有闸门');
  const failedSteps = [...new Set(E.trace.filter((t) => t.status === 'failed').map((t) => t.step))];
  assert.ok(failedSteps.includes(14), '默认模式下 Step14 仍应失败并记录');
  const laterPlaced = E.trace.filter((t) => t.status === 'placed' && t.step > 14);
  assert.ok(laterPlaced.length > 0, '默认模式必须继续落位更晚步骤（诊断量换完整性）');
});

test('[GA-17] 原子模式：停点那一步整步回滚，trace 保留并逐件标 rolledBack', () => {
  const E = makeEngine({ catalog, constraints, throughStep: 15, stopAtFirstFailedStep: true, atomicSteps: true });
  const plan = buildPlan(E);
  assert.equal(plan.gated, true);
  assert.equal(plan.stopStep, 14);
  assert.ok(plan.rolledBack, '原子模式必须回报滚结果');
  // Step14 的 3 件已落位件被回滚；模型最高步降回 13
  assert.deepEqual(plan.rolledBack.removed.sort(), ['arch1', 'arch2', 'arch3']);
  const model = E.b.model();
  assert.equal(Math.max(...model.parts.map((p) => p.step)), 13, '模型必须恰好停在最后一个完全成功的印刷步');
  for (const id of ['arch1', 'arch2', 'arch3']) {
    assert.equal(E.b.getPart(id), null, `${id} 必须已从 builder 移除`);
    const traceEntry = E.trace.find((t) => t.actual?.id === id);
    assert.equal(traceEntry.rolledBack, true, `${id} 的 trace 必须保留并标 rolledBack`);
    assert.equal(traceEntry.status, 'placed', '回滚不得把原状态改写成 failed（那是伪造证据）');
  }
  // 失败证据必须仍在
  assert.ok(E.trace.some((t) => t.step === 14 && t.status === 'failed'));
});

test('[GA-18] 回滚过的 trace 不参与对账（模型里没有的件不能被当成现存落位）', () => {
  const E = makeEngine({ catalog, constraints, throughStep: 15, stopAtFirstFailedStep: true, atomicSteps: true });
  buildPlan(E);
  const audit = auditTracePlacements({ builder: E.b, catalog: E.catalog, trace: E.trace, constraints });
  assert.equal(audit.ok, true, JSON.stringify(audit.rows.filter((r) => !r.ok)));
  assert.equal(audit.rows.some((r) => r.step === 14), false, 'Step14 整步回滚后不应留对账行');
  assert.equal(audit.rows.some((r) => r.step === 13), true, 'Step13 及更早必须仍在');
});

test('[GA-19] 局部切片对账：Step1-13 无降档、无漂移（真实目录，21 件全部第一档落位）', () => {
  const E = makeEngine({ catalog, constraints, throughStep: 13 });
  buildPlan(E);
  const audit = auditTracePlacements({ builder: E.b, catalog: E.catalog, trace: E.trace, constraints });
  assert.equal(audit.ok, true, JSON.stringify(audit.rows.filter((r) => !r.ok).slice(0, 4)));
  assert.equal(audit.parts, E.b.parts().length, '每条 placed trace 都应有一行对账');
  assert.deepEqual(audit.rows.filter((r) => r.fallback), [], 'Step1-13 不应有任何降档记录');
});

test('[GA-20] 切片边界：失败恰在切片最后一步时仍须停在该步（不靠「下一次请求」推进前沿）', () => {
  // throughStep=14：Step14 的第 4 件失败，后面没有任何请求能推进前沿——
  // 若只在 enterStep 里判停，这里会静默变成「正常结束的切片」。
  const E = makeEngine({ catalog, constraints, throughStep: 14, stopAtFirstFailedStep: true });
  const plan = buildPlan(E);
  assert.equal(plan.gated, true, '切片最后一步失败也必须报停点');
  assert.equal(plan.stopStep, 14);
  assert.ok(!plan.limited, '停点分支不得同时被标成「按切片截断」');
  assert.equal(E.trace.filter((t) => t.step === 14).length, 4, '同一步 4 件仍须全部尝试');

  // 反例：throughStep=13 时 Step14 尚未开始，不得凭空报停点
  const clean = makeEngine({ catalog, constraints, throughStep: 13, stopAtFirstFailedStep: true });
  const cleanPlan = buildPlan(clean);
  assert.equal(cleanPlan.gated, undefined, '切片内无失败时不得报停点');
  assert.equal(cleanPlan.limited, true, '正常按切片截断');
});

test('[GA-21] 静态守卫：generateModel 的姿态分支必须走 E.b（裸 b 在 generateModel 作用域里不存在）', () => {
  // 这是原 :1180 崩溃点的回归守卫：不需要运行整车生成器，直接检查源码里
  // 「generateModel 函数体」不含裸 b.getPart / 裸 b.model / 裸 b.parts，且姿态诊断走导出函数。
  const src = fs.readFileSync(path.join(ROOT, 'scripts/gen-60239-manual-v2.mjs'), 'utf8');
  const start = src.indexOf('export function generateModel');
  assert.ok(start > 0, '必须能找到 generateModel');
  const body = src.slice(start);
  // 去掉注释行与块注释，避免文档里的「历史 bug」示例被误判
  const code = body.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  for (const pat of [/(^|[^.\w$])b\.getPart\(/m, /(^|[^.\w$])b\.model\(\)/m, /(^|[^.\w$])b\.parts\(\)/m]) {
    assert.equal(pat.test(code), false, `generateModel 内不得出现裸 b 调用：${pat}`);
  }
  assert.match(code, /poseAmbiguityFromBuilder\(E\.b, E\.trace\)/, '姿态诊断必须显式传 E.b');
  assert.match(code, /auditTracePlacements\(\{\s*builder: E\.b,/, '逐印刷步对账必须显式传 E.b');
});
