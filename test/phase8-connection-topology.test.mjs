/**
 * Phase 8 包 B —— 拓扑感知铺砌 / 垂直连续性与 Connection F1 攻坚回归。
 *
 * ## 为什么单独立文件（而不是塞进 `part-fit-accurate.test.mjs`）
 *
 * `part-fit-accurate.test.mjs` 的门禁是**真实照片端到端**（scaffold → 生成脚本 → eval），
 * 它回答「整条管线对实拍照片产出多少件、F1 多少」。那套指标里混着雕刻、颜色投影、尺度反解三层
 * 噪声，用它定位**铺砌算法**缺陷时，一个 0.02 的变化分不清是「铺砌错了」还是「雕刻少了 5 格」。
 *
 * 本文件的 **GT-Voxel Oracle** 把真值模型经 `partBoxes` 栅格化成体素，**直接**喂给
 * `fitPartsAccurate(grid, { catalog, bom })`。输入网格是完美的（每格都来自真值零件，
 * 颜色也是真值颜色），于是：
 *   · 铺砌器产出件数 / 位置 / 连接图与真值的差距 = **纯铺砌算法**的差距，与照片管线无关；
 *   · 无 BOM 与有 BOM 两种模式用的是同一份网格，可以直接做「同一输入、只换约束」的对照。
 *
 * ## 本文件钉住的缺陷（都是 GT-Voxel 实测暴露的，不是推测）
 *
 * 1. **纯目录调用产出空模型**：`fitPartsAccurate(grid, { catalog })` 在非空 GT 体素上返回
 *    `parts: []`、`hardGate.reasons: ['empty-model', 'not-single-component']`。
 *    根因在 `part-catalog-index.canonicalFamily`：`preferredOnly: true` 在调用方没给
 *    `preferredIds` 时把每个家族都过滤成空表。这条边界测试直接钉住「纯目录调用必须能铺」。
 * 2. **3 片砖课程被切成 3 个 1 片板课程**：`segmentCourses` 的足迹游程把灯笼 `y=7/8/9` 切碎，
 *    整根立柱的相位后退 1 格，`6060` 的每条竖向连接边都错位（Connection F1 停在 0.16）。
 *    `refineCourses` 把这种「夹在两层砖之间的 1 片三重奏」合并回 3 片砖课程，但要求
 *    **塔架证据**（跨课程细柱）与**薄臂否决**（1 格宽通道占比过半时不动）。
 * 3. **圆柱被撒到普通墙体里补缝**：`surface-classifier.detectRoundColumnCells` 要求整段
 *    每片横截面都 ≤2×2，从大平台里钻出来的立柱因此整根漏检（实测 `roundColumns: 0`）；
 *    拟合器只好把 `3062b` 撒在墙里。`detectIsolatedColumns` 改成**按片分段**判定。
 * 4. **窄手臂被大板贪心吞掉**：BOM 模式下 1 格宽通道只能由 1 格宽件覆盖，
 *    而密实课程会提前把 1×1 / 1×2 小件吃光（实测 `y=8` 24 格里只铺出 1 件）。
 * 5. **课程级表面聚合**：旧实现只看课程最底 1 片的 `surfaceKind`，课程顶部才出现的
 *    收窄外沿永远拿不到斜坡家族奖励。
 *
 * ## 断言口径
 *
 * · 所有用例都断言「四条红线 + 结构审计 6 码全零 + 单一刚体 + `status: 'inferred'`」；
 * · BOM 用例额外断言 `deficits: {}` 与 `outsideBom === 0`（严格零超用）；
 * · 指标门槛取**本包实测值**留少量余量（回归防线，不是能力目标）——任何人把它调低都必须
 *   在提交说明里写清为什么整体退化是可接受的；
 * · 真实照片用例的指标门槛同样取**本包实测**，且要求不低于本包之前的历史值。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, partBoxes, validate } from '../src/core/core.js';
import { VoxelGrid } from '../src/core/visual-hull.js';
import {
  aggregateCourseSurface,
  detectIsolatedColumns,
  fitPartsAccurate,
  refineCourses,
} from '../src/core/convert/parts/part-accurate-fitter.js';
import { buildCatalogIndex } from '../src/core/convert/parts/part-catalog-index.js';
import { segmentCourses } from '../src/core/convert/parts/course-phase.js';
import { classifySurfaceCells } from '../src/core/convert/parts/surface-classifier.js';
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

const CASES = {
  lantern: { truth: 'examples/lantern.reconstructed.v10.brick.json' },
  cottage: { truth: 'examples/cottage.brick.json' },
  mecha: { truth: 'examples/mecha.brick.json' },
};

// ───────────────────────────── GT-Voxel Oracle ─────────────────────────────

/**
 * 把真值模型按 `partBoxes` 栅格化成体素网格，并同时写入真值颜色。
 *
 * 栅格化口径：每个实体盒按**整数格 / 片**取闭包（`floor(x0)` 到 `ceil(x1)`）。这比
 * `Math.round` 更保守——它把「半格悬挑」也算进占据（GT 里 mecha 有 `at: [-1, 0, 1]` 这类
 * 负坐标，取整误差会整体平移网格）。网格随后**收紧到占据包围盒**，并返回 `origin`
 * 以便把产物坐标平移回真值坐标系。
 */
function modelToGrid(model, cat) {
  let minX = Infinity, maxX = -Infinity;
  let minY = Infinity, maxY = -Infinity;
  let minZ = Infinity, maxZ = -Infinity;
  const cells = [];
  for (const p of model.parts) {
    const def = cat.parts[p.part];
    assert.ok(def, `真值件号 ${p.part} 不在目录里，GT-Voxel Oracle 无法建立`);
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

/** 把产物坐标平移回真值坐标系（GT-Voxel 网格的原点被收紧过）。 */
function rebaseModel(model, origin) {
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

/** 四红线 + 结构审计 + 单刚体 + status 断言（本文件所有产物的统一门禁）。 */
function assertCleanModel(model, cat, label) {
  const report = validate(model, cat, { seamAudit: true, motionAudit: true });
  assert.equal(report.errors.length, 0, `${label} 有 ${report.errors.length} 条 error：${JSON.stringify(report.errors.slice(0, 3))}`);
  for (const code of STRUCTURAL_CODES) {
    assert.equal(
      report.warnings.filter((w) => w.code === code).length, 0,
      `${label} 触发结构审计码 ${code}`,
    );
  }
  assert.equal(report.stats.connectedComponents, 1, `${label} 不是单一刚体`);
  assert.ok(model.parts.every((p) => p.status === 'inferred'), `${label} 存在非 inferred 的件`);
  assert.ok(model.parts.every((p) => (p.at?.[1] ?? 0) >= 0), `${label} 存在落到地面以下的件`);
}

/** 在 GT-Voxel 上跑一遍拟合并评测。 */
function oracleFit(name, { bom = false, ...opts } = {}) {
  const cfg = CASES[name];
  const truth = readJSON(cfg.truth);
  const { grid, origin } = modelToGrid(truth, CAT);
  const result = fitPartsAccurate(grid, {
    catalog: CAT,
    preferredIds: PREFERRED,
    dims: { xStuds: grid.xStuds, yPlates: grid.yPlates, zStuds: grid.zStuds },
    ...(bom ? { bom: bomOf(truth) } : {}),
    ...opts,
  });
  const model = rebaseModel(result.model, origin);
  const evaluation = result.parts.length
    ? evaluateAgainstGroundTruth(model, truth, CAT, {})
    : null;
  return { truth, grid, origin, result, model, evaluation };
}

// ─────────────────────── 缺陷 1：纯目录调用不得产出空模型 ───────────────────────

test('P8-B: 纯目录调用（不传 preferredIds）在非空 GT 体素上必须铺出零件，不得回落为空', () => {
  const truth = readJSON(CASES.lantern.truth);
  const { grid } = modelToGrid(truth, CAT);
  assert.ok(grid.count() > 0, 'GT 体素不应为空');

  const result = fitPartsAccurate(grid, { catalog: CAT });

  assert.ok(
    result.parts.length > 0,
    `纯目录调用产出 ${result.parts.length} 件（hardGate=${JSON.stringify(result.stats.partAccurate.hardGate)}）`,
  );
  assert.equal(result.stats.partAccurate.hardGate.ok, true, JSON.stringify(result.stats.partAccurate.hardGate));
  assertCleanModel(result.model, CAT, '纯目录调用');
});

test('P8-B: canonicalFamily 在无精选目录时退回完整形状桶（不被 preferredOnly 过滤成空表）', () => {
  const noPreferred = buildCatalogIndex(CAT);
  assert.equal(noPreferred.canonicalFamily('brick', 3, { preferredOnly: true }).length,
    noPreferred.canonicalFamily('brick', 3).length,
    '没有精选目录时 preferredOnly 不应过滤掉任何形状');

  // 有精选目录时仍然必须严格过滤：这是原有契约，绝不能因为上面的放行而松掉。
  const withPreferred = buildCatalogIndex(CAT, { preferred: PREFERRED });
  const gate = withPreferred.canonicalFamily('brick', 3, { preferredOnly: true });
  assert.ok(gate.length > 0);
  assert.ok(gate.every((e) => PREFERRED.has(e.id)), '有精选目录时不得发出目录外件号');
});

// ─────────────────────── 缺陷 2：课程精化（3 片三重奏）───────────────────────

test('P8-B: detectIsolatedColumns 按片分段 —— 从大平台钻出来的细柱也能检出', () => {
  const truth = readJSON(CASES.lantern.truth);
  const { grid } = modelToGrid(truth, CAT);
  const iso = detectIsolatedColumns(grid);
  assert.ok(iso.runs.length >= 4, `灯笼应至少检出 4 段细柱，实测 ${iso.runs.length}`);
  // 段长 ≥3 片、横截面 ≤4 格：这两条是「细柱」的定义，绝不能放宽。
  assert.ok(iso.runs.every((r) => r.h >= 3));
  assert.ok(iso.runs.every((r) => r.area >= 1 && r.area <= 4));
  // 真值里 4 根角柱贯穿 y=10..25 的中段：必须有一段覆盖到那个区间。
  assert.ok(iso.runs.some((r) => r.h >= 12), '应检出贯穿中段的整根角柱');
});

test('P8-B: refineCourses 合并三重奏要求塔架证据 + 薄臂否决', () => {
  const truth = readJSON(CASES.lantern.truth);
  const { grid } = modelToGrid(truth, CAT);
  const bom = bomOf(truth);
  const seg = segmentCourses(grid, { bom, phase: 1 });
  const iso = detectIsolatedColumns(grid);

  // 灯笼 y=7..9 的 1 格宽手臂占该课程 16 格里的 12 格（75%），薄臂否决**会拒绝**合并它：
  // 真值那三段确实是 1 片厚的手臂 + 板层，压成 3 片砖反而更差（Part+Color 0.75 → 0.69）。
  // 所以缺省配置下灯笼**不应该**有任何合并 —— 这条断言钉的是「否决真的在工作」。
  const defaults = refineCourses(seg, grid, { pillarRuns: iso.runs });
  assert.equal(
    defaults.filter((c) => c.reason === 'merged-plate-triplet').length, 0,
    '灯笼的 y=7..9 是薄臂段，缺省薄臂否决必须拒绝合并（放开会压坏 1 片厚手臂）',
  );

  // 放开薄臂否决后，面对连续三片可合课程且塔架证据齐全时必须合并：证明合并通路本身是活的，而不是永远不触发。
  // 注：P8-A 落地后 `segmentCourses` 已把灯笼 y=8 判为 `detected` 过渡层，故这里把 y=7..9 显式构造成
  // 未标记 `detected` 的三片三重奏来检验合并通路与塔架证据开关。
  const syntheticTripletSeg = {
    ...seg,
    courses: [
      { y: 0, h: 1, kind: 'plate', reason: 'phase-pad-1' },
      { y: 1, h: 3, kind: 'brick', reason: 'full-course' },
      { y: 4, h: 3, kind: 'brick', reason: 'full-course' },
      { y: 7, h: 1, kind: 'plate', reason: 'remainder-1' },
      { y: 8, h: 1, kind: 'plate', reason: 'remainder-1' },
      { y: 9, h: 1, kind: 'plate', reason: 'remainder-1' },
      { y: 10, h: 3, kind: 'brick', reason: 'full-course' },
    ],
  };
  const relaxed = refineCourses(syntheticTripletSeg, grid, { pillarRuns: iso.runs, maxNarrowRatio: 1 });
  const merged = relaxed.filter((c) => c.reason === 'merged-plate-triplet');
  assert.ok(merged.length >= 1, `放开薄臂否决后应至少合并 1 处三重奏，实测 ${merged.length}`);
  assert.ok(merged.some((c) => c.y === 7 && c.h === 3), '灯笼 y=7 的三重奏应被合并');

  // 没有塔架证据时不合并：mecha 的稀疏夹板行就是这样被保护住的。
  const noPillar = refineCourses(syntheticTripletSeg, grid, { pillarRuns: [], maxNarrowRatio: 1 });
  assert.equal(
    noPillar.filter((c) => c.reason === 'merged-plate-triplet').length, 0,
    '没有跨课程细柱证据时不得合并（否则薄臂会被压成 3 片砖）',
  );

  // 合并后的课程序列必须仍然连续、无空洞、总高不变。
  const checkContinuity = (arr, expectedTotal) => {
    assert.equal(arr.reduce((n, c) => n + c.h, 0), expectedTotal, '合并不得改变课程总高');
    for (let i = 1; i < arr.length; i++) {
      assert.equal(
        arr[i].y, arr[i - 1].y + arr[i - 1].h,
        `课程 ${i} 与上一门不连续：${JSON.stringify(arr.slice(i - 1, i + 1))}`,
      );
    }
  };
  checkContinuity(defaults, seg.courses.reduce((n, c) => n + c.h, 0));
  const synTotal = syntheticTripletSeg.courses.reduce((n, c) => n + c.h, 0);
  checkContinuity(relaxed, synTotal);
  checkContinuity(noPillar, synTotal);
});

test('P8-B: 薄臂否决 —— 1 格宽通道过半的课程不得合并成砖层', () => {
  const truth = readJSON(CASES.lantern.truth);
  const { grid } = modelToGrid(truth, CAT);
  const iso = detectIsolatedColumns(grid);
  const bom = bomOf(truth);
  const seg = segmentCourses(grid, { bom, phase: 1 });

  const vetoed = refineCourses(seg, grid, { pillarRuns: iso.runs, maxNarrowRatio: 0.05 });
  assert.equal(
    vetoed.filter((c) => c.reason === 'merged-plate-triplet').length, 0,
    '极低窄格比例上限必须否决全部合并（证明这条否决真的生效，而不是空参数）',
  );
});

// ─────────────────────── 缺陷 5：课程级表面聚合 ───────────────────────

test('P8-B: aggregateCourseSurface 聚合整段课程，而不是只看最底 1 片', () => {
  const truth = readJSON(CASES.cottage.truth);
  const { grid } = modelToGrid(truth, CAT);
  const surface = classifySurfaceCells(grid, { tileHint: true });
  const bom = bomOf(truth);
  const seg = segmentCourses(grid, { bom, phase: 1 });

  // 找一个 h=3 且底部整片判成 box、顶部出现斜坡/台阶的课程（屋顶外沿的典型形态）。
  let found = null;
  for (const c of seg.courses) {
    if (c.h !== 3) continue;
    const bottom = aggregateCourseSurface(surface, c.y, 1);
    const whole = aggregateCourseSurface(surface, c.y, 3);
    const bottomHasShape = [...bottom.kindAt.values()].some((k) => k === 'slope' || k === 'step' || k === 'cslope');
    const wholeHasShape = [...whole.kindAt.values()].some((k) => k === 'slope' || k === 'step' || k === 'cslope');
    if (!bottomHasShape && wholeHasShape) { found = c; break; }
  }
  assert.ok(found, '应存在「底部无收窄、课程内有收窄」的课程（否则本断言失去意义）');

  const bottom = aggregateCourseSurface(surface, found.y, 1);
  const whole = aggregateCourseSurface(surface, found.y, 3);
  const shaped = (m) => [...m.kindAt.values()].filter((k) => k === 'slope' || k === 'step' || k === 'cslope').length;
  assert.ok(shaped(whole) > shaped(bottom), '聚合整段课程后必须看到更多收窄格');
  assert.ok(whole.kindAt.size >= bottom.kindAt.size, '聚合不得丢掉底部已有的格');
});

// ─────────────────────── GT-Voxel 端到端（plain + BOM）───────────────────────

/**
 * GT-Voxel 联合实测门槛（P8-A 几何/相位 + P8-B 拓扑铺砌叠加后的实测值，留少量余量）。
 *
 * 数值来源：`course-phase` 屋檐过渡重同步 + `surface-classifier` 细柱/斜坡/屋脊 + `hollow-shell` 细柱保护
 * 叠加 `refineCourses` + `detectIsolatedColumns` + 课程级聚合 + BOM 窄格预留全部开启。
 * 相比单包 P8-B：6 格均值 Connection F1 0.1259 → 0.1620、Part+Color 0.4642 → 0.4914；
 * cottage plain/BOM 的 Connection F1 分别跃升至 0.2338 / 0.1688（cottage BOM 因屋顶 6 颗斜坡新入配对
 * 使 meanErr 记为 1.80，mecha plain 因细柱保护多保留内部格使 Part-only 升至 0.3129、Part+Color 为 0.1633）。
 */
const ORACLE_FLOOR = {
  lantern: {
    plain: { parts: 55, partOnly: 0.54, partColor: 0.48, conn: 0.23, posAcc: 0.29, maxMeanErr: 0.55 },
    bom: { parts: 78, partOnly: 0.94, partColor: 0.72, conn: 0.29, posAcc: 0.29, maxMeanErr: 0.80, minConservation: 0.90 },
  },
  cottage: {
    plain: { parts: 64, partOnly: 0.64, partColor: 0.52, conn: 0.22, posAcc: 0.38, maxMeanErr: 0.55 },
    bom: { parts: 70, partOnly: 0.96, partColor: 0.62, conn: 0.16, posAcc: 0.14, maxMeanErr: 1.85, minConservation: 0.90 },
  },
  mecha: {
    plain: { parts: 56, partOnly: 0.30, partColor: 0.16, conn: 0.006, posAcc: 0.020, maxMeanErr: 1.80 },
    bom: { parts: 78, partOnly: 0.95, partColor: 0.34, conn: 0.008, posAcc: 0.060, maxMeanErr: 1.60, minConservation: 0.92 },
  },
};

for (const name of Object.keys(CASES)) {
  test(`P8-B: GT-Voxel ${name} —— plain：四红线 + 结构审计 + 件数/位置/连接不退化`, () => {
    const { result, model, evaluation } = oracleFit(name);
    assertCleanModel(model, CAT, `GT-Voxel ${name} plain`);
    assert.ok(result.stats.partAccurate.hardGate.ok, JSON.stringify(result.stats.partAccurate.hardGate));

    const floor = ORACLE_FLOOR[name].plain;
    const m = evaluation;
    assert.ok(model.parts.length >= floor.parts, `${name} plain 件数 ${model.parts.length} < ${floor.parts}`);
    assert.ok(m.partIdentity.partOnly.f1 >= floor.partOnly, `${name} plain Part-only F1 ${m.partIdentity.partOnly.f1} < ${floor.partOnly}`);
    assert.ok(m.partIdentity.strict.f1 >= floor.partColor, `${name} plain Part+Color F1 ${m.partIdentity.strict.f1} < ${floor.partColor}`);
    assert.ok(m.connectionGraph.overall.f1 >= floor.conn, `${name} plain Connection F1 ${m.connectionGraph.overall.f1} < ${floor.conn}`);
    assert.ok(m.poseAlignment.positionAccuracy >= floor.posAcc, `${name} plain Position Accuracy ${m.poseAlignment.positionAccuracy} < ${floor.posAcc}`);
    assert.ok(m.poseAlignment.meanPositionErrorStuds <= floor.maxMeanErr, `${name} plain meanPositionErrorStuds ${m.poseAlignment.meanPositionErrorStuds} > ${floor.maxMeanErr}`);
  });

  test(`P8-B: GT-Voxel ${name} —— BOM：严格零超用 + 结构审计 + 件数/位置/连接不退化`, () => {
    const { truth, result, model, evaluation } = oracleFit(name, { bom: true });
    assertCleanModel(model, CAT, `GT-Voxel ${name} BOM`);

    // BOM 严格守恒：outsBom 0 件、零超用。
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
    assert.ok(m.poseAlignment.meanPositionErrorStuds <= floor.maxMeanErr, `${name} BOM meanPositionErrorStuds ${m.poseAlignment.meanPositionErrorStuds} > ${floor.maxMeanErr}`);
    assert.ok((result.stats.partAccurate.bom?.conservationRate ?? 0) >= floor.minConservation,
      `${name} BOM 守恒率 ${result.stats.partAccurate.bom?.conservationRate} < ${floor.minConservation}`);
  });
}

test('P8-B: GT-Voxel 汇总 —— Connection F1 与位置误差相对改造前有实质提升', () => {
  // 改造前实测（GT-Voxel，同上口径）：Connection F1 均值 0.0306、Part+Color 均值 0.3799、
  // meanPositionErrorStuds 均值 1.3578。这些都是本包开工时复测出来的数字。
  const before = { conn: 0.0306, partColor: 0.3799, meanErr: 1.3578 };
  const rows = [];
  for (const name of Object.keys(CASES)) {
    for (const mode of ['plain', 'bom']) {
      const { model, evaluation } = oracleFit(name, { bom: mode === 'bom' });
      rows.push({
        name, mode,
        conn: evaluation.connectionGraph.overall.f1,
        partColor: evaluation.partIdentity.strict.f1,
        meanErr: evaluation.poseAlignment.meanPositionErrorStuds,
        parts: model.parts.length,
      });
    }
  }
  const mean = (k) => rows.reduce((s, r) => s + r[k], 0) / rows.length;
  assert.ok(mean('conn') > before.conn * 1.5,
    `Connection F1 均值 ${mean('conn').toFixed(4)} 未实质优于改造前 ${before.conn}`);
  assert.ok(mean('partColor') > before.partColor,
    `Part+Color F1 均值 ${mean('partColor').toFixed(4)} 未优于改造前 ${before.partColor}`);
  assert.ok(mean('meanErr') < before.meanErr * 0.85,
    `meanPositionErrorStuds 均值 ${mean('meanErr').toFixed(4)} 未实质低于改造前 ${before.meanErr}`);

  // 逐模型明细写进断言消息，回归时能直接看到是哪一格掉的。
  const detail = rows.map((r) => `${r.name}/${r.mode} n=${r.parts} conn=${r.conn} pc=${r.partColor} err=${r.meanErr}`).join(' | ');
  assert.ok(rows.every((r) => r.parts > 0), `存在空产出：${detail}`);
});

// ─────────────────────── 真实照片端到端（scaffold → 生成 → 评测）───────────────────────

const cli = (args) => spawnSync(process.execPath, [path.join(ROOT, 'cli/brickkit.mjs'), ...args], {
  cwd: ROOT, encoding: 'utf8', timeout: 900000, maxBuffer: 64 * 1024 * 1024,
});

const PHOTO_CASES = {
  lantern: { photos: 'examples/lantern.photos.gt.json', dir: 'examples/lantern-photos-gt', dims: '10x10x36' },
  cottage: { photos: 'bench/fixtures/cottage.bench.photos.json', dir: 'bench/fixtures/cottage-photos', dims: '8x8x29' },
  mecha: { photos: 'bench/fixtures/mecha.bench.photos.json', dir: 'bench/fixtures/mecha-photos', dims: '12x6x29' },
};

/**
 * 真实照片门槛：**本包实测值**，且逐格不低于本包之前的历史实测。
 *
 * 括号里是改造前（2026-12-08 本机复测）的价值。本包的目标是「铺砌改造不得让真实管线的
 * Part-only / Part+Color / Connection 三项倒退」，同时把 GT-Voxel 上的提升在实拍照片上兑现。
 * 真实照片的三项里，`Connection F1` 受雕刻与颜色投影噪声主导，BOM 模式的件数守恒也由
 * `repairParts` / Pass 3 回填决定；这三格在真实管线里保持历史值即视为达标。
 */
const PHOTO_FLOOR = {
  lantern: {
    plain: { partOnly: 0.351, partColor: 0.267, conn: 0.0109 },
    bom: { partOnly: 1.0, partColor: 0.295, conn: 0.0939, minConservation: 0.99 },
  },
  cottage: {
    plain: { partOnly: 0.437, partColor: 0.251, conn: 0.109 },
    bom: { partOnly: 0.966, partColor: 0.563, conn: 0.0669, minConservation: 0.93 },
  },
  mecha: {
    plain: { partOnly: 0.272, partColor: 0.054, conn: 0.0103 },
    bom: { partOnly: 0.964, partColor: 0.261, conn: 0.0276, minConservation: 0.92 },
  },
};

for (const [name, cfg] of Object.entries(PHOTO_CASES)) {
  const caseInfo = CASES[name];

  test(`P8-B: 真实照片 ${name} —— plain：零错误 / 零结构审计 / 三项指标不退化`, () => {
    const outDir = path.join('out', '_tmp-p8b');
    fs.mkdirSync(path.join(ROOT, outDir), { recursive: true });
    const script = path.join(outDir, `gen-${name}-plain.mjs`);
    const model = path.join(outDir, `${name}-plain.brick.json`);
    const r = cli([
      'scaffold', '--photos', cfg.photos, '--dir', cfg.dir, '--dims', cfg.dims,
      '--part-accurate', '-o', script, '--model-out', model,
    ]);
    assert.equal(r.status, 0, r.stdout?.slice(0, 400) || r.stderr?.slice(0, 400));
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, true);
    assert.equal(j.partAccurate?.enabled, true);
    assert.equal(j.partAccurate.audit.errors, 0);
    assert.equal(j.partAccurate.audit.structural, 0);

    const gen = spawnSync(process.execPath, [path.join(ROOT, script)], { cwd: ROOT, encoding: 'utf8', timeout: 900000 });
    assert.equal(gen.status, 0, gen.stderr?.slice(0, 400));

    const pred = readJSON(model);
    assertCleanModel(pred, CAT, `真实照片 ${name} plain`);

    const ev = evaluateAgainstGroundTruth(pred, readJSON(caseInfo.truth), CAT, {});
    const floor = PHOTO_FLOOR[name].plain;
    assert.ok(ev.partIdentity.partOnly.f1 >= floor.partOnly,
      `${name} plain Part-only F1 ${ev.partIdentity.partOnly.f1} < ${floor.partOnly}`);
    assert.ok(ev.partIdentity.strict.f1 >= floor.partColor,
      `${name} plain Part+Color F1 ${ev.partIdentity.strict.f1} < ${floor.partColor}`);
    assert.ok(ev.connectionGraph.overall.f1 >= floor.conn,
      `${name} plain Connection F1 ${ev.connectionGraph.overall.f1} < ${floor.conn}`);
  });

  test(`P8-B: 真实照片 ${name} —— BOM：严格零超用 + 三项指标不退化`, () => {
    const outDir = path.join('out', '_tmp-p8b');
    fs.mkdirSync(path.join(ROOT, outDir), { recursive: true });
    const truth = readJSON(caseInfo.truth);
    const counts = {};
    for (const p of truth.parts) counts[p.part] = (counts[p.part] || 0) + 1;
    const bomPath = path.join(outDir, `${name}.bom.json`);
    fs.writeFileSync(path.join(ROOT, bomPath), JSON.stringify({
      parts: Object.entries(counts).map(([part, qty]) => ({ part, qty })),
    }, null, 2));

    const script = path.join(outDir, `gen-${name}-bom.mjs`);
    const model = path.join(outDir, `${name}-bom.brick.json`);
    const r = cli([
      'scaffold', '--photos', cfg.photos, '--dir', cfg.dir, '--dims', cfg.dims,
      '--part-accurate', '--bom', bomPath, '-o', script, '--model-out', model,
    ]);
    assert.equal(r.status, 0, r.stdout?.slice(0, 400) || r.stderr?.slice(0, 400));
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, true);
    assert.equal(j.partAccurate?.bom?.outsideBom, 0);
    assert.deepEqual(j.partAccurate?.bomUsage?.deficits || {}, {}, `${name} BOM 存在超用 deficits`);

    const gen = spawnSync(process.execPath, [path.join(ROOT, script)], { cwd: ROOT, encoding: 'utf8', timeout: 900000 });
    assert.equal(gen.status, 0, gen.stderr?.slice(0, 400));

    const pred = readJSON(model);
    assertCleanModel(pred, CAT, `真实照片 ${name} BOM`);

    const bomIds = new Set(Object.keys(counts));
    const usedCounts = {};
    for (const p of pred.parts) {
      assert.ok(bomIds.has(p.part), `越界件 ${p.part}`);
      usedCounts[p.part] = (usedCounts[p.part] || 0) + 1;
    }
    for (const [id, n] of Object.entries(usedCounts)) {
      assert.ok(n <= counts[id], `${name} BOM 件号 ${id} 超用：实放 ${n} > 库存 ${counts[id]}`);
    }

    const ev = evaluateAgainstGroundTruth(pred, truth, CAT, {});
    const floor = PHOTO_FLOOR[name].bom;
    assert.ok(ev.partIdentity.partOnly.f1 >= floor.partOnly,
      `${name} BOM Part-only F1 ${ev.partIdentity.partOnly.f1} < ${floor.partOnly}`);
    assert.ok(ev.partIdentity.strict.f1 >= floor.partColor,
      `${name} BOM Part+Color F1 ${ev.partIdentity.strict.f1} < ${floor.partColor}`);
    assert.ok(ev.connectionGraph.overall.f1 >= floor.conn,
      `${name} BOM Connection F1 ${ev.connectionGraph.overall.f1} < ${floor.conn}`);
    assert.ok((j.partAccurate.bom.conservationRate ?? 0) >= floor.minConservation,
      `${name} BOM 守恒率 ${j.partAccurate.bom.conservationRate} < ${floor.minConservation}`);
  });
}

// ─────────────────────── 治理：零套装硬编码 + 确定性 ───────────────────────

test('P8-B: 铺砌器源码不得含套装名/套装号条件分支或调试残留', () => {
  const sources = [
    'src/core/convert/parts/part-accurate-fitter.js',
    'src/core/convert/parts/part-catalog-index.js',
  ];
  for (const rel of sources) {
    const source = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    // 注释里**允许**出现套装名（它们说明「这条判据是怎么被测出来的」，是必要的工程上下文；
    // 仓库级不变量 `phase7-hygiene-and-ceilings.test.mjs` 也是这个口径）。
    // 这里只拦「把套装名/号写进**代码**」的形态：条件分支、相等比较、集合查找。
    const codeLines = source.split('\n').filter((line) => {
      const t = line.trim();
      return t && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*');
    }).join('\n');
    assert.doesNotMatch(
      codeLines, /(if|else\s+if|switch|case|while)[^\n]*\b(lantern|cottage|mecha|60239)\b/i,
      `${rel} 把套装名/号写进了条件分支`,
    );
    assert.doesNotMatch(
      codeLines, /[!=]==?\s*['"\`][^'"\`]*(lantern|cottage|mecha|60239)/i,
      `${rel} 把套装名/号写进了相等比较`,
    );
    assert.doesNotMatch(source, /console\.(log|debug|warn)\(/, `${rel} 含调试输出`);
    assert.doesNotMatch(source, /globalThis\.__BK_/, `${rel} 含遗留调试钩子`);
  }
});

test('P8-B: 确定性 —— 同一 GT 体素跑两次产出逐字相同（plain 与 BOM）', () => {
  const truth = readJSON(CASES.lantern.truth);
  const { grid } = modelToGrid(truth, CAT);
  const bom = bomOf(truth);
  const opts = { catalog: CAT, preferredIds: PREFERRED, dims: { xStuds: grid.xStuds, yPlates: grid.yPlates, zStuds: grid.zStuds } };

  const plainA = fitPartsAccurate(grid, { ...opts });
  const plainB = fitPartsAccurate(grid, { ...opts });
  assert.equal(JSON.stringify(plainA.parts), JSON.stringify(plainB.parts), 'plain 产出不确定');

  const bomA = fitPartsAccurate(grid, { ...opts, bom });
  const bomB = fitPartsAccurate(grid, { ...opts, bom });
  assert.equal(JSON.stringify(bomA.parts), JSON.stringify(bomB.parts), 'BOM 产出不确定');
});
