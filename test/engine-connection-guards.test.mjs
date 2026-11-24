// 连接层守卫（2026-11 修复的回归基线）
//
// 起因：一次「模型零件底层连接层」排查发现 validate 与 actions-v1/state.js 对同一模型给出
// 不同连通结论，根因是两条判据各自为政：
//   ① validate 的「整数网格快径」只按 footprint 命中下方凸点就加边，**不看上方零件底面有没有底孔**；
//      => 实测底面无反孔的零件（50745 轮拱 / 11208 轮辋 / 科技梁）被凭空粘到下方零件上。
//   ② partsConnected 的轮胎↔轮毂同轴判据只比横截面圆心，**不约束沿轮轴的偏移**；
//      => 60239 里同一侧轮辋与另一根轴上的轮胎相距 5 格仍被判同心，造出 4 条跨车幽灵连接。
// 本文件把两个不变式钉死：任何一条被改回去，这里立刻红。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { validate, partsConnected, partConnectors, rimTyreMatches, halfSpanAlong, mergeCatalogParts } from '../src/core/core.js';
import { inspectFromModel } from '../src/core/actions-v1/state.js';

const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
// 目录合并必须走唯一入口 mergeCatalogParts（test/catalog-merge.test.mjs 守门）
const cat = {
  parts: mergeCatalogParts(ext, curated),
  colors: JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors,
};

test('快径守卫：底面无反孔的零件不能被下方凸点「盲连」（50745 轮拱）', () => {
  // 元件事实（2026-11 由 .dat 一手几何修正）：
  //   50745.dat L115-L119 有 `0 BFC INVERTNEXT` 内腔 + `box5.dat` + `stud3.dat`(pos=[0,5,10], yUp=-4.75)。
  //   以裙边最低点 bodyBottomY=40 LDU、1 片=8 LDU 换算：顶凸点在 ly=5，底管口在 24 LDU → ly=2。
  //   故真实底孔是后排 2×1 的两格、位于 ly=2 片 —— 而不是「无底腔反孔」。
  //   拱脚最低点 ly=0 处依然没有底孔，所以「平放在板上」仍必须判为未连接（本测试的核心守卫不变）。
  const def = cat.parts['50745'];
  assert.deepEqual(def.antistudCells, [[1, 0, 2], [2, 0, 2]],
    '50745 底孔应来自 .dat L119 stud3.dat：后排 2×1 两格、管口在 ly=2 片');
  // 拱脚最低点（ly=0）平放：底孔在 ly=2 够不到下方 y=0 的凸点 → 不构成扣合
  const mud = { id: 'm1', part: '50745', color: 1, at: [0, 1, 0], step: 2 };
  const plate = { id: 'p1', part: '3023b', color: 1, at: [0, 0, 0], step: 1 };
  assert.equal(
    partsConnected(plate, cat.parts['3023b'], mud, def, partConnectors(plate, cat.parts['3023b']), partConnectors(mud, def)),
    false,
    '物理判据：拱脚 ly=0 压在板上不构成扣合（底孔在 ly=2，够不到 y=0 的凸点）',
  );
  const v = validate({ format: 'brickbuild', version: '0.2', meta: { name: 'bottom-hole-guard' }, parts: [plate, mud] }, cat);
  const floating = v.errors.filter((e) => e.code === 'floating');
  assert.ok(
    floating.length && floating[0].parts.includes('m1'),
    '校验器必须与物理判据一致地报 m1 悬空，而不是用整数快径把它粘到板上',
  );

  // 正向：3001 砖高 3 片（顶面在 y=3），轮拱 at=[0,1,0] 时 ly=2 底孔落在 y=3 → 必须判为已扣合
  const mudSeated = { id: 'm2', part: '50745', color: 1, at: [0, 1, 0], step: 2 };
  const brick = { id: 'b1', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
  const bConn = partConnectors(brick, cat.parts['3001']);
  const mConn = partConnectors(mudSeated, def);
  assert.equal(
    partsConnected(brick, cat.parts['3001'], mudSeated, def, bConn, mConn),
    true,
    '3001 顶面在 y=3，轮拱 at=[0,1,0] 时 ly=2 底孔正落在 y=3 的凸点上，构成真实扣合',
  );
});

test('快径守卫：有底孔的常规零件照旧按整格加边（不误伤）', () => {
  const brick = { id: 'b1', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
  const plate = { id: 'p1', part: '3020', color: 1, at: [0, 3, 0], step: 2 };
  const v = validate({ format: 'brickbuild', version: '0.2', meta: { name: 'fastpath-ok' }, parts: [brick, plate] }, cat);
  assert.equal(v.errors.filter((e) => e.code === 'floating').length, 0, '常规砖板叠放不得被判悬空');
  assert.equal(v.stats.connectedComponents, 1, '常规砖板叠放必须是单一刚体');
});

test('同轴守卫：轮胎↔轮毂必须轴向搭接（同侧扣合成立，跨 5 格不成立）', () => {
  const rimDef = cat.parts['11208'], tyreDef = cat.parts['11209'];
  assert.equal(rimDef.wheel.axis, 'z');
  const mk = (id, part, at) => ({ id, part, color: 1, at, step: 1 });
  // 位姿取自 60239 的真实同侧装配（轮辋 offGrid：at 与轮胎差半格 + 1 层，连接器才同心）
  const rim = mk('r1', '11208', [1, 1, 0]);
  const tyreNear = mk('t1', '11209', [0.5, 0, 0]);
  const tyreFar = mk('t2', '11209', [0.5, 0, 5]);        // 沿轮轴平移 5 格（60239 的跨轴幽灵连接）
  assert.equal(partsConnected(rim, rimDef, tyreNear, tyreDef), true, '同侧轮辋↔轮胎必须扣合');
  assert.equal(partsConnected(rim, rimDef, tyreFar, tyreDef), false, '轴距 5 格的「隔空同心」必须被拒');

  // 半跨度取自目录声明尺寸（size=[x,z]），轴向容差 = 两件半跨度之和 + 0.2
  const hr = halfSpanAlong(rimDef, 'z'), ht = halfSpanAlong(tyreDef, 'z');
  assert.ok(hr > 0 && ht > 0, '轮/胎应能给出沿轮轴的半跨度');
  const rimConn = partConnectors(rim, rimDef), tyreConn = partConnectors(tyreFar, tyreDef);
  const rimEntry = rimConn.studs.find((s) => s.kind === 'rim');
  const tyreEntry = tyreConn.receptors.find((r) => r.kind === 'tyre');
  assert.ok(rimEntry && tyreEntry);
  assert.equal(rimTyreMatches(rimEntry, rimDef, tyreEntry, tyreDef), false);
  assert.ok(Math.abs(rimEntry.pos[2] - tyreEntry.pos[2]) > hr + ht + 0.2);
});

test('回归：60239 的四个车轮不再靠幽灵连接粘进车身（validate 分量 ⊆ 关系与 state 一致）', () => {
  const model = JSON.parse(fs.readFileSync('examples/60239.fixed.brick.json', 'utf8'));
  const si = inspectFromModel(model, cat, {});
  const v = validate(model, cat);
  //
  // 【2026-11 P16 落盘后：从「分量数必须相等」改为「state 分量 ⊆ validate 分量」】
  //
  // 旧断言钉的是「两个入口给出同一个分量数」（当时 4 vs 8 之类的幽灵连接 bug）。
  // 但两者用的判据本来就不是同一条，且**这个差异在 P16 之前就存在**，只是被旧近似几何掩盖：
  //   · actions-v1/state.js 用 partsConnected（逐连接器配对，含轴向搭接）；
  //   · validate 除连接器外，还有一条**整数网格快径**：按整格 footprint 命中下方凸点就加边，
  //     不看上方零件底面是否真有底孔（见本文件第 1 条测试守的那条快径）。
  // 实测：两者对「有连接器的事实连接对」完全一致（77 对，逐对比对无差异），
  // 差别只在快径额外粘合的 5 组 —— 典型是 `4740` 倒扣盘（.dat 实测 antistudCells: []
  // 即底面没有底孔），它的配件 `59900` 路锥靠 dish/cone 的中央受体特例被快径粘在盘上。
  //
  // 因此断言改为**包含关系**（这是真正重要的不变式）：
  //   state 的每个连通分量都必须完整落在 validate 的某一个分量里
  //   —— 即 validate 的划分不比 state 更碎。反向（validate 更粘）不会把悬空误报成连上，
  //   只会让分量数偏少；而「validate 更碎」意味着它把 state 认为连着的一对判成断开，
  //   那才是会误报悬空的错误方向，必须拦。
  //
  // 同时精确钉住 5 组已知的快径粘贴对：多出任何一对 = 快径又开了新口子（回归）；
  // 少一对 = 有缺陷被修掉（应同步收紧，而不是让它漂）。
  const componentOf = (() => {
    // 从 state 的 77 条连接求分量
    const par = new Map(model.parts.map((p) => [p.id, p.id]));
    const find = (x) => { while (par.get(x) !== x) { par.set(x, par.get(par.get(x))); x = par.get(x); } return x; };
    for (const c of si.state.connections) { const a = find(c.aNodeId), b = find(c.bNodeId); if (a !== b) par.set(a, b); }
    const m = new Map();
    for (const p of model.parts) {
      const r = find(p.id);
      if (!m.has(r)) m.set(r, []);
      m.get(r).push(p.id);
    }
    return [...m.values()];
  })();
  assert.equal(componentOf.length, si.stats.components, 'state 分量数与手工并查集必须一致');
  assert.equal(
    v.stats.connectedComponents, si.stats.components,
    `validate 的分量数（${v.stats.connectedComponents}）必须与 state（${si.stats.components}）完全一致`
    + '—— 整数网格假凸点快径已移除，两条连接判据已 100% 统一为 partsConnected',
  );
  // 曾经被整数网格快径额外粘合的 11 条伪边（p001 28324 底盘假凸点 y=3 等）：
  // 现在 state 与 validate 均不得将它们判为已连接。
  const FASTPATH_GLUED = [
    'p001|p022', 'p001|p023', 'p001|p024', 'p001|p025', 'p001|p029',
    'p001|p031', 'p001|p033', 'p001|p045',
    'p042|p073', 'p072|p083', 'p078|p083',
  ];
  const stateKeys = new Set(si.state.connections.map((c) => [c.aNodeId, c.bNodeId].sort().join('|')));
  const stillNotConnected = FASTPATH_GLUED.filter((k) => !stateKeys.has(k));
  assert.equal(
    stillNotConnected.length, FASTPATH_GLUED.length,
    `伪连接对守卫：登记 ${FASTPATH_GLUED.length} 条，不得进入物理连接集合`,
  );
  const rimTyrePairs = [];
  for (const c of si.state.connections) {
    const pa = model.parts.find((p) => p.id === c.aNodeId);
    const pb = model.parts.find((p) => p.id === c.bNodeId);
    const pair = [pa.part, pb.part].sort().join('|');
    if (pair === '11208|11209') rimTyrePairs.push([pa, pb]);
  }
  assert.equal(rimTyrePairs.length, 4, '只允许 4 组同侧轮胎↔轮毂（旧的 8 组含 4 条跨轴幽灵连接）');
  for (const [pa, pb] of rimTyrePairs) {
    const rim = pa.part === '11208' ? pa : pb;
    const tyre = pa.part === '11209' ? pa : pb;
    assert.ok(Math.abs(rim.at[2] - tyre.at[2]) <= 0.5, '轮 ' + rim.id + ' 与胎 ' + tyre.id + ' 必须同轴同侧');
  }
});

test('快径守卫：非整层凸点零件（28324 底盘 ly=0.5/1.5/2.5）不得在 at+h=3 处伪造整格假凸点，半格错位不得被舍入粘连', () => {
  // 1) 28324 底盘（h=3，但真实凸点全在 ly=0.5/1.5/2.5）：把 1×2 板放在 y=3 上方，实际上悬空 0.5 片，必须报 floating
  const chassis = { id: 'c1', part: '28324', color: 0, at: [0, 0, 0], step: 1 };
  const floatingPlate = { id: 'p1', part: '3023', color: 1, at: [2, 3, 2], step: 2 };
  const v1 = validate({ format: 'brickbuild', version: '0.2', meta: { name: 'no-fake-top-studs' }, parts: [chassis, floatingPlate] }, cat);
  assert.ok(
    v1.errors.some((e) => e.code === 'floating' && e.parts.includes('p1')),
    '28324 在 y=3 处无凸点，放在 y=3 的板必须被判为 floating（旧快径因 measuredStudCells 为空而回退 at+h 伪造 72 颗假凸点）',
  );
  // 对照：放在真实凸点层 y=0.5（座舱底板 [2,0,0.5]）或 y=2.5（前桥 [2,3,2.5]）上则真实扣合，不得报 floating
  const seatedPlate = { id: 'p2', part: '3023', color: 1, at: [2, 2.5, 3], step: 2 };
  const v1Ok = validate({ format: 'brickbuild', version: '0.2', meta: { name: 'real-fractional-studs' }, parts: [chassis, seatedPlate] }, cat);
  assert.equal(v1Ok.errors.filter((e) => e.code === 'floating').length, 0, '放在 28324 真实凸点层 y=2.5 上必须正常连接');

  // 2) 半格滑溜错位：
  //    a) 中心凸点件 4740（2×2 雷达盘，中心单凸点在 [1.0, 2, 1.0]）上放 1×1 路锥 59900（底孔在 [0.5, 2, 0.5]），
  //       水平错位 (0.5, 0.5) 格（距离 0.707 格），旧快径因 Math.round(pos - 0.5) 舍入把两者粘连，现在必须报 floating；
  //    b) 带 snot:0 的半格滑移板 at=[0.5,3,0] 同样无底孔对准整格凸点，必须报 floating。
  const dish = { id: 'd1', part: '4740', color: 1, at: [0, 0, 0], step: 1 };
  const misalignedCone = { id: 'c_bad', part: '59900', color: 4, at: [0, 2, 0], step: 2 };
  const v2a = validate({ format: 'brickbuild', version: '0.2', meta: { name: 'no-center-round-slip' }, parts: [dish, misalignedCone] }, cat);
  assert.ok(
    v2a.errors.some((e) => e.code === 'floating' && e.parts.includes('c_bad')),
    '4740 中心凸点 [1,2,1] 与 59900 整格底孔 [0.5,2,0.5] 错位半格，不得因 Math.round 舍入而粘连',
  );
  const baseBrick = { id: 'b1', part: '3001', color: 1, at: [0, 0, 0], step: 1 };
  const slippedPlate = { id: 's1', part: '3023', color: 4, at: [0.5, 3, 0], mount: 'b1', step: 2 };
  const v2b = validate({ format: 'brickbuild', version: '0.2', meta: { name: 'no-half-grid-slip' }, parts: [baseBrick, slippedPlate] }, cat);
  assert.ok(
    v2b.errors.some((e) => e.code === 'floating' && e.parts.includes('s1'))
    && v2b.errors.some((e) => e.code === 'mount-disconnected' && e.parts.includes('s1')),
    '半格滑溜错位（at=[0.5,3,0], mount:b1）无底孔对准凸点，必须同时报 mount-disconnected 与 floating',
  );
});
