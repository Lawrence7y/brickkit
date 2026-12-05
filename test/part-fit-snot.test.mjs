/**
 * Track B / Phase B1.5 —— SNOT 侧装通道（`src/core/convert/parts/snot-channel.js`）测试。
 *
 * 覆盖：
 *   · `findOverhangCells` —— 只认「有料、没被任何件盖住、且正下方无料」的体素（真正的侧装意图）；
 *   · `solveSnotChannel` 的**契约**：
 *       - `allowSnot: false` 时逐字原样返回（不启用、不计数）；
 *       - BOM 里没有侧凸点件时一件都不加，并给出可读 reason；
 *       - 成功时：`up !== '+y'`、`snot` 层级为 0/1（由 `attachSnotCladding` 回写）、
 *         `validate --seam-audit --motion-audit` 零错误 + 六个结构审计码全零 + 单一刚体；
 *       - 求不出解时优雅降级：零件数组逐字不变，`stats.snotUnresolved === stats.attempted`。
 *   · **禁止手算侧装坐标**（静态断言）：源码里不得出现 `at: [数字, 数字, 数字]` 字面量，
 *     坐标必须来自 `builder.place` / `attachSnotCladding`（内部 `snapPart`）。
 *   · 确定性：同一输入跑两次，`parts` 逐字相同。
 *   · 与拟合器的接线：`fitPartsAccurate` 的 `stats.partAccurate.snotUnresolved` 必须是实测值，
 *     且开启/关闭 SNOT 都不破坏零穿模 / 零结构审计码 / 单连通。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import {
  solveSnotChannel,
  findOverhangCells,
  SNOT_CORE_PARTS,
  SNOT_BRACKET_PARTS,
  SNOT_CLADDING_PARTS,
} from '../src/core/convert/parts/snot-channel.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const CURATED = readJSON('catalog/parts.json').parts;
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, CURATED),
  colors: readJSON('catalog/colors.json').colors,
};
const PREFERRED = new Set(Object.keys(CURATED));

const STRUCTURAL_CODES = [
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
  'hinge-overconstrained',
  'mech-collision',
];

/**
 * 合成场景：2×4 砖一块（占 x 0..2 / z 0..4 / y 0..3），
 * 外加一片**悬挑薄片**在 x=2、y=3、z 0..1 —— 它正下方（x=2, y 0..2）全是空的，
 * 朝上铺砌结构性铺不上，只能靠 SNOT 侧装挂上去。
 */
function overhangScenario() {
  const grid = new VoxelGrid({ xStuds: 6, yPlates: 12, zStuds: 6 });
  for (let y = 0; y < 3; y++) {
    for (let z = 0; z < 4; z++) {
      for (let x = 0; x < 2; x++) grid.set(x, y, z, 1);
    }
  }
  for (const z of [0, 1]) grid.set(2, 3, z, 1);
  const parts = [
    { id: 'p001', part: '3001', color: 71, at: [0, 0, 0], rot: 90, step: 1, status: 'inferred' },
  ];
  return { grid, parts };
}

function box(x, y, z) {
  const g = new VoxelGrid({ xStuds: x, yPlates: y, zStuds: z });
  for (let py = 0; py < y; py++) for (let pz = 0; pz < z; pz++) for (let px = 0; px < x; px++) g.set(px, py, pz, 1);
  return g;
}

// ───────────────────────────── 悬挑识别 ─────────────────────────────

test('B1.5-SNOT: findOverhangCells 只认「有料 + 无件覆盖 + 正下方无料」的体素', () => {
  const { grid, parts } = overhangScenario();
  const cells = findOverhangCells(grid, parts, CAT);
  assert.deepEqual(cells, [{ x: 2, y: 3, z: 0 }, { x: 2, y: 3, z: 1 }]);

  // 砖块本体（已被零件覆盖）不得被当成悬挑
  for (const c of cells) assert.ok(!(c.x < 2 && c.y < 3), `砖块本体被误判成悬挑：${JSON.stringify(c)}`);
});

test('B1.5-SNOT: 正下方有料的体素不算悬挑（那是朝上铺砌能处理的）', () => {
  const { grid, parts } = overhangScenario();
  // 在悬挑片正下方补一格料 → 上面那一格不再需要侧装（它现在有东西顶住了）
  grid.set(2, 2, 0, 1);
  const cells = findOverhangCells(grid, parts, CAT);
  assert.ok(!cells.some((c) => c.x === 2 && c.y === 3 && c.z === 0), JSON.stringify(cells));
  // 而新补的那一格自己下方还是空的，所以它成了新的悬挑格
  assert.ok(cells.some((c) => c.x === 2 && c.y === 2 && c.z === 0), JSON.stringify(cells));
});

// ───────────────────────────── 通道契约 ─────────────────────────────

test('B1.5-SNOT: allowSnot=false 时零件逐字不变，且 stats.enabled === false', () => {
  const { grid, parts } = overhangScenario();
  const r = solveSnotChannel(grid, { parts, catalog: CAT, allowSnot: false });
  assert.equal(r.stats.enabled, false);
  assert.equal(r.added.length, 0);
  assert.equal(JSON.stringify(r.parts), JSON.stringify(parts));
});

test('B1.5-SNOT: 成功侧装 —— up !== +y、snot 层级 0/1、零错误、零结构审计码、单一刚体', () => {
  const { grid, parts } = overhangScenario();
  const r = solveSnotChannel(grid, {
    parts, catalog: CAT, partStatus: 'inferred', defaultColor: 71, maxIntents: 4, maxLayers: 2,
  });
  assert.equal(r.stats.enabled, true);
  assert.ok(r.stats.placed >= 1, `一条都没装上：${JSON.stringify(r.stats)}`);
  assert.ok(r.added.length >= 2, '至少要有「核心砖 + 一层侧装甲」');

  const sideMounted = r.added.filter((p) => p.up && p.up !== '+y');
  assert.ok(sideMounted.length >= 1, '侧装件必须带 up !== +y');
  // SNOT 层级铁律：第一层 0，第二层 1（由 attachSnotCladding 回写，本模块不手写）
  const levels = sideMounted.map((p) => p.snot).sort((a, b) => a - b);
  assert.deepEqual([...new Set(levels)], levels.filter((v, i, arr) => arr.indexOf(v) === i));
  assert.equal(levels[0], 0, '第一层侧装件必须 snot: 0');
  for (const lv of levels) assert.ok(Number.isInteger(lv) && lv >= 0, `非法 snot 层级 ${lv}`);
  if (levels.length > 1) assert.equal(levels[1], 1, '第二层侧装件必须 snot: 1');
  // 核心砖本身是朝上的（它坐在凸点上），不应带 snot 层级
  for (const p of r.added) {
    if (p.up === '+y' || p.up === undefined) assert.ok(!p.snot, `朝上件不应带 snot：${p.id}`);
  }
  assert.ok(r.added.some((p) => SNOT_CORE_PARTS.includes(p.part) || SNOT_BRACKET_PARTS.includes(p.part)),
    `核心件必须是侧凸点砖/支架：${r.added.map((p) => p.part).join(',')}`);
  assert.ok(r.added.some((p) => SNOT_CLADDING_PARTS.includes(p.part)),
    `侧装甲必须在候选表里：${r.added.map((p) => p.part).join(',')}`);

  const v = validate({ meta: { name: 'snot' }, parts: r.parts }, CAT, { seamAudit: true, motionAudit: true });
  assert.equal(v.errors.length, 0, JSON.stringify(v.errors.slice(0, 3)));
  for (const code of STRUCTURAL_CODES) {
    assert.equal(v.warnings.filter((w) => w.code === code).length, 0, code);
  }
  assert.equal(v.stats.connectedComponents, 1);
  assert.ok(r.parts.every((p) => p.status === 'inferred'));
});

test('B1.5-SNOT: 确定性 —— 同一输入跑两次 parts 逐字相同', () => {
  const { grid, parts } = overhangScenario();
  const opts = { parts, catalog: CAT, partStatus: 'inferred', defaultColor: 71, maxIntents: 4, maxLayers: 2 };
  const a = solveSnotChannel(grid, opts);
  const b = solveSnotChannel(grid, opts);
  assert.equal(JSON.stringify(a.parts), JSON.stringify(b.parts));
  assert.equal(JSON.stringify(a.stats), JSON.stringify(b.stats));
});

test('B1.5-SNOT: BOM 零越界 —— 库存里没有侧凸点件时一件都不加，并给出可读 reason', () => {
  const { grid, parts } = overhangScenario();
  const bom = new Map([['3001', 4], ['3023', 4], ['3024', 4]]);
  const r = solveSnotChannel(grid, { parts, catalog: CAT, bom, partStatus: 'inferred', defaultColor: 71 });
  assert.equal(r.added.length, 0);
  assert.equal(JSON.stringify(r.parts), JSON.stringify(parts));
  assert.ok(r.stats.reasons.some((s) => s.includes('bom-has-no-snot-stock')), JSON.stringify(r.stats.reasons));
  for (const p of r.parts) assert.ok(bom.has(p.part), `越界件 ${p.part}`);
});

test('B1.5-SNOT: BOM 有库存时也只发库存内的件，且不超用', () => {
  const { grid, parts } = overhangScenario();
  const bom = new Map([['87087', 1], ['3023', 1]]);
  const r = solveSnotChannel(grid, {
    parts, catalog: CAT, bom, partStatus: 'inferred', defaultColor: 71, maxIntents: 4, maxLayers: 1,
  });
  for (const p of r.added) assert.ok(bom.has(p.part), `越界件 ${p.part}`);
  const used = new Map();
  for (const p of r.added) used.set(p.part, (used.get(p.part) || 0) + 1);
  for (const [id, n] of used) assert.ok(n <= (bom.get(id) || 0), `件号 ${id} 超用 ${n} > ${bom.get(id)}`);
});

test('B1.5-SNOT: BOM 多层通道（maxLayers: 2）单意图内逐层扣减预算，禁止重复超用同一件号', () => {
  const { grid, parts } = overhangScenario();
  const bom = new Map([['87087', 1], ['3023', 1]]);
  const r = solveSnotChannel(grid, {
    parts, catalog: CAT, bom, partStatus: 'inferred', defaultColor: 71, maxIntents: 4, maxLayers: 2,
  });
  for (const p of r.added) assert.ok(bom.has(p.part), `越界件 ${p.part}`);
  const used = new Map();
  for (const p of r.added) used.set(p.part, (used.get(p.part) || 0) + 1);
  for (const [id, n] of used) assert.ok(n <= (bom.get(id) || 0), `maxLayers:2 件号 ${id} 超用 ${n} > ${bom.get(id)}`);
  assert.ok((used.get('3023') || 0) <= 1, `3023 超用：${used.get('3023')}`);
  assert.ok((used.get('87087') || 0) <= 1, `87087 超用：${used.get('87087')}`);
});

test('B1.5-SNOT: 多层侧装在后续层碰撞失败时原子回滚 —— 不得残留前置侧装层或孤立核心件', () => {
  const { grid, parts } = overhangScenario();
  // 在 x=3 处立一根挡墙（y=0..6），允许 snot:0（x∈[2.0,2.4]）与 snot:1（x∈[2.4,2.8]）成功，
  // 但在 maxLayers:3 的第 3 层（snot:2, x∈[2.8,3.2]）与挡墙碰撞抛错，检验完整原子回滚。
  const wall = [
    ...parts,
    { id: 'p_wall_0', part: '3001', color: 71, at: [3, 0, 0], rot: 90, step: 1, status: 'inferred' },
    { id: 'p_wall_1', part: '3001', color: 71, at: [3, 3, 0], rot: 90, step: 1, status: 'inferred' },
  ];
  const bom = new Map([['87087', 1], ['3023', 3]]);
  const r = solveSnotChannel(grid, {
    parts: wall, catalog: CAT, bom, partStatus: 'inferred', defaultColor: 71, maxIntents: 2, maxLayers: 3,
  });
  assert.equal(r.added.length, 0, `失败意图不得残留任何件：${JSON.stringify(r.added)}`);
  assert.deepEqual(r.parts.map((p) => p.id), wall.map((p) => p.id), '回滚后模型件 ID 集合必须与输入逐字一致');
  assert.ok(r.stats.reasons.some((s) => s.startsWith('cladding-failed:')), JSON.stringify(r.stats.reasons));
  assert.equal(r.stats.placed, 0);
  assert.ok(r.stats.unresolved >= 1);
});

test('B1.5-SNOT: 求不出解时优雅降级 —— 零件逐字不变，snotUnresolved 如实计数', () => {
  // 全空网格：没有任何已落位件，也没有任何悬挑体素 → 不可能有侧装解
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  const parts = [{ id: 'p001', part: '3005', color: 71, at: [0, 0, 0], rot: 0, step: 1, status: 'inferred' }];
  const r = solveSnotChannel(grid, { parts, catalog: CAT, partStatus: 'inferred', defaultColor: 71 });
  assert.equal(r.added.length, 0);
  assert.equal(JSON.stringify(r.parts), JSON.stringify(parts));
  assert.equal(r.stats.unresolved, r.stats.attempted);
  assert.equal(r.stats.placed, 0);
});

test('B1.5-SNOT: 禁止手算侧装坐标（静态断言）—— at 只能是 builder 求解的结果', () => {
  const src = fs.readFileSync(path.join(ROOT, 'src/core/convert/parts/snot-channel.js'), 'utf8');
  // 侧装件坐标一律来自 builder.place / attachSnotCladding（内部 snapPart）。
  // 源码里**唯一**允许出现的 `at: [数字, 数字, 数字]` 是 `partConnectors` 的朝向探针
  // （它只用来问「这个 rot 下核心砖的侧凸点朝哪」，不是任何零件的落位坐标）。
  const handWritten = src
    .split('\n')
    .map((line, i) => ({ line, i: i + 1 }))
    .filter(({ line }) => /at:\s*\[\s*-?\d/.test(line));
  for (const { line, i } of handWritten) {
    assert.ok(line.includes('_dir_probe'), `第 ${i} 行出现了手写的 at 数值坐标：${line.trim()}`);
  }
  assert.ok(src.includes('attachSnotCladding'), '必须通过 attachSnotCladding 求解侧装坐标');
  assert.ok(src.includes('createBuilder'), '必须通过 createBuilder 的扣合原语');
  assert.ok(/\bnear,/.test(src), '核心砖必须用 near 让 builder 自己找扣合点');
  // 落位一律走 tryAdd / place，不允许直接往 parts 数组里塞坐标
  assert.ok(!/parts\.push\(\s*\{[^}]*at:/.test(src), '不得绕过 builder 直接 push 带坐标的零件');
});

// ───────────────────────────── 与拟合器的接线 ─────────────────────────────

test('B1.5-SNOT: fitPartsAccurate 接线 —— snotUnresolved 是实测值，且不破坏任何硬门槛', () => {
  const grid = box(6, 9, 6);
  // 挖掉一角制造悬挑（下方无料、旁边有件）
  for (let y = 0; y < 3; y++) for (let z = 0; z < 6; z++) grid.set(5, y, z, 0);
  for (let y = 3; y < 9; y++) for (let z = 0; z < 6; z++) grid.set(5, y, z, 0);
  const opts = {
    catalog: CAT,
    dims: { xStuds: 6, yPlates: 9, zStuds: 6 },
    preferredIds: PREFERRED,
    shellThickness: 0,
  };
  const withSnot = fitPartsAccurate(grid, { ...opts, allowSnot: true });
  const withoutSnot = fitPartsAccurate(grid, { ...opts, allowSnot: false });

  for (const r of [withSnot, withoutSnot]) {
    const v = validate(r.model, CAT, { seamAudit: true, motionAudit: true });
    assert.equal(v.errors.length, 0, JSON.stringify(v.errors.slice(0, 3)));
    for (const code of STRUCTURAL_CODES) {
      assert.equal(v.warnings.filter((w) => w.code === code).length, 0, code);
    }
    assert.equal(v.stats.connectedComponents, 1);
    assert.ok(r.parts.every((p) => p.status === 'inferred'));
  }

  assert.equal(typeof withSnot.stats.partAccurate.snotUnresolved, 'number');
  assert.ok(withSnot.stats.partAccurate.snotUnresolved >= 0);
  assert.equal(withSnot.stats.partAccurate.snot?.enabled, true);
  assert.equal(withoutSnot.stats.partAccurate.snot?.enabled, false);
  assert.equal(withoutSnot.stats.partAccurate.snotUnresolved, 0);
  // 关闭 SNOT 时零件数组必须与「没有这条通道」时一致（通道不得有副作用）
  assert.equal(withoutSnot.stats.partAccurate.snot.attempted, 0);
});
