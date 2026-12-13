// Phase 17-H / A —— `chooseHullHypothesis` / `planHullRefits` / `hullHypothesisId` 的回归。
//
// 契约要点（全部按真实件与真实校验跑，不读真值模型、不做件号特判）：
//   · 生成：复用既有全局雕刻备选（不同网格），再按「层相位/底板」与「实心/不同壳厚」两类重拟合（≤3 次）；
//   · 验证：`validate(seamAudit, motionAudit)` 零错误、单连通、接地、零结构告警，其余告警不增加，
//     且不得引入轴向截断 / 尺寸门禁退化 / 已观测对称破坏；
//   · 去重：整模平移、纯改 id/step/顺序都不产生第二套方案（内容摘要相同即同一方案）；
//   · 绑定：摘要绑定真实图像字节 + 掩膜 + 姿态 + 尺寸 + 候选几何与颜色；
//   · 选优：按分数稳定顺序逐个比证据，取首个明确优胜者（被单视角否决的更高分备选要被跳过）；
//     保留集必含基线与该胜者、最多 3 套；基线自身有结构审计告警时具名失败。
//
// 「实拍照片」是本文件用真实几何正投影现画的合成控制（`projectModelBoxesOrtho` 渲染台阶柱体 /
// 方柱 / 方柱切片），只决定轮廓，不来自任何真值答案；雕刻、拟合、校验、评分全部走仓库真实实现。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { validate } from '../src/core/core.js';
import { carveVisualHull, VoxelGrid } from '../src/core/visual-hull.js';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';
import { maskBBox } from '../src/core/diff.js';
import { fitPartsAccurate } from '../src/core/convert/parts/part-accurate-fitter.js';
import { compareHullEvidence, scoreHullHypothesis } from '../src/core/convert/hypothesis-evidence.js';
import { planHypothesisSheet } from '../src/mcp/hypothesis-sheet.js';
import {
  chooseHullHypothesis, hullHypothesisId, planHullRefits,
} from '../src/core/convert/hull-hypotheses.js';

const load = (name) => JSON.parse(readFileSync(new URL(`../catalog/${name}.json`, import.meta.url), 'utf8'));
const catalog = { parts: load('parts').parts, colors: load('colors').colors };
const PREFERRED = new Set(Object.keys(catalog.parts));

/** 证据模块（角色 B）是静态依赖：它缺失时本文件直接导入失败，不降级、不跳过。 */
const HEX64 = /^[0-9a-f]{64}$/;
const STRUCTURAL_CODES = [
  'seam-disconnected', 'vertical-through-seam', 'cantilever-single-stud',
  'stud-intrusion', 'hinge-overconstrained', 'mech-collision',
];
const DIMS = { xStuds: 6, zStuds: 6, yPlates: 9 };
const W = 96, H = 96;
const VIEW_SPECS = [
  { photoId: 'hull_v0', az: 0, el: 0, roll: 0, w: W, h: H },
  { photoId: 'hull_v90', az: 90, el: 0, roll: 0, w: W, h: H },
  { photoId: 'hull_v180', az: 180, el: 0, roll: 0, w: W, h: H },
];

/** 目标形状：6×6×9 方柱，顶部两层只留中间 4×4（一个真实存在的台阶轮廓）。 */
const steppedGrid = () => {
  const grid = new VoxelGrid(DIMS);
  for (let y = 0; y < DIMS.yPlates; y++) {
    for (let z = 0; z < DIMS.zStuds; z++) {
      for (let x = 0; x < DIMS.xStuds; x++) {
        if (y >= 7 && !(x >= 1 && x <= 4 && z >= 1 && z <= 4)) continue;
        grid.set(x, y, z, 1);
      }
    }
  }
  return grid;
};

/** 把体素栅格写成「1×1 砖拼成的参照几何」，只用来渲染合成轮廓，不参与拟合与校验。 */
const referenceModel = (grid) => {
  const parts = [];
  for (let y = 0; y < grid.yPlates; y++) {
    for (let z = 0; z < grid.zStuds; z++) {
      for (let x = 0; x < grid.xStuds; x++) {
        if (grid.get(x, y, z)) parts.push({ id: `ref_${x}_${y}_${z}`, part: '3005', color: 4, at: [x, y, z], rot: 0 });
      }
    }
  }
  return { parts };
};

/** 合成「实拍」视角：真实正投影的掩膜 + 4 通道像素 + 主体锚框（与 vh-diagnose 的 viewMasks 同构）。 */
function observedViews(model = referenceModel(steppedGrid())) {
  return VIEW_SPECS.map((spec) => {
    const projection = projectModelBoxesOrtho(model, catalog, { ...spec, pad: 0.08 });
    return { ...spec, mask: projection.mask, colorImg: projection.rgba, bbox: maskBBox(projection.mask, spec.w, spec.h) };
  });
}

const views = observedViews();

/** 真实雕刻 + 真实零件级拟合（与 vh-diagnose 的 attempt 同构）。 */
function attemptOf(grid, order, options = {}) {
  const fitResult = fitPartsAccurate(grid, {
    catalog, preferredIds: PREFERRED, name: 'hull-hypothesis', partStatus: 'inferred', ...options,
  });
  const report = validate(fitResult.model, catalog, { seamAudit: true, motionAudit: true });
  return {
    order,
    grid,
    fitResult,
    spanError: 0,
    validation: {
      errors: report.errors.length,
      structuralTotal: report.warnings.filter((w) => STRUCTURAL_CODES.includes(w.code)).length,
      connectedComponents: report.stats.connectedComponents,
    },
  };
}

const carve = (ratio) => carveVisualHull(views, DIMS, { align: 'auto', ...(ratio == null ? {} : { minVoteRatio: ratio }) });
const strict = attemptOf(carve(null), 0);
const loose = attemptOf(carve(0.6), 1);

/** 调用方的重拟合闭包（与 C 的 `refit` 同构：同一网格上按选项整份重拟合）。 */
function refitRecorder() {
  const calls = [];
  const made = [];
  const refit = (grid, options) => {
    calls.push({ grid, options });
    const attempt = attemptOf(grid, 90 + calls.length, options);
    made.push(attempt);
    return attempt;
  };
  return { calls, made, refit };
}

const idOf = (model) => hullHypothesisId({ model, dims: DIMS, views });

// ───────────────────────── 1) 独立逻辑：输入体检与基线门禁 ─────────────────────────

test('缺目录 / 缺尺寸 / 空视角 / 非法 requestedId 在动手之前就被拒绝', () => {
  const cases = {
    catalog: { baseline: strict, catalog: null, dims: DIMS, views },
    dims: { baseline: strict, catalog, dims: { xStuds: 0 }, views },
    views: { baseline: strict, catalog, dims: DIMS, views: [] },
    baseline: { catalog, dims: DIMS, views },
    requestedId: { baseline: strict, catalog, dims: DIMS, views, requestedId: 64 },
  };
  for (const [label, input] of Object.entries(cases)) {
    const out = chooseHullHypothesis(input);
    assert.equal(out.ok, false, `${label}：必须拒绝`);
    assert.equal(out.code, 'hypothesis-invalid', `${label}：原因码应为 hypothesis-invalid（${out.error}）`);
    assert.equal(typeof out.error, 'string');
    assert.equal(out.chosen, undefined, `${label}：拒绝时不得给出成品`);
  }
});

test('基线成品本身不合法时具名失败 hypothesis-unavailable', () => {
  const broken = structuredClone(strict);
  // 加一颗悬在半空的件：真实校验会报 error，基线因此不可用。
  broken.fitResult.model.parts.push({ id: 'loose', part: '3005', color: 4, at: [0, 20, 0], rot: 0 });
  const out = chooseHullHypothesis({ baseline: broken, attempts: [strict], catalog, dims: DIMS, views, refit: () => null });
  assert.equal(out.ok, false);
  assert.equal(out.code, 'hypothesis-unavailable');
  assert.match(out.error, /基线/);
});

test('重拟合计划覆盖层相位/底板与实心/壳厚两类，至多 3 次且选项只用白名单键', () => {
  const other = carve(0.9);
  const plan = planHullRefits({ baseline: strict, grids: [other, other] });
  assert.ok(plan.length >= 2 && plan.length <= 3, `重拟合次数必须在 2..3（实测 ${plan.length}）`);
  const allowed = new Set(['shellThickness', 'thicknessMode', 'forcePlateLayers']);
  for (const step of plan) {
    assert.deepEqual(Object.keys(step.options).filter((key) => !allowed.has(key)), [], `选项越界：${JSON.stringify(step.options)}`);
    assert.ok(step.grid, '每一步都必须落在真实网格上');
  }
  // 基线是剥壳 1 片（默认阶梯首档），所以「实心/不同壳厚」这一档必须从 0 起步。
  assert.equal(strict.fitResult.stats.partAccurate.shellThickness, 1);
  assert.equal(plan[0].options.shellThickness, 0, '实心档必须优先试 0 片壳');
  // 层相位/底板档：基线相位为 1 时推「底部一片底板」，为 0 时推「厚度提示」。
  const layer = plan.find((step) => step.label === 'layer-phase');
  assert.ok(layer, '必须存在层相位/底板档');
  assert.deepEqual(layer.options, strict.fitResult.stats.partAccurate.phaseOffset === 1
    ? { forcePlateLayers: [0] } : { thicknessMode: 1 });
  // 尽量用不同网格：第一条重拟合落在基线网格上，其余优先落在备选网格上。
  assert.equal(plan[0].grid, strict.grid);
  assert.ok(plan.slice(1).every((step) => step.grid === other), '其余重拟合必须优先换到备选雕刻网格');
  // 已实心的基线：实心档自动改试不同壳厚，而不是重复同一份设置。
  const solidBaseline = attemptOf(carve(null), 3, { shellThickness: 0 });
  const solidPlan = planHullRefits({ baseline: solidBaseline, grids: [] });
  assert.equal(solidPlan[0].options.shellThickness, 2);
  assert.notEqual(solidPlan[2].options.shellThickness, 2, '两档壳厚不得重复');
});

test('内容摘要绑定真实图像字节、掩膜、姿态、尺寸与几何颜色，但与平移/id/step/顺序无关', () => {
  const base = idOf(strict.fitResult.model);
  assert.match(base, HEX64, 'id 必须是 64 位小写十六进制');
  assert.equal(idOf(strict.fitResult.model), base, '同一输入必须给出同一 id');

  // 整模平移 + 换 id + 换 step + 打乱顺序：仍是同一套方案。
  const moved = strict.fitResult.model.parts
    .map((p, i) => ({ ...p, id: `moved_${i}`, step: 42 - i, at: [p.at[0] + 1, p.at[1], p.at[2] + 1] }))
    .reverse();
  assert.equal(idOf({ parts: moved }), base, '格内平移与纯改 id/step/顺序不得产生第二套方案');

  // 颜色、掩膜、姿态、尺寸、图片字节任一变化都必须换 id。
  const recolored = { parts: strict.fitResult.model.parts.map((p) => ({ ...p, color: 5 })) };
  assert.notEqual(idOf(recolored), base, '颜色变化必须换 id');
  const masked = views.map((view, i) => (i === 0 ? { ...view, mask: view.mask.map((b) => (b ? 0 : 1)) } : view));
  assert.notEqual(hullHypothesisId({ model: strict.fitResult.model, dims: DIMS, views: masked }), base, '掩膜变化必须换 id');
  const turned = views.map((view, i) => (i === 1 ? { ...view, az: 45 } : view));
  assert.notEqual(hullHypothesisId({ model: strict.fitResult.model, dims: DIMS, views: turned }), base, '姿态变化必须换 id');
  const resized = { ...DIMS, yPlates: DIMS.yPlates + 1 };
  assert.notEqual(hullHypothesisId({ model: strict.fitResult.model, dims: resized, views }), base, '尺寸变化必须换 id');

  // 换一个真实像素：id 必须变（图片字节进了摘要）。
  const picked = views.findIndex((view) => view.colorImg && view.colorImg.length > 8);
  assert.ok(picked >= 0, '合成视角必须带真实 4 通道像素');
  const touched = views.map((view, i) => {
    if (i !== picked) return view;
    const colorImg = Uint8Array.from(view.colorImg);
    colorImg[3] = colorImg[3] === 255 ? 0 : 255;
    return { ...view, colorImg };
  });
  assert.notEqual(hullHypothesisId({ model: strict.fitResult.model, dims: DIMS, views: touched }), base, '换图片字节必须换 id');

  // typed array 只 hash 有效区间：底层 buffer 变大、视图起点不变 → id 不变；视图错位 → id 变。
  const original = views[picked].colorImg;
  const padded = new Uint8Array(original.length + 64).fill(200);
  padded.set(original, 0);
  const sameRange = views.map((view, i) => (i === picked ? { ...view, colorImg: padded.subarray(0, original.length) } : view));
  assert.equal(hullHypothesisId({ model: strict.fitResult.model, dims: DIMS, views: sameRange }), base,
    '底层共享 buffer 变大不得改变摘要（只 hash 视图有效区间）');
  const shifted = views.map((view, i) => (i === picked ? { ...view, colorImg: padded.subarray(32, 32 + original.length) } : view));
  assert.notEqual(hullHypothesisId({ model: strict.fitResult.model, dims: DIMS, views: shifted }), base,
    '视图错位后字节不同，摘要必须随之变化');
});

// ───────────────────────── 2) 整链路：真实雕刻 / 拟合 / 校验 / 证据 ─────────────────────────

test('真实成品给出 1~3 套合规候选，摘要自洽且基线恒在名单里', () => {
  const { calls, refit } = refitRecorder();
  const out = chooseHullHypothesis({ baseline: strict, attempts: [strict, loose], catalog, dims: DIMS, views, refit });
  assert.equal(out.ok, true, `${out.code ?? ''} ${out.error ?? ''}`);
  assert.ok(calls.length >= 2 && calls.length <= 3, `重拟合必须真的跑 2~3 次（实测 ${calls.length}）`);

  const { summary, chosen, preview } = out;
  assert.match(summary.baselineId, HEX64);
  assert.match(summary.selectedId, HEX64);
  assert.ok(['baseline', 'auto', 'explicit'].includes(summary.selection));
  assert.ok(Number.isInteger(summary.tried) && summary.tried >= 1 && summary.tried <= 8, `tried 必须在 1..8（实测 ${summary.tried}）`);
  assert.ok(summary.candidates.length >= 1 && summary.candidates.length <= 3, `最多保留 3 套（实测 ${summary.candidates.length}）`);
  const ids = summary.candidates.map((candidate) => candidate.id);
  assert.equal(new Set(ids).size, ids.length, '候选 id 必须互不相同');
  assert.ok(ids.includes(summary.baselineId), '基线必须留在名单里');
  assert.ok(ids.includes(summary.selectedId), '选中的必须是名单里的一套');
  if (summary.selection === 'baseline') assert.equal(summary.selectedId, summary.baselineId);
  for (const candidate of summary.candidates) {
    assert.ok(['baseline', 'attempt', 'refit'].includes(candidate.source), `来源非法：${candidate.source}`);
    assert.ok(Number.isInteger(candidate.parts) && candidate.parts > 0);
    assert.ok(Number.isFinite(candidate.score) && candidate.score >= 0 && candidate.score <= 1);
    assert.ok(Array.isArray(candidate.views) && candidate.views.length >= 1, '每套候选都要带逐视角评分');
    for (const view of candidate.views) {
      assert.equal(typeof view.photoId, 'string');
      for (const key of ['iou', 'edge', 'score']) {
        assert.ok(Number.isFinite(view[key]) && view[key] >= 0 && view[key] <= 1, `views[].${key} 必须落在 0..1`);
      }
    }
  }
  for (const [reason, count] of Object.entries(summary.rejected)) {
    assert.ok(Number.isInteger(count) && count >= 0, `rejected.${reason} 必须是整数计数`);
  }
  assert.equal(summary.baselineId, idOf(strict.fitResult.model), '摘要里的基线 id 必须与本模块的摘要口径一致');

  // 成品是真的：要么是原 attempt 对象，要么是 refit 新建的 attempt；成品必须过真实校验。
  assert.ok(chosen === strict || chosen === loose || calls.length > 0);
  const report = validate(chosen.fitResult.model, catalog, { seamAudit: true, motionAudit: true });
  assert.deepEqual(report.errors, [], '选中的成品不得有物理错误');
  assert.equal(report.warnings.filter((w) => STRUCTURAL_CODES.includes(w.code)).length, 0, '选中的成品不得有结构告警');
  assert.equal(report.stats.connectedComponents, 1, '选中的成品必须是单一连通刚体');
  assert.equal(report.info.some((i) => /floating/.test(i.code)), false, '选中的成品必须接地');

  // 内部预览：与候选同序、同尺度，绝不进 summary。
  if (preview) {
    assert.equal(preview.options.length, summary.candidates.length, '预览套数必须与候选一致');
    assert.deepEqual(preview.options.map((option) => option.id), ids, '预览顺序必须与候选顺序一致');
    assert.ok(VIEW_SPECS.some((spec) => spec.photoId === preview.photoId), '预览必须落在真实视角上');
    assert.equal(preview.rgba.length, preview.w * preview.h * 4);
    for (const option of preview.options) {
      assert.equal(option.mask.length, preview.w * preview.h);
      assert.equal(option.edges.length, preview.w * preview.h);
      assert.ok(option.mask instanceof Uint8Array && option.edges instanceof Uint8Array);
    }
    const plan = planHypothesisSheet(preview);
    assert.equal(plan.reason, null, `预览必须能被对照图渲染器接受（实测 ${plan.reason}）`);
    assert.equal(plan.panels.length, preview.options.length + 1);
    assert.equal(JSON.stringify(summary).includes('mask'), false, 'summary 不得夹带掩膜');
  }
});

test('整模平移 + 改 id/step 的克隆按内容摘要判重，不进候选名单', () => {
  const cloneModel = {
    parts: strict.fitResult.model.parts
      .map((p, i) => ({ ...p, id: `clone_${i}`, step: 9, at: [p.at[0], p.at[1], p.at[2] + 1] }))
      .reverse(),
  };
  const clone = { ...strict, order: 7, fitResult: { ...strict.fitResult, model: cloneModel, parts: cloneModel.parts } };
  assert.equal(idOf(cloneModel), idOf(strict.fitResult.model), '克隆必须与基线同摘要');
  const out = chooseHullHypothesis({ baseline: strict, attempts: [strict, loose, clone], catalog, dims: DIMS, views, refit: () => null });
  assert.equal(out.ok, true, `${out.code ?? ''} ${out.error ?? ''}`);
  assert.ok((out.summary.rejected.duplicate ?? 0) >= 1, `克隆必须计入 duplicate（实测 ${JSON.stringify(out.summary.rejected)}）`);
  assert.equal(out.summary.candidates.filter((c) => c.id === out.summary.baselineId).length, 1, '同一方案只出现一次');
});

test('显式 id：错误 id 被 hypothesis-mismatch 拒绝，正确 id 落到那一套且顺序不变', () => {
  // 所有子运行共用同一个重拟合闭包：候选集合只由证据与成品决定，不得因是否传 requestedId 而变。
  const { refit } = refitRecorder();
  const run = (extra = {}) => chooseHullHypothesis({ baseline: strict, attempts: [strict, loose], catalog, dims: DIMS, views, refit, ...extra });
  const first = run();
  assert.equal(first.ok, true, `${first.code ?? ''} ${first.error ?? ''}`);
  const ids = first.summary.candidates.map((candidate) => candidate.id);
  const other = first.summary.candidates.find((candidate) => candidate.id !== first.summary.baselineId);
  assert.ok(other, '必须存在与基线不同的第二套候选，才能验证「选另一套」');

  const wrong = 'f'.repeat(64);
  const stale = run({ requestedId: wrong });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'hypothesis-mismatch', `${stale.error}`);
  assert.equal(stale.chosen, undefined);
  for (const id of ids) assert.ok(stale.error.includes(id), '拒绝信息必须点出本轮真实名单');

  const explicit = run({ requestedId: other.id });
  assert.equal(explicit.ok, true, `${explicit.code ?? ''} ${explicit.error ?? ''}`);
  assert.equal(explicit.summary.selection, 'explicit');
  assert.equal(explicit.summary.selectedId, other.id);
  assert.deepEqual(explicit.summary.candidates.map((c) => c.id), ids, '显式选择不得改变本轮候选集合与顺序');
  assert.ok(explicit.chosen !== strict || other.id === first.summary.baselineId, '显式选中的必须是那一套成品');

  const backToBaseline = run({ requestedId: first.summary.baselineId });
  assert.equal(backToBaseline.summary.selection, 'explicit');
  assert.equal(backToBaseline.chosen, strict, '显式指回基线时必须原样返回基线对象');
});

test('自动替换与保守平局都以证据模块自己的判决为准', () => {
  const { made, refit } = refitRecorder();
  const out = chooseHullHypothesis({ baseline: strict, attempts: [strict, loose], catalog, dims: DIMS, views, refit });
  assert.equal(out.ok, true, `${out.code ?? ''} ${out.error ?? ''}`);
  const { summary, chosen } = out;
  // 用证据模块重算全部可达备选的判决：本模块的选择必须与它逐字一致（不自行发明标准）。
  const pool = [loose, ...made];
  const baselineResult = scoreHullHypothesis({ model: strict.fitResult.model, catalog, grid: strict.grid, views });
  const verdicts = pool.map((attempt) => ({
    attempt,
    result: scoreHullHypothesis({ model: attempt.fitResult.model, catalog, grid: strict.grid, views }),
  })).filter(({ result }) => result.ok)
    .map(({ attempt, result }) => ({ attempt, result, ...compareHullEvidence(baselineResult, result) }))
    .sort((a, b) => (b.result.score - a.result.score));
  const firstPreferred = verdicts.find((verdict) => verdict.preferred);
  if (summary.selection === 'auto') {
    assert.ok(firstPreferred, '报告 auto 时证据必须真的判过某个备选优胜');
    assert.equal(summary.selectedId, idOf(firstPreferred.attempt.fitResult.model), '胜者必须是分数序里首个合格者');
    assert.notEqual(chosen, strict, '自动替换后成品不能还是基线对象');
    assert.ok(summary.candidates.some((candidate) => candidate.id === summary.selectedId), '胜者必须在保留名单里');
    assert.ok(summary.candidates.some((candidate) => candidate.id === summary.baselineId), '基线必须留在名单里');
  } else {
    assert.equal(firstPreferred, undefined, '保基线时不得存在证据判过优胜的备选');
    assert.equal(chosen, strict, '平局/证据不足时必须原样返回基线对象');
  }
});

// ────────────── 3) 选优分支：被单视角否决的更高分备选必须跳过，不能连坐 ──────────────
//
// 控制夹具（诚实声明）：照片是 6×6×9 实心方柱的真实正投影，相机网格由它雕出来；基线故意取一个
// **欠拟合**的 3×3×9 方柱，只为把选择分支逼到「最高分备选被否决、次高分合格」——这不是准确率证据。
const vetoShapes = (() => {
  const boxGrid = (w, d) => {
    const grid = new VoxelGrid(DIMS);
    for (let y = 0; y < DIMS.yPlates; y++) for (let z = 0; z < d; z++) for (let x = 0; x < w; x++) grid.set(x, y, z, 1);
    return grid;
  };
  const boxParts = (grid) => {
    const parts = [];
    for (let y = 0; y < grid.yPlates; y++) for (let z = 0; z < grid.zStuds; z++) for (let x = 0; x < grid.xStuds; x++) {
      if (grid.get(x, y, z)) parts.push({ id: `ref_${x}_${y}_${z}`, part: '3005', color: 4, at: [x, y, z], rot: 0 });
    }
    return parts;
  };
  const specs = [
    { photoId: 'veto_v0', az: 0, el: 0, roll: 0 },
    { photoId: 'veto_v90', az: 90, el: 0, roll: 0 },
    { photoId: 'veto_v180', az: 180, el: 0, roll: 0 },
  ];
  const W_ = 96, H_ = 96;
  const photoSet = specs.map((spec) => {
    const projection = projectModelBoxesOrtho({ parts: boxParts(boxGrid(6, 6)) }, catalog, { ...spec, w: W_, h: H_, pad: 0.08 });
    return { ...spec, w: W_, h: H_, mask: projection.mask, colorImg: projection.rgba, bbox: maskBBox(projection.mask, W_, H_) };
  });
  const camera = carveVisualHull(photoSet, DIMS, { align: 'auto' });
  // 候选的体素形状各自拟合，相机统一用雕刻网格（与 pipeline 的 refit 同网格口径一致）。
  const attemptFor = (w, d, order) => ({ ...attemptOf(boxGrid(w, d), order), grid: camera });
  return { views: photoSet, base: attemptFor(3, 3, 0), high: attemptFor(6, 3, 1), mid: attemptFor(4, 5, 2) };
})();

test('被单视角否决的最高分备选被跳过，次高分合格者胜出且进保留集', () => {
  const { views: vetoViews, base, high, mid } = vetoShapes;
  // 摘要绑定视角证据：本夹具自带视角，id 必须按它自己那份算。
  const vetoId = (model) => hullHypothesisId({ model, dims: DIMS, views: vetoViews });
  const baseScore = scoreHullHypothesis({ model: base.fitResult.model, catalog, grid: base.grid, views: vetoViews });
  const highResult = scoreHullHypothesis({ model: high.fitResult.model, catalog, grid: base.grid, views: vetoViews });
  const midResult = scoreHullHypothesis({ model: mid.fitResult.model, catalog, grid: base.grid, views: vetoViews });
  assert.equal(baseScore.ok && highResult.ok && midResult.ok, true, '三套成品都必须能按真实相机打分');
  // 前置条件（夹具必须真的把分支逼出来）：高分者更高分，但被证据否决；低分者合格。
  assert.ok(highResult.score > midResult.score + 0.02,
    `最高分备选必须明显高于次优者（实测 ${highResult.score.toFixed(4)} vs ${midResult.score.toFixed(4)}）`);
  assert.equal(compareHullEvidence(baseScore, highResult).preferred, false,
    `最高分备选必须被证据否决（${compareHullEvidence(baseScore, highResult).reason}）`);
  assert.equal(compareHullEvidence(baseScore, midResult).preferred, true,
    `次优者必须达标（${compareHullEvidence(baseScore, midResult).reason}）`);

  const run = (extra = {}) => chooseHullHypothesis({
    baseline: base, attempts: [base, high, mid], catalog, dims: DIMS, views: vetoViews, ...extra,
  });
  const out = run();
  assert.equal(out.ok, true, `${out.code ?? ''} ${out.error ?? ''}`);
  const winnerId = vetoId(mid.fitResult.model);
  assert.equal(out.summary.selection, 'auto', '被否决的高分者不得导致整轮退回基线');
  assert.equal(out.summary.selectedId, winnerId, '胜出者必须是排名稍低但证据合格的备选');
  assert.equal(out.chosen, mid, 'chosen 必须是那一套原 attempt 对象');
  const ids = out.summary.candidates.map((candidate) => candidate.id);
  assert.ok(ids.includes(winnerId), '胜者必须在保留集里');
  assert.ok(ids.includes(out.summary.baselineId), '基线必须在保留集里');

  // 显式指定同一套时，名单与顺序必须与默认路径逐字相同。
  const explicit = run({ requestedId: winnerId });
  assert.equal(explicit.ok, true, `${explicit.code ?? ''} ${explicit.error ?? ''}`);
  assert.equal(explicit.summary.selection, 'explicit');
  assert.deepEqual(explicit.summary.candidates.map((candidate) => candidate.id), ids, '显式与默认的名单顺序必须一致');
  assert.equal(explicit.chosen, mid);
  // 显式去选那个被否决的高分者：物理合法，因此仍可显式指定。
  const pickVetoed = run({ requestedId: vetoId(high.fitResult.model) });
  if (pickVetoed.ok) assert.equal(pickVetoed.summary.selectedId, vetoId(high.fitResult.model));
});

// ────────────── 4) 基线门禁：结构告警不得作为合法输出，普通警告可容忍 ──────────────

/** 一颗 2×4 板 + 1×1 砖 + 1×4 砖：分支只经 1 颗凸点，真实审计会报 `cantilever-single-stud`。 */
const cantileverModel = () => ({
  parts: [
    { id: 'base', part: '3020', color: 4, at: [0, 0, 0], rot: 0, step: 1 },
    { id: 'post', part: '3005', color: 4, at: [0, 1, 0], rot: 0, step: 2 },
    { id: 'arm', part: '3010', color: 4, at: [0, 4, 0], rot: 0, step: 3 },
  ],
});

/** 同一颗 2×4 板 + 2×4 砖，但版本号不合法、步序倒置——只有普通警告（`version` / `step-order`）。 */
const plainWarningModel = () => ({
  version: '99',
  parts: [
    { id: 'plate', part: '3020', color: 4, at: [0, 0, 0], rot: 0, step: 2 },
    { id: 'brick', part: '3001', color: 4, at: [0, 1, 0], rot: 0, step: 1 },
  ],
});

const attemptWithModel = (model, order) => ({
  ...strict,
  order,
  fitResult: { ...strict.fitResult, model, parts: model.parts },
  validation: { errors: 0, structuralTotal: 0, connectedComponents: 1 },
});

test('基线有结构审计告警时具名失败；只有普通警告（step-order / version）时照常给出摘要', () => {
  const structuralReport = validate(cantileverModel(), catalog, { seamAudit: true, motionAudit: true });
  assert.deepEqual(structuralReport.errors, [], '夹具必须是 0 error，才能证明拒绝的原因是结构告警');
  assert.ok(structuralReport.warnings.some((warning) => warning.code === 'cantilever-single-stud'),
    `夹具必须真的报出结构审计告警（实测 ${JSON.stringify(structuralReport.warnings.map((w) => w.code))}）`);

  const rejected = chooseHullHypothesis({
    baseline: attemptWithModel(cantileverModel(), 0), attempts: [], catalog, dims: DIMS, views, refit: () => null,
  });
  assert.equal(rejected.ok, false, '基线带结构告警不得当成合法输出');
  assert.equal(rejected.code, 'hypothesis-unavailable');
  assert.match(rejected.error, /结构审计告警/);

  const plainReport = validate(plainWarningModel(), catalog, { seamAudit: true, motionAudit: true });
  assert.deepEqual(plainReport.errors, []);
  assert.ok(plainReport.warnings.some((warning) => warning.code === 'step-order'),
    `对照组必须带着普通警告（实测 ${JSON.stringify(plainReport.warnings.map((w) => w.code))}）`);
  assert.equal(plainReport.warnings.some((warning) => STRUCTURAL_CODES.includes(warning.code)), false);
  const accepted = chooseHullHypothesis({
    baseline: attemptWithModel(plainWarningModel(), 0), attempts: [], catalog, dims: DIMS, views, refit: () => null,
  });
  assert.equal(accepted.ok, true, `普通警告不得阻塞（${accepted.code ?? ''} ${accepted.error ?? ''}）`);
  assert.equal(accepted.summary.selection, 'baseline');
  assert.equal(accepted.summary.candidates.length, 1, '没有备选时名单里只有基线');
});

// ────────────── 5) 对称性回退：按 photoId 与违反类型逐个比，不得互相抵消 ──────────────

test('对称性回退按 photoId 与违反类型逐条判定，不允许不同视角/类型互相抵消', () => {
  const withSymmetry = (attempt, violations, axisViolations) => ({
    ...attempt, builtSilhouettes: { violations, axisViolations },
  });
  const run = (baseline, candidate) => chooseHullHypothesis({
    baseline, attempts: [baseline, candidate], catalog, dims: DIMS, views, refit: () => null,
  });
  // 同一摄影视角、同一类型：不是新增，必须放行（对照组，证明拒绝不是因为「有告警就拒」）。
  const sameView = run(withSymmetry(strict, ['hull_v0'], []), withSymmetry(loose, ['hull_v0'], []));
  assert.equal(sameView.ok, true, `${sameView.code ?? ''} ${sameView.error ?? ''}`);
  assert.ok(sameView.summary.candidates.some((candidate) => candidate.id === idOf(loose.fitResult.model)),
    `同视角同类型的对称告警不得拦住合法备选（${JSON.stringify(sameView.summary.rejected)}）`);

  // 换了一个视角但总数不变：旧口径（violations+axisViolations 求和）会误判为「没变差」。
  const otherView = run(withSymmetry(strict, ['hull_v0'], []), withSymmetry(loose, ['hull_v90'], []));
  assert.equal(otherView.ok, true, `${otherView.code ?? ''} ${otherView.error ?? ''}`);
  assert.ok((otherView.summary.rejected['symmetry-regression'] ?? 0) >= 1,
    `新增视角的对称破坏必须被拒（实测 ${JSON.stringify(otherView.summary.rejected)}）`);
  assert.equal(otherView.summary.candidates.some((candidate) => candidate.id === idOf(loose.fitResult.model)), false);

  // 同一视角但从 violations 换成了 axisViolations：总数仍相等，但类型不同，也必须拒。
  const otherType = run(withSymmetry(strict, ['hull_v0'], []), withSymmetry(loose, [], ['hull_v0']));
  assert.equal(otherType.ok, true, `${otherType.code ?? ''} ${otherType.error ?? ''}`);
  assert.ok((otherType.summary.rejected['symmetry-regression'] ?? 0) >= 1,
    `新增违反类型的对称破坏必须被拒（实测 ${JSON.stringify(otherType.summary.rejected)}）`);
});

test('限额：评分份数、保留套数与重拟合次数都不越界', () => {
  const attempts = [strict, loose];
  // 再补 3 档真实雕刻备选（票选逐档放宽），让输入里的备选多到足以触碰上限。
  for (const ratio of [0.9, 0.8, 0.7]) {
    const grid = carve(ratio);
    if (grid.count() > 0 && attempts.every((attempt) => attempt.grid !== grid)) attempts.push(attemptOf(grid, attempts.length));
  }
  const { calls, refit } = refitRecorder();
  const out = chooseHullHypothesis({ baseline: strict, attempts, catalog, dims: DIMS, views, refit });
  assert.equal(out.ok, true, `${out.code ?? ''} ${out.error ?? ''}`);
  assert.ok(attempts.length >= 4, `本用例需要多档雕刻备选（实测 ${attempts.length}）`);
  assert.ok(out.summary.tried <= 8, `参与评分的方案不得超过 8 份（实测 ${out.summary.tried}）`);
  assert.ok(out.summary.candidates.length <= 3, `保留的套数不得超过 3（实测 ${out.summary.candidates.length}）`);
  assert.ok(calls.length <= 3, `额外重拟合不得超过 3 次（实测 ${calls.length}）`);
  assert.equal(out.summary.candidates.filter((c) => c.source === 'baseline').length, 1, '基线只占一套');
});

test('换掉一张照片的字节，本轮所有候选 id 都随之改变（证据绑定进摘要）', () => {
  const run = (viewSet) => chooseHullHypothesis({
    baseline: strict, attempts: [strict, loose], catalog, dims: DIMS, views: viewSet, refit: refitRecorder().refit,
  });
  const first = run(views);
  assert.equal(first.ok, true, `${first.code ?? ''} ${first.error ?? ''}`);
  const picked = views.findIndex((view) => view.colorImg && view.colorImg.length > 8);
  const touched = views.map((view, i) => {
    if (i !== picked) return view;
    const colorImg = Uint8Array.from(view.colorImg);
    colorImg[0] = colorImg[0] === 255 ? 0 : colorImg[0] + 1;
    return { ...view, colorImg };
  });
  const second = run(touched);
  assert.equal(second.ok, true, `${second.code ?? ''} ${second.error ?? ''}`);
  const before = new Set(first.summary.candidates.map((candidate) => candidate.id));
  const after = second.summary.candidates.map((candidate) => candidate.id);
  assert.equal(after.filter((id) => before.has(id)).length, 0, '换图片字节后不得沿用旧摘要');
  assert.equal(after.length, first.summary.candidates.length, '换图片字节不得改变候选套数');
});

test('调用前后基线成品、网格与统计逐字不变（只读输入）', () => {
  const model = JSON.stringify(strict.fitResult.model);
  const stats = JSON.stringify(strict.fitResult.stats);
  const voxels = Array.from(strict.grid.data);
  const span = JSON.stringify(strict.spanError);
  const refit = (grid) => attemptOf(grid, 95);
  chooseHullHypothesis({ baseline: strict, attempts: [strict, loose], catalog, dims: DIMS, views, refit });
  assert.equal(JSON.stringify(strict.fitResult.model), model, '基线模型必须逐字不变');
  assert.equal(JSON.stringify(strict.fitResult.stats), stats, '基线统计必须逐字不变');
  assert.deepEqual(Array.from(strict.grid.data), voxels, '基线网格体素必须逐字不变');
  assert.equal(JSON.stringify(strict.spanError), span);
});
