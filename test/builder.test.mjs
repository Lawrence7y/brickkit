// builder（程序化搭建 API）与 snapPart 防错加固的测试：
// - 约 10 件小模型：叠砖 + 板上板 + on/stud 扣合（含 SNOT 侧装）
// - 故意制造 3D 穿模 → throw 且报出对方零件 id
// - snap 出的坐标与 partConnectors 凸点坐标一致
// - validate() 零错误零警告；save() JSON 往返一致
// - snapPart 加固：receptor 越界 throw；侧凸点上指定不兼容 up 仍 throw（审计 P2 负例）
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBuilder, planAutoSteps } from '../src/core/builder.js';
import { snapPart, partConnectors, rotatedSize, bom } from '../src/core/core.js';
import { analyzePartPositionSymmetry } from '../src/core/photo-convert.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const cat = {
  parts: readJSON('catalog/parts.json').parts,
  colors: readJSON('catalog/colors.json').colors,
};

/** 约 10 件的小模型：2×4 砖塔（叠砖 + 板上板）+ 87087 侧凸点砖（顶面 snap + 侧面 SNOT 侧装） */
function buildTower() {
  const b = createBuilder({ catalog: cat, meta: { name: '构建器测试塔', front: '+z' } });
  b.add('3001', 0, { at: [0, 0, 0], step: 1 });                  // p001 底砖
  b.add('3001', 0, { at: [0, 3, 0], step: 2 });                  // p002 叠砖
  b.add('3022', 4, { at: [0, 6, 0], step: 3 });                  // p003 板上板（2×2 板）
  b.add('3024', 14, { at: [0, 7, 0], step: 4 });                 // p004 1×1 板
  b.add('3710', 0, { at: [0, 8, 0], step: 5 });                  // p005 1×4 板（单点支撑悬挑）
  b.add('87087', 0, { at: [6, 0, 0], step: 1 });                 // p006 SNOT 侧凸点砖
  b.add('3024', 4, { on: 'p006', stud: 1, up: '+z', step: 2 });  // p007 侧面 SNOT 侧装（snap 自动算 at）
  b.add('3024', 4, { on: 'p006', stud: 0, step: 3 });            // p008 顶面 snap（默认 receptor 0）
  b.add('3023', 0, { at: [6, 4, 0], step: 3 });                  // p009 1×2 板
  b.add('3068b', 0, { at: [6, 5, 0], step: 4 });                 // p010 2×2 平板
  return b;
}

test('构建器：add 自动编号 p001 递增、model() 输出 format/meta/parts', () => {
  const b = buildTower();
  assert.equal(b.parts().length, 10);
  assert.deepEqual(b.parts().map((p) => p.id), ['p001', 'p002', 'p003', 'p004', 'p005', 'p006', 'p007', 'p008', 'p009', 'p010']);
  const m = b.model();
  assert.equal(m.format, 'brickbuild');
  assert.equal(m.meta.name, '构建器测试塔');
  assert.equal(m.parts.length, 10);
  // snap 侧装件：up 继承凸点朝向、snot 归零
  const p007 = b.parts().find((p) => p.id === 'p007');
  assert.equal(p007.up, '+z');
  assert.equal(p007.snot, 0);
});

test('snap 扣合坐标与 partConnectors 凸点坐标一致（顶面 + 侧面各一处）', () => {
  const b = buildTower();
  const def = (p) => cat.parts[p.part];
  const parent = b.parts().find((p) => p.id === 'p006');
  const sideStud = partConnectors(parent, def(parent)).studs[1];           // 1 号 = 侧面凸点
  const topStud = partConnectors(parent, def(parent)).studs[0];            // 0 号 = 顶面凸点
  for (const [childId, stud] of [['p007', sideStud], ['p008', topStud]]) {
    const child = b.parts().find((p) => p.id === childId);
    const rec = partConnectors(child, def(child)).receptors[0];
    assert.deepEqual(rec.pos, stud.pos, `${childId} 的底孔世界坐标应与父凸点完全重合`);
    assert.equal(rec.dir, stud.dir, `${childId} 的底孔朝向应与父凸点一致`);
  }
});

test('故意制造 3D 穿模：add 抛中文错误并报出对方零件 id；失败的 add 不消耗编号', () => {
  const b = buildTower();
  assert.throws(() => b.add('3024', 4, { at: [0, 1, 0], step: 9 }), (e) => /3D 穿模/.test(e.message) && /p001/.test(e.message));
  const p11 = b.add('3024', 4, { at: [20, 0, 0], step: 9 });
  assert.equal(p11.id, 'p011');
});

test('add 参数防错：on/at 互斥、缺失 at、未知编号、未知颜色、id 重复、父零件不存在', () => {
  const b = buildTower();
  assert.throws(() => b.add('3024', 4, { on: 'p006', at: [0, 0, 0] }), /不能再手动传 at/);
  assert.throws(() => b.add('3024', 4, {}), /必须显式传整数格坐标 at/);
  assert.throws(() => b.add('3024', 4, { at: [0, 0.5, 0] }), /3 个整数/);
  assert.throws(() => b.add('9999', 0, { at: [20, 0, 0] }), /9999/);
  assert.throws(() => b.add('3024', 999, { at: [20, 0, 0] }), /颜色代码 999/);
  assert.throws(() => b.add('3024', 4, { at: [20, 0, 0], id: 'p001' }), /id 重复：p001/);
  assert.throws(() => b.add('3024', 4, { on: 'nope' }), /父零件 nope 不存在/);
});

test('validate()：零错误；两簇结构只出 scattered-parts 警告（2026-11-01 默认门禁），allowScattered 后零警告', () => {
  const b = buildTower();
  b.setModule('p003', 'tower');
  b.setModule('p004', 'tower');
  const res = b.validate();
  assert.equal(res.ok, true);
  assert.deepEqual(res.errors, []);
  // buildTower 本来就是两簇：主塔 p001..p005 + 87087 SNOT 演示簇 p006..p010，中间没有任何扣合。
  // 2026-11-01 起默认要对「多连通块」说话（旧实现完全静默，见 test/connection-layer-fixes.test.mjs C3）。
  assert.deepEqual(res.warnings.map((w) => w.code), ['scattered-parts']);
  assert.deepEqual(res.warnings[0].parts.slice().sort(), ['p006', 'p007', 'p008', 'p009', 'p010']);
  assert.equal(res.stats.connectedComponents, 2);
  // 显式声明「这是两簇演示」后必须回到零警告（豁免通道可用）
  const allowed = b.validate({ allowScattered: true });
  assert.equal(allowed.ok, true);
  assert.deepEqual(allowed.warnings, []);
  const res2 = b.assert();
  assert.equal(res2.ok, true);
});

test('assert()：有 errors 即抛出并附错误明细（悬空零件负例）', () => {
  const b = createBuilder({ catalog: cat });
  b.add('3001', 0, { at: [0, 0, 0], step: 1 });
  b.add('3024', 4, { at: [50, 3, 0], step: 2 });   // 高层孤立板：add 三项检查不拦，validate 判悬空（地面层零件视为已落地）
  assert.throws(() => b.assert(), (e) => /assert 失败/.test(e.message) && /悬空/.test(e.message) && /p002/.test(e.message));
});

test('setModule 归属、remove 移除与找不到时报错', () => {
  const b = buildTower();
  b.setModule('p010', 'cap');
  assert.equal(b.parts().find((p) => p.id === 'p010').module, 'cap');
  const removed = b.remove('p010');
  assert.equal(removed.id, 'p010');
  assert.equal(b.parts().length, 9);
  assert.equal(b.parts().some((p) => p.id === 'p010'), false);
  assert.throws(() => b.remove('p010'), /找不到零件 p010/);
  assert.throws(() => b.setModule('p010', 'x'), /找不到零件 p010/);
});

test('move：整格平移成功；撞上其他零件时抛错并回滚', () => {
  const b = buildTower();
  assert.deepEqual(b.move('p010', [2, 0, 0]).at, [8, 5, 0]);
  assert.deepEqual(b.parts().find((p) => p.id === 'p010').at, [8, 5, 0]);
  assert.throws(() => b.move('p004', [0, -6, 0]), (e) => /3D 穿模/.test(e.message) && /p001/.test(e.message));
  assert.deepEqual(b.parts().find((p) => p.id === 'p004').at, [0, 7, 0], '碰撞的 move 应已回滚');
  assert.throws(() => b.move('p004', [0.5, 0, 0]), /3 个整数/);
});

test('save()：JSON 往返一致（deepEqual 解析结果与 model()）', () => {
  const b = buildTower();
  b.setModule('p010', 'cap');
  const file = path.join(os.tmpdir(), `brickkit-builder-test-${process.pid}-${Date.now()}.brick.json`);
  try {
    assert.equal(b.save(file), file);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(parsed, b.model());
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('snapPart 加固：receptor 越界抛中文错误（不再静默回退第 0 号），默认 0 行为保留', () => {
  const parent = { id: 'pA', part: '3001', at: [0, 0, 0] };
  const parentDef = cat.parts['3001'];
  const childDef = cat.parts['3024'];
  // 3024 只有 1 个底孔：旧实现会静默用第 0 号算出坐标
  assert.throws(() => snapPart(parent, parentDef, 0, { id: 'pB', part: '3024' }, childDef, 7), /没有第 7 号底孔/);
  // 默认 receptorIndex = 0 与显式 0 结果一致
  const ok = snapPart(parent, parentDef, 0, { id: 'pB', part: '3024' }, childDef);
  assert.deepEqual(ok.at, [0, 3, 0]);
  assert.deepEqual(snapPart(parent, parentDef, 0, { id: 'pB', part: '3024' }, childDef, 0).at, [0, 3, 0]);
});

test('snapPart 加固：侧凸点上指定不兼容 up 仍抛错（方向不匹配负例），方向一致时可正常 snap', () => {
  const parent = { id: 'pA', part: '87087', at: [0, 0, 0] };
  const parentDef = cat.parts['87087'];
  const childDef = cat.parts['3024'];
  // 87087 的 1 号是 +z 侧面凸点：子件 up 仍为 +y 时凸点/底孔朝向不匹配，旧实现会照样输出坐标
  assert.throws(
    () => snapPart(parent, parentDef, 1, { id: 'pB', part: '3024', up: '+y' }, childDef),
    (e) => /物理扣合/.test(e.message) && /pA/.test(e.message) && /pB/.test(e.message) && /\+z/.test(e.message) && /\+y/.test(e.message),
  );
  // up 与凸点朝向一致（+z）时同一点位可正常扣合（at[1]=0.5：底孔中心比底面高 1.25 片，凸点在 1.75 片）
  const ok = snapPart(parent, parentDef, 1, { id: 'pC', part: '3024', up: '+z' }, childDef);
  assert.deepEqual(ok.at, [0, 0.5, 1]);
});

// ------------------------------------------------------------------ orthoQuad / diagonalQuad / attachSnotCladding
// 这三个原语是「禁止手算三维坐标」红线的执行机构：四向/多层的坐标推导全部收进 builder。
// 下面按「坐标 → 旋转 → 对角镜像闭合」逐条钉死，任何一处符号或最小角点约定被改动都会立刻失败。

const sizeOf = (part, rot) => rotatedSize(cat.parts[part], rot);
const boxOf = (p) => {
  const [w, d] = sizeOf(p.part, p.rot || 0);
  return { x0: p.at[0], x1: p.at[0] + w, z0: p.at[2], z1: p.at[2] + d };
};
/** 绕竖直轴 (cx,cz) 逆时针转 90°（与 builder rot 的 +90° 同向）的包围盒变换 */
const rot90Box = (b, cx, cz) => ({
  x0: cx - (b.z1 - cz), x1: cx - (b.z0 - cz),
  z0: cz + (b.x0 - cx), z1: cz + (b.x1 - cx),
});
const nearBox = (a, b) => ['x0', 'x1', 'z0', 'z1'].every((k) => Math.abs(a[k] - b[k]) < 1e-9);
const byRot = (list) => new Map(list.map((p) => [(p.rot || 0) % 360, p]));

test('orthoQuad：偶数中心 center=5，四向 rot 依次 0/90/180/270，绕中心 90° 旋转严格闭合', () => {
  const b = createBuilder({ catalog: cat });
  const placed = b.orthoQuad('3622', 0, { at: [7, 0, 5], rot: 0, center: 5, step: 1 });
  assert.equal(placed.length, 4);
  assert.deepEqual(placed.map((p) => p.rot), [0, 90, 180, 270], 'rot 必须依次递增 90°');
  for (const p of placed) {
    assert.ok(p.at.every(Number.isInteger), `坐标必须全为整数格：${JSON.stringify(p.at)}`);
    assert.equal(p.at[1], 0, '四向都在同一层');
  }
  const map = byRot(placed);
  for (const rot of [0, 90, 180, 270]) {
    const cur = map.get(rot);
    const next = map.get((rot + 90) % 360);
    assert.ok(nearBox(rot90Box(boxOf(cur), 5, 5), boxOf(next)), `rot=${rot} 绕中心转 90° 后必须落在 rot=${(rot + 90) % 360} 的位置上`);
  }
  // 转满 360° 必须回到自身
  let bb = boxOf(map.get(0));
  for (let i = 0; i < 4; i++) bb = rot90Box(bb, 5, 5);
  assert.ok(nearBox(bb, boxOf(map.get(0))), '转满 360° 必须回到原位');
  assert.deepEqual(b.validate().errors, []);
});

test('orthoQuad：奇数中心 center=4.5（9 格跨度），坐标仍全为整数格且 90° 旋转闭合', () => {
  const b = createBuilder({ catalog: cat });
  // 9 格跨度 x,z ∈ [0,9)，中心 4.5；3622 在 rot=0 时 3×1
  const placed = b.orthoQuad('3622', 0, { at: [6, 0, 4], center: 4.5, step: 1 });
  assert.equal(placed.length, 4);
  for (const p of placed) {
    assert.ok(p.at.every(Number.isInteger), `半整数中心也必须产出整数格坐标：${JSON.stringify(p.at)}`);
  }
  assert.deepEqual(placed.map((p) => p.rot), [0, 90, 180, 270]);
  const map = byRot(placed);
  for (const rot of [0, 90, 180, 270]) {
    const cur = map.get(rot), next = map.get((rot + 90) % 360);
    assert.ok(nearBox(rot90Box(boxOf(cur), 4.5, 4.5), boxOf(next)), `center=4.5 时 rot=${rot} → ${(rot + 90) % 360} 的闭合被破坏`);
  }
  // 全部落在 9 格跨度内（不外溢超过半格）
  for (const p of placed) {
    const bx = boxOf(p);
    assert.ok(bx.x0 >= -0.5 && bx.x1 <= 9.5 && bx.z0 >= -0.5 && bx.z1 <= 9.5, `越出 9 格跨度：${JSON.stringify([p.at, bx])}`);
  }
  assert.deepEqual(b.validate().errors, []);
});

test('orthoQuad：基准件 rot 非 0 时，四向 rot 从基准角起算且包围盒仍严格闭合', () => {
  const b = createBuilder({ catalog: cat });
  const placed = b.orthoQuad('3622', 0, { at: [7, 0, 5], rot: 90, center: 5, step: 1 });
  assert.equal(placed.length, 4);
  assert.deepEqual(placed.map((p) => p.rot), [90, 180, 270, 0], '基准 rot=90 时四向应为 90/180/270/0');
  assert.deepEqual(placed[0].at, [7, 0, 5], '基准件 at 必须原样保留');
  const map = byRot(placed);
  for (const rot of [0, 90, 180, 270]) {
    const cur = map.get(rot), next = map.get((rot + 90) % 360);
    assert.ok(nearBox(rot90Box(boxOf(cur), 5, 5), boxOf(next)), `基准 rot=90 时 ${rot} → ${(rot + 90) % 360} 闭合被破坏`);
  }
  assert.deepEqual(b.validate().errors, []);
});

test('orthoQuad：非法入参（非整数 at / 未知零件 / 缺 at）抛中文错误', () => {
  const b = createBuilder({ catalog: cat });
  assert.throws(() => b.orthoQuad('3622', 0, { at: [7.5, 0, 5], center: 5 }), /整数格坐标/);
  assert.throws(() => b.orthoQuad('9999', 0, { at: [7, 0, 5], center: 5 }), /9999/);
  assert.throws(() => b.orthoQuad('3622', 0, {}), /整数格坐标/);
});

test('diagonalQuad：关于两条 45° 对角轴镜像闭合，且 -x/-z 负向臂的最小角点已内移', () => {
  const b = createBuilder({ catalog: cat });
  const W = sizeOf('3622', 0)[0];        // 3（沿 x）
  const D90 = sizeOf('3622', 90)[1];     // rot=90 时沿 z 的进深 = 3
  const placed = b.diagonalQuad('3622', 0, { at: [7, 0, 5], center: 5, step: 1 });
  assert.equal(placed.length, 4);
  assert.deepEqual(placed.map((p) => p.rot), [0, 0, 90, 90], '对角四向只有两种旋转（0 与 90）');
  const cx = 5, cz = 5;
  const bx = placed.map((p) => ({ p, ...boxOf(p) }));
  // 用「延伸到哪个方向」判定四臂（对角布置下 +x 与 +z 臂同处 (+x,+z) 象限，不能按象限归类）
  const find = (pred) => {
    const hit = bx.filter(pred);
    assert.equal(hit.length, 1, `每个方向应恰好 1 件：${JSON.stringify(bx.map((q) => [q.p.at, q.p.rot]))}`);
    return hit[0];
  };
  const isRot = (q, deg) => ((q.p.rot || 0) % 180) === deg;
  const px = find((q) => isRot(q, 0) && q.x0 >= cx);     // +x 臂：rot 0、在外侧
  const nx = find((q) => isRot(q, 0) && q.x1 <= cx);     // -x 臂：rot 0、在内侧反方向
  const pz = find((q) => isRot(q, 90) && q.z0 >= cz);    // +z 臂：rot 90、在外侧
  const nz = find((q) => isRot(q, 90) && q.z1 <= cz);    // -z 臂：rot 90、在内侧反方向

  // 主轴 x-cx = z-cz：(x,z) → (cx+(z-cz), cz+(x-cx))，用真实包围盒（含 w/d）校验
  const reflMain = (q) => ({ x0: cx + (q.z0 - cz), x1: cx + (q.z1 - cz), z0: cz + (q.x0 - cx), z1: cz + (q.x1 - cx) });
  // 副轴 x+z = cx+cz：(x,z) → (cx-(z-cz), cz-(x-cx))，包围盒的 x/z 端点交叉映射
  const reflAnti = (q) => ({ x0: cx - (q.z1 - cz), x1: cx - (q.z0 - cz), z0: cz - (q.x1 - cx), z1: cz - (q.x0 - cx) });
  assert.ok(nearBox(reflMain(px), pz), `+z 臂应是 +x 臂关于主轴 x-cx=z-cz 的镜像：${JSON.stringify(pz)} vs ${JSON.stringify(reflMain(px))}`);
  assert.ok(nearBox(reflMain(nx), nz), '-z 臂应是 -x 臂关于主轴的镜像');
  assert.ok(nearBox(reflAnti(px), nz), `-z 臂应是 +x 臂关于副轴 x+z=10 的镜像：${JSON.stringify(nz)} vs ${JSON.stringify(reflAnti(px))}`);
  assert.ok(nearBox(reflAnti(nx), pz), '+z 臂应是 -x 臂关于副轴的镜像');

  // 负向起点陷阱：at 恒为最小角点，-x/-z 方向缩短零件时 at 必须内移一个零件尺寸
  assert.equal(nx.p.at[0], 2 * cx - px.p.at[0] - W, `-x 臂 at[0] 必须内移一个零件宽度（w=${W}）`);
  assert.notEqual(nx.p.at[0], 2 * cx - px.p.at[0], '-x 臂 at[0] 不能写成 +x 臂 at[0] 的直接镜像');
  assert.equal(pz.p.at[0], cx + (px.p.at[2] - cz), '+z 臂 at[0] 由 +x 臂的 z 推导');
  assert.equal(nz.p.at[2], 2 * cz - pz.p.at[2] - D90, `-z 臂 at[2] 必须内移 rot=90 的进深（${D90}）`);
  assert.notEqual(nz.p.at[2], 2 * cz - pz.p.at[2], '-z 臂 at[2] 不能写成 +z 臂 at[2] 的直接镜像');

  // 四臂外端到中心的距离一致（负向臂长度没被吃掉）
  const reach = (q) => Math.max(Math.abs(q.x0 - cx), Math.abs(q.x1 - cx), Math.abs(q.z0 - cz), Math.abs(q.z1 - cz));
  const dists = bx.map(reach);
  assert.ok(dists.every((d) => Math.abs(d - dists[0]) < 1e-9), `四臂外端距中心必须一致：${JSON.stringify(dists)}`);
  assert.deepEqual(b.validate().errors, []);
});

test('attachSnotCladding：11211 两层侧装，第一层 snot=0 第二层 snot=1，validate 零碰撞零悬空', () => {
  const b = createBuilder({ catalog: cat });
  const core = b.add('11211', 0, { at: [0, 0, 0], step: 1 });
  const res = b.attachSnotCladding(core.id, [
    { part: '3023', color: 4 },
    { part: '3023', color: 4 },
  ], { dir: '+z', step: 2 });
  assert.equal(res.length, 2);
  assert.deepEqual(res.map((r) => r.snot), [0, 1], '层号即 snot：第一层 0、第二层 1');
  assert.deepEqual(res.map((r) => r.dir), ['+z', '+z']);

  const parts = b.parts();
  const layer1 = parts.find((p) => p.id === res[0].parts[0]);
  const layer2 = parts.find((p) => p.id === res[1].parts[0]);
  assert.equal(layer1.snot, 0, '直接扣在侧凸点砖上的第一层必须 snot=0');
  assert.equal(layer2.snot, 1, '叠在第一层凸点上的第二层必须 snot=1');
  assert.equal(layer1.up, '+z');
  assert.equal(layer2.up, '+z');
  // 第一层与核心砖真实扣合（底孔世界坐标 = 凸点世界坐标）
  const coreConn = partConnectors(core, cat.parts[core.part]);
  const stud = coreConn.studs[layer1.snap.stud];
  const l1Conn = partConnectors(layer1, cat.parts[layer1.part]);
  assert.deepEqual(l1Conn.receptors[layer1.snap.receptor].pos, stud.pos, '第一层底孔必须与 11211 侧凸点重合');
  assert.equal(layer1.snap.on, core.id);
  // 第二层扣在第一层上（父子关系逐层外推）
  assert.equal(layer2.snap.on, layer1.id);

  const v = b.validate();
  assert.deepEqual(v.errors, [], `零碰撞零悬空：${JSON.stringify(v.errors)}`);
  assert.deepEqual(v.warnings.filter((w) => w.code !== 'scattered-parts'), [], '不应有碰撞/支撑类告警');
});

test('attachSnotCladding：核心砖没有侧凸点时抛中文错误（3001），方向不存在与空 layers 也报错', () => {
  const b = createBuilder({ catalog: cat });
  b.add('3001', 0, { at: [0, 0, 0], step: 1 });
  assert.throws(
    () => b.attachSnotCladding('p001', [{ part: '3023', color: 4 }]),
    (e) => /没有侧凸点/.test(e.message) && /11211/.test(e.message),
  );
  // 87087 只有 +z 侧凸点：显式要 +x 必须报错并列出可用方向
  const b2 = createBuilder({ catalog: cat });
  b2.add('87087', 0, { at: [0, 0, 0], step: 1 });
  assert.throws(
    () => b2.attachSnotCladding('p001', [{ part: '3023', color: 4 }], { dir: '+x' }),
    (e) => /\+x 方向没有侧凸点/.test(e.message) && /\+z/.test(e.message),
  );
  // 空 layers 也要拒绝
  const b3 = createBuilder({ catalog: cat });
  b3.add('11211', 0, { at: [0, 0, 0], step: 1 });
  assert.throws(() => b3.attachSnotCladding('p001', []), /至少要有 1 层/);
});

// ------------------------------------------------------------------ autoStep（自动分步）
// 三条准则各自钉一条断言：① 支撑拓扑（step-order 归零）② 对称族同一步 ③ 子组件独立成步。
// 另加两条「不许偷偷改别的字段」的守卫：force:false 不动精细分步、重排后除 step 外逐字段深比较。

const readJSONRel = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

test('autoStep：子件 step 早于父件（违序模型）重排后 step-order 归零', () => {
  const b = createBuilder({ catalog: cat });
  const base = b.add('3001', 0, { at: [0, 0, 0], step: 5 });     // 底座却排在第 5 步
  b.add('3001', 0, { on: base.id, stud: 0, step: 1 });           // 叠在上面的砖反而第 1 步
  b.add('3001', 0, { on: 'p002', stud: 0, step: 3 });            // 第三层第 3 步
  const before = b.validate().warnings.filter((w) => w.code === 'step-order');
  assert.ok(before.length > 0, `构造的模型必须先真的违反 step-order：${JSON.stringify(before)}`);

  const res = b.autoStep({ force: true });
  assert.equal(res.stepOrderWarnings, 0);
  const after = b.validate().warnings.filter((w) => w.code === 'step-order');
  assert.deepEqual(after, [], '重排后不允许还剩 step-order 警告');
  // 支撑链必须严格递增：底 < 第二层 < 第三层
  const s = new Map(b.parts().map((p) => [p.id, p.step]));
  assert.ok(s.get('p001') < s.get('p002') && s.get('p002') < s.get('p003'), `支撑链步号必须递增：${JSON.stringify([...s])}`);
});

test('autoStep：diagonalQuad(step=2) 的 4 件重排后仍在同一步', () => {
  const b = createBuilder({ catalog: cat });
  b.add('3001', 0, { at: [0, 0, 0], step: 1 });
  const quad = b.diagonalQuad('3622', 0, { at: [7, 0, 5], center: 5, step: 2 });
  assert.equal(quad.length, 4);
  b.autoStep({ force: true });
  const steps = new Set(quad.map((p) => b.parts().find((q) => q.id === p.id).step));
  assert.equal(steps.size, 1, `对角对称四件必须整族留在同一步，实际：${JSON.stringify([...steps])}`);
  // 该步件数不超过 maxPerStep
  const only = [...steps][0];
  const n = b.parts().filter((p) => p.step === only).length;
  assert.ok(n >= 4 && n <= 8, `同一步件数应在 4~8 之间：${n}`);
});

test('autoStep：每步零件数 ≤ maxPerStep（含 maxPerStep=3 的紧约束）', () => {
  for (const maxPerStep of [8, 3, 1]) {
    const b = createBuilder({ catalog: cat });
    // 24 件同款同层正方形铺底：会触发「同 (part, color, 层) 按邻近链切块」
    let n = 0;
    for (let x = 0; x < 6; x++) for (let z = 0; z < 4; z++) b.add('3024', 4, { at: [x * 2, 0, z * 2], step: ++n });
    b.autoStep({ force: true, maxPerStep });
    const counts = new Map();
    for (const p of b.parts()) counts.set(p.step, (counts.get(p.step) || 0) + 1);
    for (const [step, c] of counts) assert.ok(c <= maxPerStep, `maxPerStep=${maxPerStep} 时第 ${step} 步有 ${c} 件`);
    assert.equal(b.validate().warnings.filter((w) => w.code === 'step-order').length, 0);
  }
});

test('autoStep：force=false（默认）不动既有精细分步 —— cottage 逐件 step 与 steps[] 原样相等', () => {
  const model = readJSONRel('examples/cottage.brick.json');
  const before = model.parts.map((p) => p.step);
  const res = planAutoSteps(model, cat, {});                    // 默认 force=false
  assert.equal(res.changed, 0, '默认不得改变任何零件的 step');
  assert.deepEqual(res.model.parts.map((p) => p.step), before);
  assert.deepEqual(res.model.steps, model.steps, 'steps[] 必须原样保留（含 title/note/attach）');
  assert.equal(res.stepOrderWarnings, 0);
  // force=true 才重排
  const forced = planAutoSteps(model, cat, { force: true });
  assert.ok(forced.changed > 0, 'force:true 必须真的重排');
});

test('autoStep：重排后 bom / parts.length / at / rot / color / module / evidence 逐件深比较不变', () => {
  for (const rel of ['examples/mecha.brick.json', 'examples/lantern.reconstructed.v10.brick.json']) {
    const model = readJSONRel(rel);
    const res = planAutoSteps(model, cat, { force: true });
    assert.equal(res.model.parts.length, model.parts.length, `${rel}：零件数不得变化`);
    assert.deepEqual(bom(res.model, { parts: cat.parts, colors: cat.colors }).map((r) => [r.part, r.color, r.qty]),
      bom(model, { parts: cat.parts, colors: cat.colors }).map((r) => [r.part, r.color, r.qty]), `${rel}：BOM 必须逐项不变`);
    for (let i = 0; i < model.parts.length; i++) {
      const a = { ...model.parts[i] }, b = { ...res.model.parts[i] };
      delete a.step; delete b.step;
      assert.deepEqual(b, a, `${rel} 第 ${i} 件（${model.parts[i].id}）除 step 外不得有任何改动`);
    }
    // 顶层非 parts/steps 字段逐项保留
    for (const k of Object.keys(model)) {
      if (k === 'parts' || k === 'steps') continue;
      assert.deepEqual(res.model[k], model[k], `${rel} 顶层字段 ${k} 不得改动`);
    }
  }
});

test('autoStep：子组件（mecha head）内部步骤全部早于 attach 步，attach 步不含零件', () => {
  const model = readJSONRel('examples/mecha.brick.json');
  const res = planAutoSteps(model, cat, { force: true });
  const attach = res.model.steps.find((s) => s.attach === 'head');
  assert.ok(attach, '机械头部子组件必须有装配步');
  const headIds = new Set(res.model.parts.filter((p) => p.module === 'head').map((p) => p.id));
  assert.ok(headIds.size > 0, 'head 模块应有零件');
  for (const id of headIds) {
    assert.ok(res.stepOf.get(id) < attach.n, `${id} 的 step 必须早于 attach 步 ${attach.n}`);
  }
  assert.deepEqual(res.model.steps.find((s) => s.n === attach.n).parts, undefined, 'attach 步不该挂零件');
  assert.equal(res.stepOrderWarnings, 0);
});

test('autoStep：builder.autoStep() 会把 steps[] 写进 model()，无子组件的模型也能产出 steps', () => {
  const b = createBuilder({ catalog: cat });
  b.add('3001', 0, { at: [0, 0, 0], step: 1 });
  b.add('3001', 0, { at: [0, 3, 0], step: 2 });
  b.add('3024', 4, { at: [0, 6, 0], step: 3 });
  const m0 = b.model();
  assert.equal(m0.steps, undefined, '没调用 autoStep 前不带 steps 字段（旧行为）');
  const r = b.autoStep({ force: true });
  const m = b.model();
  assert.ok(Array.isArray(m.steps) && m.steps.length === r.steps, 'autoStep 后 model().steps 必须存在');
  for (const s of m.steps) {
    assert.ok(Number.isInteger(s.n) && typeof s.title === 'string');
  }
  // steps[] 覆盖每个零件步号（validate 的 step-undefined 才不会出现）
  const nums = new Set(m.steps.map((s) => s.n));
  for (const p of m.parts) assert.ok(nums.has(p.step), `${p.id} 的第 ${p.step} 步缺少 steps[] 定义`);
  assert.equal(b.validate().warnings.filter((w) => w.code === 'step-order').length, 0);
});


// ------------------------------------------------------------------ alternatingCore / interlockedCross（P5 错缝咬合原语）
//
// 验收目标（全部可执行、不靠肉眼）：
//   A. alternatingCore 任意 w×d × h∈{3,1} 铺满：体素覆盖 == 面积×h、零重叠、validate 零错误；
//      parity 0/1 的主方向确实不同（按零件 rot 断言）。
//   B. interlockedCross 两模式交替：penetrate + cap 两层后零 overlap / 零 floating、
//      不加任何立柱也与中心核连通、45° 对角双轴镜像闭合、且确实存在跨缝件。
//   C. autoStep 不拆散：同一次调用的零件重排后仍留在一个原子组里（maxPerStep 也不切）。
//   D. 边界与错误：armLength ≤ 0、奇数核 + armWidth=2、非法 mode、缺件目录 → 中文错误。

const cellKeysOf = (parts, catalog, y) => {
  const out = new Map();
  let overlap = 0;
  for (const p of parts) {
    if (p.at[1] !== y) continue;
    const def = catalog.parts[p.part];
    const [w, d] = (p.rot || 0) % 180 === 0 ? def.size : [def.size[1], def.size[0]];
    for (let x = p.at[0]; x < p.at[0] + w; x++) {
      for (let z = p.at[2]; z < p.at[2] + d; z++) {
        const k = `${x},${z}`;
        if (out.has(k)) overlap++;
        out.set(k, p.id);
      }
    }
  }
  return { cells: out, overlap };
};

test('alternatingCore：4×4 / 5×4 / 6×5 / 3×3 × h∈{3,1} 全部铺满（无空洞、零重叠、validate 零错误）', () => {
  for (const [w, d] of [[4, 4], [5, 4], [6, 5], [3, 3]]) {
    for (const h of [3, 1]) {
      for (const parity of [0, 1]) {
        const b = createBuilder({ catalog: cat });
        const layer = b.alternatingCore(4, { x0: 2, z0: 3, w, d, y: 0, h, parity, step: 1 });
        assert.ok(layer.length > 0, `${w}×${d} h=${h} parity=${parity}：必须至少放下 1 件`);
        const { cells, overlap } = cellKeysOf(layer, cat, 0);
        const expect = new Set();
        for (let x = 2; x < 2 + w; x++) for (let z = 3; z < 3 + d; z++) expect.add(`${x},${z}`);
        assert.equal(overlap, 0, `${w}×${d} h=${h} parity=${parity}：同一层内不得有零件重叠`);
        assert.equal(cells.size, w * d, `${w}×${d} h=${h} parity=${parity}：覆盖格数必须等于矩形面积`);
        for (const k of expect) assert.ok(cells.has(k), `${w}×${d} h=${h} parity=${parity}：格 ${k} 有空洞`);
        // 所有件的层厚必须与 h 一致（3=砖 / 1=板）
        for (const p of layer) assert.equal(cat.parts[p.part].h, h, `${p.id}（${p.part}）层厚应为 ${h}`);
        // 只有 h=3 的砖才有「以板代砖」风险；这里逐件核对真实目录厚度
        const v = b.validate();
        assert.deepEqual(v.errors, [], `${w}×${d} h=${h} parity=${parity}：validate 必须零错误`);
      }
    }
  }
});

test('alternatingCore：parity 0 长边沿 X（rot=0），parity 1 长边沿 Z（rot=90）；相邻两层主方向不同', () => {
  const b = createBuilder({ catalog: cat });
  const even = b.alternatingCore(4, { x0: 0, z0: 0, w: 6, d: 5, y: 0, h: 3, parity: 0, step: 1 });
  const odd = b.alternatingCore(4, { x0: 0, z0: 0, w: 6, d: 5, y: 3, h: 3, parity: 1, step: 2 });
  assert.ok(even.every((p) => p.rot === 0), `parity=0 的件必须全部 rot=0，实际：${JSON.stringify(even.map((p) => p.rot))}`);
  assert.ok(odd.every((p) => p.rot === 90), `parity=1 的件必须全部 rot=90，实际：${JSON.stringify(odd.map((p) => p.rot))}`);
  // 主方向不同 → 至少有一件在两层里的朝向不同（不是「同样的铺法平移一层」）
  assert.notEqual(even[0].rot, odd[0].rot);
  // 两层叠起来仍是零穿模（上下层错缝）
  const v = b.validate();
  assert.deepEqual(v.errors, [], `错缝两层叠放不得穿模：${JSON.stringify(v.errors)}`);
});

test('alternatingCore：错误入参抛中文错误（h=2 / w=0 / 非整数 x0 / 非整数 parity）', () => {
  const b = createBuilder({ catalog: cat });
  assert.throws(() => b.alternatingCore(4, { x0: 0, z0: 0, w: 4, d: 4, y: 0, h: 2 }), /h 只能是 3（砖）或 1（板）/);
  assert.throws(() => b.alternatingCore(4, { x0: 0, z0: 0, w: 0, d: 4, y: 0 }), /w \/ d 必须是 ≥1 的整数格/);
  assert.throws(() => b.alternatingCore(4, { x0: 0.5, z0: 0, w: 4, d: 4, y: 0 }), /x0 \/ z0 必须是整数格坐标/);
  assert.throws(() => b.alternatingCore(4, { x0: 0, z0: 0, w: 4, d: 4, y: 0, parity: 0.5 }), /parity 必须是整数/);
  assert.throws(() => b.alternatingCore(4, { x0: 0, z0: 0, w: 4, d: 4, y: 0.5 }), /y 必须是整数片层号/);
  assert.throws(() => b.alternatingCore(999, { x0: 0, z0: 0, w: 4, d: 4, y: 0 }), /颜色代码 999/);
});

// ---------------------------- interlockedCross

/** 目录里剔除指定零件后的 catalog（模拟「编目缺件」） */
const catWithout = (partNos) => {
  const parts = { ...cat.parts };
  for (const n of partNos) delete parts[n];
  return { parts, colors: cat.colors };
};

const interlockBoxOf = (p) => {
  const def = cat.parts[p.part];
  const [w, d] = (p.rot || 0) % 180 === 0 ? def.size : [def.size[1], def.size[0]];
  return { x0: p.at[0], x1: p.at[0] + w, z0: p.at[2], z1: p.at[2] + d };
};

test('interlockedCross penetrate：armLength=2 的四向几何与任务书坐标表逐件一致（臂总长 = armLength + 1）', () => {
  const b = createBuilder({ catalog: cat });
  const placed = b.interlockedCross({ coreColor: 4, armColor: 14 }, {
    center: 5, coreSize: 4, armLength: 2, armWidth: 1, y: 0, mode: 'penetrate', step: 1,
  });
  const arms = placed.filter((p) => p.color === 14);
  assert.equal(arms.length, 4, `四条外臂各 1 件，实际：${JSON.stringify(arms.map((p) => [p.at, p.rot]))}`);
  // 臂总长 = armLength + 1 = 3，全部用 1×3 砖 3622
  assert.ok(arms.every((p) => p.part === '3622'), `armLength=2 的穿透臂应为 3 格长件 3622：${JSON.stringify(arms.map((p) => p.part))}`);
  const bx = arms.map((p) => ({ p, ...interlockBoxOf(p) }));
  const findBox = (x0, z0) => {
    const hit = bx.filter((q) => q.x0 === x0 && q.z0 === z0);
    assert.equal(hit.length, 1, `应恰好有 1 件在 (${x0}, ${z0})，实际 ${JSON.stringify(bx.map((q) => [q.x0, q.z0]))}`);
    return hit[0];
  };
  // 任务书坐标表：+x [6,9)×[5,6)、-x [1,4)×[4,5)、+z [5,6)×[6,9)、-z [4,5)×[1,4)
  const px = findBox(6, 5);
  const nx = findBox(1, 4);
  const pz = findBox(5, 6);
  const nz = findBox(4, 1);
  for (const [name, q, x0, x1, z0, z1] of [
    ['+x', px, 6, 9, 5, 6], ['-x', nx, 1, 4, 4, 5],
    ['+z', pz, 5, 6, 6, 9], ['-z', nz, 4, 5, 1, 4],
  ]) {
    assert.deepEqual([q.x0, q.x1, q.z0, q.z1], [x0, x1, z0, z1], `${name} 臂包围盒应为 [${x0},${x1})×[${z0},${z1})`);
  }
  // 穿芯 1 格：+x 臂左端 6 < 核右边界 7
  assert.ok(px.x0 < 7 && px.x1 > 7, `+x 臂必须跨过核右边界 x=7（穿芯 1 格）：[${px.x0}, ${px.x1})`);
  // 两条 45° 对角轴严格镜像
  const reflMain = (q) => ({ x0: 5 + (q.z0 - 5), x1: 5 + (q.z1 - 5), z0: 5 + (q.x0 - 5), z1: 5 + (q.x1 - 5) });
  const reflAnti = (q) => ({ x0: 5 - (q.z1 - 5), x1: 5 - (q.z0 - 5), z0: 5 - (q.x1 - 5), z1: 5 - (q.x0 - 5) });
  assert.deepEqual(reflMain(px), { x0: pz.x0, x1: pz.x1, z0: pz.z0, z1: pz.z1 }, '+z 臂应是 +x 臂关于 x−cx=z−cz 的镜像');
  assert.deepEqual(reflMain(nx), { x0: nz.x0, x1: nz.x1, z0: nz.z0, z1: nz.z1 }, '-z 臂应是 -x 臂关于主轴的镜像');
  assert.deepEqual(reflAnti(px), { x0: nz.x0, x1: nz.x1, z0: nz.z0, z1: nz.z1 }, '-z 臂应是 +x 臂关于 x+z=10 的镜像');
  assert.deepEqual(reflAnti(nx), { x0: pz.x0, x1: pz.x1, z0: pz.z0, z1: pz.z1 }, '+z 臂应是 -x 臂关于副轴的镜像');
  // 核内：核 [3,7)² 扣掉 4 个穿芯格位后剩 12 格，必须被核色件严丝合缝填满
  const core = placed.filter((p) => p.color === 4);
  assert.ok(core.length > 0, '核内必须有补缝件');
  const coreCells = new Map();
  for (const p of core) {
    const q = interlockBoxOf(p);
    for (let x = q.x0; x < q.x1; x++) for (let z = q.z0; z < q.z1; z++) {
      const k = `${x},${z}`;
      assert.ok(!coreCells.has(k), `核内补缝件在 ${k} 重叠：${coreCells.get(k)} 与 ${p.id}`);
      coreCells.set(k, p.id);
    }
  }
  const expected = [];
  const armBoxes = [px, nx, pz, nz].map((q) => ({ x0: q.x0, x1: q.x1, z0: q.z0, z1: q.z1 }));
  for (let x = 3; x < 7; x++) for (let z = 3; z < 7; z++) {
    const insideArm = armBoxes.some((q) => x >= q.x0 && x < q.x1 && z >= q.z0 && z < q.z1);
    if (!insideArm) expected.push(`${x},${z}`);
  }
  assert.equal(expected.length, 12, `核 [3,7)² 扣掉 4 个穿芯格位应剩 12 格，实际 ${expected.length}`);
  for (const k of expected) assert.ok(coreCells.has(k), `核内格 ${k} 有空洞`);
  assert.equal(coreCells.size, 12, `核内补缝格数应为 12，实际 ${coreCells.size}`);
  assert.deepEqual(b.validate().errors, [], 'penetrate 层必须零穿模零悬空');
});

test('interlockedCross cap：中心核用完整 2×4 大砖压缝，核外四臂用 diagonalQuad 向核外挑出', () => {
  const b = createBuilder({ catalog: cat });
  const placed = b.interlockedCross({ coreColor: 4, armColor: 14 }, {
    center: 5, coreSize: 4, armLength: 2, armWidth: 1, y: 0, mode: 'cap', step: 1,
  });
  const core = placed.filter((p) => p.color === 4);
  // 4×4 核：两块 2×4（3001）铺满，不能是薄板
  assert.equal(core.length, 2, `4×4 核应由 2 块 2×4 铺成，实际 ${core.length} 件`);
  for (const p of core) {
    assert.equal(p.part, '3001', 'cap 中心压缝必须用 2×4 大砖 3001（不是薄板）');
    assert.equal(cat.parts[p.part].h, 3, '中心压缝件层厚必须是 3 片');
  }
  const coreCells = new Set();
  for (const p of core) {
    const q = interlockBoxOf(p);
    for (let x = q.x0; x < q.x1; x++) for (let z = q.z0; z < q.z1; z++) coreCells.add(`${x},${z}`);
  }
  assert.equal(coreCells.size, 16, 'cap 层中心核必须铺满 4×4 = 16 格');
  // 核外四臂：4 件，全部落在核外（不穿芯）
  const arms = placed.filter((p) => p.color === 14);
  assert.equal(arms.length, 4, `cap 层核外应恰好四条臂，实际 ${arms.length}`);
  for (const p of arms) {
    const q = interlockBoxOf(p);
    const overlapsCore = q.x0 < 7 && q.x1 > 3 && q.z0 < 7 && q.z1 > 3;
    assert.equal(overlapsCore, false, `${p.id} 是核外臂，不得压进核 [3,7)²：${JSON.stringify(q)}`);
  }
  // 臂长就是 armLength（不穿芯），四向关于两条对角轴闭合
  const bx = arms.map((p) => ({ p, ...interlockBoxOf(p) }));
  const px = bx.find((q) => q.x0 === 7 && q.z0 === 5);
  assert.ok(px, `+x 臂应从核右边界 x=7 起、z=5：${JSON.stringify(bx.map((q) => [q.x0, q.z0]))}`);
  assert.equal(px.x1 - px.x0, 2, `cap 层臂长应等于 armLength=2，实际 ${px.x1 - px.x0}`);
  const reflMain = (q) => ({ x0: 5 + (q.z0 - 5), x1: 5 + (q.z1 - 5), z0: 5 + (q.x0 - 5), z1: 5 + (q.x1 - 5) });
  const pz = bx.find((q) => q.z0 === 7 && q.x0 === 5);
  assert.ok(pz, '+z 臂应存在');
  assert.deepEqual(reflMain(px), { x0: pz.x0, x1: pz.x1, z0: pz.z0, z1: pz.z1 }, 'cap 层四臂同样必须对角镜像闭合');
  assert.deepEqual(b.validate().errors, [], 'cap 层必须零穿模零悬空');
});

test('interlockedCross 双层咬合：penetrate(armLength:3) + cap(armLength:2) → ok、零 overlap/floating、无立柱连通、对角对称 1.0、存在跨缝件', () => {
  const b = createBuilder({ catalog: cat, meta: { name: 'P5 咬合验收', front: '+z' } });
  const pen = b.interlockedCross({ coreColor: 4, armColor: 14 }, {
    center: 5, coreSize: 4, armLength: 3, armWidth: 1, y: 0, mode: 'penetrate', step: 1,
  });
  const cap = b.interlockedCross({ coreColor: 4, armColor: 14 }, {
    center: 5, coreSize: 4, armLength: 2, armWidth: 1, y: 3, mode: 'cap', step: 2,
  });
  assert.ok(pen.length >= 8 && cap.length >= 6, `两层件数应足够：pen=${pen.length} cap=${cap.length}`);

  const v = b.validate();
  assert.equal(v.ok, true, `validate 必须 ok：${JSON.stringify(v.errors)}`);
  assert.deepEqual(v.errors, [], '零错误（无 overlap / floating）');
  assert.deepEqual(v.errors.filter((e) => e.code === 'overlap'), [], '不得有穿模');
  assert.deepEqual(v.errors.filter((e) => e.code === 'floating'), [], '不得有悬空');
  // 不加任何立柱：整模型仍必须单一连通块
  assert.equal(v.stats.connectedComponents, 1, `无立柱时两条臂+核必须已连成单一刚体，实际 ${v.stats.connectedComponents} 块`);

  const model = b.model();
  const sym = analyzePartPositionSymmetry(model, cat);
  assert.equal(sym.symDiag1, 1, `n×n 对角轴 1 对称度必须为 1：${JSON.stringify(sym)}`);
  assert.equal(sym.symDiag2, 1, `n×n 对角轴 2 对称度必须为 1：${JSON.stringify(sym)}`);
  assert.equal(sym.isPinwheelOffset, false, `不得判为风车状偏置：${JSON.stringify(sym)}`);
  assert.equal(sym.hasHorizontalAsymmetry, false, `不得判为水平不对称：${JSON.stringify(sym)}`);
  assert.deepEqual(sym.asymmetricParts, [], '不应有偏置零件');

  // 关键：跨缝件必须真实存在 —— 核 [3,7)²，零件横跨 x=3/x=7 或 z=3/z=7 四条核边界之一
  const crossesCore = (p) => {
    const q = interlockBoxOf(p);
    const inZ = q.z0 < 7 && q.z1 > 3;
    const inX = q.x0 < 7 && q.x1 > 3;
    const xCross = (q.x0 < 3 && q.x1 > 3) || (q.x0 < 7 && q.x1 > 7);
    const zCross = (q.z0 < 3 && q.z1 > 3) || (q.z0 < 7 && q.z1 > 7);
    return (xCross && inZ) || (zCross && inX);
  };
  const crossers = model.parts.filter(crossesCore);
  assert.ok(crossers.length >= 1, `必须存在横跨核边界的零件（咬合的真实证据），实际：${JSON.stringify(model.parts.map((p) => [p.id, p.part, p.at]))}`);
  // penetrate 层：四条穿芯臂每条都跨核边界（这是「穿芯」的定义）
  const penIds = new Set(pen.map((p) => p.id));
  const penCrossers = crossers.filter((p) => penIds.has(p.id));
  assert.equal(penCrossers.length, 4, `penetrate 层四条穿芯臂必须各自跨过一条核边界，实际 ${penCrossers.length}：${JSON.stringify(model.parts.map((p) => [p.id, p.part, p.at]))}`);
  // cap 层：压缝大砖必须压在下一层穿芯臂伸进核内的端头上 —— 同一核内格上下两层归属不同零件
  const capIds = new Set(cap.map((p) => p.id));
  const cellOwner = (y, x, z) => {
    for (const p of model.parts.filter((q) => q.at[1] === y)) {
      const q = interlockBoxOf(p);
      if (x >= q.x0 && x < q.x1 && z >= q.z0 && z < q.z1) return p;
    }
    return null;
  };
  // 四条穿芯臂伸入核内的那一格（由 penetrate 层的核边界推导：臂端在核内 1 格）
  const armInnerCells = [[6, 5], [3, 4], [5, 6], [4, 3]];
  for (const [x, z] of armInnerCells) {
    const below = cellOwner(0, x, z), above = cellOwner(3, x, z);
    assert.ok(below && penIds.has(below.id), `穿芯格 (${x},${z}) 的下层必须是 penetrate 层零件，实际 ${below?.id}/${below?.part}`);
    assert.ok(above && capIds.has(above.id), `穿芯格 (${x},${z}) 的上层必须是 cap 层压缝件，实际 ${above?.id}/${above?.part}`);
    assert.notEqual(below.id, above.id, `穿芯格 (${x},${z}) 上下两层必须由**不同零件**覆盖（否则就是垂直通缝，不是咬合）`);
  }
});

test('interlockedCross：penetrate 层体素精确覆盖（核 + 四臂，零空洞零多余格）', () => {
  for (const cfg of [
    { armLength: 2, armWidth: 1, coreSize: 4 },
    { armLength: 3, armWidth: 1, coreSize: 4 },
    { armLength: 2, armWidth: 2, coreSize: 4 },
    { armLength: 3, armWidth: 2, coreSize: 6 },
  ]) {
    const b = createBuilder({ catalog: cat });
    b.interlockedCross(4, { ...cfg, center: 5, y: 0, mode: 'penetrate', step: 1 });
    const { cells, overlap } = cellKeysOf(b.parts(), cat, 0);
    assert.equal(overlap, 0, `${JSON.stringify(cfg)}：同层零件不得重叠`);
    const { coreSize, armLength, armWidth } = cfg;
    const hs = coreSize / 2, x0c = 5 - hs, x1c = 5 + hs, z0c = 5 - hs, z1c = 5 + hs;
    const expected = new Set();
    for (let x = x0c; x < x1c; x++) for (let z = z0c; z < z1c; z++) expected.add(`${x},${z}`);
    const armZ = armWidth === 1 ? 5 : 5 - armWidth / 2;
    const len = armLength + 1;
    const base = { x0: x1c - 1, x1: x1c - 1 + len, z0: armZ, z1: armZ + armWidth };
    const reflMain = (q) => ({ x0: 5 + (q.z0 - 5), x1: 5 + (q.z1 - 5), z0: 5 + (q.x0 - 5), z1: 5 + (q.x1 - 5) });
    const reflAnti = (q) => ({ x0: 5 - (q.z1 - 5), x1: 5 - (q.z0 - 5), z0: 5 - (q.x1 - 5), z1: 5 - (q.x0 - 5) });
    const pz = reflMain(base);
    for (const q of [base, pz, reflAnti(pz), reflAnti(base)]) {
      for (let x = q.x0; x < q.x1; x++) for (let z = q.z0; z < q.z1; z++) expected.add(`${x},${z}`);
    }
    const missing = [...expected].filter((k) => !cells.has(k));
    const extra = [...cells.keys()].filter((k) => !expected.has(k));
    assert.deepEqual(missing, [], `${JSON.stringify(cfg)}：有空洞 ${JSON.stringify(missing)}`);
    assert.deepEqual(extra, [], `${JSON.stringify(cfg)}：有多余覆盖格 ${JSON.stringify(extra)}`);
  }
});

test('interlockedCross：多种 armLength / armWidth / coreSize / h 组合都能零穿模落位', () => {
  const combos = [
    { armLength: 1, armWidth: 1, coreSize: 4, h: 3 },
    { armLength: 5, armWidth: 1, coreSize: 4, h: 3 },
    { armLength: 2, armWidth: 2, coreSize: 4, h: 3 },
    { armLength: 3, armWidth: 2, coreSize: 6, h: 3 },
    { armLength: 2, armWidth: 1, coreSize: 6, h: 1 },
    { armLength: 2, armWidth: 2, coreSize: 4, h: 1 },
  ];
  for (const cfg of combos) {
    for (const mode of ['penetrate', 'cap']) {
      const b = createBuilder({ catalog: cat });
      b.interlockedCross(4, { ...cfg, center: 5, y: 0, mode, step: 1 });
      const v = b.validate();
      assert.deepEqual(v.errors, [], `${JSON.stringify(cfg)} ${mode}：必须零错误，实际 ${JSON.stringify(v.errors.slice(0, 2))}`);
      const { overlap } = cellKeysOf(b.parts(), cat, 0);
      assert.equal(overlap, 0, `${JSON.stringify(cfg)} ${mode}：同层不得重叠`);
    }
  }
});

test('interlockedCross 入参错误：armLength ≤ 0、奇数核 + armWidth=2、非法 mode、目录缺件 → 中文错误', () => {
  const b = createBuilder({ catalog: cat });
  const base = { center: 5, coreSize: 4, armLength: 2, y: 0 };
  assert.throws(() => b.interlockedCross(4, { ...base, armLength: 0 }), /armLength 必须是 ≥1 的整数/);
  assert.throws(() => b.interlockedCross(4, { ...base, armLength: -3 }), /armLength 必须是 ≥1 的整数/);
  assert.throws(() => b.interlockedCross(4, { ...base, armLength: 1.5 }), /armLength 必须是 ≥1 的整数/);
  assert.throws(() => b.interlockedCross(4, { ...base, coreSize: 5, armWidth: 2 }), /奇数核.*armWidth=1|coreSize=5 是奇数核/);
  assert.throws(() => b.interlockedCross(4, { ...base, mode: 'weave' }), /mode 只能是 'penetrate'.*'cap'/);
  assert.throws(() => b.interlockedCross(4, { ...base, h: 2 }), /h 只能是 3（砖）或 1（板）/);
  assert.throws(() => b.interlockedCross(4, { ...base, armWidth: 3 }), /armWidth 只能是 1 或 2/);
  assert.throws(() => b.interlockedCross(4, { ...base, coreSize: 1 }), /coreSize 必须是 ≥2 的整数/);
  assert.throws(() => b.interlockedCross(999, base), /color|颜色/);
  assert.throws(() => b.interlockedCross({}, base), /color 必须是 LDraw 色号/);
  // 目录里缺 1 格宽砖 → 明确的「缺件」中文错误，而不是静默产出残层
  const b2 = createBuilder({ catalog: catWithout(['3010', '3622', '3004', '3005']) });
  assert.throws(
    () => b2.interlockedCross(4, { ...base, armWidth: 1 }),
    (e) => /目录中缺少可用的 1 格宽砖/.test(e.message) && /3010|3622|3004|3005/.test(e.message),
  );
});

test('autoStep：interlockedCross 的每次调用整组留在同一步（跨件号、跨颜色、件数超过 maxPerStep 也不拆）', () => {
  const b = createBuilder({ catalog: cat });
  // 故意混色 + 两种件号，且一次调用产出 10 件（> 默认 maxPerStep=8）
  const pen = b.interlockedCross({ coreColor: 4, armColor: 14 }, {
    center: 5, coreSize: 4, armLength: 3, armWidth: 1, y: 0, mode: 'penetrate', step: 1,
  });
  const cap = b.interlockedCross({ coreColor: 4, armColor: 14 }, {
    center: 5, coreSize: 4, armLength: 2, armWidth: 1, y: 3, mode: 'cap', step: 2,
  });
  assert.ok(pen.length >= 9, `penetrate 组应有 ≥9 件（覆盖跨 colors/part 的情形）：${pen.length}`);
  assert.ok(new Set(pen.map((p) => p.part)).size > 1, 'penetrate 组内应含多种件号');
  const before = new Map(b.parts().map((p) => [p.id, p.step]));
  assert.equal(before.get(pen[0].id), 1);
  assert.equal(before.get(cap[0].id), 2);

  b.autoStep({ force: true, maxPerStep: 8 });
  // 注：penetrate 组有 10 件 > maxPerStep=8。若没有族标记，packAtoms 一定会把它劈成两步；
  // 该断言正是这条的守卫（见下方 penSteps.size === 1）。
  const after = new Map(b.parts().map((p) => [p.id, p.step]));
  const penSteps = new Set(pen.map((p) => after.get(p.id)));
  const capSteps = new Set(cap.map((p) => after.get(p.id)));
  assert.equal(penSteps.size, 1, `penetrate 组必须整组同一步（不被 maxPerStep 切开），实际：${JSON.stringify([...penSteps])}`);
  assert.equal(capSteps.size, 1, `cap 组必须整组同一步，实际：${JSON.stringify([...capSteps])}`);
  assert.notEqual([...penSteps][0], [...capSteps][0], 'penetrate 与 cap 必须分属不同步（上下两层分开装）');
  assert.ok([...penSteps][0] < [...capSteps][0], 'penetrate 层必须早于 cap 层（先穿芯、后压缝）');
  // 重排后仍必须零 step-order 警告
  assert.equal(b.validate().warnings.filter((w) => w.code === 'step-order').length, 0);
});

test('autoStep：乱序模型（penetrate step=9 / cap step=4）重排后两组各自整组同一步，且组间顺序被纠正', () => {
  const b = createBuilder({ catalog: cat });
  const pen = b.interlockedCross({ coreColor: 4, armColor: 14 }, {
    center: 5, coreSize: 4, armLength: 3, armWidth: 1, y: 0, mode: 'penetrate', step: 9,
  });
  const cap = b.interlockedCross({ coreColor: 4, armColor: 14 }, {
    center: 5, coreSize: 4, armLength: 2, armWidth: 1, y: 3, mode: 'cap', step: 4,
  });
  // 先证明这确实是个真乱序模型（下层在 step 9、上层在 step 4）
  assert.ok(b.validate().warnings.some((w) => w.code === 'step-order'), '构造的模型必须先真的违反 step-order');
  const r = b.autoStep({ force: true, maxPerStep: 8 });
  assert.equal(r.stepOrderWarnings, 0, '重排后 step-order 必须归零');
  assert.ok(r.changed >= 2, `必须真的重排过（changed=${r.changed}）`);
  const after = new Map(b.parts().map((p) => [p.id, p.step]));
  const penSteps = new Set(pen.map((p) => after.get(p.id)));
  const capSteps = new Set(cap.map((p) => after.get(p.id)));
  assert.equal(penSteps.size, 1, `penetrate 组（${pen.length} 件 > maxPerStep）不得被拆开：${JSON.stringify([...penSteps])}`);
  assert.equal(capSteps.size, 1, `cap 组不得被拆开：${JSON.stringify([...capSteps])}`);
  assert.ok([...penSteps][0] < [...capSteps][0], `重排后 penetrate 必须早于 cap：${[...penSteps]} vs ${[...capSteps]}`);
});

test('autoStep：alternatingCore 的整层也留在同一步（连续交替 4 层后逐层成步）', () => {
  const b = createBuilder({ catalog: cat });
  const layers = [0, 1, 2, 3].map((i) => b.alternatingCore(4, {
    x0: 0, z0: 0, w: 6, d: 6, y: i * 3, h: 3, parity: i % 2, step: i + 1,
  }));
  b.autoStep({ force: true });
  const after = new Map(b.parts().map((p) => [p.id, p.step]));
  const perLayer = layers.map((layer) => new Set(layer.map((p) => after.get(p.id))));
  for (const [i, s] of perLayer.entries()) {
    assert.equal(s.size, 1, `第 ${i} 层必须整层同一步，实际：${JSON.stringify([...s])}`);
  }
  const nums = perLayer.map((s) => [...s][0]);
  for (let i = 1; i < nums.length; i++) {
    assert.ok(nums[i - 1] < nums[i], `层序必须递增：${JSON.stringify(nums)}`);
  }
});

test('place / findCandidates 物理驱动求解器：优先多凸点锁死、按 near 最近吸附、自动剔除 stud-intrusion 半格错位', () => {
  const b = createBuilder({ catalog: cat });
  const base = b.add('3001', 72, { at: [0, 0, 0], id: 'base', step: 1 }); // 2×4 在 [0..4, 0..3, 0..2]

  // ① 在 near: [1, 3, 0] 附近放置 2×2 板 (3022)：
  //    在 [1, 3, 0] 完全扣合 4 颗凸点（engagedConnectors=4），优于只扣 1~2 颗凸点的外挑姿态
  const cands = b.findCandidates('3022', { on: base.id, near: [1, 3, 0], rot: 0 });
  assert.ok(cands.length > 0, '应找到候选扣合位');
  assert.deepEqual(cands[0].at, [1, 3, 0], '最优候选应精确落在 near=[1,3,0]');
  assert.equal(cands[0].engagedConnectors, 4, '2×2 板全扣合应匹配 4 对连接器');

  const p1 = b.place('3022', 15, { near: [1.1, 3, 0.1], rot: 0, id: 'top_plate', step: 2 });
  assert.deepEqual(p1.at, [1, 3, 0], 'place() 应自动吸附到最近且多凸点锁死的整数格位置 [1,3,0]');

  // ② 构造一个半格错位陷阱：验证 avoidStudIntrusion 自动剔除吞入半格错位凸点的非法姿态
  const b2 = createBuilder({ catalog: cat });
  const ground = b2.add('3001', 72, { at: [0, 0, 0], id: 'g', step: 1 });
  b2.add('3001', 72, { at: [4.5, 0, 0], id: 'half_shifted', step: 1, allowFloat: true });
  const safeCands = b2.findCandidates('3020', { on: ground.id, rot: 0, avoidStudIntrusion: true });
  const rawCands = b2.findCandidates('3020', { on: ground.id, rot: 0, avoidStudIntrusion: false });
  assert.ok(rawCands.some((c) => c.at[0] >= 1), '未开启 avoidStudIntrusion 时包含向右伸入半格错位凸点区的候选');
  assert.ok(safeCands.every((c) => c.studIntrusions === 0), '开启 avoidStudIntrusion 后所有候选必须零凸点侵入');
  assert.ok(safeCands.length < rawCands.length, 'avoidStudIntrusion 必须实际剔除吞入半格错位凸点的非法候选');
});
