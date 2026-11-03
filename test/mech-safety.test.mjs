// 机关安全判据：外部评审（gpt-6.1-sol, 2026-11-02）指出的两条「会放过错误」的缺口。
//
//  ① mech-locked —— 运动件仍被**凸点↔底孔**刚性扣在静件上：
//     那样的零件打开时得先把扣合拔开，它不是铰接件。旧实现只找轴类接口，对这种
//     「刚性锁死 + 又有合法铰轴」的组合完全无感（B 有真实 clip，A 却被 stud 扣死）。
//  ② mech-axis（多条） —— 动件同时被两个不共轴的转动副约束时，只要求「有一个候选对上」
//     会放过物理上不可能的组合；现在要求每一条跨边界轴类接口都与声明轴共轴。
//
// 两个用例都带对照组：去掉违规元素后，同一条错误必须消失——避免「夹具本来就有别的错」式假通过。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { validate, mergeCatalogParts } from '../src/core/core.js';

const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const cat = { parts: mergeCatalogParts(ext, curated) };
const codes = (list) => list.map((e) => e.code);

const base = (parts, mechParts) => ({
  format: 'brickbuild', version: '1.0', meta: { name: 'safety', front: '+z' },
  steps: [{ n: 1 }, { n: 2 }], modules: [{ id: 'base', label: '底' }],
  parts,
  mechanisms: [{ id: 'm', type: 'hinge', parts: mechParts, pivot: [1, 1, 1.5], axis: [1, 0, 0], range: [-10, 10], default: 0, evidence: ['e'] }],
});

test('mech-locked：动件被凸点扣死在静件上，即使它有合法铰轴也必须报错', () => {
  const plate = { id: 'P', part: '3020', color: 4, at: [0, -1, 0], rot: 0, step: 1, module: 'base' };
  const armA = { id: 'A', part: '48336', color: 4, at: [0, 0, 0], rot: 0, step: 1, module: 'base' };
  const armB = { id: 'B', part: '63868', color: 4, at: [0.5, -5.25, 1.1], rot: 180, up: '+z', snot: 0, step: 2, module: 'base' };

  // 违规：A 被 stud 扣在 P 上，却把 A 和 B 一起声明成动件
  const bad = validate(base([plate, armA, armB], ['A', 'B']), cat);
  const hit = bad.errors.find((e) => e.code === 'mech-locked');
  assert.ok(hit, `A 被刚性扣死却声明为动件，必须报 mech-locked：${JSON.stringify(codes(bad.errors))}`);
  assert.match(hit.msg, /A↔P/, '报错应指出被锁死的那一对');

  // 对照：只把 B 声明为动件（A 留在静件），同一条错误必须消失
  const ok = validate(base([plate, armA, armB], ['B']), cat);
  assert.ok(!codes(ok.errors).includes('mech-locked'), '只声明真正可动的 B 时不应再报 mech-locked');
});

test('mech-axis：两个不共轴转动副，只命中一个不够', () => {
  const unit = (tag, dy) => ([
    { id: `P${tag}`, part: '3020', color: 4, at: [0, dy - 1, 0], rot: 0, step: 1, module: 'base' },
    { id: `A${tag}`, part: '48336', color: 4, at: [0, dy, 0], rot: 0, step: 1, module: 'base' },
    { id: `B${tag}`, part: '63868', color: 4, at: [0.5, dy - 5.25, 1.1], rot: 180, up: '+z', snot: 0, step: 2, module: 'base' },
  ]);
  const single = validate(base([...unit('1', 0)], ['B1']), cat);
  const singleMulti = single.errors.filter((e) => e.code === 'mech-axis' && /多个轴承/.test(e.msg));
  assert.deepEqual(singleMulti, [], '单个轴承不该触发「多个轴承必须共轴」');

  const twin = validate(base([...unit('1', 0), ...unit('2', 2)], ['B1', 'B2']), cat);
  const twinMulti = twin.errors.filter((e) => e.code === 'mech-axis' && /多个轴承/.test(e.msg));
  assert.equal(twinMulti.length, 1, `两副不共轴轴承必须报一次「多个轴承」错误：${JSON.stringify(codes(twin.errors))}`);
  assert.match(twinMulti[0].msg, /B2↔A2/, '报错应指出偏离声明轴的那一对');
});
