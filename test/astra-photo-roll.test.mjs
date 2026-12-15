// 实拍对账回归（二）：**滚转证据**——没有证据就不转。
//
// 缺陷背景（实拍 A/B 对照 out/astra-ab/kit/final/report.json）：
//   ① 俯视照的 4 向实得分是 roll=0 → 0.2861、roll=180 → 0.2896（差 0.0035，纯噪声），
//      报告却写成「相机滚转 180°」，并把该角冻结进正式打分；
//   ② 同一个模型的正视照在 CPU 快速投影下 4 个滚转角分数**完全相同**（模型近似四向对称），
//      粗扫照样在 4 个角里「挑最高」，噪声票还会投票给全局 roll 共识；
//   ③ 降级掩膜（椭圆保底）的 4 向分差同样被当成机位证据。
//
// 本文件锁定：非零滚转必须带证据（增益 + 四分之一转的长宽比），否则保持 roll=0 并把
// 候选角/增益/拒绝理由写进报告；显式 `photos[].roll` 与 `diff --roll` 永远优先。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { mergeCatalogParts } from '../src/core/core.js';
import { projectModelBoxesOrtho } from '../src/core/cpu-raster.js';
import { runDiff, normalizeLockedRoll } from '../src/core/diff.js';
// 滚转证据门槛是 diff 的内部子模块（门面导出基线锁 60 个符号，不往上加）
import { decideRoll, ROLL_MIN_GAIN, QUARTER_MIN_ASPECT, QUARTER_TURNS } from '../src/core/diff/roll-evidence.js';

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

/** 四向试验记录构造器：pick 按 roll 给出 */
const trials = (picks, aspects = {}) => [0, 90, 180, 270].map((roll) => ({
  roll,
  pick: picks[roll],
  bboxAspectSim: aspects[roll] ?? 0.9,
  silhouetteIoU: picsIou(picks[roll]),
}));
function picsIou(pick) { return Math.max(0, Math.min(1, pick)); }

// ------------------------------------------------------------------ 纯函数：无证据不转
test('decideRoll：roll=0 已是最优时不动（四向对称模型的常态）', () => {
  const d = decideRoll({ trials: trials({ 0: 0.44, 90: 0.44, 180: 0.44, 270: 0.44 }, { 0: 0.9063, 90: 0.9063, 180: 0.9063, 270: 0.9063 }) });
  assert.equal(d.roll, 0);
  assert.equal(d.source, 'upright-already-zero');
  assert.deepEqual(d.trials.map((t) => t.roll), [0, 90, 180, 270], '4 向实得分必须留档');
});

test('decideRoll：0.0035 的抖动不算相机滚转（实拍 A/B 对照的俯视照原值）', () => {
  const d = decideRoll({ trials: trials(
    { 0: 0.2861, 90: 0.2498, 180: 0.2896, 270: 0.2511 },
    { 0: 0.9103, 90: 0.7831, 180: 0.9103, 270: 0.7831 },
  ) });
  assert.equal(d.requested, 180, '候选角照实给出，不隐瞒');
  assert.equal(+d.gain.toFixed(4), 0.0035);
  assert.equal(d.roll, 0, '增益低于证据门槛时必须保持 roll=0');
  assert.equal(d.source, 'negligible-gain');
  assert.match(d.reason, /择优噪声量级/);
});

test('decideRoll：真正躺倒的照片（增益大 + 长宽比变好）才采纳 90°/270°', () => {
  for (const roll of QUARTER_TURNS) {
    const d = decideRoll({ trials: trials(
      { 0: 0.30, 90: roll === 90 ? 0.52 : 0.31, 180: 0.31, 270: roll === 270 ? 0.52 : 0.30 },
      { 0: 0.52, 90: 0.88, 180: 0.52, 270: 0.88 },
    ) });
    assert.equal(d.requested, roll);
    assert.equal(d.roll, roll, `roll=${roll} 有充分证据时必须采纳`);
    assert.equal(d.source, 'evidenced-gain');
    assert.ok(d.gain >= ROLL_MIN_GAIN);
  }
});

test('decideRoll：四分之一转但长宽比变差 → 判为轮廓巧合，不采纳', () => {
  const d = decideRoll({ trials: trials(
    { 0: 0.30, 90: 0.45, 180: 0.30, 270: 0.29 },
    { 0: 0.90, 90: 0.60, 180: 0.90, 270: 0.60 },   // 90° 会让包围盒长宽互换，这里反而更差
  ) });
  assert.equal(d.requested, 90);
  assert.ok(d.gain >= ROLL_MIN_GAIN);
  assert.equal(d.roll, 0);
  assert.equal(d.source, 'aspect-not-improved');
  assert.match(d.reason, /轮廓巧合/);
});

test('decideRoll：四分之一转长宽比虽未变差但太低（< 0.70）→ 不采纳', () => {
  const d = decideRoll({ trials: trials(
    { 0: 0.30, 90: 0.46, 180: 0.30, 270: 0.30 },
    { 0: 0.50, 90: 0.55, 180: 0.50, 270: 0.50 },
  ) });
  assert.equal(d.roll, 0);
  assert.equal(d.source, 'aspect-unsupported');
  assert.ok(QUARTER_MIN_ASPECT === 0.7);
  assert.match(d.reason, /0\.7/);
});

test('decideRoll：降级掩膜的 4 向分差一律不作证据（椭圆不是实拍轮廓）', () => {
  const d = decideRoll({
    degraded: true,
    trials: trials({ 0: 0.30, 90: 0.60, 180: 0.58, 270: 0.59 }, { 0: 0.5, 90: 0.95, 180: 0.5, 270: 0.95 }),
  });
  assert.equal(d.requested, 90);
  assert.equal(d.roll, 0);
  assert.equal(d.source, 'degraded-mask');
  assert.match(d.reason, /降级/);
});

test('decideRoll：显式 photos[].roll 与 diff --roll 永远优先于任何推断', () => {
  const weak = trials({ 0: 0.50, 90: 0.30, 180: 0.29, 270: 0.28 }, { 0: 0.9, 90: 0.5, 180: 0.9, 270: 0.5 });
  const explicit = decideRoll({ trials: weak, explicitRoll: 270 });
  assert.equal(explicit.roll, 270);
  assert.equal(explicit.source, 'explicit');
  assert.equal(explicit.adopted, true);

  const locked = decideRoll({ trials: weak, explicitRoll: 270, lockedRoll: 90 });
  assert.equal(locked.roll, 90, '--roll 锁定角压过清单标注');
  assert.equal(locked.source, 'locked');

  // 显式角度与掩膜是否降级无关：拍摄者标注的就是机位事实
  const lockedDegraded = decideRoll({ trials: weak, lockedRoll: 180, degraded: true });
  assert.equal(lockedDegraded.roll, 180);
  assert.equal(lockedDegraded.source, 'locked');
});

test('decideRoll：没有 4 向记录时保持 0（不猜角度）', () => {
  const d = decideRoll({ trials: null });
  assert.equal(d.roll, 0);
  assert.equal(d.source, 'no-trials');
  assert.deepEqual(d.trials, []);
});

// ------------------------------------------------------------------ runDiff 集成（CPU 渲染）
/** 长条形模型：正视必然宽扁，用来构造「照片里躺倒」的真实证据 */
const WIDE_MODEL = {
  meta: { name: 'astra-roll-fixture', front: '+z' },
  parts: [
    { id: 'a', part: '3001', color: 4, at: [0, 0, 0], rot: 0, up: '+y', step: 1 },
    { id: 'b', part: '3001', color: 4, at: [0, 3, 0], rot: 0, up: '+y', step: 2 },
    { id: 'c', part: '3001', color: 14, at: [4, 0, 0], rot: 0, up: '+y', step: 3 },
    { id: 'd', part: '3001', color: 14, at: [4, 3, 0], rot: 0, up: '+y', step: 4 },
  ],
};

test('runDiff：照片与渲染几乎四向对称时保持 roll=0，并把 4 向实得分写进 rollDecision', async () => {
  const cat = loadCatalog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-roll-'));
  try {
    // 立方体塔：任何 90° 滚转的轮廓都近似相同 → 4 向分差只可能是噪声
    const cube = {
      meta: { name: 'cube', front: '+z' },
      parts: [0, 1, 2].map((k) => ({ id: `c${k}`, part: '3001', color: 4, at: [0, k * 3, 0], rot: 0, up: '+y', step: k + 1 })),
    };
    const proj = projectModelBoxesOrtho(cube, cat, { az: 0, el: 88, w: 320, h: 320 });
    fs.writeFileSync(path.join(tmpDir, 'top.png'), await projToPhotoPng(proj));
    const report = await runDiff(cube, cat, {
      photos: [{ id: 'top_88', file: 'top.png', kind: 'top', azimuth: 0, elevation: 88 }],
    }, tmpDir, { outDir: path.join(tmpDir, 'out'), width: 320, height: 320, mode: 'fixed', noBrowser: true });

    const row = report.photos[0];
    assert.equal(row.roll, 0, '没有证据不得滚转');
    const rd = row.poseDecision.rollDecision;
    assert.ok(rd, '滚转决策必须留档');
    assert.equal(rd.trials.length, 4, '4 向实得分必须逐条留档');
    assert.ok(['upright-already-zero', 'negligible-gain', 'aspect-not-improved', 'aspect-unsupported'].includes(rd.source), `未采纳的滚转要写明理由，实得 ${rd.source}`);
    assert.equal(rd.appliedRoll, 0);
    assert.ok(Number.isFinite(rd.gain));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDiff：照片确实是躺倒的（旋转 90°）→ 有证据时照常采纳该滚转', async () => {
  const cat = loadCatalog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-roll-pos-'));
  try {
    const proj = projectModelBoxesOrtho(WIDE_MODEL, cat, { az: 0, el: 0, w: 320, h: 320 });
    const upright = await projToPhotoPng(proj);
    const sideways = await sharp(upright).rotate(90).png().toBuffer();
    fs.writeFileSync(path.join(tmpDir, 'upright.png'), upright);
    fs.writeFileSync(path.join(tmpDir, 'sideways.png'), sideways);

    const report = await runDiff(WIDE_MODEL, cat, {
      photos: [
        { id: 'upright_0', file: 'upright.png', kind: 'exterior', azimuth: 0, elevation: 0 },
        { id: 'sideways_0', file: 'sideways.png', kind: 'exterior', azimuth: 0, elevation: 0 },
      ],
    }, tmpDir, { outDir: path.join(tmpDir, 'out'), width: 320, height: 320, mode: 'fixed', noBrowser: true });

    const rowU = report.photos.find((r) => r.id === 'upright_0');
    const rowS = report.photos.find((r) => r.id === 'sideways_0');
    assert.equal(rowU.roll, 0, '正放的照片不该被转');
    assert.ok(rowS.roll === 90 || rowS.roll === 270, `躺倒的照片应被转到 90/270，实得 ${rowS.roll}`);
    const rdS = rowS.poseDecision.rollDecision;
    assert.equal(rdS.source, 'evidenced-gain');
    assert.equal(rdS.requestedRoll, rowS.roll);
    assert.ok(rdS.gain >= ROLL_MIN_GAIN, `增益 ${rdS.gain} 应达证据门槛`);
    // 采纳滚转后应当贴合实拍（正放照片与之同源，IoU 接近 1；躺倒照片重采样后略低但仍应很高）
    assert.ok(rowS.silhouetteIoU > 0.75, `躺倒照片采纳滚转后应贴合实拍，实得 ${rowS.silhouetteIoU}`);
    assert.ok(rowU.silhouetteIoU > 0.75);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDiff：显式 photos[].roll 与 --roll 锁定时一律按指定角打分并留证', async () => {
  const cat = loadCatalog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-roll-explicit-'));
  try {
    const proj = projectModelBoxesOrtho(WIDE_MODEL, cat, { az: 0, el: 0, w: 320, h: 320 });
    fs.writeFileSync(path.join(tmpDir, 'front.png'), await projToPhotoPng(proj));

    // ① 清单显式 roll=90：即便 0 分更高也必须按 90 打分
    const byAnnotation = await runDiff(WIDE_MODEL, cat, {
      photos: [{ id: 'front_0', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 90 }],
    }, tmpDir, { outDir: path.join(tmpDir, 'out-a'), width: 320, height: 320, mode: 'fixed', noBrowser: true });
    assert.equal(byAnnotation.photos[0].roll, 90);
    const rdA = byAnnotation.photos[0].poseDecision.rollDecision;
    assert.equal(rdA.source, 'explicit');
    assert.equal(rdA.appliedSource, 'explicit');

    // ② diff --roll 180：锁定角压过一切
    const byLock = await runDiff(WIDE_MODEL, cat, {
      photos: [{ id: 'front_0', file: 'front.png', kind: 'exterior', azimuth: 0, elevation: 0, roll: 90 }],
    }, tmpDir, { outDir: path.join(tmpDir, 'out-b'), width: 320, height: 320, mode: 'fixed', noBrowser: true, roll: 180 });
    assert.equal(byLock.photos[0].roll, 180);
    assert.equal(byLock.lockedRoll, 180);
    const rdB = byLock.photos[0].poseDecision.rollDecision;
    assert.equal(rdB.source, 'locked');
    assert.equal(normalizeLockedRoll(180), 180);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('runDiff joint：粗扫候选角未被全局共识采纳时，报告必须写出是谁否决了它', async () => {
  const cat = loadCatalog();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brickkit-astra-roll-joint-'));
  try {
    const proj = projectModelBoxesOrtho(WIDE_MODEL, cat, { az: 0, el: 0, w: 320, h: 320 });
    const upright = await projToPhotoPng(proj);
    const sideways = await sharp(upright).rotate(90).png().toBuffer();
    fs.writeFileSync(path.join(tmpDir, 'upright.png'), upright);
    fs.writeFileSync(path.join(tmpDir, 'sideways.png'), sideways);

    const report = await runDiff(WIDE_MODEL, cat, {
      photos: [
        { id: 'upright_0', file: 'upright.png', kind: 'exterior', azimuth: 0, elevation: 0 },
        { id: 'sideways_0', file: 'sideways.png', kind: 'exterior', azimuth: 0, elevation: 0 },
      ],
    }, tmpDir, { outDir: path.join(tmpDir, 'out'), width: 320, height: 320, mode: 'joint', noBrowser: true });

    assert.ok(report.rollDiagnostics, 'joint 必须给出 roll 共识诊断');
    for (const row of report.photos) {
      const rd = row.poseDecision.rollDecision;
      assert.ok(rd, `${row.id} 缺 rollDecision`);
      assert.ok(Number.isInteger(rd.requestedRoll), `${row.id} 必须记录候选角`);
      assert.ok(Number.isInteger(rd.appliedRoll), `${row.id} 必须记录实际打分角`);
      if (rd.requestedRoll !== rd.appliedRoll) {
        assert.ok(rd.overriddenReason, `${row.id} 候选角 ${rd.requestedRoll} 与实际 ${rd.appliedRoll} 不同时必须写明理由`);
      }
    }
    // 单张侧视照片的滚转票不足以形成共识（需 ≥2/3），全局 roll 必须为 0
    assert.equal(report.rollDelta, 0);
    assert.equal(report.rollDiagnostics.adopted, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
