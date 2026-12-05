# 自动复原绝对尺度修复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 修复多角度照片自动复原中 X 恒为默认基准、斜视污染 aspect、Visual Hull 全票雕刻与拟合削边导致的绝对尺度偏差，并让尺度 gate 在 CLI、photo-loop、优化快照与冻结基准中真实生效。

**Architecture:** 将照片姿态分类与 aspect 聚合抽成纯函数；将 Visual Hull 候选选择抽成确定性策略；在诊断层按严格 → 0.8 → 0.6 自适应雕刻并选择不恶化结构校验的最佳尺度候选；最后把产物 bbox 与声明/真值尺寸接入现有 scale gate。全程不改 diff 公式，不做后处理坐标缩放。

**Tech Stack:** Node.js 22、ES Modules、node:test、现有 BrickKit CLI/photo-loop/bench、`@napi-rs/canvas` 与 Playwright（仅在既有照片诊断链路中使用）。

---

## File Structure

- Create: `src/core/convert/photo-aspects.js` — 轴向/斜视分类与顺序无关 aspect 聚合。
- Create: `src/core/convert/vh-scale-policy.js` — Visual Hull 候选尺度误差与选择策略。
- Modify: `src/core/photo-convert.js` — 消费照片分类/aspect 聚合，保留诊断字段。
- Modify: `src/core/visual-hull.js` — `align:'auto'`、雕刻审计、薄层/重铺顺序、span 不变式。
- Modify: `src/core/convert/vh-diagnose.js` — 自适应票选、候选拟合/校验/选择。
- Modify: `src/core/convert/scale-gate.js` — 增加组合 gate，统一 CLI 与 photo-loop 口径。
- Modify: `cli/brickkit.mjs` — `--expected-dims`、产物 bbox 与 `scaleGate` 回包/退出码。
- Modify: `tools/photo-loop/gates.mjs` — 尺度进入 loop state 与 export gate。
- Modify: `tools/photo-loop/stages.mjs` — validate/diff 阶段对已有模型执行尺度验收。
- Modify: `tools/photo-optimize.mjs` — 尺度锚进入优化快照。
- Modify: `bench/run-photo-benchmark.mjs` — 绑定 `scale-gate.js` 并执行 `expectation.scale`。
- Modify: `bench/manifests/{lantern-gt,cottage,mecha}.v1.json` — 增加尺度绑定与真值期望。
- Create: `test/photo-aspects.test.mjs`
- Create: `test/visual-hull-scale-policy.test.mjs`
- Modify: `test/scaffold-absolute-scale.test.mjs`
- Modify: `test/visual-hull-contract.test.mjs`

## Verified Reference Dimensions

实施时以仓库模型实测为准：

- `examples/lantern.reconstructed.v10.brick.json`: `10×10×36`
- `examples/cottage.brick.json`: `8×8×29`
- `examples/mecha.brick.json`: `12×6×29`

机甲文档里历史出现的 `8×4×20` 不是绑定模型真值，不得写成验收标准。

---

### Task 1: 照片轴向分类与顺序无关 aspect 聚合

**Files:**
- Create: `src/core/convert/photo-aspects.js`
- Create: `test/photo-aspects.test.mjs`
- Modify: `src/core/photo-convert.js:31-136`

- [ ] **Step 1: Write the failing test**

```js
// test/photo-aspects.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyAspectPose, aggregatePhotoAspects } from '../src/core/convert/photo-aspects.js';

const item = (id, aspect, poseClass, extra = {}) => ({
  photo: { id }, aspect, poseClass, isClipped: false, maskInfo: { degraded: false }, ...extra,
});

test('45°/135° 斜视不得归入 front/side', () => {
  assert.equal(classifyAspectPose({ azimuth: 45, elevation: 0 }), 'oblique');
  assert.equal(classifyAspectPose({ azimuth: 135, elevation: 0 }), 'oblique');
  assert.equal(classifyAspectPose({ azimuth: 0, elevation: 0 }), 'front');
  assert.equal(classifyAspectPose({ azimuth: 90, elevation: 0 }), 'side');
  assert.equal(classifyAspectPose({ azimuth: 0, elevation: 88 }), 'top');
  assert.equal(classifyAspectPose({ azimuth: 0, elevation: -88 }), 'bottom');
});

test('同组 aspect 取中位数，结果与照片顺序无关', () => {
  const a = [item('a', 0.60, 'front'), item('b', 0.65, 'front'), item('c', 0.90, 'front')];
  const b = [a[2], a[0], a[1]];
  const x = aggregatePhotoAspects({ frontPhotos: a });
  const y = aggregatePhotoAspects({ frontPhotos: b });
  assert.equal(x.targetXY, 0.65);
  assert.deepEqual(x, y);
  assert.equal(x.sources.xy.count, 3);
});

test('无轴向照片时允许斜视降级，但 source 必须显式标记', () => {
  const r = aggregatePhotoAspects({ obliquePhotos: [item('o', 0.7, 'oblique')] });
  assert.equal(r.targetXY, 0.7);
  assert.equal(r.sources.xy.source, 'oblique-fallback');
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/photo-aspects.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND` for `src/core/convert/photo-aspects.js`.

- [ ] **Step 3: Write minimal implementation**

```js
// src/core/convert/photo-aspects.js
import { angDist } from './subject.js';

export const AXIAL_TOLERANCE_DEG = 25;

export function classifyAspectPose({ azimuth = 0, elevation = 0 } = {}) {
  const az = Number(azimuth);
  const el = Number(elevation);
  if (Math.abs(el) >= 70) return el < 0 ? 'bottom' : 'top';
  if (angDist(az, 0) <= AXIAL_TOLERANCE_DEG || angDist(az, 180) <= AXIAL_TOLERANCE_DEG) return 'front';
  if (angDist(az, 90) <= AXIAL_TOLERANCE_DEG || angDist(az, 270) <= AXIAL_TOLERANCE_DEG) return 'side';
  return 'oblique';
}

const median = (values) => {
  const a = [...values].sort((x, y) => x - y);
  const m = Math.floor(a.length / 2);
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
};

const photoKey = (it) => String(it?.photo?.id ?? it?.photo?.file ?? '');

export function summarizeAspectGroup(list, { allowOblique = false } = {}) {
  const valid = (Array.isArray(list) ? list : []).filter((it) =>
    Number.isFinite(it?.aspect) && it.aspect > 0 && (allowOblique || it.poseClass !== 'oblique'));
  if (!valid.length) return null;
  const clean = valid.filter((it) => !it.isClipped && !it.maskInfo?.degraded);
  const pool = (clean.length ? clean : valid).slice().sort((a, b) => photoKey(a).localeCompare(photoKey(b)));
  const values = pool.map((it) => it.aspect);
  const aspect = +median(values).toFixed(3);
  const spread = +(Math.max(...values) - Math.min(...values)).toFixed(3);
  return {
    aspect,
    photoId: pool[Math.floor(pool.length / 2)].photo.id,
    count: pool.length,
    spread,
    source: pool.some((it) => it.poseClass === 'oblique') ? 'oblique-fallback' : 'axial',
  };
}

export function aggregatePhotoAspects({ frontPhotos = [], sidePhotos = [], topPhotos = [], obliquePhotos = [] } = {}) {
  const sources = {};
  const targetXY = summarizeAspectGroup(frontPhotos) || summarizeAspectGroup(obliquePhotos, { allowOblique: true });
  const targetZY = summarizeAspectGroup(sidePhotos) || summarizeAspectGroup(obliquePhotos, { allowOblique: true });
  const targetXZ = summarizeAspectGroup(topPhotos);
  if (targetXY) sources.xy = { photoId: targetXY.photoId, count: targetXY.count, spread: targetXY.spread, source: targetXY.source };
  if (targetZY) sources.zy = { photoId: targetZY.photoId, count: targetZY.count, spread: targetZY.spread, source: targetZY.source };
  if (targetXZ) sources.xz = { photoId: targetXZ.photoId, count: targetXZ.count, spread: targetXZ.spread, source: targetXZ.source };
  return {
    ...(targetXY ? { targetXY: targetXY.aspect } : {}),
    ...(targetZY ? { targetZY: targetZY.aspect } : {}),
    ...(targetXZ ? { targetXZ: targetXZ.aspect } : {}),
    sources,
  };
}
```

- [ ] **Step 4: Integrate into diagnoseConversion**

在 `src/core/photo-convert.js` 顶部加入：

```js
import { classifyAspectPose, aggregatePhotoAspects } from './convert/photo-aspects.js';
```

将 `frontPhotos/sidePhotos/topPhotos` 初始化改为同时创建 `obliquePhotos`：

```js
const frontPhotos = [];
const sidePhotos = [];
const topPhotos = [];
const obliquePhotos = [];
```

在构造 `item` 后替换原分类分支：

```js
const poseClass = classifyAspectPose({ azimuth: az, elevation: el });
const item = { photo: p, maskInfo, rawMaskInfo, appliedRot90, isClipped, aspect, bw, bh, poseClass };
if (poseClass === 'top' || poseClass === 'bottom') topPhotos.push(item);
else if (poseClass === 'front') frontPhotos.push(item);
else if (poseClass === 'side') sidePhotos.push(item);
else obliquePhotos.push(item);
```

将 `pickBestAspect` 排序后再选，消除顺序依赖：

```js
const photoKey = (it) => String(it.photo.id ?? it.photo.file ?? '');
const pickBestAspect = (list) => {
  const sorted = list.slice().sort((a, b) => photoKey(a).localeCompare(photoKey(b)));
  const unclipped = sorted.filter((it) => !it.isClipped && !it.maskInfo.degraded);
  return unclipped[0] || sorted.find((it) => !it.isClipped) || sorted[0] || null;
};
```

用聚合结果替换 `targetXY/targetZY/targetXZ` 的手写赋值：

```js
const aggregated = aggregatePhotoAspects({ frontPhotos, sidePhotos, topPhotos, obliquePhotos });
Object.assign(photoAspects, aggregated);
const bestFront = pickBestAspect(frontPhotos);
const bestSide = pickBestAspect(sidePhotos);
const bestTop = pickBestAspect(topPhotos);
```

- [ ] **Step 5: Run tests**

Run: `node --test test/photo-aspects.test.mjs test/scaffold-absolute-scale.test.mjs`
Expected: PASS. 既有灯笼 `repass` 测试仍通过，但 aspect 来源字段变为确定性统计。

- [ ] **Step 6: Commit (only after user authorization)**

```bash
git add src/core/convert/photo-aspects.js src/core/photo-convert.js test/photo-aspects.test.mjs
git commit -m "fix(convert): make photo aspect aggregation deterministic"
```

---

### Task 2: Visual Hull 尺度候选策略

**Files:**
- Create: `src/core/convert/vh-scale-policy.js`
- Create: `test/visual-hull-scale-policy.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
// test/visual-hull-scale-policy.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseVisualHullCandidate, spanScaleError } from '../src/core/convert/vh-scale-policy.js';

const candidate = (order, span, errors, warnings, voxelCount) => ({
  order, span, voxelCount, validation: { errors, structuralTotal: warnings },
});

test('spanScaleError 取三轴最大相对误差', () => {
  assert.equal(spanScaleError({ xStuds: 8, zStuds: 4, yPlates: 20 }, { xStuds: 8, zStuds: 6, yPlates: 29 }), 9 / 29);
});

test('严格票选过小时选择尺度更好的放宽候选', () => {
  const target = { xStuds: 8, zStuds: 6, yPlates: 29 };
  const strict = candidate(0, { xStuds: 4, zStuds: 4, yPlates: 17 }, 0, 0, 222);
  const relaxed = candidate(1, { xStuds: 8, zStuds: 6, yPlates: 20 }, 0, 0, 388);
  assert.equal(chooseVisualHullCandidate([strict, relaxed], target), relaxed);
});

test('放宽候选引入结构 warning 时不得覆盖严格候选', () => {
  const target = { xStuds: 8, zStuds: 6, yPlates: 29 };
  const strict = candidate(0, { xStuds: 4, zStuds: 4, yPlates: 17 }, 0, 0, 222);
  const relaxed = candidate(1, { xStuds: 8, zStuds: 6, yPlates: 20 }, 0, 2, 388);
  assert.equal(chooseVisualHullCandidate([strict, relaxed], target), strict);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/visual-hull-scale-policy.test.mjs`
Expected: FAIL with `ERR_MODULE_NOT_FOUND`.

- [ ] **Step 3: Write minimal implementation**

```js
// src/core/convert/vh-scale-policy.js
export const VH_VOTE_SEQUENCE = Object.freeze([null, 0.8, 0.6]);

export function spanScaleError(span, target) {
  if (!span || !target) return Number.POSITIVE_INFINITY;
  const keys = ['xStuds', 'zStuds', 'yPlates'];
  return Math.max(...keys.map((k) => Math.abs(Number(span[k]) - Number(target[k])) / Math.max(1e-9, Number(target[k]))));
}

export function chooseVisualHullCandidate(candidates, target) {
  const valid = (Array.isArray(candidates) ? candidates : []).filter((c) => c && c.span && c.fitResult?.parts?.length);
  if (!valid.length) return null;
  const ranked = valid.slice().sort((a, b) => {
    const ae = a.validation?.errors ?? 0;
    const be = b.validation?.errors ?? 0;
    if (ae !== be) return ae - be;
    const aw = a.validation?.structuralTotal ?? 0;
    const bw = b.validation?.structuralTotal ?? 0;
    if (aw !== bw) return aw - bw;
    const as = spanScaleError(a.span, target);
    const bs = spanScaleError(b.span, target);
    if (as !== bs) return as - bs;
    return a.order - b.order;
  });
  return ranked[0];
}
```

- [ ] **Step 4: Run tests**

Run: `node --test test/visual-hull-scale-policy.test.mjs`
Expected: 3/3 PASS.

- [ ] **Step 5: Commit (only after user authorization)**

```bash
git add src/core/convert/vh-scale-policy.js test/visual-hull-scale-policy.test.mjs
git commit -m "feat(convert): add deterministic visual hull scale policy"
```

---

### Task 3: 自适应雕刻与 align:auto

**Files:**
- Modify: `src/core/visual-hull.js:806-955`
- Modify: `src/core/convert/vh-diagnose.js:128-198`
- Modify: `test/visual-hull-contract.test.mjs`

- [ ] **Step 1: Write the failing integration test**

在 `test/visual-hull-contract.test.mjs` 增加：

```js
import { diagnoseConversion, buildBaselineModel } from '../src/core/photo-convert.js';
import { mergeCatalogParts } from '../src/core/core.js';
import { computeModelSpan } from '../src/core/convert/layer-profile.js';
import { evaluateScaleGate } from '../src/core/convert/scale-gate.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('mecha 5 视角：自适应票选不得把 X=12 削成 4', async () => {
  const cat = { parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts-ldraw.json'), 'utf8')).parts,
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts,
  ) };
  const photoSet = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/fixtures/mecha.bench.photos.json'), 'utf8'));
  const baseline = buildBaselineModel(cat, { w: 12, d: 6, plates: 29 });
  const diag = await diagnoseConversion(
    baseline,
    cat,
    photoSet,
    path.join(ROOT, 'bench/fixtures/mecha-photos'),
    { noRender: true, dims: { xStuds: 12, zStuds: 6, yPlates: 29 }, visualHull: true },
  );
  assert.equal(diag.visualHull.enabled, true);
  assert.ok(Array.isArray(diag.visualHull.carveAttempts));
  assert.ok(diag.visualHull.carveAttempts.length >= 1);
  const span = computeModelSpan({ parts: diag.visualHull.parts }, cat);
  const gate = evaluateScaleGate({ reconstructed: span, expected: { xStuds: 12, zStuds: 6, yPlates: 29 } });
  assert.equal(gate.ok, true, `mecha VH span ${span.xStuds}×${span.zStuds}×${span.yPlates}: ${gate.reasons.join('；')}`);
});
```

注意：若该测试文件没有共享 catalog，则使用与 `test/scaffold-absolute-scale.test.mjs` 相同的 `mergeCatalogParts` 初始化方式。

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/visual-hull-contract.test.mjs`
Expected: FAIL，`carveAttempts` 缺失或 mecha span gate 为 false。

- [ ] **Step 3: Add align:auto to carveVisualHull**

在 `src/core/visual-hull.js` 的 `views = viewMasks.map(...)` 中，为每个 view 增加对齐模式：

```js
const bboxAspect = (bbox.maxX - bbox.minX + 1) / Math.max(1, bbox.maxY - bbox.minY + 1);
const projAspect = (cam.maxXc - cam.minXc) / Math.max(1e-6, cam.maxYc - cam.minYc);
const aspectMismatch = Math.abs(Math.log(Math.max(1e-6, bboxAspect) / Math.max(1e-6, projAspect)));
const alignMode = align === 'auto' ? (aspectMismatch <= Math.log(1.1) ? 'bbox' : 'ndc') : align;
return { az, el, roll, mask: activeMask, w: v.w, h: v.h, bbox, cam, alignMode, aspectMismatch };
```

将投影分支改为读取 `view.alignMode`：

```js
const { cam, mask, w, h, bbox, colorImg, alignMode } = view;
// ...
if (alignMode === 'bbox' && bbox && bbox.maxX > bbox.minX && bbox.maxY > bbox.minY) {
  // 原 bbox 分支
} else {
  // 原 ndc 分支
}
```

在 `return grid` 前附加审计：

```js
grid.carveAudit = {
  minVoteRatio,
  align,
  views: views.map((v) => ({
    az: v.az, el: v.el, roll: v.roll, alignMode: v.alignMode,
    aspectMismatch: +v.aspectMismatch.toFixed(4),
  })),
};
return grid;
```

- [ ] **Step 4: Add adaptive candidate loop in vh-diagnose.js**

在文件顶部加入：

```js
import { computeModelSpan } from './layer-profile.js';
import { validate } from '../core.js';
import { VH_VOTE_SEQUENCE, chooseVisualHullCandidate, spanScaleError } from './vh-scale-policy.js';
```

将原单次 `carveVisualHull` + `fitHullToParts` 块替换为：

```js
const vhDims = { ...carveDims };
const attempts = [];
for (const voteRatio of VH_VOTE_SEQUENCE) {
  const vhGrid = carveVisualHull(viewMasks, vhDims, {
    align: 'auto',
    ...(voteRatio == null ? {} : { minVoteRatio: voteRatio }),
  });
  const voxelCount = vhGrid.count();
  if (voxelCount === 0) continue;
  try {
    const fitResult = fitHullToParts(vhGrid, {
      catalog,
      name: model?.meta?.name || 'Visual Hull Model',
      useSlopes: opts.useSlopes !== false,
      ...(opts.bom ? { bom: opts.bom } : {}),
      ...(opts.edgeGuided ? { edgeGuided: true } : {}),
      ...(opts.edgeGradient ? { edgeGradient: opts.edgeGradient } : {}),
      ...(opts.edgeGuided ? {
        photoViews: usableViewRecords.map((r) => ({
          rgba: r.orientedMask.rgba, mask: r.cleanedMask,
          width: r.orientedMask.w, height: r.orientedMask.h,
          azimuth: r.it.adoptedPose.az, elevation: r.it.adoptedPose.el,
        })),
      } : {}),
    });
    const span = computeModelSpan(fitResult.model, catalog);
    const report = validate(fitResult.model, catalog, { seamAudit: true });
    const structuralCodes = new Set(['seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud', 'stud-intrusion']);
    const structuralTotal = report.warnings.filter((w) => structuralCodes.has(w.code)).length;
    attempts.push({
      order: attempts.length,
      voteRatio: voteRatio ?? vhGrid.carveAudit?.minVoteRatio ?? null,
      voxelCount,
      span,
      fitResult,
      validation: { errors: report.errors.length, structuralTotal },
      audit: vhGrid.carveAudit,
    });
    if (report.errors.length === 0 && structuralTotal === 0 && spanScaleError(span, vhDims) <= 0.05) break;
  } catch (err) {
    attempts.push({
      order: attempts.length, voteRatio, voxelCount, span: null, fitResult: null,
      validation: { errors: 1, structuralTotal: 0 }, error: String(err?.message || err),
      audit: vhGrid.carveAudit,
    });
  }
}
const chosen = chooseVisualHullCandidate(attempts, vhDims);
if (!chosen?.fitResult) throw new Error('all-visual-hull-candidates-failed');
const vhGrid = chosen.fitResult.grid || null;
const fitResult = chosen.fitResult;
const fitStats = fitResult.stats;
```

注意：`fitHullToParts` 当前不返回 grid。若需要保留 grid，可在返回对象中加入 `grid: voxelGrid`；否则将 `chosen.audit` 与 `chosen.voxelCount` 存入诊断，`grid` 字段设为 `null`，下游 `planScaffold` 已优先消费 `parts/model`，不依赖 grid。

将 `visualHull` 的赋值改为包含候选审计：

```js
visualHull = {
  enabled: true,
  strategyUsed: 'visual-hull',
  degraded: viewAnalysis.degraded,
  reason: viewAnalysis.reason,
  usableViews: usableViewRecords.map((r) => r.audit),
  droppedViews: viewAnalysis.droppedViews,
  viewCoverage: viewAnalysis.viewCoverage,
  voxelCount: chosen.voxelCount,
  count: chosen.voxelCount,
  fillRatio: chosen.fitResult.stats?.totalVoxels ? chosen.voxelCount / (vhDims.xStuds * vhDims.yPlates * vhDims.zStuds) : 0,
  fitStats,
  parts: fitResult.parts,
  courses: fitResult.courses,
  model: fitResult.model,
  fitFailed: null,
  grid: vhGrid,
  dims: vhDims,
  dimsSource: carveDimsSource,
  carveAttempts: attempts.map((a) => ({
    order: a.order, voteRatio: a.voteRatio, voxelCount: a.voxelCount,
    span: a.span, validation: a.validation, error: a.error ?? null, audit: a.audit,
  })),
  selectedAttempt: chosen.order,
};
```

- [ ] **Step 5: Run tests**

Run: `node --test test/visual-hull-scale-policy.test.mjs test/visual-hull-contract.test.mjs test/scaffold-absolute-scale.test.mjs`
Expected: PASS。mecha 的 X 不再因 top 单视图错位被整条删除。

- [ ] **Step 6: Commit (only after user authorization)**

```bash
git add src/core/visual-hull.js src/core/convert/vh-diagnose.js test/visual-hull-contract.test.mjs
git commit -m "fix(visual-hull): adapt vote threshold and alignment to scale"
```

---

### Task 4: 薄层保留、重铺顺序与 span 不变式

**Files:**
- Modify: `src/core/visual-hull.js:2145-2387`
- Modify: `test/visual-hull-contract.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
test('fitHullToParts 暴露产物 span 与雕刻目标的不变式', () => {
  // 测试文件顶部需已从 ../src/core/visual-hull.js 导入 VoxelGrid。
  const grid = new VoxelGrid({ xStuds: 4, yPlates: 6, zStuds: 4 });
  for (let y = 0; y < 6; y++) for (let z = 0; z < 4; z++) for (let x = 0; x < 4; x++) grid.set(x, y, z, 1);
  const fitted = fitHullToParts(grid, { catalog, name: 'span-invariant' });
  assert.ok(fitted.stats.spanInvariant);
  assert.deepEqual(fitted.stats.spanInvariant.built, { xStuds: 4, zStuds: 4, yPlates: 6 });
  assert.equal(fitted.stats.spanInvariant.ok, true);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/visual-hull-contract.test.mjs`
Expected: FAIL with `fitted.stats.spanInvariant` undefined.

- [ ] **Step 3: Implement reseat-before-repair and spanInvariant**

在 `src/core/visual-hull.js` 顶部加入：

```js
import { evaluateScaleGate } from './convert/scale-gate.js';
import { computeModelSpan } from './convert/layer-profile.js';
```

将修补块替换为：

```js
const reseatOpts = {
  X, Z, yPlates: Y, colorBuf, defaultColor, edgeGuided, externalEdgeGuide,
  bomInitial, bomAllowedParts: bomInitial ? new Set(bomInitial.keys()) : null, partStatus,
};
const reseatedFirst = opts.reseatDetachedLayers !== false
  ? reseatDetachedLayers(parts, cat, voxelGrid, reseatOpts)
  : parts;
const repairedParts = opts.repair === false
  ? reseatedFirst
  : repairModelSeamsAndConnectivity(reseatedFirst, cat, { bomAllowedParts: bomInitial ? new Set(bomInitial.keys()) : null });
const finalParts = opts.repair !== false && opts.reseatDetachedLayers !== false
  ? reseatDetachedLayers(repairedParts, cat, voxelGrid, reseatOpts)
  : repairedParts;
```

在 `stats` 中加入：

```js
const builtSpan = computeModelSpan({ parts: finalParts }, cat);
const targetSpan = { xStuds: X, zStuds: Z, yPlates: Y };
const spanGate = evaluateScaleGate({ label: 'visual-hull-span', reconstructed: builtSpan, expected: targetSpan });
const stats = {
  totalVoxels: voxelGrid.count(),
  totalParts: finalParts.length,
  brickCount: finalBricks,
  plateCount: finalPlates,
  slopeCount: finalSlopes,
  edgeGuided,
  spanInvariant: {
    built: { xStuds: builtSpan.xStuds, zStuds: builtSpan.zStuds, yPlates: builtSpan.yPlates },
    target: targetSpan,
    ok: spanGate.ok,
    reasons: spanGate.reasons,
  },
  ...(bomUsage ? { bomUsage } : {}),
};
```

- [ ] **Step 4: Run tests**

Run: `node --test test/visual-hull-contract.test.mjs test/scaffold-absolute-scale.test.mjs`
Expected: PASS。若既有夹具因重铺顺序产生合法差异，只更新有实测解释的断言，不放宽尺度门禁。

- [ ] **Step 5: Commit (only after user authorization)**

```bash
git add src/core/visual-hull.js test/visual-hull-contract.test.mjs
git commit -m "fix(visual-hull): preserve thin layers and report span invariant"
```

---

### Task 5: 组合 scale gate 与 CLI 贯通

**Files:**
- Modify: `src/core/convert/scale-gate.js`
- Modify: `tools/photo-loop/gates.mjs:133-164`
- Modify: `cli/brickkit.mjs:1077-1137,1290-1316`
- Modify: `test/scaffold-absolute-scale.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
test('CLI scaffold 回包 scaleGate：产物偏小即 exit 1', () => {
  const script = path.join(TMP, 'gen-scale-fail.mjs');
  const r = runBrickkit('scaffold', [
    '--photos', COTTAGE_PHOTOS, '--dir', COTTAGE_DIR,
    '--dims', '10x10x30', '--expected-dims', '12x12x36',
    '-o', script,
  ], { timeout: 120000 });
  assert.equal(r.status, 1, r.stderr || r.stdout);
  assert.equal(r.json.scaleGate.available, true);
  assert.equal(r.json.scaleGate.ok, false);
  assert.equal(r.json.scalePassed, false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `node --test test/scaffold-absolute-scale.test.mjs`
Expected: FAIL，CLI 不识别 `--expected-dims` 或仍返回 0。

- [ ] **Step 3: Add evaluateScaleBundle**

在 `src/core/convert/scale-gate.js` 末尾加入：

```js
export function evaluateScaleBundle({ built = null, declared = null, expected = null, tolerance, minVolumeRatio } = {}) {
  const checks = [];
  const reasons = [];
  const run = (label, exp) => {
    if (!exp) return;
    const check = evaluateScaleGate({ label, reconstructed: built, expected: exp, tolerance, minVolumeRatio });
    checks.push(check);
    if (check.skipped) reasons.push(`${label}：量纲验收未执行（${check.skipped}）`);
    else if (!check.ok) for (const reason of check.reasons) reasons.push(`${label}：${reason}`);
  };
  run('built-vs-declared', declared);
  run('built-vs-expected', expected);
  const available = checks.some((c) => !c.skipped);
  return {
    ok: reasons.length === 0,
    available,
    built: normalizeDims(built),
    declared: normalizeDims(declared),
    expected: normalizeDims(expected),
    checks,
    reasons,
    ...(available ? {} : { note: '没有可比对的声明/期望尺寸：本次未执行量纲验收（不等于通过）' }),
  };
}
```

将 `tools/photo-loop/gates.mjs` 的 `evaluateScale` 改为委托：

```js
import { evaluateScaleBundle } from '../../src/core/convert/scale-gate.js';
export function evaluateScale(options = {}) { return evaluateScaleBundle(options); }
```

- [ ] **Step 4: Wire CLI flag and output**

在 CLI 帮助中加入 `--expected-dims`。在 scaffold 参数解析处加入：

```js
const expectedDimsFlag = flag('expected-dims');
let expectedDims = null;
if (expectedDimsFlag !== undefined && expectedDimsFlag !== false) {
  expectedDims = parseDimsOverride(expectedDimsFlag);
  if (!expectedDims) fail('--expected-dims 格式非法：应为 WxDxH，且每轴 ≥ 2');
}
```

确保 CLI 已导入 `parseDimsOverride`；若没有，在文件顶部加入：

```js
import { parseDimsOverride, evaluateScaleBundle } from '../src/core/convert/scale-gate.js';
```

在生成 `planInfo` 后、`out(...)` 前加入：

```js
const vhParts = diag.visualHull?.parts;
const builtDims = Array.isArray(vhParts) && vhParts.length
  ? (() => {
      const span = computeModelSpan({ parts: vhParts }, cat);
      return { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates };
    })()
  : null;
const scaleGate = evaluateScaleBundle({ built: builtDims, declared: dims, expected: expectedDims });
const scalePassed = scaleGate.available && scaleGate.ok;
```

在回包中加入：

```js
scaleGate,
scalePassed,
```

并在 `out(...)` 后设置：

```js
process.exitCode = scaleGate.ok ? 0 : 1;
```

- [ ] **Step 5: Run tests**

Run: `node --test test/scaffold-absolute-scale.test.mjs`
Expected: PASS。无锚时 `available:false` 不冒充通过；有锚且产物偏小时 exit 1。

- [ ] **Step 6: Commit (only after user authorization)**

```bash
git add src/core/convert/scale-gate.js tools/photo-loop/gates.mjs cli/brickkit.mjs test/scaffold-absolute-scale.test.mjs
git commit -m "feat(cli): expose scaffold scale gate and expected dimensions"
```

---

### Task 6: photo-loop、优化快照与基准绑定

**Files:**
- Modify: `tools/photo-loop/stages.mjs:300-327`
- Modify: `tools/photo-loop/gates.mjs:170-208,394-437`
- Modify: `tools/photo-optimize.mjs:225-243`
- Modify: `bench/run-photo-benchmark.mjs:114-123,1020-1032`
- Modify: `bench/manifests/{lantern-gt,cottage,mecha}.v1.json`
- Modify: `test/photo-loop-delivery.test.mjs`
- Modify: `test/photo-benchmark.test.mjs`

- [ ] **Step 1: Write failing tests**

```js
// test/photo-loop-delivery.test.mjs
test('export gate 拒绝 available=true 且 scale.ok=false 的模型', () => {
  const gate = evaluateExportGate({
    pose: { passed: true }, modelPresent: true, reconstruction: 'real',
    validateRun: { runId: 'v' }, diffRun: { runId: 'd' },
    validation: { ok: true }, diff: { ok: true, validPhotoIds: [], missingPhotoIds: [] },
    bindings: { modelSha: 'a', photoHash: 'b' },
    scale: { available: true, ok: false, reasons: ['X 偏小'] },
  });
  assert.equal(gate.passed, false);
  assert.ok(gate.reasons.some((r) => r.includes('尺度')));
});
```

```js
// test/photo-benchmark.test.mjs
test('manifest 必须绑定 scale-gate 源码', () => {
  const manifest = JSON.parse(fs.readFileSync('bench/manifests/mecha.v1.json', 'utf8'));
  assert.ok(manifest.code.scaleGate);
  assert.equal(manifest.code.scaleGate.path, 'src/core/convert/scale-gate.js');
  assert.deepEqual(manifest.expectation.scale.expected, { xStuds: 12, zStuds: 6, yPlates: 29 });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test test/photo-loop-delivery.test.mjs test/photo-benchmark.test.mjs`
Expected: FAIL。

- [ ] **Step 3: Implement photo-loop scale stage**

在 `stageValidate` 的 `evaluation` 计算后加入：

```js
const builtDims = (() => {
  try {
    const model = readJsonSafe(ctx.modelFile);
    const span = computeModelSpan(model, loadLoopCatalog(ctx.repoRoot));
    return { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates };
  } catch { return null; }
})();
const scale = evaluateScale({ built: builtDims, expected: ctx.opts.expectedDims ?? null });
const scaleFile = path.join(dir, 'scale.json');
writeJsonAtomic(scaleFile, { generatedAt: nowIso(), scale });
```

返回对象加入 `scale` 与 `scale.json` output。若 `scale.available && !scale.ok`，返回 `status:'failed', code:'scale-mismatch'`。

在 `evaluateExportGate` 参数中加入 `scale = null`，并加入：

```js
if (scale?.available && scale.ok === false) {
  reasons.push(`尺度验收未通过：${(scale.reasons || []).join('；')}`);
}
```

在 `deriveLoopState` 参数中加入 `scale = null`，在 diff 判断后加入：

```js
if (scale?.available && scale.ok === false) return { state: 'scale-failed', reasons: scale.reasons };
```

- [ ] **Step 4: Bind scale into optimization snapshot**

在 `tools/photo-optimize.mjs` 的 `buildOptimizationSnapshot` 调用中加入：

```js
scale: ctx.opts.expectedDims
  ? { expected: ctx.opts.expectedDims, source: 'expected-dims' }
  : null,
```

- [ ] **Step 5: Bind and execute scale in benchmark**

在 `REQUIRED_BINDING_TRAILS.fixed` 加入 `'code.scaleGate'`。

在 `validate.positive` stage 中，validate 之后加入：

```js
const scaleExp = manifest.expectation.scale;
if (scaleExp?.expected) {
  const span = computeModelSpan(model, cat);
  const scale = evaluateScaleGate({
    label: 'bench-model-scale',
    reconstructed: { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates },
    expected: scaleExp.expected,
    tolerance: scaleExp.tolerance,
    minVolumeRatio: scaleExp.minVolumeRatio,
  });
  push(s, 'scale.ok', scale.ok, true, scale);
}
```

在 `validateManifestShape` 中加入：

```js
if (!m.expectation?.scale?.expected) bad('expectation.scale.expected 缺失');
```

三份 manifest 的 `code` 增加：

```json
"scaleGate": {
  "path": "src/core/convert/scale-gate.js",
  "blob": "<freeze 时计算>",
  "bytes": 0
}
```

`expectation` 增加：

```json
"scale": {
  "expected": { "xStuds": 10, "zStuds": 10, "yPlates": 36 },
  "tolerance": 0.15,
  "minVolumeRatio": 0.55
}
```

cottage 使用 `8×8×29`，mecha 使用 `12×6×29`，lantern 使用 `10×10×36`。

- [ ] **Step 6: Run focused tests**

Run: `node --test test/photo-loop-delivery.test.mjs test/photo-benchmark.test.mjs test/scaffold-absolute-scale.test.mjs`
Expected: 此时 `photo-benchmark` 可能因新绑定未 freeze 而失败；先继续下一步。

- [ ] **Step 7: Freeze bindings after all source changes**

Run:

```bash
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --freeze --runs-dir out/_scale_freeze
node bench/run-photo-benchmark.mjs --manifest bench/manifests/cottage.v1.json --freeze --runs-dir out/_scale_freeze
node bench/run-photo-benchmark.mjs --manifest bench/manifests/mecha.v1.json --freeze --runs-dir out/_scale_freeze
```

Expected: 只重算 `code.scaleGate` 等绑定，不修改 expectation/gateProbes/negatives。

- [ ] **Step 8: Run full verification**

```bash
npm run test:all
node bench/run-photo-benchmark.mjs --manifest bench/manifests/lantern-gt.v1.json --runs-dir out/_scale_verify
node bench/run-photo-benchmark.mjs --manifest bench/manifests/cottage.v1.json --runs-dir out/_scale_verify
node bench/run-photo-benchmark.mjs --manifest bench/manifests/mecha.v1.json --runs-dir out/_scale_verify
```

Expected: 全量测试通过；三份基准 `bench-passed`，且新增 `scale.ok` 通过。

- [ ] **Step 9: Commit (only after user authorization)**

```bash
git add tools/photo-loop tools/photo-optimize.mjs bench test docs
git commit -m "feat(bench): enforce absolute scale across delivery gates"
```

---

## Plan Self-Review

- Spec §5.1.1 → Task 1。
- Spec §5.1.2 → Task 5。
- Spec §5.1.3 → Task 2 + Task 3。
- Spec §5.1.4 → Task 3。
- Spec §5.1.5 → Task 4。
- Spec §6.1–6.4 → Task 5 + Task 6。
- Spec §8–9 → 每个 Task 的失败测试、聚焦测试与最终全量验证。
- 未修改 diff 公式；未引入后处理缩放；mecha 真值使用绑定模型实测 `12×6×29`。
