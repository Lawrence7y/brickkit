// test/scaffold-absolute-scale.test.mjs
//
// P0/P1 回归：**自动照片复原的绝对尺度必须真的贯通到产物**，以及「量纲/规模验收」。
//
// 背景（2026-11-30 实测证据，cottage 5 视角合成照片）：
//   node cli/brickkit.mjs scaffold --dims 10x10x30
//   → 回包 dimensions {10,10,30}，但生成的脚本搭出来只有 4×4×15（差 2.5 倍）；
//   而 diff 因为 pairWith 的掩膜面积归一，照样给高分。也就是说：
//     · `--dims` 只进了 planScaffold 的坐标覆盖，没进 Visual Hull 雕刻；
//     · `--dims` 在 photo-loop 的命令表里带 `-m` 时被整条丢弃；
//     · MCP 硬编码基准 8×8×15，`aspectXY` 三个入口都没接。
// 本文件把这几条钉住，并用「声明 vs 产物 bbox」的量纲 gate 断言回归。

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  buildBaselineModel, computeModelSpan, diagnoseConversion,
} from '../src/core/photo-convert.js';
import { baselinePlates } from '../src/core/convert/scaffold-plan.js';
import { diagnosePhotoOnly } from '../src/core/convert/photo-baseline.js';
import { evaluateScaleGate, evaluateScaleBundle, parseDimsOverride } from '../src/core/convert/scale-gate.js';
import { evaluateScale } from '../tools/photo-loop/gates.mjs';
import { mergeCatalogParts } from '../src/core/core.js';
import { createMcpServer } from '../src/mcp/server.js';
import { runBrickkit, runProcess, REPO_ROOT } from './e2e/helpers/cli.mjs';

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));

// 与 CLI 同一份目录口径（curated + LDraw 扩展合并）
const curated = readJson(path.join(REPO_ROOT, 'catalog/parts.json')).parts;
const extParts = fs.existsSync(path.join(REPO_ROOT, 'catalog/parts-ldraw.json'))
  ? readJson(path.join(REPO_ROOT, 'catalog/parts-ldraw.json')).parts
  : {};
const CATALOG = { parts: mergeCatalogParts(extParts, curated) };

const COTTAGE_PHOTOS = 'bench/fixtures/cottage.bench.photos.json';
const COTTAGE_DIR = 'bench/fixtures/cottage-photos';

// 所有临时产物写进仓库内的 `.tmp/`（已 gitignore），保证生成的脚手架脚本能找到 catalog。
const TMP_ROOT = path.join(REPO_ROOT, '.tmp');
fs.mkdirSync(TMP_ROOT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_ROOT, 'scale-regress-'));
after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* ignore */ } });

// ------------------------------------------------------------------ 1) 基准比例（aspectXY）

test('P0: baselinePlates 按 aspectXY 自洽推导，显式 plates 永远优先', () => {
  // 照片宽/高 0.65（灯笼）：要得到与照片同比例的高度，plates = w/aspectXY*2.5
  assert.equal(baselinePlates({ w: 8, aspectXY: 0.65 }), Math.round((8 / 0.65) * 2.5));
  assert.equal(baselinePlates({ w: 8, aspectXY: 1 }), 20);
  // 显式 plates 是用户对绝对高度的直接声明，不能被 aspectXY 覆盖
  assert.equal(baselinePlates({ w: 8, aspectXY: 0.65, plates: 15 }), 15);
  // 无 aspectXY 时保持历史默认 15（旧语义不变）
  assert.equal(baselinePlates({ w: 8 }), 15);

  const m = buildBaselineModel(CATALOG, { w: 6, d: 6, aspectXY: 0.5 });
  const span = computeModelSpan(m, CATALOG);
  assert.equal(span.xStuds, 6);
  assert.equal(span.yPlates, 30, 'plates = 6/0.5*2.5 = 30 应体现在基准模型几何上');
});

test('P0: parseDimsOverride 严格解析，非法/缺轴返回 null（不猜默认值）', () => {
  assert.deepEqual(parseDimsOverride('10x12x30'), { xStuds: 10, zStuds: 12, yPlates: 30 });
  assert.deepEqual(parseDimsOverride('10X12X30'), { xStuds: 10, zStuds: 12, yPlates: 30 });
  assert.deepEqual(parseDimsOverride({ xStuds: 10, zStuds: 10, yPlates: 30 }), { xStuds: 10, zStuds: 10, yPlates: 30 });
  assert.equal(parseDimsOverride('10x10'), null);
  assert.equal(parseDimsOverride('1x10x30'), null, '每轴必须 ≥ 2');
  assert.equal(parseDimsOverride({ xStuds: 10, zStuds: 10 }), null);
});

// ------------------------------------------------------------------ 2) dims 真正进入 Visual Hull 雕刻

test('P0: diagnoseConversion 的 dims 覆盖直达 Visual Hull 雕刻网格（cottage 5 视角）', async () => {
  const photoSet = readJson(path.join(REPO_ROOT, COTTAGE_PHOTOS));
  const baseline = buildBaselineModel(CATALOG, { w: 8, d: 8, plates: 15 });
  const diag = await diagnoseConversion(baseline, CATALOG, photoSet, path.join(REPO_ROOT, COTTAGE_DIR), {
    noRender: true,
    dims: { xStuds: 10, zStuds: 10, yPlates: 30 },
  });
  assert.equal(diag.visualHull.enabled, true, '这次输入应当雕刻成功（否则本断言没有意义）');
  assert.deepEqual(diag.visualHull.dims, { xStuds: 10, yPlates: 30, zStuds: 10 });
  assert.equal(diag.visualHull.dimsSource, 'command-line');
  // 反解值（诊断证据）不被用户声明覆写：仍应是照片反解出的原值
  assert.notDeepEqual(
    { xStuds: diag.solvedDimensions.xStuds, yPlates: diag.solvedDimensions.yPlates },
    { xStuds: 10, yPlates: 30 },
    'solvedDimensions 必须保持照片反解值，不能被 --dims 覆盖（否则诊断证据消失）',
  );
  // 拟合产物必须落在声明尺寸的量级上，而不是 4×4×15
  const span = computeModelSpan({ parts: diag.visualHull.parts }, CATALOG);
  assert.ok(span.xStuds >= 8, `VH 产物 X ${span.xStuds} 格应接近声明的 10 格`);
  assert.ok(span.yPlates >= 24, `VH 产物 Y ${span.yPlates} 片应接近声明的 30 片`);
});

test('P0: --no-visual-hull 降级语义：不雕刻、reason 具名、计划退回模板/色带', async () => {
  const photoSet = readJson(path.join(REPO_ROOT, COTTAGE_PHOTOS));
  const baseline = buildBaselineModel(CATALOG, { w: 8, d: 8, plates: 15 });
  const diag = await diagnoseConversion(baseline, CATALOG, photoSet, path.join(REPO_ROOT, COTTAGE_DIR), {
    noRender: true,
    noVisualHull: true,
  });
  assert.equal(diag.visualHull.enabled, false);
  assert.equal(diag.visualHull.strategyUsed, 'band-fallback');
  assert.equal(diag.visualHull.reason, 'disabled-by-flag');
  assert.equal(diag.visualHull.parts, null);
  assert.equal(diag.visualHull.count, 0);
});

test('P0: --no-visual-hull 仍保留 usableViews / droppedViews / viewCoverage（降级≠视角不足）', async () => {
  const photoSet = readJson(path.join(REPO_ROOT, COTTAGE_PHOTOS));
  const baseline = buildBaselineModel(CATALOG, { w: 8, d: 8, plates: 15 });
  const diag = await diagnoseConversion(baseline, CATALOG, photoSet, path.join(REPO_ROOT, COTTAGE_DIR), {
    noRender: true,
    noVisualHull: true,
  });
  const vh = diag.visualHull;
  // 这三项是「照片机位覆盖度」的诊断证据，与是否雕刻无关。
  // 旧实现提前返回并把它们清成 [] / [] / null，导致验收时分不清「旗标关闭」与「视角不够」。
  assert.ok(vh.usableViews.length > 0, `usableViews 不应被清空，实际 ${JSON.stringify(vh.usableViews)}`);
  assert.ok(Array.isArray(vh.droppedViews), 'droppedViews 应为数组而非 null');
  assert.ok(vh.viewCoverage && typeof vh.viewCoverage === 'object', 'viewCoverage 应保留而非 null');
  assert.equal(vh.viewCoverage.usableCount, vh.usableViews.length, 'viewCoverage.usableCount 与 usableViews 必须自洽');
  assert.equal(vh.viewCoverage.candidateCount, photoSet.photos.length, '候选数应等于清单里参与对账的照片数');
  // 其余字段形状不变
  assert.equal(vh.voxelCount, 0);
  assert.equal(vh.parts, null);
  assert.equal(vh.dims, null);
  assert.equal(vh.dimsSource, 'disabled-by-flag');
});

test('P0: 只有 45°/135° 斜视时仍能 Visual Hull 雕刻（斜视是合法视线，不是被丢弃的视角）', async () => {
  const photoSet = readJson(path.join(REPO_ROOT, COTTAGE_PHOTOS));
  const baseline = buildBaselineModel(CATALOG, { w: 10, d: 10, plates: 30 });
  const diag = await diagnoseConversion(baseline, CATALOG, photoSet, path.join(REPO_ROOT, COTTAGE_DIR), {
    noRender: true,
  });
  assert.ok(diag.visualHull.enabled, `cottage 5 视角应能雕刻，实际 reason=${diag.visualHull.reason}`);
  assert.ok(diag.visualHull.usableViews.length >= 2, '至少 2 条独立视线才谈得上雕刻');

  // 真·只有斜视：把 5 张基准照片全部重标成 45°/135° 斜视机位。
  // photo-aspects.js 会把它们全部归入 obliquePhotos 组，旧口径下它们会被塞进 front 组
  // 才"碰巧"能雕刻；现在必须显式把 obliquePhotos 送进 runVisualHullDiagnosis 才成立。
  const obliquePhotoSet = {
    ...photoSet,
    photos: photoSet.photos.map((p, i) => ({
      ...p,
      azimuth: i % 2 === 0 ? 45 : 135,
      elevation: 30,
    })),
  };
  const obliqueDiag = await diagnoseConversion(baseline, CATALOG, obliquePhotoSet, path.join(REPO_ROOT, COTTAGE_DIR), {
    noRender: true,
  });
  assert.ok(
    obliqueDiag.visualHull.enabled,
    `全斜视输入仍应雕刻（obliquePhotos 必须进入分析），实际 reason=${obliqueDiag.visualHull.reason}`,
  );
  assert.ok(obliqueDiag.visualHull.usableViews.length >= 2,
    `全斜视输入应有 ≥2 条可用视线，实际 ${obliqueDiag.visualHull.usableViews.length}`);
  // 全斜视时 targetXY/targetZY 必须显式标成兜底来源（不是 axial）
  assert.equal(obliqueDiag.solvedDimensions.sources.xy.source, 'oblique-fallback');
  assert.equal(obliqueDiag.solvedDimensions.sources.zy.source, 'oblique-fallback');
});

test('P0: cottage 顶视写成 elevation:null + kind:top 时 targetXZ 不消失，且该照片不落进 front 组', async () => {
  const photoSet = readJson(path.join(REPO_ROOT, COTTAGE_PHOTOS));
  // 前提说明：基准夹具里那张 top 照片是 `kind:"exterior", elevation:88`——它的"俯视"身份
  // 完全由 elevation 承载。所以只把 elevation 置成 null 会让它变成一张**无法判定**的照片
  // （az=0 且无俯仰角 ⇒ 合理的判据就是 front），这不是 bug。
  // 真实场景是「清单只写 kind:"top"、elevation 用 null 占位」，因此这里同时把 kind 改成 top。
  // 若把 null 当成显式 0°，这张照片会掉进 front 组 —— 既污染 targetXY，又让 targetXZ 消失。
  const nullTopSet = {
    ...photoSet,
    photos: photoSet.photos.map((p) => (p.id === 'top' ? { ...p, kind: 'top', elevation: null } : p)),
  };
  assert.ok(nullTopSet.photos.some((p) => p.id === 'top'), 'cottage 夹具应含 id=top 的俯视照片');

  const baseline = buildBaselineModel(CATALOG, { w: 8, d: 8, plates: 15 });
  const diag = await diagnoseConversion(baseline, CATALOG, nullTopSet, path.join(REPO_ROOT, COTTAGE_DIR), {
    noRender: true,
  });

  const sources = diag.solvedDimensions.sources;
  // 1) targetXZ 必须仍在，且来自那张 top 照片（不是 undefined，也不是被斜视兜底）
  assert.ok(sources.xz, 'targetXZ 不得消失（elevation:null 被当成 0° 时这里会是 undefined）');
  assert.equal(sources.xz.photoId, 'top', 'targetXZ 必须来自 id=top 那张照片');
  assert.equal(sources.xz.source, 'axial', '俯视图是轴向源，不得标成 oblique-fallback');
  // 2) 该照片不得落进 front 组：front 的 sources 不能是 top
  assert.notEqual(sources.xy?.photoId, 'top', 'top 照片不得被当成正视照片用于 targetXY');
  // 3) targetXY 仍由 flat_0/flat_180 提供（俯视图不掺进来）
  assert.ok(sources.xy && ['flat_0', 'flat_180'].includes(sources.xy.photoId),
    `targetXY 应来自正视照片，实际 ${JSON.stringify(sources.xy)}`);
  // 4) 与 elevation:88 的原样输入结果一致（null 与 88 只差一个显式俯仰角，分类必须相同）
  const diag88 = await diagnoseConversion(baseline, CATALOG, photoSet, path.join(REPO_ROOT, COTTAGE_DIR), {
    noRender: true,
  });
  assert.deepEqual(
    { x: diag.solvedDimensions.xStuds, z: diag.solvedDimensions.zStuds, y: diag.solvedDimensions.yPlates },
    { x: diag88.solvedDimensions.xStuds, z: diag88.solvedDimensions.zStuds, y: diag88.solvedDimensions.yPlates },
    'elevation:null 与 elevation:88 必须解出同一套尺寸',
  );
});

// ------------------------------------------------------------------ 3) CLI 端到端：声明尺寸 = 产物尺寸

test('P0: CLI --dims 端到端——生成的脚本搭出的模型 bbox 必须接近声明尺寸', () => {
  const script = path.join(TMP, 'gen-dims.mjs');
  const modelOut = path.join(TMP, 'gen-dims.brick.json');
  const r = runBrickkit('scaffold', [
    '--photos', COTTAGE_PHOTOS, '--dir', COTTAGE_DIR,
    '--dims', '10x10x30', '-o', script, '--model-out', modelOut,
  ], { timeout: 120000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.deepEqual(r.json.dimensions, { xStuds: 10, zStuds: 10, yPlates: 30 });
  // 雕刻网格必须就是声明值（修复前这里是反解的 4×4×15）
  assert.deepEqual(r.json.visualHull.dims, { xStuds: 10, yPlates: 30, zStuds: 10 });
  assert.equal(r.json.visualHull.dimsSource, 'command-line');

  const run = runProcess(process.execPath, [script, '--model-out', modelOut], { cwd: REPO_ROOT, timeout: 120000 });
  assert.equal(run.status, 0, run.stderr);
  const built = readJson(modelOut);
  const span = computeModelSpan(built, CATALOG);
  // 用与量纲 gate 相同的口径断言，而不是写死 ±1 格
  const gate = evaluateScaleGate({
    reconstructed: { xStuds: span.xStuds, zStuds: span.zStuds, yPlates: span.yPlates },
    expected: { xStuds: 10, zStuds: 10, yPlates: 30 },
  });
  assert.equal(gate.ok, true, `产物 ${span.xStuds}×${span.zStuds}×${span.yPlates} 偏离声明 10×10×30：${gate.reasons.join('；')}`);
});

test('P0: CLI --dims 与 -m 参考模型同时给出时都不被丢弃（旧的二选一分支已修）', () => {
  const script = path.join(TMP, 'gen-model-dims.mjs');
  const modelOut = path.join(TMP, 'gen-model-dims.brick.json');
  const r = runBrickkit('scaffold', [
    '--photos', COTTAGE_PHOTOS, '--dir', COTTAGE_DIR,
    '-m', 'examples/cottage.brick.json', '--dims', '12x12x24',
    '-o', script, '--model-out', modelOut,
  ], { timeout: 120000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.equal(r.json.mode, 'with-model');
  assert.deepEqual(r.json.visualHull.dims, { xStuds: 12, yPlates: 24, zStuds: 12 });
  const run = runProcess(process.execPath, [script, '--model-out', modelOut], { cwd: REPO_ROOT, timeout: 120000 });
  assert.equal(run.status, 0, run.stderr);
  const span = computeModelSpan(readJson(modelOut), CATALOG);
  assert.ok(Math.abs(span.xStuds - 12) <= 2, `产物 X ${span.xStuds} 应接近 12`);
  assert.ok(Math.abs(span.yPlates - 24) <= 4, `产物 Y ${span.yPlates} 应接近 24`);
});

// ------------------------------------------------------------------ 4) aspectXY 从 CLI / MCP 进入

test('P1: CLI --aspect-xy 进入基准（回包 baseline.aspectXY 与自洽 plates）', () => {
  const r = runBrickkit('scaffold', [
    '--photos', COTTAGE_PHOTOS, '--dir', COTTAGE_DIR,
    '--aspect-xy', '0.8', '--base-width', '9',
    '-o', path.join(TMP, 'gen-aspect.mjs'),
  ], { timeout: 120000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.equal(r.json.baseline.aspectXY, 0.8);
  assert.equal(r.json.baseline.w, 9);
  assert.equal(r.json.baseline.plates, baselinePlates({ w: 9, aspectXY: 0.8 }));
});

test('P1: 纯照片模式自动 aspectXY 重跑（灯笼：旧默认 8×8×15 把整机解成 3.9×4.84×15）', async () => {
  const photoSet = readJson(path.join(REPO_ROOT, 'examples/lantern.photos.gt.json'));
  const { diag, baseline } = await diagnosePhotoOnly({
    catalog: CATALOG,
    photoSet,
    photoDir: path.join(REPO_ROOT, 'examples/lantern-photos-gt'),
    baseWidth: 8,
    diagnose: {},
  });
  assert.ok(baseline.repass, '基准比例与实测 targetXY 不符时必须重跑一次');
  assert.equal(baseline.repass.reason, 'baseline-aspect-vs-photo-targetXY');
  assert.ok(baseline.plates > 15, `重跑后基准高度应 > 15 片（实际 ${baseline.plates}）`);
  // 修复前 xStuds=3.9：这里要求它至少回到基准宽度量级
  assert.ok(diag.solvedDimensions.xStuds >= 7, `解出的 X ${diag.solvedDimensions.xStuds} 应接近基准宽度 8`);
});

test('P1: MCP scaffold_generate 的 dims / aspectXY / baseWidth 均进入实际计算', async () => {
  const srv = createMcpServer({ rootDir: REPO_ROOT });
  const out = path.join(TMP, 'mcp-gen.mjs');
  const res = await srv.handleMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: {
      name: 'scaffold_generate',
      arguments: {
        photosPath: COTTAGE_PHOTOS, dir: COTTAGE_DIR, outPath: out,
        dims: '10x10x30', aspectXY: 0.8, baseWidth: 9,
      },
    },
  });
  const sc = res.result.structuredContent;
  assert.equal(sc.ok, true, sc.error);
  assert.deepEqual(sc.dimensions, { xStuds: 10, zStuds: 10, yPlates: 30 });
  assert.deepEqual(sc.visualHull.dims, { xStuds: 10, yPlates: 30, zStuds: 10 });
  assert.equal(sc.visualHull.dimsSource, 'command-line');
  assert.equal(sc.baseline.aspectXY, 0.8);
  assert.equal(sc.baseline.w, 9);
  assert.ok(fs.existsSync(out));
});

test('P1: MCP dims 非法格式直接报错，不静默忽略', async () => {
  const srv = createMcpServer({ rootDir: REPO_ROOT });
  const res = await srv.handleMessage({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: {
      name: 'scaffold_generate',
      arguments: { photosPath: COTTAGE_PHOTOS, dir: COTTAGE_DIR, outPath: path.join(TMP, 'bad.mjs'), dims: '10x10' },
    },
  });
  const sc = res.result.structuredContent;
  assert.equal(sc.ok, false);
  assert.match(String(sc.error), /dims/);
});

// ------------------------------------------------------------------ 5) 量纲 gate：过小模型必须被判失败

test('P0: evaluateScaleGate 对「明显偏小」的模型判失败（不经过 IoU 面积归一）', () => {
  // 修复前的真实数字：声明 10×10×30，产物 4×4×15
  const bad = evaluateScaleGate({
    reconstructed: { xStuds: 4, zStuds: 4, yPlates: 15 },
    expected: { xStuds: 10, zStuds: 10, yPlates: 30 },
    label: 'built-vs-declared',
  });
  assert.equal(bad.ok, false);
  assert.ok(bad.reasons.length >= 1);
  assert.equal(bad.tooSmall, true);
  assert.ok(bad.volumeRatio < 0.5, `体积比 ${bad.volumeRatio} 应小于下限`);
  assert.ok(bad.axes.every((a) => a.direction === 'under'), '三条轴都应标为 under');

  // 均匀偏小 1.5 倍（体积 0.3）也必须拦住——这正是面积归一最容易掩盖的情形
  const uniformSmall = evaluateScaleGate({
    reconstructed: { xStuds: 4, zStuds: 4, yPlates: 20 },
    expected: { xStuds: 6, zStuds: 6, yPlates: 30 },
  });
  assert.equal(uniformSmall.ok, false);

  // 在容差内的正常拟合误差必须放行（否则回归会误报）
  const ok = evaluateScaleGate({
    reconstructed: { xStuds: 10, zStuds: 10, yPlates: 29 },
    expected: { xStuds: 10, zStuds: 10, yPlates: 30 },
  });
  assert.equal(ok.ok, true, ok.reasons.join('；'));

  // 缺维度时必须显式 skipped，不得默认通过
  const skipped = evaluateScaleGate({ reconstructed: null, expected: { xStuds: 10, zStuds: 10, yPlates: 30 } });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.skipped, 'reconstructed-dims-missing');
});

test('P0: photo-loop 的 evaluateScale 门禁组合——声明不符即 fail，无参照时标 available:false', () => {
  const bad = evaluateScale({
    built: { xStuds: 4, zStuds: 4, yPlates: 15 },
    declared: { xStuds: 10, zStuds: 10, yPlates: 30 },
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.available, true);
  assert.ok(bad.reasons.some((r) => r.includes('built-vs-declared')));

  const expectedOnly = evaluateScale({
    built: { xStuds: 3, zStuds: 3, yPlates: 8 },
    expected: { xStuds: 10, zStuds: 10, yPlates: 30 },
  });
  assert.equal(expectedOnly.ok, false);
  assert.ok(expectedOnly.reasons.some((r) => r.includes('built-vs-expected')));

  const noRef = evaluateScale({ built: { xStuds: 8, zStuds: 8, yPlates: 20 } });
  assert.equal(noRef.ok, true);
  assert.equal(noRef.available, false, '没有参照时必须标 available:false（不得冒充通过）');
  assert.match(String(noRef.note), /未执行量纲验收/);
});

// ------------------------------------------------------------------ 6) 组合 scale gate 与 CLI 贯通

test('P0: evaluateScaleBundle 组合门禁——双锚点并比、无锚点标 available:false、缺产物不等于通过', () => {
  // ① 同时给 declared 与 expected：两条都要过，reasons 里能分辨是哪一条不通
  const both = evaluateScaleBundle({
    built: { xStuds: 10, zStuds: 10, yPlates: 30 },
    declared: { xStuds: 10, zStuds: 10, yPlates: 30 },
    expected: { xStuds: 12, zStuds: 12, yPlates: 36 },
  });
  assert.equal(both.available, true);
  assert.equal(both.ok, false);
  assert.equal(both.checks.length, 2, 'declared 与 expected 各产生一条 check');
  assert.deepEqual([...new Set(both.reasons.map((r) => r.split('：')[0]))], ['built-vs-expected'],
    '只有 built-vs-expected 该失败（声明值与产物一致）');
  assert.deepEqual(both.expected, { xStuds: 12, zStuds: 12, yPlates: 36 });
  assert.equal(both.tolerance, 0.15);
  assert.equal(both.minVolumeRatio, 0.55);

  // ② 无任何锚点：ok:true（不阻断）但 available:false，且必须显式说明「未执行」
  const noAnchor = evaluateScaleBundle({ built: { xStuds: 8, zStuds: 8, yPlates: 20 } });
  assert.equal(noAnchor.ok, true);
  assert.equal(noAnchor.available, false);
  assert.match(String(noAnchor.note), /未执行量纲验收/);

  // ③ 有锚点却量不到产物：必须 ok:false（「没量到」不是「量得过」）
  const missingBuilt = evaluateScaleBundle({ built: null, expected: { xStuds: 10, zStuds: 10, yPlates: 36 } });
  assert.equal(missingBuilt.available, false, '所有 check 都 skipped → available:false');
  assert.equal(missingBuilt.ok, false, '有锚点却缺产物尺寸不能判通过');
  assert.ok(missingBuilt.reasons.some((r) => r.includes('reconstructed-dims-missing')),
    `reasons 应点名缺产物尺寸：${JSON.stringify(missingBuilt.reasons)}`);
});

test('P0: CLI scaffold 回包 scaleGate：产物偏小即 exit 1', () => {
  const script = path.join(TMP, 'gen-scale-fail.mjs');
  const modelOut = path.join(TMP, 'gen-scale-fail.brick.json');
  const r = runBrickkit('scaffold', [
    '--photos', COTTAGE_PHOTOS, '--dir', COTTAGE_DIR,
    '--dims', '10x10x30', '--expected-dims', '12x12x36',
    '-o', script, '--model-out', modelOut,
  ], { timeout: 120000 });
  assert.equal(r.status, 1, `产物 10×10×30 明显偏离 12×12×36，必须 exit 1：${r.stderr || r.stdout}`);
  assert.equal(r.json.scaleGate.available, true);
  assert.equal(r.json.scaleGate.ok, false);
  assert.equal(r.json.scalePassed, false);
  assert.deepEqual(r.json.builtDims, { xStuds: 10, zStuds: 10, yPlates: 30 }, '产物尺寸必须来自 VH 拟合件的几何 bbox');
  assert.ok(r.json.scaleGate.reasons.some((x) => x.includes('built-vs-expected')), JSON.stringify(r.json.scaleGate.reasons));
  // 声明值与产物一致，所以 built-vs-declared 必须过（偏差只能来自 expected，不能是全局错位）
  assert.equal(r.json.scaleGate.checks.find((c) => c.label === 'built-vs-declared').ok, true);
});

test('P0: CLI scaffold 同时声明与真值一致时 scalePassed=true 且 exit 0', () => {
  const script = path.join(TMP, 'gen-scale-pass.mjs');
  const modelOut = path.join(TMP, 'gen-scale-pass.brick.json');
  const r = runBrickkit('scaffold', [
    '--photos', COTTAGE_PHOTOS, '--dir', COTTAGE_DIR,
    '--dims', '10x10x30', '--expected-dims', '10x10x30',
    '-o', script, '--model-out', modelOut,
  ], { timeout: 120000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.equal(r.json.scaleGate.available, true);
  assert.equal(r.json.scaleGate.ok, true);
  assert.equal(r.json.scalePassed, true);
});

test('P0: CLI scaffold 无锚点（无 --dims / --expected-dims）不阻断：available=false、scalePassed=false、exit 0', () => {
  const script = path.join(TMP, 'gen-scale-noanchor.mjs');
  const modelOut = path.join(TMP, 'gen-scale-noanchor.brick.json');
  const r = runBrickkit('scaffold', [
    '--photos', COTTAGE_PHOTOS, '--dir', COTTAGE_DIR,
    '-o', script, '--model-out', modelOut,
  ], { timeout: 120000 });
  assert.equal(r.status, 0, `无锚点不得阻断既有调用：${r.stderr || r.stdout}`);
  assert.equal(r.json.scaleGate.available, false, '没有可比对的锚点时必须显式 available:false');
  assert.equal(r.json.scaleGate.ok, true, '无锚点不冒充失败，但也不是通过——ok 只表示「没有失败的理由」');
  assert.equal(r.json.scalePassed, false, 'scalePassed 只在 available && ok 时为 true');
  assert.match(String(r.json.scaleGate.note), /未执行量纲验收/);
});

test('P0: CLI --expected-dims 非法格式直接报错（不猜默认值、不静默忽略）', () => {
  const bad = runBrickkit('scaffold', [
    '--photos', COTTAGE_PHOTOS, '--dir', COTTAGE_DIR,
    '--expected-dims', '10x10', '-o', path.join(TMP, 'gen-bad-expected.mjs'),
  ], { timeout: 120000 });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout + bad.stderr, /--expected-dims 格式非法/);
  assert.match(bad.stdout + bad.stderr, /10x10x36/, '错误提示应给出正确格式示例');

  const tooSmall = runBrickkit('scaffold', [
    '--photos', COTTAGE_PHOTOS, '--dir', COTTAGE_DIR,
    '--expected-dims', '1x10x30', '-o', path.join(TMP, 'gen-bad-expected2.mjs'),
  ], { timeout: 120000 });
  assert.notEqual(tooSmall.status, 0, '任一轴 < 2 必须拒绝（parseDimsOverride 不猜默认值）');
});

test('P0: scaffold -h 的用法与参数表包含 --expected-dims', () => {
  const r = runBrickkit('scaffold', ['-h'], { timeout: 60000 });
  assert.equal(r.status, 0);
  assert.match(r.json.usage, /--expected-dims/);
  assert.ok(r.json.args['--expected-dims'], '参数表必须解释 --expected-dims 的语义与退出码');
});

// ------------------------------------------------------------------ 7) 测试入口

test('P1: package.json 的 test:e2e / test:all 可解析，且 glob 在仓库内命中各 Tier', () => {
  const pkg = readJson(path.join(REPO_ROOT, 'package.json'));
  const e2e = pkg.scripts['test:e2e'];
  assert.ok(e2e, 'package.json 必须提供 test:e2e');
  // Windows cmd 不展开 glob：必须由 Node 自己解析（把模式写成字符串参数，加引号防止 shell 抢先展开）
  assert.match(e2e, /node --test/);
  assert.match(e2e, /"test\/e2e\/\*\*\/\*\.test\.mjs"/, 'glob 必须加引号传入（Windows cmd 不展开 glob，交给 Node）');
  assert.ok(!/test\/e2e\s*$/.test(e2e), '不能只传目录：Node 22 会把目录当模块解析并报 MODULE_NOT_FOUND');

  const glob = /"(test\/e2e\/\*\*\/\*\.test\.mjs)"/.exec(e2e)[1];
  const matched = fs.globSync(glob, { cwd: REPO_ROOT }).map((p) => p.replace(/\\/g, '/'));
  assert.ok(matched.length >= 14, `glob 只命中 ${matched.length} 个文件（应 ≥ 14，Tier1–5 合计）`);
  for (const tier of ['tier1-feature-coverage', 'tier2-cli-journeys', 'tier3-cross-module-integration', 'tier4-browser-workflows', 'tier5-adversarial-hardening']) {
    assert.ok(matched.some((f) => f.includes(tier)), `glob 未覆盖 ${tier}`);
  }

  const all = pkg.scripts['test:all'];
  assert.match(all, /npm run test\b/);
  assert.match(all, /npm run test:e2e\b/);
  // test 仍然只跑顶层套件（历史语义），e2e 由 test:e2e 负责
  assert.match(pkg.scripts.test, /"test\/\*\.test\.mjs"/);
});
