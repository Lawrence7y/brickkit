// Phase 19-C —— 跨层求解目录检索（tools/multilayer-catalog.mjs）的独立测试。
//
// 只测本模块，用**真实合并目录**（与 tools/eval-candidate-reachability.mjs 的 loadSuiteCatalog 同口径
// 的 parts-ldraw.json + parts.json 合并结果）实跑，不读任何历史 out、不读真值：
//   · 真实分母：scanned 是目录实际条数，与保留件号数差一个数量级（不声称全目录可解）；
//   · 两朝向：非方形件必有 rot 0 / rot 90 两条且 w/d 互换；方形件只留 rot 0；
//   · 砖 3 片 / 板 1 片的 y 语义，以及 at() 对 h 的严格三维判定；
//   · 缺格：少一格即整件不成立；负坐标与 y 为片；
//   · 特殊件：斜面 / SNOT / tile / 圆件不进索引，且每个保留件号都能用 partConnectors 独立复核
//     满顶凸点与底孔能力（不信任模块自己的结论）；
//   · 候选顺序稳定（两次构建逐字相同，且全序单调）、入参与索引不被修改；
//   · 不可信入参（非 Set、非整数坐标、空 catalog）保守抛错。

import test from 'node:test';
import assert from 'node:assert/strict';

import { buildMultilayerIndex } from '../tools/multilayer-catalog.mjs';
import { loadSuiteCatalog } from '../tools/eval-candidate-reachability.mjs';
import { CANONICAL_BY_SHAPE, readPartShape } from '../src/core/convert/parts/part-catalog-index.js';
import { plainShapes } from '../src/core/convert/choices/local-search.js';
import { needsExactBoxCheck } from '../src/core/collision/boxes.js';
import { partConnectors } from '../src/core/connectors/matching.js';

const CATALOG = loadSuiteCatalog();
const INDEX = buildMultilayerIndex(CATALOG);
const VARIANT_KEYS = ['d', 'h', 'kind', 'part', 'rot', 'w'];

/** 造一个 w×d 格、h 片的实心体素集合（最小角在 (x,y,z)，坐标可为负）。 */
function block(x, y, z, w, d, h) {
  const cells = new Set();
  for (let dy = 0; dy < h; dy++) {
    for (let dz = 0; dz < d; dz++) {
      for (let dx = 0; dx < w; dx++) cells.add(`${x + dx},${y + dy},${z + dz}`);
    }
  }
  return cells;
}

const variantsOf = (part) => INDEX.variants.filter((v) => v.part === part);
const partsOf = () => new Set(INDEX.variants.map((v) => v.part));

test('真实合并目录：scanned 是目录实际条数，保留件号远少于目录条数', () => {
  const { stats } = INDEX;
  assert.equal(stats.scanned, Object.keys(CATALOG.parts).length);
  assert.ok(stats.scanned > 4000, `合并目录实际条数应上万级口径，实际 ${stats.scanned}`);
  assert.equal(stats.keptPartCount, new Set(stats.keptParts).size);
  assert.equal(stats.keptParts.length, stats.keptPartCount);
  // 不声称「全目录都能直接求解」：分子必须远小于分母。
  assert.ok(stats.keptPartCount * 20 < stats.scanned, '保留件号数必须远小于目录条数');
  assert.equal(stats.variants, INDEX.variants.length);
  assert.equal(stats.keptShapes, stats.keptPartCount, '一形一种规范号');
  assert.equal(stats.byKind.brick.variants + stats.byKind.plate.variants, INDEX.variants.length);
  assert.equal(stats.excludedShapes.length, stats.canonicalKeys - stats.keptShapes);
  // stats 必须可 JSON 序列化且往返一致（不含函数 / Set / Map）。
  assert.deepEqual(JSON.parse(JSON.stringify(stats)), stats);
  assert.ok(stats.notes.some((n) => n.includes('不') || n.includes('归一')));
  assert.ok(stats.limits.some((n) => n.includes(String(stats.scanned))), '限制里必须写明真实分母');
});

test('真实目录两朝向：非方形件 rot 0/90 两条且 w/d 互换，方形件只留 rot 0', () => {
  assert.deepEqual(variantsOf('3001'), [
    { part: '3001', rot: 0, w: 4, d: 2, h: 3, kind: 'brick' },
    { part: '3001', rot: 90, w: 2, d: 4, h: 3, kind: 'brick' },
  ]);
  for (const id of partsOf()) {
    const list = variantsOf(id);
    const shape = readPartShape(id, CATALOG.parts[id]);
    if (shape.sx === shape.sz) {
      assert.deepEqual(list, [{ part: id, rot: 0, w: shape.sx, d: shape.sz, h: shape.h, kind: shape.kind }], `${id} 是方形，只该有一个方向`);
      continue;
    }
    assert.equal(list.length, 2, `${id} 应有 rot 0 与 rot 90 两个方向`);
    assert.deepEqual(list.map((v) => v.rot), [0, 90]);
    assert.deepEqual([list[0].w, list[0].d], [shape.sx, shape.sz]);
    assert.deepEqual([list[1].w, list[1].d], [shape.sz, shape.sx]);
    assert.equal(list[0].w * list[0].d, list[1].w * list[1].d, '两方向面积必须相同');
  }
  // 方向字段只有这六个键，且取值域受约束。
  for (const v of INDEX.variants) {
    assert.deepEqual(Object.keys(v).sort(), VARIANT_KEYS);
    assert.ok(v.rot === 0 || v.rot === 90);
    assert.ok(v.kind === 'brick' || v.kind === 'plate');
    assert.ok(v.h === 1 || v.h === 3);
    assert.ok(Number.isInteger(v.w) && v.w > 0 && Number.isInteger(v.d) && v.d > 0);
  }
});

test('砖与板的高度语义：砖 h=3 片、板 h=1 片，at() 严格按片判定', () => {
  assert.ok(variantsOf('3001').every((v) => v.h === 3));
  assert.ok(variantsOf('3020').every((v) => v.h === 1));
  assert.deepEqual(INDEX.variants.filter((v) => v.kind === 'brick').map((v) => v.h), Array(INDEX.stats.byKind.brick.variants).fill(3));
  assert.ok(INDEX.variants.filter((v) => v.kind === 'plate').every((v) => v.h === 1));
  assert.equal(INDEX.stats.byKind.brick.parts > 0 && INDEX.stats.byKind.plate.parts > 0, true);

  // 只有 1 片高的体素：砖（h=3）全部放不进，板才有机会。
  const onePlate = block(0, 0, 0, 2, 2, 1);
  const fits = INDEX.at({ x: 0, y: 0, z: 0, cells: onePlate });
  assert.ok(fits.length > 0);
  assert.ok(fits.every((v) => v.h === 1), '一层片高只能放板');
  // 2×2 面积里只有 1×1 / 1×2(两向) / 2×2 板放得下，1×3 起放不进。
  assert.deepEqual(fits.map((v) => `${v.part}@${v.rot}`), ['3022@0', '3023@0', '3023@90', '3024@0']);

  // 3 片高齐全时砖 2×2 才成立。
  const three = block(0, 0, 0, 2, 2, 3);
  assert.ok(INDEX.at({ x: 0, y: 0, z: 0, cells: three }).some((v) => v.part === '3003' && v.rot === 0));
  const twoAndHalf = block(0, 0, 0, 2, 2, 2);
  assert.equal(INDEX.at({ x: 0, y: 0, z: 0, cells: twoAndHalf }).some((v) => v.part === '3003'), false, '两片高放不下三片高的砖');
});

test('缺格：少一格即整件不成立，体素之外的格不算', () => {
  const full = block(0, 0, 0, 4, 2, 3);
  const wholeOk = INDEX.at({ x: 0, y: 0, z: 0, cells: full });
  assert.ok(wholeOk.some((v) => v.part === '3001' && v.rot === 0 && v.w === 4 && v.d === 2));

  // 抠掉 4×2×3 内部（非角点）的一格：3001 两个方向都必须失效，2×3 之类仍应成立。
  const holed = new Set(full);
  holed.delete('2,1,1');
  const holedFits = INDEX.at({ x: 0, y: 0, z: 0, cells: holed });
  assert.equal(holedFits.some((v) => v.part === '3001'), false, '跨缺格的 2×4 砖不该成立');
  assert.equal(holedFits.some((v) => v.part === '3002'), false, '跨缺格的 2×3 砖不该成立');
  assert.ok(holedFits.length > 0);

  // 体素只有 1 格 1 片：只剩 1×1 的板（1×2 放不进，1×1 的砖要 3 片，也放不进）。
  const single = new Set(['0,0,0']);
  assert.deepEqual(INDEX.at({ x: 0, y: 0, z: 0, cells: single }).map((v) => v.part), ['3024']);
  // 最小角贴着体素边缘：从 (3,0,1) 起没有 4 格可用。
  assert.equal(INDEX.at({ x: 3, y: 0, z: 1, cells: full }).some((v) => v.w === 4), false);
});

test('特殊件保守排除：斜面 / SNOT / tile / 圆件 / 支架都不在索引内', () => {
  const kept = partsOf();
  for (const id of ['3037', '3040b', '11477', '87087', '11211', '99206', '3069b', '2431', '4073', '3062b', '99780', '48336', '63868', '41769', '3043', '15573']) {
    assert.equal(kept.has(id), false, `${id} 不该进矩形铺砌索引`);
    // 只有规范件才该在 excludedShapes 里留归因；非规范件号本来就不在候选范围。
    const entry = INDEX.stats.excludedShapes.find((e) => e.part === id);
    if (Object.values(CANONICAL_BY_SHAPE).includes(id)) assert.ok(entry, `${id} 应在 excludedShapes 里留下剔除归因`);
  }
  for (const entry of INDEX.stats.excludedShapes) assert.match(entry.reason, /^[a-z-]+$/);
  assert.ok(Object.keys(INDEX.stats.excludedByReason).length > 0);

  // 独立复核（不信任模块结论）：每个保留件号都必须过满顶凸点 + 底孔判据、且不是精确多盒件。
  const plain = plainShapes(CATALOG);
  for (const id of kept) {
    const def = CATALOG.parts[id];
    const shape = readPartShape(id, def);
    assert.equal(shape.id, CANONICAL_BY_SHAPE[shape.fullKey], `${id} 必须是该形状的规范件`);
    assert.equal(needsExactBoxCheck(def), false, `${id} 不该是精确多盒件`);
    assert.equal(def.occupies === false, false);
    assert.equal(def.offGrid, undefined);
    const { studs, receptors } = partConnectors({ part: id, at: [0, 0, 0] }, def);
    assert.equal(studs.length, shape.area, `${id} 顶面凸点必须满格`);
    assert.ok(studs.every((s) => s.kind === 'top'), `${id} 不该有侧凸点`);
    assert.ok(receptors.every((r) => r.kind === 'antistud' || r.kind === 'axle'), `${id} 底面不该有其它接口`);
    assert.equal(receptors.filter((r) => r.i >= 0).length, shape.area, `${id} 逐格底孔必须满格`);
    // 与生产 local-search 的白名单一致：plainShapes 承认的砖/板必须都在索引里。
    if (plain.has(id)) assert.ok(kept.has(id));
  }
  for (const [id, shape] of plain) {
    if (shape.kind !== 'brick' && shape.kind !== 'plate') continue;
    assert.ok(kept.has(id), `plainShapes 承认的 ${id} 必须在索引里（口径不许分歧）`);
  }
  // 超出 local-search 面积预算的大板：几何合格但仍要单独计数，不能混进生产可信子集。
  const beyond = INDEX.stats.beyondLocalSearchBudget.partIds;
  assert.deepEqual([...beyond].sort(), beyond);
  assert.ok(!INDEX.stats.localSearchBudget.partIds.some((id) => beyond.includes(id)));
});

test('候选顺序稳定且为全序：两次构建逐字相同，at() 是 variants 的子序列', () => {
  const again = buildMultilayerIndex(loadSuiteCatalog());
  assert.deepEqual(again.variants, INDEX.variants);
  assert.deepEqual(again.stats, INDEX.stats);
  assert.deepEqual(Object.keys(again), Object.keys(INDEX));

  // 全序：砖先于板 → 面积大者先 → 长边大者先 → 件号 → 方向角（严格递增）。
  const cmp = (a, b) => {
    if (a.h !== b.h) return b.h - a.h;
    if (a.w * a.d !== b.w * b.d) return b.w * b.d - a.w * a.d;
    const maxA = Math.max(a.w, a.d), maxB = Math.max(b.w, b.d);
    if (maxA !== maxB) return maxB - maxA;
    if (a.part !== b.part) return a.part.localeCompare(b.part);
    return a.rot - b.rot;
  };
  const order = INDEX.variants;
  for (let i = 1; i < order.length; i++) {
    assert.ok(cmp(order[i - 1], order[i]) < 0,
      `第 ${i} 条与前一条顺序不单调：${JSON.stringify([order[i - 1], order[i]])}`);
  }

  const cells = block(-2, -1, -3, 4, 4, 3);
  const fits = INDEX.at({ x: -2, y: -1, z: -3, cells });
  assert.ok(fits.length > 0 && fits.length < order.length, '取样体素应只放得下部分方向');
  const positions = fits.map((v) => order.findIndex((o) => o.part === v.part && o.rot === v.rot));
  assert.deepEqual(positions, [...positions].sort((x, y) => x - y), 'at() 必须保持 variants 的顺序');
  assert.deepEqual(fits, positions.map((i) => ({ ...order[i] })), 'at() 每项结构必须与 variants 相同');
});

test('入参与索引不被修改：catalog、cells 原样，variants/stats 只读', () => {
  const before = JSON.stringify(CATALOG.parts);
  const cells = block(0, 0, 0, 2, 2, 3);
  const snapshot = [...cells];
  INDEX.at({ x: 0, y: 0, z: 0, cells });
  INDEX.at({ x: -1, y: -1, z: -1, cells });
  assert.deepEqual([...cells], snapshot);
  assert.equal(JSON.stringify(CATALOG.parts), before);
  assert.equal(INDEX.variants.length, INDEX.stats.variants);
  assert.ok(Object.isFrozen(INDEX.variants));
  assert.ok(INDEX.variants.every((v) => Object.isFrozen(v)));
  assert.throws(() => { INDEX.variants.push({ part: '3005' }); }, TypeError);
  assert.throws(() => { INDEX.variants[0].w = 99; }, TypeError);
  // at() 返回的是副本：改它不影响索引。
  const fits = INDEX.at({ x: 0, y: 0, z: 0, cells });
  const variantsBefore = JSON.stringify(INDEX.variants);
  fits[0].w = 99;
  assert.equal(JSON.stringify(INDEX.variants), variantsBefore);
  assert.equal(Object.isFrozen(fits[0]), false);
});

test('负坐标与 y 以片计：键精确为 `${x},${y},${z}`', () => {
  const cells = block(-4, -3, -2, 4, 2, 3);
  assert.ok(cells.has('-4,-3,-2'));
  const fits = INDEX.at({ x: -4, y: -3, z: -2, cells });
  assert.ok(fits.some((v) => v.part === '3001' && v.rot === 0), '负坐标下的 2×4 砖应成立');
  // y 是片：砖占 3 片，只有 2 片高的负层放不下砖。
  const two = block(-1, -2, 0, 2, 2, 2);
  const twoFits = INDEX.at({ x: -1, y: -2, z: 0, cells: two });
  assert.ok(twoFits.every((v) => v.h === 1));
  // 起点即使为负，只要向下错一格就跨出体素。
  assert.equal(INDEX.at({ x: -1, y: -3, z: 0, cells: two }).length > 0, false, 'y 越界不该有候选');
});

test('扫描的是传入目录本身：小目录不靠内置清单，缺失形状不报错', () => {
  // 只给两件：索引只能从这两件里出方向，不得凭空回退到仓库的真目录。
  const parts = { 3001: CATALOG.parts['3001'], 3020: CATALOG.parts['3020'] };
  const small = buildMultilayerIndex({ parts });
  assert.equal(small.stats.scanned, 2);
  assert.equal(small.stats.keptPartCount, 2);
  assert.deepEqual(small.variants, [
    { part: '3001', rot: 0, w: 4, d: 2, h: 3, kind: 'brick' },
    { part: '3001', rot: 90, w: 2, d: 4, h: 3, kind: 'brick' },
    { part: '3020', rot: 0, w: 4, d: 2, h: 1, kind: 'plate' },
    { part: '3020', rot: 90, w: 2, d: 4, h: 1, kind: 'plate' },
  ]);
  // 裸件号表（不带 parts 包装）属于不可信入参：plainShapes 只认 catalog.parts，静默兼容会让校验变成空跑。
  assert.throws(() => buildMultilayerIndex({ 3020: CATALOG.parts['3020'] }), /合并目录/);
});

test('不可信入参保守拒绝：非 Set / 非整数坐标 / 空 catalog 一律抛中文错', () => {
  assert.throws(() => buildMultilayerIndex(null), /合并目录/);
  assert.throws(() => buildMultilayerIndex({}), /合并目录/);
  assert.throws(() => buildMultilayerIndex({ parts: null }), /合并目录/);

  assert.throws(() => INDEX.at(), TypeError);
  assert.throws(() => INDEX.at(null), TypeError);
  assert.throws(() => INDEX.at(['0', '0', '0']), TypeError);
  assert.throws(() => INDEX.at({ x: 0, y: 0, z: 0, cells: ['0,0,0'] }), /Set<string>/);
  assert.throws(() => INDEX.at({ x: 0, y: 0, z: 0, cells: undefined }), /Set<string>/);
  assert.throws(() => INDEX.at({ x: 0.5, y: 0, z: 0, cells: new Set() }), /整数/);
  assert.throws(() => INDEX.at({ x: 0, y: NaN, z: 0, cells: new Set() }), /整数/);
  assert.throws(() => INDEX.at({ x: 0, y: 0, cells: new Set() }), /整数/);
  assert.throws(() => INDEX.at({ x: '0', y: 0, z: 0, cells: new Set() }), /整数/);
  // 空体素集合是合法入参（一件都放不进），不是异常。
  assert.deepEqual(INDEX.at({ x: -7, y: -7, z: -7, cells: new Set() }), []);
});
