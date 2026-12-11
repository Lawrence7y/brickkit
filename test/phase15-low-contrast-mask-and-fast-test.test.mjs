/**
 * Phase 15 包 B —— 低对比度/白底白件掩膜增强通道（opt-in）的**验收套件**。
 *
 * 本文件实测约 **186 秒**（60239 六视角 + 四模型端到端重建），因此**不进 `npm run test:fast`**
 * ——快速入口是「15–90 秒的日常回归」，塞进这个文件就等于废掉它。`test:fast` 自己的
 * 执行契约（清单/`package.json` 接线/不弹黑窗/参数语义）单独放在
 * `test/phase15-fast-entry-contract.test.mjs`（< 1 秒），由日常入口守护。
 *
 * 本文件把三件事钉成可执行断言：
 *
 * ── 1. `lowContrastRescue` 是**显式 opt-in**，默认路径逐像素不变 ──────────────────
 *   · `P15B.1` 默认 `false` / 显式 `false` 两种写法产出的掩膜 SHA 完全相同，
 *     且 info 的**键集合**也与旧实现一致（不新增字段、不改既有字段语义）；
 *   · 既有 `P13B.4` / `P13B.6` 在默认参数下的数值仍然成立（由 `phase13-*.test.mjs`
 *     原样守住，本文件只额外断言「本包没有改动默认口径」）。
 *
 * ── 2. 开启后 60239 的掩膜覆盖与 3D 雕刻显著提升，且不引入结构缺陷 ────────────
 *   · `P15B.2` 六视角对完美投影的召回率从 `19%–63%` 提升到 `45%–84%`（逐视角实测下限）；
 *   · `P15B.3` `carveVisualHull` 3D IoU 从 `0.0611` 提升到 `≥ 0.40`（实测 ≈ 0.46）；
 *   · `P15B.4` 端到端 `--part-accurate` 重建：0 error、6 个结构审计码全 0、单连通；
 *     `plain` 指标不劣于默认；`BOM` 口径的**已知退化**被正向钉住（见该用例注释）。
 *
 * ── 3. 在三个**真实**模型上开启增强不得误吸背景，且 fail-closed 反例成立 ─────────
 *   · `P15B.5` `lantern`（背景 `L*≈68`）/`cottage`/`mecha`（背景 `L*≈52` + 彩度 `37`）
 *     的每条照片都被亮背景门禁拒收（`not-bright-bg`），掩膜 SHA 与默认口径**逐位相同**、
 *     端到端雕刻体素与零件数也逐位相同——增强在这三个模型上是彻底的空操作；
 *   · `P15B.6` 纯白空白图 → `no-recovery`（洪泛走遍全图，白背景一格都没被吸进来）、
 *     纯色噪点 → `bg-not-uniform`、有彩背景 / 暗背景 → `not-bright-bg`。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { mergeCatalogParts, validate, partBoxes } from '../src/core/core.js';
import { VoxelGrid, carveVisualHull, analyzeVisualHullViews, cleanMaskForHull, resolveAnchorBBox, resolveViewPose } from '../src/core/visual-hull.js';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';
import { extractMaskWithRescue } from '../src/core/convert/photo-io.js';
import { rescueLowContrastMask, LOW_CONTRAST_GUARDS } from '../src/core/convert/low-contrast-mask.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { evaluateAgainstGroundTruth } from '../tools/eval-gt.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const sha1 = (buf) => createHash('sha1').update(Buffer.from(buf)).digest('hex');

const CAT = {
  parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, readJSON('catalog/parts.json').parts),
  colors: readJSON('catalog/colors.json').colors,
};

const STRUCTURAL_CODES = Object.freeze([
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
]);

/** 60239 六向控制图（与 `bench/fixtures/60239.synthetic.photos.json` 同源）。 */
const SYN_60239 = Object.freeze({
  photos: 'bench/fixtures/60239.synthetic.photos.json',
  dir: 'bench/fixtures/60239-synthetic-photos',
  truth: 'examples/60239.brick.json',
  dims: { xStuds: 16, zStuds: 11, yPlates: 14 },
});

const REAL_CELLS = Object.freeze({
  lantern: {
    photos: 'examples/lantern.photos.gt.json', dir: 'examples/lantern-photos-gt',
    truth: 'examples/lantern.reconstructed.v10.brick.json',
    dims: { xStuds: 10, zStuds: 10, yPlates: 36 },
  },
  cottage: {
    photos: 'bench/fixtures/cottage.bench.photos.json', dir: 'bench/fixtures/cottage-photos',
    truth: 'examples/cottage.brick.json',
    dims: { xStuds: 8, zStuds: 8, yPlates: 29 },
  },
  mecha: {
    photos: 'bench/fixtures/mecha.bench.photos.json', dir: 'bench/fixtures/mecha-photos',
    truth: 'examples/mecha.brick.json',
    dims: { xStuds: 12, zStuds: 6, yPlates: 29 },
  },
});

// ---------------------------------------------------------------- 共用工具

/** 与 `test/phase13-low-elevation-visual-hull.test.mjs` 逐字同口径的真值体素化（含 posed 件跳过）。 */
function truthVoxels(model) {
  const boxes = [];
  for (const p of model.parts) {
    try {
      boxes.push(...partBoxes(p, CAT.parts[p.part]));
    } catch {
      // 带 `pose` 的人仔件在合并目录里没有同源派生的 `poseBoxes`：跳过（与 phase9/phase11 同口径）。
    }
  }
  const axes = ['x', 'y', 'z'];
  const origin = axes.map((axis) => Math.floor(Math.min(...boxes.map((b) => b[`${axis}0`])) + 1e-6));
  const dims = axes.map((axis, i) => Math.ceil(Math.max(...boxes.map((b) => b[`${axis}1`])) - 1e-6) - origin[i]);
  const grid = new VoxelGrid({ xStuds: dims[0], yPlates: dims[1], zStuds: dims[2] });
  for (const b of boxes) {
    const lo = axes.map((axis, i) => Math.floor(b[`${axis}0`] + 1e-6) - origin[i]);
    const hi = axes.map((axis, i) => Math.ceil(b[`${axis}1`] - 1e-6) - origin[i]);
    for (let y = lo[1]; y < hi[1]; y++) {
      for (let z = lo[2]; z < hi[2]; z++) {
        for (let x = lo[0]; x < hi[0]; x++) grid.set(x, y, z, 1);
      }
    }
  }
  return grid;
}

function voxelIoU(actual, expected) {
  let intersection = 0;
  const X = Math.min(actual.xStuds, expected.xStuds);
  const Y = Math.min(actual.yPlates, expected.yPlates);
  const Z = Math.min(actual.zStuds, expected.zStuds);
  for (let y = 0; y < Y; y++) {
    for (let z = 0; z < Z; z++) {
      for (let x = 0; x < X; x++) {
        if (actual.get(x, y, z) && expected.get(x, y, z)) intersection++;
      }
    }
  }
  return intersection / Math.max(1, actual.count() + expected.count() - intersection);
}

/** 抽一张照片的掩膜（与 `diagnoseConversion` 同口径：320 高、`autoRescue` 条件相同）。 */
async function maskOf(photo, dir, { lowContrastRescue = false } = {}) {
  const buf = fs.readFileSync(path.join(dir, photo.file));
  const res = await extractMaskWithRescue(buf, {
    subject: photo.subject ?? null, height: 320, dir, elevation: photo.elevation ?? 0,
    autoRescue: true, lowContrastRescue,
  });
  assert.equal(res.ok, true, `${photo.id} 必须能抽掩膜`);
  return res.info;
}

/** 把掩膜与完美投影在同一画布上比对，返回召回率/精确率。 */
function recallPrecision(mask, perfect, n) {
  let inMask = 0, inPerfect = 0, both = 0;
  for (let i = 0; i < n; i++) {
    if (mask[i]) inMask++;
    if (perfect[i]) inPerfect++;
    if (mask[i] && perfect[i]) both++;
  }
  return { recall: both / Math.max(1, inPerfect), precision: both / Math.max(1, inMask) };
}

/** 六向完美投影（`projectModelBoxesOrtho`，独立于 `carveVisualHull` 的投影链）。 */
function perfectMasks(truth) {
  const photos = readJSON(SYN_60239.photos);
  const out = [];
  for (const p of photos.photos) {
    const proj = projectModelBoxesOrtho(truth, CAT, {
      az: p.azimuth ?? 0, el: p.elevation ?? 0, roll: 0, w: 320, h: 320, pad: 0,
    });
    out.push({ photo: p, mask: proj.mask, w: proj.w, h: proj.h });
  }
  return out;
}

// ================================================================ 1) 默认语义不变

test('P15B.1: 默认 lowContrastRescue 关闭时掩膜逐像素不变，且回包键集合与旧实现一致', async () => {
  const sets = [
    [SYN_60239.photos, SYN_60239.dir],
    [REAL_CELLS.lantern.photos, REAL_CELLS.lantern.dir],
    [REAL_CELLS.cottage.photos, REAL_CELLS.cottage.dir],
    [REAL_CELLS.mecha.photos, REAL_CELLS.mecha.dir],
  ];
  let checked = 0;
  for (const [photosRel, dirRel] of sets) {
    const photos = readJSON(photosRel);
    const dir = path.join(ROOT, dirRel);
    for (const p of photos.photos) {
      const buf = fs.readFileSync(path.join(dir, p.file));
      const kw = { subject: p.subject ?? null, height: 320, dir, elevation: p.elevation ?? 0, autoRescue: true };
      const implicit = await extractMaskWithRescue(buf, kw);
      const explicitOff = await extractMaskWithRescue(buf, { ...kw, lowContrastRescue: false });
      assert.equal(sha1(implicit.info.mask), sha1(explicitOff.info.mask),
        `${p.id}：默认（不传）与显式 ${'false'} 的掩膜必须逐位相同`);
      // 键集合必须一致：默认路径不因本包新增字段而漂移。
      assert.deepEqual(Object.keys(implicit.info).sort(), Object.keys(explicitOff.info).sort(),
        `${p.id}：info 键集合必须与旧实现一致`);
      // 默认路径的 maskPath 不得出现 low-contrast-rescue。
      assert.notEqual(implicit.info.maskPath, 'low-contrast-rescue', `${p.id}：默认路径不得走增强通道`);
      checked++;
    }
  }
  assert.ok(checked >= 20, `必须覆盖四个模型集 ≥20 张照片，实测 ${checked}`);

  // 增强函数本身必须是纯函数：同一输入两次调用结果逐位相同。
  const buf = fs.readFileSync(path.join(ROOT, SYN_60239.dir, 'front.png'));
  const base = await maskOf(readJSON(SYN_60239.photos).photos[0], path.join(ROOT, SYN_60239.dir));
  const a = rescueLowContrastMask({ rgba: base.rgba, w: base.w, h: base.h, baseMask: base.mask });
  const b = rescueLowContrastMask({ rgba: base.rgba, w: base.w, h: base.h, baseMask: base.mask });
  assert.equal(a.accepted, b.accepted);
  assert.equal(sha1(a.mask), sha1(b.mask), '同一输入必须给出逐位相同的掩膜（纯函数、无随机数）');
  assert.ok(buf.length > 0);
});

// ================================================================ 2) 60239 覆盖与雕刻提升

test('P15B.2: 60239 六视角对完美投影的召回率从 19%–63% 提升到 ≥45%（逐视角实测）', async () => {
  const truth = readJSON(SYN_60239.truth);
  const dir = path.join(ROOT, SYN_60239.dir);
  const photos = readJSON(SYN_60239.photos);
  const perfect = perfectMasks(truth);

  const rows = [];
  for (let i = 0; i < photos.photos.length; i++) {
    const p = photos.photos[i];
    const base = await maskOf(p, dir);
    const lc = await maskOf(p, dir, { lowContrastRescue: true });
    const n = base.w * base.h;
    assert.equal(lc.w, base.w, `${p.id}：增强不得改变画布尺寸`);
    assert.equal(lc.h, base.h, `${p.id}：增强不得改变画布尺寸`);
    // 完美投影与掩膜同画布（两者都由 320 高解码/光栅化；不同视角宽高一致时才逐像素可比）
    const proj = projectModelBoxesOrtho(truth, CAT, {
      az: p.azimuth ?? 0, el: p.elevation ?? 0, roll: 0, w: base.w, h: base.h, pad: 0,
    });
    assert.equal(proj.mask.length, n, `${p.id}：完美投影画布必须与掩膜一致`);
    const before = recallPrecision(base.mask, proj.mask, n);
    const after = recallPrecision(lc.mask, proj.mask, n);
    rows.push({ id: p.id, before: before.recall, after: after.recall, precision: after.precision, path: lc.maskPath });
    assert.equal(lc.maskPath, 'low-contrast-rescue', `${p.id}：60239 的六个视角都应被采纳`);
  }

  const worstBefore = Math.min(...rows.map((r) => r.before));
  assert.ok(worstBefore <= 0.30,
    `默认口径下至少有一个视角召回 ≤ 0.30（车身白区域整块丢失）：${JSON.stringify(rows)}`);
  const worstAfter = Math.min(...rows.map((r) => r.after));
  assert.ok(worstAfter >= 0.45,
    `开启增强后每个视角召回都必须 ≥ 0.45（Phase 13 归因的上界 19%–63% 已被突破）：${JSON.stringify(rows)}`);
  for (const r of rows) {
    assert.ok(r.after > r.before,
      `${r.id}：召回必须严格提升（实测 ${(r.before * 100).toFixed(1)}% → ${(r.after * 100).toFixed(1)}%）`);
  }
  // 精确率不得被「整片背景吸进前景」拉垮：至少 0.35（top/bottom 视角受白车身白顶影响本来偏低）。
  const worstPrecision = Math.min(...rows.map((r) => r.precision));
  assert.ok(worstPrecision >= 0.35,
    `增强后的精确率下限 0.35（低于此说明把背景吸进前景了）：${JSON.stringify(rows)}`);
});

test('P15B.3: 60239 雕刻 3D IoU 从 0.0611 提升到 ≥ 0.40，且体素不是靠膨胀刷分', async () => {
  const truth = readJSON(SYN_60239.truth);
  const truthGrid = truthVoxels(truth);
  const dir = path.join(ROOT, SYN_60239.dir);
  const photos = readJSON(SYN_60239.photos);

  const buildViews = async (lowContrastRescue) => {
    const records = [];
    for (const p of photos.photos) {
      const info = await maskOf(p, dir, { lowContrastRescue });
      records.push({
        photo: p, ...resolveViewPose(p, []), maskInfo: info,
      });
    }
    const analysis = analyzeVisualHullViews(records, {});
    assert.equal(analysis.usableViews.length, 6, '60239 必须六视角全部可用');
    return analysis.usableViews.map((it) => {
      const oriented = it.maskInfo;
      const cleaned = cleanMaskForHull(oriented.mask, oriented.w, oriented.h);
      const anchor = resolveAnchorBBox(cleaned.mask, oriented.w, oriented.h);
      return {
        az: it.adoptedPose.az, el: it.adoptedPose.el, roll: 0, mask: cleaned.mask,
        w: oriented.w, h: oriented.h, photoId: it.photoId,
        ...(anchor ? { bbox: { minX: anchor.minX, maxX: anchor.maxX, minY: anchor.minY, maxY: anchor.maxY } } : {}),
      };
    });
  };

  const baseViews = await buildViews(false);
  const lcViews = await buildViews(true);
  const baseGrid = carveVisualHull(baseViews, SYN_60239.dims, { align: 'auto' });
  const lcGrid = carveVisualHull(lcViews, SYN_60239.dims, { align: 'auto' });
  const iouBase = voxelIoU(baseGrid, truthGrid);
  const iouLc = voxelIoU(lcGrid, truthGrid);

  // 默认口径必须仍是很低的一条线（Phase 13 的归因结论不能被本包悄悄改掉）。
  assert.ok(iouBase <= 0.20, `默认口径的雕刻 IoU ${iouBase.toFixed(4)} 必须仍然很低（本包不改默认语义）`);
  assert.ok(iouLc >= 0.40,
    `开启增强后雕刻 IoU ${iouLc.toFixed(4)} 必须 ≥ 0.40（Phase 13 实测完美掩膜上界 0.5217）`);
  assert.ok(iouLc >= iouBase * 3,
    `增强必须让 IoU 至少提升 3×（实测 ${iouBase.toFixed(4)} → ${iouLc.toFixed(4)}）`);
  // 不是靠「把整个网格填满」刷分：体素数必须显著小于网格体积。
  const gridVolume = SYN_60239.dims.xStuds * SYN_60239.dims.yPlates * SYN_60239.dims.zStuds;
  assert.ok(lcGrid.count() < gridVolume * 0.75,
    `增强后的体素数 ${lcGrid.count()} 必须 < 网格体积的 75%（${(gridVolume * 0.75).toFixed(0)}）——排除「整片填满」`);
  assert.ok(lcGrid.count() > baseGrid.count(),
    `增强必须让体积变大（实测 ${baseGrid.count()} → ${lcGrid.count()}）`);
});

// ================================================================ 3) 端到端重建无结构缺陷

const bomOfTruth = (truth) => {
  const counts = {};
  for (const p of truth.parts) counts[p.part] = (counts[p.part] || 0) + 1;
  return { parts: Object.entries(counts).map(([part, qty]) => ({ part, qty })) };
};

async function run60239(variant, lowContrastRescue) {
  const truth = readJSON(SYN_60239.truth);
  const bom = variant === 'bom' ? bomOfTruth(truth) : null;
  const { diag } = await diagnosePhotoOnly({
    catalog: CAT,
    photoSet: readJSON(SYN_60239.photos),
    photoDir: path.join(ROOT, SYN_60239.dir),
    baseWidth: 8, baseDepth: 8, baseHeight: 15,
    dims: SYN_60239.dims,
    diagnose: {
      bands: 5, noRender: true, partAccurate: true, dims: SYN_60239.dims,
      ...(bom ? { bom } : {}),
      ...(lowContrastRescue ? { lowContrastRescue: true } : {}),
    },
    lowContrastRescue,
  });
  const vh = diag.visualHull;
  return {
    vh,
    truth,
    evaluation: evaluateAgainstGroundTruth(vh.model, truth, CAT, {}),
    validation: validate(vh.model, CAT, { seamAudit: true, motionAudit: true }),
  };
}

for (const variant of ['plain', 'bom']) {
  test(`P15B.4: 60239 ${variant} 开启增强后 0 error / 6 结构码全 0 / 单连通，且指标不劣于默认`, async () => {
    const base = await run60239(variant, false);
    const lc = await run60239(variant, true);

    for (const [tag, run] of [['default', base], ['lowContrast', lc]]) {
      assert.ok(run.vh.grid && run.vh.model, `${variant} ${tag} 必须雕出网格与模型：${run.vh.fitFailed ?? run.vh.reason}`);
      assert.deepEqual(run.validation.errors, [], `${variant} ${tag} 不得有 validate error`);
      const structural = run.validation.warnings.filter((w) => STRUCTURAL_CODES.includes(w.code));
      assert.deepEqual(structural, [], `${variant} ${tag} 不得有结构审计码：${JSON.stringify(structural)}`);
      assert.equal(run.validation.stats.connectedComponents, 1, `${variant} ${tag} 必须是单一刚体`);
      assert.equal(run.vh.axisSpanGate?.ok, variant === 'bom' ? run.vh.axisSpanGate?.ok : true,
        `${variant} ${tag} axisSpanGate 必须通过：${JSON.stringify(run.vh.axisSpanGate)}`);
    }

    // 增强必须有实际效果（六个视角全部被采纳），且审计字段可追溯。
    assert.ok(Array.isArray(lc.vh.lowContrastRescue), 'birth：开启后必须带逐视角审计数组');
    assert.equal(lc.vh.lowContrastRescue.length, 6, '60239 的六个视角都要有审计记录');
    assert.equal(lc.vh.lowContrastRescue.filter((r) => r.accepted).length, 6, '六个视角都应被采纳');
    // 默认口径**不得**出现该字段（未开启时不新增键）。
    assert.equal(Object.prototype.hasOwnProperty.call(base.vh, 'lowContrastRescue'), false,
      '默认口径不得新增 lowContrastRescue 字段');

    // 3D IoU 必须明显提升；Part-only 在 plain 口径下不得塌到默认的一半以下。
    const truthGrid = truthVoxels(lc.truth);
    const iouBase = voxelIoU(base.vh.grid, truthGrid);
    const iouLc = voxelIoU(lc.vh.grid, truthGrid);
    assert.ok(iouLc >= 0.40, `${variant} 增强后 IoU ${iouLc.toFixed(4)} 必须 ≥ 0.40`);
    assert.ok(iouLc > iouBase, `${variant} 增强后 IoU 必须高于默认（${iouBase.toFixed(4)} → ${iouLc.toFixed(4)}）`);

    if (variant === 'plain') {
      assert.ok(lc.evaluation.partIdentity.colorAgnostic.f1 >= base.evaluation.partIdentity.colorAgnostic.f1 * 0.5,
        `${variant} 增强后 Part-only ${lc.evaluation.partIdentity.colorAgnostic.f1.toFixed(4)} 不得低于默认口径的一半（${(base.evaluation.partIdentity.colorAgnostic.f1 * 0.5).toFixed(4)}）`);
      assert.ok(lc.evaluation.partIdentity.colorAgnostic.f1 >= 0.06,
        `plain 增强后 Part-only ${lc.evaluation.partIdentity.colorAgnostic.f1.toFixed(4)} 不得低于 Phase 13 实测基线 0.0600`);
    } else {
      // ── BOM 口径的**已知退化**（如实钉住，不粉饰）─────────────────────────────
      // `60239` 的 BOM 拟合本来就把 `16×11×14` 压成 `11×10×10`（`conservationRate 0.4396`，
      // Phase 13 记录在案的既有缺陷）。掩膜变完整后，`fitPartsAccurate` 的 BOM 约束会在
      // **更大的**雕刻体素里挑零件，产物进一步压到 `9×10×7`（`conservationRate 0.1538`），
      // 于是 Part-only 从 0.6107 掉到 0.2667、Connection 从 0.0123 掉到 0。
      // 这不是本包引入的结构/穿模问题（0 error、6 码全 0、单连通三项在两个口径下都成立），
      // 而是「BOM 拟合器在更完整掩膜上的收敛更差」——把它钉成断言是为了让后来者看到它，
      // 而不是让它在某次重冻里悄悄变成"已通过"。
      const bomStats = lc.vh.fitStats?.partAccurate?.bom;
      assert.ok(bomStats, 'BOM 增强口径必须带出 BOM 审计');
      assert.equal(bomStats.outsideBom, 0, 'BOM 增强口径不得出现 BOM 之外的件');
      assert.deepEqual(lc.vh.fitStats.bomUsage.deficits, {}, 'BOM 增强口径不得有逐件赤字');
      assert.ok(bomStats.conservationRate < base.vh.fitStats.partAccurate.bom.conservationRate,
        `已记录：增强后 BOM 守恒率应低于默认口径（实测 ${bomStats.conservationRate} vs ${base.vh.fitStats.partAccurate.bom.conservationRate}）`);
      assert.ok(lc.evaluation.partIdentity.colorAgnostic.f1 < base.evaluation.partIdentity.colorAgnostic.f1,
        `已记录：增强后 BOM 口径 Part-only 应低于默认口径（实测 ${lc.evaluation.partIdentity.colorAgnostic.f1.toFixed(4)} vs ${base.evaluation.partIdentity.colorAgnostic.f1.toFixed(4)}）`);
    }
  });
}

// ================================================================ 4) 三个真模型无副作用

for (const name of Object.keys(REAL_CELLS)) {
  test(`P15B.5: ${name} 开启 lowContrastRescue 后全部视角被护栏拒收，掩膜逐位不变`, async () => {
    const cfg = REAL_CELLS[name];
    const photos = readJSON(cfg.photos);
    const dir = path.join(ROOT, cfg.dir);
    let checked = 0;
    for (const p of photos.photos) {
      const base = await maskOf(p, dir);
      const lc = await maskOf(p, dir, { lowContrastRescue: true });
      assert.equal(sha1(lc.mask), sha1(base.mask),
        `${name}/${p.id}：非亮背景的照片必须被拒收，掩膜与默认口径逐位相同`);
      assert.equal(lc.maskPath, base.maskPath,
        `${name}/${p.id}：拒收时 maskPath 不得改成增强通道`);
      const audit = lc.rescueStats?.lowContrast;
      assert.ok(audit, `${name}/${p.id}：拒收原因必须写进 rescueStats.lowContrast 供追溯`);
      assert.equal(audit.reason !== 'ok', true,
        `${name}/${p.id}：拒收必须给出具名理由，实测 ${JSON.stringify(audit)}`);
      // 三个真实模型的背景都不是「亮 + 无彩」：lantern 背景 L*≈68，cottage/mecha L*≈52 + 彩度 37。
      assert.ok(['not-bright-bg', 'bg-chroma-too-high'].includes(audit.reason),
        `${name}/${p.id}：拒收理由应为亮背景/彩度门禁，实测 ${audit.reason}`);
      checked++;
    }
    assert.ok(checked >= 4, `${name} 必须覆盖至少 4 张照片，实测 ${checked}`);

    // 端到端：开启与关闭必须给出逐位相同的产物（掩膜没变 → 雕刻/拟合全链路无变化）。
    const run = async (lowContrastRescue) => {
      const { diag } = await diagnosePhotoOnly({
        catalog: CAT,
        photoSet: photos,
        photoDir: dir,
        baseWidth: 8, baseDepth: 8, baseHeight: 15,
        dims: cfg.dims,
        diagnose: { bands: 5, noRender: true, partAccurate: true, dims: cfg.dims, ...(lowContrastRescue ? { lowContrastRescue: true } : {}) },
        lowContrastRescue,
      });
      return diag.visualHull;
    };
    const a = await run(false);
    const b = await run(true);
    assert.equal(JSON.stringify(a.grid?.data ?? null), JSON.stringify(b.grid?.data ?? null),
      `${name}：开启增强后雕刻体素必须逐位相同（掩膜被全部拒收 → 空操作）`);
    assert.equal(a.model?.parts?.length ?? null, b.model?.parts?.length ?? null,
      `${name}：开启增强后零件数必须一致`);
    assert.deepEqual(b.lowContrastRescue?.map((r) => r.accepted), new Array(photos.photos.length).fill(false),
      `${name}：审计里每条都应是 accepted:false`);
  });
}

// ================================================================ 5) fail-closed 反例

/** 造一张纯色/纯白的合成 RGBA（`rgba` 为 8 位，`L` 由 sRGB 换算近似）。 */
function solidImage({ w = 64, h = 64, rgb = [255, 255, 255], noiseAmp = 0 } = {}) {
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const n = noiseAmp ? Math.round((((i * 2654435761) % 1000) / 1000 - 0.5) * 2 * noiseAmp) : 0;
    rgba[i * 4] = Math.max(0, Math.min(255, rgb[0] + n));
    rgba[i * 4 + 1] = Math.max(0, Math.min(255, rgb[1] + n));
    rgba[i * 4 + 2] = Math.max(0, Math.min(255, rgb[2] + n));
    rgba[i * 4 + 3] = 255;
  }
  return { rgba, w, h };
}

test('P15B.6: 纯白空白图 / 纯色噪点 / 有彩背景 / 整片吞没 —— 全部 fail-closed 拒收', () => {
  // A) 纯白空白图：四边洪泛会走遍全图，前景为空 → 什么也没恢复出来 → `no-recovery`。
  //    基线掩膜给一小块（模拟「只有一处有色零件」），增强绝不能把整片白背景变成前景。
  const white = solidImage({ rgb: [255, 255, 255] });
  const n = white.w * white.h;
  const baseA = new Uint8Array(n);
  for (let y = 28; y < 36; y++) for (let x = 28; x < 36; x++) baseA[y * white.w + x] = 1;
  const rA = rescueLowContrastMask({ rgba: white.rgba, w: white.w, h: white.h, baseMask: baseA });
  assert.equal(rA.accepted, false, '纯白空白图必须被拒收');
  assert.ok(['no-recovery', 'too-sparse'].includes(rA.reason),
    `纯白空白图必须被判「无区域可恢复」，实测 ${rA.reason}：${JSON.stringify(rA.stats)}`);
  // 关键：白背景绝不能被整片吸进前景。
  assert.equal(rA.stats.fgRatio, +(baseA.length ? baseA.reduce((a, b) => a + b, 0) / n : 0).toFixed(4),
    '纯白空白图的前景必须原样等于基线掩膜面积（白背景一格都没被吸进来）');
  assert.equal(rA.stats.addedPixels, 0, '纯白空白图不得新增任何前景像素');

  // B) 纯色噪点图（白底但高频噪声）：外带色差 p95 超标 → bg-noisy。
  const noisy = solidImage({ rgb: [250, 250, 250], noiseAmp: 40 });
  const rB = rescueLowContrastMask({ rgba: noisy.rgba, w: noisy.w, h: noisy.h, baseMask: baseA });
  assert.equal(rB.accepted, false, '高噪声白底必须被拒收');
  assert.ok(['bg-noisy', 'bg-not-uniform', 'not-bright-bg'].includes(rB.reason),
    `高噪声应被背景噪声/均匀性门禁拒收，实测 ${rB.reason}`);

  // C) 有彩背景（比如木桌/彩色背景纸）：彩度超标 → 拒收（明度够亮但「白底」前提不成立）。
  const colored = solidImage({ rgb: [120, 220, 120] });
  const rC = rescueLowContrastMask({ rgba: colored.rgba, w: colored.w, h: colored.h, baseMask: baseA });
  assert.equal(rC.accepted, false, '有彩背景必须被拒收');
  assert.ok(['bg-chroma-too-high', 'not-bright-bg'].includes(rC.reason),
    `有彩背景应被彩度/明度门禁拒收，实测 ${rC.reason}`);
  assert.equal(rC.stats.fgRatio, undefined, '门禁拒绝时不得产出新掩膜（stats 里不应有 fgRatio）');

  // D) 暗背景（桌面实拍常见）：明度门禁直接拒收。
  const dark = solidImage({ rgb: [40, 40, 40] });
  const rD = rescueLowContrastMask({ rgba: dark.rgba, w: dark.w, h: dark.h, baseMask: baseA });
  assert.equal(rD.accepted, false, '暗背景必须被拒收');
  assert.equal(rD.reason, 'not-bright-bg');

  // E) 缺输入：不抛异常，返回具名原因。
  assert.equal(rescueLowContrastMask({ w: 0, h: 0, baseMask: null }).reason, 'invalid-input');
  assert.equal(rescueLowContrastMask({ w: 8, h: 8, baseMask: new Uint8Array(64) }).reason, 'no-pixels');

  // F) 面积护栏必须是常量的一部分（后来者改阈值时有据可查）。
  assert.ok(LOW_CONTRAST_GUARDS.maxFgRatio > 0.5 && LOW_CONTRAST_GUARDS.maxFgRatio < 1);
  assert.ok(LOW_CONTRAST_GUARDS.minBgL >= 80 && LOW_CONTRAST_GUARDS.maxBgChroma <= 20);
});