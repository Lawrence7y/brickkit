// Track B / Phase B2.1：可达上界标定工具（tools/part-reach-ceiling.mjs）。
//
// 本文件钉死的是「上界怎么算」这件事本身，而不是某一个数字：
//   1) 自比（同一份实心模型当占据体）→ reach = gtParts、三个上界全 1；
//   2) 空占据 → 上界全 0 且 available:false（不得读成通过）；
//   3) 家族分层只缩分子不缩分母（同一份占据，B1a 上界 ≤ B2 上界）；
//   4) 平移搜索能救回整体错开的产物（错开 2 格仍应 reach = gtParts）；
//   5) 夹具里三模型的上界与计划 §2.10 表逐数字一致（复算不出先查算法，别改表）。
//
// 注意自比为什么**不一定**是 1：真值侧检索框用 AABB、产出侧用实体积，空心件（门框/拱门）的腔体在
// 产物侧是空的，AABB 里那一块覆盖不到。所以（1）用实心件搭的塔来钉，cottage/mecha 的自比数字另有断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  computeReachCeiling, defaultModelKey, familyOfDef, PART_F1_CEILINGS_SCHEMA,
} from '../tools/part-reach-ceiling.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

/** 全实心件塔（3001/3004/3005）：AABB 与实体积逐格一致，自比必为 1。 */
const solidTower = () => ({
  format: 'brickbuild',
  version: '0.3',
  meta: { name: 'solid-tower', front: '+z' },
  parts: [
    { id: 'a1', part: '3001', color: 71, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'a2', part: '3004', color: 4, at: [0, 3, 0], rot: 0, step: 2 },
    { id: 'a3', part: '3004', color: 14, at: [2, 3, 0], rot: 0, step: 2 },
    { id: 'a4', part: '3004', color: 4, at: [0, 3, 2], rot: 0, step: 2 },
    { id: 'a5', part: '3005', color: 15, at: [0, 6, 0], rot: 0, step: 3 },
  ],
  steps: [{ n: 1 }, { n: 2 }, { n: 3 }],
});

const shiftModel = (model, [dx, dy, dz]) => ({
  ...model,
  parts: model.parts.map((p) => ({ ...p, at: [p.at[0] + dx, p.at[1] + dy, p.at[2] + dz] })),
});

test('上界工具：实心模型拿自己当占据体 → R=1、Part-only / Part+Color / 连接上界全 1', () => {
  const tower = solidTower();
  const r = computeReachCeiling({ truthModel: tower, occupancyModel: tower, familyTier: 'B2' });
  assert.equal(r.available, true);
  assert.equal(r.reach, r.gtParts);
  assert.equal(r.reachColor, r.gtParts);
  assert.equal(r.partOnlyMax, 1);
  assert.equal(r.partColorMax, 1);
  assert.equal(r.connMax, 1);
  assert.deepEqual(r.shift, [0, 0, 0]);
  assert.deepEqual(r.reasons, []);
});

test('上界工具：空占据 → R=0，available:false，且不得声称达标', () => {
  const tower = solidTower();
  const missing = computeReachCeiling({ truthModel: tower, occupancyModel: null, familyTier: 'B2' });
  assert.equal(missing.available, false);
  assert.equal(missing.partOnlyMax, 0);
  assert.equal(missing.partColorMax, 0);
  assert.equal(missing.connMax, 0);
  assert.ok(missing.reasons.length > 0, '不可用必须给理由，不能静默返回 0');

  const emptyModel = computeReachCeiling({ truthModel: tower, occupancyModel: { parts: [] }, familyTier: 'B2' });
  assert.equal(emptyModel.available, false);
  assert.equal(emptyModel.partOnlyMax, 0);

  // 全是不占格零件（occupies:false）同样是 0 占据
  const decorative = {
    parts: [
      { id: 'd1', part: '3001', color: 71, at: [0, 0, 0], rot: 0 },
    ],
  };
  const hollowTruth = computeReachCeiling({ truthModel: tower, occupancyModel: decorative, familyTier: 'B2' });
  assert.ok(hollowTruth.reach < tower.parts.length);
});

test('上界工具：平移搜索能救回整体错开的产物（错开 2 格 / 1 片仍是 R=1）', () => {
  const tower = solidTower();
  const moved = shiftModel(tower, [-2, 1, 2]);
  const r = computeReachCeiling({ truthModel: tower, occupancyModel: moved, familyTier: 'B2' });
  assert.equal(r.reach, r.gtParts);
  assert.equal(r.partOnlyMax, 1);
  // shift 是「加在真值侧」的位移：产物整体 +2 格 ⇒ 真值侧要 -2 才对得上
  assert.deepEqual(r.shift, [-2, 1, 2]);
});

// ---------------------------------------------------------------- 旁挂诊断：外露表面取色

/**
 * 「外表面颜色正确、内芯被邻居污染」的合成用例。
 *
 * 真值：4 根 `3005`（1×1×3 砖、色 71）立在产出实体的内芯位置；
 * 产出：同一块 4×4×3 实体，**只有顶面 y=2 是正确色 71**，其余格（含侧壁与内芯）全被邻居色 1 污染。
 *
 * 每根真值件的 3 格中，y=0/y=1 是内芯（底面 −y 是接地阴影面、不计外露），y=2 才是外露表面：
 *   · 全实体体积多数票 → 色 1 : 色 71 = 2 : 1 → 判「颜色不符」；
 *   · 仅外露表面多数票 → 只有 y=2 那格（色 71）→ 判「颜色相符」。
 * 于是 `partColorSurfaceMax` 必须高于 `partColorMax`——这正是「按件只从外表面取色」与
 * `resolvePlacementColor` 的「整实体体积取色」之间的上界差。
 */
function surfaceContaminatedPair() {
  const truth = {
    format: 'brickbuild',
    version: '0.3',
    meta: { name: 'surface-core', front: '+z' },
    parts: [
      { id: 't1', part: '3005', color: 71, at: [1, 0, 1], rot: 0, step: 1 },
      { id: 't2', part: '3005', color: 71, at: [1, 0, 2], rot: 0, step: 1 },
      { id: 't3', part: '3005', color: 71, at: [2, 0, 1], rot: 0, step: 1 },
      { id: 't4', part: '3005', color: 71, at: [2, 0, 2], rot: 0, step: 1 },
    ],
    steps: [{ n: 1 }],
  };
  const produced = { ...truth, parts: [] };
  for (const x of [0, 1, 2, 3]) {
    for (const z of [0, 1, 2, 3]) {
      produced.parts.push({ id: `f_${x}_${z}`, part: '3024', color: 1, at: [x, 0, z], rot: 0, step: 1 });
      produced.parts.push({ id: `m_${x}_${z}`, part: '3024', color: 1, at: [x, 1, z], rot: 0, step: 1 });
      produced.parts.push({ id: `t_${x}_${z}`, part: '3024', color: 71, at: [x, 2, z], rot: 0, step: 1 });
    }
  }
  return { truth, produced };
}

test('上界诊断：外表面取色 vs 全实体体积取色 → partColorSurfaceMax > partColorMax（外表面正确、内芯被邻居污染）', () => {
  const { truth, produced } = surfaceContaminatedPair();
  const r = computeReachCeiling({ truthModel: truth, occupancyModel: produced, familyTier: 'B2' });

  // 几何上四件都够得着（覆盖不受颜色影响）：旁挂字段不得把 reach / partOnlyMax 带偏
  assert.equal(r.reach, 4);
  assert.equal(r.gtParts, 4);
  assert.equal(r.partOnlyMax, 1);
  assert.deepEqual(r.shift, [0, 0, 0]);

  // 体积多数票被内芯污染：一件都对不上 → 既有 partColorMax 为 0（口径与改动前一致）
  assert.equal(r.reachColor, 0);
  assert.equal(r.partColorMax, 0);

  // 仅外表面取色：四件全对 → 旁挂上界 1
  assert.equal(r.reachColorSurface, 4);
  assert.equal(r.partColorSurfaceMax, 1);
  assert.ok(r.partColorSurfaceMax > r.partColorMax,
    `表面取色上界应高于体积取色：${r.partColorSurfaceMax} vs ${r.partColorMax}`);

  // 旁挂字段也必须服 全部既有不变式
  assert.ok(r.reachColor <= r.reach, 'reachColor 不得超过 reach');
  assert.ok(Number.isFinite(r.partColorSurfaceMax));
});

test('上界诊断：真值件完全埋在产出实体内部（无外露格）→ 回退全部体素，而不是判成颜色不符', () => {
  const truth = {
    format: 'brickbuild',
    version: '0.3',
    meta: { name: 'buried-core', front: '+z' },
    // 5×5×5 实心方块里的一根 1×1×3：y=0/y=1/y=2 三格均不在实体表面（y=3 已骱上）
    parts: [{ id: 'b1', part: '3005', color: 71, at: [2, 0, 2], rot: 0, step: 1 }],
    steps: [{ n: 1 }],
  };
  const produced = { ...truth, parts: [] };
  for (const x of [0, 1, 2, 3, 4]) {
    for (const z of [0, 1, 2, 3, 4]) {
      for (const y of [0, 1, 2, 3, 4]) {
        produced.parts.push({ id: `k_${x}_${y}_${z}`, part: '3024', color: 71, at: [x, y, z], rot: 0, step: 1 });
      }
    }
  }
  const r = computeReachCeiling({ truthModel: truth, occupancyModel: produced, familyTier: 'B2' });
  assert.equal(r.reach, 1);
  // 回退口径 = 体积口径：若把「无外露格」当成「颜色不符」，这里会变成 0
  assert.equal(r.reachColor, 1);
  assert.equal(r.reachColorSurface, 1);
  assert.equal(r.partColorSurfaceMax, r.partColorMax);

  // 空占据同样不得拿表面票冒充「测过了」
  const missing = computeReachCeiling({ truthModel: truth, occupancyModel: null, familyTier: 'B2' });
  assert.equal(missing.available, false);
  assert.equal(missing.reachColorSurface, 0);
  assert.equal(missing.partColorSurfaceMax, 0);
});

test('上界工具：家族分层只缩分子不缩分母（B1a ≤ B1b ≤ B1c ≤ B2）', () => {
  // 混合家族：矩形砖 + 圆砖 + 平板(tile)。B1a 只认 rect/slope/round，tile 只在 B1b 起被承认。
  const tower = solidTower();
  const mixed = {
    ...tower,
    parts: [
      ...tower.parts,
      { id: 'b1', part: '3069b', color: 1, at: [0, 9, 0], rot: 0, step: 4 },
      { id: 'b2', part: '3069b', color: 1, at: [0, 10, 0], rot: 0, step: 4 },
    ],
  };
  const byTier = {};
  for (const tier of ['B1a', 'B1b', 'B1c', 'B2']) {
    byTier[tier] = computeReachCeiling({ truthModel: mixed, occupancyModel: mixed, familyTier: tier });
  }
  for (const r of Object.values(byTier)) assert.equal(r.gtParts, mixed.parts.length, '分母恒为全部真值件');
  assert.ok(byTier.B1a.partOnlyMax <= byTier.B1b.partOnlyMax, 'B1a 上界不得高于 B1b');
  assert.ok(byTier.B1b.partOnlyMax <= byTier.B1c.partOnlyMax, 'B1b 上界不得高于 B1c');
  assert.ok(byTier.B1c.partOnlyMax <= byTier.B2.partOnlyMax, 'B1c 上界不得高于 B2');
  assert.equal(byTier.B2.partOnlyMax, 1, 'B2 = 全家族，自比应当满分');
  assert.ok(byTier.B1a.reach < byTier.B2.reach, 'B1a 必须真的漏掉 tile 件');
});

test('上界工具：家族归类口径（barplate 并入 clip、doorframe 并入 door、未登记 kind 自成一族）', () => {
  assert.equal(familyOfDef({ kind: 'brick' }), 'rect');
  assert.equal(familyOfDef({ kind: 'plate' }), 'rect');
  assert.equal(familyOfDef({ kind: 'cslope' }), 'slope');
  assert.equal(familyOfDef({ kind: 'cone' }), 'round');
  assert.equal(familyOfDef({ kind: 'arch' }), 'ridge');
  assert.equal(familyOfDef({ kind: 'barplate' }), 'clip');
  assert.equal(familyOfDef({ kind: 'clip' }), 'clip');
  assert.equal(familyOfDef({ kind: 'doorframe' }), 'door');
  assert.equal(familyOfDef({ kind: 'hinge' }), 'hinge', '未登记 kind 自成一族，不得被悄悄归入 rect');
  assert.equal(familyOfDef(null), '?');
});

test('上界工具：未知家族层级必须抛中文错（不许静默退回 B2）', () => {
  assert.throws(
    () => computeReachCeiling({ truthModel: solidTower(), occupancyModel: solidTower(), familyTier: 'B9' }),
    /未知家族层级/,
  );
});

test('上界工具：真值缺失时抛错，而不是给出 0 上界冒充"测过了"', () => {
  assert.throws(() => computeReachCeiling({ occupancyModel: solidTower() }), /真值模型缺失或 parts 为空/);
  assert.throws(() => computeReachCeiling({ truthModel: { parts: [] }, occupancyModel: solidTower() }), /真值模型缺失或 parts 为空/);
});

test('上界工具：defaultModelKey 从真值文件名取模型键', () => {
  assert.equal(defaultModelKey('examples/lantern.reconstructed.v10.brick.json'), 'lantern');
  assert.equal(defaultModelKey('examples/cottage.brick.json'), 'cottage');
  assert.equal(defaultModelKey('some/mecha.brick.json'), 'mecha');
});

// ---------------------------------------------------------------- 夹具数值冻结

test('夹具：三模型上界与 2026-12-04 实测一致（复算不出先查算法，别改表）', () => {
  const c = readJSON('bench/fixtures/part-f1-ceilings.v1.json');
  assert.equal(c.schema, PART_F1_CEILINGS_SCHEMA);
  assert.equal(c.models.lantern.tier, 'B1a');
  assert.equal(c.models.cottage.tier, 'B1b');
  assert.equal(c.models.mecha.tier, 'B2');

  assert.equal(c.models.lantern.partOnlyMax, 0.977);
  assert.equal(c.models.cottage.partOnlyMax, 0.923);
  assert.equal(c.models.mecha.partOnlyMax, 0.792);

  // 颜色是独立瓶颈：lantern 只有 0.128，把它当成「零件选对就自动对」会严重高估
  assert.equal(c.models.lantern.partColorMax, 0.128);
  assert.equal(c.models.cottage.partColorMax, 0.574);
  assert.equal(c.models.mecha.partColorMax, 0.311);

  assert.equal(c.models.lantern.connMax, 0.943);
  assert.equal(c.models.cottage.connMax, 0.642);
  assert.equal(c.models.mecha.connMax, 0.568);

  for (const [name, m] of Object.entries(c.models)) {
    for (const key of ['reach', 'reachColor', 'gtParts', 'gtEdges', 'inducedEdges']) {
      assert.ok(Number.isFinite(m[key]), `${name}.${key} 必须是有限数`);
    }
    assert.equal(m.available, true);
    assert.ok(m.reach <= m.gtParts, `${name}: reach 不得超过真值件数`);
    assert.ok(m.reachColor <= m.reach, `${name}: reachColor 不得超过 reach`);
    assert.ok(m.inducedEdges <= m.gtEdges, `${name}: induced 边不得超过真值边`);
    assert.equal(m.shift.length, 3);
  }
});

test('夹具：上界必须能由当前算法从冻结产物复算出来（不是手填的数字）', () => {
  const c = readJSON('bench/fixtures/part-f1-ceilings.v1.json');
  for (const [name, m] of Object.entries(c.models)) {
    assert.ok(fs.existsSync(path.join(ROOT, m.truth)), `${name}: 真值模型 ${m.truth} 必须存在`);
    if (!fs.existsSync(path.join(ROOT, m.occupancy))) {
      // `out/` 是本地中间产物（.gitignore），缺失时只能跳过复算，不能把数字当成已验证
      assert.ok(m.occupancy.startsWith('out/'), `${name}: 只有 out/ 下的产物允许缺失（本地中间物不入库）`);
      continue;
    }
    const r = computeReachCeiling({ truthPath: m.truth, occupancyPath: m.occupancy, familyTier: m.tier });
    assert.equal(r.partOnlyMax, m.partOnlyMax, `${name}: Part-only 上界与夹具不一致`);
    assert.equal(r.partColorMax, m.partColorMax, `${name}: Part+Color 上界与夹具不一致`);
    assert.equal(r.connMax, m.connMax, `${name}: 连接上界与夹具不一致`);
  }
});

test('夹具有自述：算法口径与复现命令必须写在里面（否则读者只能猜数字怎么来的）', () => {
  const c = readJSON('bench/fixtures/part-f1-ceilings.v1.json');
  assert.ok(typeof c.note === 'string' && c.note.includes('唯一真源'));
  for (const key of ['search', 'reachBox', 'occupancy', 'color', 'conn', 'rounding']) {
    assert.ok(c.algorithm?.[key], `algorithm.${key} 缺失：上界口径必须自述`);
  }
  assert.ok(Array.isArray(c.reproduce) && c.reproduce.length >= 2, 'reproduce 必须给出可照抄的复现命令');
  assert.deepEqual(c.algorithm.search, { dx: 6, dy: 8, dz: 6 });
});
