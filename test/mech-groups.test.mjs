// mechanisms[].groups：显式声明「同一转轴上多片独立刚体同步运动」的回归与负例。
//
// 背景：机甲左右双翼各由一套独立夹板夹在同一根虚拟轴线上，中间隔着机身，几何共轴但拓扑上
// 是两个刚体。旧口径「一个 mechanism = 一个刚体」对它只能报 mech-rigid（真实但无法消除的
// warning：要么拆 mechanism 丢掉「双翼联动」，要么补结构件改外观）。
//
// 现在这条拓扑可以写进数据：groups 声明「哪几件是一个刚体」。本文件钉死三件事：
//   ① 没写 groups 的模型行为与过去**完全一致**（继续报 mech-rigid）——兼容不是口号；
//   ② groups 不是放宽判据：组内不连通、组没有真实铰接、覆盖不全/重复/越界都会失败；
//   ③ 分组不改变扫掠范围：所有动件仍然全部参与扫掠，组间相对位置在刚体运动下不变，
//      所以「按组」不会漏掉跨组碰撞。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  validate, sweepCollision, rotateAboutPivot, mergeCatalogParts, partsConnected,
} from '../src/core/core.js';
import { compareDefects } from './known-defects.mjs';

const curated = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
const ext = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
const cat = { parts: mergeCatalogParts(ext, curated) };
const codes = (list) => list.map((e) => e.code);
const mecha = () => JSON.parse(fs.readFileSync('examples/mecha.brick.json', 'utf8'));
const wings = (m, id) => m.mechanisms.find((x) => x.id === id);

// ---------------------------------------------------------------- ① 兼容性

test('兼容：机甲写 groups 后 0 error 0 warning；删掉 groups 必须退回旧口径报 mech-rigid', () => {
  const withGroups = mecha();
  const clean = validate(withGroups, cat);
  assert.deepEqual(clean.errors, []);
  assert.deepEqual(clean.warnings, [], `显式声明分组后不应再有 warning：${JSON.stringify(clean.warnings)}`);

  const legacy = mecha();
  for (const m of legacy.mechanisms) delete m.groups;
  const old = validate(legacy, cat);
  assert.deepEqual(old.errors, []);
  assert.deepEqual(old.warnings.map((w) => [w.code, w.parts]), [
    ['mech-rigid', ['p56', 'p57', 'p58', 'p59']],
    ['mech-rigid', ['p60', 'p61', 'p62', 'p63']],
  ], '未声明 groups 的同一份数据必须与历史行为逐条一致');
});

test('门禁收紧：机甲的缺陷登记已清空，compareDefects 对当前结果必须通过', () => {
  const r = validate(mecha(), cat);
  const c = compareDefects('mecha', r);
  assert.deepEqual(c.added, []);
  assert.deepEqual(c.missing, [], 'missing 非空说明登记表比实际宽松，应立即收紧');
  assert.equal(c.ok, true);
});

// ---------------------------------------------------------------- ② 结构负例

test('负例：groups 覆盖不全 / 重复归属 / 越界零件 / 形状错误，都必须是 error', () => {
  const cases = [
    ['覆盖不全', [['p56', 'p57'], ['p58']], /未归组/],
    ['重复归属', [['p56', 'p57'], ['p58', 'p59'], ['p59']], /同时出现在/],
    ['越界零件', [['p56', 'p57'], ['p58', 'p59', 'p30']], /不在 parts 里/],
    ['空组', [['p56', 'p57'], ['p58', 'p59'], []], /groups\[2\]/],
    ['不是数组', 'nope', /groups 必须是非空数组/],
  ];
  for (const [label, groups, msg] of cases) {
    const m = mecha();
    wings(m, 'wings_front').groups = groups;
    const r = validate(m, cat);
    const hit = r.errors.find((e) => e.code === 'mech-groups');
    assert.ok(hit, `${label}：必须报 mech-groups，实际 ${JSON.stringify(codes(r.errors))}`);
    assert.match(hit.msg, msg, `${label}：报错应指出具体问题`);
  }
});

test('负例：把互不相连的零件并成一组，必须报 mech-groups（声明与真实分量不符）', () => {
  const m = mecha();
  wings(m, 'wings_front').groups = [['p56', 'p57', 'p58', 'p59']];
  const r = validate(m, cat);
  const hit = r.errors.find((e) => e.code === 'mech-groups');
  assert.ok(hit, `合并成一组与真实连通分量不符，必须是 error：${JSON.stringify(codes(r.errors))}`);
  assert.match(hit.msg, /连通分量/, '报错应说明这是「声明 vs 真实分量」的不符');
  // 几何层仍然独立指出该组不连通（两道检查，不是一道）
  assert.ok(codes(r.warnings).includes('mech-rigid'), '组内不连通仍要被几何层指出');
});

test('负例：把本来连成一个刚体的零件拆成两组（假声明），必须报 mech-groups', () => {
  // 这一条堵的是设计漏洞：单件分组时「组内连通」恒真，若只查连通性，假拆分就能蒙混过关。
  // 正确口径是 groups 必须**恰好等于** parts 的连通分量。
  const m = mecha();
  wings(m, 'wings_front').groups = [['p56'], ['p57'], ['p58'], ['p59']];
  const r = validate(m, cat);
  const hit = r.errors.find((e) => e.code === 'mech-groups');
  assert.ok(hit, `假拆分必须报 mech-groups：${JSON.stringify(codes(r.errors))}`);
  assert.match(hit.msg, /连通分量/);
  // 同时 p57/p59 单独成组后没有自己的真实铰接，几何层也会拒绝
  assert.ok(codes(r.errors).includes('mech-axis'), '拆散后单件没有铰接，必须同时被 mech-axis 拒绝');
});

test('负例：某一组没有属于自己的真实铰接，必须报 mech-axis（不是靠同机制别的组顶替）', () => {
  const m = mecha();
  // p59（右翼楔形板）只扣在 p58 上，自己与固定件之间没有任何轴类接口。
  wings(m, 'wings_front').groups = [['p56', 'p57'], ['p58'], ['p59']];
  const r = validate(m, cat);
  const hit = r.errors.find((e) => e.code === 'mech-axis');
  assert.ok(hit, `该组没有任何真实铰接，必须报 mech-axis，实际 ${JSON.stringify(codes(r.errors))}`);
  assert.deepEqual(hit.parts, ['p59']);
  assert.match(hit.msg, /groups\[2\]/);
});

// ---------------------------------------------------------------- ②' removable / slide

test('removable：声明 groups 后，把互不相连的零件写成「一起取下」必须报 mech-rigid', () => {
  const cottage = JSON.parse(fs.readFileSync('examples/cottage.brick.json', 'utf8'));
  const roof = cottage.mechanisms.find((m) => m.id === 'roof');
  assert.equal(roof.type, 'removable');

  // 历史行为：removable 不检查连通性（没写 groups 时）
  const legacy = validate(structuredClone(cottage), cat);
  assert.ok(!legacy.warnings.some((w) => w.code === 'mech-rigid'), '未声明 groups 的 removable 必须保持历史行为');

  // 显式声明成一组：屋顶首尾两件彼此不直接扣合，中间隔着 11 件——这不是一个刚体
  const bad = structuredClone(cottage);
  bad.mechanisms.find((m) => m.id === 'roof').groups = [['p063', 'p075']];
  const r = validate(bad, cat);
  assert.ok(codes(r.errors).includes('mech-groups'), '声明与真实分量不符必须是 error');
  const geom = r.warnings.find((w) => w.code === 'mech-rigid');
  assert.ok(geom, '几何层仍要独立指出该组不连通');
  assert.match(geom.msg, /groups\[0\]/);
});

// ---------------------------------------------------------------- ②'' 刚性边 vs 转动副

test('转动副不算刚性边：靠把柄↔夹口相连的两件，声明成同一刚体必须报 mech-groups', () => {
  // 外部评审（gpt-6.1-sol, 2026-11-02）指出的真 bug：若用「扣合图」求分量，bar↔clip / pin↔hole /
  // 门铰这类**可转动**连接也会把两件并成一个分量，于是「两片同轴铰链叶各自独立转动」这种合法结构
  // 反而被判错。修正后分量只走刚性边（凸点↔底孔、mount 的卡扣），转动副被排除。
  const rig = (groups) => ({
    format: 'brickbuild', version: '1.0', meta: { name: 'rot-joint', front: '+z' },
    steps: [{ n: 1 }, { n: 2 }], modules: [{ id: 'base', label: '底' }],
    parts: [
      { id: 'P', part: '3020', color: 4, at: [0, -1, 0], rot: 0, step: 1, module: 'base' },
      { id: 'A', part: '48336', color: 4, at: [0, 0, 0], rot: 0, step: 1, module: 'base' },
      { id: 'B', part: '63868', color: 4, at: [0.5, -5.25, 1.1], rot: 180, up: '+z', snot: 0, step: 2, module: 'base' },
    ],
    mechanisms: [{ id: 'm', type: 'hinge', parts: ['A', 'B'], ...(groups ? { groups } : {}),
      pivot: [1, 1, 1.5], axis: [1, 0, 0], range: [-10, 10], default: 0, evidence: ['e'] }],
  });
  const a = { id: 'A', part: '48336', at: [0, 0, 0], rot: 0 };
  const b = { id: 'B', part: '63868', at: [0.5, -5.25, 1.1], rot: 180, up: '+z', snot: 0 };
  assert.equal(partsConnected(a, cat.parts['48336'], b, cat.parts['63868']), true,
    '前提：这两件确实通过把柄↔夹口连接（扣合图上是连通的）');
  const hit = validate(rig([['A', 'B']]), cat).errors.find((e) => e.code === 'mech-groups');
  assert.ok(hit, '但它们可以相对转动，不是同一个刚体，声明成一组必须报错');
  assert.match(hit.msg, /连通分量/);
});

// ---------------------------------------------------------------- ③ 扫掠范围

test('分组不缩小扫掠范围：所有动件仍逐件参与，组间碰撞不会被漏掉', () => {
  const box = (x0, x1, z0, z1) => ({ x0, x1, y0: 0, y1: 3, z0, z1 });
  const hinge = { type: 'hinge', pivot: [5, 0.5, 1], axis: [1, 0, 0], range: [-40, 40] };
  // 两组动件分别位于转轴两侧，各自的扫掠路径上都有静件
  const moving = [
    { id: 'g1a', boxes: [box(0, 2, 0, 2)] },
    { id: 'g2a', boxes: [box(8, 10, 0, 2)] },
  ];
  // 静件与两组动件在 0° 处重合：只要该件参与扫掠，就一定在 0° 被判碰撞
  const staticItems = [
    { id: 'wall1', boxes: [box(0, 2, 0, 2)] },
    { id: 'wall2', boxes: [box(8, 10, 0, 2)] },
  ];
  const hits = sweepCollision(hinge, moving, staticItems, () => false);
  const pairs = new Set(hits.map((h) => `${h.a}×${h.b}`));
  assert.ok(pairs.has('g1a×wall1'), `第一组的碰撞必须报出，实际 ${JSON.stringify([...pairs])}`);
  assert.ok(pairs.has('g2a×wall2'), `第二组的碰撞必须报出（分组不得引入按组豁免）`);
});

test('刚体运动下组间相对位置不变：同一转轴同一角度旋转，不会凭空产生组间碰撞', () => {
  const pivot = [1, 20, 2.5], axis = [1, 0, 0];
  const a = [0, 13.75, 2.1], b = [3, 13.75, 2.1];
  const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
  const d0 = dist(a, b);
  for (const deg of [-30, -15, -5, 0]) {
    const ra = rotateAboutPivot(pivot, axis, deg, a);
    const rb = rotateAboutPivot(pivot, axis, deg, b);
    assert.ok(Math.abs(dist(ra, rb) - d0) < 1e-9,
      `${deg}°：两组绕同一轴旋转属同一刚体运动，相对距离必须保持 ${d0}`);
  }
});
