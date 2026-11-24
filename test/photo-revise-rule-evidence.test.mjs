// S04/S05：逐规则证据门控（AC-02）。
//
// 这个文件的核心主张只有一条：**每条规则按自己需要的证据放行**，
// 而不是用「有没有 rendered diagnosis」一刀切。
//
// 夹具来源（都不是手捏的数据）：
//   · `test/fixtures/optimize/cottage.waist.thin.brick.json`
//     = examples/cottage.brick.json 删掉中层外圈 30 件 + 把剩余 3004 换成 3023（以板代砖）
//   · `test/fixtures/optimize/diagnose.render.waist.slim.json`
//     = 对上面那份模型跑真实 `convert-diagnose`（渲染口径）后，
//       只保留规则判定所需字段（layerProfile / prescriptions / orthoHole / symmetryDiagnosis）
//   · `test/fixtures/optimize/diagnose.norender.slim.json`
//     = 对扰动模型跑真实默认诊断（`--no-render`）后的同口径裁剪
//
// 为什么允许裁剪诊断：诊断里的 silhouette 逐行像素对规则判定没有作用，完整文件 ~580KB。
// 裁剪只删字段、不改数值——被断言的每个数字都来自真实运行的诊断结果。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { compilePrescriptionsToActions, reviseFromDiagnosis, buildRevisionState, partitionModelModules } from '../src/core/photo-revise.js';
import { mergeCatalogParts } from '../src/core/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));
const cat = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};
const waistModel = readJSON('test/fixtures/optimize/cottage.waist.thin.brick.json');
const diagRender = readJSON('test/fixtures/optimize/diagnose.render.waist.slim.json');
const diagNoRender = readJSON('test/fixtures/optimize/diagnose.norender.slim.json');
const fixtureSpare = () => [
  { part: '3004', color: 4, qty: 8 }, { part: '3004', color: 15, qty: 8 },
  { part: '3005', color: 4, qty: 8 }, { part: '3005', color: 15, qty: 8 },
];

const report = (plan) => Object.fromEntries(plan.ruleReport.map((r) => [r.rule, r]));

test('S04 夹具自检：真实诊断里确实存在超过阈值的层厚差与宽度差', () => {
  const bands = diagRender.layerProfile.profile;
  const thick = bands.filter((b) => Math.abs(b.thicknessMismatch) >= 0.18);
  const wide = bands.filter((b) => Math.abs(b.deltaStuds) >= 0.8);
  assert.ok(thick.length >= 2, `渲染诊断应有 ≥2 个层厚超阈值层带，实际 ${thick.length}`);
  assert.ok(wide.length >= 1, `渲染诊断应有 ≥1 个宽度差超阈值层带，实际 ${wide.length}`);
  // no-render 诊断必须没有渲染口径宽度（这正是 R1/R2 曾被误放行的原因）
  const noRenderBands = diagNoRender.layerProfile.profile;
  assert.ok(noRenderBands.every((b) => !(Number(b.modelMeanRelWidth) > 0)),
    'no-render 诊断的 modelMeanRelWidth 必须全为 0');
});

test('S04 同一模型：no-render 下 R1/R2 不可执行，渲染口径下可执行（不是一刀切）', () => {
  const opts = { isolateSafeModules: true, maxActions: 24, allowCantileverAdjust: true };

  const noRenderPlan = compilePrescriptionsToActions(waistModel, diagNoRender, cat, opts);
  const nr = report(noRenderPlan);
  assert.equal(nr.R1.evidencePresent, false, 'no-render 下 R1 不应声称有层厚证据');
  assert.equal(nr.R1.executable, false);
  assert.ok(nr.R1.reasons.includes('skipped:no-render-thickness'), JSON.stringify(nr.R1.reasons));
  assert.equal(nr.R2.evidencePresent, false, 'no-render 下 R2 不应声称有宽度证据');
  assert.equal(nr.R2.executable, false);
  assert.ok(nr.R2.reasons.includes('skipped:no-render-thickness'), JSON.stringify(nr.R2.reasons));
  assert.equal(noRenderPlan.actions.length, 0, 'no-render 下不得产出任何动作');

  const renderPlan = compilePrescriptionsToActions(waistModel, diagRender, cat, opts);
  const rd = report(renderPlan);
  assert.equal(rd.R1.evidencePresent, true, '渲染口径下 R1 应看到层厚证据');
  assert.equal(rd.R1.executable, true);
  assert.ok(rd.R1.actions > 0, `渲染口径下 R1 应产出动作，实际 ${rd.R1.actions}`);
  assert.equal(rd.R2.evidencePresent, true, '渲染口径下 R2 应看到宽度差证据');
  assert.equal(rd.R2.executable, true);
  // R4 需要正交图孔洞证据；cottage 没有中央孔洞 → 必须如实不可执行
  assert.equal(rd.R4.evidencePresent, false);
  assert.equal(rd.R4.executable, false);
});

test('S05 R1 在真实诊断上产出动作；结构不通过时被 post-validate 拒绝且模型零改动', () => {
  // 前置：渲染口径下 R1 必须产出动作（这是「接线真的打开了」的最小证据）。
  const dryRun = compilePrescriptionsToActions(waistModel, diagRender, cat, { isolateSafeModules: true, maxActions: 24 });
  const r1Actions = dryRun.actions.filter((a) => String(a.id || '').startsWith('r1-'));
  assert.ok(r1Actions.length > 0, '前置：渲染口径下 R1 应产出动作');
  for (const a of r1Actions) {
    const target = waistModel.parts.find((p) => p.id === a.target.partInstanceId);
    // 换件必须是严格同足印对：3004(1×2 砖) ↔ 3023(1×2 板)，且颜色/位置不变
    assert.ok(['3004', '3023'].includes(target.part), `R1 目标必须是严格足印件：${target.part}`);
    assert.ok(['3004', '3023'].includes(a.repair.replacePartId));
    assert.notEqual(a.repair.replacePartId, target.part, '必须是真实换件号');
    assert.equal(a.op, 'replace');
  }

  // 备件按**实际目标件号 + 实例自身颜色**配（不能猜颜色，否则会被库存硬约束拒绝）。
  const need = new Map();
  for (const a of r1Actions) {
    const target = waistModel.parts.find((p) => p.id === a.target.partInstanceId);
    const key = `${a.repair.replacePartId}|${target.color}`;
    need.set(key, (need.get(key) || 0) + 1);
  }
  const spare = [...need].map(([k, qty]) => {
    const [part, color] = k.split('|');
    return { part, color: Number(color), qty };
  });

  const pre = buildRevisionState(waistModel, cat, { spare });
  const res = reviseFromDiagnosis(waistModel, diagRender, cat, {
    spare, diagnosis: diagRender, isolateSafeModules: true, maxActions: 24,
    ...(pre.ok ? { expectedStateHash: pre.stateHash, expectedInventoryDigest: pre.inventoryDigest } : {}),
  });

  // 这条夹具的模型本身是「被挖空中层」的畸形体：换件后结构不通过是**正确**结果。
  // 关键是两种结局都必须自洽，不能出现「改了模型却说没改」或「没改成却写回」。
  if (res.changed > 0) {
    const sw = res.applied.filter((a) => String(a.actionId || '').startsWith('r1-'));
    assert.ok(sw.length > 0);
    for (const a of sw) {
      const before = waistModel.parts.find((p) => p.id === a.target.partInstanceId);
      const after = res.model.parts.find((p) => p.id === a.target.partInstanceId);
      assert.notEqual(before.part, after.part, '换件必须真的换件号');
      assert.deepEqual(after.at, before.at, 'R1 不得移动零件位置');
      assert.equal(after.color, before.color, 'R1 不得改颜色');
    }
  } else {
    assert.equal(res.status, 'rejected', `没改动时状态必须是 rejected，实际 ${res.status}`);
    assert.ok(res.rejected.length > 0, '被拒必须给出原因');
    assert.ok(res.rejected.every((r) => r.code === 'rejected-postvalidate'),
      `这次应因结构后验失败被拒：${JSON.stringify(res.rejected.map((r) => r.code))}`);
    assert.equal(res.model.parts.length, waistModel.parts.length, '被拒时不得增删零件');
    for (const p of waistModel.parts) {
      const same = res.model.parts.find((x) => x.id === p.id);
      assert.equal(same.part, p.part, `被拒后 ${p.id} 的件号不得改变`);
    }
  }
});

test('S05 R2 的开关必须显式传：不传 allowCantileverAdjust 时 R2 不启用（也不会被伪造 deltaStuds 触发）', () => {
  const off = compilePrescriptionsToActions(waistModel, diagRender, cat, { isolateSafeModules: true, maxActions: 24 });
  const on = compilePrescriptionsToActions(waistModel, diagRender, cat, { isolateSafeModules: true, maxActions: 24, allowCantileverAdjust: true });
  // 未启用时 R2 不进入活跃规则集，因此 ruleReport 里没有它——这本身就是「不启用」的如实表达，
  // 不能为了好断言而伪造一条 enabled=false 的记录。
  assert.equal(report(off).R2, undefined, '未开启时 R2 不应出现在活跃规则报告里');
  assert.equal(off.rules.includes('R2'), false, 'rules 列表不应包含 R2');
  assert.equal(off.actions.filter((a) => a.op === 'adjust-span').length, 0, '未开启时不得产出 adjust-span');

  assert.equal(report(on).R2.enabled, true);
  assert.ok(on.rules.includes('R2'));
  // 开启后是否产出动作取决于层带内有没有 1×N 悬臂，这里只要求「有证据 + 可执行」
  assert.equal(report(on).R2.evidencePresent, true);
  assert.equal(report(on).R2.executable, true);
});

test('S05 逐规则预算：单条规则不得吃光全局预算，后续规则仍能轮到自己', () => {
  // 小预算下，R1 与 R3 都应拿到机会（R3 需要 diffReport）
  const diffReport = {
    photos: [{ id: 'flat_0', degraded: false, structuralGate: { passed: true },
      attribution: { colorMismatchParts: [{ part: waistModel.parts[0].id, count: 900, targetColorClass: '红', targetColorPurity: 0.99 }] } }],
  };
  const plan = compilePrescriptionsToActions(waistModel, diagRender, cat, {
    isolateSafeModules: true, allowCantileverAdjust: true, diffReport, maxActions: 4,
  });
  assert.ok(plan.budget && plan.budget.perRule, '必须给出逐规则预算');
  for (const [rule, cap] of Object.entries(plan.budget.perRule)) {
    assert.ok(cap >= 1, `${rule} 的逐规则上限至少 1，实际 ${cap}`);
    assert.ok(plan.budget.used[rule] <= cap, `${rule} 用量 ${plan.budget.used[rule]} 超过上限 ${cap}`);
  }
  assert.ok(plan.actions.length <= 4, '全局 maxActions 必须仍然生效');
});

test('S04 敏感模块隔离：机关/SNOT 件不得被 R1 换件', () => {
  const partition = partitionModelModules(waistModel);
  assert.ok(partition.sensitivePartIds.length > 0, 'cottage 含 removable/hinge 模块，应识别出敏感件');
  const plan = compilePrescriptionsToActions(waistModel, diagRender, cat, { isolateSafeModules: true, maxActions: 24 });
  const sensitive = new Set(partition.sensitivePartIds);
  for (const a of plan.actions) {
    assert.equal(sensitive.has(a.target.partInstanceId), false,
      `动作 ${a.id} 指向敏感件 ${a.target.partInstanceId}`);
  }
});
