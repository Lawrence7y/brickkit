// test/60239-assembly-readiness.test.mjs
//
// 本轮「侧围 22889 方向/父接口」与「人仔连接原点 vs 网格」两件事的**组件级**回归门禁。
//
// 纪律（与任务书一致）：
//   · 不跑完整 60239 生成器、不跑 render/booklet/export、不写 out/。
//   · 只跑孤立组件：13 步局部切片、**由说明书页 + 目录接口独立重建**的座舱 fixture、
//     单件 DAT 量测。
//   · **禁止把旧模型（examples/60239.brick.json / 60239.fixed.brick.json）的任何 at / note /
//     PLACEMENTS 当作依据**：座舱 fixture 的每一个 at 都由 buildPlan 的页面契约或
//     applyStrictPlacement 在真实目录上求值得到，测试里不出现任何硬编码的旧坐标。
//   · 每条断言都对应一个可复现的反例（先证明旧口径失败，再证明新口径通过）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  makeEngine, buildPlan, loadCatalog,
} from '../scripts/gen-60239-manual-v2.mjs';
import {
  measureMinifigDat, calibrationFromMeasurement, roundCalibrationToPlate,
  minifigDatCalibration, minifigChainOffsets, sourceHashes, CALIBRATION_SOURCES,
  auditCalibration, datCollisionProxies,
} from '../src/core/minifig-dat-calibration.js';
import { applyStrictPlacement } from '../src/core/interface-contract.js';
import {
  validate, partBoxes, partConnectors, partsConnected,
} from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSTRAINTS = path.join(ROOT, 'examples/60239.manual-constraints.v2.json');
const constraints = JSON.parse(fs.readFileSync(CONSTRAINTS, 'utf8'));

// ---------------------------------------------------------------- ① 侧围方向/父接口

test('AR-1 30414 的真实方向是「侧凸点朝车头」，父件是底盘车头端（p9 Step6）', () => {
  const catalog = loadCatalog();
  const E = makeEngine({ catalog, constraints, throughStep: 6 });
  buildPlan(E);
  const snot = E.b.getPart('snotBrick');
  assert.ok(snot, '30414 必须落位');
  // 官方 p9 Step6 左图：30414 横放在车头端 x0..1 一列、rot 270、侧凸点朝 -x。
  // 坐标由 applyStrictPlacement 在真实目录上求出（不是抄任何旧模型）。
  assert.deepEqual(snot.at, [0, 2.5, 1], '30414 必须落在车头端 x0..1 列，不是座舱内侧台阶');
  assert.equal(snot.rot, 270);
  const conn = partConnectors(snot, catalog.parts['30414']);
  const sides = conn.studs.filter((s) => s.dir !== '+y');
  assert.equal(sides.length, 4, '30414 有 4 颗侧凸点');
  assert.ok(sides.every((s) => s.dir === '-x'), `侧凸点必须全部朝 -x（车头），实得 ${JSON.stringify([...new Set(sides.map((s) => s.dir))])}`);
  // 反例：旧口径 rot=180 在 z1..2 台阶 —— 侧凸点朝 -z，与说明书前杠接口不符
  const legacy = { id: 'legacy', part: '30414', at: [4, 2.5, 1], rot: 180, up: '+y' };
  const legacySides = partConnectors(legacy, catalog.parts['30414']).studs.filter((s) => s.dir !== '+y');
  assert.ok(legacySides.every((s) => s.dir === '-z'), '反例自检：旧位置侧凸点朝 -z，不是车头');
});

test('AR-2 沙色 3002 让开 30414 占 x1..4（否则 6 凸点被吃）', () => {
  const catalog = loadCatalog();
  const E = makeEngine({ catalog, constraints, throughStep: 6 });
  buildPlan(E);
  const sand = E.b.getPart('sandBrick');
  assert.ok(sand);
  assert.deepEqual(sand.at, [1, 2.5, 2]);
  assert.equal(E.b.getPart('snotBrick').at[0], 0, '30414 与 3002 必须并排而不是互相挤压');
});

test('AR-3 13 步局部切片：全部落位、validate 零 error 零 warning（含 seam/motion 审计）', () => {
  const catalog = loadCatalog();
  const E = makeEngine({ catalog, constraints, throughStep: 13 });
  buildPlan(E);
  const failed = E.trace.filter((t) => t.status === 'failed');
  assert.deepEqual(failed, [], `13 步切片不得有失败落位：${JSON.stringify(failed.map((f) => [f.step, f.part, f.code]))}`);
  const model = E.b.model();
  for (const id of ['sideWall1', 'sideWall2', 'police1', 'police2', 'roofRail1', 'roofRail2']) {
    assert.ok(E.b.getPart(id), `第二块侧围链路必须完整：缺 ${id}`);
  }
  // 两块侧围必须左右对称分居 z 两侧
  assert.deepEqual(E.b.getPart('sideWall1').at, [3, 2.5, 4]);
  assert.deepEqual(E.b.getPart('sideWall2').at, [3, 2.5, 0]);
  const v = validate(model, E.catalog, { seamAudit: true, motionAudit: true, assemblyAudit: true });
  assert.deepEqual(v.errors, [], JSON.stringify(v.errors.slice(0, 3)));
  assert.deepEqual(v.warnings, [], JSON.stringify(v.warnings.slice(0, 3)));
});

// ---------------------------------------------------------------- ② 人仔链 DAT 量测与校准

test('AR-4 官方 .dat 量测：髋榫基面 5、榫尖 6.375、躯干壳底 0.86、肩平面 4.86、头顶凸点基面 3', () => {
  const m = measureMinifigDat();
  assert.equal(m.derived.hipStudBasePlates, 5, '胯顶面（hipstud 底面）= 零件底 + 5 片（73200 腿底 40 LDU）');
  assert.equal(m.derived.hipStudTipPlates, 6.375, 'hipstud 实体 y 0..−11 LDU = 1.375 片（尖端，不是配合面）');
  assert.equal(m.derived.torsoShellBottomPlates, 0.86, '76382 壳底 = 4.86 − 32/8 = 0.86 片');
  assert.equal(m.derived.torsoShoulderPlates, 4.86, '973 躯干顶面 y=0 → 4.86 片（头的落座面）');
  assert.equal(m.derived.torsoNeckTubeTipPlates, 6.36, '颈柱尖 = 4.86 + 12/8 = 6.36 片');
  assert.equal(m.derived.headStudBasePlates, 3, '头顶凸点基面 = 头体高 24 LDU = 3 片');
  assert.equal(m.derived.headStudHeightPlates, 0.5, 'stud2a 高 4 LDU = 0.5 片');
  assert.equal(m.derived.headTotalPlates, 3.5, '3626b 实体总高 28 LDU = 3.5 片（含凸点）');
  assert.equal(m.derived.capMeshBottomPlates, 0.994, '11303 实体最低点 7.952 LDU ≈ 0.994 片（相对帽底）');
  // 源 hash 必须与仓内 .dat 字节一致（改一个字节必须让本测试变红）
  const now = sourceHashes();
  for (const rel of CALIBRATION_SOURCES) {
    assert.match(now[rel] || '', /^[0-9a-f]{64}$/, `${rel} 缺 .dat 或不可读`);
  }
  assert.deepEqual(now, m.sources, '量测期间官方 .dat 不得变动');
});

test('AR-5 校准前反例：旧目录 (ly 6 / 0) 让躯干壳底悬空 1.86 片，但连接器仍「重合」', () => {
  const catalog = loadCatalog();
  const legsPlates = catalog.parts['73200'].ldrawOrigin[1];            // 5
  const torsoOrigin = catalog.parts['76382'].ldrawOrigin[1];           // 4.86
  const shellBottomLocal = torsoOrigin - 32 / 8;                        // 0.86（973 实体底 32 LDU）
  const legacyTorsoAt = 6;                                             // 旧目录 peg ly=6 → 躯干 at 6
  const hips = { id: 'h', part: '73200', color: 272, at: [0, 0, 0], rot: 0, up: '+y', pose: 'seated-v1' };
  const hipsTop = Math.max(...partBoxes(hips, catalog.parts['73200']).map((b) => b.y1));
  assert.equal(hipsTop, 5, '胯顶面（盒）= 5 片');
  assert.equal(legsPlates, 5);
  const legacyShellBottom = legacyTorsoAt + shellBottomLocal;
  const gap = legacyShellBottom - hipsTop;
  assert.ok(Math.abs(gap - 1.86) < 1e-9, `旧口径下躯干壳底必须悬空 1.86 片（实测 ${gap.toFixed(3)}）`);
  // 关键：连接器仍然「重合」（所以 validate 不报），但实体之间有 1.86 片空隙 —— 假扣合
  const legacyTorso = { id: 't', part: '76382', color: 212, at: [0, legacyTorsoAt, 0], rot: 0, up: '+y' };
  assert.equal(partsConnected(hips, catalog.parts['73200'], legacyTorso, catalog.parts['76382']), true,
    '旧口径的 peg↔socket 位置仍重合，validate 不会报错，但网格上有 1.86 片缝');
});

test('AR-6 校准后：躯干壳底精确贴住胯顶面（零残差、零取整）', () => {
  const base = loadCatalog();
  const cal = minifigDatCalibration(base);
  assert.equal(cal.rounding, 'none', '默认路径不得取整');
  assert.ok(cal.diff.length >= 3, `校准必须至少改 3 个字段（73200.pegs、76382.sockets、76382.pegs），实得 ${JSON.stringify(cal.diff.map((d) => `${d.partId}.${d.field}`))}`);
  // 所有连接面必须是精确值：既没有被改写，也没有 0.14 片残差
  for (const r of cal.residuals) {
    assert.equal(r.rounded, false, `连接面不得被取整：${JSON.stringify(r)}`);
    assert.equal(r.residualPlates, 0, `连接面不得有取整残差：${JSON.stringify(r)}`);
  }
  const O = cal.offsets;
  const shellBottomLocal = cal.measurement.derived.torsoShellBottomPlates;   // 0.86
  assert.equal(O.torso, 4.14, '躯干 offset = 髋榫基面(5) − 躯干壳底(0.86)');
  const hipsTop = 5;
  const shellBottom = O.torso + shellBottomLocal;                             // 4.14 + 0.86 = 5.00
  assert.ok(Math.abs(shellBottom - hipsTop) < 1e-9,
    `校准后躯干壳底必须与胯顶面精确重合（差 ${(shellBottom - hipsTop).toFixed(6)} 片）`);
  // 旧口径必须仍在反例函数里可复现（不是删掉证据，而是不再默认使用）
  const legacy = roundCalibrationToPlate(calibrationFromMeasurement(cal.measurement));
  assert.ok(legacy.residuals.length >= 1, '旧口径的取整残差必须仍可复现，供对照');
  assert.ok(legacy.residuals.every((r) => Math.abs(Math.abs(r.residualPlates) - 0.14) < 1e-9),
    `旧口径残差恰为 0.14 片（4.86→5 / 0.86→1），实得 ${JSON.stringify(legacy.residuals.map((r) => r.residualPlates))}`);
  // 校准只动 minifig / boxes，不动 ldrawOrigin
  for (const partId of Object.keys(cal.calibration)) {
    assert.deepEqual(cal.catalog.parts[partId].ldrawOrigin, base.parts[partId].ldrawOrigin, `${partId} 的 ldrawOrigin 不得被校准改写`);
  }
  // 默认不申请碰撞代理（改碰撞口径必须显式申请）
  assert.deepEqual(cal.boxDiff, [], '默认不得改写 boxes');
  const withProxies = minifigDatCalibration(base, { applyBoxProxies: true });
  assert.ok(withProxies.boxDiff.length >= 1, '显式申请时必须给出碰撞代理差异（并带 source/reason）');
  for (const d of withProxies.boxDiff) {
    assert.ok(d.source && d.reason, `碰撞代理必须带来源与理由：${JSON.stringify(d)}`);
  }
});

test('AR-7 校准后的人仔链四件真实互扣（DAT 精确面；盒级零重叠）', () => {
  const cal = minifigDatCalibration(loadCatalog(), { applyBoxProxies: true });
  const O = cal.offsets;
  const cat = cal.catalog;
  // 生产路径：builder.tryAdd + 显式 mount。非整数层（躯干 4.14）必须靠 mount 表达
  // 「与父件的真实扣合」——validate 会复核 adj 里确有这条边，伪造即 mount-disconnected。
  const b = createBuilder({ catalog: cat, meta: { name: 'minifig-chain', front: '+x' } });
  const hipsRes = b.tryAdd('73200', 272, {
    at: [0, 0, 0], pose: 'seated-v1', allowFloat: true, step: 1, id: 'minifig',
    note: '链首：坐姿下肢落 y=0 地面（本 fixture 只验链内扣合）',
  });
  assert.equal(hipsRes.ok, true, hipsRes.message);
  const chain = [
    ['76382', 212, 'minifigTorso', 'minifig', ['minifig'], ['minifig'], 2],
    ['3626b', 14, 'minifigHead', 'minifigTorso', ['minifig'], ['minifig'], 3],
    ['11303', 272, 'minifigHat', 'minifigHead', ['top'], ['antistud'], 4],
  ];
  const placed = { minifig: hipsRes.part };
  for (const [part, color, id, parent, sk, rk, step] of chain) {
    const r = b.tryAdd(part, color, {
      on: parent, requireStudKinds: sk, requireReceptorKinds: rk, minEngagedConnectors: 1,
      mount: parent, step, id, note: `chain @${step}`,
    });
    assert.equal(r.ok, true, `${id} 必须落位：${r.message}`);
    placed[id] = r.part;
  }
  assert.ok(Math.abs(placed.minifigTorso.at[1] - O.torso) < 1e-9, `躯干 at 必须 = 链偏移 ${O.torso}，实得 ${placed.minifigTorso.at[1]}`);
  assert.equal(placed.minifigHead.at[1], O.head);
  assert.equal(placed.minifigHat.at[1], O.hat);
  const link = (a, c) => partsConnected(placed[a], cat.parts[placed[a].part], placed[c], cat.parts[placed[c].part]);
  assert.ok(link('minifig', 'minifigTorso'), 'hip peg ↔ torso socket 必须扣合');
  assert.ok(link('minifigTorso', 'minifigHead'), 'torso neck ↔ head socket 必须扣合');
  assert.ok(link('minifigHead', 'minifigHat'), 'head top stud ↔ cap antistud 必须扣合');
  assert.equal(link('minifig', 'minifigHat'), false, '跨级（胯↔帽）不得成立');
  const overlap = (a, c) => {
    let worst = 0;
    for (const x of partBoxes(placed[a], cat.parts[placed[a].part])) for (const y of partBoxes(placed[c], cat.parts[placed[c].part])) {
      const ox = Math.min(x.x1, y.x1) - Math.max(x.x0, y.x0);
      const oy = Math.min(x.y1, y.y1) - Math.max(x.y0, y.y0);
      const oz = Math.min(x.z1, y.z1) - Math.max(x.z0, y.z0);
      if (ox > 0.04 && oz > 0.04) worst = Math.max(worst, oy);
    }
    return worst;
  };
  assert.ok(overlap('minifig', 'minifigTorso') <= 1e-6, `校准 + DAT 代理下 hips↔torso 必须零重叠，实得 ${overlap('minifig', 'minifigTorso')}`);
  assert.ok(overlap('minifigTorso', 'minifigHead') <= 1e-6, `torso↔head 必须零重叠，实得 ${overlap('minifigTorso', 'minifigHead')}`);
  assert.ok(overlap('minifigHead', 'minifigHat') <= 1e-6, `head↔hat 必须零重叠，实得 ${overlap('minifigHead', 'minifigHat')}`);
  const v = validate(b.model(), cat, { seamAudit: true, motionAudit: true, assemblyAudit: true });
  assert.equal(v.ok, true, JSON.stringify(v.errors.slice(0, 4)));
  assert.deepEqual(v.warnings, [], JSON.stringify(v.warnings.slice(0, 4)));
});

// ---------------------------------------------------------------- ③ 座舱装配可行性（独立来源）

/**
 * 独立座舱 fixture：**只由说明书页契约 + 真实目录接口**重建。
 *
 * 来源逐条（不引用任何旧模型的 at / note / PLACEMENTS）：
 *   · 底盘 + Step2..13 的围框：直接复用 buildPlan 的页面契约（其坐标由 applyStrictPlacement
 *     在目录上求出，见 AR-1..AR-3）。
 *   · 后坡 60477 ×2（p21 Step26）、车顶 98281（p31 Step43）：本文件用 applyStrictPlacement
 *     以页面给的父件（roofRail 3666）与接口 kind 求值，region 限制在底盘足迹 x0..12 / z0..6。
 *   · 不引入仪表台/方向盘/后窗等「旧模型座舱」件：它们的 at 只在旧模型里存在，
 *     把旧 at 搬进来就等于用旧模型当官方尺寸依据。
 */
function pageSourcedCabin() {
  const catalog = loadCatalog();
  const E = makeEngine({ catalog, constraints, throughStep: 13 });
  buildPlan(E);
  const place = (part, color, id, contracts, step) => {
    for (const c of contracts) {
      const r = applyStrictPlacement(E.b, E.catalog, part, color, c, { step, id, note: `fixture ${id} @p${step}` });
      if (r.ok) return r;
    }
    return null;
  };
  const ON_CAR = { x: [0, 12], z: [0, 6] };
  const slope1 = place('60477', 15, 'rearSlope1', [
    { parents: ['roofRail1', 'roofRail2'], requireStudKinds: ['top'], minEngaged: 1, region: ON_CAR },
  ], 26);
  const slope2 = place('60477', 15, 'rearSlope2', [
    { parents: ['roofRail1', 'roofRail2'], requireStudKinds: ['top'], minEngaged: 1, region: ON_CAR },
  ], 26);
  assert.ok(slope1 && slope2, 'p21 Step26 的两块 60477 必须能在 roofRail 上求值');
  const roof = place('98281', 15, 'roof', [
    { parents: ['rearSlope1', 'rearSlope2'], requireStudKinds: ['top'], minEngaged: 1, region: ON_CAR },
    { parents: ['roofRail1', 'roofRail2'], requireStudKinds: ['top'], minEngaged: 4, region: ON_CAR },
  ], 43);
  assert.ok(roof, 'p31 Step43 的车顶必须能在页面父件上求值');
  const model = E.b.model();
  model.steps = [...new Set(model.parts.map((p) => p.step))].sort((a, b) => a - b).map((n) => ({ n }));
  return { model, catalog: E.catalog, baseCatalog: catalog };
}

test('AR-8 独立座舱 fixture（页面契约求值）自身 validate 通过，与旧模型无关', () => {
  const { model, catalog } = pageSourcedCabin();
  const ids = model.parts.map((p) => p.id);
  assert.ok(ids.includes('roof'), '车顶必须落位');
  assert.ok(model.parts.length >= 24, `fixture 应包含 13 步围框 + 2 坡 + 车顶（实得 ${model.parts.length} 件）`);
  // 车顶必须压在围框上方（页面 p31），不是浮在别处
  const roof = model.parts.find((p) => p.id === 'roof');
  const roofBoxes = partBoxes(roof, catalog.parts[roof.part]);
  const roofUnder = Math.min(...roofBoxes.map((b) => b.y0));
  assert.ok(roofUnder >= 7.5, `车顶下表面应落在围框顶（≥7.5 片），实得 ${roofUnder}`);
  const v = validate(model, catalog, { seamAudit: true, motionAudit: true, assemblyAudit: true });
  assert.deepEqual(v.errors, [], JSON.stringify(v.errors.slice(0, 4)));
  assert.deepEqual(v.warnings, [], JSON.stringify(v.warnings.slice(0, 4)));
});

test('AR-9 独立座舱 + 校准人仔链：穷举摆位无零穿模解（如实阻塞，不是「官方车不能装人」）', () => {
  // 负结论证据，不做「凑绿」。穷举范围固定为 4 rot × x 1..7.5(0.5) × z 0.5..4(0.5) ×
  // 座面抬高 0..2(0.125)，判据 = 人仔链四件盒 vs fixture 全部盒零重叠。
  //
  // 结论的适用范围必须写清：**只在「本 fixture 的几何 + 本校准假设」下无解**。
  // 它不能推出「60239 官方车装不下人仔」——fixture 只含 13 步围框 + 2 坡 + 车顶，
  // 缺仪表台/方向盘/后窗/车门等真实件，且「坐姿 hips 底面落座舱地板」这一坐姿假设本身未证实。
  const { model, catalog } = pageSourcedCabin();
  const cal = minifigDatCalibration(catalog, { applyBoxProxies: true });
  const cat = cal.catalog;
  const O = cal.offsets;
  const boxesOf = (p) => partBoxes(p, cat.parts[p.part]);
  const obstacles = model.parts.map((p) => ({ id: p.id, boxes: boxesOf(p) }));
  const hit = (A, B) => {
    for (const a of A) for (const b of B) {
      const ox = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
      const oy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
      const oz = Math.min(a.z1, b.z1) - Math.max(a.z0, b.z0);
      if (ox > 0.02 && oy > 0.02 && oz > 0.02) return true;
    }
    return false;
  };
  const chainAt = (x, z, rot, hipAt) => [
    { id: 'm', part: '73200', at: [x, hipAt, z], rot, up: '+y', pose: 'seated-v1' },
    { id: 't', part: '76382', at: [x, hipAt + O.torso, z], rot, up: '+y' },
    { id: 'h', part: '3626b', at: [x + 1, hipAt + O.head, z + 1], rot, up: '+y' },
    { id: 'c', part: '11303', at: [x + 1, hipAt + O.hat, z + 1], rot, up: '+y' },
  ].map((p) => ({ ...p, boxes: boxesOf(p) }));

  let tested = 0;
  const feasible = [];
  const nearMiss = [];
  for (const rot of [0, 90, 180, 270]) {
    for (let x = 1; x <= 7.5 + 1e-9; x += 0.5) {
      for (let z = 0.5; z <= 4 + 1e-9; z += 0.5) {
        for (let dy = 0; dy <= 2 + 1e-9; dy += 0.125) {
          tested++;
          // hips 坐姿盒最低面 = at + 2.375；座舱地板 0.5 → hipAt 从 0.5 − 2.375 + dy 起
          const hipAt = +(0.5 - 2.375 + dy).toFixed(4);
          const chain = chainAt(x, z, rot, hipAt);
          let blocked = null;
          for (const m of chain) {
            const bad = obstacles.filter((ob) => hit(m.boxes, ob.boxes));
            if (bad.length) { blocked = `${m.id}↔${bad.map((o) => o.id)[0]}`; break; }
          }
          if (blocked) { if (nearMiss.length < 5) nearMiss.push({ rot, x, z, hipAt, blocked }); continue; }
          feasible.push({ rot, x, z, hipAt, chainTop: Math.max(...chain.flatMap((m) => m.boxes.map((b) => b.y1))) });
        }
      }
    }
  }
  assert.equal(tested, 7616, `穷举规模固定为 7616（实得 ${tested}）`);
  assert.deepEqual(feasible, [], `不得出现零穿模摆位：${JSON.stringify(feasible.slice(0, 3))}`);
  assert.ok(nearMiss.length > 0, '必须至少记录一条被围框件挡住的摆位作为反例样本');
});

test('AR-10 座舱冲突的量化根因（只对本 fixture 成立）：围框顶 10.5 片 < 帽顶 12 片', () => {
  const { model, catalog } = pageSourcedCabin();
  const cal = minifigDatCalibration(catalog, { applyBoxProxies: true });
  const cat = cal.catalog;
  const O = cal.offsets;
  const roof = model.parts.find((p) => p.id === 'roof');
  const roofUnder = Math.min(...partBoxes(roof, cat.parts['98281']).map((b) => b.y0));
  assert.equal(roofUnder, 10.5, '98281 周边下表面在 10.5 片（与 DAT/目录盒一致）');
  const seat = 0.5;                                   // 28324 中央凹槽顶面（座舱地板）
  const need = (seat - 2.375) + O.hat + 2.34;         // hips 最低盒 2.375 + 帽偏移 + 帽高
  assert.equal(O.hat, 12, '帽偏移 = 头偏移(9) + 头顶凸点基面(3)');
  assert.ok(need - roofUnder > 1.0,
    `人仔链比本 fixture 的座舱净空高 ${(need - roofUnder).toFixed(2)} 片（帽顶 ${need.toFixed(2)} vs 车顶 ${roofUnder}）`);
  // 该结论的边界：只证明「28.4 件的围框 + 车顶」这一几何下无解
  assert.ok(model.parts.length < 30, 'fixture 规模必须小于整车（否则就不该叫组件级 fixture）');
});

// ---------------------------------------------------------------- ④ 校准来源可复核

test('AR-11 校准 API 幂等、不改输入 catalog、且 11303 不再被编造承榫孔', () => {
  const base = loadCatalog();
  const snapshot = JSON.stringify(base.parts['73200'].minifig) + '|' + JSON.stringify(base.parts['76382'].minifig) + '|' + JSON.stringify(base.parts['11303'].minifig);
  const a = calibrationFromMeasurement(measureMinifigDat());
  const audit = auditCalibration(a);
  assert.equal(audit.rounding, 'none');
  assert.deepEqual(audit.residuals.filter((r) => r.rounded), [], '精确路径不得有取整条目');
  const r2 = auditCalibration(calibrationFromMeasurement(measureMinifigDat()));
  assert.deepEqual(r2.calibration, audit.calibration, '重复校准必须得到同一结果');
  // 11303：官方 DAT 里帽底没有承榫管 → 校准必须把它清空，而不是换个 ly 继续用
  assert.deepEqual(a['11303'].minifig.sockets ?? [], [], '11303 不得有 minifig.sockets（DAT 无帽底承榫管）');
  const again = JSON.stringify(base.parts['73200'].minifig) + '|' + JSON.stringify(base.parts['76382'].minifig) + '|' + JSON.stringify(base.parts['11303'].minifig);
  assert.equal(again, snapshot, 'applyMinifigDatCalibration 不得修改传入的 catalog');
  // 目录迁移仍是 blocker：校准只作用于副本
  const cal = minifigDatCalibration(base);
  assert.notDeepEqual(cal.catalog.parts['73200'].minifig, base.parts['73200'].minifig, '副本必须已校准');
  assert.deepEqual(loadCatalog().parts['73200'].minifig, base.parts['73200'].minifig, '磁盘目录必须保持旧值（未授权迁移）');
  // 碰撞代理必须标明来源，且只改 y 区间
  const proxies = datCollisionProxies(cal.measurement, base);
  assert.ok(proxies.length >= 1);
  for (const p of proxies) {
    assert.ok(p.source && p.reason, `${p.partId} 的碰撞代理必须带 source/reason`);
    for (const [x0, x1, , , z0, z1] of p.boxes) {
      const old = p.before;
      assert.ok(x0 >= Math.min(...old.map((b) => b[0])) - 1e-9 && x1 <= Math.max(...old.map((b) => b[1])) + 1e-9, `${p.partId} 代理不得扩大 x 包络`);
      assert.ok(z0 >= Math.min(...old.map((b) => b[4])) - 1e-9 && z1 <= Math.max(...old.map((b) => b[5])) + 1e-9, `${p.partId} 代理不得扩大 z 包络`);
    }
  }
});
