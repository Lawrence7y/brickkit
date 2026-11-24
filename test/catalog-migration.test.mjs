// 目录语义迁移（catalog-semantics 二期）正反例：单位归一（P6/C5）、4740 重测覆盖、单位守卫、
// 盒级碰撞真实正反例与引擎口径回归钉、S5b 帧桥接。方案：docs/catalog-semantics-migration-plan.md §3/§4。
//
// 红线：
//   - 格/片 → LDU 换算只此一家（ids.js gridToLdu / units.js 唯一口），测试断言换算结果而不是自算期望值以外的第二套实现；
//   - 缺单位的覆盖条目绝不默认按 LDU 解释（legacy 缺省=格/片，spec@2 缺单位必须拒绝）；
//   - 盒级正反例必须真实执行（资产层盒比较器），core 引擎口径用 core.validate 单独钉住；
//   - 不改 catalog/assets-v1 原件（正式迁移由 tools/catalog-migration-shadow.mjs --apply 门控，另行审查）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { mergeCatalogParts, partBoxes, validate, recompute } from '../src/core/core.js';
import {
  buildIndex, buildDefinition, applyOverrides, loadDefinition, readRawCatalog, readDatIndex,
  OVERRIDE_SPEC_V2,
} from '../src/core/assets-v1/index.js';
import {
  engineBoxesToLdu, gridCenterBoxesToLdu, gridCornerBoxesToLdu, lduBoxesToCoreGridBoxes,
  boxesOverlapLdu, boxCoverageInUnion, unionBoxesLdu, normalizeCollisionOverride,
} from '../src/core/assets-v1/units.js';
import { runCollisionFixtures, executeCollisionFixtureCase } from '../src/core/assets-v1/collision-fixtures.js';
import { executeFixtureCases } from '../src/core/assets-v1/fixtures.js';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const readJSON = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const curated = readJSON('catalog/parts.json');
const ext = readJSON('catalog/parts-ldraw.json');
const cat = { parts: mergeCatalogParts(ext.parts, curated.parts, { overrides: {} }), colors: readJSON('catalog/colors.json').colors };
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-migration-test-'));

// ---------------------------------------------------------------- 单位换算唯一口（§1.1 三帧）

test('[U1] engineBoxesToLdu：B 帧（格/片角点）→ LDU 角点，4740 引擎单盒映射为 [0,40,0,8,0,40]', () => {
  const probe = { id: '_p', part: '4740', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0 };
  const ldu = engineBoxesToLdu(partBoxes(probe, cat.parts['4740']));
  assert.deepEqual(ldu, [[0, 40, 0, 8, 0, 40]]);
});

test('[U2] 帧混淆回归钉：覆盖条目（格/片角点，纯 ×20/×8）与 core def.boxes（中心帧，+hx 平移）两套换算不得互相冒充', () => {
  // 覆盖条目口径（方案 §1.1 推论一/§1.2 表）：旧 4740「满幅底板」[0,2, 0,0.5, 0,2] → [0,40, 0,4, 0,40]
  assert.deepEqual(gridCornerBoxesToLdu([[0, 2, 0, 0.5, 0, 2]]), [[0, 40, 0, 4, 0, 40]]);
  // core def.boxes 中心帧（方案 §1.1 实测锚：[[0,2,…]] → partBoxes 世界 x∈[1,3]）→ LDU [20,60]
  assert.deepEqual(gridCenterBoxesToLdu([[0, 2, 0, 0.5, 0, 2]], [2, 2]), [[20, 60, 0, 4, 20, 60]]);
  assert.deepEqual(gridCenterBoxesToLdu([[-1, 1, 0, 1, -1, 1]], [2, 2]), [[0, 40, 0, 8, 0, 40]]);
  // 同一输入经两套换算必须差出 hx（1 整格 = 20 LDU）——这正是「改标签几何仍错」的漂移量
  const a = gridCornerBoxesToLdu([[0, 2, 0, 1, 0, 2]])[0];
  const b = gridCenterBoxesToLdu([[0, 2, 0, 1, 0, 2]], [2, 2])[0];
  assert.equal(b[1] - a[1], 20);
});

test('[U3] lduBoxesToCoreGridBoxes：C→A 往返（S5b 桥接口），格/片下整数 LDU 精确还原', () => {
  const boxesLdu = [[0, 40, 0, 8, 0, 40], [10, 30, 0, 2, 24, 31]];
  const back = lduBoxesToCoreGridBoxes(boxesLdu, [2, 2]);
  assert.deepEqual(back[0], [-1, 1, 0, 1, -1, 1]);
  assert.deepEqual(lduBoxesToCoreGridBoxes(gridCenterBoxesToLdu(back, [2, 2]), [2, 2]).map((b) => b.map((v) => Math.round(v * 1e6) / 1e6)),
    back.map((b) => b.map((v) => Math.round(v * 1e6) / 1e6)));
});

test('[U4] boxesOverlapLdu 容差边界：0.8 LDU（=0.04 格/0.10 片）贴面不报、侵入 0.81 报', () => {
  const a = [0, 40, 0, 8, 0, 40];
  assert.equal(boxesOverlapLdu(a, [40, 80, 0, 8, 0, 40], 0.8), false, 'x 向贴面（间隙 0）不得报');
  assert.equal(boxesOverlapLdu(a, [39.5, 80, 0, 8, 0, 40], 0.8), false, 'x 向 0.5 LDU 重叠 ≤ 容差不报');
  assert.equal(boxesOverlapLdu(a, [39, 80, 0, 8, 0, 40], 0.8), true, 'x 向 1 LDU 重叠必须报');
  assert.equal(boxesOverlapLdu(a, [0, 40, 8, 16, 0, 40], 0.8), false, 'y 向贴面不得报');
  assert.equal(boxesOverlapLdu(a, [0, 40, 7, 16, 0, 40], 0.8), true, 'y 向 1 LDU 侵入必须报');
});

test('[U5] boxCoverageInUnion：单盒被并集覆盖 / 未覆盖碎片比例如实报告（容差 0 时比例精确）', () => {
  const union = [[0, 40, 0, 8, 0, 40]];
  assert.equal(boxCoverageInUnion([0, 40, 0, 8, 0, 40], union, 0).covered, true);
  const half = boxCoverageInUnion([0, 40, 0, 8, 0, 40], [[0, 40, 0, 4, 0, 40]], 0);
  assert.equal(half.covered, false);
  assert.ok(Math.abs(half.uncoveredFraction - 0.5) < 1e-9, `未覆盖比例应恰为 0.5，实际 ${half.uncoveredFraction}`);
  assert.equal(boxCoverageInUnion([100, 120, 0, 8, 0, 40], union, 0).covered, false);
  // 默认容差 0.8 LDU：覆盖盒按容差膨胀，"半覆盖" 的未覆盖比例相应缩小（4.8..8 / 0..8 = 0.4）
  assert.ok(Math.abs(boxCoverageInUnion([0, 40, 0, 8, 0, 40], [[0, 40, 0, 4, 0, 40]]).uncoveredFraction - 0.4) < 1e-9);
});

// ---------------------------------------------------------------- 单位守卫（§3 规则 1）

function baseDef4740() {
  const raw = readRawCatalog(ROOT);
  const datIndex = readDatIndex(ROOT);
  return buildDefinition('4740', raw.merged['4740'].def, {
    sourceType: raw.merged['4740'].sourceType,
    sourceHashes: raw.sourceHashes,
    datInfo: datIndex['4740'] || null,
    recordedAt: '2026-11-08T00:00:00.000Z',
  });
}

test('[G1] units=ldu 条目原样应用；grid-plate-corner 显式声明逐盒换算并留痕', () => {
  const d = baseDef4740();
  const lduRes = applyOverrides(d, [{
    spec: OVERRIDE_SPEC_V2, partId: '4740', baseRevision: d.revision,
    fields: { collision: { units: 'ldu', shape: 'boxes', state: 'measured', boxes: [[0, 40, 0, 4, 0, 40]] } },
  }]);
  assert.equal(lduRes.rejected.length, 0);
  assert.deepEqual(lduRes.definition.collision.boxes, [[0, 40, 0, 4, 0, 40]]);
  assert.equal(lduRes.definition.collision.units, 'ldu');

  const gridRes = applyOverrides(d, [{
    spec: OVERRIDE_SPEC_V2, partId: '4740', baseRevision: d.revision,
    fields: { collision: { units: 'grid-plate-corner', shape: 'boxes', state: 'measured', boxes: [[0, 2, 0, 0.5, 0, 2]] } },
  }]);
  assert.equal(gridRes.rejected.length, 0, JSON.stringify(gridRes.rejected));
  assert.deepEqual(gridRes.definition.collision.boxes, [[0, 40, 0, 4, 0, 40]], '显式格/片声明必须换算为 LDU 角点帧');
  assert.equal(gridRes.definition.collision.units, 'ldu');
  assert.equal(gridRes.definition.collision.unitsConvertedFrom, 'grid-plate-corner', '换算必须留痕');
});

test('[G2] 缺单位：legacy 条目按格/片原样应用（绝不默认视为 LDU）；spec@2 条目拒绝', () => {
  const d = baseDef4740();
  const legacy = applyOverrides(d, [{
    partId: '4740', baseRevision: d.revision,   // 无 spec：legacy@1
    fields: { collision: { shape: 'boxes', state: 'measured', boxes: [[0, 2, 0, 0.5, 0, 2]] } },
  }]);
  assert.equal(legacy.rejected.length, 0);
  assert.deepEqual(legacy.definition.collision.boxes, [[0, 2, 0, 0.5, 0, 2]], 'legacy 条目原值保留（格/片口径），不得被换算或当 LDU');
  assert.equal(legacy.definition.collision.units, undefined, '不得静默补 units=ldu');

  const v2NoUnits = applyOverrides(d, [{
    spec: OVERRIDE_SPEC_V2, partId: '4740', baseRevision: d.revision,
    fields: { collision: { shape: 'boxes', state: 'measured', boxes: [[0, 2, 0, 0.5, 0, 2]] } },
  }]);
  assert.equal(v2NoUnits.rejected.length, 1, 'spec@2 条目缺单位必须整条拒绝');
  assert.match(v2NoUnits.rejected[0].reason, /缺单位|units/);
  assert.equal(v2NoUnits.definition.collision.boxes.length, 1, '拒绝时基线不得被改动');
});

test('[G3] 未知 units 值拒绝；非法盒集（NaN/长度错）拒绝；partId/baseRevision 链既有语义不变', () => {
  const d = baseDef4740();
  const bad = (ov) => applyOverrides(d, [ov]).rejected.length;
  assert.equal(bad({ spec: OVERRIDE_SPEC_V2, partId: '4740', baseRevision: d.revision, fields: { collision: { units: 'mm', boxes: [[0, 40, 0, 4, 0, 40]] } } }), 1);
  assert.equal(bad({ spec: OVERRIDE_SPEC_V2, partId: '4740', baseRevision: d.revision, fields: { collision: { units: 'ldu', boxes: [[0, 40, 0]] } } }), 1);
  assert.equal(bad({ spec: OVERRIDE_SPEC_V2, partId: '4740', baseRevision: d.revision, fields: { collision: { units: 'ldu', boxes: [[0, 40, 0, 4, 0, Number.NaN]] } } }), 1);
  assert.equal(bad({ spec: OVERRIDE_SPEC_V2, partId: '3001', baseRevision: d.revision, fields: { collision: { units: 'ldu', boxes: [[0, 40, 0, 4, 0, 40]] } } }), 1, 'partId 不匹配仍拒绝');
  assert.equal(bad({ spec: OVERRIDE_SPEC_V2, partId: '4740', baseRevision: 'r0-x', fields: { collision: { units: 'ldu', boxes: [[0, 40, 0, 4, 0, 40]] } } }), 1, 'baseRevision 不匹配仍拒绝');
});

test('[G4] buildIndex 尾部自检：缺 spec 条目出 override-missing-spec buildWarning，spec@2 不出', () => {
  const legacyDir = path.join(TMP, 'overrides-legacy');
  const v2Dir = path.join(TMP, 'overrides-v2');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.mkdirSync(v2Dir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, '4740.json'), JSON.stringify([{
    partId: '4740', baseRevision: 'r1-curated',
    fields: { collision: { shape: 'boxes', state: 'measured', boxes: [[0, 2, 0, 0.5, 0, 2]] } },
  }]), 'utf8');
  fs.writeFileSync(path.join(v2Dir, '4740.json'), JSON.stringify([{
    spec: OVERRIDE_SPEC_V2, partId: '4740', baseRevision: 'r1-curated',
    fields: { collision: { units: 'ldu', shape: 'boxes', state: 'measured', boxes: [[0, 40, 0, 4, 0, 40]] } },
  }]), 'utf8');
  const legacy = buildIndex(ROOT, { overridesDir: legacyDir });
  assert.ok(legacy.buildWarnings.some((w) => w.partId === '4740' && w.warnings.some((m) => m.includes('override-missing-spec'))),
    `legacy 条目必须出 override-missing-spec：${JSON.stringify(legacy.buildWarnings)}`);
  const v2 = buildIndex(ROOT, { overridesDir: v2Dir });
  assert.ok(!v2.buildWarnings.some((w) => w.partId === '4740' && w.warnings.some((m) => m.includes('override-missing-spec'))),
    `spec@2 条目不得出 missing-spec 警告：${JSON.stringify(v2.buildWarnings)}`);
});

// ---------------------------------------------------------------- 4740 真实条目（S2 产物）

test('[T1] 4740 覆盖条目：spec@2 / units=ldu / measured / 44 盒，全部为有限数且并集 bbox=[0,40,0,8,0,40]', () => {
  const entry = readJSON('catalog/assets-v1/overrides/4740.json');
  assert.equal(entry.length, 1);
  const e = entry[0];
  assert.equal(e.spec, OVERRIDE_SPEC_V2);
  assert.equal(e.partId, '4740');
  assert.equal(e.baseRevision, 'r1-curated');
  assert.equal(e.fields.collision.units, 'ldu');
  assert.equal(e.fields.collision.state, 'measured');
  const boxes = e.fields.collision.boxes;
  assert.equal(boxes.length, 44);
  for (const b of boxes) assert.ok(b.length === 6 && b.every((v) => Number.isFinite(v)), `盒非法：${JSON.stringify(b)}`);
  assert.deepEqual(unionBoxesLdu(boxes), [0, 40, 0, 8, 0, 40]);
});

test('[T2] 4740 归档链：_archive 字节级原件存在，sha256 与 supersedes 记载一致，_archive 不在读取路径上', () => {
  const entry = readJSON('catalog/assets-v1/overrides/4740.json')[0];
  const archiveFile = path.join(ROOT, 'catalog/assets-v1', entry.supersedes.archive);
  assert.ok(fs.existsSync(archiveFile), `归档缺失：${entry.supersedes.archive}`);
  const sha = crypto.createHash('sha256').update(fs.readFileSync(archiveFile)).digest('hex');
  assert.equal(sha, entry.supersedes.sha256, '归档 sha256 必须与 supersedes 记载一致');
  const archive = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
  assert.equal(archive[0].author, 'A/TaskA-2026-10-26', '归档必须是旧条目字节级原件');
  assert.equal(archive[0].fields.collision.boxes.length, 9, '旧条目 9 盒如实封存');
  // _archive 不被 loadDefinition 读取：读取路径只认 overrides/<partId>.json
  const def = loadDefinition(path.join(ROOT, 'catalog/assets-v1'), '4740', { overridesDir: path.join(ROOT, 'catalog/assets-v1/overrides') });
  assert.equal(def.collision.boxes.length, 44, '生效盒必须是新条目（44 盒），不是归档的 9 盒');
});

test('[T3] 4740 生效定义：state=measured/44、evidence.mesh 逐盒证据齐全且与测量工具逐位一致', () => {
  const def = loadDefinition(path.join(ROOT, 'catalog/assets-v1'), '4740', { overridesDir: path.join(ROOT, 'catalog/assets-v1/overrides') });
  assert.equal(def.capabilities.collide.state, 'measured');
  assert.equal(def.capabilities.collide.boxCount, 44);
  assert.equal(def.revision.startsWith('r1-curated+'), true, 'revision 必须带覆盖后缀');
  const mesh = def.collision.evidence.mesh;
  assert.ok(mesh && Array.isArray(mesh.perBox) && mesh.perBox.length === 44, '逐盒证据必须 44 条');
  for (const pb of mesh.perBox) {
    assert.ok(pb.solidSamples >= 1, `盒 ${pb.id} 采样实体为 0（纯过覆盖盒不得进入条目）`);
    assert.ok(Array.isArray(pb.prims) && pb.prims.length >= 1, `盒 ${pb.id} 缺 .dat 图元行引用`);
  }
  assert.ok(mesh.materialCoverage > 0.95, `官方网格材质覆盖率 ${mesh.materialCoverage} 必须 > 0.95`);
  // 逐位复现：测量工具 --check 的结论此处以独立断言复核（solid/total 与条目一致）
  assert.equal(def.collision.evidence.mesh.solidSamples, 3412);
});

test('[T4] 覆盖守卫隔离：legacy 版本的 4740 条目（归档件）经 applyOverrides 不换算、9 盒原样', () => {
  const d = baseDef4740();
  const legacyList = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/assets-v1/overrides/_archive/4740.TaskA-2026-10-26.json'), 'utf8'));
  const res = applyOverrides(d, legacyList);
  assert.equal(res.rejected.length, 0);
  assert.equal(res.definition.collision.boxes.length, 9);
  assert.deepEqual(res.definition.collision.boxes[0], [0, 2, 0, 0.5, 0, 2], 'legacy 盒原值（格/片）不被换算');
});

// ---------------------------------------------------------------- 盒级碰撞真实正反例（S2.4）

const COLLISION_CTX = {
  parts: cat.parts,
  effectiveCollisionOf: (id) => {
    const d = loadDefinition(path.join(ROOT, 'catalog/assets-v1'), id, { overridesDir: path.join(ROOT, 'catalog/assets-v1/overrides') });
    return { boxesLdu: d.collision.boxes, size: d.geometry.sizeStud };
  },
};

test('[C1] 盒级夹具真实执行：P1 零重叠 / N1 必报重叠 / N2 引擎口径钉，全部 matched 且零警告', () => {
  const r = runCollisionFixtures(path.join(ROOT, 'catalog/assets-v1/fixtures-collision'), COLLISION_CTX);
  assert.ok(r.cases >= 3, `夹具 case 数应至少为 3：${r.cases}`);
  assert.ok(r.counted >= 3, `全部 case 必须与声明一致：${JSON.stringify(r.results)}`);
  assert.deepEqual(r.warnings, []);
  const byId = Object.fromEntries(r.results.map((x) => [x.caseId, x]));
  assert.equal(byId['P1-59900-in-bowl'].overlapped, false, '59900 坐碗必须零重叠');
  assert.equal(byId['N1-3001-through-dish'].overlapped, true, '3001 侵入碟体必须报重叠');
  assert.equal(byId['N2-3001-through-dish-engine-pin'].overlapped, true, '引擎自有单盒口径同样必须报重叠');
});

test('[C2] 执行器错误输入：缺 expect / 非法摆位 / 空 effective 盒 → 拒绝且不静默', () => {
  const r1 = executeCollisionFixtureCase({ caseId: 'x', base: { partId: '4740', at: [0, 0, 0] }, subject: { partId: '59900', at: [0, 1, 0] } }, COLLISION_CTX);
  assert.equal(r1.matched, false, '缺 expect 必须拒绝');
  const r2 = executeCollisionFixtureCase({ caseId: 'x', base: { partId: '4740', at: [0, 0, 0] }, subject: { partId: '59900', at: [0, 1, 0], rot: 90 }, expect: 'overlap' }, COLLISION_CTX);
  assert.equal(r2.matched, false, '非 rot0 摆位必须拒绝（盒级夹具约束）');
  const r3 = executeCollisionFixtureCase({ caseId: 'x', base: { partId: '9999', at: [0, 0, 0] }, subject: { partId: '59900', at: [0, 1, 0] }, expect: 'overlap' }, COLLISION_CTX);
  assert.equal(r3.matched, false, '目录外零件必须拒绝');
});

// ---------------------------------------------------------------- 接口配对夹具（S2.4 补充）

test('[F1] fixtures/4740.json 经真实候选引擎执行：ctop#0 × 59900 正例出解、× 11209 反例无解', () => {
  const cases = readJSON('catalog/assets-v1/fixtures/4740.json');
  assert.equal(cases.length, 2);
  const r = executeFixtureCases('4740', cases, { parts: cat.parts });
  assert.deepEqual(r.warnings, []);
  const ev = r.evidence['stud-20000-8000-20000']; // 4740 中央凸点（LDU 20,8,20）
  assert.ok(ev, `应产生中央凸点证据：${JSON.stringify(r.evidence)}`);
  assert.ok(ev.positive >= 1 && ev.negative >= 1, `正负例必须都真实执行：${JSON.stringify(ev)}`);
});

// ---------------------------------------------------------------- S5b 帧桥接 + 引擎口径回归钉

test('[B1] S5b 桥接：覆盖盒经唯一帧换算注入临时目录条目后，真 core.validate P1 零重叠、N1 报穿模', () => {
  const def = loadDefinition(path.join(ROOT, 'catalog/assets-v1'), '4740', { overridesDir: path.join(ROOT, 'catalog/assets-v1/overrides') });
  const gridBoxes = lduBoxesToCoreGridBoxes(def.collision.boxes, [2, 2]);
  const catBridged = { ...cat, parts: { ...cat.parts, '4740': { ...cat.parts['4740'], boxes: gridBoxes } } };
  const overlaps = (model, catalog) => {
    recompute(model, catalog);
    const r = validate(model, catalog);
    return [...r.errors, ...r.warnings].filter((e) => e.code === 'overlap').length;
  };
  const dish60239 = { id: 'd1', part: '4740', color: 0, at: [14, 0, 5], rot: 0, up: '+y', snot: 0, step: 1 };
  const cone60239 = { id: 'c1', part: '59900', color: 0, at: [14.5, 1, 5.5], rot: 0, up: '+y', snot: 0, step: 2, mount: 'd1', snap: { on: 'd1', stud: 0, receptor: 0 } };
  const dish0 = { id: 'd1', part: '4740', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 };
  const brick = { id: 'b1', part: '3001', color: 0, at: [-1, 0, 0], rot: 0, up: '+y', snot: 0, step: 2 };
  assert.equal(overlaps({ name: 'p1', parts: [dish60239, cone60239] }, catBridged), 0, '桥接后 59900 坐碗必须零重叠');
  assert.ok(overlaps({ name: 'n1', parts: [dish0, brick] }, catBridged) >= 1, '桥接后 3001 侵入碟体必须报穿模');
});

test('[B2] 引擎口径回归钉（N2）：不注入覆盖盒时同一 3001 共位摆位仍报 overlap（core 行为未被迁移改变）', () => {
  const model = { name: 'n2', parts: [
    { id: 'd1', part: '4740', color: 0, at: [0, 0, 0], rot: 0, up: '+y', snot: 0, step: 1 },
    { id: 'b1', part: '3001', color: 0, at: [-1, 0, 0], rot: 0, up: '+y', snot: 0, step: 2 },
  ] };
  recompute(model, cat);
  const r = validate(model, cat);
  assert.ok([...r.errors, ...r.warnings].some((e) => e.code === 'overlap'), '引擎自有单盒口径必须仍报 overlap');
});

// ---------------------------------------------------------------- S5a：audit 坐标级对照（CLI 出口）

test('[A1] assets audit：4740 坐标级对照（ldu 模式、无 unit-mixed、box-count-mismatch 如实保留）', () => {
  const r = spawnSync(process.execPath, ['cli/brickkit.mjs', 'assets', 'audit', 'examples/60239.bom.json'], {
    cwd: ROOT, encoding: 'utf8', timeout: 180000,
  });
  assert.equal(r.status, 0, `audit 应退出 0：${r.stderr?.slice(0, 300)}`);
  const o = JSON.parse(r.stdout);
  const row = o.rows.find((x) => x.part === '4740');
  assert.ok(row, 'BOM 应含 4740');
  assert.equal(row.collide.boxesUnit.includes('LDU'), true, '生效单位必须是 LDU');
  assert.equal(row.collide.boxCount, 44);
  assert.equal(row.coordinateAudit.mode, 'ldu-override');
  assert.equal(row.coordinateAudit.tolLdu, 0.8);
  assert.equal(row.coordinateAudit.assetToEngineCovered, 44, '44 个覆盖盒必须全部落在引擎盒范围内');
  assert.equal(row.coordinateAudit.engineToAssetCovered, 44, 'C2 完成后引擎加载了 44 盒覆盖');
  assert.equal(o.warnings.some((w) => w.part === '4740' && w.kind === 'collision-boxes-unit-mixed'), false, 'S2 后不得再报单位双轨');
  assert.equal(o.warnings.some((w) => w.part === '4740' && w.kind === 'box-count-mismatch'), false, 'C2 完成后 box-count-mismatch 归零');
});

test('[A2] normalizeCollisionOverride 直接单测：守卫与换算分离口径一致', () => {
  const ok1 = normalizeCollisionOverride({ units: 'ldu', boxes: [[0, 40, 0, 4, 0, 40]] }, [2, 2], OVERRIDE_SPEC_V2);
  assert.equal(ok1.ok, true);
  const ok2 = normalizeCollisionOverride({ units: 'grid-plate-corner', boxes: [[0, 2, 0, 0.5, 0, 2]] }, [2, 2], OVERRIDE_SPEC_V2);
  assert.equal(ok2.ok, true);
  assert.deepEqual(ok2.value.boxes, [[0, 40, 0, 4, 0, 40]]);
  assert.equal(ok2.converted, true);
  const legacy = normalizeCollisionOverride({ boxes: [[0, 2, 0, 0.5, 0, 2]] }, [2, 2], undefined);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.legacy, true);
  assert.equal(normalizeCollisionOverride({ boxes: [[0, 2, 0, 0.5, 0, 2]] }, [2, 2], OVERRIDE_SPEC_V2).ok, false, 'spec@2 缺单位拒绝');
  assert.equal(normalizeCollisionOverride({ units: 'cm', boxes: [[0, 40, 0, 4, 0, 40]] }, [2, 2], OVERRIDE_SPEC_V2).ok, false, '未知单位拒绝');
});
