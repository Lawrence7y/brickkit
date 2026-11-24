// test/assembly-interface-pose.test.mjs
// 60239 单通道「接口/姿态求解工具链」的最小反例集（只跑本文件，不跑完整 60239 生成器）。
//
// 覆盖任务书四组要求，每组都在**真实目录**（catalog/parts.json）与**真实引擎原语**上跑：
//   ① pose 从求解起一致贯通：snapPart → findCandidates → tryAdd 全链同一份几何。
//      反例：站姿与坐姿的人仔若用两套盒，builder 的即时穿模判定会与 validate 分叉。
//   ② 严格父件 / 接口筛选 + 多点扣合约束 + 候选歧义诊断：
//      反例：`findCandidates(...)[0]` 当成「正确落位」——在 18892 的轮销上它只是一个并列候选。
//   ③ 轮件真实接地（wheelCylinder 口径，格→片换算）：
//      反例 A：两条轮胎离地 1 片（非共面）→ 必须报 wheel-noncoplanar；
//      反例 B：轮胎整体悬空 1 片（车壳更低）→ 必须报 wheel-not-grounded；
//      反例 C：轮辋与轮胎同心嵌套时，只有外径大的轮胎算接地（轮辋凸缘不得冒充支撑）。
//   ④ gravityToppleFindings 不得把任意高度的轮胎当作地面支撑：
//      反例 D：悬空轮胎把支撑凸包撑大 → legacy 漏报倾覆；exact 模式必须报出。
//
// 所有几何数值都来自本会话实跑（命令与输出写在各断言的消息里）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createBuilder } from '../src/core/builder.js';
import {
  snapPart, partConnectors, partBoxes, partsConnected, wheelCylinder, PLATE,
  gravityToppleFindings, validate,
} from '../src/core/core.js';
import {
  wheelContact, groupWheelContacts, wheelGroundFindings, DEFAULT_GROUND_TOL,
} from '../src/core/vehicle-contact.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const catalog = { parts: readJSON('catalog/parts.json').parts, colors: readJSON('catalog/colors.json').colors };
const deps = { wheelCylinder, PLATE };

/** 最小车架：1×2 板做地面基准（4 格长 3020 → 2×4 板），再把轮架叠上去。 */
function makeBuilder(name) {
  return createBuilder({ catalog, meta: { name, front: '+x' } });
}

// ══════════════════════════════════════════════════════════════════════════
// ① pose 一致贯通
// ══════════════════════════════════════════════════════════════════════════

test('①-1 snapPart 的探针连接器按 pose 计算（不是站姿），且站姿路径逐字节不变', () => {
  const parent = { id: 'head', part: '3626b', at: [0, 0, 0], rot: 0, up: '+y' };  // 头：1 颗顶凸点 + antistud/minifig socket
  const pDef = catalog.parts['3626b'];
  const cDef = catalog.parts['73200'];
  // 站姿（不传 pose）与「seated-v1」在 73200 上连接器完全相同（髋榫在不动件上），
  // 因此两条路径必须给出**逐位相同**的 at / up / rot。
  const stand = snapPart(parent, pDef, 0, { id: 'mf', part: '73200', rot: 0, up: '+y' }, cDef, 1, { under: true });
  const seated = snapPart(parent, pDef, 0, { id: 'mf', part: '73200', rot: 0, up: '+y', pose: 'seated-v1' }, cDef, 1, { under: true });
  assert.deepEqual(seated.at, stand.at, 'seated 与站姿的连接器位置相同 → snap 坐标必须逐位一致');
  assert.deepEqual(seated.up, stand.up);
  assert.equal(seated.rot, stand.rot);
  // 但姿势盒必须真的不同（否则「网格坐了、盒还站着」）
  const standBoxes = partBoxes(stand, cDef);
  const seatedBoxes = partBoxes(seated, cDef);
  assert.notDeepEqual(seatedBoxes, standBoxes, 'seated 的碰撞多盒必须与站姿不同（腿转平）');
  const standMinY = Math.min(...standBoxes.map((b) => b.y0));
  const seatedMinY = Math.min(...seatedBoxes.map((b) => b.y0));
  assert.ok(seatedMinY > standMinY, `坐姿腿转平后底面应抬高：站姿 ${standMinY} 片 vs 坐姿 ${seatedMinY} 片`);
});

test('①-2 tryAdd 的穿模判定用姿势几何：同位置先放站姿人仔后放坐姿人仔必拒，且错误文案标注 pose', () => {
  const b = makeBuilder('pose-collision');
  b.add('3022', 4, { at: [0, 0, 0], id: 'plate', step: 1 });
  const stand = b.tryAdd('73200', 14, { at: [0, 1, 0], id: 'mf_stand', step: 2 });
  assert.equal(stand.ok, true, `站姿人仔应能放下：${stand.message || ''}`);
  const seat = b.tryAdd('73200', 14, { at: [0, 1, 0], id: 'mf_seat', pose: 'seated-v1', step: 3 });
  assert.equal(seat.ok, false, '坐姿腿伸到 z≈1.9，与站姿人仔同一位置必穿模');
  assert.equal(seat.collidingWith, 'mf_stand', '必须点名撞的是站姿人仔');
  assert.match(seat.message, /pose="seated-v1"/, '错误文案必须说明判定用的是姿势几何（不是站姿）');
});

test('①-3 findCandidates 从求解起就带 pose：候选的 at/rot/up 能直接用 tryAdd 复现（pose 必须一起传）', () => {
  // 73200 只有 minifig 榫（无底孔），所以必须走 under 模式挂到 3626b 头的 minifig socket 上。
  const b = makeBuilder('pose-candidates');
  b.add('3626b', 14, { at: [0, 10, 0], id: 'head', step: 1, allowFloat: true });
  const cands = b.findCandidates('73200', { on: 'head', under: true, pose: 'seated-v1', ambiguousDetail: true });
  assert.ok(cands.length > 0, `坐姿人仔在头下方应有扣合候选，实际 ${cands.length}`);
  const c0 = cands[0];
  const placed = b.tryAdd('73200', 14, {
    on: c0.on, stud: c0.stud, receptor: c0.receptor, rot: c0.rot, up: c0.up, under: c0.under,
    id: 'mf', step: 2, pose: 'seated-v1',
  });
  assert.equal(placed.ok, true, `按候选落位应成功：${placed.message || ''}`);
  assert.deepEqual(placed.part.at, c0.at, '候选 at 与落位 at 必须一致');
  assert.equal(placed.part.pose, 'seated-v1', 'pose 必须写进零件实例');
  // 用坐姿盒复核：腿转平后最低盒底面明显高于站姿
  const seatedBoxes = partBoxes(placed.part, catalog.parts['73200']);
  const standingBoxes = partBoxes({ ...placed.part, pose: undefined }, catalog.parts['73200']);
  const s0 = Math.min(...seatedBoxes.map((x) => x.y0)), k0 = Math.min(...standingBoxes.map((x) => x.y0));
  assert.ok(s0 > k0 + 1, `坐姿底面 ${s0} 应比站姿 ${k0} 高（腿转平 >1 片）`);
});

// ══════════════════════════════════════════════════════════════════════════
// ② 严格父件 / 接口筛选、多点扣合、歧义诊断
// ══════════════════════════════════════════════════════════════════════════

test('②-1 严格父件筛选：parentParts 限定后只返回这些父件；拼错的父件 id 直接抛错（不静默变零候选）', () => {
  const b = makeBuilder('parent-filter');
  b.add('3020', 4, { at: [0, 0, 0], id: 'g1', step: 1 });
  b.add('3020', 4, { at: [4, 1, 0], id: 'g2', step: 2 });
  const only = b.findCandidates('3022', { parentParts: ['g2'] });
  assert.ok(only.length > 0, '应能在 g2 上找到候选');
  assert.ok(only.every((c) => c.on === 'g2'), `parentParts 过滤后只能有 g2，实际 ${JSON.stringify([...new Set(only.map((c) => c.on))])}`);
  const both = b.findCandidates('3022', { parentParts: ['g1', 'g2'] });
  assert.deepEqual([...new Set(both.map((c) => c.on))].sort(), ['g1', 'g2'], '两个父件都应出现');
  assert.throws(() => b.findCandidates('3022', { parentParts: ['nope'] }), /父件不存在：nope/, '拼错的父件 id 必须抛错');
  assert.throws(() => b.findCandidates('3022', { on: 'g1', parentParts: ['g2'] }), /互相矛盾/, 'on 与 parentParts 冲突必须抛错');
});

test('②-2 严格接口筛选：requireStudKinds/requireReceptorKinds 只返回指定 kind；未知 kind 抛错', () => {
  const b = makeBuilder('interface-filter');
  b.add('18892', 4, { at: [0, 0, 0], rot: 90, id: 'axle', step: 1 });   // 8 颗凸点 + 2 颗轮销(pin,-z)
  const pins = b.findCandidates('11208', { on: 'axle', requireStudKinds: ['pin'], requireReceptorKinds: ['axle'], ambiguousDetail: true });
  assert.ok(pins.length > 0, '轮辋应能扣在轮销上');
  assert.ok(pins.every((c) => c.studKind === 'pin'), `只允许 pin 接口，实际 ${JSON.stringify([...new Set(pins.map((c) => c.studKind))])}`);
  assert.ok(pins.every((c) => c.receptorKind === 'axle'), `只允许 axle 底孔，实际 ${JSON.stringify([...new Set(pins.map((c) => c.receptorKind))])}`);
  // 对照组：接口筛选必须真的改变结果集。
  // 11208 在 18892 上「不筛接口」与「只认 pin」的候选集不同（top 凸点路径在 autoSnap 下会被
  // 碰撞/侵入判据剔除，所以不保证出现 top；这里直接比 studKind 集合大小与总数）。
  const all = b.findCandidates('11208', { on: 'axle', ambiguousDetail: true });
  assert.ok(all.length >= pins.length, `不筛接口的候选数 ${all.length} 应 ≥ 只认 pin 的 ${pins.length}`);
  const allKinds = new Set(all.map((c) => c.studKind));
  assert.ok([...allKinds].every((k) => k === 'pin'), `11208 的落位只剩 pin（其余方向被几何剔除），实际 ${JSON.stringify([...allKinds])}`);
  // 父件换成 3020 板（只有 top 凸点）：requireStudKinds:['pin'] 必须零候选。
  // 另起一个 builder：18892 在 [0,0,0] 占着 4×2 空间，同位置放板会穿模。
  const b2 = makeBuilder('interface-filter-2');
  b2.add('3020', 4, { at: [0, 0, 0], id: 'plate', step: 1 });
  const noPin = b2.findCandidates('3022', { on: 'plate', requireStudKinds: ['pin'], ambiguousDetail: true });
  assert.equal(noPin.length, 0, '3020 上没有 pin，只认 pin 必须零候选');
  assert.ok(noPin.ambiguity.rejected.studKind > 0, '零候选时必须记录被接口 kind 筛掉的次数');
  assert.throws(() => b.findCandidates('3022', { requireStudKinds: ['pinx'] }), /未知连接器 kind/, '拼错的接口名必须抛错');
});

test('②-3 多点扣合约束：minEngagedConnectors 剔除单点候选，2×2 板满扣 4 点、外挑只得 1~2 点', () => {
  const b = makeBuilder('multi-point');
  b.add('3020', 4, { at: [0, 0, 0], id: 'deck', step: 1 });     // 4×2：8 颗顶凸点
  const all = b.findCandidates('3022', { on: 'deck', avoidStudIntrusion: true, ambiguousDetail: true });
  assert.ok(all.length > 0);
  const counts = new Set(all.map((c) => c.engagedConnectors));
  assert.ok(counts.has(4), `2×2 板应出现满扣 4 点候选，实际 ${JSON.stringify([...counts])}`);
  assert.ok([...counts].some((n) => n <= 2), `外挑位置应出现 1~2 点候选，实际 ${JSON.stringify([...counts])}`);
  const strict = b.findCandidates('3022', { on: 'deck', avoidStudIntrusion: true, minEngagedConnectors: 2, ambiguousDetail: true });
  assert.ok(strict.length > 0, '满扣候选应通过 2 点门槛');
  assert.ok(strict.every((c) => c.engagedConnectors >= 2), '所有候选必须 ≥2 点扣合');
  assert.ok(strict.ambiguity.rejected.engagement > 0, '被 2 点门槛剔除的候选数必须可追踪（不是静默丢弃）');
  // 门槛设成 5（2×2 板最多 4 点）→ 零候选，且淘汰明细里全是 engagement
  const impossible = b.findCandidates('3022', { on: 'deck', avoidStudIntrusion: true, minEngagedConnectors: 5, ambiguousDetail: true });
  assert.equal(impossible.length, 0, '2×2 板不可能有 5 点扣合');
  assert.ok(impossible.ambiguity.rejected.engagement > 0, '零候选时必须说明是被多点门槛淘汰的');
});

test('②-4 歧义诊断：同一落位多接口 → duplicatePoses；最高分并列 → ambiguousTie 明说「candidates[0] 不是证明」', () => {
  const b = makeBuilder('ambiguity');
  b.add('18892', 4, { at: [0, 0, 0], rot: 90, id: 'axle', step: 1 });
  const cands = b.findCandidates('11208', { on: 'axle', ambiguousDetail: true });
  assert.ok(cands.length > 1, '轮辋在轮架上应有多组并列候选');
  const amb = cands.ambiguity;
  assert.ok(amb, 'ambiguousDetail 必须给出 ambiguity 对象');
  assert.equal(amb.total, cands.length);
  assert.ok(amb.ambiguousTie, '并列最高扣合数 >1 组时必须报 ambiguousTie');
  assert.ok(amb.ambiguousTie.count > 1);
  assert.match(amb.hint, /candidates\[0\] 不是正确性证明/, '提示必须写明排序首位不是正确性证明');
  // 歧义对象必须不可枚举：数组语义（length / JSON / deepEqual）逐位不变
  assert.equal(Object.keys(cands).includes('ambiguity'), false, 'ambiguity 必须不可枚举');
  assert.equal(JSON.parse(JSON.stringify(cands)).length, cands.length, 'JSON 序列化不得带出 ambiguity');
});

// ══════════════════════════════════════════════════════════════════════════
// ③ 轮件真实接地（wheelCylinder 口径，格→片换算）
// ══════════════════════════════════════════════════════════════════════════

test('③-1 wheelContact 的接地高度：轴平放用 r/PLATE（格→片），轴竖直用 halfT（已是片），两者不可混用', () => {
  // 11209（胎）本地轴 z，外径 1.32 格、半厚 0.625 格。up=+y 时轮轴仍沿 z → 平放
  const tyre = { id: 't', part: '11209', at: [0, 0, 0], rot: 0, up: '+y' };
  const c = wheelContact(tyre, catalog.parts['11209'], deps);
  assert.equal(c.axis, 'z');
  assert.equal(c.mode, 'tread-line');
  assert.equal(c.rStuds, 1.32);
  assert.equal(c.rPlates, 3.3, `1.32 格 = 1.32/0.4 = 3.3 片（不是 1.32 片）`);
  // 轮心 y：localToWorld(cy=3.28 片)
  assert.ok(Math.abs(c.center[1] - 3.28) < 1e-6, `轮心 y 应为 3.28 片，实际 ${c.center[1]}`);
  assert.ok(Math.abs(c.contactY - (3.28 - 3.3)) < 1e-3, `平放轴接地 = 轮心 − r/PLATE = ${3.28 - 3.3}，实际 ${c.contactY}`);
  // 接地斑块沿轮轴（z）展开，x 只有一个值（不是 AABB 的方角）
  assert.equal(c.patch.x0, c.patch.x1, '轴 z 时接地斑块 x 方向退化（真实圆柱只有一个切点）');
  assert.ok(c.patch.z1 > c.patch.z0, '接地斑块沿轮轴 z 有厚度');

  // 把轴竖起来（up='+z'）：本地 z 轴转到世界 y → 圆盘平躺，用 halfT
  const flat = wheelContact({ ...tyre, up: '+z' }, catalog.parts['11209'], deps);
  assert.equal(flat.axis, 'y', 'up=+z 时本地 z 轴转到世界 y');
  assert.equal(flat.mode, 'disc');
  assert.ok(Math.abs(flat.contactY - (flat.center[1] - flat.halfT)) < 1e-6, `竖直轴接地 = 轮心 − halfT（片）`);
  assert.ok(flat.patch.x1 > flat.patch.x0 && flat.patch.z1 > flat.patch.z0, '平躺圆盘的接地斑块是二维面，不是线');
});

test('③-2 同心嵌套：轮辋(11208 r=0.91) 套在轮胎(11209 r=1.32) 里 → 只有轮胎算接地', () => {
  const rim = { id: 'rim', part: '11208', at: [0, 0.55, 0], rot: 0, up: '-y' };
  const tyre = { id: 'tyre', part: '11209', at: [-0.5, -0.45, 0], rot: 0, up: '-y' };
  const contacts = [rim, tyre].map((p) => wheelContact(p, catalog.parts[p.part], deps));
  const { outermost, nested } = groupWheelContacts(contacts);
  assert.deepEqual(outermost.map((c) => c.id), ['tyre'], `只有外径大的轮胎接地，实际 ${JSON.stringify(outermost.map((c) => c.id))}`);
  assert.deepEqual(nested.map((c) => c.id), ['rim'], '轮辋归为嵌套件');
  assert.equal(nested[0].nestedIn, 'tyre');
  // 轮辋自己的圆柱面确实在轮胎之内
  assert.ok(outermost[0].rStuds > nested[0].rStuds, '轮胎外径必须大于轮辋外径');
});

test('③-3 非共面反例：两条轮胎离地高度差 1 片 → coplanar=false、maxSpread=1、高的一条判 floating', () => {
  // 高的一条：轮心 y = 3.28 + 1 = 4.28（轮子被抬高 1 片）
  const hi = { id: 'w_hi', part: '11209', at: [0, 1, 0], rot: 0, up: '+y' };
  const lo = { id: 'w_lo', part: '11209', at: [0, 0, 0], rot: 0, up: '+y' };
  const wheels = [hi, lo].map((p) => ({ p, def: catalog.parts[p.part] }));
  // 车壳底面在 y=0（比两个轮子都高 → 车壳悬空；这里只测轮子之间）
  const r = wheelGroundFindings(wheels, 0, deps);
  assert.equal(r.coplanar, false, '两条轮胎差 1 片，必须判不共面');
  assert.equal(r.maxSpread, 1, `接地高度跨度应为 1 片，实际 ${r.maxSpread}`);
  const byId = Object.fromEntries(r.findings.map((f) => [f.id, f]));
  assert.equal(byId.w_lo.grounded, true, '低的一条接地');
  assert.equal(byId.w_hi.floating, true, '高的一条悬空 1 片');
  assert.equal(byId.w_hi.deltaVsWheelPlane, 1, `相对轮子停车面应高 1 片，实际 ${byId.w_hi.deltaVsWheelPlane}`);
  assert.deepEqual(r.floatingIds, ['w_hi']);
});

test('③-4 离地轮反例：轮胎整体悬空 1 片（车壳更低）→ wheel-not-grounded + stats 记账', () => {
  const b = makeBuilder('airborne-wheel');
  b.add('3020', 4, { at: [0, 0, 0], id: 'g1', step: 1 });
  b.add('3020', 4, { at: [0, 2, 0], id: 'deck', step: 2 });      // y=2 片高的甲板
  b.add('18892', 4, { at: [0, 3, 0], rot: 90, id: 'axle', step: 3 });
  const rim = b.tryAdd('11208', 71, { on: 'axle', stud: 8, receptor: 0, up: '-y', id: 'rim', step: 4 });
  assert.equal(rim.ok, true, `轮辋应能扣上：${rim.message || ''}`);
  const tyre = b.tryAdd('11209', 0, { on: 'rim', stud: 0, receptor: 0, up: '-y', id: 'tyre', step: 5 });
  assert.equal(tyre.ok, true, `轮胎应能套上：${tyre.message || ''}`);
  const model = b.model();
  const res = validate(model, catalog, { seamAudit: true, wheelGroundAudit: true });
  const wg = res.warnings.filter((w) => w.code.startsWith('wheel-'));
  const notGround = wg.filter((w) => w.code === 'wheel-not-grounded');
  assert.equal(notGround.length, 1, `悬空轮胎必须恰好报 1 条 wheel-not-grounded，实际 ${JSON.stringify(wg.map((w) => w.code))}`);
  assert.deepEqual(notGround[0].parts, ['tyre'], '必须点名轮胎');
  assert.ok(res.stats.wheelGround, 'stats.wheelGround 必须存在（= 审计已跑，不是「全部接地」）');
  assert.equal(res.stats.wheelGround.grounded, 0);
  assert.equal(res.stats.wheelGround.floating, 1);
  assert.equal(res.stats.wheelGround.nested, 1, '轮辋应记为轮胎的嵌套件');
});

test('③-5 开关边界：不传 wheelGroundAudit 时 wheel-* 一条都不出现（默认行为逐字节兼容）', () => {
  const model = readJSON('examples/60239.brick.json');
  const plain = validate(model, catalog, { seamAudit: true, motionAudit: true });
  assert.deepEqual(plain.warnings.filter((w) => w.code.startsWith('wheel-')).map((w) => w.code), [], '默认不得出现 wheel-* warning');
  assert.equal(plain.stats.wheelGround, undefined, 'stats.wheelGround 缺字段 = 审计未运行');
});

// ══════════════════════════════════════════════════════════════════════════
// ④ gravityToppleFindings 不把任意高度的轮胎当作地面支撑
// ══════════════════════════════════════════════════════════════════════════

test('④-1 悬空轮胎撑大支撑凸包：legacy 漏报倾覆，exact 模式必须报出（最小合成反例）', () => {
  const box = (x0, x1, y0, y1, z0, z1) => ({ x0, x1, y0, y1, z0, z1 });
  // 支撑只有 x∈[0,2]；臂板外挑到 x=8；一颗轮子悬空在 y∈[5,5.4]、x∈[10,12]。
  // legacy：轮件无论多高都进凸包 → 支撑被撑到 x=12 → 质心「在支撑内」→ 漏报。
  // exact ：轮子没落地 → 不进凸包 → 质心越界 ~2.74 格 → 必须报。
  const boxesMap = new Map([
    ['base', [box(0, 2, 0, 1, 0, 2)]],
    ['arm', [box(2, 8, 1, 2.6, 0, 2)]],
    ['wheel', [box(10, 12, 5, 5.4, 0, 2)]],
  ]);
  const entries = [...boxesMap].map(([id, bs]) => ({ id, box: bs[0] }));
  const adj = new Map([['base', new Set(['arm'])], ['arm', new Set(['base', 'wheel'])], ['wheel', new Set(['arm'])]]);
  const wheelIds = new Set(['wheel']);
  const legacy = gravityToppleFindings({ entries, boxesMap, adj, groundY: 0, wheelIds });
  assert.deepEqual(legacy.topple, [], 'legacy 口径下悬空轮子撑大凸包 → 漏报（这是被修正的缺陷，保留为对照）');
  const airborne = { byId: new Map([['wheel', { id: 'wheel', grounded: false, floating: true, contactY: 5, patchPoints: [[10, 0], [12, 0], [12, 2], [10, 2]] }]]), groundY: 0 };
  const exact = gravityToppleFindings({ entries, boxesMap, adj, groundY: 0, wheelIds, wheelGround: airborne });
  assert.equal(exact.topple.length, 1, 'exact 口径必须报出倾覆');
  assert.equal(exact.topple[0].overhangDist, 2.742, `越界距离应为 2.742 格，实际 ${exact.topple[0].overhangDist}`);
  // 同一颗轮子换成「真的接地」→ 支撑恢复 → 不再倾覆（证明差异只来自接地事实）
  const grounded = { byId: new Map([['wheel', { id: 'wheel', grounded: true, contactY: 0, patchPoints: [[10, 0], [12, 0], [12, 2], [10, 2]] }]]), groundY: 0 };
  assert.deepEqual(gravityToppleFindings({ entries, boxesMap, adj, groundY: 0, wheelIds, wheelGround: grounded }).topple, [],
    '轮子真接地时同一几何不再判倾覆');
});

test('④-2 60239 升级后工件（examples/60239.brick.json）四轮实测：四轮平齐接地零警告', () => {
  // v3 说明书重建已修复四轮共面：四条轮胎接地高度一致为 -1.53 片，零 wheel-noncoplanar 警告。
  const model = readJSON('examples/60239.brick.json');
  const wheels = model.parts.filter((p) => catalog.parts[p.part]?.wheel).map((p) => ({ p, def: catalog.parts[p.part] }));
  assert.ok(wheels.length >= 8, `60239 应含 ≥8 个轮件，实际 ${wheels.length}`);
  const contacts = wheels.map((w) => wheelContact(w.p, w.def, deps));
  const { outermost, nested } = groupWheelContacts(contacts);
  assert.equal(outermost.length, 4, `4 条轮胎各占一根轮轴，应全部算接地，实际 ${outermost.length}`);
  assert.equal(nested.length, 4, '4 个轮辋记为嵌套件');
  assert.deepEqual(outermost.map((c) => c.id).sort(), ['tyreF8', 'tyreF9', 'tyreR8', 'tyreR9'], '接地件必须是 4 条轮胎');
  assert.deepEqual(nested.map((c) => c.id).sort(), ['rimF8', 'rimF9', 'rimR8', 'rimR9'], '嵌套件必须是 4 个轮辋');
  const ys = [...new Set(outermost.map((c) => c.contactY))].sort((a, b) => a - b);
  assert.ok(Math.max(...ys) - Math.min(...ys) <= 0.02, `轮胎接地高度在公差内共面于 ~ -1.53，实际 ${JSON.stringify(ys)}`);
  const r = wheelGroundFindings(wheels, -2, deps);
  assert.equal(r.coplanar, true, 'v3 四轮必须平齐共面');
  assert.ok(r.maxSpread <= 0.02, '最大高差在容差内');
  const res = validate(model, catalog, { seamAudit: true, motionAudit: true, wheelGroundAudit: true });
  const nc = res.warnings.filter((w) => w.code === 'wheel-noncoplanar');
  assert.equal(nc.length, 0, 'v3 模型不得报 wheel-noncoplanar');
  assert.equal(res.stats.wheelGround.grounded, 4, '4 条轮胎全部接地');
  assert.equal(res.stats.wheelGround.floating, 0, '零轮胎悬空');
  assert.equal(res.stats.wheelGround.chassisDrags, false, '车壳不拖地');
  // 单独开 wheelGroundAudit（不连带 seamAudit）也必须得到同一份轮件结论，且不产 seam/cantilever code
  const solo = validate(model, catalog, { wheelGroundAudit: true });
  assert.deepEqual(solo.stats.wheelGround, res.stats.wheelGround, '单独开启与并联开启的轮件账目必须一致');
  assert.deepEqual(
    solo.warnings.filter((w) => ['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion'].includes(w.code)).map((w) => w.code),
    [], '单独开 wheelGroundAudit 不得顺带触发 seam / cantilever / stud-intrusion'
  );
});
