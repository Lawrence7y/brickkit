/**
 * Phase 20-C：`proposeVariantRepairs` 的独立黑盒合成契约测试。
 *
 * 依据只有两份公开物：`out/phase20/specs/variants.md` 的接口与要求，以及
 * `tools/repair-variants.mjs` 的导出签名。本文件不读照片、不读参考模型、不读任何历史评分或
 * 报告；模型、网格与目录条目全部当场合成，目录与索引用仓库里的**真实合并目录**与真实
 * `buildMultilayerIndex`（19-C）结果。断言只讨论提案是否**合规、可复现、逐格同占据**，
 * 不评价外形准确率——那是 20-B / 20-D 的事。
 *
 * 三条刻意的口径：
 * · 色号一律用**数字**。模型里的颜色是颜色表索引（`VoxelGrid.colors` 是 Int16Array，空值用 -1），
 *   `0` 是合法索引，不是「缺颜色」。把数字色号当非法输入属于实现缺陷，本测试不迁就。
 * · 「同尺寸替换」只覆盖规格明确声明的那一对 3004 ↔ 3065 里被点名的方向
 *   （3004 砖 1×2 → 3065 无中管砖 1×2，0° 与 90° 两个朝向）；不额外要求规格未声明的清单。
 * · 「虚假接口」只在**内存里**给目录条目补一个连接器，仓库文件与真实目录一个字节不动。
 *
 * 若实现与规格不符，这些断言就会失败——测试记录的是规格，不是实现现状。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts } from '../src/core/core.js';
import { boxesCollide, partBoxes } from '../src/core/collision/boxes.js';
import { readPartShape } from '../src/core/convert/parts/part-catalog-index.js';
import { plainShapes } from '../src/core/convert/choices/local-search.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { buildMultilayerIndex } from '../tools/multilayer-catalog.mjs';
import { proposeVariantRepairs } from '../tools/repair-variants.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

/** 真实合并目录（与评测同一口径），及真实 19-C 索引。两者都只读。 */
const CATALOG = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts),
};
const INDEX = buildMultilayerIndex(CATALOG);
/** 19-C 承认的规范普通砖/板（含 blue-print 的圆/方规范号）；只用来核对「新增件号是否在检索范围」。 */
const PLAIN_SHAPES = plainShapes(CATALOG);
const DIMS = { xStuds: 16, yPlates: 16, zStuds: 12 };

/** 普通件实例；`extra` 用来注入锁 / 引用字段。 */
const P = (id, part, color, at, rot = 0, step = 1, extra = {}) => ({
  id, part, color, at: [...at], rot, step, status: 'inferred', ...extra,
});
const modelOf = (parts, extra = {}) => ({ format: 'brickbuild', version: 1, parts, ...extra });
const newGrid = () => new VoxelGrid(DIMS);

/** 调用被测函数；`limit` 只有显式给出时才传，便于验证缺省值。 */
function propose(model, opts = {}) {
  const input = {
    model,
    catalog: opts.catalog ?? CATALOG,
    grid: opts.grid ?? newGrid(),
    index: opts.index ?? INDEX,
  };
  if (Object.hasOwn(opts, 'limit')) input.limit = opts.limit;
  return proposeVariantRepairs(input);
}

const shapeOf = (part) => readPartShape(part, CATALOG.parts[part]);

/** 整数体素（与生成器同口径：整数 `at` + 形状足迹直接铺，不经盒）。 */
function rectCells(spec) {
  const shape = shapeOf(spec.part);
  const rot = spec.rot ?? 0;
  const [w, d] = rot % 180 ? [shape.sz, shape.sx] : [shape.sx, shape.sz];
  const out = [];
  for (let y = spec.at[1]; y < spec.at[1] + shape.h; y++) {
    for (let z = spec.at[2]; z < spec.at[2] + d; z++) {
      for (let x = spec.at[0]; x < spec.at[0] + w; x++) out.push(`${x},${y},${z}`);
    }
  }
  return out;
}

const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/**
 * 每条提案都必须满足的硬性合规性（规格声明并保证的部分）：
 * 形态合法、不写 id、坐标整数、色号是数字且不猜不改、步序沿用、逐格同占据、与保留件零穿模、
 * 新增件号落在声明的检索范围内、同一结果不重复同一条提案。
 */
function assertWellFormed(model, props, label) {
  assert.ok(Array.isArray(props), `${label}：返回值必须是数组`);
  const byId = new Map(model.parts.map((p) => [p.id, p]));
  const seen = new Set();
  for (const pr of props) {
    assert.ok(pr && typeof pr === 'object', `${label}：提案不是对象`);
    assert.ok(pr.kind === 'variant' || pr.kind === 'round', `${label}：未知 kind ${pr.kind}`);
    assert.ok(Array.isArray(pr.removedIds), `${label}：removedIds 不是数组`);
    assert.ok(Array.isArray(pr.addedParts), `${label}：addedParts 不是数组`);
    assert.ok(pr.removedIds.length >= 1, `${label}：没有移除任何件`);
    assert.ok(pr.removedIds.length <= 3, `${label}：一次移除超过 3 件（等占据分组上限）`);
    assert.ok(pr.addedParts.length >= 1, `${label}：没有新增任何件`);
    assert.equal(new Set(pr.removedIds).size, pr.removedIds.length, `${label}：removedIds 有重复`);
    for (const id of pr.removedIds) assert.ok(byId.has(id), `${label}：移除了不存在的件 ${id}`);

    const key = JSON.stringify([pr.kind, pr.removedIds,
      pr.addedParts.map((a) => [a.part, a.color, a.at, a.rot, a.step, a.status])]);
    assert.ok(!seen.has(key), `${label}：同一提案在同一结果里重复出现`);
    seen.add(key);

    const before = new Map();
    for (const id of pr.removedIds) {
      const src = byId.get(id);
      for (const cell of rectCells(src)) before.set(cell, src);
    }
    const after = new Map();
    for (const a of pr.addedParts) {
      assert.ok(a && typeof a === 'object', `${label}：新增件不是对象`);
      assert.equal(a.status, 'inferred', `${label}：status 必须是 inferred`);
      assert.ok(!Object.hasOwn(a, 'id'), `${label}：提案不得写新 id`);
      assert.ok(Array.isArray(a.at) && a.at.length === 3
        && a.at.every(Number.isSafeInteger), `${label}：坐标必须是整数三元组`);
      assert.ok(a.rot === 0 || a.rot === 90, `${label}：rot 只能是 0/90`);
      assert.equal(typeof a.color, 'number', `${label}：新增件色号必须是数字（含 0）`);
      assert.ok(CATALOG.parts[a.part], `${label}：新增件号不在真实目录里：${a.part}`);
      const addedShape = shapeOf(a.part);
      if (a.part === '4073') {
        assert.equal(addedShape.kind, 'round', `${label}：4073 应为圆板`);
      } else {
        assert.ok(addedShape.kind === 'brick' || addedShape.kind === 'plate',
          `${label}：新增件族 ${addedShape.kind} 不在「普通砖/板」范围`);
        assert.ok(a.part === '3065' || PLAIN_SHAPES.has(a.part),
          `${label}：新增件号 ${a.part} 不在声明的检索范围（3065/4073/规范普通砖板）`);
      }
      for (const cell of rectCells(a)) {
        assert.ok(!after.has(cell), `${label}：新增件之间在同一格重叠 ${cell}`);
        after.set(cell, a);
      }
    }
    // 等占据：被移除件覆盖的整数格必须被新增件逐格、不增不减地重新铺满。
    assert.deepEqual([...after.keys()].sort(), [...before.keys()].sort(),
      `${label}：新旧件的逐格占据不一致（${pr.removedIds.join(',')}）`);
    for (const [cell, a] of after) {
      const src = before.get(cell);
      assert.equal(a.color, src.color, `${label}：改了色号 ${cell}`);
      assert.equal(a.step, src.step, `${label}：改了步序 ${cell}`);
    }
    // 与保留件零穿模。
    const kept = model.parts.filter((p) => !pr.removedIds.includes(p.id));
    for (const a of pr.addedParts) {
      const boxes = partBoxes({ part: a.part, at: a.at, rot: a.rot }, CATALOG.parts[a.part]);
      for (const q of kept) {
        assert.equal(boxesCollide(boxes, partBoxes(q, CATALOG.parts[q.part])), null,
          `${label}：新增件 ${a.part} 与保留件 ${q.id} 穿模`);
      }
    }
  }
  return props;
}

// ───────────────────────────── 色号口径 ─────────────────────────────

test('数字色号（含 0）是合法输入：0 不是「缺颜色」，提案原样沿用', () => {
  assert.equal(typeof proposeVariantRepairs, 'function', '必须导出 proposeVariantRepairs');
  const model = modelOf([
    P('z0', '3004', 0, [0, 0, 0], 0, 1),
    P('z1', '3004', 0, [0, 0, 1], 0, 1),
  ]);
  const props = propose(model);
  assert.ok(props.length > 0, '色号全是数字（含 0）时不应整份返回空');
  assertWellFormed(model, props, '数字色号');

  const merge = props.find((pr) => pr.removedIds.includes('z0') && pr.removedIds.includes('z1'));
  assert.ok(merge, '色号为 0 的相邻同色件没有被当作可合并');
  for (const a of merge.addedParts) {
    assert.equal(typeof a.color, 'number', '色号类型被改成了字符串');
    assert.equal(a.color, 0, '色号 0 被改写或丢失');
  }
});

// ─────────────────────── 同尺寸替换：3004 → 3065 ───────────────────────

test('3004 转无中管砖 3065：0° 与 90° 两个朝向都要提，位置/朝向/色号/步序沿用', () => {
  const model = modelOf([
    P('h0', '3004', 5, [0, 0, 0], 0, 1),
    P('h90', '3004', 7, [0, 0, 4], 90, 3),
  ]);
  const props = propose(model);
  assertWellFormed(model, props, '3004→3065');

  for (const [id, rot, at, color, step] of [
    ['h0', 0, [0, 0, 0], 5, 1],
    ['h90', 90, [0, 0, 4], 7, 3],
  ]) {
    const hit = props.find((pr) => pr.kind === 'variant'
      && pr.removedIds.length === 1 && pr.removedIds[0] === id
      && pr.addedParts.length === 1 && pr.addedParts[0].part === '3065');
    assert.ok(hit, `缺少 ${id}（rot ${rot}）的 3004 → 3065 提案`);
    const [a] = hit.addedParts;
    assert.equal(a.rot, rot, `${id}：替换后朝向不对`);
    assert.deepEqual(a.at, at, `${id}：替换后位置不对`);
    assert.equal(a.color, color, `${id}：替换后色号不对`);
    assert.equal(a.step, step, `${id}：替换后步序不对`);
  }
});

// ───────────────────── 等占据合并 / 拆铺（同色相邻） ─────────────────────

test('相邻同色小件等占据合并：两颗 1×2 砖并成一颗 2×2（同色同步同层）', () => {
  const model = modelOf([
    P('m0', '3004', 4, [0, 0, 0], 0, 2),
    P('m1', '3004', 4, [0, 0, 1], 0, 2),
  ]);
  const props = propose(model);
  assertWellFormed(model, props, '合并');

  const merge = props.find((pr) => pr.removedIds.length === 2
    && pr.removedIds.includes('m0') && pr.removedIds.includes('m1')
    && pr.addedParts.length === 1);
  assert.ok(merge, '没有提出把两颗同色 1×2 合并成一颗 4 格件');
  // 真实目录里能整块覆盖 2×2 的 4 格普通砖只有 3003（3010 是 1×4、3002 是 2×3、3622 是 3×1）。
  assert.equal(merge.addedParts[0].part, '3003', '合并结果不是 2×2 砖 3003');
  assert.equal(merge.addedParts[0].rot, 0, '方形件占格与 90° 相同，只应发 0°');
  assert.equal(merge.addedParts[0].color, 4, '合并改色了');
  assert.equal(merge.addedParts[0].step, 2, '合并改步序了');
});

test('拆铺：相邻同色普通件可被重新切成别的普通件（不是只能 1 对 1，接缝要真的变）', () => {
  // 两颗相邻 1×4 同色砖合成一团 8 格：既能并成一颗 2×4，也能重新切缝成别的普通件。
  const model = modelOf([
    P('q', '3010', 6, [0, 0, 0], 0, 4),
    P('r', '3010', 6, [0, 0, 1], 0, 4),
  ]);
  const props = propose(model);
  assertWellFormed(model, props, '拆铺');

  const pair = props.filter((pr) => pr.removedIds.includes('q') && pr.removedIds.includes('r'));
  assert.ok(pair.some((pr) => pr.addedParts.length === 1),
    '没有提出把两颗 1×4 合并成一颗 2×4');
  const recut = pair.find((pr) => pr.addedParts.length >= 2
    && pr.addedParts.some((a) => a.part !== '3010'));
  assert.ok(recut, '没有提出把两颗 1×4 重新切成别的普通件（接缝原样等于没改）');
  assert.ok(recut.addedParts.every((a) => a.color === 6 && a.step === 4), '拆铺改了色号或步序');
});

test('不同色不得合并：跨色相邻件不产生联合提案，也不改色', () => {
  const model = modelOf([
    P('x', '3004', 4, [0, 0, 0], 0, 1),
    P('y', '3004', 6, [0, 0, 1], 0, 1),
  ]);
  const props = propose(model);
  assertWellFormed(model, props, '不同色');
  assert.ok(!props.some((pr) => pr.removedIds.includes('x') && pr.removedIds.includes('y')),
    '不同色的相邻件被合并（等于替用户选了一个颜色）');
});

// ─────────────────────── 普通板多格拆为 1×1 圆板 ───────────────────────

test('单格普通板拆为 1×1 圆板 4073（kind 为 round）', () => {
  const model = modelOf([P('p1', '3024', 0, [1, 0, 1], 0, 1)]);
  const props = propose(model);
  assertWellFormed(model, props, '单格圆板');

  const hit = props.find((pr) => pr.kind === 'round'
    && pr.removedIds.length === 1 && pr.removedIds[0] === 'p1');
  assert.ok(hit, '缺少「单格普通板 → 4073」的提案');
  assert.equal(hit.addedParts.length, 1, '单格板应得到恰好一颗 1×1 圆板');
  assert.equal(hit.addedParts[0].part, '4073');
  assert.deepEqual(hit.addedParts[0].at, [1, 0, 1]);
  assert.equal(hit.addedParts[0].color, 0);
});

test('多格普通板拆为多颗 1×1 圆板：2×4 板得到 8 颗 4073（不是 1 对 1）', () => {
  const model = modelOf([P('p8', '3020', 3, [0, 0, 0], 0, 4)]);
  const props = propose(model);
  assertWellFormed(model, props, '多格圆板');

  const hit = props.find((pr) => pr.kind === 'round'
    && pr.removedIds.length === 1 && pr.removedIds[0] === 'p8');
  assert.ok(hit, '缺少「2×4 普通板 → 4073」的提案');
  assert.equal(hit.addedParts.length, 8, '2×4 板（8 格）必须拆成 8 颗圆板，而不是 1 对 1');
  assert.ok(hit.addedParts.every((a) => a.part === '4073'), '拆出的不是 1×1 圆板');
  assert.equal(new Set(hit.addedParts.map((a) => a.at.join(','))).size, 8,
    '拆出的圆板没有逐格唯一落位');
  assert.ok(hit.addedParts.every((a) => a.color === 3 && a.step === 4),
    '拆圆板改了色号或步序');
});

// ───────────────────────────── 虚假接口 ─────────────────────────────

test('虚假接口：目录实测接口与种子不一致时不发替换（不承认白名单就换）', () => {
  // 只在内存里给 3065 补一个侧向连接器；真实目录文件与 INDEX 都不改。
  const tampered = {
    parts: {
      ...CATALOG.parts,
      3065: { ...CATALOG.parts['3065'], sideStuds: [[0, 1.75, 0, '+z']] },
    },
  };
  const model = modelOf([P('seed', '3004', 1, [0, 0, 0], 0, 1)]);

  const control = propose(model);
  assert.ok(control.some((pr) => pr.addedParts.some((a) => a.part === '3065')),
    '对照失败：未篡改的真实目录里 3004 应能提出 3065');

  const props = propose(model, { catalog: tampered });
  assert.ok(!props.some((pr) => pr.addedParts.some((a) => a.part === '3065')),
    '接口签名已经不一致，仍把 3004 换成 3065');
});

// ───────────────────────────── 占据 ─────────────────────────────

test('占据：外来多盒件伸进种子格时，这颗种子整颗跳过', () => {
  const seed = P('seed', '3004', 2, [0, 0, 0], 0, 1);
  const mate = P('mate', '3004', 2, [2, 0, 0], 0, 1);   // 同色相邻，保证对照下一定有提案
  // 真实支架 99780：保守取整后其竖臂盒覆盖 seed 的全部 6 个整数格（不碰 mate 的格）。
  const intruder = P('bracket', '99780', 2, [0, 0, 1], 180, 1);

  const control = propose(modelOf([P('seed', '3004', 2, [0, 0, 0], 0, 1),
    P('mate', '3004', 2, [2, 0, 0], 0, 1)]));
  assert.ok(control.some((pr) => pr.removedIds.includes('seed')),
    '对照失败：没有外来件时 seed 应被提出提案');

  const props = propose(modelOf([seed, mate, intruder]));
  assert.ok(!props.some((pr) => pr.removedIds.includes('seed')),
    '种子的格被外来件共享（归属不唯一），仍对它提了提案');
  assert.ok(!props.some((pr) => pr.removedIds.includes('bracket')),
    '异形外来件本身不该被提出提案');
});

// ───────────────────────── 引用与锁定 ─────────────────────────

test('引用锁定：被步序引用、被未知字段锁定、状态非 inferred 的件都不参与提案', () => {
  const referenced = modelOf([
    P('free', '3004', 4, [0, 0, 0], 0, 1),
    P('mate', '3004', 4, [2, 0, 0], 0, 1),     // 同色相邻，保证对照下一定有提案
    P('ref', '3004', 4, [5, 0, 0], 0, 1),
  ], { steps: [{ step: 1, parts: ['ref'] }] });

  const refProps = propose(referenced);
  assertWellFormed(referenced, refProps, '步序引用');
  assert.ok(refProps.some((pr) => pr.removedIds.includes('free')),
    '未被引用的邻居没有提案，无法证明是引用在挡住它');
  assert.ok(!refProps.some((pr) => pr.removedIds.includes('ref')),
    '被步序引用的件仍被提出提案');

  const locked = modelOf([
    P('open', '3004', 4, [0, 0, 0], 0, 1),
    P('sealed', '3004', 4, [5, 0, 0], 0, 1, { locked: true }),
  ]);
  const lockProps = propose(locked);
  assert.ok(lockProps.some((pr) => pr.removedIds.includes('open')), '对照件没有提案');
  assert.ok(!lockProps.some((pr) => pr.removedIds.includes('sealed')),
    '被未知字段（用户锁）标记的件仍被提出提案');

  const confirmed = modelOf([
    P('open2', '3004', 4, [0, 0, 0], 0, 1),
    P('signed', '3004', 4, [5, 0, 0], 0, 1, { status: 'confirmed' }),
  ]);
  const signedProps = propose(confirmed);
  assert.ok(!signedProps.some((pr) => pr.removedIds.includes('signed')),
    '人工签收（status=confirmed）的件仍被提出提案');
});

// ───────────────── 异形件与索引缺件的排除 ─────────────────

test('异形件与索引缺件：19-C 不认的外形整颗跳过，只含异形件的模型得到空提案', () => {
  const odd = modelOf([
    P('cheese', '54200', 4, [0, 0, 0], 0, 1),   // 斜面奶酪
    P('tile', '3069b', 4, [2, 0, 0], 0, 1),     // tile
    P('snot', '11211', 4, [4, 0, 0], 0, 1),     // 侧凸点砖
    P('arch', '3307', 4, [7, 0, 0], 0, 1),      // 拱门
    P('round1', '4073', 4, [12, 0, 0], 0, 1),   // 圆件
  ]);
  const oddProps = propose(odd);
  assert.deepEqual(oddProps, [], '索引不认的外形（异形/圆/tile/SNOT）仍被提出提案');

  // 索引缺件：在内存副本里抽掉 1×2 砖的外形条目，同一颗 3004 就必须整颗跳过；真实 INDEX 不动。
  const variantsBefore = INDEX.variants.length;
  const without1x2 = {
    variants: INDEX.variants.filter((v) => !(v.kind === 'brick' && v.h === 3 && v.w === 2 && v.d === 1)),
    at: INDEX.at,
  };
  assert.equal(without1x2.variants.length, variantsBefore - 1, '测试自身：过滤后应少一条外形');
  const only = modelOf([
    P('only', '3004', 4, [0, 0, 0], 0, 1),
    P('onlyMate', '3004', 4, [2, 0, 0], 0, 1),
  ]);
  assert.deepEqual(propose(only, { index: without1x2 }), [],
    '索引里没有这个普通矩形外形，仍被提出提案');
  assert.ok(propose(only).length > 0, '对照失败：完整索引下同一团 1×2 砖应有提案');
  assert.equal(INDEX.variants.length, variantsBefore, '原索引被修改了');
});

// ───────────────────────── 预算 ─────────────────────────

test('预算：0/负数得空，正数严格不超，超过硬上限按 256 截断，缺省为 64', () => {
  const parts = [];
  for (let i = 0; i < 12; i++) {
    parts.push(P(`s${i}`, '3003', 4, [(i % 4) * 2, 0, Math.floor(i / 4) * 2], 0, 1));
  }
  const model = modelOf(parts);

  assert.deepEqual(propose(model, { limit: 0 }), [], 'limit=0 应为空');
  assert.deepEqual(propose(model, { limit: -7 }), [], 'limit 为负数应为空');

  const defaulted = propose(model);
  assert.ok(defaulted.length > 0, '缺省预算下应能产出提案');
  assert.ok(defaulted.length <= 64, '缺省预算超过 64');

  const three = propose(model, { limit: 3 });
  assert.equal(three.length, 3, 'limit=3 时应严格只给 3 条');
  assertWellFormed(model, three, '预算 3');

  const huge = propose(model, { limit: 1000 });
  assert.ok(huge.length <= 256, '超过硬上限 256');
  assert.deepEqual(huge, propose(model, { limit: 256 }), '超过硬上限后应与 256 逐条相同');

  assert.deepEqual(propose(model, { limit: Number.NaN }), defaulted,
    '非有限 limit 应按缺省 64 处理');
});

test('入参不全时返回空数组而不是抛错', () => {
  const model = modelOf([P('a', '3004', 4, [0, 0, 0], 0, 1)]);
  const grid = newGrid();
  const cases = {
    '缺 index': { model, catalog: CATALOG, grid },
    '缺 grid': { model, catalog: CATALOG, index: INDEX },
    '缺 catalog': { model, grid, index: INDEX },
    '空 parts': { model: modelOf([]), catalog: CATALOG, grid, index: INDEX },
    '空入参': {},
  };
  for (const [label, input] of Object.entries(cases)) {
    let out;
    assert.doesNotThrow(() => { out = proposeVariantRepairs(input); }, `${label}：抛错了`);
    assert.deepEqual(out, [], `${label}：应为空提案`);
  }
});

// ───────────────── 确定性 / 输入不可变 / 返回值独立 ─────────────────

test('确定性：同一输入两次调用逐字相同，复用同一网格也一样', () => {
  const model = modelOf([
    P('a', '3004', 4, [0, 0, 0], 0, 1),
    P('b', '3004', 4, [0, 0, 1], 0, 1),
    P('c', '3003', 0, [4, 0, 0], 90, 2),
    P('d', '3020', 4, [0, 4, 0], 0, 3),
    P('e', '3024', 0, [8, 0, 0], 0, 3),
  ]);

  // 这条例只验「可复现」，不验「有没有提案」——后者由前面的契约用例负责，
  // 免得一个色号缺陷把所有条款一起拖红。
  const first = propose(model);
  const second = propose(model);
  assert.equal(JSON.stringify(second), JSON.stringify(first), '两次调用结果不一致');

  const sharedGrid = newGrid();
  const third = propose(model, { grid: sharedGrid });
  const fourth = propose(model, { grid: sharedGrid });
  assert.equal(JSON.stringify(fourth), JSON.stringify(third), '复用同一网格时结果不稳定');
  assert.equal(JSON.stringify(fourth), JSON.stringify(first), '网格实例不同导致结果不同');
});

test('输入不可变、返回值独立：调用前后四个入参与真实目录/索引逐字节一致', () => {
  const model = modelOf([
    P('a', '3004', 4, [0, 0, 0], 0, 1),
    P('b', '3004', 4, [0, 0, 1], 0, 1),
    P('c', '3020', 4, [0, 4, 0], 0, 2),
  ]);
  const grid = newGrid();
  const snapshot = () => JSON.stringify({
    model,
    catalog: digest(CATALOG.parts),
    catalogKeys: Object.keys(CATALOG.parts).length,
    grid: { dims: grid.dims, data: [...grid.data], colors: [...grid.colors] },
    index: { variants: INDEX.variants, at: typeof INDEX.at },
  });

  const before = snapshot();
  const props = propose(model, { grid });
  const after = snapshot();
  assert.equal(after, before, '调用改动了入参（model/catalog/grid/index 之一）');

  // 返回的是全新对象：外部改写提案不得反向污染模型。
  if (props.length) {
    assertWellFormed(model, props, '不可变');
    const modelBefore = JSON.stringify(model);
    props[0].removedIds.push('not-a-part');
    props[0].addedParts[0].at[0] = 999;
    props[0].addedParts[0].color = 987654;
    assert.equal(JSON.stringify(model), modelBefore, '返回值与输入共享了可变对象');
  }
});
