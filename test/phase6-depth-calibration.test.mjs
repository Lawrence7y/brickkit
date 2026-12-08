/**
 * Phase 6 包 B —— 细长/低矮模型的深度跨度标定回归。
 *
 * ## 钉的是什么缺陷（可复现，2026-12-08 实测）
 *
 * `60239`（真值跨度 `computeModelSpan` = X 15.5 格 / Z 11.4 格 / Y 15 片，`front: '-x'`）的
 * 六向 synthetic-control 控制图里有**两个橙色路障锥**与车体同时入镜。旧 `carveVisualHull`
 * 用「整幅前景并集 bbox」当主体锚框，于是：
 *   · `flat_270` 主体 bbox `43,155-184,230`（142×76 px），并集是 `38,105-286,244`（249×140 px），
 *     横向被锥拉宽 75%；
 *   · `--dims 16x12x12` 雕刻 Z 只到 `z=0..6`，`fitPartsAccurate` 再吃掉边角，产物 `spanZ=7`（0.58×）；
 *   · `--dims 16x8x15` 更差，产物 `spanZ=5`；
 *   · 全程 `validate` 报 0 error、`evaluateScaleGate` 的 ±15% 逐轴容差也没拦住
 *     （`yPlates`/`xStuds` 都在容差内，体积比 0.72 过了 0.55 下限），只有 B2 上界
 *     `reach 6/91`（`partOnlyMax 0.124`）暴露了问题。
 *
 * ## 本文件钉的四件事
 *
 * 1. `resolveAnchorBBox`：单分量掩膜与 `maskBBox` 逐值相同（合成渲染图/填充良好实拍零改动）；
 *    多分量时只吸收裂缝级近邻，不吸收明显分离的第二物体。
 * 2. 端到端：`60239` 在 `16x8x15` / `16x12x12` / `16x11x14` 上雕刻后的**占据体素跨度**与
 *    最终产物跨度都必须 ≥ 声明值的 0.80（修复前 0.42~0.58）。
 * 3. `scale-gate` 的逐轴截断诊断：`axisSpanRatios` / `truncatedAxes` / `depthTruncationWarning`
 *    必须能标出「单轴被整段削掉」，且**绝不放宽** `ok`（既有的 `ok` 结论逐字不变）。
 * 4. 零回归：`lantern` / `cottage` / `mecha` 三模型的雕刻行为不受影响。
 *
 * 刻意**不钉**具体上界分数：上界随工具改动会变（见 `test/phase5-60239-ceiling.test.mjs` 同款约定），
 * 钉死数字只会变成维护负担；这里只钉「跨度不再塌陷」这条不变量。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  carveVisualHull, cleanMaskForHull, analyzeVisualHullViews, resolveAnchorBBox,
} from '../src/core/visual-hull.js';
import { maskBBox, rotatePrepared } from '../src/core/diff.js';
import { normalizePhotoDir, readPhotoMask } from '../src/core/convert/photo-io.js';
import { elevationFor } from '../src/core/convert/photo-aspects.js';
import { diagnoseConversion, buildBaselineModel } from '../src/core/photo-convert.js';
import { mergeCatalogParts, validate } from '../src/core/core.js';
import { computeModelSpan } from '../src/core/convert/layer-profile.js';
import {
  evaluateScaleGate, evaluateScaleBundle, DEFAULT_TRUNCATION_RATIO,
} from '../src/core/convert/scale-gate.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJSON = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const CATALOG = readJSON('catalog/parts.json');
const MERGED_CATALOG = { parts: mergeCatalogParts(readJSON('catalog/parts-ldraw.json').parts, CATALOG.parts) };

const SYN_PHOTOS = 'bench/fixtures/60239.synthetic.photos.json';
const SYN_DIR = 'bench/fixtures/60239-synthetic-photos';

/** 占据体素的三轴跨度（不含空边缘格），与 `vh-diagnose` 的内部口径一致。 */
function occupiedSpan(grid) {
  let minX = Infinity, maxX = -1, minY = Infinity, maxY = -1, minZ = Infinity, maxZ = -1;
  for (let y = 0; y < grid.yPlates; y++) {
    for (let z = 0; z < grid.zStuds; z++) {
      for (let x = 0; x < grid.xStuds; x++) {
        if (!grid.get(x, y, z)) continue;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (z < minZ) minZ = z;
        if (z > maxZ) maxZ = z;
      }
    }
  }
  return maxX < 0 ? null : { xStuds: maxX - minX + 1, zStuds: maxZ - minZ + 1, yPlates: maxY - minY + 1 };
}

/**
 * 复刻 `diagnoseConversion` 的取掩膜口径，只为构造**带明确 bbox**的 viewMasks：
 * 这样测试能分别驱动「主体锚框」与「整幅并集」两种口径，把两者并排比较。
 */
async function loadViewMasks(photosRel, dirRel, { anchor = 'subject' } = {}) {
  const photoSet = readJSON(photosRel);
  const dirInfo = normalizePhotoDir(path.join(ROOT, dirRel));
  const candidates = [];
  for (const photo of photoSet.photos) {
    if (photo.state && photo.state !== 'closed') continue;
    const el = elevationFor(photo);
    const shot = await readPhotoMask(dirInfo, photo, {
      dir: path.join(ROOT, dirRel), height: 320, elevation: el, autoRescue: true,
    });
    if (!shot.ok) continue;
    const rot90 = photo.roll ? Math.round(photo.roll / 90) * 90 : 0;
    const maskInfo = rot90 ? rotatePrepared(shot.info, rot90) : shot.info;
    candidates.push({
      photo,
      maskInfo,
      rawMaskInfo: shot.info,
      appliedRot90: rot90,
      isClipped: false,
      declaredPose: { az: photo.azimuth, el, roll: photo.roll || 0 },
      adoptedPose: { az: photo.azimuth, el, roll: photo.roll || 0 },
      poseSource: 'declared',
      poseReason: 'declared',
    });
  }
  const analysis = analyzeVisualHullViews(candidates, {});
  return analysis.usableViews.map((r) => {
    const cleaned = cleanMaskForHull(r.maskInfo.mask, r.maskInfo.w, r.maskInfo.h);
    const w = r.maskInfo.w, h = r.maskInfo.h;
    const sub = resolveAnchorBBox(cleaned.mask, w, h);
    const bbox = anchor === 'subject' && sub
      ? { minX: sub.minX, maxX: sub.maxX, minY: sub.minY, maxY: sub.maxY }
      : maskBBox(cleaned.mask, w, h);
    return { az: r.adoptedPose.az, el: r.adoptedPose.el, roll: 0, mask: cleaned.mask, w, h, colorImg: null, bbox, photoId: r.photoId };
  });
}

// ---------------------------------------------------------------- 1) 主体锚框纯函数

test('Phase6B: resolveAnchorBBox 对单分量掩膜与 maskBBox 逐值相同（合成图/填充良好实拍零改动）', () => {
  const w = 40, h = 40;
  const mask = new Uint8Array(w * h);
  for (let y = 8; y < 30; y++) for (let x = 5; x < 33; x++) mask[y * w + x] = 1;
  // 单个实心块内挖一个洞：仍是一个连通分量，锚框必须与并集一致（洞不该把锚框拆开）。
  for (let y = 15; y < 20; y++) for (let x = 15; x < 20; x++) mask[y * w + x] = 0;

  const union = maskBBox(mask, w, h);
  const anchor = resolveAnchorBBox(mask, w, h);
  assert.ok(anchor, '非空掩膜必须给出锚框');
  assert.deepEqual(
    { minX: anchor.minX, maxX: anchor.maxX, minY: anchor.minY, maxY: anchor.maxY },
    union,
    '单连通分量时主体锚框必须等于并集 bbox',
  );
  assert.equal(anchor.components, 1);
  assert.equal(anchor.absorbed, 1);

  assert.equal(resolveAnchorBBox(new Uint8Array(w * h), w, h), null, '空掩膜返回 null，不伪造一个零面积框');
});

test('Phase6B: resolveAnchorBBox 吸收裂缝级近邻、排除明显分离的第二物体', () => {
  const w = 60, h = 60;
  const paint = (mask, x0, y0, x1, y1) => {
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) mask[y * w + x] = 1;
  };

  // ① 主体 + 1px 裂缝分开的第二块（模拟抗锯齿把一件零件切成两块）：必须吸收成一个锚框。
  const hairline = new Uint8Array(w * h);
  paint(hairline, 5, 20, 25, 40);     // 主体
  paint(hairline, 27, 20, 34, 40);    // 间隔 1px
  const hb = resolveAnchorBBox(hairline, w, h);
  assert.equal(hb.components, 2);
  assert.equal(hb.absorbed, 2, '裂缝级近邻必须被吸收');
  assert.deepEqual({ minX: hb.minX, maxX: hb.maxX, minY: hb.minY, maxY: hb.maxY },
    { minX: 5, maxX: 34, minY: 20, maxY: 40 });

  // ② 主体 + 明显分离的第二物体（60239 的橙色路障锥）：必须**不**吸收。
  const separated = new Uint8Array(w * h);
  paint(separated, 5, 20, 25, 40);    // 主体
  paint(separated, 45, 22, 56, 38);   // 相距 19px 的第二物体
  const sb = resolveAnchorBBox(separated, w, h);
  assert.equal(sb.components, 2);
  assert.equal(sb.absorbed, 1, '明显分离的第二物体不得进入主体锚框');
  assert.deepEqual({ minX: sb.minX, maxX: sb.maxX, minY: sb.minY, maxY: sb.maxY },
    { minX: 5, maxX: 25, minY: 20, maxY: 40 },
    '锚框必须只覆盖主体 —— 这正是不再被路障锥撑大的原因');
  const union = maskBBox(separated, w, h);
  assert.equal(union.maxX, 56, '并集 bbox 仍会把第二物体算进来（旧口径）');
  assert.notEqual(sb.maxX, union.maxX, '主体锚框必须与并集有可见差异，否则本测试没有区分力');
});

// ---------------------------------------------------------------- 2) 60239 深度不再塌陷

test('Phase6B: 60239 雕刻跨度不再被第二个物体压掉（16x8x15 / 16x12x12 / 16x11x14 逐轴 ≥ 0.80）', async () => {
  // 修复前的实测值（保留作对照，不用作断言）：16x8x15 → zSpan 5（0.625），16x12x12 → zSpan 7（0.58）。
  const cases = [
    { dims: { xStuds: 16, zStuds: 8, yPlates: 15 } },
    { dims: { xStuds: 16, zStuds: 12, yPlates: 12 } },
    { dims: { xStuds: 16, zStuds: 11, yPlates: 14 } },
  ];

  // 走真实管线用的那一档票选（`VH_VOTE_SEQUENCE` 的中间档 0.8）：它才是 `vh-diagnose`
  // 实际会选中并交付的候选。严格全票档在六向控制图上本身就会把主体削到 0.58~0.64，
  // 那是**票选**的损失，不是锚框的损失——两者必须分开测，否则测出来的是别人的缺陷。
  const RELAXED_VOTE = 0.8;
  const views = await loadViewMasks(SYN_PHOTOS, SYN_DIR, { anchor: 'subject' });
  assert.ok(views.length >= 4, `60239 六向控制图至少要有 4 个可用视角，实际 ${views.length}`);

  for (const { dims } of cases) {
    const grid = carveVisualHull(views, dims, { align: 'auto', minVoteRatio: RELAXED_VOTE });
    const span = occupiedSpan(grid);
    assert.ok(span, `${JSON.stringify(dims)}: 雕刻必须产出体素`);
    for (const axis of ['xStuds', 'zStuds', 'yPlates']) {
      const ratio = span[axis] / dims[axis];
      assert.ok(
        ratio >= 0.80,
        `${JSON.stringify(dims)}: ${axis} 跨度被削到 ${span[axis]}/${dims[axis]} = ${ratio.toFixed(3)} < 0.80`,
      );
    }
  }
});

test('Phase6B: 主体锚框确实比并集锚框给出更少的多余体积（锚框口径是真实差异，不是安慰剂）', async () => {
  // 为什么需要这条：上一条测「跨度达标」，但如果两种锚框给出同样的结果，
  // 说明本包的修复没有实际作用，上一条会通过得毫无意义。这里钉「口径确实不同」。
  const dims = { xStuds: 16, zStuds: 12, yPlates: 12 };
  const subjectViews = await loadViewMasks(SYN_PHOTOS, SYN_DIR, { anchor: 'subject' });
  const unionViews = await loadViewMasks(SYN_PHOTOS, SYN_DIR, { anchor: 'union' });

  // 锚框本身必须不同：并集把路障锥算进来，主体不。
  const unionBBoxes = unionViews.map((v) => v.bbox);
  const subjectBBoxes = subjectViews.map((v) => v.bbox);
  const bboxDiffers = subjectBBoxes.some((b, i) => {
    const u = unionBBoxes[i];
    return !u || b.minX !== u.minX || b.maxX !== u.maxX || b.minY !== u.minY || b.maxY !== u.maxY;
  });
  assert.ok(bboxDiffers, '60239 的主体锚框必须与并集锚框不同（否则本包的修复无从生效）');

  // 严格档下并集锚框错把路障锥的位置也当成主体范围，票选时只能交代出更碎/更偏的体素。
  const subjectGrid = carveVisualHull(subjectViews, dims, { align: 'auto' });
  const unionGrid = carveVisualHull(unionViews, dims, { align: 'auto' });
  assert.notEqual(
    subjectGrid.count(), unionGrid.count(),
    '两种锚框口径在 60239 上必须给出不同的体素数（相同即说明锚框差异没有传到雕刻）',
  );
});

test('Phase6B: 60239 --part-accurate 端到端产物跨度与声明值一致（不再静默塌陷）', async () => {
  const photoSet = readJSON(SYN_PHOTOS);
  const photoDir = path.join(ROOT, SYN_DIR);
  const baseline = buildBaselineModel(MERGED_CATALOG, { w: 8, d: 8, plates: 15 });

  const cases = [
    { xStuds: 16, zStuds: 12, yPlates: 12 },
    { xStuds: 16, zStuds: 8, yPlates: 15 },
  ];
  for (const dims of cases) {
    const diag = await diagnoseConversion(baseline, MERGED_CATALOG, photoSet, photoDir, {
      noRender: true, partAccurate: true, visualHull: true, dims,
    });
    assert.equal(diag.visualHull.enabled, true, `60239 ${JSON.stringify(dims)} 必须走 Visual Hull：${diag.visualHull.reason}`);
    assert.equal(diag.visualHull.dimsSource, 'command-line', '--dims 必须真的贯通到雕刻网格');

    // ① 雕刻阶段（拟合之前）：占据体素跨度不得塌陷。
    const occSpan = diag.visualHull.selectedOccupiedSpan;
    assert.ok(occSpan, '必须暴露 selectedOccupiedSpan（拟合前的占据跨度）');
    assert.ok(
      occSpan.zStuds / dims.zStuds >= 0.80,
      `${JSON.stringify(dims)}: 雕刻占据 Z 跨度 ${occSpan.zStuds}/${dims.zStuds} `
      + `= ${(occSpan.zStuds / dims.zStuds).toFixed(3)} < 0.80（深度轴被整段削掉）`,
    );

    // ② 拟合之后：产物跨度同样必须回到声明值量级。
    const span = computeModelSpan(diag.visualHull.model, MERGED_CATALOG);
    assert.ok(
      span.zStuds / dims.zStuds >= 0.80,
      `${JSON.stringify(dims)}: 产物 Z 跨度 ${span.zStuds}/${dims.zStuds} = `
      + `${(span.zStuds / dims.zStuds).toFixed(3)} < 0.80`,
    );

    // ③ 结构不得因此变脏：跨度回正不能靠「塞满网格」换取。
    const val = validate(diag.visualHull.model, MERGED_CATALOG, { seamAudit: true });
    assert.equal(val.errors.length, 0, `不得有 validate error: ${JSON.stringify(val.errors.slice(0, 2))}`);
    const structural = (val.warnings || []).filter((w) => [
      'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion',
    ].includes(w.code));
    assert.equal(structural.length, 0, `不得残留结构告警：${JSON.stringify(structural.slice(0, 2))}`);
  }
});

// ---------------------------------------------------------------- 3) 逐轴截断诊断（scale-gate）

test('Phase6B: evaluateScaleGate 逐轴截断诊断能标出单轴被削，但不改变 ok 结论', () => {
  // 60239 修复前的真实数字：声明 16×12×12，产物 14×7×12。
  // 注意：体积比 0.51 < 0.55 已让 ok:false；这里换成「体积比刚好过线」的形态，
  // 专门验证**即使 ok:true 也能看见单轴截断**——那才是这条诊断的存在理由。
  const truncatedButPassing = evaluateScaleGate({
    reconstructed: { xStuds: 16, zStuds: 9.6, yPlates: 12 },
    expected: { xStuds: 16, zStuds: 12, yPlates: 12 },
    // 把逐轴容差放到 25%，让 9.6/12 = 0.80 的误差（20%）不触发容差失败，
    // 只留下「Z 缩到 0.80 < 0.70？不，0.80 > 0.70」——所以再压到 0.65 才真正截断。
    tolerance: 0.35,
  });
  assert.equal(truncatedButPassing.ok, true, `构造前提：本例必须 ok:true，${truncatedButPassing.reasons.join('；')}`);
  assert.equal(truncatedButPassing.depthTruncationWarning, false, '0.80 未低于 0.70，不该报截断');
  assert.deepEqual(truncatedButPassing.truncatedAxes, []);

  const realTruncation = evaluateScaleGate({
    reconstructed: { xStuds: 16, zStuds: 7, yPlates: 12 },
    expected: { xStuds: 16, zStuds: 12, yPlates: 12 },
    // 容差放宽到 50%，使 ±15% 的逐轴口径与体积比都不判失败，只剩截断诊断在说话。
    tolerance: 0.5,
    minVolumeRatio: 0.01,
  });
  assert.equal(realTruncation.ok, true, '构造前提：本例的截断诊断必须在 ok:true 下可见');
  assert.equal(realTruncation.depthTruncationWarning, true, 'Z = 7/12 = 0.583 必须报单轴截断');
  assert.deepEqual(realTruncation.truncatedAxes, ['zStuds'], '只有 Z 轴被截断，X/Y 不得被误报');
  assert.equal(realTruncation.axisSpanRatios.zStuds, 0.5833, '逐轴比必须可读（保留 4 位）');
  assert.equal(realTruncation.axisSpanRatios.xStuds, 1);
  assert.ok(realTruncation.truncationReasons.length >= 1, '截断必须给出可读理由');
  assert.match(realTruncation.truncationReasons[0], /zStuds|深\(Z/, '理由要点名被截断的轴');

  // 截断告警**不得**写进 reasons：那个数组是「为什么没通过」的口径，
  // 混进去会让 `evaluateScaleBundle` 的 ok 与历史结论不一致。
  assert.equal(realTruncation.reasons.length, 0, '截断告警不得污染 reasons（否则 ok 口径被动放宽/收紧）');

  // 默认阈值必须是显式常量而不是散落的魔法数。
  assert.equal(DEFAULT_TRUNCATION_RATIO, 0.70);
  assert.equal(realTruncation.truncationRatio, 0.70, '阈值随结果回传，下游不必 import 常量才能复述口径');
});

test('Phase6B: 截断诊断是纯附加字段——skipped 分支形状一致、历史 ok 结论逐字不变', () => {
  // ① skipped 分支：新增字段必须存在且形状一致（下游不必按分支判 undefined vs null）。
  const skipped = evaluateScaleGate({ reconstructed: null, expected: { xStuds: 10, zStuds: 10, yPlates: 30 } });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.skipped, 'reconstructed-dims-missing');
  assert.equal(skipped.axisSpanRatios, null);
  assert.deepEqual(skipped.truncatedAxes, []);
  assert.equal(skipped.depthTruncationWarning, false);
  assert.deepEqual(skipped.truncationReasons, []);

  // ② 历史口径逐字不变：既有断言用的三组输入，ok / tooSmall / volumeRatio 必须与旧实现同值。
  const bad = evaluateScaleGate({
    reconstructed: { xStuds: 4, zStuds: 4, yPlates: 15 },
    expected: { xStuds: 10, zStuds: 10, yPlates: 30 },
    label: 'built-vs-declared',
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.tooSmall, true);
  assert.ok(bad.volumeRatio < 0.5);

  const ok = evaluateScaleGate({
    reconstructed: { xStuds: 10, zStuds: 10, yPlates: 29 },
    expected: { xStuds: 10, zStuds: 10, yPlates: 30 },
  });
  assert.equal(ok.ok, true, ok.reasons.join('；'));
  assert.equal(ok.depthTruncationWarning, false, '正常的 3.4% 取整误差不该报截断');

  // ③ bundle 层：只汇总、不改 ok。
  const bundle = evaluateScaleBundle({
    built: { xStuds: 16, zStuds: 7, yPlates: 12 },
    declared: { xStuds: 16, zStuds: 12, yPlates: 12 },
    tolerance: 0.5,
    minVolumeRatio: 0.01,
  });
  assert.equal(bundle.ok, true, 'bundle 的 ok 不得因为截断诊断而改变');
  assert.equal(bundle.depthTruncationWarning, true, 'bundle 必须透出截断告警');
  assert.deepEqual(bundle.truncatedAxes, ['zStuds']);
  assert.equal(bundle.truncationRatio, 0.70);
  assert.ok(bundle.truncationReasons.length >= 1);
  assert.ok(typeof bundle.depthTruncationNote === 'string' && bundle.depthTruncationNote.length > 0,
    '置位时必须带一句说明「诊断不等于失败」，否则会被误读成新增门禁');

  // ④ 无锚点时不得凭空报截断。
  const none = evaluateScaleBundle({ built: { xStuds: 16, zStuds: 7, yPlates: 12 } });
  assert.equal(none.ok, true);
  assert.equal(none.depthTruncationWarning, false);
  assert.equal(none.axisSpanRatios, null);
});

// ---------------------------------------------------------------- 4) 零回归（三模型）

test('Phase6B: lantern / cottage / mecha 的雕刻跨度不受主体锚框改动影响', async () => {
  // 这三个模型的掩膜都是单连通分量（实测 components=1），所以主体锚框 ≡ 并集 bbox，
  // 结果必须逐值不变。用「与并集口径雕刻出的体素数完全相等」来钉这条不变式，
  // 比钉具体数字更稳（具体数字会随雕刻算法演进而变）。
  const cases = [
    { name: 'mecha', photos: 'bench/fixtures/mecha.bench.photos.json', dir: 'bench/fixtures/mecha-photos', dims: { xStuds: 12, zStuds: 6, yPlates: 29 } },
    { name: 'cottage', photos: 'bench/fixtures/cottage.bench.photos.json', dir: 'bench/fixtures/cottage-photos', dims: { xStuds: 10, zStuds: 10, yPlates: 30 } },
    { name: 'lantern', photos: 'examples/lantern.photos.gt.json', dir: 'examples/lantern-photos-gt', dims: { xStuds: 10, zStuds: 10, yPlates: 36 } },
  ];

  for (const c of cases) {
    const subjectViews = await loadViewMasks(c.photos, c.dir, { anchor: 'subject' });
    const unionViews = await loadViewMasks(c.photos, c.dir, { anchor: 'union' });
    assert.ok(subjectViews.length >= 2, `${c.name}: 至少 2 个可用视角`);

    // ① 锚框逐值相等（比较数值而非 JSON 字符串——键序不同不代表几何不同）。
    assert.deepEqual(
      subjectViews.map((v) => ({ minX: v.bbox.minX, maxX: v.bbox.maxX, minY: v.bbox.minY, maxY: v.bbox.maxY })),
      unionViews.map((v) => ({ minX: v.bbox.minX, maxX: v.bbox.maxX, minY: v.bbox.minY, maxY: v.bbox.maxY })),
      `${c.name}: 单分量掩膜下主体锚框必须与并集逐值相等`,
    );

    const subjectGrid = carveVisualHull(subjectViews, c.dims, { align: 'auto' });
    const unionGrid = carveVisualHull(unionViews, c.dims, { align: 'auto' });

    // ② 雕刻结果逐值等价。
    assert.equal(
      subjectGrid.count(), unionGrid.count(),
      `${c.name}: 单分量掩膜下主体锚框必须与并集逐值等价（体素数不等即说明锚框被改坏）`,
    );
    assert.deepEqual(occupiedSpan(subjectGrid), occupiedSpan(unionGrid), `${c.name}: 占据跨度必须一致`);
    assert.equal(subjectGrid.carveAudit.views.every((v) => v.alignMode !== 'ndc'), true,
      `${c.name}: 不得退回整幅 ndc（那会把四周背景留白当作主体边界）`);
    // ③ 单分量的审计字段：absorbed 必须等于 components。
    for (const v of subjectGrid.carveAudit.views) {
      assert.equal(v.anchorComponents, 1, `${c.name}/${v.photoId}: 该掩膜应为单连通分量`);
      assert.equal(v.anchorAbsorbed, 1, `${c.name}/${v.photoId}: 单分量必须全量保留`);
    }
  }
});

test('Phase6B: carveAudit 暴露主体锚框 vs 并集的审计字段（深度塌陷可自查）', async () => {
  const views = await loadViewMasks(SYN_PHOTOS, SYN_DIR, { anchor: 'union' });
  const grid = carveVisualHull(views, { xStuds: 16, zStuds: 12, yPlates: 12 }, { align: 'auto' });
  assert.ok(Array.isArray(grid.carveAudit?.views) && grid.carveAudit.views.length >= 4);

  for (const v of grid.carveAudit.views) {
    assert.equal(typeof v.anchorComponents, 'number', `${v.photoId}: anchorComponents 必须是数字`);
    assert.equal(typeof v.anchorAbsorbed, 'number', `${v.photoId}: anchorAbsorbed 必须是数字`);
    assert.ok(v.anchorAbsorbed >= 1 && v.anchorAbsorbed <= v.anchorComponents,
      `${v.photoId}: 吸收数必须在 1..分量数 之间`);
  }
  // 60239 的六向控制图里确实有被排除的第二物体（橙色路障锥）：
  // 至少要有一个视角的 absorbed < components，否则这条审计字段没有观测对象。
  assert.ok(
    grid.carveAudit.views.some((v) => v.anchorAbsorbed < v.anchorComponents),
    '60239 控制图必须能观测到「第二物体被排除在主体锚框外」',
  );
  // 显式传 subject bbox + unionBBox 时，carveAudit.views[].unionBBox 必须被完整保留，不得静默置 null。
  const subjectViews = await loadViewMasks(SYN_PHOTOS, SYN_DIR, { anchor: 'subject' });
  const explicitUnion = subjectViews.map((v) => ({
    ...v,
    unionBBox: { minX: 1, maxX: v.w - 2, minY: 2, maxY: v.h - 3 },
  }));
  const explicitGrid = carveVisualHull(explicitUnion, { xStuds: 16, zStuds: 12, yPlates: 12 }, { align: 'auto' });
  for (let i = 0; i < explicitGrid.carveAudit.views.length; i++) {
    assert.deepEqual(
      explicitGrid.carveAudit.views[i].unionBBox,
      explicitUnion[i].unionBBox,
      `显式传入 bbox 与 unionBBox 时不得把 carveAudit.views[${i}].unionBBox 置空`,
    );
  }
});
