// P16-B：60239 车体凹槽斜砖 (22889) 与 SNOT 转换件 (87609 / 52107) + 座舱护板 (15207)
// 目录补丁的独立测试。
//
// 口径：
//   · 所有数值来自官方 LDraw `.dat` 一手几何实测（2026-11 P16-B），不抄提示词原文；
//   · patch 在内存里合并到 mergeCatalogParts(parts-ldraw, parts.json) 之上，不依赖落盘后的
//     catalog/parts.json（落盘合并由 Wave 2 的 P17-A 统一做）；
//   · 单位铁律：studCells/antistudCells/boxes 的 ly = 片；sideStuds 的 ly = 格；
//     ldrawOrigin[1] = 片（底面到 .dat 原点），ldrawOrigin[2] = 格。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  mergeCatalogParts,
  partConnectors,
  partBoxes,
  partsConnected,
  snapPart,
  validate,
  PLATE,
} from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const ext = readJson('catalog/parts-ldraw.json').parts;
const curated = readJson('catalog/parts.json').parts;
const colors = readJson('catalog/colors.json').colors;
const patch = readJson('catalog/patches/p16b-body-snot.json');

/** 在内存里把 patch 合并到两套目录的合并结果上。 */
function buildCatalog() {
  const parts = mergeCatalogParts(ext, curated);
  for (const [id, entry] of Object.entries(patch)) parts[id] = { ...(parts[id] || {}), ...entry };
  return { parts, colors };
}
const cat = buildCatalog();

const def = (id) => cat.parts[id];
const place = (part, at = [0, 0, 0], extra = {}) => ({ id: 'p', part, at, step: 1, ...extra });

// ---------------------------------------------------------------- 1. 逐字段实测一致
test('1a. patch 覆盖 4 件且都是完整条目（含 name/zh/kind/category/size/h/ldrawOrigin）', () => {
  assert.deepEqual(Object.keys(patch).sort(), ['15207', '22889', '52107', '87609']);
  for (const [id, e] of Object.entries(patch)) {
    for (const f of ['name', 'zh', 'kind', 'category', 'size', 'h', 'ldrawOrigin']) {
      assert.ok(e[f] !== undefined, `${id} 的 patch 条目缺字段 ${f}`);
    }
    assert.equal(typeof e.name, 'string');
    assert.ok(Array.isArray(e.size) && e.size.length === 2, `${id}.size 必须是 [sx, sz]`);
    assert.ok(Number.isInteger(e.h) && e.h > 0, `${id}.h 必须是正整数片数`);
    assert.ok(Array.isArray(e.ldrawOrigin) && e.ldrawOrigin.length === 3, `${id}.ldrawOrigin 必须是 3 元数组`);
  }
});

test('1b. 22889 = 双倒斜砖 6×2：size/h/ldrawOrigin/12 颗顶凸点两档 ly + 8 格底管', () => {
  const d = def('22889');
  assert.equal(d.kind, 'islope');
  assert.equal(d.category, 'slope');
  assert.deepEqual(d.size, [2, 6]);
  assert.equal(d.h, 3);
  assert.deepEqual(d.ldrawOrigin, [0, 3, 0], '22889.dat 原点在顶面：零件底面 Y=24 LDU = 3 片');
  assert.equal(d.studs, 12);

  // 12 颗顶凸点：k=0 与 k=5 两端各 4 颗在 ly=3（端头小平面），
  // k=1..4 中段 8 颗（stug-2x2 组）只有 ly=1（中央下沉区）。
  assert.deepEqual(
    [...d.studCells].sort((a, b) => a[0] - b[0] || a[1] - b[1]),
    [
      [0, 0, 3], [0, 1, 1], [0, 2, 1], [0, 3, 1], [0, 4, 1], [0, 5, 3],
      [1, 0, 3], [1, 1, 1], [1, 2, 1], [1, 3, 1], [1, 4, 1], [1, 5, 3],
    ].sort((a, b) => a[0] - b[0] || a[1] - b[1]),
  );

  // 底孔：22889.dat L13/L16/L19 三个 stud4f2w.dat（Stud Tube Open with 2 Fillets Wide Opposite，
  // 源码 = 4-4cyli + 3-8cylo 圆管 Y 0..-4）。这是真底管，**不是**「无底腔」。
  // 3 个管心：X=0（lx=0，占 2 格的格边界）、Z=20/0/-20（lz=-1/0/1）。
  //   · 世界盒 X ±8.0004 LDU = ±0.4 格 → lx 恰在格边界 → 按生成器「半格位簇图元向两侧各展一格」
  //     规则（与 2×2 标准砖的 1 个 stud4 覆盖 4 格同一规则）展开为 i=0 与 i=1 两格；
  //   · 世界盒 Y 20..24 → 管口 max(实例原点 20, 盒 max 24) = 24 → mouthLy = (24-24)/8 = 0；
  //   · 三管沿 k 各占 2 格且相邻重叠：Z=20→k{1,2}、Z=0→k{2,3}、Z=-20→k{3,4}，并集 k=1..4。
  assert.deepEqual(d.antistudCells, [
    [0, 1, 0], [1, 1, 0],
    [0, 2, 0], [1, 2, 0],
    [0, 3, 0], [1, 3, 0],
    [0, 4, 0], [1, 4, 0],
  ]);
  assert.equal(d.antistudSource, 'measured');

  // studCells 与 antistudCells 必须落在同一批格子上（底管 ly=0、顶凸点 ly=1，中间仅 1 片厚），
  // 这是「中央下沉区只有 1 片厚」这条判据的自洽性检查。
  const antiCells = d.antistudCells.map(([i, k]) => `${i},${k}`).sort();
  const studsLy1 = d.studCells.filter(([, , ly]) => ly === 1).map(([i, k]) => `${i},${k}`).sort();
  assert.deepEqual(antiCells, studsLy1, '底孔格位与 ly=1 顶凸点格位必须完全一致（同一批 1 片厚的格）');
  // 端头 ly=3 的 4 颗格子上没有底管（Z=±30 处 .dat 只有 box3u8p 实心体）
  for (const [i, k] of [[0, 0], [1, 0], [0, 5], [1, 5]]) {
    assert.equal(antiCells.includes(`${i},${k}`), false, `端头格 (${i},${k}) 不应有底管`);
  }

  const conn = partConnectors(place('22889'), d);
  assert.equal(conn.studs.filter((s) => s.kind === 'top').length, 12);
  assert.equal(conn.studs.filter((s) => s.kind === 'side').length, 0);
  const anti = conn.receptors.filter((r) => r.kind === 'antistud');
  assert.equal(anti.length, 8, '22889 底面 8 个底管受体（k=1..4 × i=0..1）');
  assert.deepEqual(anti.map((r) => r.ly), [0, 0, 0, 0, 0, 0, 0, 0], '底管管口全在 ly=0');
  // localCells 的枚举顺序是 i 外层、k 内层，所以 pos 按 (i, k) 排
  assert.deepEqual(anti.map((r) => [r.i, r.k, ...r.pos]).sort((a, b) => a[0] - b[0] || a[1] - b[1]), [
    [0, 1, 0.5, 0, 1.5], [0, 2, 0.5, 0, 2.5], [0, 3, 0.5, 0, 3.5], [0, 4, 0.5, 0, 4.5],
    [1, 1, 1.5, 0, 1.5], [1, 2, 1.5, 0, 2.5], [1, 3, 1.5, 0, 3.5], [1, 4, 1.5, 0, 4.5],
  ]);
  // 端头 4 颗在 ly=3，中段 8 颗在 ly=1
  assert.deepEqual(conn.studs.filter((s) => s.ly === 3).map((s) => s.pos).sort(), [
    [0.5, 3, 0.5], [0.5, 3, 5.5], [1.5, 3, 0.5], [1.5, 3, 5.5],
  ].sort());
  assert.deepEqual(conn.studs.filter((s) => s.ly === 1).map((s) => s.pos).sort(), [
    [0.5, 1, 1.5], [0.5, 1, 2.5], [0.5, 1, 3.5], [0.5, 1, 4.5],
    [1.5, 1, 1.5], [1.5, 1, 2.5], [1.5, 1, 3.5], [1.5, 1, 4.5],
  ].sort());
});

test('1c. 22889 boxes：中央 2×4 全宽底台 + 两端 45° 倒斜端块（ly 0..3，lz ±2..±3）', () => {
  const d = def('22889');
  assert.deepEqual(d.boxes, [
    [-1, 1, 0, 1, -3, 3],
    [-1, 1, 1, 3, -3, -2],
    [-1, 1, 1, 3, 2, 3],
  ]);
  // 世界盒：占地在 x0..2 / z0..6，所以三个盒拼出「中间 2×4 只有 1 片高的底盘 + 两端 1×2 全高端块」
  assert.deepEqual(partBoxes(place('22889'), d), [
    { x0: 0, x1: 2, y0: 0, y1: 1, z0: 0, z1: 6 },
    { x0: 0, x1: 2, y0: 1, y1: 3, z0: 0, z1: 1 },
    { x0: 0, x1: 2, y0: 1, y1: 3, z0: 5, z1: 6 },
  ].map((b) => ({ ...b, x0: 0, x1: 2 })).map((b) => (b)), 'boxes 必须按 y 为片、x/z 为格解释');
  // 中央下沉区 ly 1..3 必须留空（提示词写的 z ∈ [-2,2] 只覆盖 4 格，实测中央真空中段从
  // lz -2 到 +2 —— 但端块起点在 lz ±2，所以中央空腔精确是 lz -2..2；两个端块从 ±2 开始）
  const boxes = partBoxes(place('22889'), d);
  assert.equal(boxes.length, 3);
  const solidAt = (x, y, z) => boxes.some((b) => x >= b.x0 - 1e-9 && x <= b.x1 + 1e-9
    && y >= b.y0 - 1e-9 && y <= b.y1 + 1e-9 && z >= b.z0 - 1e-9 && z <= b.z1 + 1e-9);
  assert.equal(solidAt(1, 0.5, 3), true, '中央底盘 ly 0..1 必须实心');
  assert.equal(solidAt(1, 2.0, 3), false, '中央 lz 0（世界 z=3）上方 ly 1..3 必须镂空（open centre）');
  assert.equal(solidAt(1, 2.0, 0.5), true, 'z 端块（lz -2..-3）ly 1..3 必须实心');
  assert.equal(solidAt(1, 2.0, 5.5), true, '另一侧 z 端块 ly 1..3 必须实心');
});

test('1c-2. 22889 底管能被真实父件 28324 的凸点扣上（engine-v2 `28324>22889` 那一对）', () => {
  // 这条对应 test/engine-v2.test.mjs `not ok 22`：22889 曾写成 antistudCells: []，
  // 于是 snapPart 报「该零件共 0 个底孔」，60239 的底盘→斜坡装配整对扣不上。
  // 用与 engine-v2 完全相同的枚举口径（父件 4 个 rot × 全部凸点 × 子件 rot/up）验证。
  assert.ok(def('28324'), '28324 必须在目录里');
  assert.ok(def('22889').antistudCells.length > 0, '22889 必须至少有一个底孔，否则这一对永远扣不上');

  const b = createBuilder({ catalog: cat, meta: { name: 'P16-B 28324>22889' } });
  // 与 engine-v2 相同的枚举口径：父件 4 个 rot × 全部凸点 × 子件 4 rot × 6 up，
  // 第一个能通过 b.assert() 的位姿即为可行装配。
  let placed = null;
  outer: for (const prot of [0, 90, 180, 270]) {
    const bb = createBuilder({ catalog: cat, meta: { name: 'P16-B 28324>22889' } });
    const base = bb.tryAdd('28324', 15, { at: [20, 20, 20], rot: prot, step: 1 });
    if (!base.ok) continue;
    const conn28324 = partConnectors(base.part, def('28324'));
    for (let si = 0; si < conn28324.studs.length; si++) {
      for (const crot of [0, 90, 180, 270]) {
        for (const cup of ['+y', '-y', '+z', '-z', '+x', '-x']) {
          const child = bb.tryAdd('22889', 15, { on: base.part.id, stud: si, receptor: 0, rot: crot, up: cup, step: 2 });
          if (!child.ok) continue;
          try { bb.assert(); } catch { continue; }
          placed = { builder: bb, base: base.part, child: child.part };
          break outer;
        }
      }
    }
  }
  assert.ok(placed, '28324 的凸点必须能扣进 22889 的底管（枚举全部 rot/up 后仍无解）');
  assert.equal(partsConnected(placed.base, def('28324'), placed.child, def('22889')), true,
    'partsConnected(28324, 22889) 必须为 true');
  const res = validate(placed.builder.model(), cat, { seamAudit: true, motionAudit: true });
  assert.deepEqual(res.errors, [], `28324+22889 必须零错误：${JSON.stringify(res.errors.map((e) => e.code))}`);
  assert.equal(res.stats.connectedComponents, 1, '这一对必须组成单一刚体');
});

test('1d. 87609 = 单侧四凸点加高板：size [6,2]/h 2/ldrawOrigin[2]=+0.5 格', () => {
  const d = def('87609');
  assert.equal(d.kind, 'plate');
  assert.equal(d.category, 'plate');
  assert.deepEqual(d.size, [6, 2]);
  assert.equal(d.h, 2);
  // 主体占 Z ∈ [-10,30] LDU（宽 40 LDU = 2 格），但 .dat 原点在 Z=0 → 占地中心偏 +10 LDU = +0.5 格
  assert.deepEqual(d.ldrawOrigin, [0, 2, 0.5], '87609.dat 主体偏 +10 LDU，第三位必须写 +0.5 格');
  assert.equal(d.studs, 12);

  // 12 颗顶凸点：k=1（lz +0.5）中段 4 颗是被加高的 ly=2，两端与整排 k=0 是 ly=1
  assert.deepEqual(
    [...d.studCells].sort((a, b) => a[0] - b[0] || a[1] - b[1]),
    [
      [0, 0, 1], [0, 1, 1],
      [1, 0, 1], [1, 1, 2],
      [2, 0, 1], [2, 1, 2],
      [3, 0, 1], [3, 1, 2],
      [4, 0, 1], [4, 1, 2],
      [5, 0, 1], [5, 1, 1],
    ].sort((a, b) => a[0] - b[0] || a[1] - b[1]),
  );

  // 4 颗侧凸点全在 +z 面（.dat 中 Z=-10 = lz +1），ly = 0.5 格（引擎口径：格，不是片）
  assert.deepEqual(d.sideStuds, [
    [1.5, 0.5, 1, '+z'],
    [0.5, 0.5, 1, '+z'],
    [-0.5, 0.5, 1, '+z'],
    [-1.5, 0.5, 1, '+z'],
  ]);

  // 5 个 stud4a 反凸点覆盖全部 12 格，管口在底面 → mouthLy 全 0
  assert.equal(d.antistudCells.length, 12);
  const cells = new Set(d.antistudCells.map(([i, k]) => `${i},${k}`));
  for (let i = 0; i < 6; i++) for (let k = 0; k < 2; k++) assert.ok(cells.has(`${i},${k}`), `87609 底孔缺格 ${i},${k}`);
  assert.deepEqual([...new Set(d.antistudCells.map(([, , ly]) => ly))], [0], '全部底孔管口 ly 必须为 0');

  const conn = partConnectors(place('87609'), d);
  assert.equal(conn.studs.filter((s) => s.kind === 'top').length, 12);
  const sides = conn.studs.filter((s) => s.kind === 'side');
  assert.equal(sides.length, 4);
  // 平放时 4 颗侧凸点的世界 y 都是 1.25 片（= 0.5 格 × 2.5 片/格），落在 +z 面外 lz +1 格 → 世界 z = 2
  // 注：sideStuds 走 partConnectors 的 2b 路径，连接器上**不带** ly 字段（ly 只对顶凸点有意义），
  //     所以断言用 pos[1]（世界片高）而不是 s.ly。
  assert.deepEqual(sides.map((s) => s.pos[1]), [1.25, 1.25, 1.25, 1.25]);
  assert.deepEqual(sides.map((s) => s.dir), ['+z', '+z', '+z', '+z']);
  assert.deepEqual(sides.map((s) => s.pos[2]), [2, 2, 2, 2]);
  assert.equal(conn.receptors.filter((r) => r.kind === 'antistud').length, 12);
});

test('1e. 52107 = 双侧凸点砖 1×2：sideStuds ly 单位是格（0.7 格 = 1.75 片）', () => {
  const d = def('52107');
  assert.equal(d.kind, 'brick');
  assert.equal(d.category, 'brick');
  assert.deepEqual(d.size, [2, 1]);
  assert.equal(d.h, 3);
  assert.deepEqual(d.ldrawOrigin, [0, 3, 0]);
  assert.equal(d.studs, 2);
  assert.deepEqual(d.studCells, [[0, 0, 3], [1, 0, 3]]);
  assert.deepEqual(d.sideStuds, [
    [-0.5, 0.7, 0.5, '+z'],
    [0.5, 0.7, 0.5, '+z'],
    [0.5, 0.7, -0.5, '-z'],
    [-0.5, 0.7, -0.5, '-z'],
  ]);
  assert.deepEqual(d.antistudCells, [[0, 0, 0], [1, 0, 0]]);

  const conn = partConnectors(place('52107'), d);
  const sides = conn.studs.filter((s) => s.kind === 'side');
  assert.equal(sides.length, 4);
  // sideStuds 的 ly 单位是**格**：0.7 格 → 世界片高 0.7 / PLATE = 1.75 片
  for (const s of sides) assert.equal(s.pos[1], 1.75, 'sideStuds.ly 是格：0.7 格 = 1.75 片');
  assert.equal(Math.round((0.7 / PLATE) * 1000) / 1000, 1.75, '1 格 = 2.5 片（PLATE = 0.4 格/片）');
  // 凸点面在 lz ±0.5 → 世界 z 1 与 0（占地在 z 0..1）
  assert.deepEqual(sides.filter((s) => s.dir === '+z').map((s) => s.pos[2]), [1, 1]);
  assert.deepEqual(sides.filter((s) => s.dir === '-z').map((s) => s.pos[2]), [0, 0]);
  assert.deepEqual(sides.map((s) => s.pos[0]).sort(), [0.5, 0.5, 1.5, 1.5].sort());
});

test('1f. 15207 = 薄壁护板：竖壁在 -z 侧（lz -0.5..-0.35，壁厚 0.15 格），4 格底孔管口 ly=0', () => {
  const d = def('15207');
  assert.equal(d.kind, 'panel');
  assert.equal(d.category, 'building');
  assert.deepEqual(d.size, [4, 1]);
  assert.equal(d.h, 3);
  assert.deepEqual(d.ldrawOrigin, [0, 3, 0]);
  assert.equal(d.studs, 0);
  assert.equal(d.tile, true, '15207 无顶凸点（.dat 里只有 3 个 stud3 底管），必须标 tile');

  // 3 个 stud3 覆盖全部 4 格
  assert.deepEqual(d.antistudCells, [[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0]]);
  assert.deepEqual([...new Set(d.antistudCells.map(([, , ly]) => ly))], [0]);

  // 竖壁侧别：.dat 第 20-45 行里 |X|>30 的端面顶点 Z ∈ {6,7,10}，
  // 壁面在 Z ∈ [7,10] → lz = -Z/20 ∈ [-0.5,-0.35]，即 **-z 侧**；壁厚 3 LDU = 0.15 格。
  assert.deepEqual(d.boxes, [
    [-2, 2, 0, 1, -0.5, 0.5],
    [-2, 2, 1, 3, -0.5, -0.35],
  ]);

  const boxes = partBoxes(place('15207'), d);
  assert.deepEqual(boxes, [
    { x0: 0, x1: 4, y0: 0, y1: 1, z0: 0, z1: 1 },
    { x0: 0, x1: 4, y0: 1, y1: 3, z0: 0, z1: 0.15 },
  ], '底板 ly 0..1 满 4×1；竖壁 ly 1..3 贴 -z（世界 z 0..0.15）');

  const conn = partConnectors(place('15207'), d);
  assert.equal(conn.studs.length, 0);
  assert.equal(conn.receptors.filter((r) => r.kind === 'antistud').length, 4);
  assert.deepEqual(conn.receptors.filter((r) => r.kind === 'antistud').map((r) => r.pos[0]).sort(), [0.5, 1.5, 2.5, 3.5]);
});

// ---------------------------------------------------------------- 2. 真实装配链
test('2. 真实装配链：3×22889 底盘 + 3666 过桥板 + 3010 车门砖 + 52107 立柱 + 15207 护板 + 竖装 87609，validate 零错误', () => {
  const b = createBuilder({ catalog: cat, meta: { name: 'P16-B 车体凹槽装配链', front: '+z' } });

  // 底盘：3 件 22889 沿 x 并排（每件 2 宽 × 6 深），中央下沉区朝上形成 6 宽 × 4 长的凹槽
  for (const x of [0, 2, 4]) {
    const r = b.tryAdd('22889', 0, { at: [x, 0, 0], step: 1 });
    assert.equal(r.ok, true, `22889 at [${x},0,0] 应可放置：${r.message || ''}`);
  }
  // 3666（1×6 板）压在 z=0.5 的 ly=3 端头凸点排上，横向跨过 3 件 22889 —— 这就是「横向过桥板」
  const bridge = b.tryAdd('3666', 4, { on: 'p001', stud: 0, step: 2 });
  assert.equal(bridge.ok, true, `3666 过桥板应扣在 22889 的 ly=3 端凸点上：${bridge.message || ''}`);
  assert.deepEqual(bridge.part.at, [0, 3, 0]);

  // 3010（1×4 砖）压在另一侧 z=5.5 的 ly=3 端头凸点排上 —— 「车门砖」
  const door = b.tryAdd('3010', 15, { on: 'p001', stud: 5, step: 2 });
  assert.equal(door.ok, true, `3010 车门砖应扣在 ly=3 端凸点上：${door.message || ''}`);
  assert.deepEqual(door.part.at, [0, 3, 5]);

  // 52107（双侧凸点砖）坐在过桥板顶面，作为侧装立柱
  const pillar = b.tryAdd('52107', 4, { on: bridge.part.id, stud: 2, step: 3 });
  assert.equal(pillar.ok, true, `52107 立柱应扣在 3666 上：${pillar.message || ''}`);
  assert.equal(pillar.part.up || '+y', '+y');

  // 15207 竖装（up=+z，snot 0）挂在 52107 的 +z 侧凸点上 —— 座舱护板
  const guard = b.tryAdd('15207', 15, { on: pillar.part.id, stud: 2, up: '+z', snot: 0, step: 4 });
  assert.equal(guard.ok, true, `15207 竖装应扣在 52107 侧凸点上：${guard.message || ''}`);
  assert.equal(guard.part.up, '+z');
  assert.equal(guard.part.snot, 0, '直接扣在侧凸点砖外壁上的第一层侧装件必须 snot: 0');

  // 87609 竖装（up=-z，snot 0）挂在 52107 的另一侧（-z）侧凸点上 —— 座舱侧壁
  const wall = b.tryAdd('87609', 0, { on: pillar.part.id, stud: 4, up: '-z', snot: 0, step: 5 });
  assert.equal(wall.ok, true, `87609 竖装应扣在 52107 的 -z 侧凸点上：${wall.message || ''}`);
  assert.equal(wall.part.up, '-z');
  assert.equal(wall.part.snot, 0);

  const model = b.model();
  const res = validate(model, cat, { seamAudit: true, motionAudit: true });
  assert.deepEqual(res.errors, [], `validate 必须零错误，实际：${JSON.stringify(res.errors.map((e) => e.code))}`);
  assert.equal(res.ok, true);
  assert.equal(res.stats.connectedComponents, 1, '整条链必须是单一刚体');

  // 每个零件都必须真实扣上（不是靠贴面假连通）
  const byId = new Map(model.parts.map((p) => [p.id, p]));
  const pairs = [
    ['p001', 'p004'], ['p002', 'p004'], ['p003', 'p004'],
    ['p001', 'p005'],
    ['p004', 'p006'],          // 过桥板 → 立柱
    ['p006', 'p007'],          // 立柱侧凸点 → 竖装 15207
    ['p006', 'p008'],          // 立柱另一侧凸点 → 竖装 87609
  ];
  for (const [a, c] of pairs) {
    const pa = byId.get(a), pc = byId.get(c);
    assert.equal(partsConnected(pa, def(pa.part), pc, def(pc.part)), true, `${a}(${pa.part}) 与 ${c}(${pc.part}) 必须有真实扣合`);
  }
  // 竖装的两件必须是真正的侧装（up 非 +y 且 snot 0）
  for (const pid of ['p007', 'p008']) {
    const p = byId.get(pid);
    assert.notEqual(p.up || '+y', '+y', `${pid}(${p.part}) 必须是竖装（up 非 +y）`);
    assert.equal(p.snot, 0, `${pid}(${p.part}) 直接扣在侧凸点砖外壁上，snot 必须为 0`);
  }
  // 空间不相交：任意两件的世界盒都不得穿透
  const ids = model.parts.map((p) => p.id);
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const pa = byId.get(ids[i]), pc = byId.get(ids[j]);
    for (const A of partBoxes(pa, def(pa.part))) for (const B of partBoxes(pc, def(pc.part))) {
      const dx = Math.min(A.x1, B.x1) - Math.max(A.x0, B.x0);
      const dy = Math.min(A.y1, B.y1) - Math.max(A.y0, B.y0);
      const dz = Math.min(A.z1, B.z1) - Math.max(A.z0, B.z0);
      assert.equal(dx > 0.04 && dy > 0.10 && dz > 0.04, false,
        `${pa.id}(${pa.part}) 与 ${pc.id}(${pc.part}) 的世界盒不得穿透（d=${dx.toFixed(3)},${dy.toFixed(3)},${dz.toFixed(3)}）`);
    }
  }
});

// ---------------------------------------------------------------- 3. 87609 竖装侧凸点世界坐标
test('3a. 87609 up="-x" 竖装：4 颗侧凸点落在 x=-0.5, z=2, y∈{3.75,6.25,8.75,11.25}，且都朝 +z', () => {
  const p = place('87609', [0, 0, 0], { up: '-x' });
  const conn = partConnectors(p, def('87609'));
  const sides = conn.studs.filter((s) => s.kind === 'side');
  assert.equal(sides.length, 4);

  // ⚠ 与提示词不同：提示词写「y = 6, z ∈ {1.5,2.5,3.5,4.5}，4 颗朝 +y」。
  // 实测（partConnectors 计算，见报告）：
  //   · 4 颗侧凸点**全在本件同一个 +z 面**上（87609 是「Four Studs On Side」单侧件，
  //     .dat 里 4 个 stud2 全部朝向 -Y→+Z 的同一方向），平放时沿 x 排开；
  //   · 竖装 up=-x 后这个面转到 x = -0.5 的竖直平面，沿 y 排开：
  //     y = 3.75 / 6.25 / 8.75 / 11.25 片（间隔 2.5 片 = 1 格），z 恒为 2 格；
  //   · 朝向是 **+z**（不随 up 旋转，因为 up 只把本地的 +y 映到 -x，本地 +z 仍映到世界 +z）。
  assert.deepEqual(
    sides.map((s) => s.pos).sort((a, b) => a[1] - b[1]),
    [
      [-0.5, 3.75, 2],
      [-0.5, 6.25, 2],
      [-0.5, 8.75, 2],
      [-0.5, 11.25, 2],
    ],
  );
  assert.deepEqual(sides.map((s) => s.dir), ['+z', '+z', '+z', '+z']);
  for (const s of sides) assert.equal(s.pos[0], -0.5, '全部侧凸点都在 x = -0.5 平面上');

  // 与上层零件扣合：侧凸点朝 +z，所以只能扣「底孔朝 +z」的侧装板（up=+z）。
  // 用 1×1 板（3024）以 up=+z 扣上去，必须 partsConnected。
  const idxs = conn.studs.map((s, i) => (s.kind === 'side' ? i : -1)).filter((i) => i >= 0);
  for (const si of idxs) {
    const sn = snapPart(p, def('87609'), si, { id: 'plate', part: '3024', up: '+z', step: 2 }, def('3024'), 0);
    assert.equal(partsConnected(p, def('87609'), sn, def('3024')), true, `竖装 87609 的侧凸点 #${si} 必须能扣上侧装 1×1 板`);
    // 扣上去的板必须落在凸点外侧（z ≥ 2），不能反着穿进零件
    assert.ok(sn.at[2] >= 2, `侧装板应落在 z ≥ 2（凸点外侧），实际 at=${JSON.stringify(sn.at)}`);
  }
});

test('3b. 87609 up="+x" 竖装：侧凸点落在 x=+0.5, z=2, y 镜像（同序号 y 之和 = 15）', () => {
  const p = place('87609', [0, 0, 0], { up: '+x' });
  const conn = partConnectors(p, def('87609'));
  const sides = conn.studs.filter((s) => s.kind === 'side');
  assert.equal(sides.length, 4);
  assert.deepEqual(
    sides.map((s) => s.pos).sort((a, b) => a[1] - b[1]),
    [
      [0.5, 3.75, 2],
      [0.5, 6.25, 2],
      [0.5, 8.75, 2],
      [0.5, 11.25, 2],
    ],
  );
  assert.deepEqual(sides.map((s) => s.dir), ['+z', '+z', '+z', '+z']);
  for (const s of sides) assert.equal(s.pos[0], 0.5);

  // 两种竖装姿态的 y 顺序相反（同一本地凸点被翻到另一侧），x 符号相反
  const neg = partConnectors(place('87609', [0, 0, 0], { up: '-x' }), def('87609')).studs.filter((s) => s.kind === 'side');
  for (let n = 0; n < 4; n++) {
    assert.equal(Math.round((neg[n].pos[1] + sides[n].pos[1]) * 1000) / 1000, 15, '同序号凸点在 +x / -x 姿态下 y 相加必为 15（2.5 片 + 12.5 片 的镜像）');
    assert.equal(neg[n].pos[0], -sides[n].pos[0], 'x 符号必须相反');
    assert.equal(neg[n].pos[2], sides[n].pos[2]);
  }

  const idxs = conn.studs.map((s, i) => (s.kind === 'side' ? i : -1)).filter((i) => i >= 0);
  for (const si of idxs) {
    const sn = snapPart(p, def('87609'), si, { id: 'plate', part: '3024', up: '+z', step: 2 }, def('3024'), 0);
    assert.equal(partsConnected(p, def('87609'), sn, def('3024')), true, `+x 姿态侧凸点 #${si} 必须能扣上侧装 1×1 板`);
  }
});

test('3c. 87609 竖装的世界盒：up="-x" 时占 x -0.4..0 / y 0..15 / z 0..2（+ 侧凸点楼层 2.5..12.5）', () => {
  const p = place('87609', [0, 0, 0], { up: '-x' });
  assert.deepEqual(partBoxes(p, def('87609')), [
    { x0: -0.4, x1: 0, y0: 0, y1: 15, z0: 0, z1: 2 },
    { x0: -0.8, x1: -0.4, y0: 2.5, y1: 12.5, z0: 1, z1: 2 },
  ]);
});

test('3d. 提示词写的那组坐标属于 up="-x" + rot=90（不是纯 up="-x"）：y=5、z∈{1.5,2.5,3.5,4.5}、朝 +y', () => {
  // 提示词原文：「up: "-x" 时 4 颗侧凸点朝 +y，落在 x = -0.5, y = 6, z ∈ {1.5,2.5,3.5,4.5}」
  // 实测：纯 up="-x"（rot=0）给出的是朝 +z、y∈{3.75,6.25,8.75,11.25}、z=2（见 3a）。
  // 提示词描述的「朝 +y + z 沿 1.5..4.5 + x=-0.5」这组只有叠加 rot=90 才出现，
  // 且 y 是 **5**（87609 平放时 h=2 片 = 0.8 格，竖装后零件高 = 6 格 → 侧凸点面中心在 3 格 = 5 片），
  // 不是提示词的 6。
  const p = place('87609', [0, 0, 0], { up: '-x', rot: 90 });
  const conn = partConnectors(p, def('87609'));
  const sides = conn.studs.filter((s) => s.kind === 'side');
  assert.equal(sides.length, 4);
  assert.deepEqual(sides.map((s) => s.pos), [
    [-0.5, 5, 1.5],
    [-0.5, 5, 2.5],
    [-0.5, 5, 3.5],
    [-0.5, 5, 4.5],
  ]);
  assert.deepEqual(sides.map((s) => s.dir), ['+y', '+y', '+y', '+y']);
  // 世界盒：竖装 + 转 90° 后占 x -0.4..0 / y 0..5 / z 0..6
  assert.deepEqual(partBoxes(p, def('87609')), [
    { x0: -0.4, x1: 0, y0: 0, y1: 5, z0: 0, z1: 6 },
    { x0: -0.8, x1: -0.4, y0: 2.5, y1: 5, z0: 1, z1: 5 },
  ]);
  // 这 4 颗朝 +y 的侧凸点可以直接扣 1×1 板（默认 +y 姿态）
  const idxs = conn.studs.map((s, i) => (s.kind === 'side' ? i : -1)).filter((i) => i >= 0);
  for (const si of idxs) {
    const sn = snapPart(p, def('87609'), si, { id: 'plate', part: '3024', step: 2 }, def('3024'), 0);
    assert.deepEqual(sn.at, [-1, 5, sides[idxs.indexOf(si)].pos[2] - 0.5], `侧凸点 #${si} 上应扣出 at=(-1, 5, z-0.5)`);
    assert.equal(partsConnected(p, def('87609'), sn, def('3024')), true);
  }

  // 对偶姿态 up=+x + rot=270：x 翻到 +0.5，z 顺序反向
  const q = place('87609', [0, 0, 0], { up: '+x', rot: 270 });
  const qs = partConnectors(q, def('87609')).studs.filter((s) => s.kind === 'side');
  assert.deepEqual(qs.map((s) => s.pos), [
    [0.5, 5, 4.5],
    [0.5, 5, 3.5],
    [0.5, 5, 2.5],
    [0.5, 5, 1.5],
  ]);
  assert.deepEqual(qs.map((s) => s.dir), ['+y', '+y', '+y', '+y']);
});

// ---------------------------------------------------------------- 4. 52107 ↔ 竖装 87609
test('4. 52107 侧凸点与竖装 87609 的真实扣合：partsConnected === true，且不穿模', () => {
  const host = place('52107', [0, 0, 0]);
  const hc = partConnectors(host, def('52107'));
  const hostSide = hc.studs.map((s, i) => (s.kind === 'side' ? i : -1)).filter((i) => i >= 0);
  assert.equal(hostSide.length, 4);

  let matched = 0;
  for (const si of hostSide) {
    const dir = hc.studs[si].dir;                   // '+z' 或 '-z'
    const up = dir;                                 // 竖装：零件顶面朝侧凸点方向
    const child = { id: 'wall', part: '87609', up, snot: 0, step: 2 };
    const cc = partConnectors({ ...child, at: [0, 0, 0] }, def('87609'));
    const anti = cc.receptors.map((r, i) => (r.kind === 'antistud' ? i : -1)).filter((i) => i >= 0);
    assert.ok(anti.length > 0);
    const sn = snapPart(host, def('52107'), si, child, def('87609'), anti[0]);
    assert.equal(partsConnected(host, def('52107'), sn, def('87609')), true,
      `52107 侧凸点 #${si}（${dir}）必须与竖装 87609 扣合`);
    matched++;
  }
  assert.equal(matched, 4, '52107 的 4 颗侧凸点全部能挂住竖装 87609');

  // 真装一次：52107 + 竖装 87609，validate 零错误零 warning
  const b = createBuilder({ catalog: cat, meta: { name: 'P16-B 52107+87609', front: '+z' } });
  const base = b.tryAdd('52107', 4, { at: [0, 0, 0], step: 1 });
  assert.equal(base.ok, true);
  const wall = b.tryAdd('87609', 0, { on: base.part.id, stud: 2, up: '+z', snot: 0, step: 2 });
  assert.equal(wall.ok, true, `竖装 87609 必须能侧挂：${wall.message || ''}`);
  assert.equal(wall.part.up, '+z');
  assert.equal(wall.part.snot, 0);
  const res = validate(b.model(), cat, { seamAudit: true, motionAudit: true });
  assert.deepEqual(res.errors, []);
  assert.equal(res.stats.connectedComponents, 1);
});

test('5. 87609 的 4 颗加高凸点（ly=2）竖装后仍在同一侧，且比基面再外挑 1 片', () => {
  // 平放：加高 4 颗（k=1 中段）在 ly=2（比顶面 ly=1 高 1 片），lz 仍是 +0.5 格 → 世界 z = 1.5（1 + 0.5）
  const flat = partConnectors(place('87609'), def('87609'));
  const raised = flat.studs.filter((s) => s.kind === 'top' && s.ly === 2);
  assert.equal(raised.length, 4);
  assert.deepEqual(raised.map((s) => s.pos[0]), [1.5, 2.5, 3.5, 4.5]);
  assert.deepEqual([...new Set(raised.map((s) => s.pos[2]))], [1.5], '加高凸点比基面再向外 0.5 格 → 世界 z = 1.5');

  // 竖装 up=-x：加高凸点落到 x = -0.8（比基面 -0.4 再外挑 0.4 格 = 1 片），y 仍是 3.75..11.25
  const vert = partConnectors(place('87609', [0, 0, 0], { up: '-x' }), def('87609'));
  const raisedV = vert.studs.filter((s) => s.kind === 'top' && s.ly === 2);
  assert.equal(raisedV.length, 4);
  assert.deepEqual([...new Set(raisedV.map((s) => s.pos[0]))], [-0.8]);
  assert.deepEqual(raisedV.map((s) => s.pos[1]), [3.75, 6.25, 8.75, 11.25]);
  assert.deepEqual([...new Set(raisedV.map((s) => s.pos[2]))], [1.5], '竖装后加高凸点在 z=1.5（基面 z=1 再 +0.5 格）');

  // 竖装 up=+x：同样外挑但方向相反
  const vertP = partConnectors(place('87609', [0, 0, 0], { up: '+x' }), def('87609'));
  const raisedP = vertP.studs.filter((s) => s.kind === 'top' && s.ly === 2);
  assert.equal(raisedP.length, 4);
  assert.deepEqual([...new Set(raisedP.map((s) => s.pos[0]))], [0.8]);
  assert.deepEqual(raisedP.map((s) => s.pos[1]), [11.25, 8.75, 6.25, 3.75]);
});
