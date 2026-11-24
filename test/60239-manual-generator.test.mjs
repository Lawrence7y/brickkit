// test/60239-manual-generator.test.mjs
//
// scripts/gen-60239-manual-v2.mjs 与 src/core/interface-contract.js 的**组件级**最小测试。
//
// 纪律（与任务书一致）：
//   · 绝不执行完整生成器：不调用 generateModel()，不跑 CLI 入口，不产出 model.brick.json。
//   · 只用 makeEngine({ throughStep: N }) 建到某个印刷步骤，做**局部**接口/几何断言。
//   · 所有落位都走真实目录 + builder，不 mock 几何。
//   · 失败即如实失败：这些测试不把「跑通」当成「复原完成」。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  parseArgs, loadCatalog, sumLegendQuantities, bomCounts, bomDiff, resolveBomDecisions,
  makeEngine, buildPlan, placeMinifig, minifigInCabin, placeCones, wheelAudit,
  reconcileAgainstBom, modelPartCounts, BODY_BOUNDS, WHEEL_BOUNDS, MINIFIG_IDS,
} from '../scripts/gen-60239-manual-v2.mjs';
import { validate, partBoxes, partConnectors } from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSTRAINTS = path.join(ROOT, 'examples/60239.manual-constraints.v2.json');
const BOM = path.join(ROOT, 'examples/60239.bom.json');
const catalog = loadCatalog();
const constraints = JSON.parse(fs.readFileSync(CONSTRAINTS, 'utf8'));
const bom = JSON.parse(fs.readFileSync(BOM, 'utf8'));

const engine = (throughStep) => makeEngine({ catalog, constraints, throughStep });

// 本文件**不做整车计划构建**：历史上的 fullPlan()（engine(45)）会让测试文件执行完整 45 步计划，
// 那等于在准备期跑了一次完整试搭（本轮已按违规记录在 docs/60239-single-pass-integration.md §0）。
// 这里只允许「建到某个印刷步骤的局部切片」与「完全独立的组件 fixture」。
const partialPlan = (() => {
  const cache = new Map();
  return (n) => {
    if (!cache.has(n)) {
      const E = engine(n);
      const plan = buildPlan(E);
      cache.set(n, { E, plan, model: E.b.model() });
    }
    return cache.get(n);
  };
})();

/** 独立轮组 fixture：底盘 + 一块 18892 轮轴砖 + 2×(轮辋+轮胎)，不依赖 45 步计划。 */
function wheelRig() {
  const b = createBuilder({ catalog, meta: { name: 'wheel-rig' } });
  b.add('28324', 15, { at: [0, 0, 0], id: 'chassis', step: 1 });
  const axle = b.tryAdd('18892', 0, {
    on: 'chassis', under: true, requireStudKinds: ['top'], requireReceptorKinds: ['antistud'],
    minEngagedConnectors: 2, rot: 90, id: 'axleFront', step: 2,
  });
  assert.equal(axle.ok, true, axle.message);
  const wheels = [];
  for (let i = 0; i < 2; i++) {
    const rimId = `rimF${i}`, tyreId = `tyreF${i}`;
    const rc = b.findCandidates('11208', { on: 'axleFront', requireStudKinds: ['pin'], requireReceptorKinds: ['axle'], minEngagedConnectors: 1 });
    assert.ok(rc.length > 0, '轮辋必须能在轮轴砖的 pin 上找到候选');
    const rim = b.tryAdd('11208', 71, {
      on: 'axleFront', stud: rc[0].stud, receptor: rc[0].receptor, rot: rc[0].rot, up: rc[0].up,
      minEngagedConnectors: 1, id: rimId, step: 3,
    });
    assert.equal(rim.ok, true, rim.message);
    const tc = b.findCandidates('11209', { on: rimId, requireStudKinds: ['rim'], requireReceptorKinds: ['tyre'], minEngagedConnectors: 1 });
    assert.ok(tc.length > 0, '轮胎必须能在轮辋的 rim 上找到候选');
    const tyre = b.tryAdd('11209', 0, {
      on: rimId, stud: tc[0].stud, receptor: tc[0].receptor, rot: tc[0].rot, up: tc[0].up,
      minEngagedConnectors: 1, id: tyreId, step: 4,
    });
    assert.equal(tyre.ok, true, tyre.message);
    wheels.push({ id: rimId, tyreId });
  }
  return { b, wheels };
}

// ---------------------------------------------------------------- 1) 入口契约

test('[GM-1] 参数契约：--out/--trace-out/--constraints 必需；未知参数拒绝', () => {
  const ok = parseArgs(['--out', 'a.json', '--trace-out', 'b.json', '--constraints', 'c.json']);
  assert.deepEqual(ok, {
    out: 'a.json', traceOut: 'b.json', constraints: 'c.json', help: false,
    throughStep: null, stopAtFirstFailedStep: false, atomicSteps: false,
  });
  assert.throws(() => parseArgs(['--out', 'a.json']), /缺少 --trace-out/);
  assert.throws(() => parseArgs(['--out', 'a.json', '--trace-out', 'b.json']), /缺少 --constraints/);
  assert.throws(() => parseArgs(['--out', 'a.json', '--trace-out', 'b.json', '--constraints', 'c.json', '--dry-run']), /未知参数 --dry-run/);
  assert.throws(() => parseArgs(['--out']), /--out 缺少取值/);
});

test('[GM-2] 目录与约束可加载；45 步齐备且每步都有页面 sha256', () => {
  assert.ok(Object.keys(catalog.parts).length > 3000);
  assert.equal(constraints.steps.length, 45);
  for (const s of constraints.steps) {
    assert.ok(Number.isInteger(s.page) && s.page >= 5 && s.page <= 32, `Step ${s.step} 页码异常：${s.page}`);
    assert.match(s.pageSha256, /^[0-9a-f]{64}$/, `Step ${s.step} 缺页面 sha256`);
  }
});

// ---------------------------------------------------------------- 2) BOM 决策

test('[GM-3] 图例求和 89、BOM 91；差额恰为 85984 白 2 件（与 constraints 记录一致）', () => {
  const used = sumLegendQuantities(constraints);
  const want = bomCounts(bom);
  const legendTotal = [...used.values()].reduce((a, b) => a + b, 0);
  assert.equal(legendTotal, 89);
  assert.equal([...want.values()].reduce((a, b) => a + b, 0), 91);
  const d = bomDiff(constraints, bom);
  assert.deepEqual(d.rows, [{ key: '85984|15', legend: 0, bom: 2, diff: -2 }]);
});

test('[GM-4] 四项 BOM 决策：85984 白 ×2 定为 Step19；3023b 白 ×2 补前杠；34103 只 2 件；2431 白只 1 件', () => {
  const { decisions } = resolveBomDecisions(constraints, bom);
  const byId = new Map(decisions.map((d) => [d.id, d]));
  assert.deepEqual([...byId.keys()], ['whitePlateIdentity', 'frontBumperLift', 'duplicateJumper', 'plateAtBothEnds']);
  assert.equal(byId.get('whitePlateIdentity').choice, '85984（1×2×⅔ 斜面）');
  assert.deepEqual(byId.get('whitePlateIdentity').qty, { part: '85984', color: 15, count: 2 });
  assert.deepEqual(byId.get('frontBumperLift').qty, { part: '3023b', color: 15, count: 2 });
  assert.deepEqual(byId.get('duplicateJumper').qty, { part: '34103', color: 0, count: 2 });
  assert.deepEqual(byId.get('plateAtBothEnds').qty, { part: '2431', color: 15, count: 1 });
  // 每条都必须给出可复核证据，且明确来自哪一页
  for (const d of decisions) {
    assert.ok(Array.isArray(d.evidence) && d.evidence.length > 0, `${d.id} 缺证据`);
    assert.ok(Number.isInteger(d.page) && d.page > 0, `${d.id} 缺页码`);
  }
});

test('[GM-5] 决策后的目标清单逐 (件号,颜色) 闭合到 91（身份替换 + 补桩，不新增虚构件）', () => {
  // 目标清单 = 图例求和 → 把 Step19 的 2 件 3023b 改成 85984（身份替换，总数不变）
  //            → 前保险杠补 2 件 3023b（frontBumperLift）。
  // 只做算术：不建模型、不落盘。
  const used = new Map(sumLegendQuantities(constraints));
  // ① whitePlateIdentity：3023b|15 由 6 减到 4，85984|15 由 0 增到 2（总数不变）
  assert.equal(used.get('3023b|15'), 6);
  used.set('3023b|15', used.get('3023b|15') - 2);
  used.set('85984|15', (used.get('85984|15') || 0) + 2);
  // ② frontBumperLift：3023b|15 再补 2
  used.set('3023b|15', used.get('3023b|15') + 2);
  const total = [...used.values()].reduce((a, b) => a + b, 0);
  assert.equal(total, 91, `决策后总数应为 91，实际 ${total}`);
  assert.equal(used.get('85984|15'), 2);
  assert.equal(used.get('3023b|15'), 6, '3023b 白：6 − 2（改记 85984）+ 2（前杠补桩）= 6');
  // 逐键与 BOM 完全一致（这才是「闭合」的严格含义）
  const want = bomCounts(bom);
  const diff = [...new Set([...used.keys(), ...want.keys()])]
    .map((k) => ({ k, d: (used.get(k) || 0) - (want.get(k) || 0) }))
    .filter((r) => r.d !== 0);
  assert.deepEqual(diff, [], `仍有差额：${JSON.stringify(diff)}`);
});

// ---------------------------------------------------------------- 3) 组件级建造（绝不整机）

test('[GM-6] 只建到 Step 8：底盘 + 前后低台 + 端点平台 + 侧围 + 轮轴砖，validate 0 error / 0 warning', () => {
  const E = engine(8);
  buildPlan(E);
  const model = E.b.model();
  assert.ok(model.parts.length >= 10, `零件太少：${model.parts.length}`);
  const v = validate(model, catalog, { seamAudit: true, motionAudit: true, assemblyAudit: true });
  assert.equal(v.ok, true, JSON.stringify(v.errors.slice(0, 3)));
  assert.equal(v.errors.length, 0);
  assert.equal(v.warnings.length, 0, JSON.stringify(v.warnings.slice(0, 4)));
  // 轮轴砖必须真的提供 2 根沿车宽（z）的销；且至少一件落在底盘端点平台下方
  // （目录 28324 的下表面受体只分布在 x≈0..2 / x≈10..12 两段 + 座舱地板两段）。
  let underPlatform = 0;
  for (const id of ['axleFront', 'axleRear']) {
    const p = E.b.getPart(id);
    assert.ok(p, `${id} 未落位`);
    const pins = partConnectors(p, catalog.parts['18892']).studs.filter((s) => s.kind === 'pin');
    assert.equal(pins.length, 2, `${id} 必须提供 2 根销`);
    assert.ok(pins.every((s) => s.axis === 'z'), `${id} 的销轴必须沿 z（车宽），实际 ${pins.map((s) => s.axis)}`);
    if (p.at[1] < 2.5) underPlatform++;
    assert.ok(p.snap?.on === 'chassis', `${id} 必须倒扣在底盘上（实际 snap.on=${p.snap?.on}）`);
  }
  assert.ok(underPlatform >= 1, '至少一块轮轴砖必须在底盘下方（2×2 缺口套凸台）');
});

test('[GM-7] 车体包络：除轮组/路锥外的每件实体盒都在 BODY_BOUNDS 内', () => {
  const E = engine(13);
  buildPlan(E);
  const model = E.b.model();
  const wheels = new Set(['11208', '11209', '18892', '4740', '59900']);
  const offenders = [];
  for (const p of model.parts) {
    if (wheels.has(p.part)) continue;
    for (const q of partBoxes(p, catalog.parts[p.part])) {
      if (q.x0 < BODY_BOUNDS.x[0] - 1e-6 || q.x1 > BODY_BOUNDS.x[1] + 1e-6
        || q.z0 < BODY_BOUNDS.z[0] - 1e-6 || q.z1 > BODY_BOUNDS.z[1] + 1e-6
        || q.y1 > BODY_BOUNDS.y[1] + 1e-6) {
        offenders.push({ id: p.id, part: p.part, box: q });
      }
    }
  }
  assert.deepEqual(offenders, [], `有零件整体探出车体包络：${JSON.stringify(offenders.slice(0, 4))}`);
  assert.deepEqual([...WHEEL_BOUNDS.x], [-2, 14], '轮组包络须显式放宽（销伸出底盘）');
});

test('[GM-8] trace 逐条记录：页号 / 页面 sha256 / requested 父件与接口 / actual 扣合数', () => {
  const E = engine(13);
  buildPlan(E);
  assert.ok(E.trace.length >= 18, `trace 条目太少：${E.trace.length}`);
  const placed = E.trace.filter((t) => t.status === 'placed');
  assert.ok(placed.length > 0);
  for (const t of placed) {
    assert.ok(Number.isInteger(t.page), `${t.part} 缺页码`);
    assert.match(String(t.pageSha256), /^[0-9a-f]{64}$/, `${t.part} 缺页面 sha256`);
    assert.ok(t.requested, `${t.part} 缺 requested`);
    if (t.actual) {
      assert.ok(Array.isArray(t.actual.at) && t.actual.at.length === 3);
      assert.ok(Number.isInteger(t.actual.at[0]) && Number.isInteger(t.actual.at[2]), `${t.part} 的 x/z 必须是整数格`);
    }
  }
  // 明细必须带「哪几个契约试过、各淘汰的原因」，便于复核。
  // 注意：本轮修好 30414 的方向/父接口后（侧凸点朝 -x、父件改为底盘车头端），
  // Step13 局部切片里**所有件都第一档就落位**，旧断言「至少有一条多级尝试」不再必然成立
  // ——它原先只是靠 sideWall2 失败兜底才命中。这里改为对**全部** trace 校验 attempts 结构
  // （覆盖更强），并对确实存在多级尝试的条目额外校验逐档 ok 语义。
  assert.ok(E.trace.length > 0);
  for (const t of E.trace) {
    assert.ok(Array.isArray(t.attempts) && t.attempts.length > 0, `${t.part} 缺 attempts`);
    assert.ok(t.attempts.every((a) => 'ok' in a), `${t.part} 的 attempts 必须带 ok`);
  }
  for (const t of E.trace.filter((x) => x.attempts.length > 1)) {
    assert.ok(t.attempts.every((a) => typeof a.ok === 'boolean'), `${t.part} 多级尝试必须逐档带 ok 布尔`);
    const firstOk = t.attempts.findIndex((a) => a.ok);
    if (firstOk >= 0) assert.ok(t.attempts.slice(0, firstOk).every((a) => !a.ok), `${t.part} 成功档之前不得再有成功档`);
  }
  // 修复的正面证据：必须存在「第一档就落位」的记录（不再依赖任何兜底档）
  assert.ok(E.trace.some((t) => t.status === 'placed' && t.attempts.length === 1 && t.attempts[0].ok),
    '本轮修复后应存在「第一档就落位」的记录（证明不再依赖兜底）');
});

test('[GM-9] 轮组：轮辋必须按 pin→axle 扣在轮轴砖、轮胎必须按 rim→tyre 扣在轮辋；接地口径按真实圆柱判', () => {
  // 组件级 fixture（不建 45 步计划）：底盘 + 一块轮轴砖 + 2 组轮对。
  // 「4 组轮位共面」是整车命题，只能在整车模型上判定；准备期不建整车，因此本测试
  // 只断言「接口链与圆柱接地口径本身正确」，不发布四轮共面的结论。
  const { b, wheels } = wheelRig();
  const model = b.model();
  assert.equal(wheels.length, 2);
  for (const w of wheels) {
    const rim = b.getPart(w.id);
    const tyre = b.getPart(w.tyreId);
    assert.ok(rim && tyre);
    assert.equal(rim.snap?.on, 'axleFront', `${w.id} 必须扣在轮轴砖的 pin 上，实际 ${rim.snap?.on}`);
    assert.equal(tyre.snap?.on, w.id, `${w.tyreId} 必须扣在 ${w.id} 上`);
    assert.ok(Number.isFinite(tyre.at[1]), '轮胎 at.y 必须是有限数（轮心可离格）');
  }
  // 接地口径本身必须是可复算的：同一份数据两次审计结果一致（不靠一次偶然读数）
  const wg = wheelAudit(model, catalog);
  assert.equal(wg.executed, true);
  const again = wheelAudit(model, catalog);
  assert.equal(again.groundY, wg.groundY);
  assert.equal(again.coplanar, wg.coplanar);
  assert.equal(wg.nested.length, wheels.length, `轮辋嵌套数应等于轮对数 ${wheels.length}`);
  assert.equal(wg.coplanar, true, `同轴两条轮胎必须共面，spread=${wg.spread}`);
  assert.deepEqual(wg.floating, [], `同轴两条轮胎不应有悬空轮：${JSON.stringify(wg.floating)}`);
});

// ---------------------------------------------------------------- 4) 歧义与去重（接口层已由 IC-7 覆盖，这里覆盖生成器侧接入）

test('[GM-10] 34103 硬上限 2 件：Step31 图例为空，计划不得为它新增实例', () => {
  const E = engine(31);
  buildPlan(E);
  const model = E.b.model();
  const counts = modelPartCounts(model);
  const n = counts.get('34103|0') || 0;
  assert.ok(n <= 2, `34103 实例数不得超过 BOM 上限 2，实际 ${n}`);
  // Step31 在计划里没有新件（constraints 的 Step31 图例本就是空）
  const step31 = (constraints.steps.find((s) => s.step === 31) || {}).legend || [];
  assert.deepEqual(step31, [], 'Step31 的图例必须为空（重复展示，不是新件）');
  // 计划里 Step31 没有任何 place 调用（trace 无 step===31 条目）
  assert.deepEqual(E.trace.filter((t) => t.step === 31), [], 'Step31 不得产生任何落位记录');
});

test('[GM-11] 85984 白 ×2 属于 Step19 决策：落位必须扣在点名父件且 ≥2 点；未落位则必须留失败记录', () => {
  const E = engine(20);
  buildPlan(E);
  const decided = E.trace.filter((t) => t.part === '85984' && t.color === 15 && t.step === 19);
  assert.equal(decided.length, 2, 'Step19 必须正好请求 2 件 85984 白（BOM 唯一余量）');
  for (const t of decided) {
    assert.ok(t.requested?.parents?.length >= 1, '必须点名父件');
    assert.ok((t.requested?.requireStudKinds || t.requested?.requireReceptorKinds), '必须点名接口 kind');
    if (t.status === 'placed') {
      assert.ok(t.actual.parent, 'placed 必须有实际父件');
      assert.ok(t.actual.engagedOnParent >= 2, 'placed 必须 ≥2 点扣合');
    } else {
      assert.equal(t.status, 'failed');
      assert.ok(t.attempts.length > 0 && t.attempts.every((a) => (a.error === null) === Boolean(a.ok)),
        '失败记录必须保留逐次尝试与原因');
    }
  }
});

// ---------------------------------------------------------------- 5) 人仔入舱（独立几何门）

/**
 * 独立座舱 fixture：6×6 底板 + 四角立柱 + 一块 6×6 车顶（id='roof'）。
 * 不依赖 45 步计划，只用来验证「人仔入舱」门的判据本身。
 */
function cabinRig({ withRoof = true, roofY = 13 } = {}) {
  const b = createBuilder({ catalog, meta: { name: 'cabin-rig' } });
  b.add('3958', 15, { at: [0, 0, 0], id: 'floor', step: 1 });          // 6×6 底板
  b.add('3069b', 15, { at: [1, 1, 3], id: 'seat', step: 2 });          // 座椅
  for (const [i, [x, z]] of [[0, 0], [5, 0], [0, 5], [5, 5]].entries()) {
    b.add('3005', 15, { at: [x, 1, z], id: `pillar${i}`, step: 3 });   // 四角立柱（1×1 砖）
  }
  if (withRoof) b.add('3958', 15, { at: [0, roofY, 0], id: 'roof', step: 4, allowFloat: true });
  const E = {
    b, catalog, constraints: { steps: [], focusChecks: [] },
    trace: [], failures: [], restSupports: null,
  };
  return E;
}

test('[GM-12] 人仔入舱门：缺车顶报 roof-missing，缺人仔链报 chain-missing（绝不 ok:true）', () => {
  // ① 没有车顶 → roof-missing
  const noRoof = cabinRig({ withRoof: false });
  const mic0 = minifigInCabin(noRoof.b.model(), catalog);
  assert.equal(mic0.ok, false);
  assert.equal(mic0.code, 'roof-missing');
  // ② 有车顶但没有四件人仔链 → chain-missing，并列出缺哪几件
  const withRoof = cabinRig({ withRoof: true });
  const mic1 = minifigInCabin(withRoof.b.model(), catalog);
  assert.equal(mic1.ok, false);
  assert.equal(mic1.code, 'chain-missing');
  assert.deepEqual(mic1.missing, MINIFIG_IDS);
});

test('[GM-13] 人仔求解在独立座舱里如实报告（有解/无解都必须带 measured，不许静默）', () => {
  const E = cabinRig({ withRoof: true, roofY: 13 });
  const mini = placeMinifig(E);
  assert.ok('ok' in mini);
  assert.ok(mini.measured, '必须带 measured（承重面数 / 候选数 / 车顶底面 / 链顶偏移）');
  assert.equal(typeof mini.measured.bearings, 'number');
  if (mini.measured.roofPresent) assert.equal(typeof mini.measured.roofUnderside, 'number');
  if (!mini.ok) {
    // 无解：必须给出可复核的原因与统计，且不得把人仔摆到车外
    assert.ok([
      'roof-missing', 'roof-no-boxes', // 前置缺失（上游失败）
      'minifig-no-rest-candidate', 'minifig-solver-error', 'minifig-not-serializable',
      'minifig-chain-failed', 'minifig-hips-failed',
      'minifig-outside-cabin', 'minifig-through-roof',
    ].includes(mini.code), `未知的失败码 ${mini.code}`);
    assert.equal(E.b.getPart('minifig'), null, '人仔不得被摆到车外充数');
  } else {
    assert.ok(mini.declaration && mini.declaration.face === '+y');
    const model = E.b.model();
    model.restSupports = E.restSupports;
    assert.equal(minifigInCabin(model, catalog).ok, true);
  }
});

test('[GM-14] 路锥可独立：底座落车外地面 y=0，锥体扣底座，不参与车体结构', () => {
  // 空车体 + 路锥：placeCones 只依赖 E.b / E.catalog，不需要 45 步计划。
  const b = createBuilder({ catalog, meta: { name: 'cones-rig' } });
  const E = { b, catalog, constraints: { steps: [], focusChecks: [] }, trace: [], failures: [] };
  const r = placeCones(E);
  assert.equal(r.ok, true, r.error);
  assert.equal(r.cones.length, 2);
  for (const c of r.cones) {
    const base = E.b.getPart(c.base);
    const cone = E.b.getPart(c.cone);
    assert.ok(base && cone);
    assert.equal(base.at[1], 0, '底座必须坐在 y=0 地面');
    assert.ok(base.at[0] > 12, '路锥在车外（x > 车体长度）');
    assert.equal(cone.snap?.on, c.base);
  }
});

// ---------------------------------------------------------------- 6) 局部切片口径（不建整车、不落盘、不 spawn）

test('[GM-15] 局部切片（Step 13）：每一件都有 trace，且失败件逐条可见', () => {
  const { E, plan } = partialPlan(13);
  const model = E.b.model();
  // buildPlan 会顺序走完全部 45 步，遇到 step > throughStep 时以 PlanLimit 正常返回
  // （plan.limited=true）——这正是「只建到第 N 步」的语义，不是失败。
  assert.equal(plan.limited, true, 'throughStep=13 必须以 PlanLimit 正常截断');
  assert.match(String(plan.throughStep), /step 13/);
  assert.ok(model.parts.length > 0);
  // 每个落位件都必须能在 trace 里找到（不允许「偷偷 add」）
  const tracedIds = new Set(E.trace.filter((t) => t.actual?.id).map((t) => t.actual.id));
  const untraced = model.parts.filter((p) => !tracedIds.has(p.id)).map((p) => p.id);
  assert.deepEqual(untraced, [], `有零件没有 trace 记录：${untraced.slice(0, 5)}`);
  assert.ok(E.trace.filter((t) => t.status === 'failed').every((t) => Array.isArray(t.attempts) && t.attempts.length > 0),
    '每一条失败 trace 都必须带 attempts 明细');
  assert.equal(E.failures.length, E.trace.filter((t) => t.status === 'failed').length,
    '失败清单与失败 trace 必须一一对应（不许多记/漏记）');
  // 失败记录必须带可读原因，不能只有 null
  for (const f of E.failures) {
    assert.equal(typeof f.error, 'string');
    assert.ok(f.error.length > 10, `失败原因过短：${f.error}`);
  }
});

test('[GM-16] BOM 对账口径：逐 (件号,颜色) 计算，缺/多分别报出（局部切片必须如实报缺件）', () => {
  const { model } = partialPlan(13);
  const rec = reconcileAgainstBom(model, bom);
  assert.equal(typeof rec.pass, 'boolean');
  assert.equal(rec.expectedInstances, 91);
  assert.equal(rec.modelInstances, model.parts.length);
  // Step 13 的切片远少于 91 件：必须如实 fail 并列出缺件键（不得把局部切片当完成）
  assert.equal(rec.pass, false, '局部切片绝不能通过 BOM 对账');
  assert.ok(rec.missing.length > 0);
  for (const m of rec.missing) assert.match(m.key, /^[^|]+\|\d+$/);
});

test('[GM-17] 不做全局最近目标搜索：局部切片里所有 placed 条目都点名了父件或显式标记为基座/车外', () => {
  const { E } = partialPlan(8);
  assert.ok(E.trace.length > 0);
  for (const t of E.trace) {
    if (t.status !== 'placed') continue;
    const isBase = t.part === '28324';
    const isGroundProp = t.part === '4740';
    if (isBase || isGroundProp) continue;
    assert.ok(t.actual?.parent, `${t.part}@${t.step} 没有父件（不允许自由落位）`);
    assert.ok(t.requested?.parents?.length || t.requested?.parent, `${t.part}@${t.step} 的 requested 没点名父件`);
    assert.ok(t.requested?.requireStudKinds || t.requested?.requireReceptorKinds,
      `${t.part}@${t.step} 的 requested 没点名接口 kind`);
  }
});
