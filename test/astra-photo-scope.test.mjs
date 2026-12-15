// 实拍对账回归（一）：**范围**——默认整机 diff 只评整机视角。
//
// 缺陷背景（实拍 A/B 对照报告 out/astra-ab/kit/final/report.json）：
//   17 张照片里有 6 张是 `kind: "detail"` 的局部拆解特写，旧实现把它们当整机视角打分
//   （6 张全部退化为椭圆保底掩膜），既按 0.3 权重混进 overall 均值，又不计入 structuralGate，
//   于是「总分被特写捏造」与「整机视角失配被掩盖」同时发生。
//
// 本文件锁定三件事：
//   ① 默认只评 exterior/top/bottom/manual；detail/interior/module/layer/exploded 被排除且**留痕**；
//   ② 明确单图诊断（`--photo` / 清单 `includeInDiff:true` / `includePartialViews`）仍然可用；
//   ③ 只有局部视角时不得给出整机通过结论（旧行为下 `diff --photo <detail>` 会因 score≥0.6 退出 0）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { mergeCatalogParts } from '../src/core/core.js';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';
import { runDiff, evaluateStructuralGate } from '../src/core/diff.js';
// 范围判定是 diff 的内部子模块：直接按路径 import，不往门面（导出基线 60 个符号）上加东西
import {
  WHOLE_MODEL_KINDS,
  PARTIAL_VIEW_KINDS,
  PARTIAL_VIEW_EXCLUSION_CODE,
  photoScopeOf,
  classifyPhotoScope,
  summarizePhotoScope,
} from '../src/core/diff/photo-scope.js';

function loadCatalog() {
  const partsBase = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
  const partsLdraw = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
  const colors = JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors;
  return { parts: mergeCatalogParts(partsLdraw, partsBase), colors };
}

async function projToPhotoPng(proj) {
  const { w, h, rgba, mask } = proj;
  const out = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (mask[i]) {
      out[o] = rgba[o]; out[o + 1] = rgba[o + 1]; out[o + 2] = rgba[o + 2];
    } else {
      out[o] = 240; out[o + 1] = 240; out[o + 2] = 240;
    }
    out[o + 3] = 255;
  }
  return sharp(out, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

/** 一个「上下都有砖」的小实心塔：任何方向都有可辨识轮廓 */
const MODEL = {
  meta: { name: 'astra-scope-fixture', front: '+z' },
  parts: [
    { id: 'b1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    { id: 'b2', part: '3001', color: 14, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
  ],
};

// ------------------------------------------------------------------ 纯函数：kind → 范围
test('photoScope：整机视角与局部拆解视角的 kind 划分', () => {
  for (const k of WHOLE_MODEL_KINDS) assert.equal(photoScopeOf(k), 'whole-model', `${k} 必须是整机视角`);
  for (const k of PARTIAL_VIEW_KINDS) assert.equal(photoScopeOf(k), 'partial', `${k} 必须是局部视角`);
  assert.equal(photoScopeOf('exterior'), 'whole-model');
  assert.equal(photoScopeOf('detail'), 'partial');
  assert.equal(photoScopeOf('unknown-kind'), 'unknown');
  assert.equal(photoScopeOf(undefined), 'unknown');
  assert.equal(photoScopeOf('EXTERIOR'), 'whole-model', 'kind 大小写不应影响判定');
});

test('photoScope：局部视角默认排除，理由写清「为什么不算整机」与「怎么单独看」', () => {
  const r = classifyPhotoScope({ id: 'd1', kind: 'detail' });
  assert.equal(r.accepted, false);
  assert.equal(r.scope, 'partial');
  assert.equal(r.code, PARTIAL_VIEW_EXCLUSION_CODE);
  assert.match(r.reason, /局部特写/);
  assert.match(r.reason, /--photo d1/, '排除理由必须给出单图诊断入口');
  assert.match(r.reason, /includeInDiff/, '排除理由必须给出逐图显式纳入入口');
});

test('photoScope：整机视角始终接受，未知 kind 归「不认识」而不是悄悄计分', () => {
  for (const kind of WHOLE_MODEL_KINDS) {
    const r = classifyPhotoScope({ id: 'w', kind });
    assert.equal(r.accepted, true, `${kind} 必须接受`);
    assert.equal(r.scope, 'whole-model');
    assert.equal(r.code, 'whole-model-view');
  }
  const u = classifyPhotoScope({ id: 'x', kind: 'panorama' });
  assert.equal(u.accepted, false);
  assert.equal(u.code, 'unknown-kind');
  assert.match(u.reason, /不是对账认可的视角类型/);
});

test('photoScope：三种显式放行路径（点名 / includeInDiff / includePartialViews）', () => {
  const byId = classifyPhotoScope({ id: 'd1', kind: 'detail' }, { explicitIds: ['d1'] });
  assert.equal(byId.accepted, true);
  assert.equal(byId.code, 'partial-view-explicit');
  assert.equal(byId.explicit, true);
  assert.match(byId.reason, /仅作单图诊断/);

  const byField = classifyPhotoScope({ id: 'd2', kind: 'module', includeInDiff: true });
  assert.equal(byField.accepted, true);
  assert.equal(byField.code, 'partial-view-explicit');

  const byFlag = classifyPhotoScope({ id: 'd3', kind: 'interior' }, { allowPartialViews: true });
  assert.equal(byFlag.accepted, true);
  assert.equal(byFlag.code, 'partial-view-opt-in');

  // 点名一张整机视角照片不会被打上 partial 标记
  const whole = classifyPhotoScope({ id: 'e1', kind: 'exterior' }, { explicitIds: ['e1'] });
  assert.equal(whole.scope, 'whole-model');
  assert.equal(whole.explicit, false);
});

test('summarizePhotoScope：报告必须能答出「哪些算了、哪些没算、为什么」', () => {
  const decisions = [
    { id: 'e1', kind: 'exterior', classification: classifyPhotoScope({ id: 'e1', kind: 'exterior' }) },
    { id: 't1', kind: 'top', classification: classifyPhotoScope({ id: 't1', kind: 'top' }) },
    { id: 'd1', kind: 'detail', classification: classifyPhotoScope({ id: 'd1', kind: 'detail' }) },
    { id: 'i1', kind: 'interior', classification: classifyPhotoScope({ id: 'i1', kind: 'interior' }) },
    { id: 'z1', kind: 'weird', classification: classifyPhotoScope({ id: 'z1', kind: 'weird' }) },
  ];
  const s = summarizePhotoScope(decisions);
  assert.deepEqual(s.wholeModel, ['e1', 't1']);
  assert.deepEqual(s.excludedPartial.map((x) => x.id), ['d1', 'i1']);
  assert.equal(s.excludedPartial[0].code, PARTIAL_VIEW_EXCLUSION_CODE);
  assert.deepEqual(s.ignoredKinds.map((x) => x.id), ['z1']);
  assert.match(s.note, /只评整机视角/);
  assert.match(s.note, /d1, i1/, 'note 必须点名被排除的照片');
});

// ------------------------------------------------------------------ 门禁：只有局部视角 ≠ 整机通过
test('structuralGate：只有局部视角时不得给整机通过结论（旧行为：score≥0.6 就退出 0）', () => {
  const partialOnly = evaluateStructuralGate([
    { id: 'd1', kind: 'detail', scope: 'partial', score: 0.72, silhouetteIoU: 0.70, colorSim: 0.6, structureSim: 0.6, degraded: false },
  ]);
  assert.equal(partialOnly.passed, false);
  assert.equal(partialOnly.noWholeModelView, true);
  assert.deepEqual(partialOnly.failedViews, []);
  assert.match(partialOnly.reason, /没有整机视角/);

  // 即便唯一的局部视角是降级掩膜（旧路径会先落到降级豁免），也不能算通过
  const partialDegraded = evaluateStructuralGate([
    { id: 'd2', kind: 'detail', scope: 'partial', score: 0.62, degraded: true },
  ]);
  assert.equal(partialDegraded.passed, false);
  assert.equal(partialDegraded.noWholeModelView, true);

  // 有整机视角时，局部视角不参与整机否决
  const mixed = evaluateStructuralGate([
    { id: 'e1', kind: 'exterior', scope: 'whole-model', score: 0.80, silhouetteIoU: 0.78, peripheralIoU: 0.7, colorSim: 0.6, structureSim: 0.6, degraded: false },
    { id: 'd1', kind: 'detail', scope: 'partial', score: 0.20, silhouetteIoU: 0.10, peripheralIoU: 0.05, colorSim: 0.1, structureSim: 0.05, degraded: false },
  ]);
  assert.equal(mixed.passed, true, '局部视角的低分不能否决整机');
  assert.deepEqual(mixed.failedViews, []);

  // 整机视角全部降级 → 保持既有降级豁免（口径不变）
  const wholeDegraded = evaluateStructuralGate([
    { id: 't1', kind: 'top', scope: 'whole-model', score: 0.30, degraded: true },
  ]);
  assert.equal(wholeDegraded.passed, true, '整机视角全降级仍走既有豁免，由 maskQuality / --strict-degraded 记账');
});

// ------------------------------------------------------------------ runDiff 集成（CPU 渲染，无浏览器）
test('runDiff 默认：detail 拆解图被排除、整机视角照常打分，报告逐条说明', async () => {
  const cat = loadCatalog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-scope-'));
  try {
    const front = projectModelBoxesOrtho(MODEL, cat, { az: 0, el: 5, w: 320, h: 320 });
    const top = projectModelBoxesOrtho(MODEL, cat, { az: 0, el: 88, w: 320, h: 320 });
    const detail = projectModelBoxesOrtho(MODEL, cat, { az: 0, el: 0, w: 320, h: 320 });
    fs.writeFileSync(path.join(tmpDir, 'front.png'), await projToPhotoPng(front));
    fs.writeFileSync(path.join(tmpDir, 'top.png'), await projToPhotoPng(top));
    fs.writeFileSync(path.join(tmpDir, 'detail.png'), await projToPhotoPng(detail));
    fs.writeFileSync(path.join(tmpDir, 'interior.png'), await projToPhotoPng(detail));

    const report = await runDiff(MODEL, cat, {
      photos: [
        { id: 'front_0', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 5 },
        { id: 'top_88', file: 'top.png', kind: 'top', azimuth: 0, elevation: 88 },
        { id: 'detail_1', file: 'detail.png', kind: 'detail', azimuth: 0, elevation: 5 },
        { id: 'interior_1', file: 'interior.png', kind: 'interior', azimuth: 0, elevation: 5 },
      ],
    }, tmpDir, { outDir: path.join(tmpDir, 'out'), width: 320, height: 320, mode: 'fixed', noBrowser: true });

    // ① 只评整机视角
    assert.deepEqual(report.photos.map((r) => r.id).sort(), ['front_0', 'top_88']);
    for (const r of report.photos) assert.equal(r.scope, 'whole-model');

    // ② 排除项必须留痕：skipped 有 code+reason，photoScope 有台账
    const skippedDetail = report.skipped.find((s) => s.id === 'detail_1');
    const skippedInterior = report.skipped.find((s) => s.id === 'interior_1');
    assert.ok(skippedDetail, 'detail 必须出现在 skipped 里（不能静默丢弃）');
    assert.equal(skippedDetail.code, PARTIAL_VIEW_EXCLUSION_CODE);
    assert.match(skippedDetail.reason, /局部特写/);
    assert.ok(skippedInterior, 'interior 必须出现在 skipped 里');
    assert.deepEqual(report.photoScope.wholeModel.sort(), ['front_0', 'top_88']);
    assert.deepEqual(report.photoScope.excludedPartial.map((x) => x.id).sort(), ['detail_1', 'interior_1']);
    assert.match(report.photoScope.note, /只评整机视角/);

    // ③ 均值口径自证：分母里有几张、排除了几张
    assert.equal(report.overall.scoreBasis.scoredPhotos, 2);
    assert.equal(report.overall.scoreBasis.excludedPartialViews, 2);
    assert.equal(report.overall.scoreBasis.wholeModelViews, 2);
    assert.match(report.overall.scoreBasis.note, /局部拆解\/特写图按默认范围排除/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDiff --photo：点名的 detail 照常打分（单图诊断不被默认范围策略误伤），但不算整机通过', async () => {
  const cat = loadCatalog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-scope-explicit-'));
  try {
    const proj = projectModelBoxesOrtho(MODEL, cat, { az: 0, el: 0, w: 320, h: 320 });
    fs.writeFileSync(path.join(tmpDir, 'detail.png'), await projToPhotoPng(proj));

    const report = await runDiff(MODEL, cat, {
      photos: [
        { id: 'front_0', file: 'detail.png', kind: 'exterior', azimuth: 0, elevation: 5 },
        { id: 'detail_1', file: 'detail.png', kind: 'detail', azimuth: 0, elevation: 5 },
      ],
    }, tmpDir, {
      outDir: path.join(tmpDir, 'out'),
      width: 320,
      height: 320,
      mode: 'fixed',
      noBrowser: true,
      photo: 'detail_1',
    });

    assert.deepEqual(report.photos.map((r) => r.id), ['detail_1'], '点名后只评这一张');
    const row = report.photos[0];
    assert.equal(row.scope, 'partial');
    assert.equal(row.scopeExplicit, true);
    assert.equal(typeof row.score, 'number');
    assert.match(row.scopeReason, /仅作单图诊断/);
    assert.equal(report.structuralGate.passed, false, '只有局部视角不得算整机通过');
    assert.equal(report.structuralGate.noWholeModelView, true);
    assert.deepEqual(report.photoScope.includedPartial.map((x) => x.id), ['detail_1']);
    assert.deepEqual(report.photoScope.photoFilter, ['detail_1']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDiff：清单 includeInDiff:true 与 opts.includePartialViews 是另外两条显式放行路径', async () => {
  const cat = loadCatalog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-scope-optin-'));
  try {
    const proj = projectModelBoxesOrtho(MODEL, cat, { az: 0, el: 5, w: 320, h: 320 });
    fs.writeFileSync(path.join(tmpDir, 'a.png'), await projToPhotoPng(proj));

    const photos = [
      { id: 'front_0', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 5 },
      { id: 'detail_field', file: 'a.png', kind: 'detail', azimuth: 0, elevation: 5, includeInDiff: true },
      { id: 'module_auto', file: 'a.png', kind: 'module', azimuth: 0, elevation: 5 },
    ];

    const byField = await runDiff(MODEL, cat, { photos }, tmpDir, {
      outDir: path.join(tmpDir, 'out-field'), width: 320, height: 320, mode: 'fixed', noBrowser: true,
    });
    assert.deepEqual(byField.photos.map((r) => r.id).sort(), ['detail_field', 'front_0']);
    assert.equal(byField.photos.find((r) => r.id === 'detail_field').scope, 'partial');

    const byFlag = await runDiff(MODEL, cat, { photos }, tmpDir, {
      outDir: path.join(tmpDir, 'out-flag'), width: 320, height: 320, mode: 'fixed', noBrowser: true, includePartialViews: true,
    });
    assert.deepEqual(byFlag.photos.map((r) => r.id).sort(), ['detail_field', 'front_0', 'module_auto']);
    assert.equal(byFlag.photoScope.allowPartialViews, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDiff：未知 kind 进 ignoredKinds（留痕），且不冒充视角', async () => {
  const cat = loadCatalog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-scope-unknown-'));
  try {
    const proj = projectModelBoxesOrtho(MODEL, cat, { az: 0, el: 5, w: 320, h: 320 });
    fs.writeFileSync(path.join(tmpDir, 'a.png'), await projToPhotoPng(proj));
    const report = await runDiff(MODEL, cat, {
      photos: [
        { id: 'front_0', file: 'a.png', kind: 'exterior', azimuth: 0, elevation: 5 },
        { id: 'mystery', file: 'a.png', kind: 'panorama', azimuth: 0, elevation: 5 },
      ],
    }, tmpDir, { outDir: path.join(tmpDir, 'out'), width: 320, height: 320, mode: 'fixed', noBrowser: true });
    assert.deepEqual(report.photos.map((r) => r.id), ['front_0']);
    assert.deepEqual(report.photoScope.ignoredKinds.map((x) => x.id), ['mystery']);
    assert.equal(report.photoScope.ignoredKinds[0].code, 'unknown-kind');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDiff：只剩局部视角且没有整机视角时，报错文案要指向范围策略而不是「模型太差」', async () => {
  const cat = loadCatalog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-scope-empty-'));
  try {
    const proj = projectModelBoxesOrtho(MODEL, cat, { az: 0, el: 5, w: 320, h: 320 });
    fs.writeFileSync(path.join(tmpDir, 'd.png'), await projToPhotoPng(proj));
    await assert.rejects(
      () => runDiff(MODEL, cat, { photos: [{ id: 'd1', file: 'd.png', kind: 'detail', azimuth: 0, elevation: 5 }] }, tmpDir, {
        outDir: path.join(tmpDir, 'out'), width: 320, height: 320, mode: 'fixed', noBrowser: true,
      }),
      (err) => {
        assert.match(err.message, /全部照片被跳过/);
        assert.match(err.message, /局部拆解\/特写图：默认整机 diff 只评整机视角/);
        assert.match(err.message, /--photo/);
        return true;
      },
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
