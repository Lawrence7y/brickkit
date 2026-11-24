// W7 诊断驱动的有限自动修订（src/core/photo-revise.js）契约测试。
//
// 覆盖 docs/development-photo-loop-plan.md §7.6 的 7 条验收 + 本任务追加的正反例：
//   - R1 只接受渲染口径（modelMeanRelWidth > 0）；no-render 处方一律 skipped
//   - 输出的动作只有 replace/detach，绝不含 at/rot/candidateId（不手算坐标、不新增件）
//   - 正例：一条 replace 提交后 0E/0W；两条串行时第二条用第一条之后的 hash
//   - 反例：伪造 stateHash / 旧模型版本 / 库存为空 / 缺目标件库存 / 穿模 / 悬空 / SNOT / 机关
//   - 反例：R4 只删「整块足印落在孔洞内」的板，且不穿透开挖
//   - 失败回退：被拒绝的动作不改变返回的 model 字节，也不消耗库存
//
// 所有夹具都是内存模型 + 真实目录（catalog/parts-ldraw.json + catalog/parts.json），
// 不读照片、不渲染、不写盘。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import {
  REVISE_PROTOCOL,
  THICKNESS_THRESHOLD,
  STRICT_FOOTPRINT_PAIRS,
  strictFootprintPairs,
  modelRevisionHash,
  deriveInventory,
  buildRevisionState,
  compilePrescriptionsToActions,
  applyRevisionActions,
  reviseFromDiagnosis,
  summarizeRevision,
  planHashOf,
  revalidatePlanActions,
  inventoryDigest,
  assertMergedCatalog,
  RULES,
} from '../src/core/photo-revise.js';

const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

const clone = (v) => JSON.parse(JSON.stringify(v));

/** 零件构造器：默认朝上、非 SNOT、step 1，与 builder 产出的 0.2 形状一致 */
const P = (id, part, color, at, extra = {}) => ({
  id, part, color, at, rot: 0, up: '+y', snot: 0, step: 1, ...extra,
});
const model = (...parts) => ({ format: 'brickbuild', version: '0.2', parts });

/** 受控层厚诊断：band 2 覆盖 y=[1,2]，数值可控；这是「渲染口径」的等价夹具 */
const thicknessDiagnosis = (v, over = {}) => ({
  layerProfile: {
    bands: 5,
    profile: [{
      band: 2,
      yPlates: [1, 2],
      thicknessMismatch: v,
      photoMeanRelWidth: 0.75,
      modelMeanRelWidth: over.modelMeanRelWidth ?? 0.45,
      parts: [],
    }],
  },
  prescriptions: [{
    band: 2,
    layerRange: [1, 2],
    thicknessMismatch: v,
    issue: over.issue ?? `高度层 [1..2] plates 层厚失配 ${v}`,
  }],
});

/** 受控孔洞诊断：6×6 底座中心 (3,3)，孔洞 34% × 34% */
const holeDiagnosis = (wFrac = 0.34, hFrac = 0.34) => ({
  layerProfile: { bands: 5, profile: [] },
  prescriptions: [],
  orthoHole: {
    center: { present: true, wFrac, hFrac, areaRatio: 0.11, source: 'top-fixture' },
    top: { present: true, photoId: 'top-fixture' },
    bottom: { present: false, reason: 'no-ortho-photo' },
  },
});

/** 8 块 2×2 包围、中心留空的 6×6 环 + 可选中心板 */
const ringModel = (withCenter) => {
  const parts = [P('p1', '3958', 15, [0, 0, 0])];
  const cells = [[0, 0], [2, 0], [4, 0], [0, 2], [4, 2], [0, 4], [2, 4], [4, 4]];
  cells.forEach(([x, z], i) => parts.push(P(`p${i + 2}`, '3022', 15, [x, 1, z])));
  if (withCenter) parts.push(P('pc', '3022', 15, [2, 1, 2]));
  return model(...parts);
};

const okValidate = (m) => {
  const r = validate(m, cat, { seamAudit: true, motionAudit: true });
  assert.deepEqual(r.errors, [], `夹具基线必须 0 error，实际 ${r.errors.map((e) => e.code).join(',')}`);
  assert.deepEqual(r.warnings, [], `夹具基线必须 0 warning，实际 ${r.warnings.map((w) => w.code).join(',')}`);
};

/* ---------------------------------------------------------------- 常量与严格同足印表 */

test('[W7] 协议常量与白名单：只含 R1/R4，层厚门槛 0.18', () => {
  assert.equal(REVISE_PROTOCOL, 'photo-revise@1.0.0');
  assert.equal(THICKNESS_THRESHOLD, 0.18);
  assert.deepEqual(RULES, ['R1', 'R4']);
});

test('[W7] 严格同足印表：真实目录核验出 14 对，且变体件（2877/3065/30136/52107/98283）不混入', () => {
  const pairs = strictFootprintPairs(cat);
  assert.equal(pairs.pairCount, 14, '计划 §7.2(b) 的 14 对严格形必须全部在目录中成立');
  assert.deepEqual(pairs.dropped, [], '真实目录不应丢弃任何一对');
  assert.equal(pairs.brickToPlate.get('2x4'), '3020');
  assert.equal(pairs.plateToBrick.get('2x4'), '3001');
  // 变体件必须无法通过严格形：名字不是逐字 `Brick W x D`
  for (const variant of ['2877', '3065', '30136', '52107', '98283']) {
    const def = cat.parts[variant];
    assert.ok(def, `夹具前提：目录里应有变体件 ${variant}`);
    const key = def.name.match(/^Brick (\d+) x (\d+)$/);
    assert.equal(key, null, `${variant} 的名字「${def.name}」不得匹配严格形`);
  }
  // 严格对表不得把变体件当作任何足印的替身
  const allTargets = new Set([...pairs.brickToPlate.values(), ...pairs.plateToBrick.values()]);
  for (const variant of ['2877', '3065', '30136', '52107', '98283']) {
    assert.ok(!allTargets.has(variant), `${variant} 不得出现在严格换件表里`);
  }
  assert.equal(STRICT_FOOTPRINT_PAIRS.length, 14);
});

test('[W7] 严格同足印表：目录缺件时丢弃该对并给原因，不退化成近似匹配', () => {
  const partial = { parts: { 3001: cat.parts['3001'] } };
  const pairs = strictFootprintPairs(partial);
  assert.equal(pairs.pairCount, 0);
  assert.equal(pairs.dropped.length, 14);
  assert.ok(pairs.dropped.every((d) => typeof d.reason === 'string' && d.reason.length > 0));
});

/* ---------------------------------------------------------------- 编译：模型门禁 */

test('[W7] 模型门禁：SNOT 模型与含 mechanisms 的模型整体拒绝，不产出任何动作', () => {
  const snot = model(
    P('p1', '3031', 15, [0, 0, 0]),
    P('p2', '3020', 4, [0, 1, 0], { up: '+z' }),
  );
  const snotPlan = compilePrescriptionsToActions(snot, thicknessDiagnosis(0.3), cat, {});
  assert.deepEqual(snotPlan.gate, ['snot-model']);
  assert.deepEqual(snotPlan.actions, []);
  assert.equal(snotPlan.ok, false);

  const mech = model(P('p1', '3031', 15, [0, 0, 0]));
  mech.mechanisms = [{ id: 'm1', type: 'removable', parts: ['p1'], offset: [0, 1, 0] }];
  const mechPlan = compilePrescriptionsToActions(mech, thicknessDiagnosis(0.3), cat, {});
  assert.deepEqual(mechPlan.gate, ['mechanism-model']);
  assert.deepEqual(mechPlan.actions, []);

  // 机关模型里 orthoHole 也不再触发 R4
  const mechHolePlan = compilePrescriptionsToActions(mech, holeDiagnosis(), cat, {});
  assert.deepEqual(mechHolePlan.actions, []);
  assert.ok(mechHolePlan.skipped.some((s) => s.reason === 'mechanism-model'));
});

/* ---------------------------------------------------------------- 编译：R1 */

test('[W7] R1 正例：受控 +0.3 层厚 → ≥1 条 replace，动作不含 at/rot/candidateId', () => {
  const m = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('p2', '3020', 15, [0, 1, 0]),
    P('p3', '3001', 15, [0, 1, 2]),
  );
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  assert.ok(plan.actions.length >= 1, '应至少编译出一条 replace');
  assert.equal(plan.sourceModelHash, modelRevisionHash(m));
  for (const a of plan.actions) {
    assert.equal(a.op, 'replace');
    assert.ok(a.target && typeof a.target.partInstanceId === 'string');
    assert.equal(typeof a.repair?.replacePartId, 'string');
    assert.equal(typeof a.color, 'number');
    // 计划 §7.6-1：绝不允许携带手算位姿或候选 id
    for (const forbidden of ['at', 'rot', 'up', 'snot', 'candidateId', 'candidateHash']) {
      assert.equal(forbidden in a, false, `动作 ${a.id} 不得携带 ${forbidden}`);
    }
    assert.equal('at' in (a.target || {}), false);
  }
  // 方向正确：v>0（实拍更厚）→ 板换砖
  const act = plan.actions.find((a) => a.target.partInstanceId === 'p2');
  assert.ok(act, 'p2（2×4 板）应被选中');
  assert.equal(act.repair.replacePartId, '3001');
  // 层外零件（p1 在 y=0 层）不得被选中
  assert.equal(plan.actions.some((a) => a.target.partInstanceId === 'p1'), false);
});

test('[W7] R1 负方向：受控 -0.3 → 砖换板，且只换严格 Brick', () => {
  const m = model(
    P('p1', '3031', 15, [0, 0, 0]),
    P('p2', '3001', 15, [0, 1, 0]),
    P('p3', '3001', 15, [0, 1, 2]),
  );
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(-0.3), cat, {});
  assert.ok(plan.actions.length >= 1);
  for (const a of plan.actions) {
    assert.equal(a.repair.replacePartId, '3020');
  }
  assert.equal(plan.bands[0].direction, 'brick-to-plate');
});

test('[W7] R1 拒绝 no-render 口径：modelMeanRelWidth===0 → skipped / no-render-thickness，零动作', () => {
  // 与 out/handoff-v1/diagnose.v10.norender.json 的真实形状一致：v 全为正，但 modelMeanRelWidth 恒 0
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  for (const v of [0.732, 0.838, 0.876]) {
    const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(v, { modelMeanRelWidth: 0 }), cat, {});
    assert.deepEqual(plan.actions, [], `v=${v} 在 no-render 口径下不得产出动作`);
    assert.equal(plan.ok, false);
    const skip = plan.skipped.find((s) => s.rule === 'R1');
    assert.equal(skip.status, 'skipped');
    assert.equal(skip.reason, 'no-render-thickness');
  }
});

test('[W7] R1 阈值：|v| < 0.18 → skipped / thickness-below-threshold', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.179), cat, {});
  assert.deepEqual(plan.actions, []);
  assert.equal(plan.skipped[0].reason, 'thickness-below-threshold');
});

test('[W7] R1 无候选：层内只有圆件/无严格同足印件 → uncertain / no-eligible-parts，不猜替身', () => {
  // v10 的 -0.267 层实测全是圆件（3941/3062b），本夹具用 1×1 圆板占位
  const m = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('p2', '4032', 15, [2, 1, 2]),
  );
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(-0.3), cat, {});
  assert.deepEqual(plan.actions, []);
  const skip = plan.skipped.find((s) => s.band === 2);
  assert.ok(skip, '必须有 band 2 的跳过记录');
  assert.equal(skip.status, 'uncertain');
  assert.equal(skip.reason, 'no-eligible-parts');
  assert.equal(plan.bands[0].eligible, 0);
});

test('[W7] 编译是纯函数：不修改入参模型与诊断', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const d = thicknessDiagnosis(0.3);
  const mBefore = JSON.stringify(m);
  const dBefore = JSON.stringify(d);
  compilePrescriptionsToActions(m, d, cat, {});
  assert.equal(JSON.stringify(m), mBefore);
  assert.equal(JSON.stringify(d), dBefore);
});

/* ---------------------------------------------------------------- 编译：R4 */

test('[W7] R4 正例：center.present → 删孔口板；只删整块足印在孔内的板', () => {
  const m = ringModel(true);
  okValidate(m);
  const plan = compilePrescriptionsToActions(m, holeDiagnosis(), cat, {});
  assert.equal(plan.actions.length, 1, '孔洞中心只有一块 2×2 板');
  const act = plan.actions[0];
  assert.equal(act.op, 'detach');
  assert.equal(act.target.partInstanceId, 'pc');
  assert.equal(act.repair.detachNodeId, 'pc');
  for (const forbidden of ['at', 'rot', 'candidateId']) {
    assert.equal(forbidden in act, false);
  }
  // 托住孔洞的 6×6 底板（中心也是模型中心）绝不能被选中
  assert.equal(plan.actions.some((a) => a.target.partInstanceId === 'p1'), false,
    '6×6 底板中心等于模型中心，但足印不落在孔内，不能删');
  assert.equal(plan.attribution[act.id].rule, 'R4');
});

test('[W7] R4 判据是 center.present：只有 orthoHole.present 时 → skipped / hole-center-missing', () => {
  const m = ringModel(true);
  const diagnosis = {
    layerProfile: { bands: 5, profile: [] },
    prescriptions: [],
    orthoHole: { present: true },     // 旧形状：没有 center 结论
  };
  const plan = compilePrescriptionsToActions(m, diagnosis, cat, {});
  assert.deepEqual(plan.actions, []);
  const skip = plan.skipped.find((s) => s.rule === 'R4');
  assert.equal(skip.reason, 'hole-center-missing');
});

test('[W7] R4 center.present === false → 完全无动作、无跳过（不是缺陷）', () => {
  const m = ringModel(true);
  const diagnosis = {
    layerProfile: { bands: 5, profile: [] },
    prescriptions: [],
    orthoHole: { center: { present: false, reason: 'solid-center' } },
  };
  const plan = compilePrescriptionsToActions(m, diagnosis, cat, {});
  assert.deepEqual(plan.actions, []);
  assert.deepEqual(plan.skipped, []);
  assert.equal(plan.ok, false);
});

test('[W7] R4 无候选：孔洞区域没有整块足印的板 → uncertain / no-plate-in-hole-region', () => {
  const m = ringModel(false);   // 中心本来空着
  const plan = compilePrescriptionsToActions(m, holeDiagnosis(), cat, {});
  assert.deepEqual(plan.actions, []);
  const skip = plan.skipped.find((s) => s.rule === 'R4');
  assert.equal(skip.status, 'uncertain');
  assert.equal(skip.reason, 'no-plate-in-hole-region');
});

test('[W7] R4 不做穿透开挖：孔下还有更深的板 → 只删表面层并记 hole-depth-limited', () => {
  // 6×6 底座 + 中心 2×2 板（y=1）+ 中心 2×2 板（y=2）
  const m = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('pc1', '3022', 15, [2, 1, 2]),
    P('pc2', '3022', 15, [2, 2, 2]),
  );
  const plan = compilePrescriptionsToActions(m, holeDiagnosis(), cat, {});
  assert.equal(plan.actions.length, 1, '顶视孔只处理最顶那一层');
  assert.equal(plan.actions[0].target.partInstanceId, 'pc2');
  assert.ok(plan.skipped.some((s) => s.reason === 'hole-depth-limited'));
});

/* ---------------------------------------------------------------- 执行：正例 */

test('[W7] 执行正例：一条 replace 在正确 hash + 真实库存下通过严格验收，改动落地', () => {
  const m = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('p2', '3020', 15, [0, 1, 0]),
    P('p3', '3001', 15, [0, 1, 2]),
  );
  okValidate(m);
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const res = applyRevisionActions(m, cat, plan, { spare: [{ part: '3001', color: 15, qty: 1 }] });

  assert.equal(res.status, 'applied');
  assert.equal(res.changed, 1);
  assert.deepEqual(res.rejected, []);
  assert.equal(res.stateHashBefore, buildRevisionState(m, cat, { spare: [{ part: '3001', color: 15, qty: 1 }] }).stateHash,
    'stateHashBefore 必须等于按「当前模型 + 同一份库存」重算的值');
  assert.notEqual(res.stateHashAfter, res.stateHashBefore, '提交后 hash 必须变化');
  const after = res.model.parts.find((p) => p.id === 'p2');
  assert.equal(after.part, '3001', 'p2 应换成了 2×4 砖');
  assert.deepEqual(after.at, [0, 1, 0], '位姿必须原样保留');
  assert.equal(after.color, 15);

  const post = validate(res.model, cat, { seamAudit: true, motionAudit: true });
  assert.deepEqual(post.errors, []);
  assert.deepEqual(post.warnings, []);

  // 归因必须保留：哪条规则、哪个处方、哪个零件、换成什么
  const attribution = res.applied[0].attribution;
  assert.equal(attribution.rule, 'R1');
  assert.equal(attribution.nodeId, 'p2');
  assert.equal(attribution.fromPart, '3020');
  assert.equal(attribution.toPart, '3001');
  assert.ok(attribution.diagnosisIssue.includes('层厚'));
});

test('[W7] 执行正例：两条 replace 串行，第二条以第一条之后的 hash 提交', () => {
  const m = model(
    P('p1', '3031', 15, [0, 0, 0]),
    P('p2', '3020', 15, [0, 1, 0]),
    P('p3', '3020', 15, [0, 1, 2]),
  );
  okValidate(m);
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  assert.equal(plan.actions.length, 2);
  const res = applyRevisionActions(m, cat, plan, { spare: [{ part: '3001', color: 15, qty: 2 }] });
  assert.equal(res.status, 'applied');
  assert.equal(res.changed, 2);
  assert.deepEqual(res.rejected, []);
  // 第一条的 stateHashAfter 必须等于第二条的 stateHashBefore（同一库存链）
  assert.equal(res.applied[0].stateHashAfter, res.applied[1].stateHashBefore);
  assert.notEqual(res.applied[0].stateHashBefore, res.applied[1].stateHashBefore);
  assert.ok(res.model.parts.filter((p) => p.part === '3001').length === 2);
});

test('[W7] 执行正例：R4 删除孔口板后模型仍 0E/0W，且库存不被消耗', () => {
  const m = ringModel(true);
  okValidate(m);
  const diag = holeDiagnosis();
  const plan = compilePrescriptionsToActions(m, diag, cat, {});
  // R4 的孔口证据必须由诊断重新推导（审查 B2）：执行侧必须拿到 diagnosis。
  const res = applyRevisionActions(m, cat, plan, { diagnosis: diag });
  assert.equal(res.status, 'applied');
  assert.equal(res.changed, 1);
  assert.equal(res.model.parts.some((p) => p.id === 'pc'), false);
  const post = validate(res.model, cat, { seamAudit: true, motionAudit: true });
  assert.deepEqual(post.errors, []);
  assert.deepEqual(post.warnings, []);
  // detach 不占新件：库存里不能出现新的 consumed
  const consumed = (res.inventory || []).filter((i) => i.state === 'consumed');
  assert.deepEqual(consumed, []);
});

/* ---------------------------------------------------------------- 执行：伪造 hash / 旧版本 */

test('[W7] 反例：伪造 expectedStateHash → state-hash-mismatch，模型字节不变', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const res = applyRevisionActions(m, cat, plan, {
    spare: [{ part: '3001', color: 15, qty: 1 }],
    expectedStateHash: 'deadbeef'.repeat(8),
  });
  assert.equal(res.status, 'rejected');
  assert.equal(res.changed, 0);
  assert.ok(res.rejected.every((r) => r.code === 'state-hash-mismatch'));
  assert.equal(JSON.stringify(res.model), JSON.stringify(m), '被拒绝时返回的 model 必须与入参逐字节相同');
  assert.equal(res.stateHashAfter, res.stateHashBefore, '未提交时 before/after 必须一致');
});

test('[W7] 反例：伪造 correct 形状但不匹配的 hash（自证式 hash）→ 拒绝', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const real = buildRevisionState(m, cat, { spare: [{ part: '3001', color: 15, qty: 1 }] });
  assert.equal(real.ok, true);
  const forged = real.stateHash.replace(/^./, real.stateHash[0] === 'a' ? 'b' : 'a');
  const res = applyRevisionActions(m, cat, plan, {
    spare: [{ part: '3001', color: 15, qty: 1 }],
    expectedStateHash: forged,
  });
  assert.equal(res.status, 'rejected');
  assert.equal(res.rejected[0].code, 'state-hash-mismatch');
});

test('[W7] 反例：计划生成后模型被改（旧版本）→ stale-model-version', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  // 在计划与执行之间换掉 p2 的件号：几何语义变了，sourceModelHash 不该再匹配
  const mutated = clone(m);
  mutated.parts[1].part = '3021';
  const res = applyRevisionActions(mutated, cat, plan, { spare: [{ part: '3001', color: 15, qty: 1 }] });
  assert.equal(res.status, 'rejected');
  assert.ok(res.rejected.every((r) => r.code === 'stale-model-version'));
  assert.equal(JSON.stringify(res.model), JSON.stringify(mutated));
});

test('[W7] 版本哈希覆盖结构语义：改 steps / allowCollision / 模块 / 子组件必改变 sourceModelHash，改展示 meta 不变', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  m.meta = { name: 'a' };
  m.steps = [{ n: 1 }];
  const h1 = modelRevisionHash(m);
  m.meta = { name: 'b', author: 'x', createdAt: '2026-01-01' };
  assert.equal(modelRevisionHash(m), h1, '展示性 meta 不参与修订哈希');

  // 审查 B15：以下四类都必须改变哈希，否则旧计划能穿过 stale 门禁
  m.steps = [{ n: 1 }, { n: 2 }];
  const hSteps = modelRevisionHash(m);
  assert.notEqual(hSteps, h1, '改 steps 必须改变哈希');
  m.steps = [{ n: 1 }];

  m.meta.allowCollision = [['p2', 'p1']];
  const hAllow = modelRevisionHash(m);
  assert.notEqual(hAllow, h1, '改 meta.allowCollision 必须改变哈希（它会放宽 validate，兜底失效）');
  delete m.meta.allowCollision;

  m.modules = [{ id: 'roof', subassembly: true }];
  const hMods = modelRevisionHash(m);
  assert.notEqual(hMods, h1, '加 modules[].subassembly 必须改变哈希');
  delete m.modules;

  m.parts[1].subassembly = 'roof';
  const hSub = modelRevisionHash(m);
  assert.notEqual(hSub, h1, '加 p.subassembly 必须改变哈希');
  delete m.parts[1].subassembly;

  m.parts[1].module = 'roof';
  assert.notEqual(modelRevisionHash(m), h1, '加 p.module 必须改变哈希');

  // 改坐标必须改变哈希
  m.parts[1].at = [0, 2, 0];
  assert.notEqual(modelRevisionHash(m), h1);
});

/* ---------------------------------------------------------------- 执行：库存 */

test('[W7] 反例：空库存 → inventory-empty（不依赖 apply.js 的库存缺口）', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const res = applyRevisionActions(m, cat, plan, { inventory: [] });
  assert.equal(res.status, 'rejected');
  assert.equal(res.rejected[0].code, 'inventory-empty');
  assert.equal(JSON.stringify(res.model), JSON.stringify(m));
});

test('[W7] 反例：库存里没有目标件 → inventory-insufficient，不凭空变出一件', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  // 只有当前模型的 BOM（3020/3958），没有要换进来的 3001
  const res = applyRevisionActions(m, cat, plan, { inventory: deriveInventory(m, cat) });
  assert.equal(res.status, 'rejected');
  assert.equal(res.rejected[0].code, 'inventory-insufficient');
  assert.equal(JSON.stringify(res.model), JSON.stringify(m));
});

test('[W7] 库存守恒：spare 数量不足第二条动作时，第一条成功、第二条拒绝', () => {
  const m = model(
    P('p1', '3031', 15, [0, 0, 0]),
    P('p2', '3020', 15, [0, 1, 0]),
    P('p3', '3020', 15, [0, 1, 2]),
  );
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const res = applyRevisionActions(m, cat, plan, { spare: [{ part: '3001', color: 15, qty: 1 }] });
  assert.equal(res.status, 'partial');
  assert.equal(res.changed, 1);
  assert.equal(res.rejected.length, 1);
  assert.equal(res.rejected[0].code, 'inventory-insufficient');
  assert.equal(res.model.parts.filter((p) => p.part === '3001').length, 1);
});

/* ---------------------------------------------------------------- 执行：结构拒绝 */

test('[W7] 反例：换件穿模 → apply-rejected(collision)，模型与库存都不动', () => {
  // 底座 + 2×4 板(y=1) + 2×4 板(y=2)：把下层板换成 3 片高的砖必然撞上层
  const m = model(
    P('p1', '3031', 15, [0, 0, 0]),
    P('p2', '3020', 15, [0, 1, 0]),
    P('p3', '3020', 15, [0, 2, 0]),
  );
  okValidate(m);
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const res = applyRevisionActions(m, cat, plan, { spare: [{ part: '3001', color: 15, qty: 1 }] });
  assert.equal(res.status, 'rejected');
  assert.equal(res.rejected[0].code, 'apply-rejected');
  assert.ok(res.rejected[0].diagnostics.some((d) => d.code === 'collision'), '必须保留引擎原始 collision 诊断');
  assert.ok(res.rejected[0].rolledBack, '必须记录 apply 已回滚');
  assert.equal(JSON.stringify(res.model), JSON.stringify(m));
  assert.equal(res.inventory.filter((i) => i.state === 'consumed').length, 0);
});

test('[W7] 反例：换件导致悬空 → 引擎放行但严格验收 rejected-postvalidate，模型回退', () => {
  // 底座 + 2×4 砖(y=1) 撑着一块 2×4 砖(y=4)；把下层砖换成 1 片板后上层落空
  const m = model(
    P('p1', '3031', 15, [0, 0, 0]),
    P('p2', '3001', 15, [0, 1, 0]),
    P('p3', '3001', 15, [0, 4, 0]),
  );
  okValidate(m);
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(-0.3), cat, {});
  const res = applyRevisionActions(m, cat, plan, { spare: [{ part: '3020', color: 15, qty: 1 }] });
  assert.equal(res.status, 'rejected');
  assert.equal(res.rejected[0].code, 'rejected-postvalidate');
  assert.equal(res.rejected[0].discardedWorkingModel, true, '必须显式标记丢弃 _workingModel');
  assert.ok(res.rejected[0].postValidate.errors >= 1, `应报出 validate error，实际 ${JSON.stringify(res.rejected[0].postValidate)}`);
  assert.ok(res.rejected[0].postValidate.newWarnings.includes('scattered-parts'));
  assert.equal(JSON.stringify(res.model), JSON.stringify(m), '被丢弃的 _workingModel 不得进入返回值');
  assert.equal(res.inventory.filter((i) => i.state === 'consumed').length, 0, '拒绝时库存必须保持可用');
});

test('[W7] R4 孔口被压住：拆了会造成悬空 → 编译期就 hole-covered，不产出必败动作（审查 B20）', () => {
  // 6×6 底座 + 中心 2×2 板 + 板上 2×2 砖：删掉中间的板会让砖悬空
  const m = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('p2', '3022', 15, [2, 1, 2]),
    P('p3', '3003', 15, [2, 2, 2]),
  );
  okValidate(m);
  const plan = compilePrescriptionsToActions(m, holeDiagnosis(), cat, {});
  assert.deepEqual(plan.actions, [], '注定被引擎 detach-orphans-parts 拒绝的动作不得进入计划');
  const skip = plan.skipped.find((s) => s.rule === 'R4' && s.reason === 'hole-covered');
  assert.ok(skip, `必须有 hole-covered 跳过记录，实际 ${JSON.stringify(plan.skipped)}`);
  assert.match(skip.detail, /p3/, '跳过原因必须点名会被拆成悬空的件');

  // 同一个模型即使被强行塞进动作，执行侧也必须拒绝且模型字节不变（双保险）
  const forced = {
    ...plan,
    actions: [{ id: 'r4-p2', op: 'detach', target: { partInstanceId: 'p2' }, repair: { detachNodeId: 'p2' } }],
    attribution: { 'r4-p2': { rule: 'R4', nodeId: 'p2' } },
  };
  forced.planHash = planHashOf(forced.actions, forced.sourceModelHash, [], forced.attribution);
  // 审查 B2 后这道闸门更早生效：执行侧只接受「能由诊断重新推导出的孔口候选」，
  // 本例孔口板被压住 → compile 判定 hole-covered → 推导候选集为空 → 该 detach 直接
  // plan-not-derivable（不再走到引擎的 detach-orphans-parts，那道仍有 assets-assembly 的回归）。
  const res = applyRevisionActions(m, cat, forced, { diagnosis: holeDiagnosis() });
  assert.equal(res.status, 'rejected');
  assert.equal(res.rejected[0].code, 'plan-not-derivable');
  assert.match(res.rejected[0].detail, /孔口候选|hole-covered|可推导/);
  assert.equal(JSON.stringify(res.model), JSON.stringify(m));

  // 不带诊断时同样拒绝（R4 证据不得取自调用方 attribution 自证）。
  const noDiag = applyRevisionActions(m, cat, forced, {});
  assert.equal(noDiag.status, 'rejected');
  assert.equal(noDiag.rejected[0].code, 'plan-not-derivable');
  assert.match(noDiag.rejected[0].detail, /orthoHole/);
});

test('[W7] 反例：repairMode:false → repair-not-allowed', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const res = applyRevisionActions(m, cat, plan, {
    repairMode: false,
    spare: [{ part: '3001', color: 15, qty: 1 }],
  });
  assert.equal(res.status, 'rejected');
  assert.ok(res.rejected.every((r) => r.code === 'repair-not-allowed'));
  assert.equal(JSON.stringify(res.model), JSON.stringify(m));
});

/* ---------------------------------------------------------------- reviseFromDiagnosis 分派 */

test('[W7] 一步入口：R1 与 R4 可同时编译，R4 先执行（孔洞是拓扑缺陷）', () => {
  // 6×6 底座 + 中心 2×2 板(y=1) 构成孔洞；pr 是与孔洞无关、同层带可换的 2×4 板
  const m = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('pc', '3022', 15, [2, 1, 2]),
    P('pr', '3020', 15, [0, 1, 4]),
  );
  okValidate(m);
  const diagnosis = {
    ...thicknessDiagnosis(0.3),
    orthoHole: holeDiagnosis().orthoHole,
  };
  const plan = compilePrescriptionsToActions(m, diagnosis, cat, {});
  const ops = plan.actions.map((a) => a.op);
  assert.deepEqual(ops, ['detach', 'replace'], 'R4 的 detach 必须排在 R1 的 replace 之前');
  assert.equal(plan.actions[0].target.partInstanceId, 'pc');
  // R4 已占用的实例不会被 R1 再选一次（审查 B19：同一实例只允许一条动作）
  assert.equal(plan.actions[1].target.partInstanceId, 'pr');
  assert.ok(plan.skipped.some((s) => s.reason === 'duplicate-target' && s.band === 2));
});

test('[W7] 一步入口：无诊断证据 → status no-action、零变更、零拒绝', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const res = reviseFromDiagnosis(m, { layerProfile: { profile: [] }, prescriptions: [] }, cat, {});
  assert.equal(res.status, 'no-action');
  assert.equal(res.changed, 0);
  assert.deepEqual(res.rejected, []);
  assert.equal(JSON.stringify(res.model), JSON.stringify(m));
  assert.equal(res.stateHashAfter, res.stateHashBefore);
});

test('[W7] 一步入口：真实 v10 诊断形状的 no-render 处方 → no-action（不把整机薄板换砖）', () => {
  // 与 out/handoff-v1/diagnose.v10.norender.json 的 5 条 high 处方同形
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const diagnosis = {
    layerProfile: {
      bands: 5,
      profile: [1, 2, 3, 4, 5].map((band) => ({
        band,
        yPlates: [band * 2, band * 2 + 2],
        thicknessMismatch: 0.7 + band / 100,
        modelMeanRelWidth: 0,
        photoMeanRelWidth: 0.8,
      })),
    },
    prescriptions: [1, 2, 3, 4, 5].map((band) => ({
      band,
      layerRange: [band * 2, band * 2 + 2],
      thicknessMismatch: 0.7 + band / 100,
      issue: '【以板代砖告警】…',
    })),
  };
  const res = reviseFromDiagnosis(m, diagnosis, cat, { spare: [{ part: '3001', color: 15, qty: 8 }] });
  assert.equal(res.status, 'no-action');
  assert.equal(res.changed, 0);
  assert.equal(res.skipped.filter((s) => s.reason === 'no-render-thickness').length, 5);
  assert.equal(JSON.stringify(res.model), JSON.stringify(m));
});

test('[W7] 反例：用「不含目标件」的库存算出的 hash → 必被拒绝（库存参与 hash）', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const spare = [{ part: '3001', color: 15, qty: 1 }];
  const bomOnly = deriveInventory(m, cat);                 // 只有模型自身 BOM
  const withSpareInv = deriveInventory(m, cat, spare);
  const bomHash = buildRevisionState(m, cat, { inventory: bomOnly }).stateHash;
  const spareHash = buildRevisionState(m, cat, { inventory: withSpareInv }).stateHash;
  assert.notEqual(bomHash, spareHash, '库存参与 stateHash 计算（state.js:124-127）');

  // 声明要按 spare 库存提交，但实际传的是 BOM-only 库存 → 重算值不符 → 拒绝
  const r1 = applyRevisionActions(m, cat, plan, { inventory: bomOnly, expectedStateHash: spareHash });
  assert.equal(r1.status, 'rejected');
  assert.equal(r1.rejected[0].code, 'state-hash-mismatch');
  assert.equal(JSON.stringify(r1.model), JSON.stringify(m));

  // 同一份 inventory 算出的 hash → 通过
  const r2 = applyRevisionActions(m, cat, plan, { inventory: withSpareInv, expectedStateHash: spareHash });
  assert.equal(r2.status, 'applied');
  assert.equal(r2.inventorySource, 'explicit');
});

test('[W7] 库存构造：deriveInventory 含 BOM token 与 spare token，buildRevisionState 拒绝重复 token', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const inv = deriveInventory(m, cat, [{ part: '3001', color: 15, qty: 2 }]);
  assert.equal(inv.filter((i) => i.partId === '3958').length, 1);
  assert.equal(inv.filter((i) => i.partId === '3020').length, 1);
  assert.equal(inv.filter((i) => i.partId === '3001').length, 2);
  assert.ok(inv.every((i) => i.state === 'available'));
  assert.ok(inv.filter((i) => i.partId === '3001').every((i) => i.token.startsWith('spare:')));

  const dup = [...inv, { ...inv[0] }];
  const bad = buildRevisionState(m, cat, { inventory: dup });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'inventory-invalid');

  const badRecord = buildRevisionState(m, cat, { inventory: [{ token: 'x' }] });
  assert.equal(badRecord.ok, false);
  assert.equal(badRecord.code, 'inventory-invalid');
});

/* ---------------------------------------------------------------- 归因与存量兼容 */

test('[W7] 归因：每条 applied 带完整 attribution，每条 rejected 带 code 与 postValidate', () => {
  const m = model(
    P('p1', '3031', 15, [0, 0, 0]),
    P('p2', '3020', 15, [0, 1, 0]),
    P('p3', '3020', 15, [0, 1, 2]),
    P('p4', '3001', 15, [0, 2, 2]),
  );
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const res = applyRevisionActions(m, cat, plan, { spare: [{ part: '3001', color: 15, qty: 2 }] });
  assert.equal(res.status, 'partial');
  assert.ok(res.applied.length >= 1);
  assert.ok(res.rejected.length >= 1);
  for (const a of res.applied) {
    assert.equal(a.attribution.rule, 'R1');
    assert.equal(typeof a.attribution.nodeId, 'string');
    assert.equal(typeof a.attribution.fromPart, 'string');
    assert.equal(typeof a.attribution.toPart, 'string');
    assert.equal(typeof a.stateHashBefore, 'string');
    assert.equal(typeof a.stateHashAfter, 'string');
    assert.equal(a.postValidate.errors, 0);
  }
  for (const r of res.rejected) {
    assert.equal(r.status, 'rejected');
    assert.equal(typeof r.code, 'string');
    assert.ok(Array.isArray(r.diagnostics));
  }
  assert.match(summarizeRevision(res), /^partial changed=\d+ rejected=\d+/);
});

test('[W7] 计划输出可 JSON 往返（不含 Map/循环），供 photo-loop 落盘', () => {
  const m = ringModel(true);
  const plan = compilePrescriptionsToActions(m, holeDiagnosis(), cat, {});
  const roundTrip = JSON.parse(JSON.stringify(plan));
  assert.deepEqual(roundTrip.actions, plan.actions);
  assert.deepEqual(roundTrip.skipped, plan.skipped);
  assert.equal(roundTrip.sourceModelHash, plan.sourceModelHash);
  // 往返后的计划仍可直接执行（R4 detach 需要诊断重推导，见审查 B2）
  const res = applyRevisionActions(m, cat, roundTrip, { diagnosis: holeDiagnosis() });
  assert.equal(res.status, 'applied');
});

/* ================================================================
 * 审查回归（B14–B21）：每条对应 docs/photo-revise-api.md §9 的一行
 * ================================================================ */

/** 构造一条「可换 2×4 板 + 模型自带 2×4 砖」的模型，供 B17/B18 使用（均落在 6×6 底板上） */
const brickOverPlate = () => model(
  P('p1', '3958', 15, [0, 0, 0]),
  P('p2', '3020', 15, [0, 1, 0]),
  P('p3', '3001', 15, [2, 1, 2]),
);

/* --- B14：模块级子组件必须触发整体门禁 --- */

test('[W7][B14] modules[].subassembly 成员（真实模型的写法）触发 snot-model 整体门禁', () => {
  // cottage / mecha 的真实写法：子组件是 modules[] 上的标记 + 零件的 p.module
  const m = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('p2', '3020', 15, [0, 1, 0], { module: 'head' }),
  );
  m.modules = [{ id: 'head', label: '头部', subassembly: true }, { id: 'body' }];
  m.steps = [{ n: 1 }, { n: 2, attach: 'head' }];

  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  assert.deepEqual(plan.gate, ['snot-model'], 'modules[].subassembly 的成员必须整体拒绝');
  assert.deepEqual(plan.actions, []);
  assert.equal(plan.ok, false);

  // 反例：同一模块声明但不是 subassembly（普通分组）→ 不触发门禁，可正常编译
  const plain = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('p2', '3020', 15, [0, 1, 0], { module: 'head' }),
  );
  plain.modules = [{ id: 'head', label: '头部' }];
  const okPlan = compilePrescriptionsToActions(plain, thicknessDiagnosis(0.3), cat, {});
  assert.deepEqual(okPlan.gate, []);
  assert.equal(okPlan.actions.length, 1);
});

test('[W7][B14] 隐式子组件（module 的祖先链上有 subassembly）也必须被拦', () => {
  const m = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('p2', '3020', 15, [0, 1, 0], { module: 'door' }),
  );
  // door 自己不标 subassembly，但父级 walls 标了
  m.modules = [{ id: 'walls', subassembly: true }, { id: 'door', parent: 'walls' }];
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  assert.deepEqual(plan.gate, ['snot-model']);
  assert.deepEqual(plan.actions, []);
});

/* --- B16：伪造计划必须被拒 --- */

test('[W7][B16] 手工构造的非严格换件（3020→3941 圆砖）→ plan-not-derivable，不执行', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const forged = {
    protocolVersion: REVISE_PROTOCOL,
    sourceModelHash: modelRevisionHash(m),
    gate: [],
    actions: [{ id: 'x1', op: 'replace', target: { partInstanceId: 'p2' }, color: 15, repair: { replacePartId: '3941' } }],
    attribution: { x1: { rule: 'R1', nodeId: 'p2' } },
    skipped: [],
  };
  forged.planHash = planHashOf(forged.actions, forged.sourceModelHash, forged.gate, forged.attribution);
  const res = applyRevisionActions(m, cat, forged, { spare: [{ part: '3941', color: 15, qty: 1 }] });
  assert.equal(res.status, 'rejected');
  assert.equal(res.rejected[0].code, 'plan-not-derivable');
  assert.match(res.rejected[0].detail, /严格同足印|严格 Brick\/Plate/);
  assert.equal(JSON.stringify(res.model), JSON.stringify(m));
});

test('[W7][B16] 手工计划顺带改色 → plan-not-derivable；沿用原色则合法', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const mk = (color) => {
    const plan = {
      protocolVersion: REVISE_PROTOCOL,
      sourceModelHash: modelRevisionHash(m),
      gate: [],
      actions: [{ id: 'x1', op: 'replace', target: { partInstanceId: 'p2' }, color, repair: { replacePartId: '3001' } }],
      attribution: { x1: { rule: 'R1', nodeId: 'p2', fromPart: '3020', toPart: '3001', color } },
      skipped: [],
    };
    plan.planHash = planHashOf(plan.actions, plan.sourceModelHash, plan.gate, plan.attribution);
    return plan;
  };
  const bad = applyRevisionActions(m, cat, mk(1), { spare: [{ part: '3001', color: 1, qty: 1 }] });
  assert.equal(bad.status, 'rejected');
  assert.equal(bad.rejected[0].code, 'plan-not-derivable');
  assert.match(bad.rejected[0].detail, /改色/);

  const good = applyRevisionActions(m, cat, mk(15), { spare: [{ part: '3001', color: 15, qty: 1 }] });
  assert.equal(good.status, 'applied');
  assert.equal(good.model.parts.find((p) => p.id === 'p2').color, 15);
});

test('[W7][B16] 手工计划 detach 非板件（3062b 圆砖）→ plan-not-derivable', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3062b', 15, [0, 1, 0]));
  const forged = {
    protocolVersion: REVISE_PROTOCOL,
    sourceModelHash: modelRevisionHash(m),
    gate: [],
    actions: [{ id: 'd1', op: 'detach', target: { partInstanceId: 'p2' }, repair: { detachNodeId: 'p2' } }],
    attribution: { d1: { rule: 'R4', nodeId: 'p2' } },
    skipped: [],
  };
  forged.planHash = planHashOf(forged.actions, forged.sourceModelHash, forged.gate, forged.attribution);
  const res = applyRevisionActions(m, cat, forged, {});
  assert.equal(res.status, 'rejected');
  assert.equal(res.rejected[0].code, 'plan-not-derivable');
  assert.match(res.rejected[0].detail, /严格 Plate/);
});

test('[W7][B16] plan.gate 非空仍夹带动作 → plan-gated；planHash 缺失/被改 → plan-tampered/plan-hash-missing', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const base = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  assert.equal(base.actions.length, 1);

  // ① gate 非空即一条都不执行（compile 的语义被执行侧复现）
  const gated = { ...base, gate: ['snot-model'] };
  const r1 = applyRevisionActions(m, cat, gated, { spare: [{ part: '3001', color: 15, qty: 1 }] });
  assert.equal(r1.status, 'rejected');
  assert.equal(r1.rejected[0].code, 'plan-gated');
  assert.equal(JSON.stringify(r1.model), JSON.stringify(m));

  // ② 没有 planHash
  const noHash = { ...base };
  delete noHash.planHash;
  const r2 = applyRevisionActions(m, cat, noHash, { spare: [{ part: '3001', color: 15, qty: 1 }] });
  assert.equal(r2.status, 'rejected');
  assert.equal(r2.rejected[0].code, 'plan-hash-missing');

  // ③ 动作被改但 planHash 沿用旧值
  const tampered = { ...base, actions: base.actions.map((a) => ({ ...a, repair: { replacePartId: '3832' } })) };
  const r3 = applyRevisionActions(m, cat, tampered, { spare: [{ part: '3832', color: 15, qty: 1 }] });
  assert.equal(r3.status, 'rejected');
  assert.equal(r3.rejected[0].code, 'plan-tampered');

  // 反例：未改动的计划仍然可用
  const ok = applyRevisionActions(m, cat, base, { spare: [{ part: '3001', color: 15, qty: 1 }] });
  assert.equal(ok.status, 'applied');
});

test('[W7][B16] revalidatePlanActions 是纯函数，且不放过「大部分合规 + 一条越权」', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]), P('p3', '3020', 15, [0, 1, 2]));
  const good = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  assert.equal(good.actions.length, 2);
  assert.equal(revalidatePlanActions(m, cat, good).size, 0);

  const mixed = {
    ...good,
    actions: [...good.actions, { id: 'evil', op: 'replace', target: { partInstanceId: 'p2' }, color: 15, repair: { replacePartId: '3941' } }],
  };
  const bad = revalidatePlanActions(m, cat, mixed);
  assert.equal(bad.size, 1);
  assert.ok(bad.has('evil'));
});

test('[W7][B1] 无 id / id 重复 / null 动作一律不可执行（不再按 id 查拒绝表）', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]), P('p3', '3020', 15, [0, 1, 2]));
  const good = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  assert.ok(good.actions.length === 2, `夹具前提：两条 R1 动作，实得 ${good.actions.length}`);

  const spare = [
    { part: '3001', color: 15, qty: 2 },
    { part: '3941', color: 15, qty: 1 },   // 圆砖：不是严格同足印对手件
  ];
  const mkPlan = (actions, attribution = good.attribution) => {
    const plan = { ...good, actions, attribution };
    plan.planHash = planHashOf(actions, good.sourceModelHash, [], attribution);
    return plan;
  };
  // 基线：只跑合规动作，拿到「合法结果」用来对比
  const baseline = applyRevisionActions(m, cat, mkPlan(good.actions), { spare });
  assert.equal(baseline.status, 'applied');
  const baselineModel = JSON.stringify(baseline.model);

  // ① 无 id 的伪造 replace（3020→3941 圆砖）：不得进入执行，结果必须与基线逐字节一致
  const noIdReplace = mkPlan([...good.actions, { op: 'replace', target: { partInstanceId: 'p3' }, color: 15, repair: { replacePartId: '3941' } }]);
  const r1 = applyRevisionActions(m, cat, noIdReplace, { spare });
  assert.ok(r1.rejected.some((r) => /缺少唯一的非空 id/.test(r.detail)), JSON.stringify(r1.rejected.map((r) => r.detail)));
  assert.equal(r1.applied.length, baseline.applied.length, '无 id 的伪造动作不得进入 applied');
  assert.equal(JSON.stringify(r1.model), baselineModel, '无 id 的伪造动作不得改模型');

  // ② 无 id 的伪造 detach：目标件必须仍在
  const noIdDetach = mkPlan([...good.actions, { op: 'detach', target: { partInstanceId: 'p3' }, repair: { detachNodeId: 'p3' } }]);
  const r2 = applyRevisionActions(m, cat, noIdDetach, { spare });
  assert.ok(r2.model.parts.some((p) => p.id === 'p3'), '无 id 的伪造 detach 不得删件');

  // ③ null 动作：不得抛 TypeError，按 plan-not-derivable 记录
  const withNull = mkPlan([...good.actions, null]);
  const r3 = applyRevisionActions(m, cat, withNull, { spare });
  assert.ok(Array.isArray(r3.rejected));
  assert.ok(r3.rejected.some((r) => r.code === 'plan-not-derivable' && /不是对象/.test(r.detail)));

  // ④ id 重复：第二条不得执行（同 id 两条动作会让审计对不上）
  const dup = mkPlan([...good.actions, { ...good.actions[0] }]);
  const r4 = applyRevisionActions(m, cat, dup, { spare });
  assert.ok(r4.rejected.some((r) => /id 重复/.test(r.detail)), JSON.stringify(r4.rejected.map((r) => r.detail)));
});

test('[W7][B2] 带自填 R4 归因的伪造 detach 仍被拒（R4 证据只能由诊断重新推导）', () => {
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));
  const good = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const forgedActions = [
    ...good.actions,
    { id: 'evil', op: 'detach', target: { partInstanceId: 'p2' }, repair: { detachNodeId: 'p2' } },
  ];
  const forgedAttr = { ...good.attribution, evil: { rule: 'R4', nodeId: 'p2', side: 'top' } };
  const plan = { ...good, actions: forgedActions, attribution: forgedAttr };
  plan.planHash = planHashOf(forgedActions, good.sourceModelHash, good.gate, forgedAttr);

  // 没有诊断 → 无法重推导 R4 证据 → 拒绝
  const noDiag = applyRevisionActions(m, cat, plan, { spare: [{ part: '3001', color: 15, qty: 1 }] });
  const evilNoDiag = noDiag.rejected.find((r) => r.actionId === 'evil');
  assert.ok(evilNoDiag, '自填 R4 归因的伪造 detach 必须出现在 rejected');
  assert.equal(evilNoDiag.code, 'plan-not-derivable');
  assert.match(evilNoDiag.detail, /orthoHole|可推导/);
  assert.ok(noDiag.model.parts.some((p) => p.id === 'p2'), '目标件必须仍在');

  // 有诊断但孔洞候选不含该实例 → 仍拒绝
  const ring = ringModel(true);
  const ringPlan = compilePrescriptionsToActions(ring, holeDiagnosis(), cat, {});
  const ringActions = [...ringPlan.actions, { id: 'evil2', op: 'detach', target: { partInstanceId: 'p1' }, repair: { detachNodeId: 'p1' } }];
  const ringAttr = { ...ringPlan.attribution, evil2: { rule: 'R4', nodeId: 'p1' } };
  const ringForged = { ...ringPlan, actions: ringActions, attribution: ringAttr };
  ringForged.planHash = planHashOf(ringActions, ringPlan.sourceModelHash, ringPlan.gate, ringAttr);
  const res = applyRevisionActions(ring, cat, ringForged, { diagnosis: holeDiagnosis() });
  const evil2 = res.rejected.find((r) => r.actionId === 'evil2');
  assert.ok(evil2, '不在孔口候选集里的 detach 必须被拒');
  assert.match(evil2.detail, /孔口候选/);
  assert.ok(res.model.parts.some((p) => p.id === 'p1'), '底板不得被删');
});

/* --- B17：无 spare 时不得把模型自身的 BOM 件当备件 --- */

test('[W7][B17] 模型里已装着 3001、spare 为空 → 不得消费 BOM token 凭空换件', () => {
  // 审查实测的原始形态：p2 是待换的 3020，p3 是模型自带的 3001
  const m = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('p2', '3020', 15, [0, 1, 0]),
    P('p3', '3001', 15, [2, 1, 2]),
  );
  okValidate(m);
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const res = applyRevisionActions(m, cat, plan, { spare: [] });
  assert.equal(res.status, 'rejected');
  assert.equal(res.rejected[0].code, 'inventory-bom-not-spare');
  assert.match(res.rejected[0].detail, /模型自身 BOM|inModel/);
  assert.equal(res.model.parts.filter((p) => p.part === '3001').length, 1, '模型不得变成 2 件 3001');
  assert.equal(JSON.stringify(res.model), JSON.stringify(m));

  // 显式 allowBomStock:true 才允许把 BOM 件当备件（保留旧能力的逃生门，但必须显式）
  const legacy = applyRevisionActions(m, cat, plan, { spare: [], allowBomStock: true });
  assert.equal(legacy.status, 'applied');
  assert.equal(legacy.model.parts.filter((p) => p.part === '3001').length, 2);

  // 有 spare 时走 spare token
  const withSpare = applyRevisionActions(m, cat, plan, { spare: [{ part: '3001', color: 15, qty: 1 }] });
  assert.equal(withSpare.status, 'applied');
  assert.ok(withSpare.inventory.filter((i) => i.state === 'consumed').every((i) => i.token.startsWith('spare:')));
});

/* --- B18：同 token 不同件/色必须被库存摘要挡住；颜色必须匹配 --- */

test('[W7][B18] inventoryDigest 覆盖 partId/color/inModel，同 token 不同件/色摘要不同', () => {
  const a = [{ token: 't1', partId: '3001', color: 15 }];
  const b = [{ token: 't1', partId: '3001', color: 1 }];
  const c = [{ token: 't1', partId: '9999', color: 15 }];
  const d = [{ token: 't1', partId: '3001', color: 15, inModel: true }];
  assert.equal(inventoryDigest(a), inventoryDigest([{ token: 't1', partId: '3001', color: 15 }]),
    '同内容摘要必须稳定（与键序无关）');
  assert.notEqual(inventoryDigest(a), inventoryDigest(b));
  assert.notEqual(inventoryDigest(a), inventoryDigest(c));
  assert.notEqual(inventoryDigest(a), inventoryDigest(d), 'inModel 标记也参与摘要');
});

test('[W7][B18] 拿不同件/色的库存提交（stateHash 相同）→ inventory-digest-mismatch', () => {
  const m = brickOverPlate();
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const invA = deriveInventory(m, cat, [{ part: '3001', color: 15, qty: 1 }]);
  // 与 invA 的 token 集合完全相同，只把 spare 的件号/颜色换掉（审查 B18 的原始形态）
  const invB = invA.map((i) => (i.token.startsWith('spare:')
    ? { ...i, partId: '3001', color: 1 }
    : i));
  const hashOfA = buildRevisionState(m, cat, { inventory: invA });
  const hashOfB = buildRevisionState(m, cat, { inventory: invB });
  // 前提：stateHash 确实相同（这正是审查指出的缺口）
  assert.equal(hashOfA.stateHash, hashOfB.stateHash, '前提：actions-v1 的 stateHash 不区分件号/颜色');
  assert.notEqual(hashOfA.inventoryDigest, hashOfB.inventoryDigest);

  const res = applyRevisionActions(m, cat, plan, {
    inventory: invB,
    expectedStateHash: hashOfA.stateHash,
    expectedInventoryDigest: hashOfA.inventoryDigest,
  });
  assert.equal(res.status, 'rejected');
  assert.equal(res.rejected[0].code, 'inventory-digest-mismatch');
  assert.equal(JSON.stringify(res.model), JSON.stringify(m));
});

test('[W7][B18] spare 颜色必须等于目标实例颜色：红件不能顶替灰件', () => {
  // 夹具里不放 3001 实例，避免与 B17 的「BOM 件不可当备件」混淆
  const m = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('p2', '3020', 15, [0, 1, 0]),
  );
  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), cat, {});
  const res = applyRevisionActions(m, cat, plan, { spare: [{ part: '3001', color: 1, qty: 1 }] });
  assert.equal(res.status, 'rejected');
  assert.equal(res.rejected[0].code, 'inventory-color-mismatch');
  assert.match(res.rejected[0].detail, /要 15/);
  assert.equal(JSON.stringify(res.model), JSON.stringify(m));

  const ok = applyRevisionActions(m, cat, plan, { spare: [{ part: '3001', color: 15, qty: 1 }] });
  assert.equal(ok.status, 'applied');
  assert.equal(ok.model.parts.find((p) => p.id === 'p2').color, 15);
});

/* --- B19：同一实例不得被多条动作选中 --- */

test('[W7][B19] 3 片高砖同时与两个层带相交 → 只选一次，第二条带记 duplicate-target', () => {
  const m = model(
    P('p1', '3958', 15, [0, 0, 0]),
    P('p2', '3001', 15, [0, 1, 0]),      // y[1..4)，同时与 band[1,2] 和 band[2,3] 相交
    P('p3', '3001', 15, [2, 1, 2]),
  );
  const diagnosis = {
    layerProfile: {
      bands: 5,
      profile: [
        { band: 1, yPlates: [1, 2], thicknessMismatch: -0.3, modelMeanRelWidth: 0.45, photoMeanRelWidth: 0.7 },
        { band: 2, yPlates: [2, 3], thicknessMismatch: -0.3, modelMeanRelWidth: 0.47, photoMeanRelWidth: 0.7 },
      ],
    },
    prescriptions: [
      { band: 1, layerRange: [1, 2], thicknessMismatch: -0.3, issue: '层厚过满 band 1' },
      { band: 2, layerRange: [2, 3], thicknessMismatch: -0.3, issue: '层厚过满 band 2' },
    ],
  };
  const plan = compilePrescriptionsToActions(m, diagnosis, cat, {});
  const targets = plan.actions.map((a) => a.target.partInstanceId);
  assert.equal(new Set(targets).size, targets.length, `同一实例不得重复出现：${JSON.stringify(targets)}`);
  assert.equal(targets.filter((t) => t === 'p2').length, 1);
  assert.ok(plan.skipped.some((s) => s.reason === 'duplicate-target' && s.band === 2));
  // 第二条带仍可命中未被占用的 p3
  assert.equal(plan.actions.filter((a) => a.target.partInstanceId === 'p3').length, 1);
});

/* --- B20：R4 表面层被压住 → hole-covered（见上方改名后的用例） --- */

test('[W7][B20] 孔口板未被压住时仍正常删除（不因 hole-covered 判定误伤）', () => {
  const m = ringModel(true);
  okValidate(m);
  const plan = compilePrescriptionsToActions(m, holeDiagnosis(), cat, {});
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.skipped.some((s) => s.reason === 'hole-covered'), false);
});

/* --- B21：未合并目录必须显式拒绝，不得静默零动作 --- */

test('[W7][B21] 单独传 parts-ldraw（双空格零件名）→ catalog-not-merged 整体拒绝', () => {
  const ldrawOnly = { parts: readJSON('catalog/parts-ldraw.json').parts };
  const m = model(P('p1', '3958', 15, [0, 0, 0]), P('p2', '3020', 15, [0, 1, 0]));

  const pairs = strictFootprintPairs(ldrawOnly);
  assert.equal(pairs.pairCount, 0);
  assert.equal(pairs.catalogError, 'catalog-not-merged');
  assert.match(pairs.detail, /mergeCatalogParts/);

  const plan = compilePrescriptionsToActions(m, thicknessDiagnosis(0.3), ldrawOnly, {});
  assert.deepEqual(plan.gate, ['catalog-not-merged']);
  assert.deepEqual(plan.actions, []);
  assert.equal(plan.catalogError, 'catalog-not-merged');

  // assertMergedCatalog：合并目录通过、未合并抛出带 code 的中文错误
  assert.equal(assertMergedCatalog(cat).pairCount, 14);
  assert.throws(() => assertMergedCatalog(ldrawOnly), (e) => e.code === 'catalog-not-merged' && /catalog-not-merged/.test(e.message));
});
