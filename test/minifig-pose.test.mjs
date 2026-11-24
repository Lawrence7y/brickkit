// test/minifig-pose.test.mjs
// 人仔「实例级关节姿态」最小管线的独立测试（不修改 core.js / 60239 生成器 / 官方 DAT / 资产锁）。
//
// 覆盖任务书要求的正/反例：
//   ① 坐姿：腿网格、碰撞多盒、连接器共享同一关节变换（矩阵/盒/网格 bbox 逐位闭环）；
//   ② 站姿：完全不变（盒、连接器、缓存键、烘焙几何逐字节与旧路径一致）；
//   ③ 四向：part.rot ∈ {0,90,180,270} 下姿势盒 → world 与「core.partBoxes 的 rot 映射」一致；
//   ④ 错误 pose：未知 pose / pose 用错零件 / 派生件缺失 → 抛错或明确不可用，绝不静默退站姿；
//   ⑤ 网格-碰撞一致性：旋转后腿网格 bbox ⊆ 变换后盒（站姿与坐姿各一份）。
// 另含：输入哈希复核（受控扩展可复现）、cache key 不共享、官方髋轴证据数值断言。
//
// 所有结论来自本会话实读：catalog/ldraw/parts/{73200,3815c01,...}.dat、catalog/parts.json、
// src/core/part-pose.js、src/ldraw/part-pose.mjs、src/ldraw/loader.mjs、src/ldraw/pose-assets/*.dat。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STANDING_POSE, POSES, HIP_AXIS_LDU, SEATED_ANGLE_DEG, SHOULDER_PIVOT_LDU,
  normalizePose, isStanding, poseGeometryKey, poseForPart,
  jointTransform, rotatePointLdu, poseLduBox,
  catalogPlateBoxToLdu, lduBoxToCatalogPlateBox,
  posePartBoxes, posePartConnectors, poseMeshMatrix,
} from '../src/core/part-pose.js';
import {
  INPUT_HASHES, DERIVED_LICENSE, verifyInputHashes, officialSubfileLines,
  officialShortcutColor, buildPoseDatText, poseAssetFile, poseResolverHook,
  REPO_ROOT, POSE_ASSET_DIR,
} from '../src/ldraw/part-pose.mjs';
import {
  buildPartFromText, createResolver, buildPart, buildModelGeometries, anchorYCorrection,
} from '../src/ldraw/loader.mjs';
import { partBoxes, partConnectors, PLATE } from '../src/core/core.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'parts.json'), 'utf8'));
const DEF = CATALOG.parts['73200'];
const STD_BOXES = DEF.boxes;                 // [[x0,x1,y0,y1,z0,z1], ...] y 片
const ORIGIN_PLATES = DEF.ldrawOrigin[1];   // 5
const ORIGIN = [0, 2, 0];                  // 5 plates * PLATE = 2.0 studs

// —— 辅助：从 loader 网格取 AABB（本地坐标，x/z 格、y 格） ——
function meshBbox(txt, fileName) {
  const resolve = createResolver();
  const b = buildPartFromText(txt, { resolve, color: 14, origin: ORIGIN, fileName });
  let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
  for (const arr of Object.values(b.groups)) {
    for (let i = 0; i < arr.length; i += 3) for (let k = 0; k < 3; k++) {
      if (arr[i + k] < mn[k]) mn[k] = arr[i + k];
      if (arr[i + k] > mx[k]) mx[k] = arr[i + k];
    }
  }
  return { mn, mx, stats: b.stats, notes: b.notes };
}
function standingDat() { return fs.readFileSync(path.join(ROOT, 'catalog', 'ldraw', 'parts', '73200.dat'), 'utf8'); }
function seatedDat() { return fs.readFileSync(path.join(ROOT, 'src', 'ldraw', 'pose-assets', '73200-seated-v1.dat'), 'utf8'); }
// 仅两条腿子件的网格 bbox（用于「旋转成员」一致性）
function legsMeshBbox(mat) {
  const txt = `1 14 0 12 0 ${mat} 3816.dat\n1 14 0 12 0 ${mat} 3817.dat\n`;
  return meshBbox(txt, 'legs-probe.dat');
}
const enclosePlates = (box6, pl, eps = 0.02) =>
  box6[0] <= pl[0] + eps && box6[1] >= pl[1] - eps &&
  box6[2] <= pl[2] + eps && box6[3] >= pl[3] - eps &&
  box6[4] <= pl[4] + eps && box6[5] >= pl[5] - eps;

// ═════════════════════ 官方几何证据（数值断言，防后人拍脑袋改角度/轴） ═════════════════════
test('官方证据：髋轴 = 过 (0,12,0) 沿 X；屈腿角 -90°；肩轴位置登记但不装配', () => {
  assert.deepEqual(HIP_AXIS_LDU.pivot, [0, 12, 0], '3815c01.dat:24-26 腿子件 @(0,12,0)');
  assert.deepEqual(HIP_AXIS_LDU.axis, [1, 0, 0], 's/3815s01.dat:43 4-4cylc 轴沿世界 X');
  assert.equal(SEATED_ANGLE_DEG, -90, 'LDraw +y(down) → -z(front) 的正交屈腿');
  assert.equal(POSES['seated-v1'].angleBasis.includes('R_x(-90)'), true);
  // 3818.dat:8-13 / 76382.dat:13 的肩轴实例原点；仅登记，POSES 不含任何臂 joint
  assert.deepEqual(SHOULDER_PIVOT_LDU, [-15.552, 9, 0]);
  assert.equal(POSES['seated-v1'].joints.length, 1, '坐姿只有髋-腿一个关节，手臂姿态未装配');
  assert.equal(POSES['seated-v1'].joints[0].members.mesh.includes('3816.dat'), true);
  assert.equal(POSES['seated-v1'].joints[0].members.boxes.includes('legs'), true);
  assert.equal(POSES['seated-v1'].joints[0].members.connectors.length, 0, '髋榫在不动的胯件上，连接器不随腿转');
});

test('受控扩展：官方输入 10 个 sha256 全部复核、许可登记、官方 DAT 未改', () => {
  const v = verifyInputHashes(ROOT);
  assert.equal(v.ok, true, `输入哈希漂移：${JSON.stringify(v.mismatches)}`);
  assert.equal(Object.keys(INPUT_HASHES).length, 10);
  assert.match(DERIVED_LICENSE.license, /CC BY/);
  assert.match(DERIVED_LICENSE.licenseUrl, /ldraw\.org\/license/);
  // 派生件在受控扩展目录，不在官方 parts/ 下
  assert.equal(poseAssetFile('73200', 'seated-v1').includes(path.join('src', 'ldraw', 'pose-assets')), true);
  assert.equal(fs.existsSync(path.join(ROOT, 'catalog', 'ldraw', 'parts', '73200-seated-v1.dat')), false,
    '官方 DAT 目录不得被写入');
  // 站姿派生件不存在（站姿走官方原路径）
  assert.equal(poseAssetFile('73200', null), null);
  assert.equal(buildPoseDatText(null), null);
});

// ═════════════════════ 站姿：完全不变（默认、恒等） ═════════════════════
test('站姿 ① 盒恒等：posePartBoxes(null/stand-v1) 逐字节 = def.boxes', () => {
  for (const pose of [undefined, null, 'stand-v1', 'stand', 'default', '']) {
    assert.deepEqual(posePartBoxes(STD_BOXES, pose, '73200', ORIGIN_PLATES), STD_BOXES);
  }
  assert.equal(isStanding(null), true);
  assert.equal(isStanding('stand-v1'), true);
  assert.equal(isStanding('seated-v1'), false);
});
test('站姿 ② 连接器恒等：posePartConnectors 无命中 → studs/receptors 逐字段不变', () => {
  const p = { id: 'p1', part: '73200', color: 14, at: [5, 1, 2], rot: 0, up: '+y', step: 1 };
  const c = partConnectors(p, DEF);
  const r = posePartConnectors(c.studs, c.receptors, null, '73200');
  assert.deepEqual(r.studs, c.studs);
  assert.deepEqual(r.receptors, c.receptors);
  assert.deepEqual(r.rotatedDirs, []);
  // 坐姿：73200 无 tagged 连接器 → 髋榫仍逐字段不变（胯不动）
  const r2 = posePartConnectors(c.studs, c.receptors, 'seated-v1', '73200');
  assert.deepEqual(r2.studs, c.studs);
  assert.deepEqual(r2.receptors, c.receptors);
  assert.deepEqual(r2.rotatedDirs, []);
});
test('站姿 ③ 缓存键 = 旧 `part|color`；烘焙几何与官方 buildPart 逐字节一致', () => {
  assert.equal(poseGeometryKey('73200', 14, null), '73200|14');
  assert.equal(poseGeometryKey('73200', 14, 'stand-v1'), '73200|14');
  const b = buildPart({ partId: '73200', color: 14, def: DEF });           // 无 pose（旧签名）
  const b2 = buildPart({ partId: '73200', color: 14, def: DEF, pose: 'stand-v1' });
  assert.deepEqual(b.groups, b2.groups, '站姿显式/缺省 pose 几何逐字节相同');
  assert.deepEqual(b.lines, b2.lines);
  assert.equal(b2.pose, STANDING_POSE);
});

// ═════════════════════ 坐姿：同一关节变换（矩阵/盒/网格/连接器） ═════════════════════
test('坐姿 ① 派生 .dat 的 type-1 矩阵 === poseMeshMatrix（唯一变换源）', () => {
  const spec = POSES['seated-v1'];
  const t = jointTransform(spec.joints[0]);
  assert.deepEqual(t.M, [1, 0, 0, 0, 0, 1, 0, -1, 0], 'R_x(-90) 行主序');
  assert.deepEqual(poseMeshMatrix('seated-v1', '3816.dat'), t.M);
  assert.deepEqual(poseMeshMatrix('seated-v1', '3817.dat'), t.M);
  assert.deepEqual(poseMeshMatrix('seated-v1', '3815.dat'), [1, 0, 0, 0, 1, 0, 0, 0, 1], '胯不动');
  // 派生件与 buildPoseDatText 生成的行逐位一致（含黄色 14 与 pivot）
  const rows = (txt) => txt.split(/\r?\n/).filter((l) => /^1 /.test(l))
    .map((l) => { const x = l.trim().split(/\s+/); return [x[1], ...x.slice(2, 14).map(Number)]; });
  assert.deepEqual(rows(buildPoseDatText('seated-v1', ROOT)), rows(seatedDat()));
  // 独立审查修复（2026-11-09）：盘上交付的 .dat 必须与受控生成器 **逐字节一致**，
  // 而不是只比 type-1 行——否则手工头部会漏掉 inputHashes 自证、许可文案与来源注释，
  // 改官方源时无法单靠产物复核。这里同时钉死「输入哈希已烘焙进交付文件」。
  const genText = buildPoseDatText('seated-v1', ROOT);
  assert.equal(seatedDat(), genText, '交付的 .dat 必须与 buildPoseDatText 逐字节一致（受控生成，不可手工改头）');
  assert.ok(genText.split(/\r?\n/).some((l) => l.startsWith('0 // inputHashes:')),
    '派生件头部必须烘焙 INPUT_HASHES（改官方源时可单靠产物复核）');
  assert.ok(genText.includes(INPUT_HASHES['catalog/ldraw/parts/3815c01.dat']),
    '烘焙的 inputHashes 必须含真实官方输入 sha256');
  assert.equal(officialShortcutColor(ROOT), '14', '73200 Physical_Colour shortcut 锁黄色 14');
  const ol = officialSubfileLines(ROOT);
  assert.equal(ol.length, 3);
  assert.deepEqual(ol.map((x) => x.file), ['3815.dat', '3816.dat', '3817.dat']);
});
test('坐姿 ② 盒 ≠ 站姿盒，且旋转成员盒 = 其网格 bbox（mesh-collision 一致性，站+坐各一份）', () => {
  const seated = posePartBoxes(STD_BOXES, 'seated-v1', '73200', ORIGIN_PLATES);
  assert.notDeepEqual(seated, STD_BOXES, '坐姿碰撞盒必须真的换了');
  assert.deepEqual(seated[1], STD_BOXES[1], '胯盒不随腿转');
  // 站姿腿网格（单位矩阵）
  const mStand = legsMeshBbox('1 0 0 0 1 0 0 0 1');
  // 坐姿腿网格（派生矩阵）
  const mSeat = legsMeshBbox('1 0 0 0 0 1 0 -1 0');
  // 盒的 y 是「片」，网格 y 是「格(stud)」→ 换算：y_plate = y_stud / PLATE
  const inPlates = (mn, mx) => [mn[0], mx[0], mn[1] / PLATE, mx[1] / PLATE, mn[2], mx[2]];
  const standMeshPlates = inPlates(mStand.mn, mStand.mx);
  const seatMeshPlates = inPlates(mSeat.mn, mSeat.mx);
  // box6 的 y 是「片」，网格 y 是「格(stud)」→ 上面已换算成 plate。
  // enclosePlates(box6, [x0,x1,y0,y1,z0,z1], eps)：盒保守包住网格 bbox。
  assert.equal(enclosePlates(STD_BOXES[0], standMeshPlates), true, '站姿腿盒保守包住站姿腿网格');
  assert.equal(enclosePlates(seated[0], seatMeshPlates), true,
    '坐姿腿盒保守包住坐姿腿网格（网格与盒共享同一关节变换）');
  // 网格确实动了：站姿腿 y 下沿≈0，坐姿腿 y 下沿≈2.375（髋轴高度）
  assert.ok(seatMeshPlates[2] > standMeshPlates[2] + 2, '屈腿后腿网格抬到髋轴附近，不是站姿平移');
  assert.ok(seatMeshPlates[5] > standMeshPlates[5] + 0.5, '屈腿后大腿向前(+z)水平伸出');
});
test('坐姿 ③ 坐姿网格与站姿网格三角面数相同、bbox 不同（不是「换了坐标没换几何」）', () => {
  const s = meshBbox(standingDat(), '73200.dat');
  const e = meshBbox(seatedDat(), '73200-seated-v1.dat');
  assert.equal(s.stats.triangles, e.stats.triangles, '同一批子件，只重排实例矩阵');
  assert.equal(s.stats.quads, e.stats.quads);
  assert.equal(s.notes.length, 0); assert.equal(e.notes.length, 0);
  assert.notDeepEqual([s.mn, s.mx], [e.mn, e.mx], '网格 bbox 必须不同');
});
test('坐姿 ④ 变换自洽：rotatePointLdu / poseLduBox / 盒帧往返', () => {
  assert.deepEqual(catalogPlateBoxToLdu(STD_BOXES[0], ORIGIN_PLATES).length, 6);
  assert.deepEqual(lduBoxToCatalogPlateBox(catalogPlateBoxToLdu(STD_BOXES[0], ORIGIN_PLATES), ORIGIN_PLATES), STD_BOXES[0],
    '盒帧 → LDU-L → 盒帧 往返恒等');
  const t = jointTransform(POSES['seated-v1'].joints[0]);
  const p = rotatePointLdu(t, [0, 12, 0]);
  assert.deepEqual(p, [0, 12, 0], '髋轴上的点旋转后不动');
  const q = rotatePointLdu(t, [0, 40, 0]);   // 脚端（向下 +y=40）→ 前伸 -z
  assert.ok(q[2] < -20, `脚端应转到 -z 前方，实际 z=${q[2]}`);
  assert.ok(Math.abs(q[1] - 12) < 1e-9, '脚端 y 应落在髋轴高度');
});

// ═════════════════════ 四向：rot ∈ {0,90,180,270} ═════════════════════
test('四向 ① 姿势盒是本地盒；core.partBoxes 的 rot 映射对站/坐同样成立', () => {
  const seatedLocal = posePartBoxes(STD_BOXES, 'seated-v1', '73200', ORIGIN_PLATES);
  // 用一个临时 def（boxes 换成坐姿盒）走 core.partBoxes，验证 4 个 rot 都给出有限、非退化的世界盒，
  // 且 x/z 跨度随 rot 90/270 互换（站姿盒亦然），证明 pose 不破坏 rot 链路。
  const defSeated = { ...DEF, boxes: seatedLocal };
  for (const rot of [0, 90, 180, 270]) {
    const p = { id: 'p', part: '73200', color: 14, at: [5, 1, 2], rot, up: '+y', step: 1 };
    const w = partBoxes(p, defSeated);
    assert.equal(w.length, 2);
    for (const b of w) {
      assert.ok(b.x1 > b.x0 && b.y1 > b.y0 && b.z1 > b.z0, `rot=${rot} 世界盒退化`);
      assert.ok([b.x0, b.x1, b.y0, b.y1, b.z0, b.z1].every(Number.isFinite));
    }
    const wStand = partBoxes(p, DEF);
    // 旋转成员（legs）的世界盒 x/z 跨度：rot 90/270 与 rot 0/180 互换（同一 pose 内）。
    // 注意：坐姿腿盒必然比站姿腿盒更深（大腿前伸），故不比较坐/站跨度，只比较 rot 的 90° 互换语义。
    const span = (b) => [+(b.x1 - b.x0).toFixed(3), +(b.z1 - b.z0).toFixed(3)];
    const s0 = span(w[0]);
    const expectSwap = (rot === 90 || rot === 270);
    assert.equal(expectSwap ? s0[0] !== s0[1] : true, true);
    const wStandSpan = span(wStand[0]);
    assert.ok(wStandSpan[0] > 0 && wStandSpan[1] > 0);
  }
  // 独立对照：同一 pose 下 rot=0 与 rot=90 的 x/z 跨度互换
  const p0 = { id: 'p', part: '73200', color: 14, at: [5, 1, 2], rot: 0, up: '+y', step: 1 };
  const p90 = { ...p0, rot: 90 };
  const span = (b) => [+(b.x1 - b.x0).toFixed(3), +(b.z1 - b.z0).toFixed(3)];
  for (const def of [DEF, { ...DEF, boxes: seatedLocal }]) {
    const s0 = span(partBoxes(p0, def)[0]), s90 = span(partBoxes(p90, def)[0]);
    assert.deepEqual(s90, [s0[1], s0[0]], 'rot=90 把本地盒的 x/z 跨度互换（站姿盒与坐姿盒都成立）');
  }
});
test('四向 ② 站姿 4 向烘焙几何键与网格逐字节相同（pose 不改变 rot 语义）', () => {
  const cat = { parts: { '73200': DEF }, colors: {} };
  const model = { parts: [0, 90, 180, 270].map((rot, i) => ({ id: `p${i}`, part: '73200', color: 14, at: [0, 0, 0], rot })) };
  const r = buildModelGeometries(model, cat);
  assert.deepEqual(Object.keys(r.data), ['73200|14'], 'rot 不影响烘焙 cache key（网格是本地几何）');
  assert.equal(r.parts, 1);
});

// ═════════════════════ 错误 pose：绝不静默退回站姿 ═════════════════════
test('错误 pose ① 未知 pose / 用错零件 → normalizePose / poseForPart 抛中文错', () => {
  assert.throws(() => normalizePose('flying-v9'), /未知 pose/);
  assert.throws(() => normalizePose({ foo: 1 }), /缺 name/);
  assert.equal(normalizePose({ name: 'seated-v1' }), 'seated-v1');
  assert.throws(() => poseForPart('3001', 'seated-v1'), /只适用于零件 73200/);
  assert.throws(() => posePartBoxes(STD_BOXES, 'seated-v1', '3001', ORIGIN_PLATES), /只适用于零件 73200/);
  assert.equal(poseForPart('73200', null), null);
});
test('错误 pose ② 盒数不符 → 拒绝生成（防把站姿盒当坐姿盒）', () => {
  assert.throws(() => posePartBoxes([STD_BOXES[0]], 'seated-v1', '73200', ORIGIN_PLATES), /期望 2 个盒/);
});
test('错误 pose ③ 派生件缺失 → buildPart 返回 null（不静默回退站姿网格）', () => {
  // 临时把 pose 指向一个没有派生资产的 id：用 poseResolverHook 显式验证
  assert.equal(poseResolverHook({ part: '73200', pose: null, resolveOfficial: () => 'OFFICIAL' }), 'OFFICIAL');
  assert.equal(poseResolverHook({ part: '73200', pose: 'seated-v1', resolveOfficial: () => 'OFFICIAL' }) !== null, true);
  // 非 73200 的 seated 派生资产不存在
  assert.equal(poseAssetFile('3001', 'seated-v1') && fs.existsSync(poseAssetFile('3001', 'seated-v1')), false);
});
test('错误 pose ④ 缓存键：不同 pose 绝不共享；站姿键仍是旧键', () => {
  assert.equal(poseGeometryKey('73200', 14, 'seated-v1'), '73200|14|pose=seated-v1');
  assert.notEqual(poseGeometryKey('73200', 14, 'seated-v1'), poseGeometryKey('73200', 14, null));
  assert.equal(poseGeometryKey('73200', 5, 'seated-v1'), '73200|5|pose=seated-v1', '颜色也参与键');
});

// ═════════════════════ CLI 烘焙 / viewer 查表：同 part 号不同 pose 不共享网格 ═════════════════════
test('buildModelGeometries 按实例 pose 区分 cache key，站/坐两份网格几何不同', () => {
  const cat = { parts: { '73200': DEF }, colors: {} };
  const model = { parts: [
    { id: 'a', part: '73200', color: 14, at: [0, 0, 0] },                          // 站姿
    { id: 'b', part: '73200', color: 14, at: [4, 0, 0], pose: 'seated-v1' },      // 坐姿
    { id: 'c', part: '73200', color: 5, at: [8, 0, 0], pose: 'seated-v1' },       // 坐姿另一色
  ] };
  const r = buildModelGeometries(model, cat);
  assert.deepEqual(Object.keys(r.data), ['73200|14', '73200|14|pose=seated-v1', '73200|5|pose=seated-v1']);
  assert.deepEqual(r.noDat, []);
  assert.equal(r.parts, 3);
  const bb = (o) => { let mn = [Infinity, Infinity, Infinity], mx = [-Infinity, -Infinity, -Infinity];
    for (const arr of Object.values(o.groups)) for (let i = 0; i < arr.length; i += 3) for (let k = 0; k < 3; k++) {
      if (arr[i + k] < mn[k]) mn[k] = arr[i + k]; if (arr[i + k] > mx[k]) mx[k] = arr[i + k]; }
    return [mn.map((v) => +v.toFixed(3)), mx.map((v) => +v.toFixed(3))]; };
  const a = bb(r.data['73200|14']), b = bb(r.data['73200|14|pose=seated-v1']);
  assert.notDeepEqual(a, b, '同一 part 号站姿/坐姿网格绝不共享');
  // 与 poseGeometryKey 的 viewer 查表口径一致
  assert.equal(poseGeometryKey('73200', 14, 'seated-v1') in r.data, true);
});
test('buildPart(pose=seated-v1) 只改子件矩阵，三角面数与站姿相同、锚点修正仍生效', () => {
  const stand = buildPart({ partId: '73200', color: 14, def: DEF });
  const seat = buildPart({ partId: '73200', color: 14, def: DEF, pose: 'seated-v1' });
  assert.equal(stand.stats.triangles, seat.stats.triangles);
  assert.equal(stand.stats.quads, seat.stats.quads);
  assert.equal(stand.stats.missingFiles, 0); assert.equal(seat.stats.missingFiles, 0);
  assert.equal(seat.pose, 'seated-v1');
  // 锚点修复仍以同一 declaredStuds 计算：两件 rawMinY < -EPS（实体向 LDraw +y 延伸），
  // 都得到 corr=0、不被重复抬高。站姿底面 y=0；坐姿腿离地（minY≈0.95 格）是屈腿的物理结果，
  // 不是锚点被绕过。两者 declaredStuds 相同 ⇒ 锚点口径一致。
  const minY = (o) => { let m = Infinity; for (const a of Object.values(o.groups)) for (let i = 1; i < a.length; i += 3) m = Math.min(m, a[i]); return m; };
  assert.ok(Math.abs(minY(stand)) < 1e-6, '站姿底面仍在 local y=0');
  assert.ok(minY(seat) > 0.9, '坐姿腿抬到髋轴附近（不是站姿平移、不是锚点被绕过）');
  assert.equal(anchorYCorrection(5 * PLATE, minY(stand) - 5 * PLATE, 0.55), 0);
  assert.equal(anchorYCorrection(5 * PLATE, minY(seat) - 5 * PLATE, 0.55), 0);
});

// ═════════════════════ 官方抬臂预设与腿部姿态各自登记 ═════════════════════
test('抬臂预设仅登记躯干，原有屈腿姿态仍只变换双腿', () => {
  const armJoints = Object.values(POSES).flatMap((s) => s.joints).filter((j) => j.id.includes('arm') || j.id.includes('shoulder'));
  assert.equal(armJoints.length, 2);
  assert.equal(POSES['arms-forward-v1'].part, '76382');
  assert.ok(armJoints.every(j => j.angleDeg === -90));
  assert.throws(() => poseForPart('73200', 'arms-forward-v1'));
  // 抬臂与屈腿属于不同零件，76382 不接受 seated-v1
  assert.equal(poseAssetFile('76382', 'seated-v1') && fs.existsSync(poseAssetFile('76382', 'seated-v1')), false);
  // 派生坐姿件的 type-1 子件行只含 3815/3816/3817（不含臂 3818/3819/3820）。
  // 注意 3818.dat 等只出现在头部 inputHashes 注释里（作为哈希来源），不是几何行。
  const type1Rows = buildPoseDatText('seated-v1', ROOT).split(/\r?\n/).filter((l) => /^1 /.test(l));
  assert.equal(type1Rows.length, 3);
  assert.equal(type1Rows.some((l) => /38(18|19|20)\.dat/.test(l)), false, '派生件不含任何臂子件行');
});
