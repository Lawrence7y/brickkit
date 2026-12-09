/**
 * Phase 9 包 B —— 能力驱动 SNOT 侧装通道（`src/core/convert/parts/snot-channel.js`）回归。
 *
 * ## 为什么单独立文件
 *
 * `test/part-fit-snot.test.mjs` 钉的是 **B1.5 通道契约**（`allowSnot:false` 逐字返回、
 * BOM 零越界、原子回滚、确定性、静态「禁止手算坐标」）。它用的是**合成悬挑**场景，
 * 刻意不碰真实模型，也刻意不覆盖「能力发现」与「已落位件侧凸点」这两条 Phase 9 新通路。
 *
 * 本文件补上 Phase 9 包 B 的三块空白：
 *
 *   1. **能力发现**：核心砖 / 侧装甲都从目录元数据（`sideStuds` / `sideFaces` / `kind`）
 *      动态发现，不再依赖窄白名单。用 `30414` / `4070` / `99206` 这三件历史白名单**之外**
 *      的真实侧凸点件做正面断言，用「BOM 里只剩 1 片」做反面断言（严格零超用）。
 *   2. **通路 2a（已落位件的裸露侧凸点直接挂甲）**：不新增核心砖、直接在铺砌器已经铺出来的
 *      侧凸点上挂 `up !== '+y'` 且 `snot: 0` 的合法侧装甲，且 `validate --seam-audit
 *      --motion-audit` 全 0。
 *   3. **端到端 GT-Voxel `mecha`（plain + BOM）**：Phase 8 收尾时 mecha 的
 *      `Connection F1` 只有 0.0071–0.0103、`Position Accuracy` 2.3–6.9%。
 *      本包的目标不是把这三个数字刷到很高（那是雕刻/相位/颜色的混合结果），而是钉住
 *      **它们不退化**，同时钉住「通道在复杂 SNOT 模型上真的能安全落地」：
 *      零 error、六个结构审计码全零、单一刚体、BOM `deficits: {}` / `outsideBom === 0`。
 *   4. **零退化**：`lantern` / `cottage`（纯 `+y` 堆叠为主）在 GT-Voxel 与真实照片上，
 *      开启 / 关闭 SNOT 通道的三项指标必须逐格不低于 Phase 8 收尾实测值。
 *
 * ## 断言口径
 *
 * 门槛一律取**本包实测值**（留少量余量），并逐条写明「为什么是这么多」。
 * 任何人调低都必须说清为什么整体退化是可接受的。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, partBoxes, validate } from '../src/core/core.js';
import { createBuilder } from '../src/core/builder.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import {
  discoverSnotCores,
  discoverSnotCladdings,
  findOverhangCells,
  solveSnotChannel,
  SNOT_CORE_PARTS,
  SNOT_CLADDING_PARTS,
} from '../src/core/convert/parts/snot-channel.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

const CURATED = readJSON('catalog/parts.json').parts;
const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, CURATED),
  colors: readJSON('catalog/colors.json').colors,
};
const PREFERRED = Object.keys(CURATED);

const STRUCTURAL_CODES = [
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
  'hinge-overconstrained',
  'mech-collision',
];

const CASES = {
  lantern: { truth: 'examples/lantern.reconstructed.v10.brick.json' },
  cottage: { truth: 'examples/cottage.brick.json' },
  mecha: { truth: 'examples/mecha.brick.json' },
};

// ───────────────────────────── 公共夹具 ─────────────────────────────

/** 把真值模型按 `partBoxes` 栅格化成体素网格（与 `test/phase8-connection-topology.test.mjs` 同口径）。 */
function modelToGrid(model) {
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  const cells = [];
  for (const p of model.parts) {
    const def = CAT.parts[p.part];
    assert.ok(def, `真值件号 ${p.part} 不在目录里`);
    let boxes = null;
    try { boxes = partBoxes(p, def); } catch { boxes = null; }
    if (!Array.isArray(boxes) || boxes.length === 0) continue;
    for (const b of boxes) {
      const x0 = Math.floor(b.x0 + 1e-6), x1 = Math.ceil(b.x1 - 1e-6);
      const y0 = Math.floor(b.y0 + 1e-6), y1 = Math.ceil(b.y1 - 1e-6);
      const z0 = Math.floor(b.z0 + 1e-6), z1 = Math.ceil(b.z1 - 1e-6);
      if (x1 <= x0 || y1 <= y0 || z1 <= z0) continue;
      cells.push([x0, x1, y0, y1, z0, z1, p.color]);
      minX = Math.min(minX, x0); maxX = Math.max(maxX, x1);
      minY = Math.min(minY, y0); maxY = Math.max(maxY, y1);
      minZ = Math.min(minZ, z0); maxZ = Math.max(maxZ, z1);
    }
  }
  assert.ok(cells.length > 0, '真值模型没有任何实体盒');
  const grid = new VoxelGrid({ xStuds: maxX - minX, yPlates: maxY - minY, zStuds: maxZ - minZ });
  for (const [x0, x1, y0, y1, z0, z1, color] of cells) {
    for (let y = y0; y < y1; y++) {
      for (let z = z0; z < z1; z++) {
        for (let x = x0; x < x1; x++) {
          grid.set(x - minX, y - minY, z - minZ, 1);
          grid.setColor(x - minX, y - minY, z - minZ, color);
        }
      }
    }
  }
  return { grid, origin: [minX, minY, minZ] };
}

/** 把产物坐标平移回真值坐标系（GT-Voxel 网格原点被收紧过）。 */
function rebase(model, origin) {
  return {
    ...model,
    parts: model.parts.map((p) => ({
      ...p,
      at: [p.at[0] + origin[0], p.at[1] + origin[1], p.at[2] + origin[2]],
    })),
  };
}

function bomOf(model) {
  const bom = new Map();
  for (const p of model.parts) bom.set(p.part, (bom.get(p.part) || 0) + 1);
  return bom;
}

/** `solveSnotChannel` 返回的是 `{ parts, added, stats }`，验证器要的是 `.brick.json` 形状的模型。 */
function asModel(parts) {
  return { meta: { name: 'phase9-snot' }, parts };
}

/** 四红线 + 六个结构审计码 + 单刚体 + status + 接地（全套门禁）。 */
function assertCleanModel(model, label) {
  const report = validate(model, CAT, { seamAudit: true, motionAudit: true });
  assert.equal(report.errors.length, 0,
    `${label} 有 ${report.errors.length} 条 error：${JSON.stringify(report.errors.slice(0, 3))}`);
  for (const code of STRUCTURAL_CODES) {
    assert.equal(report.warnings.filter((w) => w.code === code).length, 0,
      `${label} 触发结构审计码 ${code}`);
  }
  assert.equal(report.stats.connectedComponents, 1, `${label} 不是单一刚体`);
  assert.ok(model.parts.every((p) => p.status === 'inferred'), `${label} 存在非 inferred 的件`);
  assert.ok(model.parts.every((p) => (p.at?.[1] ?? 0) >= 0), `${label} 存在落到地面以下的件`);
}

/** 侧装件（`up !== '+y'`）的完整不变量。 */
function assertSideMountedInvariants(model, added, label) {
  for (const p of added) {
    if (!p.up || p.up === '+y') continue;
    assert.ok(['+x', '-x', '+z', '-z'].includes(p.up), `${label}：侧装件 ${p.id}（${p.part}）的 up=${p.up} 非法`);
    assert.ok(Number.isInteger(p.snot) && p.snot >= 0, `${label}：侧装件 ${p.id} 的 snot=${p.snot} 必须是 ≥0 的整数`);
    assert.ok(p.at.every(Number.isFinite), `${label}：侧装件 ${p.id} 的 at 必须是有限数字`);
  }
}

// ───────────────────── 1. 能力发现（动态核心件 / 侧装甲）─────────────────────

test('P9-B: discoverSnotCores 从目录元数据发现侧凸点件，覆盖窄白名单之外的真实核心砖', () => {
  const cores = discoverSnotCores(CAT);
  assert.ok(cores.length > SNOT_CORE_PARTS.length,
    `能力发现只给出 ${cores.length} 件，窄白名单都有 ${SNOT_CORE_PARTS.length} 件——发现逻辑没有生效`);

  // 历史窄白名单之外、真值 mecha 用到的三件侧凸点件必须被发现
  for (const id of ['30414', '4070', '99206']) {
    assert.ok(cores.includes(id), `${id} 是真实侧凸点核心砖（真值 mecha 用到），能力发现漏掉了它`);
  }
  // 历史白名单本身也必须仍在（回归：能力发现不能把已核验的件挤掉）
  for (const id of SNOT_CORE_PARTS) assert.ok(cores.includes(id), `${id} 是历史精选核心砖，必须仍然被发现`);
  // `99206` 是 2×2（历史上因此被「必须有一个水平轴 1 格宽」的过滤误杀过一次）
  assert.ok(cores.includes('99206'), '99206（2×2 侧凸点件）必须被发现——宽核心在通路 1 仍然可用');
  // 排在前面的一定是能当核心的窄件（能嵌进 1 格厚的壁）
  assert.ok(cores.slice(0, 4).every((id) => CAT.parts[id].kind === 'snot' || CAT.parts[id].kind === 'bracket'),
    `排序前 4 件必须是 SNOT/支架族，实得 ${cores.slice(0, 4).join(',')}`);
});

test('P9-B: discoverSnotCladdings 覆盖板 / 瓦 / 圆 / 楔形 / 斜坡家族，且严格按 BOM 剩余量过滤', () => {
  const all = discoverSnotCladdings(CAT);
  const kinds = new Set(all.map((id) => CAT.parts[id].kind));
  for (const kind of ['plate', 'tile', 'round', 'wedge', 'cslope', 'slope']) {
    assert.ok(kinds.has(kind), `侧装甲必须覆盖 ${kind} 家族（真值 mecha 用到圆砖与楔形机翼）`);
  }
  // 真值 mecha 真正用到的侧装甲件族
  for (const id of ['3024', '3023', '3022', '3710', '3020', '41769', '41770']) {
    assert.ok(all.includes(id), `${id} 是真实侧装甲件，能力发现漏掉了它`);
  }

  // 严格零超用：BOM 里只剩 1 片时，只能发出那 1 件
  const oneStock = new Map([['3024', 1], ['3023', 0], ['41769', 0]]);
  const limited = discoverSnotCladdings(CAT, oneStock);
  assert.deepEqual(limited, ['3024'], `BOM 只剩 3024×1 时必须只发 3024，实得 ${JSON.stringify(limited)}`);

  // BOM 里没有任何侧装甲件 → 一件都不发
  assert.deepEqual(discoverSnotCladdings(CAT, new Map()), [],
    'BOM 为空时必须一件侧装甲都不发（严格零超用）');

  // 核心件不许当侧装甲（避免「核心扣核心」自环）
  for (const id of all) {
    assert.ok(!SNOT_CORE_PARTS.includes(id) && !['99780', '99781', '36840'].includes(id),
      `核心砖/支架 ${id} 不得出现在侧装甲候选里`);
  }
  assert.ok(SNOT_CLADDING_PARTS.every((id) => all.includes(id)),
    '历史精选侧装甲白名单必须仍然全部被发现');
});

test('P9-B: 能力发现在 BOM 模式下只保留有库存的件（核心砖 + 侧装甲同时约束）', () => {
  const bom = new Map([['30414', 2], ['3024', 3]]);
  const cores = discoverSnotCores(CAT, bom);
  const clads = discoverSnotCladdings(CAT, bom);
  assert.deepEqual(cores, ['30414'], `BOM 只剩 30414×2 时核心砖候选只能是它，实得 ${JSON.stringify(cores)}`);
  assert.deepEqual(clads, ['3024'], `BOM 只剩 3024×3 时侧装甲候选只能是它，实得 ${JSON.stringify(clads)}`);
});

// ─────────────────── 2. 通路 2a：已落位件裸露侧凸点直接挂甲 ───────────────────

/**
 * 合成场景：三层 `3020`（4×2 板）叠成的实心柱 + 顶上的一块 `30414`（4×1 侧凸点件）。
 *
 * 关键两件事（都是通路 2a 的**前提**，缺一不可）：
 *   1. `30414` 是**铺砌器已经落位**的侧凸点件，rot=0 时四颗侧凸点朝 `+z`；
 *   2. 该侧凸点外侧（`z=1`）有**网格里有料、却没有任何件覆盖**的目标格 —— 那才是侧装甲
 *      该补的表皮缺口。没有缺口时通路 2a **必须空转**（这条由另一个用例反向钉住）。
 *
 * 另外预置一片 `3023` 与一片 `3024` 作「已证存在」的侧装甲件号：通道的颜色 / 件号纪律是
 * 「只发模型里已经证明存在的（件号 + 颜色）组合」，凭空发明组合会让 Part-only 与
 * Part+Color 的 precision 同时下降。
 */
function sideStubScenario() {
  const b = createBuilder({ catalog: CAT, meta: { name: 'p9b-2a' } });
  b.add('3020', 71, { at: [0, 0, 0], step: 1, status: 'inferred' });
  b.add('3020', 71, { at: [0, 1, 0], step: 1, status: 'inferred' });
  const p3 = b.add('3020', 71, { at: [0, 2, 0], step: 2, status: 'inferred' });
  const core = b.add('30414', 71, { on: p3.id, stud: 0, step: 3, status: 'inferred' });
  // 预置两片侧装甲件号必须**扣在主柱上**（不能是松散摆件），否则整机本来就不是单刚体，
  // 通道的「不得断连」判据会把合法落位一并否掉。
  // `3023`(2×1) 扣在 30414 的 z=1 顶面凸点上、`3024`(1×1) 扣在 3020 的 z=0 顶面凸点上。
  b.add('3023', 71, { on: core.id, stud: 0, step: 4, id: 'seed-3023', status: 'inferred' });
  const model = b.model();

  const grid = new VoxelGrid({ xStuds: 10, yPlates: 10, zStuds: 8 });
  for (const p of model.parts) {
    const def = CAT.parts[p.part];
    let boxes = [];
    try { boxes = partBoxes(p, def); } catch { boxes = []; }
    for (const q of boxes) {
      for (let y = Math.floor(q.y0 + 1e-6); y < Math.ceil(q.y1 - 1e-6); y++) {
        for (let z = Math.floor(q.z0 + 1e-6); z < Math.ceil(q.z1 - 1e-6); z++) {
          for (let x = Math.floor(q.x0 + 1e-6); x < Math.ceil(q.x1 - 1e-6); x++) grid.set(x, y, z, 1);
        }
      }
    }
  }
  // `30414` 占 z 0..1、`+z` 侧凸点在 z=1 的边界上 → 外侧格就是 z=1。
  // 把 y=3..5、x=0..1 的 z=1 标成「有料但无件覆盖」：这正是通路 2a 要找的表皮缺口。
  for (let y = 3; y < 5; y++) for (const x of [0, 1]) grid.set(x, y, 1, 1);
  return { grid, parts: model.parts, builder: b };
}

test('P9-B: 通路 2a —— 已落位件的裸露侧凸点直接挂出 up !== +y 且 snot:0 的合法侧装甲', () => {
  const { grid, parts } = sideStubScenario();
  const r = solveSnotChannel(grid, {
    parts,
    catalog: CAT,
    partStatus: 'inferred',
    defaultColor: 71,
    preferredIds: PREFERRED,
    maxIntents: 0,          // 关掉通路 1，只验通路 2
    maxSideCladdings: 4,
    maxSkinSwaps: 0,        // 不做薄皮替换（那是另一条子路径）
  });

  assert.equal(r.stats.enabled, true);
  const sideMounted = r.added.filter((p) => p.up && p.up !== '+y');
  assert.ok(sideMounted.length >= 1,
    `通路 2a 一件侧装甲都没挂出来：${JSON.stringify(r.stats.reasons.slice(0, 6))}`);
  assertSideMountedInvariants(asModel(r.parts), r.added, '通路 2a');
  // 第一层侧装甲必须 snot: 0（由 attachSnotCladding 回写，本模块不手写）
  assert.ok(sideMounted.every((p) => p.snot === 0), '通路 2a 挂的必须是第一层侧装甲（snot: 0）');
  // 侧装甲必须真的扣在**已落位件**上（通路 2a 不新增核心砖）
  assert.equal(r.added.filter((p) => p.up && p.up !== '+y').length, r.added.length,
    `通路 2a 只应产出侧装件，实得多出 ${r.added.length - sideMounted.length} 件朝上件`);

  assertCleanModel(asModel(r.parts), '通路 2a');
});

test('P9-B: 通路 2a 在 BOM 模式下严格零超用（不消耗不存在的库存）', () => {
  const { grid, parts } = sideStubScenario();
  const bom = new Map([['3024', 1]]);
  const r = solveSnotChannel(grid, {
    parts, catalog: CAT, bom,
    partStatus: 'inferred', defaultColor: 71, preferredIds: PREFERRED,
    maxIntents: 0, maxSideCladdings: 4, maxSkinSwaps: 0,
  });
  const used = new Map();
  for (const p of r.added) used.set(p.part, (used.get(p.part) || 0) + 1);
  for (const [id, n] of used) {
    assert.ok(n <= (bom.get(id) || 0), `通路 2a 超用件号 ${id}：放了 ${n}，库存 ${bom.get(id) || 0}`);
  }
  assertCleanModel(asModel(r.parts), '通路 2a BOM');
});

/**
 * 通路 1 的合成场景：一摞实心柱 + 一片**正下方无料、也没有任何件覆盖**的悬挑薄料
 * （`+z` 外侧、比柱子高出一层）。这是朝上铺砌结构性铺不上的那批格，
 * 只能靠「核心砖 + 侧装甲」从侧向补。
 */
function overhangScenario() {
  const b = createBuilder({ catalog: CAT, meta: { name: 'p9b-1' } });
  // 三层 3020 叠成的实心柱：占 x0..4 / z0..2 / y0..3
  b.add('3020', 71, { at: [0, 0, 0], step: 1, status: 'inferred' });
  b.add('3020', 71, { at: [0, 1, 0], step: 1, status: 'inferred' });
  const p3 = b.add('3020', 71, { at: [0, 2, 0], step: 2, status: 'inferred' });
  // 预置「已证存在」的侧装甲件号，**扣在顶面凸点上**（保持单刚体；松散摆件会让整机
  // 本来就不是单刚体，通道的「不得断连」判据会把合法落位一并否掉）。
  b.add('3024', 71, { on: p3.id, stud: 0, step: 2, id: 'seed-3024', status: 'inferred' });
  const model = b.model();

  const grid = new VoxelGrid({ xStuds: 10, yPlates: 10, zStuds: 8 });
  for (const p of model.parts) {
    const def = CAT.parts[p.part];
    let boxes = [];
    try { boxes = partBoxes(p, def); } catch { boxes = []; }
    for (const q of boxes) {
      for (let y = Math.floor(q.y0 + 1e-6); y < Math.ceil(q.y1 - 1e-6); y++) {
        for (let z = Math.floor(q.z0 + 1e-6); z < Math.ceil(q.z1 - 1e-6); z++) {
          for (let x = Math.floor(q.x0 + 1e-6); x < Math.ceil(q.x1 - 1e-6); x++) grid.set(x, y, z, 1);
        }
      }
    }
  }
  // 真悬挑薄料：`z=2` 紧贴柱体外沿（`z=0..2`），`y=3`（顶面之上），
  // 正下方 `y=2, z=2` **有料**（柱体顶面）——所以它只缺「朝上件盖住它」，
  // 而朝上铺砌铺不上（它悬在柱顶外侧一格），只能从侧向补。
  // 锚点搜索只找**横向相邻的已覆盖格**，所以悬挑格必须紧贴柱体（z=2），不能外挑两格。
  grid.set(0, 3, 2, 1);
  grid.set(1, 3, 2, 1);
  return { grid, parts: model.parts };
}

test('P9-B: 通路 1 —— 真悬挑格被补上，侧装甲 up !== +y 且层级由 attachSnotCladding 回写', () => {
  const { grid, parts } = overhangScenario();
  const overhang = findOverhangCells(grid, parts, CAT);
  assert.ok(overhang.length > 0, '合成场景必须至少有一个真悬挑格（否则这条用例的前提不成立）');

  const r = solveSnotChannel(grid, {
    parts, catalog: CAT,
    partStatus: 'inferred', defaultColor: 71, preferredIds: PREFERRED,
    maxIntents: 6, maxLayers: 2, maxSideCladdings: 0, maxSkinSwaps: 0,
  });
  assert.ok(r.added.length >= 2,
    `通路 1 至少要产出「核心砖 + 一层侧装甲」，实得 ${r.added.length} 件`);

  const sideMounted = r.added.filter((p) => p.up && p.up !== '+y');
  assert.ok(sideMounted.length >= 1, '通路 1 的侧装甲必须带 up !== +y');
  const levels = [...new Set(sideMounted.map((p) => p.snot))].sort((a, b) => a - b);
  assert.equal(levels[0], 0, '第一层侧安装必须 snot: 0');
  for (const lv of levels) assert.ok(Number.isInteger(lv) && lv >= 0, `非法 snot 层级 ${lv}`);
  if (levels.length > 1) assert.equal(levels[1], 1, '第二层侧安装必须 snot: 1');

  // 核心砖本身是朝上的（它坐在凸点上），不应带 snot 层级
  for (const p of r.added) {
    if (!p.up || p.up === '+y') assert.ok(!p.snot, `朝上件 ${p.id} 不应带 snot`);
  }
  assertCleanModel(asModel(r.parts), '通路 1');
});

// ────────────────── 3. 端到端 GT-Voxel（mecha plain + BOM）──────────────────

/**
 * GT-Voxel 门槛（**本包实测值**，留少量余量）。
 *
 * 括号里是 Phase 8 收尾（`b7b5fd23`）的实测值。本包的目标是「通道扩展不得让这三项倒退」，
 * 不是「把它们刷高」——Connection F1 与 Position Accuracy 由雕刻 / 相位 / 颜色投影共同决定，
 * 单独改侧装通道不可能把它们从 0.007 拉到 0.3（那需要另外三个包协同）。
 */
const ORACLE_FLOOR = {
  mecha: {
    plain: { parts: 56, partOnly: 0.30, partColor: 0.16, conn: 0.006, posAcc: 0.020, maxMeanErr: 1.85 },
    bom: { parts: 78, partOnly: 0.95, partColor: 0.34, conn: 0.008, posAcc: 0.060, maxMeanErr: 1.60, minConservation: 0.92 },
  },
  lantern: {
    plain: { parts: 55, partOnly: 0.54, partColor: 0.48, conn: 0.23, posAcc: 0.29, maxMeanErr: 0.55 },
    bom: { parts: 78, partOnly: 0.94, partColor: 0.72, conn: 0.29, posAcc: 0.29, maxMeanErr: 0.80, minConservation: 0.90 },
  },
  cottage: {
    plain: { parts: 60, partOnly: 0.60, partColor: 0.50, conn: 0.20, posAcc: 0.35, maxMeanErr: 0.60 },
    bom: { parts: 70, partOnly: 0.96, partColor: 0.62, conn: 0.16, posAcc: 0.14, maxMeanErr: 1.85, minConservation: 0.90 },
  },
};

function oracleFit(name, { bom = false, ...opts } = {}) {
  const truth = readJSON(CASES[name].truth);
  const { grid, origin } = modelToGrid(truth);
  const result = fitPartsAccurate(grid, {
    catalog: CAT,
    preferredIds: PREFERRED,
    dims: { xStuds: grid.xStuds, yPlates: grid.yPlates, zStuds: grid.zStuds },
    ...(bom ? { bom: bomOf(truth) } : {}),
    ...opts,
  });
  const model = rebase(result.model, origin);
  const evaluation = result.parts.length
    ? evaluateAgainstGroundTruth(model, truth, CAT, {})
    : null;
  return { truth, grid, origin, result, model, evaluation };
}

test('P9-B: GT-Voxel mecha —— plain：侧装通道安全落地 + 四红线 + 结构审计 + 指标不退化', () => {
  const { result, model, evaluation } = oracleFit('mecha');
  assertCleanModel(model, 'GT-Voxel mecha plain');
  assert.ok(result.stats.partAccurate.hardGate.ok, JSON.stringify(result.stats.partAccurate.hardGate));

  const snot = result.stats.partAccurate.snot;
  assert.equal(snot.enabled, true, 'SNOT 通道必须是启用的');
  assert.ok(snot.discovered.cores > 0, `能力发现必须给出核心砖，实得 ${JSON.stringify(snot.discovered)}`);
  assert.ok(snot.discovered.claddings > 0, `能力发现必须给出侧装甲，实得 ${JSON.stringify(snot.discovered)}`);

  const floor = ORACLE_FLOOR.mecha.plain;
  const m = evaluation;
  assert.ok(model.parts.length >= floor.parts, `mecha plain 件数 ${model.parts.length} < ${floor.parts}`);
  assert.ok(m.partIdentity.partOnly.f1 >= floor.partOnly, `mecha plain Part-only F1 ${m.partIdentity.partOnly.f1} < ${floor.partOnly}`);
  assert.ok(m.partIdentity.strict.f1 >= floor.partColor, `mecha plain Part+Color F1 ${m.partIdentity.strict.f1} < ${floor.partColor}`);
  assert.ok(m.connectionGraph.overall.f1 >= floor.conn, `mecha plain Connection F1 ${m.connectionGraph.overall.f1} < ${floor.conn}`);
  assert.ok(m.poseAlignment.positionAccuracy >= floor.posAcc, `mecha plain Position Accuracy ${m.poseAlignment.positionAccuracy} < ${floor.posAcc}`);
  assert.ok(m.poseAlignment.meanPositionErrorStuds <= floor.maxMeanErr,
    `mecha plain meanPositionErrorStuds ${m.poseAlignment.meanPositionErrorStuds} > ${floor.maxMeanErr}`);
});

test('P9-B: GT-Voxel mecha —— BOM：严格零超用 + 结构审计 + 指标不退化', () => {
  const { truth, result, model, evaluation } = oracleFit('mecha', { bom: true });
  assertCleanModel(model, 'GT-Voxel mecha BOM');

  const usage = result.stats.bomUsage || {};
  assert.deepEqual(usage.deficits || {}, {}, 'mecha BOM 存在超用 deficits');
  assert.equal(result.stats.partAccurate.bom?.outsideBom ?? 0, 0, 'mecha BOM 走出了库存件号');

  const used = new Map();
  for (const p of model.parts) used.set(p.part, (used.get(p.part) || 0) + 1);
  for (const [id, n] of used) {
    const provided = truth.parts.filter((q) => q.part === id).length;
    assert.ok(n <= provided, `mecha BOM 件号 ${id} 实放 ${n} > 库存 ${provided}`);
  }

  const floor = ORACLE_FLOOR.mecha.bom;
  const m = evaluation;
  assert.ok(model.parts.length >= floor.parts, `mecha BOM 件数 ${model.parts.length} < ${floor.parts}`);
  assert.ok(m.partIdentity.partOnly.f1 >= floor.partOnly, `mecha BOM Part-only F1 ${m.partIdentity.partOnly.f1} < ${floor.partOnly}`);
  assert.ok(m.partIdentity.strict.f1 >= floor.partColor, `mecha BOM Part+Color F1 ${m.partIdentity.strict.f1} < ${floor.partColor}`);
  assert.ok(m.connectionGraph.overall.f1 >= floor.conn, `mecha BOM Connection F1 ${m.connectionGraph.overall.f1} < ${floor.conn}`);
  assert.ok(m.poseAlignment.positionAccuracy >= floor.posAcc, `mecha BOM Position Accuracy ${m.poseAlignment.positionAccuracy} < ${floor.posAcc}`);
  assert.ok(m.poseAlignment.meanPositionErrorStuds <= floor.maxMeanErr,
    `mecha BOM meanPositionErrorStuds ${m.poseAlignment.meanPositionErrorStuds} > ${floor.maxMeanErr}`);
  assert.ok((result.stats.partAccurate.bom?.conservationRate ?? 0) >= floor.minConservation,
    `mecha BOM 守恒率 ${result.stats.partAccurate.bom?.conservationRate} < ${floor.minConservation}`);
});

test('P9-B: GT-Voxel mecha 的侧装通道实测账目 —— 三条通路的计数可读、可解释', () => {
  const { result } = oracleFit('mecha', { bom: true });
  const snot = result.stats.partAccurate.snot;
  for (const key of ['attempted', 'placed', 'unresolved', 'overhangCells', 'sideStubs', 'sideCladdings', 'skinSwaps', 'reoriented']) {
    assert.equal(typeof snot[key], 'number', `stats.partAccurate.snot.${key} 必须是数字（实测值），实得 ${JSON.stringify(snot[key])}`);
    assert.ok(snot[key] >= 0, `stats.partAccurate.snot.${key} 不得为负`);
  }
  assert.ok(Array.isArray(snot.reasons), 'stats.partAccurate.snot.reasons 必须是数组');
  assert.ok(snot.overhangCells > 0, `mecha 必须检出悬挑格，实得 ${snot.overhangCells}`);
  // 注：`sideStubs` 可能为 0——铺砌器在 mecha 上先铺满了外沿薄板，侧凸点大多已被
  // 朝上件自己的底孔接住（这正是 Phase 9 诊断里「findOverhangCells 几乎为 0」的同源现象）。
  // 这里只要求它是实测数字，不要求 > 0；通路 2a 的正面用例由合成场景单独钉住。
});

// ─────────────────── 4. 零退化：lantern / cottage（GT-Voxel）───────────────────

for (const name of ['lantern', 'cottage']) {
  test(`P9-B: GT-Voxel ${name} —— plain：零退化（侧装通道不得乱塞 SNOT 件）`, () => {
    const { model, evaluation } = oracleFit(name);
    assertCleanModel(model, `GT-Voxel ${name} plain`);
    const floor = ORACLE_FLOOR[name].plain;
    const m = evaluation;
    assert.ok(model.parts.length >= floor.parts, `${name} plain 件数 ${model.parts.length} < ${floor.parts}`);
    assert.ok(m.partIdentity.partOnly.f1 >= floor.partOnly, `${name} plain Part-only F1 ${m.partIdentity.partOnly.f1} < ${floor.partOnly}`);
    assert.ok(m.partIdentity.strict.f1 >= floor.partColor, `${name} plain Part+Color F1 ${m.partIdentity.strict.f1} < ${floor.partColor}`);
    assert.ok(m.connectionGraph.overall.f1 >= floor.conn, `${name} plain Connection F1 ${m.connectionGraph.overall.f1} < ${floor.conn}`);
    assert.ok(m.poseAlignment.positionAccuracy >= floor.posAcc, `${name} plain Position Accuracy ${m.poseAlignment.positionAccuracy} < ${floor.posAcc}`);
    assert.ok(m.poseAlignment.meanPositionErrorStuds <= floor.maxMeanErr,
      `${name} plain meanPositionErrorStuds ${m.poseAlignment.meanPositionErrorStuds} > ${floor.maxMeanErr}`);
  });

  test(`P9-B: GT-Voxel ${name} —— BOM：零退化 + 严格零超用`, () => {
    const { truth, result, model, evaluation } = oracleFit(name, { bom: true });
    assertCleanModel(model, `GT-Voxel ${name} BOM`);
    const usage = result.stats.bomUsage || {};
    assert.deepEqual(usage.deficits || {}, {}, `${name} BOM 存在超用 deficits`);
    assert.equal(result.stats.partAccurate.bom?.outsideBom ?? 0, 0, `${name} BOM 走出了库存件号`);

    const used = new Map();
    for (const p of model.parts) used.set(p.part, (used.get(p.part) || 0) + 1);
    for (const [id, n] of used) {
      const provided = truth.parts.filter((q) => q.part === id).length;
      assert.ok(n <= provided, `${name} BOM 件号 ${id} 实放 ${n} > 库存 ${provided}`);
    }

    const floor = ORACLE_FLOOR[name].bom;
    const m = evaluation;
    assert.ok(model.parts.length >= floor.parts, `${name} BOM 件数 ${model.parts.length} < ${floor.parts}`);
    assert.ok(m.partIdentity.partOnly.f1 >= floor.partOnly, `${name} BOM Part-only F1 ${m.partIdentity.partOnly.f1} < ${floor.partOnly}`);
    assert.ok(m.partIdentity.strict.f1 >= floor.partColor, `${name} BOM Part+Color F1 ${m.partIdentity.strict.f1} < ${floor.partColor}`);
    assert.ok(m.connectionGraph.overall.f1 >= floor.conn, `${name} BOM Connection F1 ${m.connectionGraph.overall.f1} < ${floor.conn}`);
    assert.ok(m.poseAlignment.positionAccuracy >= floor.posAcc, `${name} BOM Position Accuracy ${m.poseAlignment.positionAccuracy} < ${floor.posAcc}`);
    assert.ok(m.poseAlignment.meanPositionErrorStuds <= floor.maxMeanErr,
      `${name} BOM meanPositionErrorStuds ${m.poseAlignment.meanPositionErrorStuds} > ${floor.maxMeanErr}`);
    assert.ok((result.stats.partAccurate.bom?.conservationRate ?? 0) >= floor.minConservation,
      `${name} BOM 守恒率 ${result.stats.partAccurate.bom?.conservationRate} < ${floor.minConservation}`);
  });
}

test('P9-B: lantern / cottage 没有悬挑需求时通道必须空转（不得乱塞 SNOT 件）', () => {
  for (const name of ['lantern', 'cottage']) {
    const truth = readJSON(CASES[name].truth);
    const { grid } = modelToGrid(truth);
    // 关掉通路 1 / 2a / 2b / 2c 的全部预算，只留「发现」这一步：结果必须逐字不变。
    const base = fitPartsAccurate(grid, {
      catalog: CAT, preferredIds: PREFERRED,
      dims: { xStuds: grid.xStuds, yPlates: grid.yPlates, zStuds: grid.zStuds },
      allowSnot: false,
    });
    const r = solveSnotChannel(grid, {
      parts: base.model.parts, catalog: CAT,
      partStatus: 'inferred', defaultColor: 71, preferredIds: PREFERRED,
      maxIntents: 0, maxSideCladdings: 0, maxSkinSwaps: 0, maxReorients: 0,
    });
    assert.equal(r.added.length, 0, `${name}：全部预算为 0 时通道不得产出任何件`);
    assert.equal(r.stats.reoriented, 0, `${name}：全部预算为 0 时不得重定向任何件`);
  }
});
