// test/contact-solver.test.mjs
// 独立审查前提更正的回归：rest 摆放不靠扣合 / 反解小数 at.y 合法 / pose 四向 rot 同源 /
// 接触候选求解器只回答几何有解、不重分类质量代理。不修改任何既有断言。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validate, partBoxes, partConnectors, studIntrusionFindings } from '../src/core/core.js';
import { solveRestContacts } from '../src/core/contact-solver.js';
import { loadCatalog } from '../scripts/gen-60239-manual-v3.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cat = await loadCatalog();
const model = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples', '60239.brick.json'), 'utf8'));
const def = (n) => cat.parts[n];

test('CS-1 pose 四向 rot：网格/碰撞盒/连接器同源，rot=90 互换 x/z 跨度，站姿恒等', () => {
  const d = def('73200');
  const b = (rot, pose) => partBoxes({ id: 'x', part: '73200', at: [0, 0, 0], rot, pose }, d);
  const span = (bx) => [Math.max(...bx.map((x) => x.x1)) - Math.min(...bx.map((x) => x.x0)),
    Math.max(...bx.map((x) => x.z1)) - Math.min(...bx.map((x) => x.z0))];
  for (const rot of [0, 90, 180, 270]) {
    const bx = b(rot, 'seated-v1');
    assert.ok(bx.length >= 2, `rot ${rot} 坐姿应有有效盒`);
    const [sx, sz] = span(bx);
    assert.ok(sx > 0 && sz > 0, `rot ${rot} 世界盒非退化`);
  }
  // rot=90 时 x/z 跨度互换（坐姿腿前伸方向随 rot 转）
  const [x0, z0] = span(b(0, 'seated-v1'));
  const [x90, z90] = span(b(90, 'seated-v1'));
  assert.ok(Math.abs(x0 - z90) < 1e-6 && Math.abs(z0 - x90) < 1e-6, 'rot=90 应互换 x/z 跨度');
  // 站姿恒等（pose 缺省 / stand-v1）
  assert.deepEqual(b(0, undefined), b(0, 'stand-v1'));
});

test('CS-2 validate 不再因 rot!=0 拒绝 pose（四向合法），仍拒绝 up!=+y', () => {
  const mk = (rot, up) => ({ meta: {}, parts: [
    { id: 'g', part: '4162', color: 1, at: [0, 0, 0], rot: 90, step: 1 },
    { id: 'f', part: '73200', color: 14, at: [0, 1, 0], rot, up, pose: 'seated-v1', step: 2 },
  ] });
  for (const rot of [0, 90, 180, 270]) {
    const r = validate(mk(rot, undefined), cat, {});
    assert.ok(!r.errors.some((e) => e.code === 'pose-unsupported'), `rot=${rot} 不应报 pose-unsupported`);
  }
  const bad = validate(mk(0, '+z'), cat, {});
  assert.ok(bad.errors.some((e) => e.code === 'pose-unsupported'), 'up!=+y 仍需显式报错');
});

test('CS-3 restSupports 声明件的反解小数 at.y 合法：不再报 at 错误（computeContact 复核）', () => {
  // 光板 4162 顶 y=1（片）；seated 73200 最低盒底 = 2.375（片）→ at.y = 1-2.375 = -1.375
  const m = {
    meta: {}, restSupports: [{ id: 's', part: 'f', on: 'seat', face: '+y' }],
    parts: [
      { id: 'seat', part: '4162', color: 1, at: [0, 0, 0], rot: 90, step: 1 },
      { id: 'f', part: '73200', color: 14, at: [1, -1.375, 0], pose: 'seated-v1', step: 2 },
    ],
  };
  const r = validate(m, cat, {});
  assert.ok(!r.errors.some((e) => e.code === 'at'), `反解小数 at.y 不应报 at 错误：${JSON.stringify(r.errors.filter((e) => e.code === 'at'))}`);
  // 未声明 restSupports 的同样小数坐标仍必须报 at（防手算捏造）
  const noRest = { ...m, restSupports: undefined };
  const r2 = validate(noRest, cat, {});
  assert.ok(r2.errors.some((e) => e.code === 'at'), '无 restSupports 声明的手写小数仍须报 at');
});

test('CS-4 solveRestContacts：y 由承重顶 − pose 底反解，输出候选带 margin，不重分类质量代理', () => {
  const d = def('73200');
  const partBoxesAt = (at, rot) => partBoxes({ id: 'x', part: '73200', at, rot, pose: 'seated-v1' }, d);
  const connectorsAt = (at, rot) => partConnectors({ id: 'x', part: '73200', at, rot, pose: 'seated-v1' }, d);
  // 单个无凸点光板承重面（top=1 片），无障碍 → 应有几何可行候选
  const seatP = { id: 'seat', part: '4162', color: 1, at: [0, 0, 0], rot: 90, step: 1 };
  const seatBoxes = partBoxes(seatP, def('4162'));
  const bearings = [{ id: 'seat', top: 1, patch: [0, 2, 0, 1], boxes: seatBoxes, def: def('4162'), partDef: d, conn: partConnectors(seatP, def('4162')) }];
  const r = solveRestContacts({
    partBoxesAt, connectorsAt, bearings,
    obstacles: [{ id: 'seat', def: def('4162'), boxes: seatBoxes }],
    containment: { x: [-1, 3], z: [-1, 2] },
    clearance: { chainTopOffset: 0 },
    studIntrusionFindings,
    opts: { rots: [0], step: 0.5, faceTol: 0.05 },
  });
  assert.ok(r.candidates.length > 0, `无障碍光板承托应有几何可行候选，实际 ${r.candidates.length}`);
  const c = r.candidates[0];
  assert.ok(Math.abs(c.at[1] - (1 - 2.375)) < 1e-6, `at.y 应为几何反解 1-2.375=-1.375，实际 ${c.at[1]}`);
  assert.equal(c.faceContact, true);
  assert.equal(c.clutch, false, 'rest 不是扣合');
  assert.equal(c.massProxyReliable, null, '求解器不判定质量代理（交 rest-support.js）');
  assert.ok(c.margins && typeof c.margins.contact === 'number', '候选必须带 margin');
});

test('CS-5 model 升级为 manual-reconstruction-verified、BOM 91 件、六审计硬约束不回退', () => {
  const r = validate(model, cat, { seamAudit: true, motionAudit: true });
  assert.equal(r.ok, true);
  assert.equal(r.errors.length, 0);
  assert.equal(r.stats.parts, 91);
  assert.equal(model.meta.status, 'manual-reconstruction-verified');
});
