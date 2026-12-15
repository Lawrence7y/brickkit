import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isPlainRectangleDefinition, proposeSeamRepairs } from '../src/core/repair/seam.js';
import { mergeCatalogParts, partConnectors, validate } from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';
import { runCli } from '../tools/repair-seam.mjs';

/**
 * 目录口径说明（两个入口，别混用）：
 *   · `catalog`（下方）    —— **精选目录** `catalog/parts.json`：砖/板定义没有 LDraw 实测字段，
 *                              是本族的历史路径，行为必须逐字保持。
 *   · `merged`（下方）     —— **精选 + LDraw 实测** `catalog/parts-ldraw.json`：普通砖/板会多一个
 *                              数值 `studs`（3001=8、3022=4、3004=2…）。本族只放行「可证满格」的
 *                              数值 studs：数值 === `size[0]*size[1]`，且实算连接器铺满顶面网格、
 *                              只有 `antistud` 底孔、单实体盒尺寸与 `size/h` 一致；
 *                              非满格/非数值/特殊接口件继续拒绝。
 */
const catalog = {
  parts: JSON.parse(fs.readFileSync(new URL('../catalog/parts.json', import.meta.url), 'utf8')).parts,
  colors: JSON.parse(fs.readFileSync(new URL('../catalog/colors.json', import.meta.url), 'utf8')).colors,
};
const ldrawParts = JSON.parse(fs.readFileSync(new URL('../catalog/parts-ldraw.json', import.meta.url), 'utf8')).parts;
const merged = { parts: mergeCatalogParts(ldrawParts, catalog.parts), colors: catalog.colors };

function wall(axis = 'x', opts = {}) {
  const parts = [];
  const dims = axis === 'x' ? [[0, 0], [2, 0]] : [[0, 0], [0, 2]];
  for (const [course, y] of [[0, 0], [1, 3], [2, 6]]) {
    for (let i = 0; i < dims.length; i++) {
      const [x, z] = dims[i];
      const id = `${axis}${course}${i}`;
      parts.push({ id, part: '3004', color: 4, at: [x, y, z], rot: axis === 'x' ? 0 : 90, step: 1, ...(opts.module ? { module: opts.module } : {}) });
    }
  }
  return { format: 'brickbuild', version: '0.2', meta: { name: `${axis} wall`, front: '+z' }, parts };
}

for (const axis of ['x', 'z']) {
  test(`general seam repair bridges ${axis}-oriented two-course wall`, () => {
    const model = wall(axis);
    const before = validate(model, catalog, { seamAudit: true, motionAudit: true });
    assert.ok(before.warnings.some((w) => w.code === 'vertical-through-seam'));
    const result = proposeSeamRepairs(model, catalog);
    assert.ok(result.candidates.length > 0, JSON.stringify(result.diagnostics));
    const after = validate(result.candidates[0].model, catalog, { seamAudit: true, motionAudit: true });
    assert.ok(after.warnings.filter((w) => w.code === 'vertical-through-seam').length
      < before.warnings.filter((w) => w.code === 'vertical-through-seam').length);
    assert.ok(result.candidates[0].changes.edited.length > 0);
    assert.equal(result.candidates[0].model.parts.find((p) => p.id === result.candidates[0].changes.edited[0]).color, 4);
  });
}

test('locked wall tiles are never edited or removed', () => {
  const model = wall();
  const lockedIds = ['x20', 'x21'];
  const result = proposeSeamRepairs(model, catalog, { lockedIds });
  assert.ok(result.candidates.length > 0);
  for (const candidate of result.candidates) {
    assert.ok(!candidate.changes.edited.some((id) => lockedIds.includes(id)));
    assert.ok(!candidate.changes.removed.some((id) => lockedIds.includes(id)));
  }
  const fullyLocked = proposeSeamRepairs(model, catalog, { lockedIds: model.parts.map((p) => p.id) });
  assert.equal(fullyLocked.candidates.length, 0);
  assert.ok(fullyLocked.diagnostics.rejected.locked > 0);
});

test('bounded exact-cover search supports a three-piece bridge where no one-piece tile fits', () => {
  const parts = [];
  for (const [course, y] of [[0, 0], [1, 3], [2, 6]]) {
    for (const [i, x] of [[0, 0], [1, 2]]) {
      parts.push({ id: `wide${course}${i}`, part: '3002', color: 4, at: [x, y, 0], rot: 90, step: 1, rootAt: [x, y, 0] });
    }
  }
  const model = { format: 'brickbuild', version: '0.2', meta: { name: '3-stud wall', front: '+z' }, parts };
  const before = validate(model, catalog, { seamAudit: true, motionAudit: true });
  const result = proposeSeamRepairs(model, catalog, { maxCandidates: 12, maxEvaluations: 32 });
  const bridge = result.candidates.find((candidate) => candidate.changes.added.length > 0);
  assert.ok(bridge, JSON.stringify(result.diagnostics));
  assert.equal(bridge.changes.removed.length, 0);
  assert.ok(bridge.changes.edited.length >= 2);
  for (const p of bridge.model.parts.filter((p) => p.id.startsWith('wide1'))) assert.deepEqual(p.rootAt, p.at);
  const after = validate(bridge.model, catalog, { seamAudit: true, motionAudit: true });
  assert.equal(after.errors.length, before.errors.length);
  assert.ok(after.warnings.filter((w) => w.code === 'vertical-through-seam').length
    < before.warnings.filter((w) => w.code === 'vertical-through-seam').length);
});

test('Builder-produced split-style rootAt is relocated with its ordinary part', () => {
  const builder = createBuilder({ catalog, meta: { name: 'Builder split wall', front: '+z' } });
  for (const [course, y] of [[0, 0], [1, 3], [2, 6]]) {
    for (const [i, x] of [[0, 0], [1, 2]]) builder.add('3002', 4, { at: [x, y, 0], rot: 90, id: `builder${course}${i}`, step: 1 });
  }
  const model = builder.model();
  model.parts = model.parts.map((p) => ({ ...p, rootAt: [...p.at] }));
  const result = proposeSeamRepairs(model, catalog, { maxCandidates: 12, maxEvaluations: 32 });
  const bridge = result.candidates.find((candidate) => candidate.changes.added.length > 0);
  assert.ok(bridge, JSON.stringify(result.diagnostics));
  for (const p of bridge.model.parts.filter((p) => p.id.startsWith('builder1'))) assert.deepEqual(p.rootAt, p.at);
});

test('locked seam body is bridged by an opt-in upper plate outside finding.parts', () => {
  const parts = [];
  for (const [course, y] of [[0, 0], [1, 3], [2, 6]]) {
    for (const [i, x] of [[0, 0], [1, 2]]) parts.push({ id: `body${course}${i}`, part: '3004', color: 4, at: [x, y, 0], step: 1 });
  }
  parts.push({ id: 'upperBridge', part: '3023', color: 4, at: [2, 9, 0], step: 1 });
  const model = { format: 'brickbuild', version: '0.2', meta: { name: 'upper bridge plate', front: '+z' }, parts };
  const before = validate(model, catalog, { seamAudit: true, motionAudit: true });
  const through = before.warnings.find((w) => w.code === 'vertical-through-seam');
  assert.ok(through);
  assert.ok(!through.parts.includes('upperBridge'));
  const lockedIds = parts.filter((p) => p.id.startsWith('body')).map((p) => p.id);
  assert.equal(proposeSeamRepairs(model, catalog, { lockedIds }).candidates.length, 0, '默认禁止外伸换板');
  const result = proposeSeamRepairs(model, catalog, { lockedIds, maxExternalExpansion: 1 });
  assert.ok(result.candidates.length > 0, JSON.stringify(result.diagnostics));
  const afterModel = result.candidates[0].model;
  assert.equal(result.candidates[0].reason.kind, 'opt-in-endpoint-one-stud-extension');
  assert.deepEqual(afterModel.parts.find((p) => p.id === 'upperBridge').at, [1, 9, 0]);
  for (const id of lockedIds) assert.deepEqual(afterModel.parts.find((p) => p.id === id), model.parts.find((p) => p.id === id));
  const after = validate(afterModel, catalog, { seamAudit: true, motionAudit: true });
  assert.equal(after.warnings.filter((w) => w.code === 'vertical-through-seam').length, 0);
  const exhausted = proposeSeamRepairs(model, catalog, { lockedIds, maxExternalExpansion: 1, maxEvaluations: 0 });
  assert.equal(exhausted.evaluations, 0);
  assert.equal(exhausted.candidates.length, 0);
  assert.equal(exhausted.truncated, true);
  assert.throws(() => proposeSeamRepairs(model, catalog, { maxExternalExpansion: 2 }), /0 或 1/);
});

test('no-solution is explicit when the catalog lacks an exact bridge brick', () => {
  const model = wall();
  const smallCatalog = { parts: { '3004': catalog.parts['3004'] }, colors: catalog.colors };
  const result = proposeSeamRepairs(model, smallCatalog);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.diagnostics.status, 'no-safe-candidate');
});

test('special interface definitions are excluded from geometric retile search', () => {
  const model = wall();
  const special = { ...catalog.parts['3004'], sideFaces: ['+x'] };
  const restrictedCatalog = { parts: { ...catalog.parts, '3004': special }, colors: catalog.colors };
  const result = proposeSeamRepairs(model, restrictedCatalog);
  assert.equal(result.candidates.length, 0);
  assert.equal(result.evaluations, 0);
  assert.ok(result.diagnostics.rejected.incompatibleReasons.geometry > 0);
});

test('merged LDraw catalog: numeric full-coverage studs on plain bricks retiles the seam', () => {
  // 回归：合并目录给普通砖/板补了数值 `studs`（3004=2），旧白名单把它们全排除，整族在合并目录下失效。
  const model = wall();
  const before = validate(model, catalog, { seamAudit: true, motionAudit: true });
  assert.ok(before.warnings.some((w) => w.code === 'vertical-through-seam'));

  // 精选路径必须逐字保留：同一模型在精选目录下照样出候选
  const curated = proposeSeamRepairs(model, catalog, { maxCandidates: 4, maxEvaluations: 16 });
  assert.ok(curated.candidates.length > 0, JSON.stringify(curated.diagnostics));

  const result = proposeSeamRepairs(model, merged, { maxCandidates: 4, maxEvaluations: 16 });
  assert.ok(result.candidates.length > 0, JSON.stringify(result.diagnostics));
  assert.equal(result.diagnostics.rejected.incompatibleReasons.geometry, 0, '满格数值 studs 不该再被判为非普通件');
  const candidate = result.candidates[0];
  const after = validate(candidate.model, merged, { seamAudit: true, motionAudit: true });
  assert.deepEqual(after.errors, []);
  assert.equal(after.warnings.filter((w) => w.code === 'vertical-through-seam').length, 0);
  for (const id of candidate.changes.edited) {
    assert.equal(candidate.model.parts.find((part) => part.id === id).color, 4, '重铺必须保留原色');
    assert.equal(candidate.model.parts.find((part) => part.id === id).step, 1, '重铺必须保留原步序');
  }
});

test('non-full, non-numeric and special-interface studs definitions stay rejected', () => {
  const model = wall();
  const base = merged.parts['3004'];   // size 2×1 → 满格 = 2
  const cases = [
    { name: 'studs 少于面积', def: { ...base, studs: 1 } },
    { name: 'studs 多于面积', def: { ...base, studs: 3 } },
    { name: 'studs 为 0（无顶凸点）', def: { ...base, studs: 0 } },
    { name: 'studs 非数值', def: { ...base, studs: '2' } },
    { name: '满格 studs 但带夹接口', def: { ...base, clips: [{ kind: 'clip' }] } },
    { name: '满格 studs 但带侧凸点', def: { ...base, sideFaces: ['+x'] } },
    { name: '满格 studs 但带实测缺格 studCells', def: { ...base, studCells: [[0, 0]] } },
    { name: '分类为 hinge 的特殊件（kind 仍是 plate）', def: { ...base, category: 'hinge' } },
    // 真实特殊件（22885 = kind snot、2429c01 = category hinge）的 size/h 与 3004 不同，
    // 替换定义会连墙体几何一起改掉，无法孤立验证「定义级拒绝」；它们的拒绝由下方
    // 「整目录白名单 = 实测满格清单」用例逐件断言。
  ];
  for (const item of cases) {
    const restricted = { parts: { ...merged.parts, '3004': item.def }, colors: merged.colors };
    const result = proposeSeamRepairs(model, restricted, { maxCandidates: 4, maxEvaluations: 16 });
    assert.equal(result.candidates.length, 0, `${item.name}：不得产出候选`);
    assert.equal(result.evaluations, 0, `${item.name}：不该产生任何候选评估`);
    assert.ok(result.diagnostics.rejected.incompatibleReasons.geometry > 0, `${item.name}：必须按几何拒绝`);
  }
});

test('plain definition whitelist matches the measured full-stud set across the merged catalog', () => {
  const admitted = Object.keys(merged.parts).filter((partNo) => isPlainRectangleDefinition(merged.parts[partNo]));
  assert.ok(admitted.includes('3001'), '2×4 砖（studs=8）必须放行');
  assert.ok(admitted.includes('3022'), '2×2 板（studs=4）必须放行');
  assert.ok(admitted.includes('3004'), '1×2 砖（studs=2）必须放行');
  assert.ok(!admitted.includes('22885'), 'SNOT 侧凸点砖必须继续拒绝');
  assert.ok(!admitted.includes('47457'), '斜面件必须继续拒绝');
  assert.ok(!admitted.includes('11211'), '侧凸点砖必须继续拒绝');
  assert.ok(!admitted.includes('2429c01'), 'Hinge Plate 1×4（category=hinge，目录不记旋转接口）必须继续拒绝');
  // 每一个被放行的件都必须经得起真实连接器与实体盒复核：顶凸点铺满整张顶面、且只有底孔。
  const probe = (partNo) => ({ id: `probe-${partNo}`, part: partNo, color: 0, at: [0, 0, 0], rot: 0, up: '+y' });
  for (const partNo of admitted) {
    const def = merged.parts[partNo];
    if (def.studs === undefined) continue;   // 精选口径的件（3023 等）没有实测字段，走原路径
    assert.equal(def.studs, def.size[0] * def.size[1], `${partNo}：放行的数值 studs 必须等于顶面格数`);
    const { studs, receptors } = partConnectors(probe(partNo), def);
    const cells = new Set();
    for (const stud of studs) {
      assert.equal(stud.kind, 'top', `${partNo}：放行件不得有侧向/杆/夹输出连接器`);
      const match = /^top-(\d+),(\d+)$/.exec(String(stud.label ?? ''));
      assert.ok(match, `${partNo}：凸点必须带 top-i,k 标签`);
      cells.add(`${match[1]},${match[2]}`);
    }
    assert.equal(cells.size, def.size[0] * def.size[1], `${partNo}：凸点必须铺满整张顶面网格`);
    assert.ok(receptors.every((receptor) => receptor.kind === 'antistud'), `${partNo}：只允许底孔，不得夹/孔/杆`);
  }
  // 反例：把满格改小一格，立刻掉出白名单（这就是「非满格仍拒绝」的那条线）。
  assert.equal(isPlainRectangleDefinition({ ...merged.parts['3001'], studs: 6 }), false);
  assert.equal(isPlainRectangleDefinition({ ...merged.parts['3001'], studs: 8, hollow: true }), false);
});

test('input stays immutable, output is repeatable, and evaluation budget is hard', () => {
  const model = wall();
  const snapshot = JSON.stringify(model);
  const a = proposeSeamRepairs(model, catalog, { maxCandidates: 3, maxEvaluations: 1 });
  const b = proposeSeamRepairs(model, catalog, { maxCandidates: 3, maxEvaluations: 1 });
  assert.equal(JSON.stringify(model), snapshot);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  assert.ok(a.evaluations <= 1);
  assert.equal(a.truncated, true);
  assert.throws(() => proposeSeamRepairs(model, catalog, { maxEvaluations: -1 }), /非负整数/);
});

test('CLI exposes help and returns argument errors without writing files', () => {
  assert.equal(runCli(['--help']).exitCode, 0);
  assert.equal(runCli(['--bad']).exitCode, 2);
});
