// P4：物理校验引擎补强 —— 连接/接缝审计、碰撞代理补强、可动机关补强。
//
// 本文件钉死四件事，每条都带**正例 + 反例**（只测「能报」不测「不误报」等于没测）：
//   ① 结构与接缝审计（seamAudit）：灯笼 v10 顶盖的真实断连、竖直通缝、单凸点悬臂；
//   ② 碰撞代理补强：bracket 竖壁 / arch 拱洞 / cslope 斜面切空 / 光板压凸点；
//   ③ 可动机关补强：removable 拔出路径、多 groups 互撞、hinge-overconstrained；
//   ④ 三黄金模型零误报（cottage 允许那 1 条既有 collision-incomplete）。
//
// 术语与开关边界（详见 src/core/core.js 的 seamDisconnectedFindings / studIntrusionFindings 注释）：
//   · seamAudit / stud-intrusion 默认**关闭**，需 validate(model, cat, { seamAudit: true })；
//   · removable 拔出 + groups 互撞默认关闭，需 { motionAudit: true }；
//   · bracket / arch / slope / cslope 的碰撞盒修正与 hasMultiBox 跳过漏洞修复**默认开启**
//     —— 那是修 bug，不是新增告警（修复前后三黄金模型的 errors/warnings 逐条不变）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validate,
  partBoxes,
  partConnectors,
  partsConnected,
  sweepCollision,
  sweepGroupCollision,
  needsExactBoxCheck,
  mergeCatalogParts,
  FORMAT,
  VERSION,
} from '../src/core/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const cat = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

const codes = (list) => list.map((e) => e.code);

/** 构造最小模型：所有零件 step/color/module 由这里统一给默认值 */
function model(parts, extra = {}) {
  return {
    format: FORMAT,
    version: VERSION,
    meta: { name: '物理审计测试', front: '+z' },
    steps: [{ n: 1, title: '底座' }, { n: 2, title: '上盖' }],
    modules: [{ id: 'base', label: '底座', explode: [0, 0, 0] }],
    parts: parts.map((p) => ({ color: 4, step: 1, module: 'base', ...p })),
    ...extra,
  };
}

// ════════════════════════════════════════════════════════════════════════
// ① 局部断连（seam-disconnected）：灯笼 v10 顶盖的真实结构
// ════════════════════════════════════════════════════════════════════════
//
// 真实缺陷（examples/fixtures/lantern.v10.seam-defects.brick.json，实测确认）：
//   · p066(3001, at [3,28,3]) 与 p068(3622, at [7,28,5]) 在 **x=7** 处侧面紧贴（y 28..31）；
//   · 整个 y 27..31 层带内**没有任何零件横跨 x=7**（没有 x0<6.9 && x1>7.1 的件）；
//   · 全局 BFS 里 p066→p068 要 22 跳（顶盖 → 底座 → 沿对角臂爬回来），
//     也就是说「能连通」但接缝本身没有被就近扣住 —— 实物上那块会塌。
// 注意：这是**固化的负样本**（P7 修复前的 81 件版本）。P7 已用 interlockedCross 把
// examples/lantern.reconstructed.v10.brick.json 修到 0 告警，所以断言必须指向 fixture，
// 否则「修好缺陷」反而会让测试失败——那是把测试写成了缺陷的快照，不是回归保护。
test('seam-disconnected：灯笼 v10 顶盖 x=7 无跨缝件必须检出（真实负样本）', () => {
  const v10 = readJSON('examples/fixtures/lantern.v10.seam-defects.brick.json');
  const r = validate(v10, cat, { seamAudit: true });
  assert.equal(r.ok, true, `v10 基础校验必须是 0 error：${JSON.stringify(r.errors.map((e) => e.code))}`);

  const hits = r.warnings.filter((w) => w.code === 'seam-disconnected');
  assert.ok(hits.length > 0, 'v10 顶盖 x=7 处的面贴面必须被检出');

  const pairs = new Set(hits.map((w) => [...w.parts].sort().join('|')));
  // x=7 处真正**面贴面**的两对（p066 在 z 3..5、p068 在 z 5..6，两者只在 z=5 处相接于一点，
  // 不是面接触，所以不在此列；面接触的是同 z 区间的 p067/p068 与 p073/p074）。
  for (const [a, b] of [['p067', 'p068'], ['p073', 'p074']]) {
    assert.ok(pairs.has([a, b].sort().join('|')),
      `${a}/${b} 的 x=7 接缝必须报出（实测无跨缝件），实际 ${JSON.stringify([...pairs])}`);
  }
  // 同时确认报出的是**接缝**而不是别的：所有命中都必须是「同层带内侧面紧贴」
  for (const w of hits) assert.equal(w.parts.length, 2, '每条 seam-disconnected 必须恰好涉及两颗零件');
});

test('seam-disconnected：同一结构补上横跨件后该处断连必须消失（因果反例）', () => {
  // 合成对照：两根 1×1 柱（各 4 节 3005）撑起两块 2×4 砖，两块在 x=4 处侧面相贴；
  // 顶部没有横跨件时，它们在局部扣合图里互不可达 → 报 seam-disconnected；
  // 在顶部补一块 1×2 板（3023，x 3..5）横跨 x=4 → 必须不报。
  //
  // 之所以不用 v10 做这条反例：v10 的表层是「1×1 柱 + 悬空 2×4 砖」的立体结构，
  // 任何位置补的跨缝件都会同时改变那条链的其它接缝，反例就不干净了。
  const build = (withBridge) => {
    const parts = [{ id: 'base', part: '3958', color: 4, at: [0, 0, 0] }];
    for (const [tag, x] of [['A', 0], ['B', 4]]) {
      for (let i = 0; i < 4; i++) parts.push({ id: `pillar${tag}${i}`, part: '3005', color: 4, at: [x, 1 + i * 3, 0] });
    }
    parts.push({ id: 'blkA', part: '3001', color: 4, at: [0, 13, 0] });
    parts.push({ id: 'blkB', part: '3001', color: 15, at: [4, 13, 0] });
    if (withBridge) parts.push({ id: 'bridge', part: '3023', color: 2, at: [3, 16, 0] });
    return model(parts);
  };
  const without = validate(build(false), cat, { seamAudit: true });
  const hit = without.warnings.filter((w) => w.code === 'seam-disconnected');
  assert.ok(hit.some((w) => [...w.parts].sort().join('|') === 'blkA|blkB'),
    `顶部无跨缝件时 blkA/blkB 必须报断连，实际 ${JSON.stringify(hit.map((w) => w.parts))}`);

  const withBridge = validate(build(true), cat, { seamAudit: true });
  assert.deepEqual(withBridge.errors.map((e) => e.code), [], '补件本身不得引入穿模');
  assert.deepEqual(
    withBridge.warnings.filter((w) => w.code === 'seam-disconnected' && w.parts.includes('blkB')).map((w) => w.parts),
    [],
    '补上横跨 x=4 的板后该处断连必须消失'
  );
});

// ════════════════════════════════════════════════════════════════════════
// ② 竖直通缝（vertical-through-seam）
// ════════════════════════════════════════════════════════════════════════

/** 叠 n 层砖：每层两块 2×4 沿 z 拼成 4 格深、沿 x 各占 4 格（两块在 x=4 处拼缝）。
 *  crossX 为真时在顶层补一块横跨 x=4 的 2×4 板；
 *  crossZ 为真时在中层补一块横跨 z=2 的 2×4 板（z 拼缝）。 */
function stackedWall({ layers = 3, crossX = false, crossZ = false } = {}) {
  const parts = [];
  let n = 0;
  for (let L = 0; L < layers; L++) {
    const y = L * 3;
    for (const x of [0, 4]) {
      parts.push({ id: `b${n++}`, part: '3001', color: 4, at: [x, y, 0], rot: 0, step: L + 1 });
      parts.push({ id: `b${n++}`, part: '3001', color: 4, at: [x, y, 2], rot: 0, step: L + 1 });
    }
  }
  // 3020 = 2×4 板（x 4 格 × z 2 格）。放在顶层（y = layers*3）之上。
  if (crossX) parts.push({ id: 'crossX', part: '3020', color: 15, at: [2, layers * 3, 3], rot: 0, step: layers + 1 });
  if (crossZ) parts.push({ id: 'crossZ', part: '3020', color: 15, at: [3, layers * 3, 1], rot: 90, step: layers + 1 });
  return model(parts);
}

test('vertical-through-seam：3 层砖在 x=4 截断必须检出', () => {
  const m = stackedWall({ layers: 3 });
  const r = validate(m, cat, { seamAudit: true });
  const hits = r.warnings.filter((w) => w.code === 'vertical-through-seam');
  assert.ok(hits.length > 0, `x=4 处 9 片高、全程无跨缝件必须报出，实际 ${JSON.stringify(codes(r.warnings))}`);
  assert.ok(hits.some((w) => /x=4/.test(w.msg)), `报错应指出 x=4，实际 ${hits.map((w) => w.msg.slice(0, 40))}`);
});

test('vertical-through-seam：跨缝叠放（顶层补一块横跨 x=4 的板）后该缝必须不报', () => {
  const m = stackedWall({ layers: 3, crossX: true });
  const r = validate(m, cat, { seamAudit: true });
  const hits = r.warnings.filter((w) => w.code === 'vertical-through-seam');
  assert.deepEqual(
    hits.filter((w) => /x=4/.test(w.msg)),
    [],
    `补了跨缝件后 x=4 不得再报通缝，实际 ${JSON.stringify(hits.map((w) => w.msg.slice(0, 60)))}`
  );
});

// ════════════════════════════════════════════════════════════════════════
// ③ 单凸点悬臂（cantilever-single-stud）
// ════════════════════════════════════════════════════════════════════════

test('cantilever-single-stud：灯笼 v10 的四条对角臂必须检出', () => {
  const v10 = readJSON('examples/fixtures/lantern.v10.seam-defects.brick.json');
  const r = validate(v10, cat, { seamAudit: true });
  const hits = r.warnings.filter((w) => w.code === 'cantilever-single-stud');
  assert.ok(hits.length > 0, 'v10 的四条外臂各自只压一颗凸点，必须报出');
  // 至少覆盖 p015→p038 这条（臂根只压 1 颗凸点、外伸 3 格）
  assert.ok(hits.some((w) => w.parts.includes('p038')), `应检出 p038 所在的臂，实际 ${JSON.stringify(hits.map((w) => w.parts.slice(0, 3)))}`);
});

test('cantilever-single-stud 反例：两点扣合 / 地面支撑的同一结构必须不报', () => {
  // 反例：4×4 平台（3958）上放一块 2×4 砖（3001）—— 两块之间 8 颗凸点扣合，
  // 不是单点悬挂，不该报。
  const ok = model([
    { id: 'plate', part: '3958', color: 4, at: [0, 0, 0] },
    { id: 'brick', part: '3001', color: 15, at: [1, 1, 1] },
  ]);
  const r = validate(ok, cat, { seamAudit: true });
  assert.deepEqual(r.warnings.filter((w) => w.code === 'cantilever-single-stud'), []);

  // 反例：1×1 柱（3005 + 3068b 桌面）—— 单凸点但只有竖直叠柱，水平跨度 2 格 < 3，不报
  const column = model([
    { id: 'leg', part: '3005', color: 4, at: [0, 0, 0] },
    { id: 'top', part: '3068b', color: 15, at: [0, 3, 0] },
  ]);
  assert.deepEqual(validate(column, cat, { seamAudit: true }).warnings.filter((w) => w.code === 'cantilever-single-stud'), [],
    '竖直叠柱的重力沿凸点轴线，不需要抗弯，不得报悬臂');
});

// ════════════════════════════════════════════════════════════════════════
// ④ 碰撞代理补强（默认开启：修 bug，不是加告警）
// ════════════════════════════════════════════════════════════════════════

test('needsExactBoxCheck：bracket / arch / slope / cslope / corner 必须强制走精确多盒', () => {
  for (const id of ['99780', '99781', '36840', '3307', '3659', '3039', '11477', '6091', '2357']) {
    const def = cat.parts[id];
    assert.ok(def, `目录缺少 ${id}`);
    assert.equal(needsExactBoxCheck(def), true, `${id}（kind=${def.kind}）必须走精确多盒检测`);
  }
  // 常规砖板不该被拖进精确路径（性能与历史行为）
  for (const id of ['3001', '3020', '3023', '3004']) {
    assert.equal(needsExactBoxCheck(cat.parts[id]), false, `${id} 是标准整格实心件，无需精确多盒`);
  }
  assert.equal(needsExactBoxCheck(null), false);
});

test('bracket(99780) 竖壁穿进下方整数格砖必须报 overlap（hasMultiBox 跳过漏洞）', () => {
  // 99780 是 2×1 底座 + 2 片高的竖壁（本地 z 1..1.2）。竖壁在 occ 的格位之外，
  // 旧实现因「没有 boxes 数组」在对数检查处整对跳过 → 垂壁穿砖 100% 漏检。
  const bad = model([
    { id: 'base', part: '3001', color: 4, at: [0, 0, 0] },        // 4×2 brick, x 0..4, z 0..2
    { id: 'brk', part: '99780', color: 15, at: [0, 3, 0] },       // 底座 y 3..4，竖壁 z 1..1.2, y 3..6
    { id: 'low', part: '3004', color: 4, at: [0, 3, 1] },         // 2×1 brick, x 0..2, z 1..2, y 3..6 → 与竖壁相交
  ]);
  const r = validate(bad, cat);
  const hit = r.errors.find((e) => e.code === 'overlap' && e.parts.includes('brk') && e.parts.includes('low'));
  assert.ok(hit, `99780 竖壁与 3004 实体相交必须报 overlap，实际 ${JSON.stringify(codes(r.errors))}`);

  // 对照：把竖壁前方的砖撤掉，同一条错误必须消失
  const ok = model([
    { id: 'base', part: '3001', color: 4, at: [0, 0, 0] },
    { id: 'brk', part: '99780', color: 15, at: [0, 3, 0] },
  ]);
  assert.deepEqual(codes(validate(ok, cat).errors), [], '支架单独放在砖顶上不该有任何错误');
});

test('arch(3307) 拱洞下方放 1×1 砖不得报 overlap（旧实现把拱洞填成实心）', () => {
  const m = model([
    { id: 'arch', part: '3307', color: 4, at: [0, 0, 0] },        // 6×1 拱，x 0..6，拱洞 x 1..5, y 0..4
    { id: 'pillar', part: '3005', color: 15, at: [2, 0, 0] },     // 1×1 砖站在拱洞里
  ]);
  const r = validate(m, cat);
  assert.deepEqual(
    r.errors.filter((e) => e.code === 'overlap').map((e) => e.parts),
    [],
    `拱洞下方是空的，不得判穿模，实际 ${JSON.stringify(codes(r.errors))}`
  );

  // 反向对照：把 1×1 砖挪到拱脚位置必须真报 overlap（否则本检查就是空转）
  // 3307 的拱脚是本地 x 0..1 与 x 5..6（世界 x 0..1、5..6），y 0..6 全高。
  const bad = model([
    { id: 'arch2', part: '3307', color: 4, at: [0, 0, 0] },
    { id: 'pillar2', part: '3005', color: 15, at: [0, 0, 0] },    // 站在左拱脚实体内
  ]);
  assert.ok(codes(validate(bad, cat).errors).includes('overlap'), '拱脚实体内的零件必须报 overlap');
});

test('cslope(11477/61678) 斜面切空上方不得报 overlap，但实体段仍要报', () => {
  // 11477：后排 1 格全高（2 片），前排逐级降到最后 1 片。
  // 把 1×2 板放在斜面前段上方（只与 1 片高的尖端接触）——旧实现整块 w×d×h 实心，误报；
  // 新实现按斜率切台阶，不该报。
  const free = model([
    { id: 'cs', part: '11477', color: 4, at: [0, 0, 0] },
    { id: 'tip', part: '3023', color: 15, at: [0, 1, 1], snot: 1 },   // y 1..2, z 1..2
  ]);
  assert.deepEqual(
    validate(free, cat).errors.filter((e) => e.code === 'overlap').map((e) => e.parts),
    [],
    '斜面尖端上方（1 片高）放板不该判穿模'
  );

  // 反向对照：同一块板放到全高的后排（z 0..1）必须真报
  const bad = model([
    { id: 'cs2', part: '11477', color: 4, at: [0, 0, 0] },
    { id: 'back', part: '3023', color: 15, at: [0, 0, 0], snot: 1 },
  ]);
  assert.ok(codes(validate(bad, cat).errors).includes('overlap'), '后排全高段内的板必须报 overlap');
});

test('partBoxes：cslope 不再整块实心，尖端最薄处高度 ≤ 1 片', () => {
  for (const id of ['11477', '15068', '61678', '93273']) {
    const boxes = partBoxes({ id: 'x', part: id, at: [0, 0, 0], rot: 0 }, cat.parts[id]);
    assert.ok(boxes.length >= 2, `${id} 必须分解成多个台阶盒（实际 ${boxes.length}）`);
    // 最靠前的（z 最大）那块盒的顶面必须 ≤ 1 片
    const tip = boxes.reduce((acc, b) => (b.z1 > acc.z1 ? b : acc), boxes[0]);
    assert.ok(tip.y1 <= 1 + 1e-6, `${id} 的斜面尖端高度应 ≤ 1 片，实际 ${tip.y1}`);
  }
});

test('stud-intrusion：光面板(3069b)错半格压住砖顶凸点必须检出', () => {
  // 3069b 底面有 2 个底孔；错到 x=0.5 后两个孔都对不上 3001 的凸点（间距 1 格），
  // 而它的实心底面正好把整颗凸点埋进去 —— 实物上会被顶住装不平。
  const bad = model([
    { id: 'brick', part: '3001', color: 4, at: [0, 0, 0] },
    { id: 'tile', part: '3069b', color: 15, at: [0.5, 2, 0], snot: 1 },
  ]);
  const r = validate(bad, cat, { seamAudit: true });
  const hit = r.warnings.find((w) => w.code === 'stud-intrusion');
  assert.ok(hit, `错半格的光板必须报 stud-intrusion，实际 ${JSON.stringify(codes(r.warnings))}`);
  assert.ok(hit.parts.includes('tile') && hit.parts.includes('brick'), `应指出两颗零件，实际 ${JSON.stringify(hit.parts)}`);

  // 对照：正常扣合（aligned）必须不报
  const ok = model([
    { id: 'brick2', part: '3001', color: 4, at: [0, 0, 0] },
    { id: 'tile2', part: '3069b', color: 15, at: [0, 3, 0] },
  ]);
  assert.deepEqual(
    validate(ok, cat, { seamAudit: true }).warnings.filter((w) => w.code === 'stud-intrusion'),
    [],
    '正常扣在凸点上的光板不得报 stud-intrusion'
  );
});

// ════════════════════════════════════════════════════════════════════════
// ⑤ 可动机关补强
// ════════════════════════════════════════════════════════════════════════

test('sweepCollision：removable 被封死外框沿 offset 拔出必须报 mech-collision', () => {
  // 地板 6×6 板 + 上方 6×6 板 = 一个封闭盒子，中间塞一块 2×4 砖；
  // offset 向上 8 格 → 砖顶必然先撞穿顶板。
  const sealed = model([
    { id: 'floor', part: '3958', color: 4, at: [0, 0, 0] },
    { id: 'lid', part: '3958', color: 4, at: [0, 7, 0] },
    { id: 'core', part: '3001', color: 15, at: [1, 1, 1] },
  ], {
    mechanisms: [{ id: 'lift', type: 'removable', parts: ['core'], offset: [0, 8, 0], evidence: ['e1'] }],
  });
  const r = validate(sealed, cat, { motionAudit: true });
  const hit = r.errors.find((e) => e.code === 'mech-collision');
  assert.ok(hit, `被顶板封死却声明可取出，必须报 mech-collision，实际 ${JSON.stringify(codes(r.errors))}`);
  assert.match(hit.msg, /core×lid/, `报错应指出 core 撞 lid，实际：${hit.msg}`);

  // 对照：只留地板、不加顶盖，同一条错误必须消失
  const open = structuredClone(sealed);
  open.parts = open.parts.filter((p) => p.id !== 'lid');
  assert.deepEqual(
    codes(validate(open, cat, { motionAudit: true }).errors.filter((e) => e.code === 'mech-collision')),
    [],
    '拔出路径上没有遮挡时不得报 mech-collision'
  );
});

test('sweepCollision：removable 从 t=0.1 起采样（t=0 的装配贴合不算碰撞）', () => {
  // a 与 b 在 x=2 处贴面（gap 0）。沿 **-x** 拔出时 a 远离 b，任何 t 都不该撞。
  // 若采样从 t=0 起步，也没有碰撞——所以这条用例真正钉的是「零位移不报错」与「远离方向不误报」。
  const a = { id: 'a', boxes: [{ x0: 0, x1: 2, y0: 0, y1: 1, z0: 0, z1: 2 }] };
  const b = { id: 'b', boxes: [{ x0: 2, x1: 4, y0: 0, y1: 1, z0: 0, z1: 2 }] };
  assert.deepEqual(sweepCollision({ type: 'removable', offset: [-4, 0, 0] }, [a], [b], () => false), [],
    '沿 -x 拔出时远离贴面的邻件，不得报碰撞');
  assert.deepEqual(sweepCollision({ type: 'removable', offset: [0, 0, 0] }, [a], [b], () => false), [],
    '零位移的可拆卸没有路径可查，必须返回空而不是抛错');

  // 反向：沿 +x 拔出会**撞进** b —— 这才是 removable 路径检查该抓的
  const into = sweepCollision({ type: 'removable', offset: [4, 0, 0] }, [a], [b], () => false);
  assert.ok(into.length > 0, '沿 +x 拔出撞进邻件必须报出');
  // t 的起点是 0.1（不是 0）：装配态那一点贴合不计入，第一次命中必须在 t ≥ 0.1 且 ≤ 1
  assert.ok(into.every((h) => h.v >= 0.1 - 1e-9 && h.v <= 1 + 1e-9), `采样点必须落在 t∈[0.1,1]，实际 ${into.map((h) => h.v)}`);
});

test('sweepGroupCollision：对开双门（两组各自绕自己的门框轴、反向张开）互撞必须被检出', () => {
  // 对开门的真实拓扑：左扇绕左框轴、右扇绕右框轴，两轴的**转向相反**（都向外开）。
  // 两条不同的轴 + 相反转向 → 组间相对位姿随行程变化，门板够宽时必然互相咬住。
  const leftArm = { id: 'doorL', boxes: [{ x0: 2.2, x1: 5, y0: 0, y1: 6, z0: 0.2, z1: 1 }] };
  const rightArm = { id: 'doorR', boxes: [{ x0: 5, x1: 7.8, y0: 0, y1: 6, z0: 0.2, z1: 1 }] };
  const hits = sweepGroupCollision(
    { type: 'hinge', pivot: [5, 1, 1], axis: [0, 1, 0], range: [-80, 80] },
    [
      { key: 0, pivot: [2.2, 1, 1], axis: [0, 1, 0], items: [leftArm] },
      { key: 1, pivot: [7.8, 1, 1], axis: [0, -1, 0], items: [rightArm] },
    ],
    [],
    () => false
  ).filter((h) => h.groupB >= 0);
  assert.ok(hits.length > 0, '两条不同门框轴、反向张开的门扇会互相咬住，必须被检出');
  assert.ok(hits.every((h) => h.a === 'doorL' && h.b === 'doorR'), `报出的必须是跨组那一对，实际 ${JSON.stringify(hits.slice(0, 3))}`);

  // 对照①：只有一组时不进入互撞分支
  assert.deepEqual(
    sweepGroupCollision({ type: 'hinge', pivot: [5, 1, 1], axis: [0, 1, 0], range: [-80, 80] }, [{ key: 0, items: [leftArm] }], [], () => false),
    []
  );
  // 对照②：同一轴、同一转向（刚性同步）时不得报 —— 见下一条用例
});

test('sweepGroupCollision：共用同一条轴的两组（刚性同步）不得凭空产生碰撞', () => {
  // 几何事实：同一 pivot+axis、同一角度旋转保持任意两点距离不变 → 组间相对位姿恒定。
  // 这条反例守住「互撞检查不会把所有双翼机构都报成碰撞」。
  const a = { id: 'wingL', boxes: [{ x0: 3, x1: 4, y0: 13, y1: 16, z0: 2, z1: 3 }] };
  const b = { id: 'wingR', boxes: [{ x0: 0, x1: 1, y0: 13, y1: 16, z0: 2, z1: 3 }] };
  const hits = sweepGroupCollision(
    { type: 'hinge', pivot: [2, 20, 2.5], axis: [1, 0, 0], range: [-30, 30] },
    [{ key: 0, items: [a] }, { key: 1, items: [b] }],
    [],
    () => false
  ).filter((h) => h.groupB >= 0);
  assert.deepEqual(hits, [], `同一轴上的刚性同步运动不得报组间碰撞，实际 ${JSON.stringify(hits.slice(0, 3))}`);
});

test('hinge-overconstrained：同一转轴组内两副平行但不共线的铰链必须报错', () => {
  // B1 与 B2 各自通过把柄↔夹口扣在一个静件上，两条轴线都沿 x、但在 z 上相距 20 格。
  // 这是两根平行的轴，不是一根 —— 实物上两个副会互相顶住，一件都转不动。
  const parts = [
    { id: 'A1', part: '48336', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'B1', part: '63868', color: 4, at: [0.5, -5.25, 1.1], rot: 180, up: '+z', snot: 0, step: 2 },
    { id: 'A2', part: '48336', color: 4, at: [0, 0, 20], rot: 0, step: 1 },
    { id: 'B2', part: '63868', color: 4, at: [0.5, -5.25, 21.1], rot: 180, up: '+z', snot: 0, step: 2 },
  ];
  const mech = { id: 'm', type: 'hinge', parts: ['B1', 'B2'], pivot: [1, 1, 1.5], axis: [1, 0, 0], range: [-10, 10], evidence: ['e1'] };

  const bad = validate(model(parts, { mechanisms: [mech] }), cat);
  const hit = bad.errors.find((e) => e.code === 'hinge-overconstrained');
  assert.ok(hit, `两副不共线的铰链必须报 hinge-overconstrained，实际 ${JSON.stringify(codes(bad.errors))}`);
  assert.match(hit.msg, /B2↔A2/, `报错应指出偏离轴线的那一对，实际：${hit.msg}`);

  // 对照：把第二副铰链移到同一条轴线上（x 方向同一高度、z 相同）→ 必须不报
  const okParts = structuredClone(parts);
  okParts.find((p) => p.id === 'A2').at = [3, 0, 0];
  okParts.find((p) => p.id === 'B2').at = [3.5, -5.25, 1.1];
  const ok = validate(model(okParts, { mechanisms: [mech] }), cat);
  assert.deepEqual(
    codes(ok.errors.filter((e) => e.code === 'hinge-overconstrained')),
    [],
    '共线双铰链是合法的「双轴承支撑」，不得报过约束'
  );
});

test('restAngle：静态扣合与静态碰撞盒使用同一姿态（连接器也一起旋转）', () => {
  // harness-boost.test.mjs 的 restAngle 夹具：p1(48336) + p2(63868) 真实铰接，
  // restAngle 15° 时静态扣合必须仍然成立（把连接器一起搬过去）。
  // 这条钉的是「connMap 与 boxMap 坐标系分裂」：一边转盒子、一边不转连接器，结论必然自相矛盾。
  const m = model([
    { id: 'p1', part: '48336', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    { id: 'p2', part: '63868', color: 4, at: [0.5, -5.25, 1.1], rot: 180, up: '+z', snot: 0, step: 2 },
  ], {
    mechanisms: [{ id: 'm1', type: 'hinge', parts: ['p2'], pivot: [1, 1, 1.5], axis: [1, 0, 0], range: [-30, 30], restAngle: 15, evidence: ['e1'] }],
  });
  const r = validate(m, cat);
  assert.deepEqual(r.errors.filter((e) => e.code === 'overlap'), [],
    `restAngle 15° 下不得凭空产生静态穿模，实际 ${JSON.stringify(r.errors.map((e) => e.msg.slice(0, 80)))}`);
  // 前提核实：装配态本身是真实扣合的
  const byId = new Map(m.parts.map((p) => [p.id, p]));
  assert.equal(partsConnected(byId.get('p1'), cat.parts['48336'], byId.get('p2'), cat.parts['63868']), true);
});

// ════════════════════════════════════════════════════════════════════════
// ⑥ 三黄金模型零误报
// ════════════════════════════════════════════════════════════════════════
//
// P9 起这里从「允许已知缺陷」改为**正负样本分离**：
//   · 正向：examples/{cottage,mecha,trex.reconstructed}.brick.json 必须干净（全部审计开启下 ok/0/0）；
//   · 负向：examples/fixtures/*.brick.json 冻结 P9 修复前的缺陷状态，缺陷消失即测试失败。
// 这样「修好了」与「检查退化了」不会互相掩盖：正式件干净 + 负样本仍能报出缺陷，两个方向都要成立。

test('三黄金模型：默认检查下 errors/warnings 逐条不变（默认关闭的检查不引入噪声）', () => {
  const expect = {
    'examples/cottage.brick.json': { errors: [], warnings: ['collision-incomplete'] },
    'examples/mecha.brick.json': { errors: [], warnings: [] },
    'examples/trex.reconstructed.brick.json': { errors: [], warnings: [] },
  };
  for (const [file, want] of Object.entries(expect)) {
    const r = validate(readJSON(file), cat);
    assert.equal(r.ok, true, `${file} 必须 ok:true`);
    assert.deepEqual(r.errors.map((e) => e.code), want.errors, `${file} errors 不得新增`);
    assert.deepEqual(r.warnings.map((w) => w.code), want.warnings, `${file} warnings 不得新增`);
  }
  // cottage 那一条必须是 p017/p062 门销接口（不是别的零件被误伤）
  const cottage = validate(readJSON('examples/cottage.brick.json'), cat);
  assert.deepEqual(cottage.warnings[0].parts.slice().sort(), ['p017', 'p062']);
});

test('三黄金模型：seamAudit 开启后 stud-intrusion 零误报（合法扣合都有受体接住）', () => {
  for (const file of ['examples/cottage.brick.json', 'examples/mecha.brick.json', 'examples/trex.reconstructed.brick.json']) {
    const r = validate(readJSON(file), cat, { seamAudit: true });
    assert.deepEqual(
      r.warnings.filter((w) => w.code === 'stud-intrusion').map((w) => w.parts),
      [],
      `${file} 含大量合法扣合，stud-intrusion 必须零误报`
    );
  }
});

test('正向：三黄金模型在 seamAudit + motionAudit 全开下必须干净（trex / mecha 零告警，cottage 仅门销 1 条）', () => {
  const mecha = validate(readJSON('examples/mecha.brick.json'), cat, { motionAudit: true, seamAudit: true });
  assert.equal(mecha.ok, true, `mecha 必须 ok:true，实际 errors=${JSON.stringify(mecha.errors.map((e) => e.code))}`);
  assert.deepEqual(mecha.errors, [], 'mecha 全审计开启后不得有 error（armor_detach 拔出碰撞已在 P9 修掉）');
  const mechaSeam = mecha.warnings.filter((w) => w.code === 'seam-disconnected' || w.code === 'vertical-through-seam');
  assert.deepEqual(
    mechaSeam.map((w) => `${w.code}:${w.parts.slice().sort().join('+')}`).sort(),
    [],
    'mecha 的 seam-disconnected 与 vertical-through-seam 均已通过跨缝优化清零'
  );

  const trex = validate(readJSON('examples/trex.reconstructed.brick.json'), cat, { motionAudit: true, seamAudit: true });
  assert.equal(trex.ok, true, 'trex 必须 ok:true');
  assert.deepEqual(trex.errors, [], 'trex 不得有 error');
  assert.deepEqual(trex.warnings, [], 'trex 不得有 warning');

  const cottage = validate(readJSON('examples/cottage.brick.json'), cat, { motionAudit: true, seamAudit: true });
  assert.equal(cottage.ok, true, 'cottage 必须 ok:true');
  assert.deepEqual(cottage.errors, [], 'cottage 不得有 error');
  assert.deepEqual(cottage.warnings.map((w) => `${w.code}:${w.parts.slice().sort().join('+')}`).sort(), [
    'collision-incomplete:p017+p062',
  ], 'cottage 全审计开启下只允许门销 p017/p062 那条提示（屋顶通缝已消除）');
});

test('负向：fixtures 里的缺陷必须仍被检出（修好正式件不能把检查也一起修没）', () => {
  // ① cottage 门销碰撞校验不完整：seam 全开也必须报出 collision-incomplete / parts=[p017,p062]
  const pin = validate(readJSON('examples/fixtures/cottage.pin-incomplete.brick.json'), cat, { motionAudit: true, seamAudit: true });
  assert.equal(pin.ok, true, '负样本仍应是 ok:true（这是 warning 级缺陷）');
  const inc = pin.warnings.filter((w) => w.code === 'collision-incomplete');
  assert.equal(inc.length, 1, `负样本必须恰好报 1 条 collision-incomplete，实际 ${JSON.stringify(pin.warnings.map((w) => w.code))}`);
  assert.deepEqual(inc[0].parts.slice().sort(), ['p017', 'p062'], 'collision-incomplete 必须指向门销 p017/p062');

  // ② mecha armor_detach 拔出碰撞：必须仍报 1 条 mech-collision，且列出 9 对
  const motion = validate(readJSON('examples/fixtures/mecha.motion-defect.brick.json'), cat, { motionAudit: true });
  assert.equal(motion.ok, false, '负样本必须 ok:false（拔出路径撞件是硬错误）');
  const hit = motion.errors.filter((e) => e.code === 'mech-collision');
  assert.equal(hit.length, 1, `负样本必须恰好报 1 条 mech-collision，实际 ${JSON.stringify(motion.errors.map((e) => e.code))}`);
  assert.match(hit[0].msg, /armor_detach/, '报错必须指向 armor_detach');
  assert.match(hit[0].msg, /p40×p90/, '报错必须包含原缺陷的 p40×p90 一对');
  assert.match(hit[0].msg, /等 9 对/, '原缺陷共 9 对碰撞，负样本必须完整复现');
});


// ════════════════════════════════════════════════════════════════════════
// ⑦ 开关边界：默认关闭时不得产生任何新 code
// ════════════════════════════════════════════════════════════════════════

test('开关边界：不传 opts 时四个新 code 一条都不出现（既有测试的两处硬断言因此不受影响）', () => {
  const v10 = readJSON('examples/lantern.reconstructed.v10.brick.json');
  const r = validate(v10, cat);
  const forbidden = new Set(['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion', 'gravity-topple']);
  assert.deepEqual(r.warnings.filter((w) => forbidden.has(w.code)).map((w) => w.code), [], '默认必须完全跳过这五项检查');
});

test('gravity-topple：3D 重心水平投影超出底座支撑多边形时检出倾覆，配重平衡后归零', () => {
  // 1×2 小底座 [0..2, z=0..1] 上逐层向 +x 悬挑双排 2×4 大砖，使 3D 体积质心落在 x > 2 外侧
  const toppleModel = {
    format: 'brickkit-v1',
    version: 1,
    meta: { name: 'topple-test', front: '+z' },
    parts: [
      { id: 'base', part: '3004', color: 1, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'b1',   part: '3001', color: 1, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
      { id: 'b2',   part: '3001', color: 1, at: [2, 6, 0], rot: 0, up: '+y', step: 3 },
      { id: 'b3',   part: '3001', color: 1, at: [4, 9, 0], rot: 0, up: '+y', step: 4 },
      { id: 'b4',   part: '3001', color: 1, at: [4, 12, 0], rot: 0, up: '+y', step: 5 },
    ],
  };
  const rTopple = validate(toppleModel, cat, { seamAudit: true });
  const gt = rTopple.warnings.filter((w) => w.code === 'gravity-topple');
  assert.equal(gt.length, 1, '重心超出底座 x∈[0,2] 支撑凸包时必须报 gravity-topple');
  assert.match(gt[0].msg, /超出地基支撑多边形外侧/, '警告信息应指明重心越界距离');

  // 在右侧 x=6 补齐接地立柱，使支撑凸包扩至 x∈[0,8]，质心落回支撑包络内
  const balancedModel = {
    ...toppleModel,
    parts: [
      ...toppleModel.parts,
      { id: 'leg1', part: '3004', color: 1, at: [6, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'leg2', part: '3004', color: 1, at: [6, 3, 0], rot: 0, up: '+y', step: 2 },
      { id: 'leg3', part: '3004', color: 1, at: [6, 6, 0], rot: 0, up: '+y', step: 3 },
    ],
  };
  const rBal = validate(balancedModel, cat, { seamAudit: true });
  assert.equal(rBal.warnings.filter((w) => w.code === 'gravity-topple').length, 0, '支撑凸包覆盖质心后不应再报 gravity-topple');
});

test('cantilever-single-stud：无锁止转动副（bar↔clip，0 颗凸点扣合）悬挑 ≥2 件且跨度 ≥3 格时检出下垂', () => {
  // 底座 3001 + 把柄板 48336 + 夹板 60470 + 1×4 长板 3710：夹板与把柄之间只有 bar↔clip（0 颗凸点）
  const model = {
    format: 'brickkit-v1',
    version: 1,
    meta: { name: 'rotational-cantilever', front: '+z' },
    parts: [
      { id: 'base', part: '3001', color: 72, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
      { id: 'barp', part: '48336', color: 72, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
      { id: 'clip', part: '60470', color: 72, at: [0, 3, 2], rot: 180, up: '+y', step: 3 },
      { id: 'arm',  part: '3710',  color: 72, at: [0, 4, 2], rot: 90, up: '+y', step: 4 },
    ],
  };
  const r = validate(model, cat, { seamAudit: true });
  assert.equal(r.ok, true, '拓扑连通无穿模应 ok:true');
  const cant = r.warnings.filter((w) => w.code === 'cantilever-single-stud');
  assert.equal(cant.length, 1, '未声明为可开合机构时，靠 bar↔clip 悬挑 4 格长臂应报 cantilever-single-stud');
  assert.match(cant[0].msg, /无锁止转动副/, '消息应指明是无锁止转动副（0 颗凸点扣合）');
});
