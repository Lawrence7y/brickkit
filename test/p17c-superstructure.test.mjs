// P17-C 回归：60239 上装 / 前机盖 / 挡风玻璃 / 车顶 / 人仔路障。
//
// 这一层守的是**三处层高闭环**，每一处都曾经是卡点：
//   ① 前机盖 93606 的三档阶梯底孔：ly=0→y5.5（前保险杠）、ly=1→y6.5（车头红板）、ly=2→y7.5（深蓝垫板）；
//   ② 车尾 60477 必须坐在 **y=7.5** 平台上（不是 6.5），顶凸点才到 10.5 —— 与挡风玻璃顶共面；
//   ③ 车顶 98281 靠前后各 2 颗 y=10.5 凸点四点锁死（前：挡风玻璃；后：两块 60477）。
import test from 'node:test';
import assert from 'node:assert/strict';

import { createBuilder } from '../src/core/builder.js';
import { partConnectors, partBoxes, partsCollide, validate } from '../src/core/core.js';
import {
  loadCatalog, buildChassisAndCabin, buildWheels, KNOWN_CONTACT_PAIRS,
} from '../scripts/modules/60239-chassis.mjs';
import {
  buildRearBumper, buildRearSpoilerDeck, buildFrontBumper,
} from '../scripts/modules/60239-subassemblies.mjs';
import { buildSuperstructure, buildMinifigAndCones } from '../scripts/modules/60239-superstructure.mjs';

const catalog = await loadCatalog();

function build() {
  const b = createBuilder({
    catalog,
    meta: { name: '60239 全车', front: '+x', allowCollision: KNOWN_CONTACT_PAIRS },
    allowCollision: KNOWN_CONTACT_PAIRS,
  });
  const refs = buildChassisAndCabin(b, {});
  buildRearBumper(b, refs);
  buildRearSpoilerDeck(b, refs);
  buildFrontBumper(b, refs);
  buildSuperstructure(b, refs);
  buildWheels(b, refs);
  buildMinifigAndCones(b, refs);
  return { b, refs };
}

const { b, refs } = build();
const model = b.model();
const byId = (id) => model.parts.find((p) => p.id === id);

// ─────────────────────── ① 三档阶梯底孔闭环 ───────────────────────

test('P17-C ⑴ 前机盖 93606 三档底孔分别咬合 y=5.5 / 6.5 / 7.5', () => {
  const hood = refs.hood;
  assert.ok(hood, '机盖 refs.hood 未生成');
  const recs = partConnectors(hood, catalog.parts['93606']).receptors;
  const byLevel = new Map();
  for (const r of recs) {
    if (!byLevel.has(r.ly)) byLevel.set(r.ly, new Set());
    byLevel.get(r.ly).add(r.pos[1]);
  }
  // ly=0 → y=5.5（前保险杠朝上凸点）；ly=1 → y=6.5（车头红板）；ly=2 → y=7.5（深蓝垫板）
  assert.deepEqual([...(byLevel.get(0) || [])], [5.5], 'ly=0 档底孔应落在 y=5.5（前保险杠朝上凸点）');
  assert.deepEqual([...(byLevel.get(1) || [])], [6.5], 'ly=1 档底孔应落在 y=6.5（车头红板 3021）');
  assert.deepEqual([...(byLevel.get(2) || [])], [7.5], 'ly=2 档底孔应落在 y=7.5（深蓝垫板 3023b）');

  // 三个支撑面必须都真实存在
  assert.ok(refs.bumperFront, '前保险杠必须存在（机盖 ly=0 的支撑面）');
  assert.ok(refs.hoodRedPlate, '车头红板必须存在（机盖 ly=1 的支撑面）');
  assert.ok(refs.hoodStepPlate, '深蓝垫板必须存在（机盖 ly=2 的支撑面）');
});

// ─────────────────────── ② 60477 必须坐在 y=7.5 平台 ───────────────────────

test('P17-C ⑵ 车尾两块 60477 坐在 y=7.5 平台上，顶凸点到达 y=10.5', () => {
  const slopes = [refs.rearSlopeL, refs.rearSlopeR].filter(Boolean);
  assert.equal(slopes.length, 2, '车尾应有 2 块 60477 斜坡');

  for (const s of slopes) {
    assert.equal(s.at[1], 7.5,
      `60477（${s.id}）必须坐在 y=7.5 平台上；若坐在 6.5，顶凸点只到 9.5，车顶无法与挡风玻璃共面`);
    const top = partConnectors(s, catalog.parts['60477']).studs.filter((x) => x.dir === '+y');
    assert.ok(top.length > 0, `${s.id} 应有朝上凸点`);
    for (const st of top) {
      assert.ok(Math.abs(st.pos[1] - 10.5) < 1e-6,
        `${s.id} 的顶凸点应在 y=10.5，实际 ${st.pos[1]}`);
    }
  }

  // y=7.5 平台必须真的铺出来（否则 60477 悬空）
  for (const k of ['deckJumperL', 'deckJumperR', 'deckWedgeL', 'deckWedgeR', 'deckBridgeL', 'deckBridgeR']) {
    assert.ok(refs[k], `refs.${k} 未生成 —— y=7.5 过渡平台缺件，60477 会悬空`);
  }
});

test('P17-C ⑶ 挡风玻璃顶凸点与车尾斜坡顶凸点共面于 y=10.5', () => {
  const ws = refs.windscreen;
  assert.ok(ws, '挡风玻璃 refs.windscreen 未生成');
  const wsTop = partConnectors(ws, catalog.parts['57783']).studs.filter((x) => x.dir === '+y');
  assert.equal(wsTop.length, 2, '挡风玻璃应有 2 颗朝上凸点');
  for (const st of wsTop) {
    assert.ok(Math.abs(st.pos[1] - 10.5) < 1e-6, `挡风玻璃顶凸点应在 y=10.5，实际 ${st.pos[1]}`);
  }
  // 前后四颗凸点 z 必须一一对应（车顶 4 个底孔要同时落上）
  const frontZ = wsTop.map((s) => s.pos[2]).sort((a, c) => a - c);
  const rearZ = [refs.rearSlopeL, refs.rearSlopeR]
    .filter(Boolean)
    .flatMap((s) => partConnectors(s, catalog.parts['60477']).studs.filter((x) => x.dir === '+y'))
    .map((s) => s.pos[2])
    .sort((a, c) => a - c);
  assert.equal(rearZ.length, 2, '车尾应有 2 颗 y=10.5 凸点');
  assert.ok(frontZ.every((z) => rearZ.includes(z)),
    `车顶四角凸点的 z 必须一一对应，实际前 ${JSON.stringify(frontZ)} / 后 ${JSON.stringify(rearZ)}`);
});

test('P17-C ⑷ 车顶 98281 落在 y=10.5 且四点都有支撑', () => {
  const roof = refs.roof;
  assert.ok(roof, '车顶 refs.roof 未生成');
  assert.equal(roof.at[1], 10.5, `车顶应在 y=10.5，实际 ${roof.at[1]}`);

  // 车顶四角必须都能对上前/后两组 y=10.5 凸点（不是单点悬臂）
  const studs = [
    ...partConnectors(refs.windscreen, catalog.parts['57783']).studs.filter((x) => x.dir === '+y'),
    ...[refs.rearSlopeL, refs.rearSlopeR]
      .filter(Boolean)
      .flatMap((s) => partConnectors(s, catalog.parts['60477']).studs.filter((x) => x.dir === '+y')),
  ];
  const supportZ = new Set(studs.filter((s) => Math.abs(s.pos[1] - 10.5) < 1e-6).map((s) => s.pos[2]));
  assert.ok(supportZ.size >= 2,
    `车顶至少要有 2 个不同 z 的支撑点（避免单凸点悬臂），实际 ${JSON.stringify([...supportZ])}`);
});

// ─────────────────────── ③ 人仔与路障 ───────────────────────

test('P17-C ⑸ 人仔 4 件按腿→上身→头→帽逐级插接，路障 2 组各 2 件', () => {
  const acc = model.parts.filter((p) => p.accessory === true);
  assert.equal(acc.length, 8, `配件应为 8 件（人仔 4 + 路障 2×2），实际 ${acc.length}`);

  // 人仔四级都要有 snap.on（真实插接，不是散摆）
  const minifig = model.parts.filter((p) => ['73200', '76382', '3626b', '11303'].includes(p.part));
  assert.equal(minifig.length, 4, `人仔应为 4 件，实际 ${minifig.length}`);
  for (const p of minifig) {
    if (p.part === '73200') continue;   // 腿是根件
    assert.ok(p.snap && p.snap.on, `${p.id}（${p.part}）应扣在上一级人仔件上，实际 snap=${JSON.stringify(p.snap)}`);
  }

  // 路障：每个锥桶都扣在碗形底座上
  const cones = model.parts.filter((p) => p.part === '59900');
  assert.equal(cones.length, 2, `路障锥桶应为 2 个，实际 ${cones.length}`);
  for (const c of cones) {
    assert.ok(c.snap && c.snap.on, `${c.id} 应扣在 4740 碗形底座上`);
    assert.equal(byId(c.snap.on).part, '4740', `${c.id} 的父件应为 4740，实际 ${byId(c.snap.on).part}`);
  }
});

// ─────────────────────── ④ 结构校验 ───────────────────────

test('P17-C ⑹ validate：零错误、零警告', () => {
  const res = validate(model, catalog, { seamAudit: true, motionAudit: true });
  const dump = (list) => list.map((e) => `${e.code}: ${e.msg}`).join('\n  ');
  assert.equal(res.errors.length, 0, `不应有 errors：\n  ${dump(res.errors)}`);
  assert.equal(res.warnings.length, 0, `不应有 warnings：\n  ${dump(res.warnings)}`);
  // 4 个连通块 = 车体 + 人仔 + 2 个路障（配件独立，符合说明书摆法）
  assert.equal(res.stats.connectedComponents, 4,
    `应为 4 个连通块（车体+人仔+2 路障），实际 ${res.stats.connectedComponents}`);
});

test('P17-C ⑺ 零穿模：逐对校验（已声明贴合对豁免）', () => {
  const declared = new Set();
  for (const [a, rest] of KNOWN_CONTACT_PAIRS) {
    for (const c of Array.isArray(rest) ? rest : [rest]) declared.add([a, c].sort().join('|'));
  }
  const parts = model.parts;
  for (let i = 0; i < parts.length; i++) {
    const a = parts[i];
    const aDef = catalog.parts[a.part];
    const ab = partBoxes(a, aDef);
    for (let j = i + 1; j < parts.length; j++) {
      const c = parts[j];
      if (declared.has([a.id, c.id].sort().join('|'))) continue;
      const cDef = catalog.parts[c.part];
      const hit = partsCollide(a, aDef, ab, c, cDef, partBoxes(c, cDef));
      assert.equal(hit, null, `${a.id}（${a.part}）与 ${c.id}（${c.part}）穿模，命中格 ${JSON.stringify(hit)}`);
    }
  }
});
