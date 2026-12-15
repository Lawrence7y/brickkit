// 实拍对账回归（三）：**掩膜降级要可复核**——不捏造分数，也不掩盖「这一视角其实没量到」。
//
// 缺陷背景（实拍 A/B 对照 out/astra-ab/kit/final/report.json）：
//   6 张拆解照的掩膜退化成中心椭圆（`ellipse-fallback`），报告里只有一个 `degraded: true`
//   与一条「均值降权 0.3」的全局 note：
//     · 看不出是哪条背景通道失败、边界吸收率/背景占比是多少、门槛是多少；
//     · 看不出「按 0.3 计入均值的那 0.59 分其实是椭圆与整机轮廓的 IoU」；
//     · 看不出该补拍还是该改清单（`subject` 主体框 / 外部掩膜）。
//   于是这条信息既被用来撑高总分（捏造），又在讨论模型时被「反正降权了」敷衍过去（掩盖）。
//
// 本文件锁定：逐视角的掩膜证据（code / reason / hint / usable / meanWeight）+ 报告级记账，
// 且**不改**任何既有口径（overall.score 的公式、0.3 权重、0.6/structuralGate 阈值全部不动）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { mergeCatalogParts } from '../src/core/core.js';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';
import { runDiff, extractPhotoMask } from '../src/core/diff.js';
// 掩膜证据是 diff 的内部子模块（门面导出基线锁 60 个符号，不往上加）
import { classifyMaskEvidence, summarizeMaskEvidence, DEGRADED_MEAN_WEIGHT } from '../src/core/diff/mask-evidence.js';
import { MASK_HEIGHT } from '../src/core/diff/mask-extract.js';

function loadCatalog() {
  const partsBase = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8')).parts;
  const partsLdraw = JSON.parse(fs.readFileSync('catalog/parts-ldraw.json', 'utf8')).parts;
  const colors = JSON.parse(fs.readFileSync('catalog/colors.json', 'utf8')).colors;
  return { parts: mergeCatalogParts(partsLdraw, partsBase), colors };
}

const MODEL = {
  meta: { name: 'astra-mask-fixture', front: '+z' },
  parts: [
    { id: 'b1', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    { id: 'b2', part: '3001', color: 14, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
  ],
};

async function projToPhotoPng(proj) {
  const { w, h, rgba, mask } = proj;
  const out = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    const o = i * 4;
    if (mask[i]) { out[o] = rgba[o]; out[o + 1] = rgba[o + 1]; out[o + 2] = rgba[o + 2]; }
    else { out[o] = 240; out[o + 1] = 240; out[o + 2] = 240; }
    out[o + 3] = 255;
  }
  return sharp(out, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

/** 一张「没有背景」的噪声底图：四边全是高频花纹，四边洪泛必然失败 → 椭圆保底 */
async function noisyPhotoPng(w = 320, h = 320) {
  const buf = Buffer.alloc(w * h * 4);
  let seed = 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const o = (y * w + x) * 4;
      const v = rnd();
      buf[o] = Math.round(20 + v * 200);
      buf[o + 1] = Math.round(30 + rnd() * 190);
      buf[o + 2] = Math.round(10 + rnd() * 200);
      buf[o + 3] = 255;
    }
  }
  return sharp(buf, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
}

// ------------------------------------------------------------------ 纯函数：逐路径说明
test('classifyMaskEvidence：成功路径 = 可用，且不伪造理由', () => {
  const ev = classifyMaskEvidence({ maskPath: 'subject-flood', degraded: false, maskConfidence: 0.93, fgComponents: { count: 2, main: 0.9, major: 0.95 } });
  assert.equal(ev.usable, true);
  assert.equal(ev.code, 'ok');
  assert.equal(ev.meanWeight, 1);
  assert.equal(ev.confidence, 0.93);
  assert.match(ev.reason, /subject-flood/);
  assert.equal(ev.hint, null);
});

test('classifyMaskEvidence：椭圆保底 = 不可用，理由里必须有实测值与门槛', () => {
  const ev = classifyMaskEvidence({
    maskPath: 'ellipse-fallback',
    degraded: true,
    maskConfidence: 0.922,
    degradeReason: { code: 'ellipse-fallback', border: 0.9223, bgRatio: 0.9277, borderOk: 0.97, borderFloor: 0.85, bgMax: 0.92, tol: 48 },
  });
  assert.equal(ev.usable, false);
  assert.equal(ev.code, 'ellipse-fallback');
  assert.equal(ev.meanWeight, DEGRADED_MEAN_WEIGHT);
  assert.match(ev.reason, /背景基准不成立/);
  assert.match(ev.reason, /背景占比 0\.928 > 0\.92/, '必须给出实际触发的那一条实测值与门槛');
  assert.ok(!/0\.922 < 0\.85/.test(ev.reason), '不得把没发生的比较（吸收率其实已过 0.85）写进理由');
  assert.match(ev.reason, /不是实拍轮廓/);
  assert.match(ev.hint, /subject/, '必须给出补救动作');
  assert.deepEqual(ev.evidence, {
    code: 'ellipse-fallback', border: 0.9223, bgRatio: 0.9277, borderOk: 0.97, borderFloor: 0.85, bgMax: 0.92, tol: 48,
  }, '原始实测证据必须原样保留，便于复算门槛');
});

test('classifyMaskEvidence：*‑marginal 两类要区分「四边通道」与「主体框通道」', () => {
  const border = classifyMaskEvidence({
    maskPath: 'single-bg-flood-marginal', degraded: true,
    degradeReason: { code: 'border-marginal', border: 0.9, borderOk: 0.97, bgRatio: 0.5, tol: 30 },
  });
  assert.equal(border.usable, false);
  assert.equal(border.code, 'border-marginal');
  assert.match(border.reason, /四边单基准/);
  assert.match(border.hint, /subject/);

  const subject = classifyMaskEvidence({
    maskPath: 'subject-flood-marginal', degraded: true,
    degradeReason: { code: 'subject-marginal', mainRatio: 0.4, minMain: 0.55 },
  });
  assert.equal(subject.usable, false);
  assert.equal(subject.code, 'subject-marginal');
  assert.match(subject.reason, /最大前景连通块占比 0\.4/);
  assert.match(subject.reason, /真实轮廓但不完整/);
});

test('classifyMaskEvidence：说明书页掩膜永不降级；贴边掩膜算可用但要标注取景问题', () => {
  const manual = classifyMaskEvidence({ maskPath: 'near-white-flood', degraded: false }, { kind: 'manual' });
  assert.equal(manual.usable, true);
  assert.equal(manual.code, 'ok');
  assert.match(manual.reason, /说明书页/);

  const clipped = classifyMaskEvidence({ maskPath: 'subject-flood', degraded: false }, { frameClipped: ['-x', '+x'] });
  assert.equal(clipped.usable, true);
  assert.equal(clipped.code, 'frame-clipped');
  assert.deepEqual(clipped.frameClipped, ['-x', '+x']);
  assert.match(clipped.reason, /取景/);
  assert.match(clipped.hint, /留 5% 以上背景/);
});

test('classifyMaskEvidence：没有掩膜诊断信息时明确说「未走掩膜通道」，不假装可用', () => {
  const none = classifyMaskEvidence(null);
  assert.equal(none.usable, false);
  assert.equal(none.code, 'no-mask');
});

test('summarizeMaskEvidence：逐条记账，不可用视角带分数、权重与补救建议', () => {
  const rows = [
    { id: 'a', kind: 'exterior', score: 0.7, maskEvidence: classifyMaskEvidence({ maskPath: 'subject-flood', degraded: false }) },
    { id: 'b', kind: 'detail', score: 0.59, maskEvidence: classifyMaskEvidence({ maskPath: 'ellipse-fallback', degraded: true }) },
  ];
  const s = summarizeMaskEvidence(rows);
  assert.equal(s.total, 2);
  assert.equal(s.usable, 1);
  assert.equal(s.unusable, 1);
  assert.equal(s.byCode['ellipse-fallback'], 1);
  assert.equal(s.unusableViews[0].id, 'b');
  assert.equal(s.unusableViews[0].score, 0.59);
  assert.equal(s.unusableViews[0].weight, DEGRADED_MEAN_WEIGHT);
  assert.match(s.note, /口径未改/);
  assert.match(s.note, /不得作为「模型通过」的证据/);
});

// ------------------------------------------------------------------ 真实掩膜：椭圆保底的证据链
test('extractPhotoMask：四边洪泛失败时给出 degradeReason（含实测值与门槛），掩膜行为不变', async () => {
  const buf = await noisyPhotoPng();
  const m = await extractPhotoMask(buf, { height: MASK_HEIGHT });
  assert.equal(m.degraded, true);
  assert.equal(m.maskPath, 'ellipse-fallback');
  assert.ok(m.degradeReason, '必须记录退化原因');
  assert.equal(m.degradeReason.code, 'ellipse-fallback');
  assert.ok(Number.isFinite(m.degradeReason.border));
  assert.ok(Number.isFinite(m.degradeReason.bgRatio));
  assert.equal(m.degradeReason.borderFloor, 0.85);
  assert.equal(m.degradeReason.bgMax, 0.92);
  // 掩膜内容口径不变：椭圆保底仍是中心 42% 半轴的椭圆
  let fg = 0;
  for (let i = 0; i < m.mask.length; i++) fg += m.mask[i];
  const ratio = fg / (m.w * m.h);
  assert.ok(ratio > 0.5 && ratio < 0.58, `椭圆保底面积占比应约 π*0.42²≈0.554，实得 ${ratio}`);
});

test('extractPhotoMask：subject 是全幅框时如实记账「等于没给」，不静默退回四边通道', async () => {
  const buf = await noisyPhotoPng();
  const m = await extractPhotoMask(buf, { height: MASK_HEIGHT, subject: [0, 0, 1, 1] });
  assert.equal(m.maskPath, 'ellipse-fallback');
  assert.equal(m.degradeReason.subjectIgnored.code, 'full-frame');
  assert.match(m.degradeReason.subjectIgnored.reason, /等于没给主体框/);

  const small = await extractPhotoMask(buf, { height: MASK_HEIGHT, subject: [0.5, 0.5, 0.001, 0.001] });
  assert.equal(small.degradeReason?.subjectIgnored?.code ?? small.subjectIgnored?.code, 'rect-too-small');
});

// ------------------------------------------------------------------ runDiff 集成
test('runDiff：降级掩膜的视角逐条记账，overall 口径与权重一字不改', async () => {
  const cat = loadCatalog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-mask-'));
  try {
    const good = projectModelBoxesOrtho(MODEL, cat, { az: 0, el: 5, w: 320, h: 320 });
    fs.writeFileSync(path.join(tmpDir, 'good.png'), await projToPhotoPng(good));
    fs.writeFileSync(path.join(tmpDir, 'noisy.png'), await noisyPhotoPng());

    const report = await runDiff(MODEL, cat, {
      photos: [
        { id: 'front_0', file: 'good.png', kind: 'exterior', azimuth: 0, elevation: 5 },
        { id: 'noisy_90', file: 'noisy.png', kind: 'exterior', azimuth: 90, elevation: 5 },
      ],
    }, tmpDir, { outDir: path.join(tmpDir, 'out'), width: 320, height: 320, mode: 'fixed', noBrowser: true });

    const rowGood = report.photos.find((r) => r.id === 'front_0');
    const rowNoisy = report.photos.find((r) => r.id === 'noisy_90');

    // 逐视角证据
    assert.equal(rowGood.scoreUsable, true);
    assert.equal(rowGood.meanWeight, 1);
    assert.equal(rowNoisy.scoreUsable, false);
    assert.equal(rowNoisy.meanWeight, DEGRADED_MEAN_WEIGHT);
    assert.equal(rowNoisy.maskEvidence.code, 'ellipse-fallback');
    assert.match(rowNoisy.maskEvidence.reason, /不是实拍轮廓/);

    // 报告级记账
    const mq = report.overall.maskQuality;
    assert.equal(mq.total, 2);
    assert.equal(mq.unusable, 1);
    assert.equal(mq.degradedWeight, DEGRADED_MEAN_WEIGHT);
    assert.deepEqual(mq.unusableViews.map((x) => x.id), ['noisy_90']);
    assert.equal(mq.unusableViews[0].weight, DEGRADED_MEAN_WEIGHT);
    assert.match(mq.note, /不得作为「模型通过」的证据/);

    // 口径未改：overall.score 仍等于「非降级权重 1、降级权重 0.3」的加权均值
    const expect = (rowGood.score * 1 + rowNoisy.score * DEGRADED_MEAN_WEIGHT) / (1 + DEGRADED_MEAN_WEIGHT);
    assert.ok(Math.abs(report.overall.score - expect) < 1e-9, `overall.score 口径必须不变：${report.overall.score} vs ${expect}`);
    assert.deepEqual(report.overall.degradedPhotos, ['noisy_90']);
    assert.equal(report.overall.scoreBasis.degradedWeight, DEGRADED_MEAN_WEIGHT);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDiff：external 掩膜（已审查）走外部通道时可用性与证据一致', async () => {
  const cat = loadCatalog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-mask-ext-'));
  try {
    const proj = projectModelBoxesOrtho(MODEL, cat, { az: 0, el: 5, w: 320, h: 320 });
    const photoBuf = await projToPhotoPng(proj);
    fs.writeFileSync(path.join(tmpDir, 'photo.png'), photoBuf);
    // 外部二值掩膜：直接用渲染掩膜当「人工审查过的前景」
    const ext = Buffer.alloc(proj.w * proj.h);
    for (let i = 0; i < ext.length; i++) ext[i] = proj.mask[i] ? 255 : 0;
    const extPng = await sharp(ext, { raw: { width: proj.w, height: proj.h, channels: 1 } }).png().toBuffer();
    fs.mkdirSync(path.join(tmpDir, 'masks'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'masks', 'photo.png'), extPng);
    const crypto = await import('node:crypto');
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

    const report = await runDiff(MODEL, cat, {
      photos: [{
        id: 'ext_0', file: 'photo.png', kind: 'exterior', azimuth: 0, elevation: 5,
        foregroundMask: {
          file: 'masks/photo.png', sha256: sha(extPng), photoSha256: sha(photoBuf),
          method: 'test', reviewed: true, note: '回归夹具：用渲染掩膜充当已审查外部掩膜',
        },
      }],
    }, tmpDir, { outDir: path.join(tmpDir, 'out'), width: 320, height: 320, mode: 'fixed', noBrowser: true });

    const row = report.photos[0];
    assert.equal(row.maskEvidence.path, 'external-mask-png');
    assert.equal(row.scoreUsable, true);
    assert.equal(row.maskEvidence.code, 'ok');
    assert.ok(row.externalMask, '外部掩膜的实际指纹必须留档');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
