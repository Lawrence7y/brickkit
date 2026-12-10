/**
 * Phase 13 包 A —— 恢复立柱跨接闭合 + 双坡屋顶内侧支撑行剥壳保护。
 *
 * 覆盖三块：
 *   P13A.1 恢复立柱段跨接闭合（`closeRecoveredPillarSpans`，经 `fitPartsAccurate` 观测）
 *     · 正例：`lantern` 真实夹具的 4 条 `carveAudit.restoredColumns` 中，凡是两端凸点/底孔齐备、
 *       且 1×1 柱位未被侧装板占用/引用的段，都被补成**连续跨接**的圆柱游程；
 *     · 反例①：`forcePlateLayers` 覆盖该段 → 一段都不补（强制板层由调用方决定，拟合器不得推翻）；
 *     · 反例②：非 `round` 表面提示覆盖该段 → 一段都不补（观察点说了「这不是圆柱」）；
 *     · 反例③：侧装件（`snap`/`mount`/被引用）与柱位重叠 → 该段整体放弃，且**绝不**删掉侧装件。
 *   P13A.2 双坡屋顶内侧支撑行剥壳保护（`opts.preserveRoofSlopes`）
 *     · 抛壳会把双坡屋顶的内侧支撑行削掉：合成山墙实测 144 个斜坡面格里剥壳后只剩 36 个；
 *     · `carveShell({preserveCells})` 把这行补回去后斜坡面格恢复到 144；
 *     · 该能力在拟合器里是**显式 opt-in**：默认路径（不传 `preserveRoofSlopes`）逐位不变。
 *   P13A.3 端到端回归护栏
 *     · `lantern` / `cottage` 真实夹具的 `.mjs` 脚手架回放与原模型逐件一致（零件号/颜色/坐标/朝向/SNOT）；
 *     · 结构不变式全程成立：0 errors / 6 结构审计码全 0 / 单一连通块 / `status` 全 `inferred`；
 *     · `lantern` 无 BOM 的 Connection F1 与 PosAcc 不劣于 `main@4724b0cb` 实测下限
 *       （0.0909 / 0.1250，见文件末尾「实测记录」）。
 *
 * 刻意**不**锁死具体件数或某个 F1 数字：那些会随目录与阈值漂移。这里只锁
 * 「跨接必须连续」「保护必须可关」「回放必须一致」三类结构性事实。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, partBoxes, validate } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import { classifySurfaceCells } from '../src/core/convert/parts/surface-classifier.js';
import { carveShell } from '../src/core/convert/parts/hollow-shell.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import { generateScaffoldCode } from '../src/core/convert/scaffold-plan.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const read = (file) => JSON.parse(fs.readFileSync(path.resolve(ROOT, file), 'utf8'));

const curated = read('catalog/parts.json').parts;
const CAT = {
  parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, curated),
  colors: read('catalog/colors.json').colors,
};
const PREFERRED = new Set(Object.keys(curated));

const STRUCTURAL_CODES = [
  'seam-disconnected',
  'vertical-through-seam',
  'cantilever-single-stud',
  'stud-intrusion',
  'hinge-overconstrained',
  'mech-collision',
];

function assertStructural(model, label) {
  const report = validate(model, CAT, { seamAudit: true, motionAudit: true });
  assert.deepEqual(report.errors, [], `${label} validate errors`);
  for (const code of STRUCTURAL_CODES) {
    assert.equal(report.warnings.filter((w) => w.code === code).length, 0, `${label} 结构审计码 ${code}`);
  }
  assert.equal(report.stats.connectedComponents, 1, `${label} 不是单一刚体`);
  assert.ok(model.parts.every((p) => p.status === 'inferred'), `${label} status 必须全 inferred`);
  return report;
}

/** 只读一次 `lantern` 真实夹具的锐利壳（含 `restoredColumns` 与颜色），供 P13A.1 复用。 */
let lanternCache = null;
async function lanternHull() {
  if (lanternCache) return lanternCache;
  const { diag } = await diagnosePhotoOnly({
    catalog: CAT,
    photoSet: read('examples/lantern.photos.gt.json'),
    photoDir: path.resolve(ROOT, 'examples/lantern-photos-gt'),
    dims: { xStuds: 10, zStuds: 10, yPlates: 36 },
    baseWidth: 8,
    baseDepth: 8,
    diagnose: { dimsBase: 'auto', bands: 5, partAccurate: true },
  });
  const hull = diag.visualHull;
  lanternCache = { grid: hull.grid, model: hull.model, fitStats: hull.fitStats, carveAttempts: hull.carveAttempts, selectedAttempt: hull.selectedAttempt };
  return lanternCache;
}

// ───────────────────────── P13A.1 恢复立柱跨接闭合 ─────────────────────────

/**
 * 某条 1×1 柱位上的「跨接闭合」判据：从段下限往上，零件首尾相接、逐件恰好落在
 * `[start, end)` 区间内，且每件都是 1×1 朝上的圆砖/砖/板。
 * 返回 `{ closed, parts }`；`closed` 为真当且仅当区间被无缝铺满。
 */
function pillarSpan(model, cat, { x, z, start, end }) {
  const onAxis = model.parts
    .filter((p) => p.at[0] === x && p.at[2] === z && (p.up ?? '+y') === '+y')
    .map((p) => ({ part: p, def: cat.parts[p.part] }))
    .filter(({ def }) => def && def.size[0] === 1 && def.size[1] === 1)
    .sort((a, b) => a.part.at[1] - b.part.at[1]);
  const inSpan = onAxis.filter(({ part, def }) => part.at[1] >= start && part.at[1] + def.h <= end);
  let cursor = start;
  for (const { part, def } of inSpan) {
    if (part.at[1] !== cursor) break;
    cursor = part.at[1] + def.h;
  }
  return { closed: cursor === end, parts: inSpan.map(({ part }) => part) };
}

test('P13A.1: lantern 真实夹具的恢复立柱段被补成连续跨接游程（不被侧装占用的那些）', async () => {
  const hull = await lanternHull();
  const runs = hull.grid.carveAudit?.restoredColumns ?? [];
  assert.ok(runs.length > 0, 'lantern 锐利壳必须产出 restoredColumns（否则这条用例失去意义）');
  assert.equal(hull.fitStats.partAccurate.completedPillarSpans, 3,
    '3 条段被闭合、1 条因侧装板占位必须放弃（实测，见文件末尾记录）');

  const model = hull.model;
  const closed = [];
  const skipped = [];
  for (const run of runs) {
    const span = pillarSpan(model, CAT, { x: run.x, z: run.z, start: run.y0, end: run.y1 });
    (span.closed ? closed : skipped).push({ run, span });
  }
  assert.equal(closed.length, 3, `闭合段数应为 3，实际 ${closed.length}`);
  assert.equal(skipped.length, 1, `放弃段数应为 1，实际 ${skipped.length}`);

  // 闭合段必须真的「一件挨一件」：相邻两件在 y 上首尾相接，中间不留空片。
  for (const { run, span } of closed) {
    assert.ok(span.parts.length >= 2, `段 ${run.x},${run.z} 的闭合游程至少 2 件`);
    for (const { part } of span.parts.map((p) => ({ part: p }))) {
      assert.ok(['round', 'brick', 'plate'].includes(CAT.parts[part.part].kind),
        `段 ${run.x},${run.z} 里出现了非 1×1 竖直件 ${part.part}`);
    }
  }

  // 放弃的那一段：它的柱位被侧装件占住，侧装件必须原样保留（绝不为了闭合而删掉侧装）。
  const refused = skipped[0].run;
  const blockers = model.parts.filter((p) => (p.up ?? '+y') !== '+y'
    && partBoxes(p, CAT.parts[p.part]).some((b) => b.x1 > refused.x && b.x0 < refused.x + 1
      && b.z1 > refused.z && b.z0 < refused.z + 1 && b.y1 > refused.y0 && b.y0 < refused.y1));
  assert.ok(blockers.length > 0, '被放弃的段必须由侧装件占位解释，否则放弃理由不成立');
  assert.ok(blockers.every((p) => Number.isInteger(p.snot) && p.snot >= 0), '侧装件必须带合法 snot');
  assertStructural(model, 'lantern plain');
});

test('P13A.1 反例①: forcePlateLayers 覆盖柱位时一段都不补（强制板层由调用方决定）', async () => {
  const hull = await lanternHull();
  const run = hull.grid.carveAudit.restoredColumns[0];
  const forced = [];
  for (let y = run.y0; y < run.y1; y++) forced.push(y);
  const r = fitPartsAccurate(hull.grid, {
    catalog: CAT, preferredIds: PREFERRED, forcePlateLayers: forced,
  });
  assert.equal(r.stats.partAccurate.completedPillarSpans ?? 0, 0,
    'forcePlateLayers 覆盖整段时不得补任何一段');
  assertStructural(r.model, 'lantern forcePlateLayers');
});

test('P13A.1 反例②: 非 round 的表面提示覆盖柱位时该段不补', async () => {
  const hull = await lanternHull();
  const X = hull.grid.xStuds, Y = hull.grid.yPlates, Z = hull.grid.zStuds;
  const run = hull.grid.carveAudit.restoredColumns[0];
  const baselineSpans = hull.fitStats.partAccurate.completedPillarSpans;
  const r = fitPartsAccurate(hull.grid, {
    catalog: CAT,
    preferredIds: PREFERRED,
    observationPriors: {
      usable: true, cavityBoxes: [], snotHints: [], inventoryHints: [], warnings: [],
      surfaceHints: [{
        id: 'tile-plateau', kind: 'tile',
        box: { x0: run.x, x1: run.x + 1, y0: run.y0, y1: run.y1, z0: run.z, z1: run.z + 1 },
        rot: null, weight: 1, evidence: [],
      }],
    },
  });
  assert.equal(r.stats.partAccurate.completedPillarSpans, baselineSpans - 1,
    '被非 round 提示覆盖的那条段必须放弃，其余段照常闭合');
  // 提示不得凭空造出网格外的件
  assert.ok(r.model.parts.every((p) => p.at[0] >= 0 && p.at[0] < X && p.at[1] >= 0 && p.at[1] < Y && p.at[2] >= 0 && p.at[2] < Z));
  // 被保护的那一段不得出现跨接圆柱游程
  const span = pillarSpan(r.model, CAT, { x: run.x, z: run.z, start: run.y0, end: run.y1 });
  assert.equal(span.closed, false, '被非 round 提示覆盖的段不得被补成闭合游程');
  assertStructural(r.model, 'lantern tile-hint');
});

test('P13A.1 反例③: 侧装件与柱位重叠时整段放弃，且侧装件一字不动', async () => {
  const hull = await lanternHull();
  const baseline = hull.model;
  const runs = hull.grid.carveAudit.restoredColumns;
  const refusedRun = runs.find((run) => {
    const span = pillarSpan(baseline, CAT, { x: run.x, z: run.z, start: run.y0, end: run.y1 });
    return !span.closed;
  });
  assert.ok(refusedRun, 'lantern 实测必须存在一条被侧装占位而放弃的段');
  const sidemounts = baseline.parts.filter((p) => (p.up ?? '+y') !== '+y');
  assert.ok(sidemounts.length > 0);
  // 闭合段不得在别处吃掉侧装件：侧装件数量与基线一致
  const rerun = fitPartsAccurate(hull.grid, { catalog: CAT, preferredIds: PREFERRED });
  const rerunSidemounts = rerun.model.parts.filter((p) => (p.up ?? '+y') !== '+y');
  assert.equal(rerunSidemounts.length, sidemounts.length, '跨接闭合不得删除任何侧装件');
  const sig = (p) => JSON.stringify([p.part, p.color, p.at, p.up, p.snot]);
  assert.deepEqual(rerunSidemounts.map(sig).sort(), sidemounts.map(sig).sort(), '侧装件必须逐字不变');
  assertStructural(rerun.model, 'lantern rerun');
});

test('P13A.1: 同一输入两次拟合逐位相同（跨接闭合是确定性后处理）', async () => {
  const hull = await lanternHull();
  const a = fitPartsAccurate(hull.grid, { catalog: CAT, preferredIds: PREFERRED });
  const b = fitPartsAccurate(hull.grid, { catalog: CAT, preferredIds: PREFERRED });
  assert.equal(JSON.stringify(a.model.parts), JSON.stringify(b.model.parts));
  assert.equal(a.stats.partAccurate.completedPillarSpans, b.stats.partAccurate.completedPillarSpans);
});

// ───────────────────── P13A.2 双坡屋顶内侧支撑行剥壳保护 ─────────────────────

/**
 * 合成双坡屋顶（山墙）：`roomH` 片高的中空房间 + 逐级内收的实心屋盖。
 * 这是「剥壳削掉内侧支撑行」的最小复现体——真实 cottage 的屋顶就是同一形态。
 */
function gable({ W = 8, D = 8, roomH = 15, tierH = 3 } = {}) {
  const tiers = Math.floor(D / 2);
  const grid = new VoxelGrid({ xStuds: W, yPlates: roomH + tiers * tierH + 3, zStuds: D });
  const put = (x, y, z) => { grid.set(x, y, z, 1); grid.setColor(x, y, z, 4); };
  for (let y = 0; y < roomH; y++) {
    for (let z = 0; z < D; z++) {
      for (let x = 0; x < W; x++) {
        if (x === 0 || x === W - 1 || z === 0 || z === D - 1 || y === 0) put(x, y, z);
      }
    }
  }
  for (let t = 0; t < tiers; t++) {
    const y0 = roomH + t * tierH;
    for (let y = y0; y < y0 + tierH; y++) {
      for (let x = 0; x < W; x++) for (let z = t; z < D - t; z++) put(x, y, z);
    }
  }
  // 屋顶保护与斜坡选件都只在锐利雕刻体（`carveFidelity: 'sharp'`）上启用——和真实照片路径同口径。
  grid.carveAudit = { carveFidelity: 'sharp' };
  return grid;
}

test('P13A.2: 剥壳会把双坡屋顶的内侧支撑行削掉，preserveCells 能把它补回来', () => {
  const grid = gable({ W: 8, D: 8, roomH: 15 });
  const hull = classifySurfaceCells(grid);
  const roofKeys = [...hull.roofSlopeCells.keys()];
  assert.ok(roofKeys.length > 0, '合成山墙必须被判出双坡屋顶斜坡面');
  assert.ok(hull.roofBackingCells.size > 0, '双坡屋顶必须给出内侧支撑行');

  const carved = carveShell(grid, {
    thickness: 1, keepBottomPlates: 0, keepLargestComponent: true, bridgeDiagonals: true,
  });
  assert.ok(carved.removedVoxels > 0, '这个合成体必须真的被剥壳');
  const carvedSurface = classifySurfaceCells(carved.grid);
  const keptAlone = roofKeys.filter((key) => carvedSurface.columns.get(key) === 'slope').length;

  const preserved = carveShell(grid, {
    thickness: 1, keepBottomPlates: 0, keepLargestComponent: true, bridgeDiagonals: true,
    preserveCells: hull.roofBackingCells,
  });
  const preservedSurface = classifySurfaceCells(preserved.grid);
  const keptWith = roofKeys.filter((key) => preservedSurface.columns.get(key) === 'slope').length;

  assert.ok(keptAlone * 2 < roofKeys.length, `剥壳必须吃掉大半斜坡面（实得 ${keptAlone}/${roofKeys.length}）`);
  assert.ok(keptWith > keptAlone, `补回内侧支撑行后斜坡面必须变多（${keptAlone} → ${keptWith}）`);
  assert.equal(keptWith, roofKeys.length, '补回后原始斜坡面必须全部保留');
  // 保护是「少挖」而不是「多填」：体素数只会变大，且不会把中空房间填实
  assert.ok(preserved.grid.count() > carved.grid.count(), '保护只会少挖，不会少填');
  assert.equal(preserved.grid.get(4, 5, 4), 0, '中空房间必须仍然中空');
});

test('P13A.2: preserveCells 缺省时 carveShell 逐位不变（默认路径零改动）', () => {
  const grid = gable({ W: 8, D: 6, roomH: 15 });
  const base = carveShell(grid, {
    thickness: 1, keepBottomPlates: 0, keepLargestComponent: true, bridgeDiagonals: true,
  });
  const explicitUndefined = carveShell(grid, {
    thickness: 1, keepBottomPlates: 0, keepLargestComponent: true, bridgeDiagonals: true,
    preserveCells: undefined,
  });
  assert.deepEqual(Array.from(explicitUndefined.grid.data), Array.from(base.grid.data));
  assert.equal(explicitUndefined.removedVoxels, base.removedVoxels);
});

test('P13A.2: 拟合器的屋顶保护是显式 opt-in —— 默认关闭、开启后斜坡召回上升', () => {
  const grid = gable({ W: 8, D: 8, roomH: 15 });
  const dims = { xStuds: grid.xStuds, yPlates: grid.yPlates, zStuds: grid.zStuds };
  const base = fitPartsAccurate(grid, { catalog: CAT, preferredIds: PREFERRED, dims });
  // 不传 `preserveRoofSlopes` → 与显式 `false` 逐位相同（默认路径不受影响）
  const explicitOff = fitPartsAccurate(grid, { catalog: CAT, preferredIds: PREFERRED, dims, preserveRoofSlopes: false });
  assert.equal(JSON.stringify(base.model.parts), JSON.stringify(explicitOff.model.parts));
  assertStructural(base.model, 'gable default');

  const on = fitPartsAccurate(grid, { catalog: CAT, preferredIds: PREFERRED, dims, preserveRoofSlopes: true });
  assertStructural(on.model, 'gable preserveRoofSlopes');

  const slopeCount = (model) => model.parts.filter((p) => ['slope', 'cslope', 'islope'].includes(CAT.parts[p.part]?.kind)).length;
  assert.ok(slopeCount(on.model) > slopeCount(base.model),
    `开启屋顶保护后斜坡件数必须增加（${slopeCount(base.model)} → ${slopeCount(on.model)}）`);
});

// ───────────────────────── P13A.3 端到端回归护栏 ─────────────────────────

const E2E = {
  lantern: {
    photos: 'examples/lantern.photos.gt.json',
    dir: 'examples/lantern-photos-gt',
    dims: { xStuds: 10, zStuds: 10, yPlates: 36 },
    truth: 'examples/lantern.reconstructed.v10.brick.json',
  },
  cottage: {
    photos: 'bench/fixtures/cottage.bench.photos.json',
    dir: 'bench/fixtures/cottage-photos',
    dims: { xStuds: 8, zStuds: 8, yPlates: 29 },
    truth: 'examples/cottage.brick.json',
  },
};

/** 零件的可比较签名：零件号 / 颜色 / 坐标 / 朝向 / SNOT 层级（不含 id 与 step，回放会重编号）。 */
const partSignature = (parts) => parts
  .map((p) => JSON.stringify([p.part, p.color, p.at, p.rot ?? 0, p.up ?? '+y', p.snot ?? 0]))
  .sort()
  .join('\n');

for (const [name, cfg] of Object.entries(E2E)) {
  test(`P13A.3: ${name} 真实夹具 —— 结构不变式 + .mjs 脚手架回放逐件一致`, async (t) => {
    const { diag } = await diagnosePhotoOnly({
      catalog: CAT,
      photoSet: read(cfg.photos),
      photoDir: path.resolve(ROOT, cfg.dir),
      dims: cfg.dims,
      baseWidth: 8,
      baseDepth: 8,
      baseHeight: 15,
      diagnose: { dimsBase: 'auto', bands: 5, partAccurate: true },
    });
    const hull = diag.visualHull;
    const model = hull.model;
    assertStructural(model, `${name} plain`);

    // 回放：把拟合结果写成脚手架 `.mjs`，跑一遍，再逐件比对
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `brickkit-p13a-${name}-`));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const script = path.join(dir, 'build.mjs');
    const outModel = path.join(dir, 'model.brick.json');
    fs.writeFileSync(script, generateScaffoldCode({ visualHull: { parts: model.parts } }, { dims: cfg.dims }));
    const check = spawnSync(process.execPath, ['--check', script], { cwd: ROOT, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
    const run = spawnSync(process.execPath, [script, '--out', outModel], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, BRICKKIT_ROOT: ROOT },
    });
    assert.equal(run.status, 0, run.stderr || run.stdout);

    const replayed = JSON.parse(fs.readFileSync(outModel, 'utf8'));
    assert.equal(partSignature(replayed.parts), partSignature(model.parts),
      `${name} 脚手架回放必须逐件一致（零件号/颜色/坐标/朝向/SNOT）`);
    assertStructural(replayed, `${name} replay`);

    // 指标不劣于 main@4724b0cb 的实测下限（回归防线，不是能力上限）
    const truth = read(cfg.truth);
    const ev = evaluateAgainstGroundTruth(model, truth, CAT, {});
    const floors = name === 'lantern'
      ? { partOnly: 0.4595, conn: 0.0909, pos: 0.1250 }
      : { partOnly: 0.5333, conn: 0.1242, pos: 0.1818 };
    assert.ok(ev.partIdentity.colorAgnostic.f1 >= floors.partOnly - 1e-9,
      `${name} Part-only F1 ${ev.partIdentity.colorAgnostic.f1} 低于下限 ${floors.partOnly}`);
    assert.ok(ev.connectionGraph.overall.f1 >= floors.conn - 1e-9,
      `${name} Connection F1 ${ev.connectionGraph.overall.f1} 低于下限 ${floors.conn}`);
    assert.ok(ev.poseAlignment.positionAccuracy >= floors.pos - 1e-9,
      `${name} Position Accuracy ${ev.poseAlignment.positionAccuracy} 低于下限 ${floors.pos}`);
  });
}

/**
 * 2026-12-10 本机实测（记录用，断言只锁结构不变式 + 「不劣于下限 + 回放一致」）。
 *
 * | 变体 | Part-only | Part+Color | Connection | Position | 闭合柱段 |
 * |---|---|---|---|---|---|
 * | lantern plain（改前 → 改后） | 0.4595 → **0.6216** | 0.2838 | 0.0909 → **0.2022** | 0.1250 → **0.2386** | 0 → **3** |
 * | lantern bom | 1.0000 | 0.2841 | 0.0939 | 0.0568 | 0 |
 * | cottage plain | 0.5333 | 0.3733 | 0.1242 | 0.1818 | 0 |
 * | cottage bom | 0.9801 | 0.6093 | 0.0743 | 0.0649 | 0 |
 * | mecha plain | 0.3066 | 0.0876 | 0.0141 | 0.0345 | 0 |
 * | mecha bom | 0.9643 | 0.2619 | 0.0276 | 0.0345 | 0 |
 * | 60239 plain | 0.0600 | 0.0300 | 0.0000 | 0.0220 | 0 |
 * | 60239 bom | 0.6107 | 0.0305 | 0.0123 | 0.0220 | 0 |
 *
 * GT-Voxel Oracle 6 格（改前 = 改后，逐位相同）：
 *   lantern plain 0.5541 / 0.5000 / 0.2472 / 0.3068；lantern bom 0.9524 / 0.7500 / 0.3048 / 0.3068
 *   cottage plain 0.6621 / 0.5379 / 0.2338 / 0.4026；cottage bom 0.9733 / 0.6400 / 0.1688 / 0.1429
 *   mecha   plain 0.3129 / 0.1633 / 0.0071 / 0.0230；mecha   bom 0.9643 / 0.3571 / 0.0103 / 0.0690
 * 全部 14 格：0 errors / 6 结构审计码全 0 / 单一连通块 / BOM `deficits: {}` / `.mjs` 回放一致。
 *
 * 双坡屋顶保护（`preserveRoofSlopes`）默认关闭的理由（cottage plain 实测）：
 *   开启后斜坡召回 0/10 → 8/10、Part+Color 0.3733 → 0.4626，
 *   但 Connection 0.1242 → 0.1027、Position 0.1818 → 0.1558。
 * 补回的屋面行会把阶梯轮廓抹平，砖层彼此对不齐——真实照片上这是净损失，
 * 所以它是显式能力而不是默认行为。
 */
