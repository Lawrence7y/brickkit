// P16-A：60239 底盘与行走系 5 件零件的官方 .dat 一手几何回归。
//
// 这 5 件此前在目录里的数值是「按 h/2 猜」的（11208/11209 的 wheel.cy、28324 的 ldrawOrigin），
// 或按简化结构手写的（50745 的拱唇落到车体内部）。本文件把每个字段与官方 .dat 实测值钉死，
// 并跑一条真实装配链（底盘 + 轮轴砖 + 轮拱 + 轮毂 + 轮胎）确认这些数字确实能装、能扣、不穿模。
//
// 单位铁律（写错就会被别的模块误用）：
//   · studCells / antistudCells 第三位 ly = 片；antistudCells 的 ly 是底管**管口**高度，不是实例原点
//   · boxes 的 y 为片、x/z 为格；原点 = 占地（凸点网格）中心，lx ∈ [-sx/2, +sx/2]
//   · axleHoles / pins 的 ly 为**格**（1 格 = 2.5 片）
//   · ldrawOrigin[1] 为**片**，= 零件底面到 .dat 原点的片数，不是 h
//
// 「提示词值 → 实测值 → 理由」对照（见 P16-A 报告），本文件对差异处逐条加注释。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  mergeCatalogParts, partBoxes, partConnectors, partsConnected, validate, boxesCollide, snapPart, PLATE,
} from '../src/core/core.js';

const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const patch = JSON.parse(fs.readFileSync('catalog/patches/p16a-chassis-wheels.json', 'utf8'));

// 在内存里合并：先走唯一权威入口 mergeCatalogParts，再叠加 patch（Wave 2 落盘前不读 catalog/parts.json）。
const merged = mergeCatalogParts(ext, curated);
for (const [id, entry] of Object.entries(patch)) merged[id] = { ...(merged[id] || {}), ...entry };
const cat = {
  parts: merged,
  colors: JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors,
};

const def = (id) => cat.parts[id];
const conn = (id, at = [0, 0, 0], extra = {}) =>
  partConnectors({ id: 'probe', part: id, at, rot: 0, up: '+y', snot: 0, ...extra }, def(id));

// ───────────────────────────── 1. 逐字段硬断言 ─────────────────────────────

test('28324 底盘：尺寸 / 原点 / 三档顶凸点 / 两档底孔 / 9 盒分解', () => {
  const d = def('28324');
  assert.deepEqual(d.size, [12, 6]);
  assert.equal(d.h, 3);
  // 提示词 [0,3,0] → 实测 [0,2.5,0]：
  //   28324.dat 主体包围盒 Y -4..20 LDU，底面在 Y=20 → 20/8 = 2.5 片。
  //   提示词把 h=3 当成原点高度；甲板顶面实际在 ly=2.5（.dat 里 rect.dat 落在 Y=0 → ly=(20-0)/8=2.5）。
  assert.deepEqual(d.ldrawOrigin, [0, 2.5, 0]);

  assert.equal(d.studs, 40);
  // 顶凸点 40 颗分三档（.dat stud.dat 实例逐颗实测 ly）：
  //   ly 0.5 → 座舱槽底中央 2×2（8 颗）
  //   ly 1.5 → 前后唇中段 2×4 各一处（8 颗）
  //   ly 2.5 → 翼板 24 颗
  // ⚠ 三档**全部显式写第三位**，包括 ly 2.5 那 24 颗：h 由整体包围盒取整成 3，
  //   「省略第三位」会被 studLevels() 读成顶面 ly = h = 3，比真实甲板凸点高出 0.5 片。
  //   实测后果：一块 2×4 板按 y=2.5 扣在翼板上会被判 floating + at（小数层无凸点支撑），装不上。
  const studCells = d.studCells.map((c) => c.join(','));
  assert.equal(d.studCells.length, 40, '40 颗顶凸点必须逐颗写出');
  assert.equal(d.studCells.every((c) => c.length === 3), true,
    '三档 ly（0.5 / 1.5 / 2.5）都必须显式写第三位——28324 的 h=3 与真实甲板 ly=2.5 不相等');
  for (const c of ['4,2,0.5', '5,2,0.5', '6,2,0.5', '7,2,0.5', '4,3,0.5', '5,3,0.5', '6,3,0.5', '7,3,0.5']) {
    assert.ok(studCells.includes(c), `28324 座舱槽底凸点 ${c}（ly 0.5）`);
  }
  for (const c of ['4,0,1.5', '5,0,1.5', '6,0,1.5', '7,0,1.5', '4,5,1.5', '5,5,1.5', '6,5,1.5', '7,5,1.5']) {
    assert.ok(studCells.includes(c), `28324 前后唇凸点 ${c}（ly 1.5）`);
  }
  const deckCells = d.studCells.filter((c) => c[2] === 2.5).map((c) => c.join(','));
  assert.equal(deckCells.length, 24, 'ly 2.5 档 24 颗（翼板 8 + 前后唇外段 16）');
  assert.deepEqual(deckCells.slice().sort(), [
    '0,2,2.5', '0,3,2.5', '1,2,2.5', '1,3,2.5',
    '10,2,2.5', '10,3,2.5', '11,2,2.5', '11,3,2.5',
    '2,2,2.5', '2,3,2.5', '3,2,2.5', '3,3,2.5',
    '4,1,2.5', '4,4,2.5', '5,1,2.5', '5,4,2.5',
    '6,1,2.5', '6,4,2.5', '7,1,2.5', '7,4,2.5',
    '8,2,2.5', '8,3,2.5', '9,2,2.5', '9,3,2.5',
  ]);

  // 底孔 24 格两档（8 个 stud4/stud4a 实例按管口高度展开、去重）：
  //   6 个 stud4a 管口 ly 0.5 → 座舱槽内 3×2 交界管 + 前后 3×2 交界管 = 16 格
  //   2 个 stud4  管口 ly 1.5 → 前后桥位各 2×2 = 8 格
  assert.equal(d.antistudSource, 'measured');
  const anti = d.antistudCells.map((c) => c.join(',')).sort();
  assert.deepEqual(anti, [
    '0,2,1.5', '0,3,1.5', '1,2,1.5', '1,3,1.5',
    '10,2,1.5', '10,3,1.5', '11,2,1.5', '11,3,1.5',
    '4,0,0.5', '4,1,0.5', '4,4,0.5', '4,5,0.5',
    '5,0,0.5', '5,1,0.5', '5,4,0.5', '5,5,0.5',
    '6,0,0.5', '6,1,0.5', '6,4,0.5', '6,5,0.5',
    '7,0,0.5', '7,1,0.5', '7,4,0.5', '7,5,0.5',
  ]);
  // 底孔位置必须真的落在这些格上（不是只写数组）
  const recs = conn('28324').receptors.filter((r) => r.kind === 'antistud');
  assert.equal(recs.length, 24, '24 个底孔受体');
  assert.equal(recs.filter((r) => r.ly === 0.5).length, 16, '管口 ly 0.5 的 16 个');
  assert.equal(recs.filter((r) => r.ly === 1.5).length, 8, '管口 ly 1.5 的 8 个');

  assert.equal(d.boxes.length, 9);
  assert.equal(d.boxesSource, 'ldraw-heightmap');
});

test('28324 座舱槽：中段 ly 0.5..2.5 必须是空的，3023 板能真的放进去（核心功能）', () => {
  // 这一条守的是 28324 最核心的功能：中央下沉槽能放内饰件。
  // 曾经的错误是把 lz -1..1 的中段从 ly 0.5 一直填到 2.0（一整个实心脊），
  // 于是 1 片厚的 3023 板按 at.y=0.5 放进槽里会被判穿模 —— 座舱槽就失去意义了。
  // 权威口径（tools/gen-parts-catalog.mjs：heightMapColumns 双向首撞 + decomposeHeightMap）
  // 对 i=4..7 / k=2..3（= 本地 x -2..2, z -1..1）实测 top = 0.5，即槽底就在 0.5 片。
  const d = def('28324');
  const boxes = partBoxes({ id: 'a', part: '28324', color: 1, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 }, d);

  // ① 世界坐标下座舱槽范围 = x 4..8、z 2..4（本地 x -2..2、z -1..1 + 占地尺寸一半 = 4/2 与 2/2）
  //    槽底以上（y > 0.5）不得有任何实体盒。
  const inCockpit = boxes.filter((b) => b.x1 > 4 + 1e-6 && b.x0 < 8 - 1e-6
    && b.z1 > 2 + 1e-6 && b.z0 < 4 - 1e-6 && b.y1 > 0.5 + 1e-6);
  assert.equal(inCockpit.length, 0,
    `座舱槽内部 y>0.5 不得有实体盒，实测 ${inCockpit.length} 个：${JSON.stringify(inCockpit)}`);

  // ② 槽底板必须在：覆盖整个 x 4..8 / z 2..4，且顶面恰为 0.5 片
  const floor = boxes.filter((b) => b.x0 <= 4 + 1e-6 && b.x1 >= 8 - 1e-6
    && b.z0 <= 2 + 1e-6 && b.z1 >= 4 - 1e-6 && b.y0 <= 1e-6 && Math.abs(b.y1 - 0.5) < 1e-6);
  assert.equal(floor.length, 1, '必须有且仅有一个 0..0.5 片的槽底板盒覆盖整段中央下沉槽');

  // ③ 真实装配：3023（1×2 板）按槽底凸点 ly=0.5 扣进去，validate 必须零错误
  const base = { id: 'chassis', part: '28324', color: 15, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const baseConn = partConnectors(base, d);
  const caveStud = baseConn.studs.find((s) => s.ly === 0.5);
  assert.ok(caveStud, '28324 必须有 ly=0.5 的槽底凸点');
  // 槽底凸点在世界 [4.5|5.5, 0.5, 2.5] 一带；3023 的底孔在本地 (0.5,0,0.5)→ 按凸点反解 at
  const plate = {
    id: 'interior', part: '3023', color: 4, rot: 0, up: '+y', snot: 0, step: 2,
    at: [caveStud.pos[0] - 0.5, caveStud.pos[1], caveStud.pos[2] - 0.5],
  };
  assert.equal(plate.at[1], 0.5, '内饰板坐在槽底（0.5 片）上');

  const model = {
    format: 'brickbuild', version: '0.2', meta: { name: 'cockpit' },
    steps: [{ n: 1, title: '底盘' }, { n: 2, title: '内饰' }],
    parts: [base, plate],
  };
  const v = validate(model, cat);
  assert.deepEqual(v.errors.map((e) => `${e.code}: ${e.msg}`), [], '座舱槽放 1×2 内饰板必须零错误');
  assert.equal(v.stats.connectedComponents, 1, '内饰板必须真的扣在槽底凸点上');

  // ④ 反向对照：内饰板与 28324 的实体盒不得相交（这才是「放得进去」的几何证据）
  assert.equal(boxesCollide(boxes, partBoxes(plate, def('3023'))), null,
    '3023 板与 28324 实体盒不得穿模');
  // ⑤ 板上再叠一层（两片高度）也必须放得下 —— 槽深到 2.5 片
  const plate2 = { ...plate, id: 'interior2', at: [plate.at[0], 1.5, plate.at[2]], step: 3 };
  assert.equal(boxesCollide(boxes, partBoxes(plate2, def('3023'))), null,
    '第二层内饰板（y 1.5..2.5）同样不得与座舱槽实体相交');
});

test('18892 轮轴砖：顶凸点两档 / 底孔满格 / 轮销取外端 2.7 格', () => {
  const d = def('18892');
  assert.deepEqual(d.size, [4, 2]);
  assert.equal(d.h, 3);
  assert.deepEqual(d.ldrawOrigin, [0, 3, 0]);
  assert.equal(d.studs, 8);

  // 顶凸点 8 颗：两端 1 格宽全高（ly=3，顶面）＋中央凹槽底 ly=1（槽底凸点，必须写第三位）
  const studCells = d.studCells.map((c) => c.join(',')).sort();
  assert.deepEqual(studCells, ['0,0', '0,1', '1,0,1', '1,1,1', '2,0,1', '2,1,1', '3,0', '3,1']);
  const studs = conn('18892').studs.filter((s) => s.kind === 'top');
  assert.equal(studs.length, 8);
  assert.equal(studs.filter((s) => s.ly === 1).length, 4, '凹槽内 4 颗凸点在 ly=1（槽底），不是顶面 ly=3');

  // 底孔 8 格全 ly=0（stud3 ×2 + stud4a ×1）
  assert.equal(d.antistudSource, 'measured');
  assert.deepEqual(d.antistudCells.map((c) => c.join(',')).sort(),
    ['0,0', '0,1', '1,0', '1,1', '2,0', '2,1', '3,0', '3,1']);

  // 提示词 pins ±2.05 → ±2.7（x 向外端）：
  //   wpin2.dat 实例原点在 x=±42 LDU（=2.1 格），但销本体沿 x 伸出到 ±54 LDU（=2.7 格）。
  //   轮毂中央轴孔套在**销的外端**，取实例原点会让半只轮毂陷进砖体（4 格砖体在 |x|≤2 格）。
  //
  // ly = 0.91（= 2.275 片）**不是纯实测**，与 11208 的轴孔取同一基准：
  //   .dat 实测：wpin2 轴心 Y=5 LDU，18892 底面 Y=24 → (24−5)/8 = 2.375 片 = ly 0.95。
  //   11208 轴孔实测：(18.2−0)/8 = 2.275 片 = ly 0.91。
  //   两件真实轴心差 0.8 LDU（0.100 片），而 partsConnected 的竖直容差是 0.20 片 —— 单看这两个
  //   数字本该过得去；真正把残差推到 0.225 片的是第三项：装配模型里 11208 的 at.y 是按**旧目录**
  //   （axleHoles ly 1.0 = 2.5 片）解出来的，那 0.125 片是陈旧坐标。
  //   在 pin↔axle 这一对上，销只是「插进轴孔的轴」，销轴与轴孔必须同高才物理成立；
  //   取同一基准把残差归零，代价是销轴被记为 2.275 片、比实测低 0.100 片（2 LDU）。
  //   这是两件之间 .dat 建模取整差异的显式归一（pinAxisSource: 'axle-aligned'），不是新造几何。
  assert.deepEqual(d.pins, [[-2.7, 0.91, 0, 'x'], [2.7, 0.91, 0, 'x']]);
  assert.deepEqual(d.wheelPins, [[-2.7, 0.91, 0, 'x'], [2.7, 0.91, 0, 'x']]);
  assert.equal(d.pinAxisSource, 'axle-aligned', '销轴 ly 与 11208 轴孔同基准，必须如实标注');
  assert.equal(d.pins[0][1] * 2.5, def('11208').axleHoles[0][1] * 2.5,
    '销轴与轴孔必须同片高（0.91 格 ×2.5 = 2.275 片）');

  // pins 的 ly 单位是**格**。partConnectors 换算成世界坐标：
  //   partCenter(18892, at=[0,0,0]) = [2,0,1]，本地 (±2.7, 0.91, 0) → 世界 (±2.7+2, 0.91/0.4, 1)。
  // 「销在 ±2.7」= 相对零件中心（2 格）向外 2.7 格，即零件体外 0.7 格（销必须露出来才能套轮毂）。
  const pins = conn('18892').studs.filter((s) => s.kind === 'pin');
  assert.equal(pins.length, 2);
  assert.deepEqual(pins.map((p) => [p.pos[0], p.pos[1], p.pos[2]]).sort((a, b) => a[0] - b[0]),
    [[-0.7, 2.275, 1], [4.7, 2.275, 1]]);

  // 3 盒：两端全高砖体 + 中央凹槽只到 ly=1
  assert.deepEqual(d.boxes, [[-2, 2, 0, 1, -1, 1], [-2, -1, 1, 3, -1, 1], [1, 2, 1, 3, -1, 1]]);
});

test('50745 轮拱：拱壳在 lz 1.0..1.4 外挑（不在车体内部），并按实测台阶分解', () => {
  const d = def('50745');
  assert.deepEqual(d.size, [4, 2]);
  assert.equal(d.h, 6);
  assert.deepEqual(d.ldrawOrigin, [0, 5, 0]);
  assert.equal(d.studs, 4);
  assert.deepEqual(d.studCells.map((c) => c.join(',')).sort(), ['1,0,5', '1,1,5', '2,0,5', '2,1,5']);

  // 底孔只有后排 2 格、管口 ly=2（stud3.dat 装在 INVERTNEXT 内腔顶壁、管口离底面 2 片）
  assert.equal(d.antistudSource, 'measured');
  assert.deepEqual(d.antistudCells, [[1, 0, 2], [2, 0, 2]]);
  // 底孔受体落在后排 2 格（cells k=0）：localToWorld → x = at+1.5 / at+2.5，z = at+0.5（k=0 那排）
  const anti = conn('50745').receptors.filter((r) => r.kind === 'antistud');
  assert.equal(anti.length, 2);
  assert.deepEqual(anti.map((r) => [r.pos[0], r.pos[1], r.pos[2]]), [[1.5, 2, 0.5], [2.5, 2, 0.5]]);

  // 关键修复：拱壳是 lz 1.0..1.4 的外挑带，不是 lz 0.5..1 的车体内部。
  // 旧目录把拱唇写成 z[0.5,1]、拱脚写成 z[-1,1]，等于把真实外挑漏成空腔、又侵入车身格位。
  // 注意 partBoxes 返回的是**世界**盒 {x0,x1,y0,y1,z0,z1}：本地 lz 1.0..1.4 + size[1]/2 = +1 偏移 →
  // world z0 = 2.0..2.4。
  const arch = d.boxes.filter((b) => b[4] >= 1.0 - 1e-9);
  assert.equal(arch.length, 15, `拱壳带 lz 1.0..1.4 共 15 个竖直台阶盒，实测 ${arch.length}`);
  assert.equal(arch.every((b) => Math.abs(b[4] - 1.0) < 1e-9 && Math.abs(b[5] - 1.4) < 1e-9), true,
    '拱壳所有盒都必须落在这条外挑带内（lz 1.0..1.4）');
  // 拱壳在 ly 0..6 都有材料：既不是「只有 ly 4..6 的拱唇」，也不是竖直薄墙。
  assert.equal(arch.some((b) => b[2] === 0 && b[3] > 3), true, '拱脚要落到 ly=0（外沿最低点是拱脚）');
  assert.equal(arch.some((b) => b[3] === 6), true, '拱顶要顶到 ly=6');

  // 世界盒：19 个盒。其中 15 个拱壳盒在 world z 2.0..2.4（本地 lz 1.0..1.4 + size[1]/2 = +1），
  // 另 2 个是拱脚-砖体接角补盒（本地 lz 0..1 → world z 1..2），后排砖体 2 盒在 world z 0..1。
  const worldBoxes = partBoxes({ id: 'a', part: '50745', color: 1, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 }, d);
  assert.equal(worldBoxes.length, 19);
  const shellWorld = worldBoxes.filter((b) => Math.abs(b.z0 - 2.0) < 1e-6 && Math.abs(b.z1 - 2.4) < 1e-6);
  assert.equal(shellWorld.length, 15, '15 个整宽台阶盒落在 world z 2.0..2.4');
  const fillets = worldBoxes.filter((b) => Math.abs(b.z0 - 1.0) < 1e-6 && Math.abs(b.z1 - 2.0) < 1e-6);
  assert.equal(fillets.length, 3, '接角区（world z 1..2）：1 个顶板 + 2 个拱脚-砖体补角盒');
  // 合并「拱壳 + 接角」后整体 x/y 范围就是拱的跨度
  const archWorld = worldBoxes.filter((b) => b.z0 >= 1.0 - 1e-6);
  assert.deepEqual([Math.min(...archWorld.map((b) => b.x0)), Math.max(...archWorld.map((b) => b.x1))], [0, 4]);
  assert.deepEqual([Math.min(...archWorld.map((b) => b.y0)), Math.max(...archWorld.map((b) => b.y1))], [0, 6]);

  // 后排砖体：lz -1..0 的实心砖体 ly 2..5（顶凸点 ly=5、底管口 ly=2，内腔 box5 挖空后仍保留四面壁）
  // + 拱腔顶板 ly 4.5..5 覆盖到 lz 0..1（把砖体与拱壳连起来）
  assert.deepEqual(d.boxes.slice(0, 2), [[-1, 1, 2, 5, -1, 0], [-1, 1, 4.5, 5, 0, 1]]);
});

test('11208 轮毂：原点/轮心 2.28 片，轴孔 ly 0.91 格', () => {
  const d = def('11208');
  assert.deepEqual(d.size, [2, 1]);
  assert.equal(d.h, 5);
  // 提示词 [0,2.5,0] / cy 2.5 / axleHoles [[0,1,0,"z"]] → 实测 [0,2.28,0] / 2.28 / [[0,0.91,0,"z"]]
  //   理由：11208.dat 包围盒 Y -18.2..18.2 LDU，.dat 原点在轮盘**几何中心**，
  //   底面到原点 = 18.2 LDU = 2.275 片（round 2 位 = 2.28）。提示词用的是 h/2 = 2.5。
  //   axleHoles 的 ly 单位是格：2.28 片 × 0.4 = 0.912 → 0.91。
  assert.deepEqual(d.ldrawOrigin, [0, 2.28, 0]);
  assert.deepEqual(d.wheel, { role: 'rim', axis: 'z', outer: 0.91, bore: 0.2, cy: 2.28 });
  assert.deepEqual(d.axleHoles, [[0, 0.91, 0, 'z']]);
  assert.equal(d.offGrid, true);
  assert.deepEqual(d.antistudCells, []);
  assert.equal(d.antistudSource, 'measured');

  // 轮心必须落在真实轴心：轮毂的 rim 连接点 y 相对零件底面 = cy
  const rim = conn('11208').studs.find((s) => s.kind === 'rim');
  assert.equal(rim.pos[1], 2.28, '轮心 y = at + 2.28（片）');
  assert.equal(rim.outer, 0.91);
  assert.equal(rim.bore, 0.2);
  // 轴孔受体与轮心同高（0.91 格 = 2.275 片）
  const axle = conn('11208').receptors.find((r) => r.kind === 'axle');
  assert.equal(axle.pos[1], 2.275);
  assert.equal(axle.axis, 'z');
});

test('11209 轮胎：原点/轮心 3.28 片', () => {
  const d = def('11209');
  assert.deepEqual(d.size, [3, 1]);
  assert.equal(d.h, 7);
  // 提示词 [0,3.5,0] / cy 3.5 → 实测 [0,3.28,0] / 3.28：
  //   11209.dat 包围盒 Y -26.25..26.25 LDU → 底面到原点 3.281 片。提示词用的是 h/2 = 3.5。
  assert.deepEqual(d.ldrawOrigin, [0, 3.28, 0]);
  assert.deepEqual(d.wheel, { role: 'tyre', axis: 'z', outer: 1.32, bore: 0.86, cy: 3.28 });
  assert.deepEqual(d.antistudCells, []);
  assert.equal(d.offGrid, true);

  const tyre = conn('11209').receptors.find((r) => r.kind === 'tyre');
  assert.equal(tyre.pos[1], 3.28);
  assert.equal(tyre.bore, 0.86);
});

// ───────────────────────────── 2. 真实装配链 ─────────────────────────────

/** 底盘 28324 + 轮轴砖 18892 + 轮拱 50745 + 轮毂 11208 + 轮胎 11209 的真实装配。
 *
 *  **轮毂/轮胎的位置必须由 snapPart 求解**，不能手挑 at —— 真实模型（examples/60239.brick.json）
 *  就是用 snap 定位的。手挑 at 会绕过 pin↔axle 的竖直基准问题：
 *  P16-A 首版 18892.pins 写 ly 0.95、11208.axleHoles 写 ly 0.91 时，手工 at 照样配对成功，
 *  但 snapPart 解出的位置会让两件相差 0.225 片 > 0.20 容差，60239 立刻报 4 条 mount-disconnected。
 *
 *  前三个零件的 at 是显式整数/半整数层级（底盘 → 轮轴砖 → 轮拱），车轮两件走 snapPart。
 */
function buildChassis() {
  const chassis = { id: 'chassis', part: '28324', color: 15, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const axlebrick = { id: 'axlebrick', part: '18892', color: 0, at: [8, 2.5, 2], rot: 0, up: '+y', snot: 0, step: 2 };
  const mudguard = { id: 'mudguard', part: '50745', color: 15, at: [8, 1.5, 3], rot: 0, up: '+y', snot: 0, step: 3 };

  // 轮毂：snap 到 18892 的第 2 根轮销（index 9 = +x 侧外端）。rot 90 让中央轴孔沿世界 x。
  const pins = partConnectors(axlebrick, def('18892')).studs.filter((s) => s.kind === 'pin');
  assert.equal(pins.length, 2, '18892 必须有 2 根轮销');
  const snapStud = pins[1].index;
  const rim = snapPart(
    axlebrick, def('18892'), snapStud,
    { id: 'rim', part: '11208', color: 71, rot: 90, up: '+y', snot: 0, step: 4 },
    def('11208'), 0,
  );

  // 轮胎：snap 到轮毂的 rim 凸缘（不是手算轮心）
  const tyre = snapPart(
    rim, def('11208'), 0,
    { id: 'tyre', part: '11209', color: 0, rot: 90, up: '+y', snot: 0, step: 4 },
    def('11209'), 0,
  );

  return {
    format: 'brickbuild',
    version: '0.2',
    meta: { name: 'p16a-chassis-wheels' },
    steps: [{ n: 1, title: '底盘' }, { n: 2, title: '轮轴砖' }, { n: 3, title: '轮拱' }, { n: 4, title: '车轮' }],
    parts: [chassis, axlebrick, mudguard, rim, tyre],
  };
}

test('装配链：28324 + 18892 + 50745 + 11208 + 11209 零错误、单一刚体', () => {
  const model = buildChassis();
  const v = validate(model, cat);
  const errs = v.errors.map((e) => `${e.code}: ${e.msg}`);
  assert.deepEqual(errs, [], '整条装配链必须零 errors');
  assert.equal(v.stats.connectedComponents, 1, '五个零件必须构成单一连通刚体');
});

test('装配链：相邻件确实靠凸点/底孔扣合（partsConnected 双向确认）', () => {
  const model = buildChassis();
  const byId = new Map(model.parts.map((p) => [p.id, p]));
  const connected = (a, b) => partsConnected(byId.get(a), def(byId.get(a).part), byId.get(b), def(byId.get(b).part));

  assert.equal(connected('chassis', 'axlebrick'), true, '28324 凸点 ly 2.5 ↔ 18892 底孔 ly 0');
  assert.equal(connected('axlebrick', 'mudguard'), true, '18892 凹槽凸点 ly 1 ↔ 50745 底管口 ly 2');
  assert.equal(connected('axlebrick', 'rim'), true, '18892 轮销（x 轴，外端 2.7 格）↔ 11208 中央轴孔');
  assert.equal(connected('rim', 'tyre'), true, '11208 轮辋 ↔ 11209 胎孔（同轴同心 + 轴向搭接）');
});

test('snapPart 路径：11208 扣到 18892 轮销上必须零残差扣合（60239 的真实求解方式）', () => {
  // 这一条钉的是 P16-A 首版漏掉的路径：60239 用 snapPart 解轮毂位置，而不是手写 at。
  // 若 pins 与 axleHoles 的 ly 基准不一致，snapPart 解出的位置会让两件相差 > 0.20 片（容差），
  // 于是真实模型立刻报 mount-disconnected。手工 at 测试**测不出**这个问题。
  const axlebrick = { id: 'ab', part: '18892', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const abConn = partConnectors(axlebrick, def('18892'));
  const pins = abConn.studs.filter((s) => s.kind === 'pin');
  assert.equal(pins.length, 2);

  for (const pin of pins) {
    // 轮销轴向是 ±x，轮毂必须 rot 90 把中央轴孔从本地 z 转到世界 x，snap 才成立。
    // （up 保持 +y —— 轮毂是「躺在销上」，不是被销穿过；改 up 会让轴孔朝天。）
    const rim = snapPart(
      axlebrick, def('18892'), pin.index,
      { id: 'rim', part: '11208', color: 71, rot: 90, up: '+y', snot: 0, step: 1 },
      def('11208'), 0,
    );
    // ① partsConnected 必须成立（snapPart 自己也会复核，失败会抛错）
    assert.equal(partsConnected(axlebrick, def('18892'), rim, def('11208')), true,
      `销 #${pin.index} 与轮毂轴孔 snap 后必须扣合`);

    // ② 残差必须逐轴归零，而不只是「刚好在容差内」——
    //    只有这样 0.20 片的竖直容差才留给真实的建模噪声，而不是被基准差吃掉。
    const axle = partConnectors(rim, def('11208')).receptors.find((r) => r.kind === 'axle');
    for (const [i, axis] of [[0, 'x'], [1, 'y'], [2, 'z']].map((v, k) => [v[0], v[1]])) {
      const d = Math.abs(pin.pos[i] - axle.pos[i]);
      assert.ok(d < 1e-9, `销 #${pin.index} 与轴孔的 ${axis} 残差必须为 0（实测 ${d}）`);
    }
    // 销与轴孔同轴：两侧 axis 都是 'x'
    assert.equal(axle.axis, 'x', 'rot 90 时轮毂轴孔应沿世界 x，与轮销同轴');
    assert.equal(pin.axis, 'x');
  }

  // ③ 反向确认：把销轴按 .dat 原始实测值 0.95 写回，残差会变成 0.100 片
  //    （仍在 0.20 容差内，但已经把容差用掉一半；再叠加陈旧 at 就会超）。
  //    这里只断言「基准差确实存在且是 0.100 片」，避免以后有人误以为 0.91 是实测值。
  const rawPinPlates = (24 - 5) / 8;              // wpin2 轴心 Y=5，砖底 Y=24
  const axlePlates = def('11208').axleHoles[0][1] * 2.5;
  assert.ok(Math.abs((def('18892').pins[0][1] * 2.5) - axlePlates) < 1e-9,
    '交付值必须是「与轴孔同基准」的 2.275 片');
  assert.ok(Math.abs(rawPinPlates - axlePlates - 0.1) < 1e-9,
    '.dat 原始销轴 2.375 片与轴孔 2.275 片相差 0.100 片 —— 这个归一化偏差必须如实记录');
  assert.equal(def('18892').pinAxisSource, 'axle-aligned');
});

// ───────────────────────────── 3. 空间关系双向断言 ─────────────────────────────

test('空间关系：轮毂/轮胎整体落在 50745 拱腔里，与拱壳实体盒全部不相交', () => {
  // 用「轮轴沿 +z、车轮正对拱腔」的位姿来验拱腔：50745 的拱是环 y-z 平面弯的，
  // 车轮必须顺着拱的轴（本地 ±z）穿进去，才谈得上「在拱腔里」。
  // 这里的车轮位置独立取自 buildChassis 的 18892 轮销（沿 x 的位姿见下一个 test），
  // 本条只验「50745 的拱腔确实容得下一只完整车轮且不与拱壳实体相交」。
  const archPart = { id: 'arch', part: '50745', color: 1, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const archBoxes = partBoxes(archPart, def('50745'));
  // 拱壳实体 = 本地 lz 1.0..1.4 那条外挑带。partBoxes 返回**世界**盒，
  // partCenter 加 size[1]/2 = 1 → world z0 = 2.0、z1 = 2.4。
  const shellBoxes = archBoxes.filter((b) => Math.abs(b.z0 - 2.0) < 1e-6 && Math.abs(b.z1 - 2.4) < 1e-6);
  assert.equal(shellBoxes.length, 15, '拱壳由 15 个整宽竖直台阶盒构成');
  assert.deepEqual([Math.min(...shellBoxes.map((b) => b.x0)), Math.max(...shellBoxes.map((b) => b.x1))], [0, 4]);
  assert.deepEqual([Math.min(...shellBoxes.map((b) => b.y0)), Math.max(...shellBoxes.map((b) => b.y1))], [0, 6]);

  // 车轮（rot 0：轴沿本地 +z）轮心放在拱腔里：world x = 2（拱的 4 格跨度中心）、ly = 2.0、
  // world z = 1.0 —— 轮胎半厚 0.625 格，z 到 1.625 < 拱壳起点 2.0，正好整只落在拱腔内侧。
  const cyRim = def('11208').wheel.cy, cyTyre = def('11209').wheel.cy;
  const rim = { id: 'rim', part: '11208', color: 71, at: [2 - 1, 2.0 - cyRim, 1.0 - 0.5], rot: 0, up: '+y', snot: 0, step: 1 };
  const tyre = { id: 'tyre', part: '11209', color: 0, at: [2 - 1.5, 2.0 - cyTyre, 1.0 - 0.5], rot: 0, up: '+y', snot: 0, step: 1 };
  for (const p of [rim, tyre]) {
    const boxes = partBoxes(p, def(p.part));
    assert.equal(boxes.length > 0, true, `${p.id} 必须有碰撞盒`);
    const hit = boxesCollide(boxes, shellBoxes);
    assert.equal(hit, null, `${p.id} 不得与 50745 拱壳穿模，命中点 ${JSON.stringify(hit)}`);
    // 轮心必须真的在拱腔里：x 在拱的 4 格跨度内、高度低于拱顶内沿
    const centre = partConnectors(p, def(p.part)).studs.concat(partConnectors(p, def(p.part)).receptors)
      .find((c) => c.kind === 'rim' || c.kind === 'tyre');
    assert.ok(centre, `${p.id} 必须有轮心连接点`);
    assert.ok(centre.pos[0] > 0 && centre.pos[0] < 4, `${p.id} 轮心 x 落在 50745 的 4 格跨度内`);
    assert.ok(centre.pos[1] < archPart.at[1] + 4.85, `${p.id} 轮心必须低于拱顶内沿（ly 4.85）`);
    assert.ok(centre.pos[2] < archPart.at[2] + 2.0, `${p.id} 轮心必须在拱壳内侧（world z < 2.0）`);
  }
  // 反向：两个轮件彼此贴在一起（轮毂嵌在胎孔里），不是隔空
  const rimBoxes = partBoxes(rim, def('11208'));
  const tyreBoxes = partBoxes(tyre, def('11209'));
  assert.notEqual(boxesCollide(rimBoxes, tyreBoxes), null, '轮毂盒与轮胎盒必须实体相交（轮毂嵌在胎孔里）');
});

test('空间关系：50745 底孔与下方凸点确实扣合，而拱脚 ly=0 处不构成扣合', () => {
  const model = buildChassis();
  const byId = new Map(model.parts.map((p) => [p.id, p]));
  const mud = byId.get('mudguard');
  const brick = byId.get('axlebrick');
  const mudConn = partConnectors(mud, def('50745'));
  const brickConn = partConnectors(brick, def('18892'));

  // 正向：后排 2 格底孔（管口 ly=2）在 y=3.5 与 18892 凹槽底 ly=1 的凸点（y=3.5）重合
  const anti = mudConn.receptors.filter((r) => r.kind === 'antistud');
  const studs = brickConn.studs.filter((s) => s.kind === 'top');
  const mates = anti.filter((r) => studs.some((s) =>
    Math.abs(r.pos[0] - s.pos[0]) <= 0.08 && Math.abs(r.pos[1] - s.pos[1]) <= 0.2 && Math.abs(r.pos[2] - s.pos[2]) <= 0.08));
  assert.equal(mates.length, 2, '50745 的 2 个底孔必须各扣上一颗 18892 的凸点');
  assert.deepEqual(mates.map((r) => r.pos[1]), [3.5, 3.5], '管口 ly=2 + at 1.5 = 3.5 片');

  // 反向：把轮拱平移到拱脚落在平面上（ly=0 没有底孔）→ 不构成扣合
  const flat = { id: 'flat', part: '50745', color: 1, at: [0, 1, 0], rot: 0, up: '+y', snot: 0 };
  const plate = { id: 'plate', part: '3023b', color: 1, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
  assert.equal(partsConnected(plate, def('3023b'), flat, def('50745')), false,
    '拱脚 ly=0 压在板上不构成扣合（底管口在 ly=2，够不到 y=0 的凸点）');
});

test('空间关系：28324 与 18892 只靠凸点接触，盒不互相穿透', () => {
  const model = buildChassis();
  const byId = new Map(model.parts.map((p) => [p.id, p]));
  const chassis = byId.get('chassis');
  const brick = byId.get('axlebrick');
  const cb = partBoxes(chassis, def('28324'));
  const bb = partBoxes(brick, def('18892'));
  assert.equal(boxesCollide(cb, bb), null, '28324 与 18892 的实体盒不得穿透');

  // 但 18892 的底孔确实落在 28324 ly 2.5 的凸点上
  const cStuds = partConnectors(chassis, def('28324')).studs.filter((s) => s.kind === 'top');
  const bAnti = partConnectors(brick, def('18892')).receptors.filter((r) => r.kind === 'antistud');
  const pairs = bAnti.filter((r) => cStuds.some((s) =>
    Math.abs(r.pos[0] - s.pos[0]) <= 0.08 && Math.abs(r.pos[1] - s.pos[1]) <= 0.2 && Math.abs(r.pos[2] - s.pos[2]) <= 0.08));
  assert.equal(pairs.length, 8, '18892 的 8 格底孔全部落在 28324 的 ly 2.5 凸点上');
  assert.equal(pairs.every((r) => r.pos[1] === 2.5), true);
});

// ───────────────────────────── 4. 与既有目录的差异说明（防回归） ─────────────────────────────

test('这 5 件的 patch 都是完整条目，Wave 2 可直接 { ...existing, ...patch } 合并', () => {
  for (const id of ['28324', '18892', '50745', '11208', '11209']) {
    const e = patch[id];
    for (const f of ['name', 'zh', 'kind', 'category']) assert.equal(typeof e[f], 'string', `${id}.${f} 必须是字符串`);
    assert.equal(Array.isArray(e.size) && e.size.length === 2, true, `${id}.size`);
    assert.equal(Number.isInteger(e.h), true, `${id}.h`);
    assert.equal(Array.isArray(e.ldrawOrigin) && e.ldrawOrigin.length === 3, true, `${id}.ldrawOrigin`);
    assert.equal(e.checked, true, `${id} 必须标 checked（人手核对过的实测条目）`);
  }
});

test('ldrawOrigin[1] 不是 h：这 5 件里 3 件必须明确区分（11208/11209/28324）', () => {
  // 这是本轮最容易被误用的一处：本地坐标原点在**零件底面**，ldrawOrigin[1] 是底面到 .dat 原点的片数。
  // 圆盘/人仔件的 .dat 原点在几何中心 → 必然是半片/三分之一片小数。
  assert.notEqual(def('11208').ldrawOrigin[1], def('11208').h);
  assert.equal(def('11208').ldrawOrigin[1], 2.28);
  assert.notEqual(def('11209').ldrawOrigin[1], def('11209').h);
  assert.equal(def('11209').ldrawOrigin[1], 3.28);
  assert.notEqual(def('28324').ldrawOrigin[1], def('28324').h);
  assert.equal(def('28324').ldrawOrigin[1], 2.5);
  // 与 h 相等的两件
  assert.equal(def('18892').ldrawOrigin[1], 3);
  assert.equal(def('50745').ldrawOrigin[1], 5);

  // 换算自检：轮毂 .dat 原点高度 ×8 必须落回 LDraw 的 18.2 LDU
  assert.ok(Math.abs(def('11208').ldrawOrigin[1] * 8 - 18.2) < 0.1);
  assert.ok(Math.abs(def('11209').ldrawOrigin[1] * 8 - 26.25) < 0.1);
  // 片↔格换算自检：2.28 片 = 0.912 格 → axleHoles 的 0.91
  assert.ok(Math.abs(def('11208').ldrawOrigin[1] * PLATE - def('11208').axleHoles[0][1]) < 0.01);
});
