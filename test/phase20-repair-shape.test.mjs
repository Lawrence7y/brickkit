/**
 * Phase 20-A：`tools/repair-shape.mjs` 的内存合成测试。
 *
 * 诚实声明：这里的「雕刻网格」由本文件用**同一套 `partBoxes` 几何**人工铺出来，不是任何照片或
 * 参考真值；它只用来验证提案生成器的**行为**——缺件可补、冗余件可删、扩/缩（含负方向）、
 * 锁定/引用只作障碍、碰撞与越界被拒、稳定顺序/去重/预算、连续调用不改输入，以及每一条提案
 * 都落在声明网格内、与保留件零穿模、且与保留件有真实连接器扣合。
 *
 * 测试只断言「提案是否出现 / 是否合规」，不评价外形准确率——那是 20-B / 20-D 的事。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { boxesCollide, partBoxes } from '../src/core/collision/boxes.js';
import { partConnectors } from '../src/core/connectors/matching.js';
import { contacts } from '../src/core/convert/choices/local-search.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { buildMultilayerIndex } from '../tools/multilayer-catalog.mjs';
import { proposeShapeRepairs } from '../tools/repair-shape.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CATALOG = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
};
const INDEX = buildMultilayerIndex(CATALOG);
const DIMS = { xStuds: 10, yPlates: 12, zStuds: 6 };

/** 普通件实例；`extra` 用来注入用户锁 / 引用字段。 */
const P = (id, part, color, at, rot = 0, step = 1, extra = {}) => ({
  id, part, color, at: [...at], rot, step, status: 'inferred', ...extra,
});
const modelOf = (parts) => ({ format: 'brickbuild', version: 1, parts });

/** 零件占的整数格（与生成器同口径：floor/ceil 保守取整）。 */
function cellsOf(parts) {
  const out = new Set();
  for (const p of parts) {
    for (const b of partBoxes(p, CATALOG.parts[p.part])) {
      for (let y = Math.floor(b.y0); y < Math.ceil(b.y1); y++) {
        for (let z = Math.floor(b.z0); z < Math.ceil(b.z1); z++) {
          for (let x = Math.floor(b.x0); x < Math.ceil(b.x1); x++) out.add(`${x},${y},${z}`);
        }
      }
    }
  }
  return out;
}

/** 声明网格：`carved` 是「照片雕刻体素」，与模型可以不一致。 */
function gridOf(carved) {
  const grid = new VoxelGrid(DIMS);
  for (const key of cellsOf(carved)) {
    const [x, y, z] = key.split(',').map(Number);
    grid.set(x, y, z, 1);
  }
  return grid;
}

const propose = (model, carved, limit = 32) => proposeShapeRepairs({
  model, catalog: CATALOG, grid: gridOf(carved), index: INDEX, limit,
});

/** 件号 + rot 的占地宽深（用于断言「扩到目录允许的宽深」）。 */
function dimsOf(partId, rot = 0) {
  const [sx, sz] = CATALOG.parts[partId].size;
  return (rot ?? 0) % 180 ? [sz, sx] : [sx, sz];
}

const sig = (pr) => JSON.stringify([
  pr.kind, [...pr.removedIds].sort(),
  pr.addedParts.map((a) => [a.part, a.color, ...a.at, a.rot, a.step]).sort(),
]);
const addedAt = (pr, i = 0) => pr.addedParts[i]?.at;
const sameAt = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * 每条提案的硬性合规性（模块**声称**并保证的部分）：
 * 形态合法、不写 id、坐标整数、颜色整数、步序整数或 null；
 * 新件全部落在声明网格内、与保留件零穿模、并且与保留件有真实连接器扣合。
 */
function assertProposals(model, props, label) {
  const byId = new Map(model.parts.map((p) => [p.id, p]));
  for (const pr of props) {
    assert.ok(['grow', 'trim', 'add', 'remove'].includes(pr.kind), `${label}：未知 kind ${pr.kind}`);
    assert.ok(Array.isArray(pr.removedIds) && Array.isArray(pr.addedParts), `${label}：结构不合法`);
    assert.ok(pr.removedIds.length + pr.addedParts.length > 0, `${label}：两侧全空`);
    assert.equal(new Set(pr.removedIds).size, pr.removedIds.length, `${label}：removedIds 重复`);
    for (const id of pr.removedIds) assert.ok(byId.has(id), `${label}：删了不存在的件 ${id}`);
    const kept = model.parts.filter((p) => !pr.removedIds.includes(p.id));
    const outside = kept.map((q) => ({
      id: q.id, boxes: partBoxes(q, CATALOG.parts[q.part]), ...partConnectors(q, CATALOG.parts[q.part]),
    }));
    for (const a of pr.addedParts) {
      assert.equal(a.status, 'inferred', `${label}：status 必须是 inferred`);
      assert.ok(!Object.hasOwn(a, 'id'), `${label}：提案不得写 id`);
      assert.ok(Number.isSafeInteger(a.color), `${label}：颜色必须是整数`);
      assert.ok(Array.isArray(a.at) && a.at.length === 3 && a.at.every(Number.isSafeInteger), `${label}：坐标必须是整数`);
      assert.ok([0, 90].includes(a.rot), `${label}：rot 只能是 0/90`);
      assert.ok(a.step === null || (Number.isSafeInteger(a.step) && a.step >= 1), `${label}：步序必须正整数或 null`);
      assert.ok(CATALOG.parts[a.part], `${label}：未知件号 ${a.part}`);
      const spec = { part: a.part, at: a.at, rot: a.rot };
      const boxes = partBoxes(spec, CATALOG.parts[a.part]);
      for (const b of boxes) {
        assert.ok(b.x0 >= -1e-6 && b.y0 >= -1e-6 && b.z0 >= -1e-6, `${label}：新件越过网格下界`);
        assert.ok(b.x1 <= DIMS.xStuds + 1e-6 && b.y1 <= DIMS.yPlates + 1e-6
          && b.z1 <= DIMS.zStuds + 1e-6, `${label}：新件越过网格上界`);
      }
      for (const q of kept) {
        assert.equal(boxesCollide(boxes, partBoxes(q, CATALOG.parts[q.part])), null, `${label}：新件与保留件穿模`);
      }
      // 「格是空的」不等于物理可行：必须有真实凸点↔底孔/轴孔扣合。
      assert.ok(contacts([spec], outside, CATALOG).size > 0, `${label}：新件没有扣住任何保留件`);
    }
  }
}

/** 提案涉及的「高度」：拆改看原件底片高，补件看新件底片高。 */
function levelOf(pr, model) {
  const byId = new Map(model.parts.map((p) => [p.id, p]));
  const removed = pr.removedIds.map((id) => byId.get(id)?.at[1]);
  const added = pr.addedParts.map((a) => a.at[1]);
  return [...removed.filter(Number.isInteger), ...added];
}

// ───────────────────────────── 场景 ─────────────────────────────

test('20-A 缺件可补：雕刻有、模型缺的整颗砖被补上，颜色/步序从支撑件推断', () => {
  const A = P('A', '3010', 2, [0, 0, 0]);       // 4×1 砖（蓝）
  const B = P('B', '3004', 4, [0, 3, 0]);       // 压缝 2×1（红）
  const M = P('M', '3004', 4, [2, 3, 0]);       // 雕刻有、模型缺的 2×1
  const model = modelOf([A, B]);
  const props = propose(model, [A, B, M], 48);
  assertProposals(model, props, '缺件');

  const fill = props.find((p) => p.kind === 'add'
    && p.addedParts.length === 1 && p.addedParts[0].part === '3004' && sameAt(p.addedParts[0].at, [2, 3, 0]));
  assert.ok(fill, '没有补上缺的 2×1 砖');
  assert.equal(fill.removedIds.length, 0);
  assert.equal(fill.addedParts[0].color, 2, '新件颜色应取自下方真实支撑件 A');
  assert.equal(fill.addedParts[0].step, 2, '新件步序应取下方支撑最大步 + 1');
  // 1×1 也是同一缺口的合法补法（预算里两种都该出现）。
  assert.ok(props.some((p) => p.kind === 'add' && p.addedParts[0].part === '3005'
    && sameAt(p.addedParts[0].at, [2, 3, 0])), '缺口的 1×1 补法被丢弃');

  // 模型与雕刻的分歧候选优先于纯边界候选。
  assert.equal(props[0].kind, 'add');
  assert.ok(sameAt(addedAt(props[0]), [2, 3, 0]), '第一条不是分歧处的补件');
});

test('20-A 冗余件可删：模型有、雕刻没有的整颗砖被移去，且只删整颗', () => {
  const A = P('A', '3010', 2, [0, 0, 0]);
  const B = P('B', '3004', 4, [0, 3, 0]);
  const X = P('X', '3005', 4, [0, 6, 0]);       // 模型多出来的 1×1
  const model = modelOf([A, B, X]);
  const props = propose(model, [A, B], 32);
  assertProposals(model, props, '冗余件');

  const del = props.find((p) => p.kind === 'remove');
  assert.ok(del, '没有提出删除多出来的件');
  assert.deepEqual(del.removedIds, ['X']);
  assert.equal(del.addedParts.length, 0);
  assert.equal(props[0].kind, 'remove', '分歧类的删除应排在前面');
  // 被雕刻覆盖的 A / B 不得作为「整颗冗余件」被删除（缩改是另一类提案，不在此断言）。
  const removes = props.filter((p) => p.kind === 'remove');
  assert.ok(removes.every((p) => p.removedIds.length === 1 && p.removedIds[0] === 'X'),
    `删除了被雕刻覆盖的件：${JSON.stringify(removes.map((p) => p.removedIds))}`);
});

test('20-A 扩大：边缘原件沿 +X 扩到目录允许的宽深（另一端有邻件也允许）', () => {
  const A = P('A', '3004', 2, [0, 0, 0]);       // 模型里是 2×1
  const B = P('B', '3005', 4, [0, 3, 0]);       // 压在 A 上，保持扣合
  const EXT = P('EXT', '3010', 2, [0, 0, 0]);   // 雕刻说这里其实是 4×1
  const model = modelOf([A, B]);
  const props = propose(model, [EXT, B], 48);
  assertProposals(model, props, '扩大');

  const grown = props.filter((p) => p.kind === 'grow' && p.removedIds.length === 1 && p.removedIds[0] === 'A');
  assert.ok(grown.length > 0, '没有提出把 A 扩宽');
  const four = grown.find((p) => p.addedParts[0].part === '3010' && sameAt(p.addedParts[0].at, [0, 0, 0]));
  assert.ok(four, '没有扩到目录允许的 1×4');
  assert.deepEqual(dimsOf(four.addedParts[0].part, four.addedParts[0].rot), [4, 1]);
  assert.equal(four.addedParts[0].color, 2, '扩宽必须保持原色');
  assert.equal(four.addedParts[0].step, 1, '扩宽必须保持原步序');
  // 只改一件：拆掉原件、补回一颗。
  assert.equal(four.addedParts.length, 1);
  // 分歧证据（新增格全被雕刻）应排在纯边界候选之前。
  assert.equal(grown[0].kind, 'grow');
  assert.ok(grown.indexOf(four) < grown.length / 2, '雕刻支持的扩宽没有被优先');
});

test('20-A 缩短：沿 −X 方向缩到目录允许的宽深，原点相应平移', () => {
  const A = P('A', '3010', 2, [0, 0, 0]);       // 模型 4×1
  const B = P('B', '3004', 4, [2, 3, 0]);       // 压在 x=2..3 上
  const K = P('K', '3004', 2, [2, 0, 0]);       // 雕刻只保留 x=2..3
  const model = modelOf([A, B]);
  const props = propose(model, [K, B], 48);
  assertProposals(model, props, '缩短');

  const trimmed = props.filter((p) => p.kind === 'trim' && p.removedIds.length === 1 && p.removedIds[0] === 'A');
  assert.ok(trimmed.length > 0, '没有提出把 A 缩短');
  const two = trimmed.find((p) => p.addedParts[0].part === '3004' && sameAt(p.addedParts[0].at, [2, 0, 0]));
  assert.ok(two, '没有提出保留 x=2..3、缩成 2×1 的方案（负方向）');
  assert.deepEqual(dimsOf(two.addedParts[0].part, two.addedParts[0].rot), [2, 1]);
  assert.ok(trimmed[0].addedParts[0].at[0] > 0, '雕刻支持的分歧缩法应排在前面并沿负方向平移原点');
});

test('20-A 负方向：沿 −X 扩宽时原点左移，全部坐标仍非负', () => {
  const A = P('A', '3004', 2, [2, 0, 0]);       // 模型 2×1 在 x=2..3
  const B = P('B', '3005', 4, [2, 3, 0]);
  const EXT = P('EXT', '3010', 2, [0, 0, 0]);   // 雕刻说真值从 x=0 起 4×1
  const model = modelOf([A, B]);
  const props = propose(model, [EXT, B], 48);
  assertProposals(model, props, '负方向');

  const grown = props.filter((p) => p.kind === 'grow' && p.removedIds.includes('A'));
  assert.ok(grown.some((p) => sameAt(p.addedParts[0].at, [0, 0, 0])), '没有沿 −X 扩宽到 x=0');
  assert.ok(grown.some((p) => sameAt(p.addedParts[0].at, [1, 0, 0])), '没有只扩一格的 −X 方案');
  for (const p of props) {
    for (const a of p.addedParts) assert.ok(a.at.every((v) => v >= 0), '提案把件放到了负坐标');
  }
});

test('20-A 锁定与引用：受保护的件只作障碍，绝不被拆改', () => {
  const A = P('A', '3004', 2, [0, 0, 0], 0, 1, { userLock: true });   // 未知实例字段 → 用户锁
  const B = P('B', '3005', 4, [0, 3, 0], 0, 1, { snap: { on: 'A' } }); // 引用 A，自身也非普通件
  const model = modelOf([A, B]);
  const props = propose(model, [A, B], 32);
  assertProposals(model, props, '锁定');

  for (const pr of props) {
    assert.ok(!pr.removedIds.includes('A'), '锁定的 A 被拆了');
    assert.ok(!pr.removedIds.includes('B'), '被引用字段保护的 B 被拆了');
    assert.notEqual(pr.kind, 'grow');
    assert.notEqual(pr.kind, 'trim');
  }
  // 仍允许在它们周围/顶上补件，而不是整份返回空。
  assert.ok(props.length > 0, '受保护件不应让提案整体失效');
  assert.ok(props.every((pr) => pr.kind === 'add'));
});

test('20-A 碰撞与越界：穿模方向、越过声明网格的扩缩一律不提出', () => {
  // A 的 +X 边上挡着 N；B 横跨 A、N，保持模型连通。
  const A = P('A', '3004', 2, [0, 0, 0]);
  const N = P('N', '3005', 2, [2, 0, 0]);
  const B = P('B', '3004', 4, [1, 3, 0]);
  const model = modelOf([A, N, B]);
  const props = propose(model, [A, N, B], 64);
  assertProposals(model, props, '碰撞');

  const growA = props.filter((p) => p.kind === 'grow' && p.removedIds.includes('A'));
  assert.ok(!growA.some((p) => p.addedParts[0].at[0] === 0 && dimsOf(p.addedParts[0].part, p.addedParts[0].rot)[0] >= 3),
    '+X 扩宽穿过了邻件 N');

  // 贴到 x=9 的件再往 +X 扩就越界；−X 方向仍合法。
  const E = P('E', '3004', 2, [8, 0, 0]);
  const F = P('F', '3005', 4, [8, 3, 0]);
  const edge = modelOf([E, F]);
  const edgeProps = propose(edge, [E, F], 48);
  assertProposals(edge, edgeProps, '越界');
  const growE = edgeProps.filter((p) => p.kind === 'grow' && p.removedIds.includes('E'));
  assert.ok(!growE.some((p) => p.addedParts[0].at[0] === 8 && dimsOf(p.addedParts[0].part, p.addedParts[0].rot)[0] > 2),
    '+X 扩宽越过了声明网格');
  assert.ok(growE.some((p) => p.addedParts[0].at[0] < 8), '−X 方向本可扩宽却没有提出');
});

test('20-A 稳定顺序、去重与预算：limit 是独特提案的硬上限', () => {
  const A = P('A', '3010', 2, [0, 0, 0]);
  const B = P('B', '3004', 4, [0, 3, 0]);
  const M = P('M', '3004', 4, [2, 3, 0]);
  const model = modelOf([A, B]);
  const carved = [A, B, M];

  const five = propose(model, carved, 5);
  assert.deepEqual(five, propose(model, carved, 5), '同一输入的两次调用顺序不稳定');
  assert.equal(five.length, 5);
  assert.equal(new Set(five.map(sig)).size, five.length, '返回了重复提案');
  assert.ok(five.every((p) => p.removedIds.length + p.addedParts.length > 0));

  assert.deepEqual(propose(model, carved, 0), [], 'limit=0 应返回空数组');
  const many = propose(model, carved, 128);
  assert.ok(many.length <= 128, 'limit 不是硬上限');
  assert.deepEqual(many, propose(model, carved, 128), '大预算下顺序不稳定');
  assert.equal(new Set(many.map(sig)).size, many.length, '大预算下出现重复提案');
  assert.ok(many.length > five.length, '更大的预算应给出更多候选');

  // 预算分摊：不能只由某一高度或某一类吃满。
  const kinds = new Set(many.map((p) => p.kind));
  assert.ok(kinds.size >= 2, `预算被单一类型吃满：${[...kinds]}`);
  const levels = new Set(many.flatMap((p) => levelOf(p, model)));
  assert.ok(levels.size >= 2, `预算被单一高度吃满：${[...levels]}`);
});

test('20-A 连续调用不改输入（模型、目录、网格、索引）', () => {
  const A = P('A', '3004', 2, [0, 0, 0]);
  const B = P('B', '3005', 4, [0, 3, 0]);
  const M = P('M', '3005', 4, [1, 3, 0]);
  const model = modelOf([A, B]);
  const grid = gridOf([A, B, M]);
  const snapshot = () => JSON.stringify({
    model: JSON.parse(JSON.stringify(model)),
    data: [...grid.data],
    colors: [...grid.colors],
    index: { variants: INDEX.variants.map((v) => ({ ...v })) },
  });
  const before = snapshot();
  for (let i = 0; i < 3; i++) {
    proposeShapeRepairs({ model, catalog: CATALOG, grid, index: INDEX, limit: 24 });
  }
  assert.equal(snapshot(), before, '调用修改了入参');
});

test('20-A 输入不合法时返回空数组，不抛错', () => {
  const A = P('A', '3004', 2, [0, 0, 0]);
  const model = modelOf([A]);
  const grid = gridOf([A]);
  assert.deepEqual(proposeShapeRepairs({ model, catalog: CATALOG, grid, index: INDEX, limit: 0 }), []);
  assert.deepEqual(proposeShapeRepairs({ model, catalog: CATALOG, grid, index: { variants: [] }, limit: 8 }), []);
  assert.deepEqual(proposeShapeRepairs({ model, catalog: CATALOG, grid: { data: [] }, index: INDEX, limit: 8 }), []);
  assert.deepEqual(proposeShapeRepairs({ model: { parts: [] }, catalog: CATALOG, grid, index: INDEX }), []);
});
