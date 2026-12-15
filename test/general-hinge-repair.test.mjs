import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mergeCatalogParts, partsConnected, validate } from '../src/core/core.js';
import { auditHingeCompatibility, proposeHingeRepairs } from '../src/core/repair/hinge.js';

const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8'));
const cat = { ...curated, parts: mergeCatalogParts(ext.parts, curated.parts) };
const validMovingLeaf = () => ({ format: 'brickbuild', version: '0.2', meta: {}, parts: [
  { id: 'static', part: '48336', color: 0, at: [0, 0, 0], step: 1 },
  { id: 'moving', part: '60470', color: 0, at: [0, 0, 0], rot: 0, step: 1 },
], mechanisms: [{ id: 'hinge', type: 'hinge', parts: ['moving'], groups: [['moving']], pivot: [0, 0, 0], axis: [0, 1, 0], range: [0, 45] }] });

test('审计穿过动静边界，按零件归属的几何端口双向识别；未证实棘轮对为 warning', () => {
  const m = validMovingLeaf();
  // 固定叶 static 不在 mechanism.parts/groups，不能漏掉这条静动接缝。
  assert.equal(m.mechanisms[0].parts.includes('static'), false);
  assert.deepEqual(auditHingeCompatibility(m, cat), { errors: [], warnings: [] });
  const uncertain = { ...m, parts: [
    { id: 'static', part: '44302', color: 0, at: [0, 0, 0], step: 1 },
    { id: 'moving', part: '4081b', color: 0, at: [0, 0, 1], step: 1 },
  ] };
  assert.ok(auditHingeCompatibility(uncertain, cat).warnings.some((x) => x.code === 'hinge-compatibility-unknown'));
  assert.equal(partsConnected(uncertain.parts[0], cat.parts['44302'], uncertain.parts[1], cat.parts['4081b']), false);
});

test('正例：静叶在组外、初始有 errors；推导出位置/朝向/轴线候选且完整校验可通过', () => {
  const input = validMovingLeaf(), before = JSON.stringify(input);
  const baseline = validate(input, cat, { seamAudit: true, motionAudit: true });
  assert.ok(baseline.errors.some((x) => x.code === 'mech-axis'));
  const result = proposeHingeRepairs(input, cat, { maxCandidates: 2, maxEvaluations: 64 });
  assert.ok(result.evaluations > 0);
  assert.ok(result.candidates.length > 0, JSON.stringify(result.diagnostics));
  assert.equal(JSON.stringify(input), before);
  const candidate = result.candidates[0];
  assert.ok(candidate.changes.length > 0, '候选不能是空操作');
  assert.equal(candidate.model.mechanisms[0].range[0], 0);
  assert.equal(candidate.model.mechanisms[0].range[1], 45);
  assert.deepEqual(validate(candidate.model, cat, { seamAudit: true, motionAudit: true }).errors, []);
  assert.deepEqual(validate(candidate.model, cat, { seamAudit: true, motionAudit: true }).warnings, baseline.warnings);
});

test('由静态 44302 叶推导活动叶替换为互补 44301，再求位置和轴线；不认可旧 4081b 组合', () => {
  const input = { format: 'brickbuild', version: '0.2', meta: {}, parts: [
    { id: 'static', part: '44302', color: 0, at: [0, 0, 0], step: 1 },
    { id: 'moving', part: '4081b', color: 0, at: [0, 0, 1], step: 1 },
  ], mechanisms: [{ id: 'hinge', type: 'hinge', parts: ['moving'], groups: [['moving']], pivot: [0, 0, 0], axis: [0, 1, 0], range: [-45, 45] }] };
  assert.equal(partsConnected(input.parts[0], cat.parts['44302'], input.parts[1], cat.parts['4081b']), false);
  const result = proposeHingeRepairs(input, cat, { maxCandidates: 1, maxEvaluations: 64 });
  assert.ok(result.candidates.length > 0, JSON.stringify(result.diagnostics));
  const candidate = result.candidates[0];
  assert.ok(candidate.changes.some((x) => x.id === 'moving' && x.field === 'part' && x.to === '44301'));
  assert.equal(candidate.model.mechanisms[0].range[0], -45);
  assert.equal(candidate.model.mechanisms[0].range[1], 45);
  assert.deepEqual(validate(candidate.model, cat, { seamAudit: true, motionAudit: true }).errors, []);
});

test('反向零件顺序、subassembly 叶、未声明机关扫描与只读限制', () => {
  const m = validMovingLeaf();
  const reversed = { ...m, parts: [...m.parts].reverse() };
  const a = auditHingeCompatibility(m, cat), b = auditHingeCompatibility(reversed, cat);
  assert.deepEqual(a.errors, b.errors);
  assert.deepEqual(a.warnings, b.warnings);
  const sub = { ...m, mechanisms: [], subassemblies: [{ id: 'leaf-group', parts: ['moving'], pivot: [0, 0, 0], axis: [0, 1, 0], restAngle: 30 }] };
  const before = JSON.stringify(sub);
  const result = proposeHingeRepairs(sub, cat, { maxEvaluations: 64 });
  assert.ok(result.evaluations > 0, '无 mechanisms 仍扫描实际 connector 对');
  assert.ok(result.candidates.length > 0, JSON.stringify(result.diagnostics));
  assert.equal(JSON.stringify(sub), before);
  assert.equal(result.candidates[0].model.subassemblies[0].restAngle, 30);
  assert.ok(result.candidates[0].changes.length > 0);
});

test('无解与预算边界显式处理；负数、0、NaN 均拒绝', () => {
  const lone = { format: 'brickbuild', version: '0.2', parts: [{ id: 'p', part: '3001', color: 0, at: [0, 0, 0], step: 1 }] };
  const none = proposeHingeRepairs(lone, cat);
  assert.equal(none.candidates.length, 0);
  assert.ok(none.diagnostics.some((x) => x.code === 'no-validated-candidate'));
  for (const opts of [{ maxEvaluations: -1 }, { maxEvaluations: 0 }, { maxEvaluations: NaN }, { maxCandidates: -1 }, { maxCandidates: 0 }, { maxCandidates: NaN }]) {
    assert.throws(() => proposeHingeRepairs(lone, cat, opts), RangeError);
  }
});
