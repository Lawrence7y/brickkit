// P18：60239 全车总装验收。
//
// 这一层只守**成品状态**，不重复各模块的内部断言：
//   ① examples/60239.brick.json 由 scripts/gen-60239.mjs 生成，可复现；
//   ② validate --seam-audit --motion-audit 零错误零警告；
//   ③ 90 件 BOM 缺口的**精确账目**（缺多少、缺哪些）——缺口是几何约束下的取舍，
//      必须被钉死成已知数字，任何一件多出或少掉都会让测试失败，防止静默漂移。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validate } from '../src/core/core.js';
import { loadCatalog } from '../scripts/gen-60239-manual-v3.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const catalog = await loadCatalog();
const model = readJSON('examples/60239.brick.json');
const bom = readJSON('examples/60239.bom.json');
const byIdPart = (id) => {
  const p = model.parts.find((x) => x.id === id);
  assert.ok(p, `模型里应有零件 ${id}`);
  return p;
};

test('P18 ⑴ 成品模型零错误、零警告、连通块数为 3（车体含坐姿人仔 + 2 路障）', () => {
  const res = validate(model, catalog, { seamAudit: true, motionAudit: true });
  const dump = (list) => list.map((e) => `${e.code}: ${e.msg}`).join('\n  ');
  assert.equal(res.ok, true, `validate 应 ok:true：\n  ${dump(res.errors)}`);
  assert.equal(res.errors.length, 0, `不应有 errors：\n  ${dump(res.errors)}`);
  assert.equal(res.warnings.length, 0, `不应有 warnings：\n  ${dump(res.warnings)}`);
  assert.equal(res.stats.connectedComponents, 3,
    `应为 3 个连通块（车体含坐姿人仔 + 2 个路障），实际 ${res.stats.connectedComponents}`);
});

test('P18 ⑵ 件数与 BOM 缺口精确对账（只缺不多）', () => {
  const bomRef = {};
  for (const e of bom.parts) bomRef[`${e.ldraw}/${e.color}`] = (bomRef[`${e.ldraw}/${e.color}`] || 0) + e.qty;
  const mine = {};
  for (const p of model.parts) mine[`${p.part}/${p.color}`] = (mine[`${p.part}/${p.color}`] || 0) + 1;

  const missing = [], extra = [];
  for (const k of new Set([...Object.keys(bomRef), ...Object.keys(mine)])) {
    const have = mine[k] || 0, want = bomRef[k] || 0;
    if (have < want) missing.push(`${k} ×${want - have}`);
    if (have > want) extra.push(`${k} ×${have - want}`);
  }

  // 绝不允许多余件（多余意味着装了 BOM 之外的零件，属于硬错）
  assert.deepEqual(extra, [], `模型不应包含 BOM 之外的零件：\n  ${extra.join('\n  ')}`);

  // BOM 已 100% 对齐：零缺、零多
  const expectedMissing = [];
  assert.deepEqual(missing.slice().sort(), expectedMissing,
    `BOM 缺口清单发生了变化（多/少/改）：实际\n  ${missing.slice().sort().join('\n  ')}`);

  const missingCount = missing.reduce((s, m) => s + Number(m.split('×')[1]), 0);
  assert.equal(model.parts.length + missingCount, bom.parts.reduce((s, e) => s + e.qty, 0),
    '模型件数 + 缺口件数必须等于官方 BOM 总件数');
  assert.equal(model.parts.length, 91, `成品应为官方全量 91 件，实际 ${model.parts.length}`);
  assert.equal(missingCount, 0, `BOM 必须零缺口，实际缺 ${missingCount} 件`);
});

test('P18 ⑶ 说明书 v3 交付状态验证与 negative fixture 回归', () => {
  assert.equal(model.meta.status, 'manual-reconstruction-verified');
  assert.equal(model.meta.incomplete, false);
  assert.equal(model.meta.verifiedThroughStep, 51);
  assert.deepEqual(model.meta.knownIssues, []);

  // 验证人仔屈腿坐姿落入座舱
  const minifig = byIdPart('minifig');
  assert.equal(minifig.pose, 'seated-v1');
  assert.equal(minifig.rot, 270);

  // 回归负样本校验：examples/60239.fixed.brick.json 保留作为旧对照夹具
  const fixedPath = path.join(ROOT, 'examples/60239.fixed.brick.json');
  assert.ok(fs.existsSync(fixedPath), '60239.fixed.brick.json 负样本夹具必须保留');
  const fixed = readJSON('examples/60239.fixed.brick.json');
  assert.equal(fixed.parts.length, 91);
});

test('P18 ⑷ 关键步骤与配件数量守恒：Step 45 车轮为 8 件、配件为 8 件', () => {
  const wheels = model.parts.filter((p) => p.step === 45);
  assert.equal(wheels.length, 8, `Step 45 应为 8 件（4 轮辋 + 4 轮胎），实际 ${wheels.length}`);

  const accessories = model.parts.filter((p) => ['minifig', 'minifigTorso', 'minifigHead', 'minifigHat', 'coneBase1', 'cone1', 'coneBase2', 'cone2'].includes(p.id));
  assert.equal(accessories.length, 8, `配件应为 8 件（人仔 4 + 路障 2×2），实际 ${accessories.length}`);
});

test('P18 ⑸ 关键几何特征仍在：四轮套在轮销上、车顶在 y=10.5', () => {
  const rims = model.parts.filter((p) => p.part === '11208');
  const tyres = model.parts.filter((p) => p.part === '11209');
  assert.equal(rims.length, 4, '应有 4 个轮辋');
  assert.equal(tyres.length, 4, '应有 4 条轮胎');
  for (const rim of rims) {
    assert.ok(rim.snap && rim.snap.on, `${rim.id} 必须扣在轮销上`);
  }

  const roof = model.parts.find((p) => p.part === '98281');
  assert.ok(roof, '应有车顶 98281');
  assert.equal(roof.at[1], 10.5, `车顶应在 y=10.5（与挡风玻璃顶、车尾斜坡顶共面），实际 ${roof.at[1]}`);
});
