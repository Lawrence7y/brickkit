// test/contact-solver-assembly.test.mjs
// 「接触求解 + 完整组件链」的最小反例回归（2026-11-10 修复轮）。
//
// 覆盖三类求解漏洞 + 组件链 + 序列化契约，全部用**组件最小反例**（不跑 60239 全量生成器 /
// 不跑完整重建 / 不 render / 不导出）。所有几何都由本文件就地调用 core.partBoxes /
// core.partConnectors / core.partsConnected / core.studIntrusionFindings / core.validate
// 实测复核，不手写结论坐标。
//
// 三类漏洞的最小反例（修复前全部「判绿」或「漏检」，修复后必须被挡住）：
//   CA-1 联合外框假接触：93606 六段台阶的 union.y0 是最低一级底面，承重面若压在**另一级**上，
//        旧实现用 union 外框 ⇒ 报出非退化 patch（空中假接触）。现在走 computeContact 逐盒面交集。
//   CA-2 跳过承重件自身碰撞：旧实现 `ob.id === be.id → continue`，承重件的**另一个盒**
//        （倒斜壳 22889 的两片竖壁 / L 形件）不会被检查，被搁置件的盒可以整块插进去。
//   CA-3 遗漏邻件凸点侵入：旧实现只把 [BEARING, REST_PART] 喂给 studIntrusionFindings，
//        承重件之外的**邻件**顶凸点扎进被搁置件完全查不到。
//
// 另有：组件链逐 rot 扣合（非对称偏移在 90/270 会错）、姿态必须真的改盒（不许站姿平移冒充屈腿）、
// 有界稳定证明（质量未知也不编造质量）、以及 restSupports 只进 supportAdj 的端到端闭环。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  validate, partBoxes, partConnectors, partsConnected, studIntrusionFindings,
  mergeCatalogParts, boxesCollide,
} from '../src/core/core.js';
import {
  solveRestContacts, buildComponentProbe, auditComponentChain,
  toRestSupportDeclaration, serializeRestSupportPlan, rotateXZLocal,
} from '../src/core/contact-solver.js';
import { computeContact, footprintContainment, applyRestSupports } from '../src/core/rest-support.js';

// ───────────────────────── 目录与工具 ─────────────────────────
const rd = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const EXT = rd('catalog/parts-ldraw.json').parts;
const CUR = rd('catalog/parts.json').parts;
const PACK = rd('catalog/ldraw-pack.json');
const COLORS = rd('catalog/colors.json').colors;
const PARTS = mergeCatalogParts(EXT, CUR, {
  datumOf: (id) => (Number.isFinite(PACK.datum?.[id]) ? PACK.datum[id] : null),
  frameOf: (id) => PACK.frame?.[id] || null,
});
const cat = () => ({ parts: PARTS, colors: COLORS });
const def = (n) => PARTS[n];

const world = (id, part, at, rot = 0, extra = {}) => partBoxes({ id, part, at, rot, ...extra }, def(part));
const connOf = (id, part, at, rot = 0, extra = {}) => partConnectors({ id, part, at, rot, ...extra }, def(part));
const ent = (id, part, at, rot = 0, extra = {}) => ({ id, def: def(part), boxes: world(id, part, at, rot, extra), conn: connOf(id, part, at, rot, extra) });
const round = (b) => [b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].map((v) => Math.round(v * 1e4) / 1e4);
const topOf = (boxes) => Math.max(...boxes.map((b) => b.y1));

/**
 * 旧实现的「联合外框」接触判据（只在本测试里复刻，用来证明它确实会误报）。
 * 逐字复刻修复前的 contact-solver.js：
 *   `|union(partBoxes).y0 − be.top| ≤ faceTol` 且 `union(partBoxes) ∩ patch` 两维都 > 0.05。
 * 注意旧实现的 union 取的是**被搁置件**的盒（partBoxes），承重面 be.top 是承重件某个盒的 y1。
 */
function legacyUnionContact(onBoxes, partBoxes_, tol = 0.05) {
  const u = {
    x0: Math.min(...partBoxes_.map((b) => b.x0)), x1: Math.max(...partBoxes_.map((b) => b.x1)),
    y0: Math.min(...partBoxes_.map((b) => b.y0)), y1: Math.max(...partBoxes_.map((b) => b.y1)),
    z0: Math.min(...partBoxes_.map((b) => b.z0)), z1: Math.max(...partBoxes_.map((b) => b.z1)),
  };
  for (const ob of onBoxes) {
    if (Math.abs(ob.y1 - u.y0) > tol) continue;
    const w = Math.min(ob.x1, u.x1) - Math.max(ob.x0, u.x0);
    const d = Math.min(ob.z1, u.z1) - Math.max(ob.z0, u.z0);
    if (w > 0.05 && d > 0.05) return { ok: true, patch: [Math.max(ob.x0, u.x0), Math.min(ob.x1, u.x1), Math.max(ob.z0, u.z0), Math.min(ob.z1, u.z1)] };
  }
  return { ok: false };
}

// 求解器公共注入（全部走真实引擎原语）
const solver = (o) => solveRestContacts({
  studIntrusionFindings, partsConnected, defFor: def, ...o,
});

// ═════════════════════ 0. rotateXZLocal 必须与 core.rotXZ 逐值一致 ═════════════════════
test('CA-00 rotateXZLocal 与 core.rotXZ 逐值一致（组件刚体旋转的唯一口径）', async () => {
  const { rotXZ } = await import('../src/core/core.js');
  for (const rot of [0, 90, 180, 270]) {
    for (const x of [-2, -0.5, 0, 0.25, 1, 3.5]) {
      for (const z of [-3, -1.25, 0, 0.5, 2, 7]) {
        const a = rotateXZLocal(x, z, rot);
        const b = rotXZ(x, z, rot);
        assert.deepEqual(a, [b[0], b[1]], `rot=${rot} (${x},${z})`);
      }
    }
  }
});

// ═════════════════════ 1. CA-1 联合外框假接触 ═════════════════════
test('CA-01 【联合外框假接触】93606 台阶：union 判据报假面接触，computeContact 逐盒判无接触', () => {
  // 93606 六段台阶 at=[0,0,0]：最低一级 top y=1 只在 z[2,4]，z[0,1] 是最高一级（top y=3）。
  // 光板 4162 (8×1) at [0,-1,0] → 顶面 y=0，压在 z[0,1] 的最高一级正下方实测无材料（见下 bestGap）。
  const slope = world('sl', '93606', [0, 0, 0], 0);
  const tile = world('t', '4162', [0, -1, 0], 0);
  const tileTop = topOf(tile);
  assert.equal(tileTop, 0);
  // 该光板只在 y[-1,0]、z[0,1]；台阶所有盒的 y0 都 ≥ 0。真实面接触要求
  // 「台阶某盒 y1 == 光板 y0 = 0」，而台阶没有 y1==0 的盒（最低一级 y1=1）→ 无一盒贴合。
  assert.equal(slope.some((b) => Math.abs(b.y1 - 0) <= 0.05), false, '台阶没有 y1==0 的盒（这是假接触的根因）');

  // 旧判据（union 外框，对**被搁置件**取 union，与承重面 top 比较）：
  // union(台阶).y0 = 0（最低台阶底面）== 光板顶面 y1=0，且 union 在 z[0,1] 有重叠
  // → 报出假可行 patch。逐字复刻修复前实现（本会话实测得 patch=[0,2,0,1]）。
  const legacy = legacyUnionContact(tile, slope);   // (onBoxes = 承重光板, partBoxes = 被搁置的台阶件)
  assert.equal(legacy.ok, true, '旧 union 判据必须复现「假接触」（这是被修复的漏洞本体）');
  assert.deepEqual(legacy.patch, [0, 2, 0, 1], `旧判据给出的假 patch（实测）：${JSON.stringify(legacy.patch)}`);

  // 新判据（computeContact 逐盒真实面交集）：0.05 片容差内逐盒比较，无任何贴合 → 无接触
  const real = computeContact(slope, tile);
  assert.equal(real.ok, false, 'computeContact 必须判无真实接触面');
  // 光板 y0=-1，台阶最低 y0=0 → bestGap=1 片（不是「相邻但无面接触」）
  assert.ok(real.bestGap >= 0.9, `bestGap 应体现真实 1 片间隙，实际 ${real.bestGap}`);

  // 对照：把同一个 4162 光板挪到最低一级（z[2,4]，top y=1）上并抬高 1 片 → computeContact 必须 ok，
  // 证明判据没有一刀切。实测（本会话）：at=[0,1,2] → planeY=1、patch=[0,2,2,3]。
  const tile2 = world('t2', '4162', [0, 1, 2], 0);   // y[1,2]，底面 y=1 压在最低一级的 z[2,4] 顶
  const real2 = computeContact(slope, tile2);
  assert.equal(real2.ok, true, `最低一级的合法接触必须被求出：${JSON.stringify(real2.reason)}`);
  assert.equal(real2.planeY, 1);
  assert.deepEqual(real2.patch, [0, 2, 2, 3], '真实 patch 只在最低一级的 z[2,3] 段');
  assert.equal(real2.multiPlane, false, '单一承重面不得被误判成多点异高');

  // 求解器端到端（单件模式，被搁置件 = 同一个台阶件；承重面 = 光板顶 y=0）：
  // 把枚举范围限制在光板正上方 z[0,1]，台阶件在任何位置都贴不到 y=0 的承重面 → 0 候选。
  // 修复前 union 判据会在这些位置给出「[0,1,0,1] 一类」的假 patch。
  const bearing = ent('t', '4162', [0, -1, 0]);
  const res = solver({
    partBoxesAt: (at, rot) => world('x', '93606', at, rot),
    connectorsAt: (at, rot) => connOf('x', '93606', at, rot),
    partDef: def('93606'),
    bearings: [{ id: bearing.id, boxes: bearing.boxes, def: def('4162'), conn: bearing.conn, top: topOf(bearing.boxes) }],
    obstacles: [bearing],
    containment: { x: [0, 8], z: [0, 4] },
    clearance: {},
    opts: { rots: [0], step: 1 },
  });
  assert.equal(res.candidates.length, 0, `假接触位置不得产出候选，实际 ${res.candidates.length}：${JSON.stringify(res.candidates.map((c) => c.at))}`);
  assert.ok((res.rejected['not-adjacent'] || 0) + (res.rejected['no-face-contact'] || 0) > 0, JSON.stringify(res.rejected));
});

test('CA-02 多点异高接触：同一 pose 同时贴住两个不同高度的面 → 求解器/multiPlane 都拒绝', () => {
  // 合成盒（不依赖目录件）：承重面有两级（y=1 与 y=2.5），被搁置件底面同时贴住两级。
  const bearingBoxes = [
    { x0: 0, x1: 2, y0: 0, y1: 1, z0: 0, z1: 2 },
    { x0: 2, x1: 4, y0: 0, y1: 2.5, z0: 0, z1: 2 },
  ];
  const partBoxes_ = [
    { x0: 0, x1: 2, y0: 1, y1: 2, z0: 0, z1: 2 },
    { x0: 2, x1: 4, y0: 2.5, y1: 3.5, z0: 0, z1: 2 },
  ];
  const c = computeContact(bearingBoxes, partBoxes_);
  assert.equal(c.ok, true, '两层接触面各自都是非退化的');
  assert.equal(c.multiPlane, true, '必须标出多点异高接触');
  assert.deepEqual(c.planeYs, [1, 2.5], '必须如实列出两个高度');
  assert.equal(c.planes.length, 2);
  // 主承重面 = 接触面积最大的一层
  assert.equal(c.planeY, 1);
  assert.deepEqual(c.patch, [0, 2, 0, 2]);

  // 求解器必须拒绝这种候选（刚体不可能同时贴住两级）
  const res = solver({
    partBoxesAt: () => partBoxes_,
    connectorsAt: () => ({ studs: [], receptors: [] }),
    bearings: [{ id: 'bsyn', boxes: bearingBoxes, top: 1 }],
    obstacles: [{ id: 'bsyn', boxes: bearingBoxes }],
    containment: { x: [0, 4], z: [0, 2] },   // 足迹恰好落在容纳范围内，只测试 multi-plane 判据
    clearance: {},
    opts: { rots: [0], step: 1 },
  });
  assert.equal(res.candidates.length, 0, 'multi-plane 接触不得产出候选');
  assert.ok(res.rejected['multi-plane-contact'] > 0, JSON.stringify(res.rejected));
});

// ═════════════════════ 2. CA-2 承重件自身碰撞 ═════════════════════
test('CA-02b 【跳过承重件自身碰撞】22889 倒斜壳：承重面合法，但被搁置件会插进承重件的另一片竖壁', () => {
  const bearingEnt = ent('isl', '22889', [0, 0, 0]);
  const bearBoxes = bearingEnt.boxes;
  assert.equal(bearBoxes.length, 3, '22889 是三盒（底板 y[0,1] z[0,6] + 两片竖壁 y[1,3] z[0,1]/z[5,6]），单盒近似会漏检');
  const top = 1;   // 底板顶面 y=1
  assert.ok(bearBoxes.some((b) => Math.abs(b.y1 - top) < 1e-9), 'y=1 必须是真实盒顶面');
  const baseOnly = bearBoxes.filter((b) => Math.abs(b.y1 - top) < 1e-9);
  assert.equal(baseOnly.length, 1, '只有底板有 y1=1 的顶面（两片竖壁是 y[1,3] 侧面）');

  // 合法位：3068b (2×2 tile) 放在底板顶面**两片竖壁之间**（z[2,4]）→ 与承重件零穿模
  const okTile = ent('tile', '3068b', [0, 1, 2]);
  assert.equal(boxesCollide(bearBoxes, okTile.boxes), null, 'z[2,4] 位置必须真的零穿模（对照组）');
  // 非法位：同一块 tile 挪到 z[0,2] → 与 z[0,1] 的竖壁正体积相交（承重件的**另一盒**）
  const badTile = ent('tileBad', '3068b', [0, 1, 0]);
  assert.equal(boxesCollide(baseOnly, badTile.boxes), null, '只比「承重那个盒」会漏检（这就是旧实现的口径）');
  const hitAll = boxesCollide(bearBoxes, badTile.boxes);
  assert.ok(hitAll, '比整件多盒必须检出与竖壁的穿模');

  const res = solver({
    partBoxesAt: (at, rot) => world('x', '3068b', at, rot),
    connectorsAt: (at, rot) => connOf('x', '3068b', at, rot),
    partDef: def('3068b'),
    bearings: [{ id: bearingEnt.id, boxes: bearBoxes, def: def('22889'), conn: bearingEnt.conn, top }],
    obstacles: [bearingEnt],
    containment: { x: [0, 2], z: [0, 4] },
    clearance: {},
    opts: { rots: [0], step: 1 },
  });
  // 两片竖壁把底板上方分成 z[1,5] 的可用区；z[0,2] 会撞 z[0,1] 的竖壁，z[3,5] 会撞 z[5,6] 的竖壁。
  // 实测（本会话）合法位是 z=1 与 z=2（tile 占 z[1,3] / z[2,4]，都夹在两片竖壁之间）。
  assert.ok(res.candidates.length >= 1, `两片竖壁之间的合法位应产出候选：${JSON.stringify(res.rejected)}`);
  assert.ok(res.candidates.every((c) => c.bearerCollisionChecked === true), '每个候选都必须标出「承重件自身已过碰撞检查」');
  assert.deepEqual(res.candidates.map((c) => c.at[2]).sort((a, b) => a - b), [1, 2],
    `合法位应恰好是 z=1/2（实测），实际 ${JSON.stringify(res.candidates.map((c) => c.at))}`);
  assert.ok(res.rejected['penetration:isl'] >= 1, `承重件自身的竖壁必须挡住 z=0 一带：${JSON.stringify(res.rejected)}`);
  // z=0 会撞 z[0,1] 的竖壁：独立复核，证明被拒不是别的原因
  assert.ok(boxesCollide(bearBoxes, world('x', '3068b', [0, 1, 0], 0)), '前置：z=0 确实与竖壁穿模');
  assert.equal(res.candidates.some((c) => Math.abs(c.at[2] - 0) < 1e-6), false, 'z=0 的穿模位不得留下候选');

  // 更强的保证：**即使调用方忘了把承重件放进 obstacles**，求解器也会把它自己的多盒加进碰撞表。
  // （旧实现反过来：`ob.id === be.id → continue` 主动跳过，哪怕它在 obstacles 里。）
  const resNoObstacles = solveRestContacts({
    studIntrusionFindings, partsConnected, defFor: def,
    partBoxesAt: (at, rot) => world('x', '3068b', at, rot),
    connectorsAt: (at, rot) => connOf('x', '3068b', at, rot),
    partDef: def('3068b'),
    bearings: [{ id: bearingEnt.id, boxes: bearBoxes, def: def('22889'), conn: bearingEnt.conn, top }],
    obstacles: [],            // ← 故意不给障碍
    containment: { x: [0, 2], z: [0, 4] },
    clearance: {},
    opts: { rots: [0], step: 1 },
  });
  assert.ok(resNoObstacles.rejected['penetration:isl'] > 0,
    `承重件自身的竖壁必须自动进碰撞表（不依赖 obstacles）：${JSON.stringify(resNoObstacles.rejected)}`);
  assert.deepEqual(resNoObstacles.candidates.map((c) => c.at).sort(), res.candidates.map((c) => c.at).sort(),
    '承重件在不在 obstacles 里，结论必须一致');
});

// ═════════════════════ 3. CA-3 邻件凸点侵入 ═════════════════════
test('CA-03 【遗漏邻件凸点侵入】邻件 3020 的顶凸点扎进被搁置件，旧口径（只喂承重件）漏检', () => {
  const bearing = ent('tile', '4162', [0, 0, 0]);         // 光板承重面（顶 y=1，无凸点）
  const neighbour = ent('nb', '3020', [4, 0, 0]);         // 邻件：2×4 板，顶凸点 y=1
  assert.ok(neighbour.conn.studs.filter((s) => s.kind === 'top').length > 0, '邻件必须有顶凸点');

  // 被搁置件 3068b 横跨承重面与邻件，半格错位使邻件凸点被吞进实心底面
  const restAt = [2.75, 1, 0];
  const restEnt = ent('rest', '3068b', restAt);
  const found = studIntrusionFindings({
    entries: [bearing, neighbour, restEnt],
    connMap: new Map([[bearing.id, bearing.conn], [neighbour.id, neighbour.conn], [restEnt.id, restEnt.conn]]),
  });
  const byNeighbour = found.filter((f) => f.studOwner === 'nb' && f.intruder === 'rest');
  assert.equal(byNeighbour.length, 1, `邻件凸点侵入必须被引擎判据检出，实际 ${JSON.stringify(found)}`);
  assert.ok(byNeighbour[0].axisOverlapPlates > 0.02, '沿轴压入深度必须 > 0');

  // 旧口径（只喂 BEARING + REST_PART）对同一位置报 0 条 → 这就是被修掉的漏洞
  const legacy = studIntrusionFindings({
    entries: [bearing, restEnt],
    connMap: new Map([[bearing.id, bearing.conn], [restEnt.id, restEnt.conn]]),
  });
  assert.equal(legacy.filter((f) => f.intruder === 'rest').length, 0, '旧口径（无邻件）确实漏检');

  // 求解器端到端：把该位置放进枚举范围，必须因 stud-intrusion 被拒
  const res = solver({
    partBoxesAt: (at, rot) => world('x', '3068b', at, rot),
    connectorsAt: (at, rot) => connOf('x', '3068b', at, rot),
    partDef: def('3068b'),
    bearings: [{ id: bearing.id, boxes: bearing.boxes, def: def('4162'), conn: bearing.conn, top: 1 }],
    obstacles: [bearing, neighbour],
    containment: { x: [0, 6], z: [0, 2] },   // 覆盖光板正上方 + 与邻件交界处（邻件 x[4,8] 在 0.6 格邻域内）
    clearance: {},
    opts: { rots: [0], step: 0.25 },
  });
  // 这一格里既可能完全在光板上（合法），也可能半格错位吞邻件凸点（必须被拒）
  assert.ok(res.rejected['stud-intrusion'] > 0, `邻件凸点侵入必须拒绝候选：${JSON.stringify(res.rejected)}`);
  assert.ok(res.candidates.length > 0, `光板正上方的合法位仍应保留：${JSON.stringify(res.rejected)}`);
  // 实测（本会话）：x=3.5 会吞 nb 在 [4.5,1,0.5] 的凸点 → 必须不在候选里
  const swallowed = studIntrusionFindings({
    entries: [neighbour, { id: 'r', def: def('3068b'), boxes: world('r', '3068b', [3.5, 1, 0], 0) }],
    connMap: new Map([[neighbour.id, neighbour.conn], ['r', connOf('r', '3068b', [3.5, 1, 0], 0)]]),
  });
  assert.ok(swallowed.length > 0, '前置：x=3.5 确实会吞邻件凸点（否则本条断言无意义）');
  assert.equal(res.candidates.some((c) => Math.abs(c.at[0] - 3.5) < 1e-9 && Math.abs(c.at[2]) < 1e-9), false,
    '吞邻件凸点的 x=3.5 位置不得留下候选');
  for (const c of res.candidates) {
    const bx = world('x', '3068b', c.at, c.rot);
    const f = studIntrusionFindings({
      entries: [neighbour, { id: 'rest', def: def('3068b'), boxes: bx }],
      connMap: new Map([[neighbour.id, neighbour.conn], ['rest', connOf('x', '3068b', c.at, c.rot)]]),
    });
    assert.equal(f.filter((x) => x.intruder === 'rest').length, 0,
      `候选 ${JSON.stringify(c.at)} 仍吞邻件凸点：${JSON.stringify(f)}`);
  }
  assert.ok(res.config.studCoverage.withConnectors >= 1, `邻件连接器必须被喂进判据：${JSON.stringify(res.config.studCoverage)}`);
});

// ═════════════════════ 4. 完整组件链（坐姿腿 + 躯干 + 头 + 帽） ═════════════════════
const CHAIN = Object.freeze({
  members: [
    { key: 'hips', part: '73200', pose: 'seated-v1', poseRequired: true, offset: [0, 0, 0] },
    { key: 'torso', part: '76382', offset: [0, 6, 0] },
    { key: 'head', part: '3626b', offset: [1, 12, 1] },
    { key: 'cap', part: '11303', offset: [1, 15, 1] },
  ],
});
const boxesFor = (part, pose, at, rot) => partBoxes({ id: 'm', part, at, rot, pose }, def(part));
const connectorsFor = (part, pose, at, rot) => partConnectors({ id: 'm', part, at, rot, pose }, def(part));
const probeOf = () => buildComponentProbe(CHAIN, { boxesFor, connectorsFor, defFor: def });

test('CA-04 组件探针：成员盒按 rot 刚体旋转，且整链在 0/90/180/270 都真的扣合', () => {
  const probe = probeOf();
  assert.deepEqual(probe.links.map((l) => `${l.a}↔${l.b}`), ['hips↔torso', 'torso↔head', 'head↔cap'], '默认按成员顺序串链');
  for (const rot of [0, 90, 180, 270]) {
    const audit = auditComponentChain({ probe, rot, atY: 0, links: probe.links, partsConnected });
    assert.equal(audit.connected, true, `rot=${rot} 整链必须扣合，断裂：${JSON.stringify(audit.broken)}`);
  }
  // 刚体旋转守恒：组件整体 footprint 在 90/270 必须互换 x/z 跨度
  const span = (rot) => {
    const bx = probe.boxesAt([0, 0, 0], rot);
    return [Math.max(...bx.map((b) => b.x1)) - Math.min(...bx.map((b) => b.x0)),
      Math.max(...bx.map((b) => b.z1)) - Math.min(...bx.map((b) => b.z0))];
  };
  const [sx0, sz0] = span(0);
  const [sx90, sz90] = span(90);
  assert.ok(Math.abs(sx0 - sz90) < 1e-6 && Math.abs(sz0 - sx90) < 1e-6, `90° 必须互换跨度：0°=[${sx0},${sz0}] 90°=[${sx90},${sz90}]`);
});

test('CA-05 组件链的 chainTopOffset 由实际盒反解（17.34 片），不采信调用方手填常数', () => {
  const probe = probeOf();
  const top = probe.topOffsetAt([0, 0, 0], 0);
  assert.ok(Math.abs(top - 17.34) < 1e-6, `帽顶相对 at.y 的偏移应为 17.34 片，实际 ${top}`);
  // 逐 rot 一致（帽是 2×2 对称件，绕 +y 转不改变高度）
  for (const rot of [90, 180, 270]) assert.ok(Math.abs(probe.topOffsetAt([3, 1, 2], rot) - 17.34) < 1e-6);
  // 调用方给的 chainTopOffset 只能**放大**净高要求（保守），不能被用来覆盖真实几何
  const res = solver({
    component: CHAIN, boxesFor, connectorsFor,
    bearings: [], obstacles: [], containment: { x: [0, 1], z: [0, 1] }, clearance: { chainTopOffset: 40 },
    opts: { rots: [0], step: 1 },
  });
  assert.equal(res.candidates.length, 0, '无承重面时本就没有候选，这里只验证接口不抛错');
});

test('CA-06 【站姿平移冒充屈腿】poseRequired 成员没写 pose / pose 没改盒 / pose 用错零件，三种都必须致命', () => {
  // ① 没写 pose
  const noPose = solver({
    component: { members: [{ key: 'hips', part: '73200', poseRequired: true, offset: [0, 0, 0] }] },
    boxesFor, connectorsFor,
    bearings: [], obstacles: [], containment: { x: [0, 1], z: [0, 1] },
    opts: { rots: [0], step: 1 },
  });
  assert.equal(noPose.config.fatal?.reason, 'standing-pose', JSON.stringify(noPose.config.fatal));
  assert.equal(noPose.candidates.length, 0);
  assert.ok(noPose.rejected['standing-pose'] > 0);

  // ② 声明了 pose，但注入的 boxesFor 按 pose 返回与站姿**逐盒相同**的盒（= 网格坐了、盒还站着）
  const fakeBoxes = (part, pose, at, rot) => partBoxes({ id: 'm', part, at, rot }, def(part));   // 永远站姿
  const fake = solver({
    component: { members: [{ key: 'hips', part: '73200', pose: 'seated-v1', offset: [0, 0, 0] }] },
    boxesFor: fakeBoxes, connectorsFor,
    bearings: [], obstacles: [], containment: { x: [0, 1], z: [0, 1] },
    opts: { rots: [0], step: 1 },
  });
  assert.equal(fake.config.fatal?.reason, 'pose-not-applied', JSON.stringify(fake.config.fatal));
  assert.ok(fake.config.msg.includes('网格坐了、盒还站着'), fake.config.msg);

  // ③ pose 用在错的零件上（seated-v1 只登记给 73200）
  const wrongPart = solver({
    component: { members: [{ key: 'torso', part: '76382', pose: 'seated-v1', offset: [0, 0, 0] }] },
    boxesFor, connectorsFor,
    bearings: [], obstacles: [], containment: { x: [0, 1], z: [0, 1] },
    opts: { rots: [0], step: 1 },
  });
  assert.equal(wrongPart.config.fatal?.reason, 'bad-pose', JSON.stringify(wrongPart.config.fatal));
  assert.ok(wrongPart.config.msg.includes('pose 不合法'), wrongPart.config.msg);

  // 正例对照：正确带 pose 时探针给出「盒确实变了」的证据与位移幅度
  const ok = probeOf();
  const ev = ok.poseEvidence.hips;
  assert.equal(ev.applicable, true);
  assert.equal(ev.moved, true, '坐姿盒必须与站姿盒不同');
  assert.ok(ev.maxShift > 2, `屈腿位移幅度应 > 2 片（实测 ${ev.maxShift}）`);
  assert.equal(ok.poseFatal, null);
  // 其余成员无 pose 且非 poseRequired → 不致命
  for (const k of ['torso', 'head', 'cap']) assert.equal(ok.poseEvidence[k].applicable, false);
});

test('CA-07 完整组件在座舱里的候选：真实面接触 + 车顶净高 + 逐 rot 链扣合，且可序列化', () => {
  const probe = probeOf();
  // 承重面：4 块 3068b 光面砖（顶 y=1），拼成 4×4 座面，无顶凸点
  const tiles = [[0, 0, 0], [0, 0, 2], [2, 0, 0], [2, 0, 2]].map((at, i) => ent(`t${i}`, '3068b', at));
  for (const t of tiles) assert.equal(t.conn.studs.filter((s) => s.kind === 'top').length, 0, '光面砖不得有顶凸点');
  // 关闭的车顶：3031 4×4 板放在 y=18（组件最高 17.34，净高 1.66 片）
  const roof = ent('roof', '3031', [0, 18, 0]);

  const res = solver({
    component: CHAIN, boxesFor, connectorsFor,
    bearings: tiles.map((t) => ({ ...t, top: topOf(t.boxes) })),
    obstacles: [...tiles, roof],
    containment: { x: [0, 4], z: [0, 4] },
    clearance: { roofIds: ['roof'] },
    opts: { rots: [0, 90, 180, 270], step: 1 },
  });
  assert.ok(res.candidates.length > 0, `应有几何可行候选：${JSON.stringify(res.rejected)}`);
  assert.equal(res.config.mode, 'component');
  assert.equal(res.config.contactImpl.includes('computeContact'), true, '必须声明接触面走共享实现');

  for (const c of res.candidates) {
    // y 由「承重顶 − 姿势件最低盒底面」反解
    const localBottom = Math.min(...probe.boxesAt([0, 0, 0], c.rot).map((b) => b.y0));
    assert.ok(Math.abs(c.at[1] - (c.planeY - localBottom)) < 1e-6, `at.y 必须几何反解：${c.at[1]}`);
    // 真实面交集（不是 union 外框）
    const boxes = probe.boxesAt(c.at, c.rot);
    const cc = computeContact(tiles.flatMap((t) => t.boxes), boxes);
    assert.equal(cc.ok, true, '候选必须真的面接触');
    assert.ok(Math.abs(cc.planeY - c.planeY) < 1e-6);
    // 车顶净高（车顶盒底面 − 组件最高点）
    assert.ok(c.roofClearance !== null && c.roofClearance >= 0, `车顶净高必须有值且非负：${c.roofClearance}`);
    assert.ok(c.chainTop <= 18 + 1e-6, `组件最高点 ${c.chainTop} 不得穿车顶`);
    // 接触面必须属于单一承重成员（否则不能写成一条 restSupports）
    assert.ok(c.contactMember, '候选必须指出承重成员');
    assert.equal(c.serializable, true, JSON.stringify(c.serializationBlockers));
    // 链在该 rot 下确实扣合
    const audit = auditComponentChain({ probe, rot: c.rot, atY: c.at[1] - (c.at[1] - localBottom), links: probe.links, partsConnected });
    assert.equal(audit.connected, true, `rot=${c.rot} 链必须扣合`);
  }

  // 序列化：只保留一组（承重成员 + 承重件），contact 用**该成员单独复核**的 planeY/patch
  const plan = serializeRestSupportPlan(res.candidates, { idPrefix: 'seat' });
  assert.ok(plan.restSupports.length >= 1, JSON.stringify(plan));
  for (const d of plan.restSupports) {
    assert.equal(d.face, '+y');
    assert.equal(d.part, 'hips', '承重成员必须是人仔下肢');
    assert.ok(d.on.startsWith('t'), '承重件必须是座面砖');
    assert.equal(typeof d.contact.planeY, 'number');
    assert.deepEqual(d.contact.patch.length, 4);
  }
  // 不可序列化的候选必须抛错，而不是写出一个假声明
  assert.throws(() => toRestSupportDeclaration({ faceContact: true, serializable: false, serializationBlockers: ['multi-member-contact'] }),
    /不可序列化/);
});

test('CA-08 缺关闭车顶 → 全部候选被拒（不许在「车顶被拿掉」的几何上求解）', () => {
  const tiles = [[0, 0, 0]].map((at, i) => ent(`t${i}`, '3068b', at));
  const res = solver({
    component: CHAIN, boxesFor, connectorsFor,
    bearings: tiles.map((t) => ({ ...t, top: topOf(t.boxes) })),
    obstacles: tiles,                       // ← 没有车顶
    containment: { x: [0, 4], z: [0, 4] },
    clearance: { roofIds: ['p095'] },       // ← 声明了车顶却不在 obstacles
    opts: { rots: [0], step: 1 },
  });
  assert.equal(res.candidates.length, 0);
  assert.equal(res.config.fatal?.reason, 'missing-roof', JSON.stringify(res.config.fatal));
  assert.deepEqual(res.config.fatal.missing, ['p095']);
  assert.ok(res.config.msg.includes('缺关闭车顶'), res.config.msg);
});

// ═════════════════════ 5. 有界稳定证明：质量未知不得直接 stable，也不编造质量 ═════════════════════
test('CA-09 宽承重面：足迹完全落在支撑多边形内 → 质量无关的有界稳定证明（不假设密度）', () => {
  // 3001 砖接地（y0..3）→ 69729 光面砖压在砖顶（y3..4）→ 坐姿人仔下肢搁在光面砖顶（y=4）。
  // at.y = 4 − 2.375 = 1.625（由几何反解，不是手算悬空小数）。
  const model = {
    format: 'brickbuild', version: '0.2', meta: { name: 'bounded', front: '+z' },
    restSupports: [{ id: 's', part: 'fig', on: 'pl', face: '+y' }],
    parts: [
      { id: 'base', part: '3001', color: 4, at: [0, 0, 0], step: 1 },
      { id: 'pl', part: '69729', color: 15, at: [0, 3, 0], step: 2 },     // 6×2 光面砖
      { id: 'fig', part: '73200', color: 14, at: [0.1, 1.625, 0.1], pose: 'seated-v1', step: 3 },
    ],
  };
  const r = validate(model, cat(), { seamAudit: true, motionAudit: true });
  assert.equal(r.ok, true, `正例必须 0 error：${JSON.stringify(r.errors.map((e) => [e.code, e.msg]))}`);
  const info = r.info.find((i) => i.code === 'rest-support');
  assert.ok(info, `必须有生效的 rest-support info，实际 info=${JSON.stringify(r.info.map((i) => i.code))}`);
  assert.equal(info.provenStable, true);
  assert.equal(info.stabilityBasis, 'footprint-contained', '必须是质量无关的有界证明');
  assert.equal(info.footprintContained, true);
  assert.equal(info.footprintOutside, 0);
  assert.equal(info.massAssumed, false, '有界证明不得假设任何质量/密度');
  assert.equal(info.clutch, false);
  assert.equal(info.rigid, false);
  assert.equal(r.stats.restSupports, 1);
  assert.equal(r.stats.restSupportsUncertain, 0);
  assert.equal(r.errors.some((e) => e.code === 'floating'), false, '有界证明生效后不得再悬空');
});

test('CA-10 窄承重面（1×1 光面砖承人仔下肢）：足迹越界 1.472 格 → 无质量无关证明，仍走 uncertain、不当支撑边', () => {
  const model = {
    format: 'brickbuild', version: '0.2', meta: { name: 'narrow', front: '+z' },
    restSupports: [{ id: 's', part: 'fig', on: 'pl', face: '+y' }],
    parts: [
      { id: 'base', part: '3001', color: 4, at: [0, 0, 0], step: 1 },
      { id: 'pl', part: '3070b', color: 15, at: [0, 3, 0], step: 2 },     // 1×1 光面砖（无顶凸点）
      { id: 'fig', part: '73200', color: 14, at: [0.1, 1.625, 0.1], pose: 'seated-v1', step: 3 },
    ],
  };
  const r = validate(model, cat(), { seamAudit: true, motionAudit: true });
  const info = r.info.find((i) => i.code === 'rest-support-uncertain');
  assert.ok(info, `窄支撑面必须走 uncertain，实际 ${JSON.stringify(r.info.map((i) => i.code))} / errors=${JSON.stringify(r.errors.map((e) => e.code))}`);
  assert.equal(info.provenStable, false);
  assert.equal(info.footprintContained, false);
  assert.ok(info.footprintOutside > 1, `必须给出足迹越界距离（实测 1.472 格）：${info.footprintOutside}`);
  assert.equal(info.proxyReliable, false, '人仔的质量代理仍标不可靠');
  assert.equal(info.massAssumed, false);
  assert.ok(info.msg.includes('人工复核'), info.msg);
  assert.equal(r.stats.restSupports, 0, 'uncertain 不得产生支撑边');
  assert.equal(r.stats.restSupportsUncertain, 1);
  assert.ok(r.errors.some((e) => e.code === 'floating'), 'floating 必须保留');
});

test('CA-11 footprintContainment 是纯几何判据：完全包含 / 部分越界 / 空输入三种', () => {
  const hull = [[0, 0], [2, 0], [2, 2], [0, 2]];
  const inside = footprintContainment([{ x0: 0.2, x1: 1.8, y0: 0, y1: 1, z0: 0.2, z1: 1.8 }], hull);
  assert.equal(inside.inside, true);
  assert.equal(inside.maxOutside, 0);
  assert.ok(inside.minClearance > 0);
  const out = footprintContainment([{ x0: 1, x1: 3, y0: 0, y1: 1, z0: 1, z1: 3 }], hull);
  assert.equal(out.inside, false);
  assert.ok(out.maxOutside > 1, `越界距离应约 1.41，实际 ${out.maxOutside}`);
  assert.ok(Array.isArray(out.point), '必须给出最远越界点');
  const empty = footprintContainment([], hull);
  assert.equal(empty.inside, false);
  assert.equal(empty.maxOutside, Infinity);
});

// ═════════════════════ 6. 接触只进 supportAdj：不伪造 adj / rigid / 质量 ═════════════════════
test('CA-12 端到端：solve→serialize→validate，接触只进 supportAdj，不伪造扣合/刚性', () => {
  const probe = probeOf();
  const tiles = [[0, 0, 0], [0, 0, 2], [2, 0, 0], [2, 0, 2]].map((at, i) => ent(`t${i}`, '3068b', at));
  const roof = ent('roof', '3031', [0, 18, 0]);
  const res = solver({
    component: CHAIN, boxesFor, connectorsFor,
    bearings: tiles.map((t) => ({ ...t, top: topOf(t.boxes) })),
    obstacles: [...tiles, roof],
    containment: { x: [0, 4], z: [0, 4] },
    clearance: { roofIds: ['roof'] },
    opts: { rots: [0], step: 1 },
  });
  const plan = serializeRestSupportPlan(res.candidates, { idPrefix: 'seat' });
  assert.equal(plan.restSupports.length, 1, JSON.stringify(plan));
  const c = res.candidates.find((x) => x.bearing === plan.restSupports[0].on && x.rot === 0) || res.candidates[0];
  assert.ok(c);

  // 用候选坐标搭一个最小模型：座面砖 + 人仔链（链内真实扣合）
  const model = {
    format: 'brickbuild', version: '0.2', meta: { name: 'e2e', front: '+z' },
    restSupports: plan.restSupports,
    parts: [
      ...tiles.map((t, i) => ({ id: t.id, part: '3068b', color: 15, at: [[0, 0, 0], [0, 0, 2], [2, 0, 0], [2, 0, 2]][i], step: 1 })),
      { id: 'hips', part: '73200', color: 14, at: c.at, pose: 'seated-v1', step: 2 },
      { id: 'torso', part: '76382', color: 14, at: [c.at[0], c.at[1] + 6, c.at[2]], snap: { on: 'hips' }, step: 3 },
      { id: 'head', part: '3626b', color: 14, at: [c.at[0] + 1, c.at[1] + 12, c.at[2] + 1], snap: { on: 'torso' }, step: 4 },
      { id: 'cap', part: '11303', color: 272, at: [c.at[0] + 1, c.at[1] + 15, c.at[2] + 1], snap: { on: 'head' }, step: 5 },
    ],
  };
  const r = validate(model, cat(), { seamAudit: true, motionAudit: true });
  const restErr = r.errors.filter((e) => e.code.startsWith('rest-support'));
  assert.deepEqual(restErr, [], `restSupports 声明必须被真实验收：${JSON.stringify(restErr.map((e) => [e.code, e.msg]))}`);
  assert.equal(r.stats.restSupportsDeclared, 1);
  assert.equal(r.stats.restSupportsRejected, 0);
  // 接触仍是接触：链内 3 对真实扣合，与承重面之间**不是**扣合
  const P = (id) => model.parts.find((p) => p.id === id);
  const at = (id) => {
    const p = P(id);
    return { id, part: p.part, at: p.at, rot: p.rot ?? 0 };
  };
  for (const [a, b] of [['hips', 'torso'], ['torso', 'head'], ['head', 'cap']]) {
    assert.equal(partsConnected(at(a), def(P(a).part), at(b), def(P(b).part),
      connOf(a, P(a).part, P(a).at, 0, { pose: P(a).pose }), connOf(b, P(b).part, P(b).at, 0, { pose: P(b).pose })), true, `${a}↔${b} 必须真扣合`);
  }
  assert.equal(partsConnected(at('hips'), def('73200'), at(plan.restSupports[0].on), def('3068b'),
    connOf('hips', '73200', P('hips').at, 0, { pose: 'seated-v1' }), connOf('f', '3068b', [0, 0, 0])), false,
  '搁置接触不得被 partsConnected 当成扣合');
  // 生效 info 必须明确「非扣合、非刚性」
  const infoRows = r.info.filter((i) => i.code === 'rest-support' || i.code === 'rest-support-uncertain');
  assert.equal(infoRows.length, 1, JSON.stringify(r.info.map((i) => i.code)));
  assert.equal(infoRows[0].clutch, false);
  assert.equal(infoRows[0].rigid, false);
  assert.equal(infoRows[0].rest, true);
});

test('CA-13 applyRestSupports 对「多点异高接触」如实上报（multiPlane / contactPlanes），不只报主面', () => {
  const B = (x0, x1, y0, y1, z0, z1) => ({ x0, x1, y0, y1, z0, z1 });
  const boxOf = (id) => (id === 'on' ? [B(0, 2, 0, 1, 0, 2), B(2, 4, 0, 2.5, 0, 2)] : [B(0, 2, 1, 2, 0, 2), B(2, 4, 2.5, 3.5, 0, 2)]);
  const out = applyRestSupports({
    declarations: [{ id: 's', part: 'p', on: 'on', face: '+y' }],
    boxOf, defOf: () => ({ kind: 'plate' }), partOf: (id) => ({ id, step: 1 }),
    connMap: new Map([['on', { studs: [], receptors: [] }], ['p', { studs: [], receptors: [] }]]),
    adj: new Map([['on', new Set()], ['p', new Set()]]),
    isBearerGrounded: () => true,
    boxesCollide: () => null,
    studIntrusionFindings: () => [],
  });
  const row = out.info[0] || out.errors[0];
  assert.ok(row, JSON.stringify(out));
  assert.equal(row.multiPlane, true, '多平面接触必须如实标出');
  assert.deepEqual(row.planeYs.slice().sort((a, b) => a - b), [1, 2.5]);
  assert.ok(Array.isArray(row.contactPlanes) && row.contactPlanes.length === 2);
  assert.equal(row.massAssumed, false);
});

// ═════════════════════ 7. 向后兼容：单件模式不回归 ═════════════════════
test('CA-14 单件模式向后兼容：仍接受 partBoxesAt/connectorsAt，且「承重件自身+邻件」都进检查', () => {
  const bearing = ent('tile', '4162', [0, 0, 0]);
  const res = solver({
    partBoxesAt: (at, rot) => world('x', '3024', at, rot),
    connectorsAt: (at, rot) => connOf('x', '3024', at, rot),
    partDef: def('3024'),
    bearings: [{ id: bearing.id, boxes: bearing.boxes, def: def('4162'), conn: bearing.conn, top: 1 }],
    obstacles: [bearing],
    containment: { x: [0, 7], z: [0, 1] },
    clearance: {},
    opts: { rots: [0], step: 1 },
  });
  assert.equal(res.config.mode, 'single');
  assert.ok(res.candidates.length > 0, JSON.stringify(res.rejected));
  for (const c of res.candidates) {
    assert.equal(c.clutch, false);
    assert.equal(c.rigid, false);
    assert.equal(c.massProxyReliable, null, '求解器不判定质量代理');
    assert.equal(typeof c.margins.contact, 'number');
    assert.ok(c.margins.contact > 0);
  }
  // 缺少 containment 必须显式抛错（不接受无边界的无限枚举）
  assert.throws(() => solver({
    partBoxesAt: (at, rot) => world('x', '3024', at, rot),
    bearings: [{ id: bearing.id, boxes: bearing.boxes, top: 1 }],
    obstacles: [], clearance: {},
  }), /containment/);
});
