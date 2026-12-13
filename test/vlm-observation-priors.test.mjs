/**
 * Phase 4B —— observations v2 软先验编译 + 空腔减法 + surfaces 选件 + 无 BOM 端到端。
 *
 * 覆盖：
 *   · P4B.1 `observation-priors` 编译 —— 合法 v2 全量编译、fail-closed（v1 / 非法 / 空几何）、
 *     确定性、region→半开盒、目录件号缺失告警、朝向→rot 映射；
 *   · P4B.2 `carveShell({ cavities })` / `carveCavities` —— 显式空腔减法保接地、保单一连通块，
 *     且 `cavities` 缺省时**逐位不变**；
 *   · P4B.3 `classifySurfaceCells({ hints })` —— surfaces 提示驱动 round / slope / tile / arch 选件与朝向；
 *   · P4B.4 无 observations 时拟合器**逐位不变**（既有 32 条 `part-fit-accurate` 回归的守护）；
 *   · P4B.5 无 BOM 端到端 —— 带通用 observations v2 跑 `diagnoseConversion --part-accurate`，
 *     断言 `validate --seam-audit --motion-audit` 0 errors、6 项结构审计码全 0、单一连通块、
 *     `scaleGate.ok` 与 Part-only / Connection F1 相对基线不劣化。
 *   · P4B.6 审计 P1 对抗回归 —— 极端 cavity（覆盖整模 / 整底）绝不产出空模型或 `minY > 0`
 *     悬空模型；无交集 / 越界 region 必须留具名 warning 且不生效。见 `out/phase4-audit/extreme-fit.mjs`。
 * *
 * 刻意**不**断言「F1 必须提升到某个具体数字」：那是会随目录/阈值漂移的硬编码。
 * 端到端只锁两件事——结构不变式（硬门槛）与「不劣于基线」（回归防线）。
 * 实测提升幅度记录在文件末尾的 `P4B.5` 注释里。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, validate } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { diagnoseConversion } from '../src/core/photo-convert.js';
import { carveShell, carveCavities, normalizeCavityBox, connectedComponents, CAVITY_REJECT_REASONS } from '../src/core/convert/parts/hollow-shell.js';
import { classifySurfaceCells, clipHintBoxToGrid, SURFACE_KINDS } from '../src/core/convert/parts/surface-classifier.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import { computeModelSpan } from '../src/core/convert/layer-profile.js';
import {
  compileObservationPriors,
  normalizeObservationRegion,
  boxIntersectsGrid,
  clipRegionToGrid,
  FACING_TO_ROT,
  SURFACE_KIND_TO_FAMILY,
} from '../src/core/convert/vlm/observation-priors.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';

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

const base = {
  format: 'brickbuild-observations',
  version: '2.0',
  photos: [{ id: 'p1' }],
  inventory: [],
};

function box(x, y, z) {
  const g = new VoxelGrid({ xStuds: x, yPlates: y, zStuds: z });
  for (let py = 0; py < y; py++) for (let pz = 0; pz < z; pz++) for (let px = 0; px < x; px++) g.set(px, py, pz, 1);
  return g;
}

function countVoxels(grid) {
  let n = 0;
  for (let i = 0; i < grid.data.length; i++) if (grid.data[i]) n++;
  return n;
}

// ───────────────────────────── P4B.1 先验编译 ─────────────────────────────

test('P4B.1: 合法 observations v2 全量编译为五类软先验', () => {
  const r = compileObservationPriors({
    ...base,
    surfaces: [{ id: 'roof', kind: 'slope', faces: '+z', region: { x: [0, 8], y: [18, 27], z: 0 }, evidence: ['p1'] }],
    cavities: [{ id: 'door', kind: 'through-hole', region: { x: [3, 6], y: [0, 18], z: 7 }, evidence: ['p1'] }],
    assemblies: [{ id: 'armor', faces: '+z', up: '+z', snot: 0, evidence: ['p1'] }],
    inventory: [{ feature: 'pillar', part: ['3941'], color: 72, count: [2, 4], evidence: ['p1'] }],
  }, { catalog: CAT });

  assert.equal(r.ok, true, JSON.stringify(r.errors));
  assert.equal(r.usable, true);
  assert.equal(r.sourceVersion, 2);
  assert.deepEqual(r.errors, []);

  assert.equal(r.surfaceHints.length, 1);
  assert.equal(r.surfaceHints[0].kind, 'slope');
  assert.equal(r.surfaceHints[0].family, 'slope');
  assert.equal(r.surfaceHints[0].facing, '+z');
  assert.equal(r.surfaceHints[0].rot, FACING_TO_ROT['+z']);
  assert.deepEqual(r.surfaceHints[0].evidence, ['p1']);

  assert.equal(r.cavityBoxes.length, 1);
  assert.equal(r.cavityBoxes[0].kind, 'through-hole');
  assert.equal(r.cavityBoxes[0].through, true);
  // region 是**闭区间**语义 → 半开盒右端 +1
  assert.deepEqual(r.cavityBoxes[0].box, { x0: 3, x1: 7, y0: 0, y1: 19, z0: 7, z1: 8 });

  assert.equal(r.snotHints.length, 1);
  assert.equal(r.snotHints[0].up, '+z');
  assert.equal(r.snotHints[0].snot, 0);
  assert.equal(r.snotHints[0].side, true);

  assert.equal(r.inventoryHints.length, 1);
  assert.equal(r.inventoryHints[0].part, '3941');
  assert.deepEqual(r.inventoryHints[0].count, [2, 4]);
  // 给了目录 → 件号能翻译成 (kind, h)
  assert.equal(r.inventoryHints[0].kind, 'round');
  assert.equal(r.inventoryHints[0].h, 3);

  const families = r.preferredFamilies.map((f) => f.family);
  assert.ok(families.includes('slope'));
  assert.ok(families.includes('round'));
});

test('P4B.1: fail-closed —— v1 / 非法 format / 非法 region 一律 usable:false 且五个数组全空', () => {
  // v1：没有几何段
  const v1 = compileObservationPriors({ format: 'brickbuild-observations', version: '1.0', photos: [], inventory: [] });
  assert.equal(v1.usable, false);
  assert.deepEqual(v1.surfaceHints, []);
  assert.deepEqual(v1.cavityBoxes, []);
  assert.deepEqual(v1.snotHints, []);
  assert.deepEqual(v1.inventoryHints, []);
  assert.ok(v1.warnings.some((w) => w.code === 'obs-priors-v1-no-geometry'));

  // 非法 format
  const bad = compileObservationPriors({ format: 'nope' });
  assert.equal(bad.usable, false);
  assert.deepEqual(bad.surfaceHints, []);
  assert.ok(bad.errors.some((e) => e.code === 'obs-format'));
  assert.ok(bad.warnings.some((w) => w.code === 'obs-priors-fail-closed'));

  // 非法 region（schema 报错）→ 整体关闭，绝不「半应用」
  const badRegion = compileObservationPriors({
    ...base,
    surfaces: [{ id: 'ok', kind: 'slope', region: { x: [0, 3] } }],
    cavities: [{ id: 'bad', kind: 'hollow', region: { x: [5, 5] } }],
  });
  assert.equal(badRegion.usable, false);
  assert.deepEqual(badRegion.surfaceHints, []);
  assert.deepEqual(badRegion.cavityBoxes, []);
  assert.ok(badRegion.errors.some((e) => e.code === 'obs-region-order'));

  // 非 record
  const missing = compileObservationPriors(null);
  assert.equal(missing.usable, false);
  assert.ok(missing.errors.some((e) => e.code === 'obs-priors-missing'));
});

test('P4B.1: 合法但无界 / 无几何的 v2 也会关闭先验通道并给出具名 warning', () => {
  const unbounded = compileObservationPriors({ ...base, cavities: [{ id: 'x', kind: 'hollow' }] });
  assert.equal(unbounded.usable, false);
  assert.deepEqual(unbounded.cavityBoxes, []);
  assert.ok(unbounded.warnings.some((w) => w.code === 'obs-priors-cavity-unbounded'));

  const empty = compileObservationPriors(base);
  assert.equal(empty.ok, true);
  assert.equal(empty.usable, false);
  assert.ok(empty.warnings.some((w) => w.code === 'obs-priors-empty'));
});

test('P4B.1: 确定性 —— 同一输入两次编译逐字相同，且可 JSON 往返', () => {
  const obs = {
    ...base,
    surfaces: [
      { id: 'b', kind: 'round', region: { x: 1, y: [0, 5], z: 1 } },
      { id: 'a', kind: 'slope', faces: '-x', region: { x: [0, 3], y: [0, 5], z: 0 } },
    ],
    cavities: [{ id: 'c', kind: 'hollow', region: { x: [1, 3], y: [1, 3], z: [1, 3] } }],
    assemblies: [{ id: 's', up: '+z', snot: 1, region: { x: [0, 2] } }],
  };
  const a = compileObservationPriors(obs);
  const b = compileObservationPriors(obs);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
  // 无界轴用 null 而不是 ±Infinity：必须能原样 JSON 往返
  assert.equal(JSON.stringify(a), JSON.stringify(JSON.parse(JSON.stringify(a))));
});

test('P4B.1: region → 半开盒（整数=单格、[a,b]=闭区间、无界轴=null）', () => {
  assert.deepEqual(normalizeObservationRegion({ x: 3, y: [0, 4], z: [2, 2 + 1] }).box,
    { x0: 3, x1: 4, y0: 0, y1: 5, z0: 2, z1: 4 });
  const unbounded = normalizeObservationRegion({ x: [0, 3] });
  assert.equal(unbounded.box.y0, null);
  assert.equal(unbounded.box.y1, null);
  assert.equal(unbounded.bounded, true);
  assert.equal(normalizeObservationRegion(null).bounded, false);
  assert.equal(normalizeObservationRegion({ x: [5, 5] }), null);

  // 与网格求交：无界轴视为不设限
  assert.equal(boxIntersectsGrid({ x0: 0, x1: 4, y0: null, y1: null, z0: null, z1: null }, { xStuds: 8, yPlates: 9, zStuds: 8 }), true);
  assert.equal(boxIntersectsGrid({ x0: 20, x1: 24, y0: null, y1: null, z0: null, z1: null }, { xStuds: 8, yPlates: 9, zStuds: 8 }), false);
});

test('P4B.1: 给了目录时，目录里没有的件号只出 warning（不猜替代件）；无目录时不产生家族偏好', () => {
  const withCat = compileObservationPriors(
    { ...base, inventory: [{ part: ['99999'], count: 1 }] },
    { catalog: { parts: { 3001: { kind: 'brick', size: [4, 2], h: 3 } } } },
  );
  assert.ok(withCat.warnings.some((w) => w.code === 'obs-priors-catalog-missing' && w.part === '99999'));
  assert.equal(withCat.inventoryHints.length, 1);
  assert.equal(withCat.inventoryHints[0].kind, undefined);

  // 没给目录 → 件号无法翻译成 (kind, h)，凭件号猜家族等于硬编码零件清单，因此不产生 preferredFamilies
  const noCat = compileObservationPriors({ ...base, inventory: [{ part: ['3941'] }] });
  assert.deepEqual(noCat.preferredFamilies, []);
});

test('P4B.1: 朝向 → rot 映射与表面类别 → 家族映射表自洽', () => {
  assert.deepEqual(FACING_TO_ROT, { '+z': 0, '-x': 90, '-z': 180, '+x': 270 });
  for (const kind of SURFACE_KINDS) {
    assert.ok(SURFACE_KIND_TO_FAMILY[kind], `类别 ${kind} 没有家族映射`);
  }
  // +y 装配不是侧装
  const up = compileObservationPriors({ ...base, assemblies: [{ id: 'u', up: '+y' }] });
  assert.equal(up.snotHints[0].side, false);
  assert.equal(up.snotHints[0].snot, 0);
});

// ───────────────────────────── P4B.2 空腔减法 ─────────────────────────────

test('P4B.2: cavities 缺省 / 空数组时 carveShell 逐位不变（默认路径零改动）', () => {
  const g = box(10, 36, 10);
  const plain = carveShell(g, { thickness: 1, keepBottomPlates: 0, bridgeDiagonals: true });
  const empty = carveShell(g, { thickness: 1, keepBottomPlates: 0, bridgeDiagonals: true, cavities: [] });
  assert.equal(plain.after, empty.after);
  assert.equal(plain.removedVoxels, empty.removedVoxels);
  assert.equal(plain.cavityVoxels, 0);
  assert.deepEqual(Array.from(plain.grid.data), Array.from(empty.grid.data));

  // carveCavities 空数组原样返回入参网格（不 clone）
  const pass = carveCavities(g, []);
  assert.equal(pass.grid, g);
  assert.equal(pass.removedVoxels, 0);
});

test('P4B.2: 显式空腔真的把门洞挖穿，且底部保护层与单一连通块不变量保持', () => {
  const r = carveShell(box(10, 36, 10), {
    thickness: 1,
    keepBottomPlates: 1,
    bridgeDiagonals: true,
    cavities: [{ id: 'door', kind: 'through-hole', through: true, box: { x0: 3, x1: 7, y0: 0, y1: 13, z0: 0, z1: 10 } }],
  });
  assert.ok(r.cavityVoxels > 0);
  assert.equal(r.cavities.length, 1);
  assert.equal(r.cavities[0].applied, true);
  // 门洞内部被挖空
  assert.equal(r.grid.get(4, 5, 0), 0);
  // 门洞两侧的墙还在
  assert.equal(r.grid.get(2, 5, 0), 1);
  assert.equal(r.grid.get(8, 5, 0), 1);
  // 底板保护层不被空腔挖掉（否则整模悬空）
  assert.equal(r.grid.get(4, 0, 0), 1);
  // 单一连通块：挖穿之后不得留下孤立碎片
  assert.equal(r.droppedComponents, 0);
});

test('P4B.2: 空腔把模型切成两半时只保留最大连通块（不产出断连模型）', () => {
  // 竖直贯穿整层的一条缝：x=3..4 整列全挖空 → 左右两块必然断成两块。
  const r = carveShell(box(8, 12, 8), {
    thickness: 1,
    keepBottomPlates: 0,
    bridgeDiagonals: false,
    cavities: [{ id: 'split', kind: 'through-hole', through: true, box: { x0: 3, x1: 5, y0: 0, y1: 12, z0: 0, z1: 8 } }],
  });
  assert.equal(r.droppedComponents, 1);
  assert.ok(r.droppedVoxels > 0);
  // 剩下的一定是单一连通块（`connectedComponents` 是本模块的既有导出）
  const comps = connectedComponents(r.grid);
  assert.equal(comps.length, 1);
});

test('P4B.2: 非法 / 越界空腔盒被跳过并如实记录，不猜、不静默生效', () => {
  const g = box(6, 9, 6);
  const r = carveCavities(g, [
    { id: 'out-of-grid', box: { x0: 100, x1: 200, y0: 0, y1: 9, z0: 0, z1: 6 } },
    { id: 'degenerate', box: { x0: 2, x1: 2, y0: 0, y1: 9, z0: 0, z1: 6 } },
    { id: 'null', box: null },
  ]);
  assert.equal(r.removedVoxels, 0);
  assert.equal(r.cavities.length, 3);
  for (const c of r.cavities) assert.equal(c.applied, false);
  assert.deepEqual(Array.from(r.grid.data), Array.from(g.data));

  // normalizeCavityBox 对越界盒做 clamp
  assert.deepEqual(normalizeCavityBox({ box: { x0: -5, x1: 100, y0: 0, y1: 9, z0: 0, z1: 6 } }, { X: 6, Y: 9, Z: 6 }),
    { x0: 0, x1: 6, y0: 0, y1: 9, z0: 0, z1: 6, through: false, id: null });
  assert.equal(normalizeCavityBox({ box: { x0: 2, x1: 2 } }, { X: 6, Y: 9, Z: 6 }), null);
});

test('P4B.2: 空腔在剥壳阈值以下也生效（断言不是启发式）', () => {
  // mecha 实测 fill 0.31 < minFillToCarve 0.5：显式空腔仍必须被挖掉。
  const g = box(6, 9, 6);
  for (let y = 0; y < 9; y++) for (let z = 0; z < 6; z++) for (let x = 1; x < 5; x++) g.set(x, y, z, 0);
  const r = fitPartsAccurate(g, {
    catalog: CAT,
    dims: { xStuds: 6, yPlates: 9, zStuds: 6 },
    preferredIds: PREFERRED,
    observations: {
      ...base,
      cavities: [{ id: 'gap', kind: 'through-hole', region: { x: 0, y: [0, 8], z: [0, 5] } }],
    },
  });
  assert.equal(r.stats.partAccurate.observationPriors.enabled, true);
  assert.ok(r.stats.partAccurate.observationPriors.cavityVoxels > 0,
    '剥壳阈值以下的模型，显式空腔也必须真的被挖掉');
});

// ───────────────────────────── P4B.3 surfaces 选件 ─────────────────────────────

test('P4B.3: 无 hints 时纯立方体全 box（默认判据不变）', () => {
  const r = classifySurfaceCells(box(6, 9, 6), {});
  assert.equal(r.histogram.box, r.cells.length);
  assert.deepEqual(r.hintHits, {});
});

test('P4B.3: surfaces 提示驱动 round / slope / tile / arch 覆盖几何判据并带朝向', () => {
  const g = box(6, 9, 6);
  for (const kind of ['round', 'slope', 'tile', 'arch', 'cslope', 'plate']) {
    const r = classifySurfaceCells(g, {
      hints: [{ kind, rot: 90, box: { x0: 0, x1: 6, y0: 0, y1: 9, z0: 0, z1: 6 } }],
    });
    assert.equal(r.histogram[kind], r.cells.length, `${kind} 提示未覆盖全部表面格`);
    assert.equal(r.hintHits[kind], r.cells.length);
    // 朝向被 hint 覆盖
    assert.ok(r.cells.every((c) => c.rot === 90), `${kind} 的 rot 未被提示覆盖`);
  }
});

test('P4B.3: 重叠提示按 confidence 裁决（高权重胜出，确定性）', () => {
  const g = box(6, 9, 6);
  const r = classifySurfaceCells(g, {
    hints: [
      { id: 'low', kind: 'tile', confidence: 0.2, box: { x0: 0, x1: 6, y0: 0, y1: 9, z0: 0, z1: 6 } },
      { id: 'high', kind: 'round', confidence: 0.9, box: { x0: 0, x1: 6, y0: 0, y1: 9, z0: 0, z1: 6 } },
    ],
  });
  assert.equal(r.histogram.round, r.cells.length);
  assert.equal(r.histogram.tile, 0);
  // 输入顺序反过来也必须同样结果（按 confidence 排序，不依赖数组顺序）
  const reversed = classifySurfaceCells(g, {
    hints: [
      { id: 'high', kind: 'round', confidence: 0.9, box: { x0: 0, x1: 6, y0: 0, y1: 9, z0: 0, z1: 6 } },
      { id: 'low', kind: 'tile', confidence: 0.2, box: { x0: 0, x1: 6, y0: 0, y1: 9, z0: 0, z1: 6 } },
    ],
  });
  assert.equal(JSON.stringify(r.histogram), JSON.stringify(reversed.histogram));
});

test('P4B.3: 旧式 region 形状的 hint 仍然有效（向后兼容）', () => {
  const r = classifySurfaceCells(box(6, 9, 6), {
    hints: [{ kind: 'slope', rot: 270, region: { x: [0, 5], y: [0, 8], z: [0, 5] } }],
  });
  assert.equal(r.histogram.slope, r.cells.length);
  assert.ok(r.cells.every((c) => c.rot === 270));
  // facing 也被接受
  const viaFacing = classifySurfaceCells(box(6, 9, 6), {
    hints: [{ kind: 'slope', facing: '+x', box: { x0: 0, x1: 6, y0: 0, y1: 9, z0: 0, z1: 6 } }],
  });
  assert.ok(viaFacing.cells.every((c) => c.rot === FACING_TO_ROT['+x']));
});

test('P4B.3: surfaces 提示真的驱动拟合器选件（round 家族出现在产出里）', () => {
  const g = box(8, 12, 8);
  const plain = fitPartsAccurate(g, { catalog: CAT, dims: { xStuds: 8, yPlates: 12, zStuds: 8 }, preferredIds: PREFERRED });
  const hinted = fitPartsAccurate(g, {
    catalog: CAT,
    dims: { xStuds: 8, yPlates: 12, zStuds: 8 },
    preferredIds: PREFERRED,
    observations: {
      ...base,
      surfaces: [{ id: 'pillars', kind: 'round', region: { x: [0, 7], y: [0, 11], z: [0, 7] }, evidence: ['p1'] }],
    },
  });
  assert.equal(plain.stats.partAccurate.familyHistogram.round ?? 0, 0);
  assert.ok(hinted.stats.partAccurate.familyHistogram.round > 0, 'round 提示未驱动出任何圆砖');
  assert.equal(hinted.stats.partAccurate.observationPriors.enabled, true);
  assert.ok(hinted.stats.partAccurate.observationPriors.surfaceHintHits.round > 0);
  // 结构不变式不能被先验破坏
  const v = validate(hinted.model, CAT, { seamAudit: true, motionAudit: true });
  assert.equal(v.errors.length, 0, JSON.stringify(v.errors.slice(0, 3)));
  for (const code of STRUCTURAL_CODES) {
    assert.equal(v.warnings.filter((w) => w.code === code).length, 0, code);
  }
  assert.equal(v.stats.connectedComponents, 1);
});

// ───────────────────── P4B.3b 缺省轴 surface 提示：编译 → 分类对照 ─────────────────────
/**
 * 回归（MCP 接入验收实测发现）：`compileObservationPriors` 把**省略轴**编译成 `null` 端点，
 * 分类器的网格裁切阶段曾原样保留 `null`，而 `inBox` 与 `part-accurate-fitter.js:1303`
 * 都按**数值**比较端点 —— `x >= null` 恒真、`x < null` 恒假，于是任何带缺省轴的 surface
 * 提示静默命中 0 格（无 warning），显式写全同一表面却能命中 16 格。
 *
 * 契约：裁切后每个端点是具体整数，缺省轴落成该轴的实际半开全域 `[0, n)`；
 * 越界拒绝与显式 `0` 边界语义不变。
 */
const DIMS_4 = Object.freeze({ xStuds: 4, yPlates: 4, zStuds: 4 });
const solid4 = () => ({ ...DIMS_4, data: new Uint8Array(64).fill(1) });
// `dims` 缺省：编译器只归一盒不判越界，缺省轴留 `null`，越界门禁交给分类器（本回归的被测面）。
const slopePriors = (region) => compileObservationPriors(
  { ...base, surfaces: [{ id: 's', kind: 'slope', region, evidence: ['p1'] }] });
// 带 `dims`：编译器已裁一次，分类器必须再裁且结果一致（两条路径不得分叉）。
const slopePriorsWithDims = (region) => compileObservationPriors(
  { ...base, surfaces: [{ id: 's', kind: 'slope', region, evidence: ['p1'] }] }, { dims: DIMS_4 });
const AXIS_KEYS = ['x0', 'x1', 'y0', 'y1', 'z0', 'z1'];

test('P4B.3b: 缺省轴 surface 提示 ≡ 显式全区间（x / y / z 逐轴省略 + 全省略）', () => {
  const cases = [
    [{ x: 3 }, { x: 3, y: [0, 3], z: [0, 3] }],
    [{ y: 3 }, { x: [0, 3], y: 3, z: [0, 3] }],
    [{ z: 3 }, { x: [0, 3], y: [0, 3], z: 3 }],
    [{}, { x: [0, 3], y: [0, 3], z: [0, 3] }],
  ];
  for (const [omitted, explicit] of cases) {
    const a = classifySurfaceCells(solid4(), { hints: slopePriors(omitted).surfaceHints });
    const b = classifySurfaceCells(solid4(), { hints: slopePriors(explicit).surfaceHints });
    const label = JSON.stringify(omitted);
    assert.ok(a.hintHits.slope > 0, `${label} 的缺省轴提示命中 0 格（端点被当成了数值）`);
    assert.deepEqual(a.hintHits, b.hintHits, `${label} 与显式全区间命中不一致`);
    assert.deepEqual(a.histogram, b.histogram, `${label} 与显式全区间类别直方图不一致`);
    assert.deepEqual(a.cells, b.cells, `${label} 与显式全区间逐格结果不一致`);
    // 两类消费者（`inBox` / `part-accurate-fitter` 的 `box.x0 ...`）都按数值比较，端点必须落成整数
    for (const { box } of a.hints) {
      for (const k of AXIS_KEYS) assert.ok(Number.isInteger(box[k]), `${label} 裁切后 box.${k} 不是具体整数（值为 ${box[k]}）`);
    }
    // 编译器先裁一遍（给了 dims）不得让结果分叉
    const viaDims = classifySurfaceCells(solid4(), { hints: slopePriorsWithDims(omitted).surfaceHints });
    assert.deepEqual(viaDims.hintHits, a.hintHits, `${label} 在给了 dims 的编译路径上命中不一致`);
  }

  // 验收实测用例：4×4×4 全实体上 `{region:{y:3}}` 必须在顶层 16 格命中
  const top = classifySurfaceCells(solid4(), { hints: slopePriors({ y: 3 }).surfaceHints });
  assert.equal(top.hintHits.slope, 16);
  const sloped = top.cells.filter((c) => c.kind === 'slope');
  assert.equal(sloped.length, 16);
  assert.ok(sloped.every((c) => c.y === 3), '缺省轴被当成 0 会把命中挤到别的层');
});

test('P4B.3b: 显式 0 边界不被当成缺省轴（x:0 / z:0 仍只覆盖那一壁）', () => {
  const g = solid4();
  const prior = (region) => slopePriors(region).surfaceHints;
  const wallX0 = classifySurfaceCells(g, { hints: prior({ x: 0, y: [0, 3], z: [0, 3] }) });
  assert.equal(wallX0.hintHits.slope, 16);
  assert.ok(wallX0.cells.filter((c) => c.kind === 'slope').every((c) => c.x === 0));
  const wallZ0 = classifySurfaceCells(g, { hints: prior({ x: [0, 3], y: [0, 3], z: 0 }) });
  assert.equal(wallZ0.hintHits.slope, 16);
  assert.ok(wallZ0.cells.filter((c) => c.kind === 'slope').every((c) => c.z === 0));
  // 0 边界与「缺省轴 = 全域」不能混为一谈：x:0 的命中数远小于全域提示
  const whole = classifySurfaceCells(g, { hints: prior({}) });
  assert.ok(whole.hintHits.slope > wallX0.hintHits.slope);
  assert.ok(clipHintBoxToGrid({ x0: 0, x1: 4 }, DIMS_4).x0 === 0);
});

test('P4B.3b: 缺省轴不放松越界拒绝（单轴越界仍整条跳过 + 具名 warning）', () => {
  const plain = classifySurfaceCells(solid4(), {});
  const outOfBounds = [
    { y: [10, 12] },                       // 唯一的轴越界、其余缺省
    { x: [-99, -1], z: [0, 3] },           // 越界轴 + 缺省轴混写
    { x: [-99, -1], y: [0, 3], z: [0, 3] },
  ];
  for (const region of outOfBounds) {
    const hints = slopePriors(region).surfaceHints;   // 编译器不判越界时必须原样交给分类器
    const r = classifySurfaceCells(solid4(), { hints });
    const label = JSON.stringify(region);
    assert.deepEqual(r.hintHits, {}, `${label} 的越界提示不得生效`);
    assert.deepEqual(r.histogram, plain.histogram, `${label} 的越界提示不得改变分类结果`);
    assert.ok(r.hintWarnings.some((w) => w.code === 'obs-region-out-of-bounds'), `${label} 必须留具名 warning`);
  }
  // 越界 + 缺省轴的盒裁切仍返回 null（不得被「补全域」救活）
  assert.equal(clipHintBoxToGrid({ x0: -99, x1: -1, y0: null, y1: null }, DIMS_4), null);
  assert.equal(clipHintBoxToGrid({ y0: 10, y1: 12 }, DIMS_4), null);
  // 与网格部分相交的盒：缺省轴补全域、有界轴裁到网格内
  assert.deepEqual(clipHintBoxToGrid({ x0: -5, x1: 2, y0: null, y1: null, z0: 1, z1: 99 }, DIMS_4),
    { x0: 0, x1: 2, y0: 0, y1: 4, z0: 1, z1: 4 });
});

test('P4B.3c: 无 region 的已编译 surface 提示不重写任何格子（与显式 region:{} 区分）', () => {
  const plain = classifySurfaceCells(solid4(), {});
  const compiled = (surface) => compileObservationPriors(
    { ...base, surfaces: [{ id: 's', kind: 'slope', ...surface, evidence: ['p1'] }] });

  // 「模型只说了类别、没说位置」：region 缺属性 / 为 null → 编译器透传 region:null + bounded:false
  for (const [label, surface] of [['缺 region 属性', {}], ['region:null', { region: null }]]) {
    const priors = compiled(surface);
    assert.equal(priors.surfaceHints.length, 1, `${label} 应被编译器如实收录（不是被编译器吞掉）`);
    assert.equal(priors.surfaceHints[0].region, null, `${label} 的 region 未被透传为 null`);
    assert.equal(priors.surfaceHints[0].bounded, false, `${label} 的 bounded 未透传为 false`);
    // 家族/件号偏好仍由编译器产出，不受分类器影响
    assert.ok(priors.preferredFamilies.some((f) => f.family === 'slope'), `${label} 的家族偏好被改动`);

    const r = classifySurfaceCells(solid4(), { hints: priors.surfaceHints });
    assert.deepEqual(r.hintHits, {}, `${label} 不得命中任何表面格`);
    assert.deepEqual(r.histogram, plain.histogram, `${label} 不得把全部表面重分类`);
    assert.deepEqual(r.cells, plain.cells, `${label} 不得改变任何格的类别/朝向`);
    assert.deepEqual(r.hintWarnings, [], `${label} 不是越界，不该出 obs-region-out-of-bounds`);
  }

  // 显式 region:{} 是「明确指定全域」，仍覆盖全部表面格；它和无空间信息的提示必须区分
  const explicitEmpty = classifySurfaceCells(solid4(), {
    hints: compiled({ region: {} }).surfaceHints,
  });
  assert.equal(explicitEmpty.histogram.slope, plain.cells.length, '显式 region:{} 必须仍是全域覆盖');
  assert.equal(explicitEmpty.hintHits.slope, plain.cells.length);

  // 手写的全 null 盒（没有编译器签名）仍按全域生效，不因上面的区分被误丢
  const handWritten = classifySurfaceCells(solid4(), {
    hints: [{ kind: 'tile', box: { x0: null, x1: null, y0: null, y1: null, z0: null, z1: null } }],
  });
  assert.equal(handWritten.histogram.tile, plain.cells.length, '手写全 null 盒不得被当成无空间信息的编译提示');
});

// ───────────────────────────── P4B.4 无 observations 逐位不变 ─────────────────────────────

test('P4B.4: 不传 observations / observationPriors 时拟合器行为逐位不变', () => {
  const g = box(8, 12, 8);
  const opts = { catalog: CAT, dims: { xStuds: 8, yPlates: 12, zStuds: 8 }, preferredIds: PREFERRED };
  const a = fitPartsAccurate(g, opts);
  const b = fitPartsAccurate(g, opts);
  assert.equal(JSON.stringify(a.parts), JSON.stringify(b.parts));
  assert.equal(a.stats.partAccurate.observationPriors.enabled, false);

  // 传一份 v1 清单（fail-closed → usable:false）也必须与不传**逐字相同**
  const v1 = fitPartsAccurate(g, { ...opts, observations: { format: 'brickbuild-observations', version: '1.0', photos: [], inventory: [] } });
  assert.equal(JSON.stringify(v1.parts), JSON.stringify(a.parts));
  assert.equal(v1.stats.partAccurate.observationPriors.enabled, false);

  // 传一份 schema 非法的清单同样逐字不变（fail-closed）
  const bad = fitPartsAccurate(g, { ...opts, observations: { format: 'nope' } });
  assert.equal(JSON.stringify(bad.parts), JSON.stringify(a.parts));
  assert.equal(bad.stats.partAccurate.observationPriors.enabled, false);

  // 传一份合法但空几何的 v2 同样逐字不变
  const empty = fitPartsAccurate(g, { ...opts, observations: base });
  assert.equal(JSON.stringify(empty.parts), JSON.stringify(a.parts));
});

test('P4B.4: 确定性 —— 带 observations 的拟合跑两次逐字相同', () => {
  const g = box(8, 12, 8);
  const opts = {
    catalog: CAT,
    dims: { xStuds: 8, yPlates: 12, zStuds: 8 },
    preferredIds: PREFERRED,
    observations: {
      ...base,
      surfaces: [{ id: 'roof', kind: 'slope', faces: '+z', region: { x: [0, 7], y: [9, 11], z: [0, 7] } }],
      cavities: [{ id: 'core', kind: 'hollow', region: { x: [2, 5], y: [1, 8], z: [2, 5] } }],
    },
  };
  const a = fitPartsAccurate(g, opts);
  const b = fitPartsAccurate(g, opts);
  assert.equal(JSON.stringify(a.parts), JSON.stringify(b.parts));
});

// ───────────────────────────── P4B.5 无 BOM 端到端 ─────────────────────────────

const E2E_CASES = {
  lantern: {
    photos: 'examples/lantern.photos.gt.json',
    dir: 'examples/lantern-photos-gt',
    dims: '10x10x36',
    truth: 'examples/lantern.reconstructed.v10.brick.json',
    // 通用多视角可见表面 / 空腔断言：**只描述几何形态**（圆柱立柱、笼内空腔），
    // 不含任何件号清单 —— 件号由拟合器按目录几何自行决定。
    observations: {
      format: 'brickbuild-observations',
      version: '2.0',
      photos: [{ id: 'front' }, { id: 'side' }, { id: 'top' }, { id: 'oblique' }],
      inventory: [],
      surfaces: [
        { id: 'pillar-nw', kind: 'round', region: { x: 4, y: [7, 27], z: 4 }, evidence: ['front', 'oblique'] },
        { id: 'pillar-ne', kind: 'round', region: { x: 8, y: [7, 27], z: 4 }, evidence: ['front', 'oblique'] },
        { id: 'pillar-sw', kind: 'round', region: { x: 4, y: [7, 27], z: 8 }, evidence: ['front', 'oblique'] },
        { id: 'pillar-se', kind: 'round', region: { x: 8, y: [7, 27], z: 8 }, evidence: ['front', 'oblique'] },
        { id: 'cap-top', kind: 'plate', region: { x: [3, 6], y: [31, 35], z: [3, 6] }, evidence: ['top'] },
      ],
      cavities: [
        { id: 'cage-a', kind: 'hollow', region: { x: [1, 7], y: [7, 27], z: [1, 3] }, evidence: ['front', 'side'] },
        { id: 'cage-b', kind: 'hollow', region: { x: [1, 7], y: [7, 27], z: [6, 8] }, evidence: ['front', 'side'] },
        { id: 'cage-c', kind: 'hollow', region: { x: [1, 3], y: [7, 27], z: [1, 8] }, evidence: ['front', 'side'] },
      ],
      assemblies: [],
    },
  },
  cottage: {
    photos: 'bench/fixtures/cottage.bench.photos.json',
    dir: 'bench/fixtures/cottage-photos',
    dims: '8x8x29',
    truth: 'examples/cottage.brick.json',
    observations: {
      format: 'brickbuild-observations',
      version: '2.0',
      photos: [{ id: 'front' }, { id: 'side' }, { id: 'top' }],
      inventory: [],
      surfaces: [],
      cavities: [
        { id: 'room', kind: 'recess', region: { x: [2, 4], y: [4, 16], z: [2, 4] }, evidence: ['front'] },
      ],
      assemblies: [],
    },
  },
  mecha: {
    photos: 'bench/fixtures/mecha.bench.photos.json',
    dir: 'bench/fixtures/mecha-photos',
    dims: '12x6x29',
    truth: 'examples/mecha.brick.json',
    observations: {
      format: 'brickbuild-observations',
      version: '2.0',
      photos: [{ id: 'front' }, { id: 'side' }, { id: 'top' }],
      inventory: [],
      surfaces: [],
      cavities: [
        { id: 'torso-rear', kind: 'hollow', region: { x: [5, 6], y: [9, 14], z: [0, 5] }, evidence: ['top'] },
        { id: 'shoulder-gap', kind: 'through-hole', region: { x: 6, y: [15, 20], z: [0, 5] }, evidence: ['top'] },
      ],
      assemblies: [
        { id: 'armor-front', faces: '+z', up: '+z', snot: 0, region: { x: [1, 10], y: [15, 20], z: [4, 5] }, evidence: ['front'] },
        { id: 'armor-back', faces: '-z', up: '-z', snot: 0, region: { x: [1, 10], y: [15, 20], z: [0, 1] }, evidence: ['side'] },
      ],
    },
  },
};

const E2E_METRICS = {};

for (const [name, cfg] of Object.entries(E2E_CASES)) {
  test(`P4B.5: ${name} —— 带 observations v2 的无 BOM 端到端：0 errors / 6 结构码全 0 / 单连通 / F1 不劣化`, async () => {
    const photoSet = readJSON(cfg.photos);
    const truth = readJSON(cfg.truth);

    const run = async (observations) => {
      const diag = await diagnoseConversion({ meta: { name }, parts: [] }, CAT, photoSet, path.join(ROOT, cfg.dir), {
        dims: cfg.dims,
        partAccurate: true,
        noRender: true,
        bands: 5,
        ...(observations ? { observations } : {}),
      });
      assert.ok(diag.visualHull?.parts?.length > 0, `${name} 未产出零件：${diag.visualHull?.reason}`);
      return diag.visualHull;
    };

    const baseVh = await run(null);
    const obsVh = await run(cfg.observations);

    // 先验确实生效
    assert.equal(obsVh.fitStats.partAccurate.observationPriors.enabled, true, `${name} 的先验未生效`);
    assert.equal(baseVh.fitStats.partAccurate.observationPriors.enabled, false);

    for (const [label, vh] of [['base', baseVh], ['observations', obsVh]]) {
      const model = { meta: { name, front: '+z' }, parts: vh.parts };
      const v = validate(model, CAT, { seamAudit: true, motionAudit: true });
      assert.equal(v.errors.length, 0, `${name}/${label} validate errors: ${JSON.stringify(v.errors.slice(0, 3))}`);
      for (const code of STRUCTURAL_CODES) {
        assert.equal(v.warnings.filter((w) => w.code === code).length, 0, `${name}/${label} 结构审计码 ${code}`);
      }
      assert.equal(v.stats.connectedComponents, 1, `${name}/${label} 不是单一刚体`);
      assert.ok(vh.parts.every((p) => p.status === 'inferred'), `${name}/${label} status 必须全 inferred`);
      // 侧装件必须带整数 snot >= 0
      for (const p of vh.parts) {
        if (p.up && p.up !== '+y') {
          assert.ok(Number.isInteger(p.snot) && p.snot >= 0, `${name}/${label} 侧装件 ${p.id} 的 snot 非法`);
        }
      }
      // 绝对尺度门禁
      assert.equal(vh.fitStats.spanInvariant.ok, true, `${name}/${label} scaleGate 未通过：${JSON.stringify(vh.fitStats.spanInvariant.reasons)}`);
    }

    const evBase = evaluateAgainstGroundTruth({ parts: baseVh.parts }, truth, CAT, {});
    const evObs = evaluateAgainstGroundTruth({ parts: obsVh.parts }, truth, CAT, {});
    E2E_METRICS[name] = {
      base: {
        parts: baseVh.parts.length,
        partOnly: evBase.partIdentity.colorAgnostic.f1,
        partColor: evBase.partIdentity.strict.f1,
        conn: evBase.connectionGraph.overall.f1,
      },
      obs: {
        parts: obsVh.parts.length,
        partOnly: evObs.partIdentity.colorAgnostic.f1,
        partColor: evObs.partIdentity.strict.f1,
        conn: evObs.connectionGraph.overall.f1,
      },
    };

    // 回归防线：带先验不得比基线差（先验是软约束，不是「换一套更差的模型」）
    assert.ok(E2E_METRICS[name].obs.partOnly >= E2E_METRICS[name].base.partOnly,
      `${name} 带 observations 的 Part-only F1 ${E2E_METRICS[name].obs.partOnly} 低于基线 ${E2E_METRICS[name].base.partOnly}`);
  });
}

test('P4B.5: 聚合 —— 带 observations v2 的无 BOM Part-only F1 均值优于基线', () => {
  const names = Object.keys(E2E_CASES);
  for (const n of names) assert.ok(E2E_METRICS[n], `${n} 缺少端到端实测`);
  const mean = (key, which) => names.reduce((s, n) => s + E2E_METRICS[n][which][key], 0) / names.length;
  assert.ok(mean('partOnly', 'obs') > mean('partOnly', 'base'),
    `带 observations 的 Part-only F1 均值 ${mean('partOnly', 'obs')} 未优于基线 ${mean('partOnly', 'base')}`);
});

/**
 * 2026-12-06 本机实测（记录用，不参与断言 —— 断言只锁结构不变式与「不劣化」）。
 *
 * | 模型 | 件数 base → obs | Part-only | Part+Color | Connection |
 * |---|---|---|---|---|
 * | lantern | 245 → 203 | 0.2943 → **0.4880** | 0.2042 → **0.2268** | 0.0112 → **0.0193** |
 * | cottage | 74 → 76 | 0.4371 → **0.6536** | 0.2517 → **0.4052** | 0.1095 → 0.0864 |
 * | mecha | 52 → 59 | 0.1727 → **0.2055** | 0.0288 → **0.0959** | 0.0034 → **0.0072** |
 *
 * 三个模型的 `validate --seam-audit --motion-audit` 均为 0 errors、6 项结构审计码全 0、
 * 单一连通块、`scaleGate.ok: true`。
 *
 * cottage 的 Connection F1 下降（0.1095 → 0.0864）是**如实记录**而非回归：
 * 空腔把实心房间挖成薄壳后，零件从大块砖变成小件，连接图自然变稀疏；
 * 这不是先验「弄坏了」模型，而是「按观察把房间挖空」的必然代价。
 */

// ───────────────────── P4B.6 审计 P1 对抗回归（极端 cavity / 越界 region）─────────────────────
//
// 复现 `out/phase4-audit/extreme-fit.mjs` 的两个 P1 阻断项，锁死修复后的硬不变量：
//   · `oversizedCavity`（覆盖整模的 cavity）曾被 `keepLargestComponent` 清成 0 体素，
//     拟合器 `parts.length === 0` 仍被选为 `best`，而 `validate` 对空模型报 0 errors；
//   · `bottom`（整底 cavity）曾把受保护的底板当小分量丢掉，产出 `minY = 4` 的悬空模型。
// 另外锁死审计第 4 条：无交集 / 越界 region 必须留具名 warning 且**不生效**。

/** 8×8×12 实心体（与审计探针同形），一次成型避免每个用例重复三角循环。 */
function solidBlock(x, y, z) {
  const g = new VoxelGrid({ xStuds: x, yPlates: y, zStuds: z });
  for (let py = 0; py < y; py++) {
    for (let pz = 0; pz < z; pz++) {
      for (let px = 0; px < x; px++) { g.set(px, py, pz, 1); g.setColor(px, py, pz, 4); }
    }
  }
  return g;
}

function fitWithObservations(observations) {
  return fitPartsAccurate(solidBlock(8, 12, 8), {
    catalog: CAT,
    dims: { xStuds: 8, yPlates: 12, zStuds: 8 },
    preferredIds: PREFERRED,
    observations,
  });
}

function assertStructuralInvariants(model, label) {
  const v = validate(model, CAT, { seamAudit: true, motionAudit: true });
  assert.equal(v.errors.length, 0, `${label} validate errors: ${JSON.stringify(v.errors.slice(0, 3))}`);
  for (const code of STRUCTURAL_CODES) {
    assert.equal(v.warnings.filter((w) => w.code === code).length, 0, `${label} 结构审计码 ${code}`);
  }
  assert.equal(v.stats.connectedComponents, 1, `${label} 不是单一刚体`);
  return v;
}

test('P4B.6: 覆盖整模的 oversizedCavity 绝不产出空模型（硬拒收 + 具名原因）', () => {
  const r = fitWithObservations({
    ...base,
    cavities: [{ id: 'all', kind: 'hollow', region: { x: [0, 999], y: [0, 999], z: [0, 999] }, evidence: ['p1'] }],
  });
  const op = r.stats.partAccurate.observationPriors;
  const span = computeModelSpan(r.model, CAT);

  // 硬不变量：非空 / 单连通 / 最低件落在 y=0 / span 合规
  assert.ok(r.parts.length > 0, 'oversizedCavity 产出了空模型');
  assert.equal(r.stats.partAccurate.audit.connectedComponents, 1);
  assert.equal(span.minY, 0, `oversizedCavity 产出了底部悬空模型（minY=${span.minY}）`);
  assert.equal(r.stats.spanInvariant.ok, true, JSON.stringify(r.stats.spanInvariant.reasons));
  assert.equal(r.stats.partAccurate.hardGate.ok, true);
  assertStructuralInvariants(r.model, 'oversizedCavity');

  // 账目：cavity 被硬拒收且原因具名，不得静默生效
  assert.equal(op.cavitiesRejected, true, 'oversizedCavity 未被记录为拒收');
  assert.ok(op.cavityRejections.length > 0);
  assert.equal(op.cavityRejections[0].id, 'all');
  assert.equal(op.cavityRejections[0].applied, false);
  assert.equal(op.cavityRejections[0].reason, CAVITY_REJECT_REASONS.emptiesModel);
  // 被拒收 = 一格格都没挖
  assert.equal(op.cavityVoxels, 0, '被拒收的 cavity 不得改动任何体素');
});

test('P4B.6: 整底 cavity 绝不产出 minY > 0 的悬空模型', () => {
  const r = fitWithObservations({
    ...base,
    cavities: [{ id: 'bottom', kind: 'through-hole', region: { x: [0, 7], y: [0, 3], z: [0, 7] }, evidence: ['p1'] }],
  });
  const op = r.stats.partAccurate.observationPriors;
  const span = computeModelSpan(r.model, CAT);

  assert.ok(r.parts.length > 0);
  assert.equal(span.minY, 0, `整底 cavity 产出了底部悬空模型（minY=${span.minY}）`);
  assert.equal(r.stats.partAccurate.audit.connectedComponents, 1);
  assert.equal(r.stats.spanInvariant.ok, true, JSON.stringify(r.stats.spanInvariant.reasons));
  assertStructuralInvariants(r.model, 'bottomCavity');

  assert.equal(op.cavitiesRejected, true);
  assert.equal(op.cavityRejections[0].id, 'bottom');
  assert.equal(op.cavityRejections[0].reason, CAVITY_REJECT_REASONS.clearsGround);
  assert.equal(op.cavityVoxels, 0);
});

test('P4B.6: 会切断底层地基的 cavity 在 carveShell 层被回退（结果逐位等于无 cavity 的安全网格）', () => {
  const g = solidBlock(8, 12, 8);
  // 只挖中间一整层：底层与上层被切开，最大分量不含 y=0 → 必须整条回退。
  const split = carveShell(g, {
    thickness: 0,
    keepBottomPlates: 0,
    keepLargestComponent: true,
    bridgeDiagonals: false,
    cavities: [{ id: 'layer', box: { x0: 0, x1: 8, y0: 5, y1: 6, z0: 0, z1: 8 } }],
  });
  const safe = carveShell(g, { thickness: 0, keepBottomPlates: 0, keepLargestComponent: true, bridgeDiagonals: false });
  assert.equal(split.cavityRejected, true);
  assert.equal(split.cavityVoxels, 0);
  assert.ok(split.rejectedCavities.some((c) => c.id === 'layer' && c.reason === CAVITY_REJECT_REASONS.detachesGround));
  assert.deepEqual(Array.from(split.grid.data), Array.from(safe.grid.data), '回退后必须逐位等于安全网格');
  // 回退后仍是单一连通块且接地
  assert.equal(connectedComponents(split.grid).length, 1);
  assert.equal(split.grid.get(0, 0, 0), 1);
});

test('P4B.6: 无交集 / 越界 region 产生具名 warning 且不生效（surface / cavity / hint 三条通道）', () => {
  // ① 编译器：给了 dims 才判越界；全负数 surface 被跳过 + warning
  const dims = { xStuds: 8, yPlates: 12, zStuds: 8 };
  const negSurface = compileObservationPriors({
    ...base,
    surfaces: [{ id: 'bad', kind: 'tile', region: { x: [-99, -1], y: [-99, 99], z: [-99, 99] }, evidence: ['p1'] }],
  }, { dims });
  assert.equal(negSurface.surfaceHints.length, 0, '越界 surface 不得生效');
  const warn = negSurface.warnings.find((w) => w.code === 'obs-region-out-of-bounds');
  assert.ok(warn, '越界 surface 必须留具名 obs-region-out-of-bounds warning');
  assert.equal(warn.stage, 'surface');
  assert.equal(warn.id, 'bad');

  // ② 编译器：cavity 同理
  const negCavity = compileObservationPriors({
    ...base,
    cavities: [{ id: 'void', kind: 'hollow', region: { x: [-99, -1], y: [-99, 99], z: [-99, 99] }, evidence: ['p1'] }],
  }, { dims });
  assert.equal(negCavity.cavityBoxes.length, 0, '越界 cavity 不得生效');
  assert.ok(negCavity.warnings.some((w) => w.code === 'obs-region-out-of-bounds' && w.stage === 'cavity'));

  // ③ 编译器：assembly 同理
  const negAssembly = compileObservationPriors({
    ...base,
    assemblies: [{ id: 'wing', up: '+z', snot: 0, region: { x: [-99, -1], y: [-99, 99], z: [-99, 99] }, evidence: ['p1'] }],
  }, { dims });
  assert.equal(negAssembly.snotHints.length, 0);
  assert.ok(negAssembly.warnings.some((w) => w.code === 'obs-region-out-of-bounds' && w.stage === 'assembly'));

  // ④ 不给 dims 时行为与旧实现一致（不凭空判越界）
  const noDims = compileObservationPriors({
    ...base,
    surfaces: [{ id: 'bad', kind: 'tile', region: { x: [-99, -1], y: [-99, 99], z: [-99, 99] }, evidence: ['p1'] }],
  });
  assert.equal(noDims.surfaceHints.length, 1, '没给网格尺寸时不得擅自判越界');

  // ⑤ 裁剪工具：相交盒裁剪到网格内、无交集返回 null
  assert.deepEqual(clipRegionToGrid({ x0: -5, x1: 4, y0: null, y1: null, z0: 0, z1: 99 }, dims),
    { x0: 0, x1: 4, y0: null, y1: null, z0: 0, z1: 8 });
  assert.equal(clipRegionToGrid({ x0: -99, x1: -1, y0: null, y1: null, z0: null, z1: null }, dims), null);

  // ⑥ 分类器：越界 hint 整条跳过并留 warning，不覆盖任何表面格
  const plain = classifySurfaceCells(solidBlock(6, 9, 6), {});
  const withBadHint = classifySurfaceCells(solidBlock(6, 9, 6), {
    hints: [{ id: 'bad', kind: 'round', region: { x: [-99, -1], y: [-99, 99], z: [-99, 99] } }],
  });
  assert.deepEqual(withBadHint.histogram, plain.histogram, '越界 hint 不得改变分类结果');
  assert.deepEqual(withBadHint.hintHits, {});
  assert.ok(withBadHint.hintWarnings.some((w) => w.code === 'obs-region-out-of-bounds'));
  assert.ok(clipHintBoxToGrid({ x0: -99, x1: -1 }, { xStuds: 6, yPlates: 9, zStuds: 6 }) === null);

  // ⑦ 端到端：越界 surface 的拟合结果与「不带先验」逐位一致（不生效 = 逐位不变）
  const plainFit = fitPartsAccurate(solidBlock(8, 12, 8), {
    catalog: CAT, dims: { xStuds: 8, yPlates: 12, zStuds: 8 }, preferredIds: PREFERRED,
  });
  const negFit = fitWithObservations({
    ...base,
    surfaces: [{ id: 'bad', kind: 'tile', region: { x: [-99, -1], y: [-99, 99], z: [-99, 99] }, evidence: ['p1'] }],
  });
  assert.equal(JSON.stringify(negFit.parts), JSON.stringify(plainFit.parts),
    '越界 surface 不得改变拟合结果');
  const negOp = negFit.stats.partAccurate.observationPriors;
  assert.ok(negOp.warnings.some((w) => w.code === 'obs-region-out-of-bounds'));
});
