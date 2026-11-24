// 60239 说明书还原的结构性回归（2026-11-09）
//
// 与 P18 成品验收的分工：这里不重复「BOM 91 件 / validate 零警告 / status=complete」等全局断言，
// 只守本轮独立对照官方说明书后已确认的装配关系。断言尽量用「关系」而非镜像坐标值：
//   · 用 partBoxes 求旋转后的真实世界包围盒（长轴/短轴、车宽内/外）；
//   · 用 partConnectors 检查「凸点—底孔」是否真的重合（距离 0），确属真实扣合；
//   · 测试模型从 examples/60239.brick.json 读取，不改 core / 目录 / LDraw / 既有测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { partBoxes, partConnectors, validate } from '../src/core/core.js';
import { loadCatalog } from '../scripts/gen-60239-manual-v3.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalog = await loadCatalog();
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/60239.brick.json'), 'utf8'));
const byId = new Map(model.parts.map((p) => [p.id, p]));

const partMap = {
  p001: 'chassis',
  p096: 'lightbar',
  p112: 'headlampL',
  p115: 'headlampR',
  p111: 'nosePlate',
  p130: 'rearWindow',
  p131: 'rearGlass',
  p049: 'rearSlope1',
  p050: 'rearSlope2',
  p093: 'hood',
  p110: 'frontBumper',
  p114: 'frontFace',
  p094: 'windshield',
  p161: 'minifig',
  p162: 'minifigTorso',
  p163: 'minifigHead',
  p164: 'minifigHat',
};

const part = (id) => {
  const actualId = byId.has(id) ? id : partMap[id];
  const p = byId.get(actualId || id);
  assert.ok(p, `模型里应有零件 ${id} (mapped: ${actualId})`);
  return p;
};

/** 精确多盒世界包围盒（x/z 单位格，y 单位片）。 */
function extent(id) {
  const p = part(id);
  const boxes = partBoxes(p, catalog.parts[p.part]);
  assert.ok(boxes.length, `${id} 应有精确包围盒`);
  const axis = (k0, k1) => [Math.min(...boxes.map((b) => b[k0])), Math.max(...boxes.map((b) => b[k1]))];
  const [x0, x1] = axis('x0', 'x1'), [y0, y1] = axis('y0', 'y1'), [z0, z1] = axis('z0', 'z1');
  return { x0, x1, y0, y1, z0, z1, spanX: x1 - x0, spanZ: z1 - z0 };
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

/** 用目录连接器验证 snap 的凸点—底孔真的重合（不是手算坐标）。 */
function snapStudCoincides(childId) {
  const p = part(childId);
  assert.ok(p.snap && p.snap.on, `${p.id} 必须有 snap 关系（禁止手算悬空坐标）`);
  const parent = byId.get(p.snap.on);
  assert.ok(parent, `${p.id} 的父件 ${p.snap.on} 必须存在`);
  const ps = partConnectors(parent, catalog.parts[parent.part]).studs[p.snap.stud];
  const rs = partConnectors(p, catalog.parts[p.part]).receptors[p.snap.receptor];
  assert.ok(ps, `${p.id} 的父件 ${parent.id} 缺少 stud #${p.snap.stud}`);
  assert.ok(rs, `${p.id} 缺少 receptor #${p.snap.receptor}`);
  const d = Math.hypot(...ps.pos.map((v, i) => v - rs.pos[i]));
  assert.ok(d < 1e-4, `${p.id} 的凸点与底孔应精确重合，实际距离 ${d}`);
  return { p, parent, studPos: ps.pos };
}

// 车身主尺度（底盘 28324 为 6×12，x 车长、z 车宽）
const CAR = extent('p001');
const CAR_Z = [CAR.z0, CAR.z1];
const CAR_Z_MID = (CAR.z0 + CAR.z1) / 2;

test('M1 车顶警灯 2431 横向沿车宽 z，真实扣在车顶 98281 凸点上（page-31/32/33 Step43/44）', () => {
  const light = part('p096');
  assert.equal(light.part, '2431');
  assert.equal(light.color, 33, '应为透明蓝 1×4 警灯条');
  const e = extent('p096');
  assert.ok(e.spanZ > e.spanX * 2,
    `长轴应沿车宽 z，实际 spanZ=${e.spanZ} spanX=${e.spanX}（旧错误：沿车长 x）`);
  assert.ok(e.z0 >= CAR_Z[0] && e.z1 <= CAR_Z[1],
    `警灯条应在车身宽度 ${JSON.stringify(CAR_Z)} 内，实际 z[${e.z0},${e.z1}]`);
  const { parent } = snapStudCoincides('p096');
  assert.equal(parent.part, '98281', '警灯必须扣在车顶 98281 上');
  assert.equal(light.step, 44, 'Step 44，与 page-32 一致');
});

test('M2 两颗 98138 大灯同 y 层、沿 z 左右水平对称，且各自真实扣在 3020 大板凸点上（page-25/27 Step35/38）', () => {
  const L = extent('p112'), R = extent('p115');
  assert.equal(part('p112').part, '98138');
  assert.equal(part('p115').part, '98138');
  assert.ok(near(L.y0, R.y0) && near(L.y1, R.y1),
    `两灯必须同 y 层（旧错误：y=0.5 与 y=3 上下叠放），实际 L y[${L.y0},${L.y1}] R y[${R.y0},${R.y1}]`);
  const lc = (L.z0 + L.z1) / 2, rc = (R.z0 + R.z1) / 2;
  assert.ok((lc < CAR_Z_MID && rc > CAR_Z_MID) || (lc > CAR_Z_MID && rc < CAR_Z_MID),
    `两灯应分居车宽中线 z=${CAR_Z_MID} 两侧，实际中心 z=${lc}/${rc}`);
  assert.ok(near(Math.abs(CAR_Z_MID - lc), Math.abs(rc - CAR_Z_MID)),
    `两灯应关于车宽中线镜像对称，实际偏移 ${CAR_Z_MID - lc} / ${rc - CAR_Z_MID}`);
  for (const id of ['p112', 'p115']) {
    const { parent } = snapStudCoincides(id);
    assert.equal(parent.part, '3020', `${id} 应扣在前保 3020 大板表面`);
  }
  // 让位件 p111 仍真实扣在同一块 3020 上，不能靠删件腾位置
  assert.equal(part('p111').part, '3023b');
  assert.equal(snapStudCoincides('p111').parent.id, part('p112').snap.on);
});

test('M3 尾翼 47456 与玻璃 3069b 位于车身 z 范围内、后舱两条 60477 坡砖之间，且串联真实扣合（page-20/21/22/31 Step25/27/29/43）', () => {
  const wing = extent('p130'), glass = extent('p131');
  const slopes = ['p049', 'p050'].map(extent);
  assert.equal(part('p130').part, '47456');
  assert.equal(part('p131').part, '3069b');
  for (const [name, e] of [['尾翼', wing], ['玻璃', glass]]) {
    assert.ok(e.z0 >= CAR_Z[0] - 0.01 && e.z1 <= CAR_Z[1] + 0.01,
      `${name} 应回到车身 z ${JSON.stringify(CAR_Z)} 内，实际 z[${e.z0},${e.z1}]（旧错误：z4..8 悬出车外）`);
  }
  assert.ok(wing.x0 > CAR.x1 - 3 && glass.x0 > CAR.x1 - 3,
    '尾翼与玻璃应位于后舱（x 接近车尾），不是车头');
  assert.ok(slopes.every((s) => s.x0 < CAR.x1 && s.x1 > CAR.x1 - 5),
    '两条 60477 后坡砖应同处后舱，作为官方 page-22/31 的位置参照');
  // 官方 Step25 的层级：3069b 扣在 47456 顶凸点上；47456 扣在后甲板 y=7.5 平台件上
  const g = snapStudCoincides('p131');
  assert.equal(g.parent.id, part('p130').id, '玻璃应直接扣在尾翼顶凸点上');
  assert.equal(part('p130').step, 25);
  assert.equal(part('p131').step, 25);
  assert.equal(snapStudCoincides('p130').parent.part, '34103',
    '尾翼应扣回官方 Step23 的 34103 跳板凸点（不再挂在 43722a 让位姿态）');
});

test('M4 前机盖 93606 长轴沿车长 x、宽度在车身内居中，且真实扣在车头台阶上（page-28/31/32 Step39/43/44）', () => {
  const e = extent('p093');
  assert.equal(part('p093').part, '93606');
  assert.ok(e.spanX > e.spanZ * 1.5,
    `机盖 4 格长轴应沿车长 x，实际 spanX=${e.spanX} spanZ=${e.spanZ}（旧错误：rot180 长轴沿 z）`);
  assert.ok(e.z0 >= CAR_Z[0] && e.z1 <= CAR_Z[1],
    `机盖应在车身宽度内，实际 z[${e.z0},${e.z1}]`);
  const mid = (e.z0 + e.z1) / 2;
  assert.ok(near(mid, CAR_Z_MID), `机盖应在车宽中线 z=${CAR_Z_MID} 居中，实际 z 中心 ${mid}`);
  assert.ok(e.x0 < 0 && e.x1 < CAR.x1 / 2,
    `机盖应处于车头 -x 侧，实际 x[${e.x0},${e.x1}]`);
  const { parent } = snapStudCoincides('p093');
  assert.equal(parent.part, '3021', '机盖底孔应扣在车头红板 3021 台阶上');
  assert.equal(part('p093').step, 39);
});

test('M5 meta.front 指向真实车头 -x，说明书还原已完成验证', () => {
  const frontParts = ['p110', 'p114', 'p093'].map(extent);   // 前保基座 / 大板 / 机盖
  const windscreen = extent('p094');
  const rearParts = ['p130', 'p131'].map(extent);
  assert.ok(frontParts.every((e) => e.x1 < CAR.x1 / 2),
    '前保与机盖应全在 x 前半段');
  assert.ok(windscreen.x0 < CAR.x1 / 2, '挡风玻璃起点应在车头侧（其后缘可越过车长中线）');
  assert.ok(rearParts.every((e) => e.x0 > CAR.x1 / 2),
    '尾翼/玻璃应全在 x 后半段');
  assert.equal(model.meta.front, '-x', '车头在 -x，旧值 +x 与实际相反');
  assert.equal(model.meta.status, 'manual-reconstruction-verified', 'v3 说明书还原状态已完成验证');
  assert.equal(model.meta.incomplete, false);
});

test('M6 官方 page-33 人仔坐姿正向验收：seated-v1 屈腿坐姿稳坐驾驶舱，零错误零警告', () => {
  const ids = ['p161', 'p162', 'p163', 'p164'];
  assert.deepEqual(ids.map((id) => part(id).part), ['73200', '76382', '3626b', '11303']);
  const hips = part('p161');
  assert.equal(hips.pose, 'seated-v1', '人仔必须采用真实屈腿坐姿 seated-v1');
  assert.equal(hips.rot, 270);
  const cockpit = extent('p001'); // 底盘
  const legs = extent('p161');
  assert.ok(legs.x0 >= cockpit.x0 && legs.x1 <= cockpit.x1 && legs.z0 >= cockpit.z0 && legs.z1 <= cockpit.z1,
    '人仔下肢必须真实位于车身座舱内部');
  const res = validate(model, catalog, { seamAudit: true, motionAudit: true });
  assert.equal(res.ok, true);
  assert.equal(res.errors.length, 0);
  assert.equal(res.warnings.length, 0);
  assert.equal(res.stats.connectedComponents, 3, '车体含座姿人仔 + 2 路障共 3 个连通分量');
});
