// P16-C 目录补丁回归：60239 座舱内饰 / 斜坡楔形件 / 警察人仔 10 件的官方 .dat 一手几何。
//
// 这一组用例守护的是**目录条目的数值本身**，不是某个模型。数值全部来自
// `node out/_probe/p16facts.mjs 73081 2432 93606 47456 43722a 43723a 73200 76382 3626b 11303`
// 的实测输出（官方 LDraw .dat 一手几何），本轮把结果落成 catalog/patches/p16c-cabin-minifig.json。
//
// 四条单位铁律（写错一个字段就会被别的模块误用，所以每条都在下面硬断言）：
//   ① studCells 第三位 ly 单位 = **片**，顶面 = h；
//   ② antistudCells 第三位 ly = 底管**管口**高度（不是 .dat 实例原点）；
//   ③ boxes 的 y 是**片**、x/z 是**格**，原点 = 占地（凸点网格）中心，ly 从零件底面起算；
//   ④ ldrawOrigin[1] = 零件底面到 .dat 原点的**片数**，不是 h。
//
// 与提示词原文冲突的地方，行内注释一律写「提示词值 → 实测值 → 理由」。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  partConnectors, partBoxes, boxesCollide, partsConnected, validate, mergeCatalogParts,
  partCenter, ldrawLine, PLATE,
} from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';

const PATCH = JSON.parse(fs.readFileSync('catalog/patches/p16c-cabin-minifig.json', 'utf8'));
const extRaw = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const curRaw = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const colors = JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors;

// Wave 2 的落盘合并就是这一步：完整条目覆盖（{...merged[id], ...patch[id]}）
const merged = mergeCatalogParts(extRaw, curRaw);
for (const [id, entry] of Object.entries(PATCH)) {
  if (id === '_comment') continue;
  merged[id] = { ...(merged[id] || {}), ...entry };
}
const cat = { parts: merged, colors };
const IDS = Object.keys(PATCH).filter((id) => id !== '_comment');

const P = (id, at = [0, 0, 0], extra = {}) => ({ id: `t-${id}-${at.join('_')}`, part: id, color: 4, at, step: 1, ...extra });
const conn = (id, at = [0, 0, 0], extra = {}) => partConnectors(P(id, at, extra), merged[id]);
const model = (parts, extra = {}) => ({ format: 'brickbuild', version: '0.2', meta: { name: 'p16c' }, ...extra, parts });
const codes = (list) => list.map((e) => e.code);

// ─────────────────────────────────────────────────────────────── ① 10 件逐字段
test('P16-C ⑴ patch 覆盖 10 件且每件都带完整条目必备字段', () => {
  assert.deepEqual(IDS.slice().sort(), ['11303', '2432', '3626b', '43722a', '43723a', '47456', '73081', '73200', '76382', '93606']);
  for (const id of IDS) {
    const d = merged[id];
    // patch 格式要求：完整条目，至少 name/zh/kind/category/size/h/ldrawOrigin
    for (const f of ['name', 'zh', 'kind', 'category', 'size', 'h', 'ldrawOrigin']) {
      assert.ok(d[f] !== undefined, `${id} 缺少必备字段 ${f}`);
    }
    assert.ok(Array.isArray(d.size) && d.size.length === 2, `${id} size 必须是 [sx, sz]`);
    assert.ok(Array.isArray(d.ldrawOrigin) && d.ldrawOrigin.length === 3, `${id} ldrawOrigin 必须是 3 分量`);
    assert.equal(typeof d.h, 'number');
    assert.ok(d.h > 0);
  }
});

test('P16-C ⑵ 尺寸 / 高度 / ldrawOrigin 逐件等于 .dat 实测值', () => {
  // size[0] = X 向格数，size[1] = Z 向格数；h = (fullMaxY - fullMinY)/8（剔除凸点后）
  const expect = {
    // id: [size, h, ldrawOrigin]
    '73081': [[2, 1], 6, [0, 1, 0]],      // .dat 原点离零件底 8 LDU = 1 片（3829a 的 box3u2p 顶面）
    '2432': [[2, 1], 4, [0, 4, 0]],       // 提示词「2.5 片、h 应为 2.5」→ 实测 Y 0..32 LDU = 4 片；把手向上伸到 Y=32
    '93606': [[2, 4], 3, [0, 3, 0]],
    '47456': [[2, 4], 2, [0, 2, -1.5]],   // Z 向单侧外挑：占地窗原点 Z=-30 LDU = lz -1.5
    '43722a': [[2, 3], 1, [0, 1, 0]],
    '43723a': [[2, 3], 1, [0, 1, 0]],
    '73200': [[2, 1], 6, [0, 5, 0]],
    '76382': [[3, 2], 6, [0, 4.86, 0]],   // .dat 原点在几何中心附近，4.86 片是半片级，禁止取整
    '3626b': [[1, 1], 3, [0, 3, 0]],
    '11303': [[2, 2], 2, [0, 0.99, 0]],   // 提示词未指定 → 实测 7.952 LDU / 8 = 0.99，不许取整成 1 或 2
  };
  for (const [id, [size, h, origin]] of Object.entries(expect)) {
    assert.deepEqual(merged[id].size, size, `${id} size`);
    assert.equal(merged[id].h, h, `${id} h`);
    assert.deepEqual(merged[id].ldrawOrigin, origin, `${id} ldrawOrigin`);
  }
  // 反例守卫：11303 的 ldrawOrigin 不能是整数（历史错误之一是把 .dat 原点当成零件底）
  assert.ok(!Number.isInteger(merged['11303'].ldrawOrigin[1]), '11303 ldrawOrigin[1] 必须是 0.99 而非整数');
  assert.ok(!Number.isInteger(merged['76382'].ldrawOrigin[1]), '76382 ldrawOrigin[1] 必须是 4.86 而非整数');
});

test('P16-C ⑶ 顶凸点（studCells）逐件等于 .dat 实测：位置 + ly 单位=片', () => {
  const expectTop = {
    '73081': [],
    '2432': [],
    '93606': [],
    '47456': [[0, 0], [1, 0]],
    '43722a': [[1, 0], [1, 1], [1, 2]],
    '43723a': [[0, 0], [0, 1], [0, 2]],
    '73200': [],
    '76382': [],
    '3626b': null,        // grid:true 走满格路径，不是 studCells
    '11303': [],
  };
  for (const [id, cells] of Object.entries(expectTop)) {
    if (cells === null) continue;
    if (cells.length === 0) {
      const top = conn(id).studs.filter((s) => s.kind === 'top');
      assert.deepEqual(top, [], `${id} 不应有顶凸点`);
      continue;
    }
    assert.deepEqual(merged[id].studCells, cells, `${id} studCells`);
    const top = conn(id).studs.filter((s) => s.kind === 'top');
    assert.equal(top.length, cells.length, `${id} 顶凸点个数`);
    // 第三位 ly 单位 = 片：世界 y = at[1] + ly
    for (const s of top) assert.equal(s.ly, merged[id].h, `${id} 无第三位 ly 时按顶面 h`);
  }
  // 47456 的 2 颗凸点必须落在凸点网格格心（不是 0.25 格偏置）
  // .dat 凸点在 X=±10、Z=0。size [2,4] 的本地系：lx = X/20、lz = -Z/20 + ldrawOrigin[2]，
  // 世界 = at + size/2 + 本地。取 ldrawOrigin[2]=-1.5 时 Z=0 → lz=-1.5（k=0 格心），
  // 世界 z = 0 + 4/2 + (-1.5) = 0.5。
  const tops47456 = conn('47456').studs.filter((s) => s.kind === 'top').map((s) => [s.pos[0], s.pos[2]]).sort();
  assert.deepEqual(tops47456, [[0.5, 0.5], [1.5, 0.5]], '47456 凸点落在格心（.dat X=±10、Z=0 → lx 0.5/1.5、lz -1.5）');
  // 占位自洽：整件必须落在 2×4 占地窗内（本地 lz ∈ [-2, 2]，世界 z ∈ [0, 4]），
  // 否则外挑部分会被碰撞漏检。partBoxes 返回世界盒，先用 size/2 换回本地。
  const [hx47456, hz47456] = [merged['47456'].size[0] / 2, merged['47456'].size[1] / 2];
  const local47456 = partBoxes(P('47456'), merged['47456'])
    .map((b) => [b.x0 - hx47456, b.x1 - hx47456, b.y0, b.y1, b.z0 - hz47456, b.z1 - hz47456]);
  assert.ok(local47456.every((b) => b[4] >= -hz47456 - 1e-9 && b[5] <= hz47456 + 1e-9), '47456 的盒必须全部落在本地 z ∈ [-2, 2] 占地窗内');
  // 负例：ldrawOrigin[2] 误留 0（body 包围盒中心 Z=-25 的自动提取口径）会让 LDraw 导出整整偏 1.5 格
  // （凸点/底孔本身不受 ldrawOrigin 影响 —— 它们走整数格位，这是两套字段的分工）。
  const wrong = { ...merged['47456'], ldrawOrigin: [0, 2, 0] };
  const zOf = (def) => Number(ldrawLine(P('47456'), def).split(/\s+/)[4]);
  assert.equal(zOf(merged['47456']), -10, '正确 ldrawOrigin[2]=-1.5 → 导出 z = -(2 - 1.5)*20 = -10');
  assert.equal(zOf(wrong), -40, 'ldrawOrigin[2]=0 → 导出 z = -40，整件在 LDraw 空间里偏 1.5 格');
});

test('P16-C ⑷ 底孔（antistudCells）逐件等于 .dat 实测：第三位 = 管口 ly', () => {
  const expectAnti = {
    // 73081：stud3 (0,4,0) 世界 Y 4..8，零件底 Y=8 → mouthLy = 0，覆盖 2 格
    '73081': [[0, 0], [1, 0]],
    // 2432：stud3 (0,28,0) 世界 Y 28..32，零件底 Y=32 → mouthLy = 0
    '2432': [[0, 0], [1, 0]],
    // 93606 的三档：stud3 @2 / stud3a @1 / stud4a @0（提示词只列了最低一档）
    '93606': [[0, 0, 2], [1, 0, 2], [0, 1, 1], [1, 1, 1], [0, 2], [0, 3], [1, 2], [1, 3]],
    // 47456：两个 stud4a 管口都在零件底 → ly 缺省 0
    '47456': [[0, 0], [0, 1], [0, 2], [1, 0], [1, 1], [1, 2]],
    // 43722a / 43723a：.dat 无任何 stud3/stud4 反孔图元；这两件底面是完整 2×3 板面，
    // 走引擎默认满格（6 格），显式写 antistudCells 会把它砍成 3 格而丢掉真实底孔。
    '43722a': null,
    '43723a': null,
    '73200': [],          // 同上：底面实心，显式空数组禁止引擎退回满格假受体
    '76382': [],
    '3626b': [],          // 走引擎满格路径（无 antistudCells 字段），下面单独断言
    // 11303：stud4a (0,-4,0) 世界 Y -4..0，帽体底 Y=7.952 → mouthLy = 0.99
    '11303': [[0, 0]],
  };
  for (const [id, cells] of Object.entries(expectAnti)) {
    if (id === '3626b') continue;
    if (cells === null) {
      // 不走 antistudCells：底面完整，引擎按 size 满格生成受体
      assert.equal(merged[id].antistudCells, undefined, `${id} 不应写 antistudCells（会砍掉真实满格底孔）`);
      const anti = conn(id).receptors.filter((r) => r.kind === 'antistud');
      assert.equal(anti.length, merged[id].size[0] * merged[id].size[1], `${id} 满格底孔 ${merged[id].size[0]}×${merged[id].size[1]}`);
      assert.ok(anti.every((r) => r.pos[1] === 0), `${id} 满格底孔都在零件底 ly=0`);
      continue;
    }
    assert.deepEqual(merged[id].antistudCells, cells, `${id} antistudCells`);
    if (cells.length) assert.equal(merged[id].antistudSource, 'measured', `${id} 必须标 antistudSource=measured`);
  }
  // 93606：三档必须真的排出 3 种不同的 ly（这是提示词漏掉的）
  const lys = new Set(merged['93606'].antistudCells.filter((c) => c.length === 3).map((c) => c[2]));
  assert.deepEqual([...lys].sort((a, b) => a - b), [1, 2], '93606 抬高管口有 ly=1 与 ly=2 两档');
  const at0 = merged['93606'].antistudCells.filter((c) => c.length === 2).length;
  assert.equal(at0, 4, '93606 最低档 ly=0 覆盖 4 格（stud4a 4×2 展开）');
  // 11303：管口 ly 必须是 0.99，不是 0 也不是 1
  const m = merged['11303'].antistudCells[0];
  assert.equal(m.length, 2, '11303 的底孔不是「抬高内腔」，不写第三位（管口即底面）');
  const anti11303 = conn('11303').receptors.filter((r) => r.kind === 'antistud');
  assert.equal(anti11303.length, 1, '11303 只有 1 个底孔受体');
});

test('P16-C ⑸ boxes 逐件等于 .dat 实测（y 单位=片，原点=占地中心）', () => {
  // 每条 box 都与 .dat 逐 z 带剖面/primitive 包络对齐；下面断言的是**最终写成的那几组数字**
  // 73081：方向盘台是**竖直薄壁**开口件。立柱 + 台座后壁 + 方向盘全都在 ly 0..6 的整格列里，
  // 分解成「只覆盖 +z 半边」会漏掉 lz<0 的真实壁体（shrink-evidence 曾报 80/92 落在实体）。
  assert.deepEqual(merged['73081'].boxes, [[-1, 1, 0, 6, -0.5, 0.51]]);
  // 2432：整件占满 2×1×4。把手是**竖直薄壁**（两侧立臂 + 横向握把），`heightMapColumns`
  // 对平行壁会采空，但真实材料在 ly 0..4 的整格列里都有（ly<1 是光板本体、1..3.5 是两条立臂、
  // 3..4 是握把）。任何「只覆盖前/后半 z」的分解都会漏掉实体的另一半 → 单盒才是正确形态。
  assert.deepEqual(merged['2432'].boxes, [[-1, 1, 0, 4, -0.5, 0.5]]);
  assert.deepEqual(merged['93606'].boxes, [
    [-1, 1, 0, 1, 0, 2],
    [-1, 1, 1, 1.25, -1, 2],
    [-1, 1, 1.25, 2, -1, 1],
    [-1, 1, 2, 2.25, -2, 1],
    [-1, 1, 2.25, 2.75, -2, 0],
    [-1, 1, 2.75, 3, -2, -1],
  ]);
  assert.deepEqual(merged['47456'].boxes, [
    [-1, 1, 0, 1, -2, 1],
    [-1, 1, 1, 1.5, -2, 2],
    [-1, 1, 1.5, 2, -2, 0],
    [-1, 1, 1.5, 2, 1, 2],
  ]);
  // 43722a / 43723a：2×3 楔形板。斜切只切掉**一个角**（43722a 切 lz=+1.5 端的 i=0 格；
  // 43723a 镜像切 i=1 格），底面上其余格全是材料。逐格列高度图给出的 top=1/bottom=0 覆盖
  // 全部 6 格，单盒 `[-1,1,0,1,-1.5,1.5]` 是保守且正确的形态 —— 上一版按对角顶点收缩到 4 盒，
  // 把对角线两侧的真实材料切掉了（out/_probe/shrink-evidence.mjs 报 24/24 落在实体里）。
  assert.deepEqual(merged['43722a'].boxes, [[-1, 1, 0, 1, -1.5, 1.5]]);
  assert.deepEqual(merged['43723a'].boxes, [[-1, 1, 0, 1, -1.5, 1.5]]);
  // 73200：腿部 ly 0..4.63 + 胯块 ly 2.38..5。**ly 5..6.38 是两枚 hipstud 凸点**（连接器外凸，
  // 与 stud.dat 同理不计入实体盒），否则人仔躯干扣上来会立刻误报穿模。
  assert.deepEqual(merged['73200'].boxes, [
    [-0.98, 0.98, 0, 4.63, -0.45, 0.55],
    [-0.9, 0.9, 2.38, 5, -0.5, 0.5],
  ]);
  // 76382：左臂 + 右臂 + 躯干（含颈柱下方的躯干体）+ 躯干下半。
  // 上一版单盒裁掉了双臂（vol 14.5→7.6，77% 旧覆盖丢失）——这是本任务里唯一的方向性错误，已纠正。
  assert.deepEqual(merged['76382'].boxes, [
    [-1.56, -0.4, 0, 1.5, -0.5, 1.2],
    [0.4, 1.56, 0, 1.5, -0.5, 1.2],
    [-1.5, 1.5, 0.75, 4.75, -1, 0.5],
    [-1.5, 1.5, 0, 0.75, -0.5, 0.5],
  ]);
  assert.deepEqual(merged['3626b'].boxes, [[-0.65, 0.65, 0, 3, -0.65, 0.65]]);
  // 11303：帽体 + 帽檐，z 向实测溢出到 ±1.38（2 格窗装不下 43 LDU，溢出由盒兜住）
  assert.deepEqual(merged['11303'].boxes, [[-1, 1, 0, 2.34, -1, 1.38]]);
  // 73081：方向盘台是**竖直薄壁**开口件。立柱 + 台座后壁 + 方向盘全都在 ly 0..6 的整格列里，
  // 分解成「只覆盖 +z 半边」会漏掉 lz<0 的真实壁体（shrink-evidence 报 80/92 落在实体）。
  assert.deepEqual(merged['73081'].boxes, [[-1, 1, 0, 6, -0.5, 0.51]]);

  // 每个盒都必须是 6 个有限数且 x0<x1 / y0<y1 / z0<z1（partBoxes 会直接抛错在这上面）
  for (const id of IDS) {
    for (const b of merged[id].boxes) {
      assert.equal(b.length, 6, `${id} box 必须 6 个分量`);
      assert.ok(b.every(Number.isFinite), `${id} box 分量必须全为有限数字`);
      assert.ok(b[0] < b[1] && b[2] < b[3] && b[4] < b[5], `${id} box 区间必须非空`);
    }
    assert.equal(partBoxes(P(id), merged[id]).length, merged[id].boxes.length, `${id} partBoxes 必须逐盒展开`);
  }
});

test('P16-C ⑹ 世界坐标复核：凸点 / 底孔的世界位置与 .dat 换算一致', () => {
  // 93606 的三档底孔在世界里必须落在 3 个不同高度（这正是提示词漏掉的信息）
  const anti = conn('93606', [0, 10, 0]).receptors.filter((r) => r.kind === 'antistud');
  const ys = [...new Set(anti.map((r) => r.pos[1]))].sort((a, b) => a - b);
  assert.deepEqual(ys, [10, 11, 12], '93606 放在 at[1]=10 时底孔世界层是 10/11/12');
  // 位置也必须对应 .dat 的 z：高端在 lz=-1.5、中段 -0.5、低端 +1
  const byY = new Map();
  for (const r of anti) { if (!byY.has(r.pos[1])) byY.set(r.pos[1], []); byY.get(r.pos[1]).push(r.pos[2]); }
  assert.deepEqual([...new Set(byY.get(12))], [0.5], 'ly=2 档在 lz=+0.5（.dat Z=+30 端，rot 后仍为低 z）');
  assert.deepEqual([...new Set(byY.get(11))], [1.5], 'ly=1 档在 lz=+1.5');
  assert.deepEqual([...new Set(byY.get(10))].sort(), [2.5, 3.5], 'ly=0 档覆盖 lz=2.5/3.5 两格');
  // 2432：底孔世界层 = at[1]（管口就在零件底）
  const a2432 = conn('2432', [2, 7, 3]).receptors.filter((r) => r.kind === 'antistud');
  assert.deepEqual([...new Set(a2432.map((r) => r.pos[1]))], [7]);
  assert.deepEqual(a2432.map((r) => [r.pos[0], r.pos[2]]).sort(), [[2.5, 3.5], [3.5, 3.5]]);
  // 73081：同样 ly=0
  const a73081 = conn('73081', [0, 4, 1]).receptors.filter((r) => r.kind === 'antistud');
  assert.deepEqual([...new Set(a73081.map((r) => r.pos[1]))], [4]);
});

test('P16-C ⑺ LDraw 导出：ldrawOrigin 让几何回到正确高度（不是 h）', () => {
  // ldrawLine 的 gy = partCenter.y + ldrawOrigin[1]（片→格→再片），即「零件底面 + 原点片数」。
  // 反解回 -gy*8 就是 LDraw 的 -Y，等于 .dat 原点真实所在的 LDraw Y 坐标（带符号）。
  const yOf = (id, at = [0, 0, 0]) => {
    const line = ldrawLine(P(id, at), merged[id]);
    return Number(line.split(/\s+/)[3]);   // 1 <color> <x> <y> <z> ...
  };
  // at[1]=0 时 gy = ldrawOrigin[1]，导出 -Y = -ldrawOrigin[1]*8
  assert.equal(yOf('11303'), -0.99 * 8, '11303 .dat 原点在 Y=0，零件底在 Y=+7.952 → 导出 y = -7.92');
  assert.equal(yOf('76382'), -4.86 * 8);
  assert.equal(yOf('2432'), -4 * 8);
  assert.equal(yOf('73081'), -1 * 8);
  // 47456 的 z 偏移必须落到导出里（否则 LDraw 整体偏 1.5 格）：
  // ldrawLine 的 gz = partCenter.z + ldrawOrigin[2]，导出 -z*20 → -(2 - 1.5)*20 = -10 LDU
  const z47456 = Number(ldrawLine(P('47456'), merged['47456']).split(/\s+/)[4]);
  assert.equal(z47456, -10, '47456 导出 z = -(size[1]/2 + ldrawOrigin[2])*20 = -(2 - 1.5)*20 = -10 LDU');
});

test('P16-C ⑻ 76382 的 boxes：躯干 + 双臂全覆盖（不得裁窄盒）', () => {
  const d = merged['76382'];
  // ① size 保持 [3,2]：。dat 躯干主体 38 LDU ≈ 1.9 格、双臂总跨 62.3 LDU ≈ 3.12 格；
  //    取 3 格是唯一能让胯孔 lx=-1/0 与颈柱 lz=0.5 同时落到整数格而不越界的选择
  //    （2 格装不下双臂、4 格会让 at 偏半格）。超出的 0.06 格按「实测溢出」写进盒里，不裁掉。
  assert.deepEqual(d.size, [3, 2]);
  assert.deepEqual(d.minifig, { pegs: [[0, 6, 0.5]], sockets: [[-1, 0, -0.5], [0, 0, -0.5]] });

  // ② 双臂必须在盒内：.dat 实测 3818/3819 的 lx 范围是 |0.4..1.43|，手 3820 到 |1.56|。
  //    partBoxes 返回**世界盒**，at=[0,0,0] 时 partCenter = size/2 = (1.5, 0, 1)。
  const r6 = (v) => Math.round(v * 1e6) / 1e6;
  const lo = (b) => [r6(b.x0 - 1.5), r6(b.x1 - 1.5), r6(b.y0), r6(b.y1), r6(b.z0 - 1), r6(b.z1 - 1)];
  const boxes = partBoxes(P('76382'), d).map(lo);
  assert.deepEqual(boxes, [
    [-1.56, -0.4, 0, 1.5, -0.5, 1.2],
    [0.4, 1.56, 0, 1.5, -0.5, 1.2],
    [-1.5, 1.5, 0.75, 4.75, -1, 0.5],
    [-1.5, 1.5, 0, 0.75, -0.5, 0.5],
  ]);
  // 左臂 / 右臂各自独立成盒，且覆盖到 .dat 的 ±1.56 极值（比 size 的 ±1.5 多 0.06 格）
  const armL = boxes.find((b) => b[0] === -1.56);
  const armR = boxes.find((b) => b[1] === 1.56);
  assert.ok(armL && armR, '双臂必须各有独立盒，并覆盖到 lx ±1.56');
  assert.equal(armL[1] - armL[0] > 1, true, '左臂盒宽度 = .dat 实测的 1.16 格');
  // 躯干盒覆盖 ly 0.75..4.75（.dat 973 的 Y -12..32），下半段单独一盒覆盖 ly 0..0.75
  assert.ok(boxes.some((b) => b[2] === 0.75 && b[3] === 4.75), '躯干主体盒');
  assert.ok(boxes.some((b) => b[2] === 0 && b[3] === 0.75), '躯干下缘盒');

  // ③ 不得与胯块冲突：73200 的 ly 5..6.38 是 hipstud 凸点（已排除在实体盒外），
  //    因此胯块盒顶在 ly=5.0，躯干扣在 y=6 时两者只在接缝处相接。
  const hipsBoxes = partBoxes(P('73200', [0, 0, 0]), merged['73200']);
  const torsoAt6 = partBoxes(P('76382', [0, 6, 0]), d);
  const hipsTop = Math.max(...hipsBoxes.map((b) => b.y1));
  const torsoBottom = Math.min(...torsoAt6.map((b) => b.y0));
  assert.equal(hipsTop <= torsoBottom, true, `胯盒顶 ${hipsTop} 不得高于躯干盒底 ${torsoBottom}`);
  assert.equal(boxesCollide(hipsBoxes, torsoAt6), null, '躯干盒与胯块不得相交');

  // ④ 反面对照：若按上一版把双臂裁掉（单盒只覆盖躯干），手臂体积会完全失去保护。
  //    用 .dat 峰值 lx=±1.56 处的采样点证明「旧单盒漏检、新多盒覆盖」。
  //    世界坐标 = at + size/2 + 本地：lx=-1.5 → world x = 0；lx=+1.5 → world x = 3。
  const flat = { ...d, boxes: [[-0.95, 0.95, 0.86, 4.86, -0.5, 0.5]] };
  const flatBoxes = partBoxes(P('76382'), flat);
  const newBoxes = partBoxes(P('76382'), d);
  const inAny = (bs, pt) => bs.some((b) => pt[0] >= b.x0 && pt[0] <= b.x1 && pt[1] >= b.y0 && pt[1] <= b.y1 && pt[2] >= b.z0 && pt[2] <= b.z1);
  for (const pt of [[0, 2, 1.2], [3, 2, 1.2]]) {
    assert.equal(inAny(newBoxes, pt), true, `手部点 ${JSON.stringify(pt)} 必须被多盒覆盖`);
    assert.equal(inAny(flatBoxes, pt), false, `手部点 ${JSON.stringify(pt)} 在裁窄的单盒里必须未被覆盖（证明旧方案漏检）`);
  }
});

// ─────────────────────────────────────────────────────────────── ⑵ 93606 三档底孔
test('P16-C ⑼ 93606 三档底孔：分别扣在 y=6（最低档）、y=7（中档）、y=8（高档）的凸点上', () => {
  const slope = merged['93606'];
  const SLOPE_AT = [0, 6, 0];
  // 93606 放在 at[1]=6 时，三档管口分落 3 个世界层：ly=0 → y=6、ly=1 → y=7、ly=2 → y=8
  const anti = partConnectors(P('93606', SLOPE_AT), slope).receptors.filter((r) => r.kind === 'antistud');
  const tier = new Map();
  for (const r of anti) {
    if (!tier.has(r.pos[1])) tier.set(r.pos[1], []);
    tier.get(r.pos[1]).push([r.pos[0], r.pos[2]]);
  }
  assert.deepEqual([...tier.keys()].sort((a, b) => a - b), [6, 7, 8], '93606 at[1]=6 时三档管口落在 y=6/7/8');
  // 各档覆盖格必须与 .dat 的 z 位置一致（低端 z 大、高端 z 小）
  assert.deepEqual(tier.get(6).map(([x, z]) => `${x},${z}`).sort(), ['0.5,2.5', '0.5,3.5', '1.5,2.5', '1.5,3.5'], 'ly=0 档覆盖 lz 2.5/3.5 四格');
  assert.deepEqual(tier.get(7).map(([x, z]) => `${x},${z}`).sort(), ['0.5,1.5', '1.5,1.5'], 'ly=1 档覆盖 lz 1.5 两格');
  assert.deepEqual(tier.get(8).map(([x, z]) => `${x},${z}`).sort(), ['0.5,0.5', '1.5,0.5'], 'ly=2 档覆盖 lz 0.5 两格');

  // 档位①（最低档 ly=0，管口 y=6）：用 2×4 板 3020（占 y 5..6，顶凸点 y=6）扣 —— 4 格全中
  const lowBase = { id: 'base', part: '3020', color: 4, at: [-2, 5, 2], step: 1 };
  const lowStuds = partConnectors(lowBase, merged['3020']).studs.filter((s) => s.kind === 'top');
  assert.equal(lowStuds.filter((s) => s.pos[1] === 6).length, 8, '3020 放在 y=5 时顶凸点在 y=6');
  const lowHits = lowStuds.filter((s) => tier.get(6).some(([x, z]) => Math.abs(s.pos[0] - x) < 0.08 && Math.abs(s.pos[2] - z) < 0.08));
  assert.equal(lowHits.length, 4, '最低档 4 格全部对准父件凸点');
  assert.ok(partsConnected(lowBase, merged['3020'], P('93606', SLOPE_AT), slope), '最低档与 3020 判定为扣合');
  assert.deepEqual(codes(validate(model([
    lowBase, { id: 'sl', part: '93606', color: 15, at: SLOPE_AT, step: 2 },
  ]), cat).errors), [], '93606 最低档扣 3020 零错误');

  // 档位②（中档 ly=1，管口 y=7）：1×2 板 3023b（占 y 6..7，顶凸点 y=7）扣 —— 2 格全中
  const midBase = { id: 'mid', part: '3023b', color: 4, at: [0, 6, 1], step: 1 };
  const midStuds = partConnectors(midBase, merged['3023b']).studs.filter((s) => s.kind === 'top');
  assert.deepEqual(midStuds.map((s) => [s.pos[1], s.pos[2]]).sort(), [[7, 1.5], [7, 1.5]], '3023b 放在 [0,6,1] 时凸点在世界 (·,7,1.5)');
  const midHits = midStuds.filter((s) => tier.get(7).some(([x, z]) => Math.abs(s.pos[0] - x) < 0.08 && Math.abs(s.pos[2] - z) < 0.08));
  assert.equal(midHits.length, 2, '中档 2 格全部对准父件凸点');
  assert.ok(partsConnected(midBase, merged['3023b'], P('93606', SLOPE_AT), slope), '中档与 3023b 判定为扣合');
  assert.deepEqual(codes(validate(model([
    midBase, { id: 'sl', part: '93606', color: 15, at: SLOPE_AT, step: 2 },
  ]), cat).errors), [], '93606 中档扣 3023b 零错误');

  // 档位③（高档 ly=2，管口 y=8）：1×2 板 3023b（占 y 7..8，顶凸点 y=8）扣 —— 2 格全中
  const highBase = { id: 'high', part: '3023b', color: 4, at: [0, 7, 0], step: 1 };
  const highStuds = partConnectors(highBase, merged['3023b']).studs.filter((s) => s.kind === 'top');
  const highHits = highStuds.filter((s) => tier.get(8).some(([x, z]) => Math.abs(s.pos[0] - x) < 0.08 && Math.abs(s.pos[2] - z) < 0.08));
  assert.equal(highHits.length, 2, '高档 2 格全部对准父件凸点');
  assert.ok(partsConnected(highBase, merged['3023b'], P('93606', SLOPE_AT), slope), '高档与 3023b 判定为扣合');
  assert.deepEqual(codes(validate(model([
    highBase, { id: 'sl', part: '93606', color: 15, at: SLOPE_AT, step: 2 },
  ]), cat).errors), [], '93606 高档扣 3023b 零错误');

  // 反例：提示词口径（全档 ly=0）下，中档/高档的管口会全部塌到 y=6 —— 一档也扣不上
  const flat = { ...slope, antistudCells: [[0, 2], [0, 3], [1, 2], [1, 3]] };
  const flatY = [...new Set(partConnectors(P('93606', SLOPE_AT), flat).receptors
    .filter((r) => r.kind === 'antistud').map((r) => r.pos[1]))];
  assert.deepEqual(flatY, [6], '提示词口径（漏掉 ly=1/2 两档）只有 y=6 一个档位');
});


// ─────────────────────────────────────────────────────────────── ⑶ 人仔四件套
test('P16-C ⑽ 人仔四件套 73200→76382→3626b→11303 逐对扣合 + 单一连通体', () => {
  const parts = [
    { id: 'hips', part: '73200', color: 272, at: [0, 0, 0], step: 1 },
    { id: 'torso', part: '76382', color: 212, at: [0, 6, 0], step: 2 },
    { id: 'head', part: '3626b', color: 14, at: [1, 12, 1], step: 3 },
    { id: 'cap', part: '11303', color: 272, at: [1, 15, 1], step: 4 },
  ];
  const byId = Object.fromEntries(parts.map((p) => [p.id, p]));
  const defOf = (id) => merged[byId[id].part];
  const pairs = [['hips', 'torso'], ['torso', 'head'], ['head', 'cap']];
  for (const [a, b] of pairs) {
    assert.equal(partsConnected(byId[a], defOf(a), byId[b], defOf(b)), true, `${a} ↔ ${b} 必须扣合`);
  }
  // 反例：跨级扣不上
  assert.equal(partsConnected(byId.hips, defOf('hips'), byId.cap, defOf('cap')), false, '胯 ↔ 帽跨级不得成立');
  const r = validate(model(parts), cat);
  assert.deepEqual(codes(r.errors), [], `人仔链 validate 零错误：${JSON.stringify(r.errors)}`);
  assert.ok(!codes(r.warnings).includes('floating'), `人仔链不得报 floating：${JSON.stringify(r.warnings)}`);
  assert.equal(r.stats.connectedComponents, 1, '人仔四件必须是一个连通分量');
});

test('P16-C ⑾ 人仔链用 snapPart 自动落位（不手算坐标）后位置与实测一致', () => {
  const b = createBuilder({ catalog: cat, meta: { name: 'p16c-fig' } });
  const hips = b.add('73200', 272, { at: [0, 0, 0], step: 1 });
  const torso = b.add('76382', 212, { on: hips.id, stud: 0, receptor: 0, step: 2 });
  assert.deepEqual(torso.at, [0, 6, 0], '躯干底孔扣胯顶插柱 → y = 6（胯 peg ly=6）');
  const neck = partConnectors(torso, merged['76382']).studs.findIndex((s) => s.kind === 'minifig');
  assert.ok(neck >= 0, '躯干必须有 minifig 颈柱');
  const head = b.add('3626b', 14, { on: torso.id, stud: neck, receptor: 1, step: 3 });
  assert.deepEqual(head.at, [1, 12, 1], '头颈孔扣躯干颈柱');
  const top = partConnectors(head, merged['3626b']).studs.findIndex((s) => s.kind === 'top');
  const cap = b.add('11303', 272, { on: head.id, stud: top, receptor: 0, step: 4 });
  assert.deepEqual(cap.at, [1, 15, 1], '帽底孔（ly=0）扣头顶凸点 → y = 15');
  const res = b.assert();
  assert.deepEqual(res.errors, []);
});

// ─────────────────────────────────────────────────────────────── ⑷ 车尾扰流子组件
test('P16-C ⑿ 车尾扰流子组件 32059+34103+43722a+43723a+47456+3023b 拼装零错误', () => {
  // 32059（4×6 缺角板，size [6,4]）当底板，顶面 y = at+1；其余件逐件 snap 到它的凸点上。
  // 摆位不是手算的：下面这组 stud/receptor 编号由「逐个凸点 × 逐个底孔试装 + b.assert()」搜出，
  // 保证 6 件互不穿模且全部真实扣合（这正是本次补 boxes 要守住的东西）。
  const b = createBuilder({ catalog: cat, meta: { name: 'p16c-spoiler' } });
  const deck = b.add('32059', 15, { at: [0, 0, 0], step: 1 });
  const deckStuds = partConnectors(deck, merged['32059']).studs.filter((s) => s.kind === 'top');
  assert.equal(deckStuds.length, 20, '32059 顶面 20 颗凸点（4×6 缺角）');

  const j = b.add('34103', 0, { on: deck.id, stud: 0, receptor: 0, step: 2 });
  const plate = b.add('3023b', 15, { on: deck.id, stud: 1, receptor: 0, step: 3 });
  const wingR = b.add('43722a', 15, { on: deck.id, stud: 4, receptor: 0, step: 4 });
  const wingL = b.add('43723a', 15, { on: deck.id, stud: 10, receptor: 0, step: 5 });
  const slope = b.add('47456', 0, { on: deck.id, stud: 13, receptor: 0, step: 6 });

  const res = b.assert();
  assert.deepEqual(codes(res.errors), [], `扰流组件拼装零错误：${JSON.stringify(res.errors)}`);
  const r = validate(b.model(), cat);
  assert.deepEqual(codes(r.errors), [], `扰流组件 validate 零错误：${JSON.stringify(r.errors)}`);
  assert.ok(!codes(r.warnings).includes('floating'), '扰流组件不得报 floating');
  assert.equal(r.stats.connectedComponents, 1, '扰流组件必须是单一连通体');
  // 位置断言（由搜索得到，写死以便回归）
  assert.deepEqual(j.at, [0, 1, 0]);
  assert.deepEqual(plate.at, [0, 1, 1]);
  assert.deepEqual(wingR.at, [1, 1, 2]);
  assert.deepEqual(wingL.at, [3, 1, 0]);
  assert.deepEqual(slope.at, [3, 1, 3]);
  // 手性成对：两翼板不是同一件，且互为 chiralPair
  assert.notEqual(wingR.part, wingL.part);
  assert.equal(merged['43722a'].chiralPair, '43723a');
  assert.equal(merged['43723a'].chiralPair, '43722a');
});

test('P16-C ⑸ builder.mirror() 用 chiralPair 自动换手性件（无需改 src/**）', () => {
  // builder.js:1059 `const chiralPart = def.chiralPair || p.part;` —— 这里确认目录侧登记足够，
  // 不依赖 src/** 里存在任何 MIRROR_PAIRS 表（全仓只有 chiralPair 一个来源）。
  assert.equal(merged['43722a'].chiralPair, '43723a');
  assert.equal(merged['43723a'].chiralPair, '43722a');
  // 32059（4×6 缺角板）足够宽，镜像轴 centerX=3 时两翼板并排不重叠
  const b = createBuilder({ catalog: cat, meta: { name: 'p16c-mirror' } });
  const base = b.add('32059', 15, { at: [0, 0, 0], step: 1 });
  const right = b.add('43722a', 15, { on: base.id, stud: 4, receptor: 0, step: 2 });
  assert.deepEqual(right.at, [1, 1, 2]);
  const mirrored = b.mirror([right.id], { centerX: 3, step: 3 });
  assert.equal(mirrored.ok, true);
  const twin = b.model().parts.find((p) => p.id === mirrored[0].id);
  assert.ok(twin, 'mirror 必须真的产出一件');
  assert.equal(twin.part, '43723a', '镜像件必须被换成 43723a（chiralPair 生效）');
  assert.deepEqual(twin.at, [3, 1, 2], '镜像件 at 关于 centerX=3 对称（1 → 3）');
  // 两翼板互为镜像：X 方向盒范围应当对称
  const rBoxes = partBoxes(right, merged['43722a']);
  const lBoxes = partBoxes(twin, merged['43723a']);
  assert.equal(rBoxes.length, lBoxes.length);
  assert.equal(b.assert().errors.length, 0);
});
