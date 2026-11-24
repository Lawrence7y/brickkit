/**
 * 第六轮：平视实拍「暗零件被前景掩膜吞掉」的定向回归。
 *
 * 覆盖的是**实际失效路径**（不是泛泛的掩膜冒烟）：
 *   right_90 的主体框上沿落在离焦暗背景带 → 背景基准簇里出现极暗簇（L≈14）
 *   → 框边洪泛第一档容差就把黑色机身 / 深蓝尾件 / 机头黑斜面整块吞成背景。
 *
 * 三条互补断言：
 *   1. 三个已知暗件必须在前景（修复前实测全部为 0）；
 *   2. 离焦暗背景与桌面阴影必须仍是背景（防止用「整片当前景」蒙混过关）；
 *   3. 真实透景孔洞必须保留 + 俯/仰视/白纸背景用例不得触发救援（灯笼空腔回归）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask } from '../src/core/diff.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const PHOTOS = path.join(ROOT, 'out/photo-fidelity/baseline-local/photos.verified.json');
const DIR = 'D:/bingdown/黄灰小飞船';
const SAMPLES = path.join(ROOT, 'out/photo-fidelity/round6/mask-eval-samples.json');
const hasFixture = fs.existsSync(PHOTOS) && fs.existsSync(DIR) && fs.existsSync(SAMPLES);

async function maskAt(photoId, points) {
  const set = JSON.parse(fs.readFileSync(PHOTOS, 'utf8'));
  const p = set.photos.find((q) => q.id === photoId);
  const buf = fs.readFileSync(path.join(DIR, p.file));
  const m = await extractPhotoMask(buf, { subject: p.subject ?? null, height: 512, elevation: p.elevation ?? null });
  const sx = m.w / p.width, sy = m.h / p.height;
  return points.map((q) => {
    const x = Math.min(m.w - 1, Math.max(0, Math.round(q.x * sx)));
    const y = Math.min(m.h - 1, Math.max(0, Math.round(q.y * sy)));
    return { ...q, v: m.mask[y * m.w + x] ? 1 : 0 };
  });
}

test('M6.1：三个已知暗件（黑色机身/深蓝尾件/机头黑斜面）必须在前景', { skip: !hasFixture && '缺少实拍样本' }, async () => {
  const pts = await maskAt('right_90', [
    { id: 'blackBody', x: 1200, y: 700 },
    { id: 'darkBlueTail', x: 1400, y: 600 },
    { id: 'blackNoseSlope', x: 450, y: 600 },
  ]);
  for (const p of pts) assert.equal(p.v, 1, `${p.id} 应在前景（第六轮修复点）`);
});

test('M6.2：离焦暗背景与桌面阴影必须仍被判为背景（不得用整片当前景蒙混）', { skip: !hasFixture && '缺少实拍样本' }, async () => {
  const pts = await maskAt('right_90', [
    { id: 'defocusDark', x: 900, y: 430 },
    { id: 'defocusGrey', x: 700, y: 420 },
    { id: 'defocusMid', x: 1250, y: 420 },
    { id: 'shadowLeft', x: 400, y: 848 },
    { id: 'shadowUnder', x: 700, y: 852 },
  ]);
  for (const p of pts) assert.equal(p.v, 0, `${p.id} 应为背景`);
});

test('M6.3：留出视角 left_270 的大块暗件也在前景（不是只对开发样本过拟合）', { skip: !hasFixture && '缺少实拍样本' }, async () => {
  const pts = await maskAt('left_270', [
    { id: 'mainBody', x: 609, y: 699 },
    { id: 'tailBlock', x: 1363, y: 565 },
    { id: 'upperBand', x: 839, y: 426 },
  ]);
  const recovered = pts.filter((p) => p.v === 1).length;
  assert.ok(recovered >= 2, `留出视角至少找回 2/3 暗件，实测 ${recovered}/3`);
});

test('M6.4：BRICKKIT_LEGACY_MASK=1 能复现修复前行为（旧/新对照可复跑）', { skip: !hasFixture && '缺少实拍样本' }, async () => {
  const set = JSON.parse(fs.readFileSync(PHOTOS, 'utf8'));
  const p = set.photos.find((q) => q.id === 'right_90');
  const buf = fs.readFileSync(path.join(DIR, p.file));
  const prev = process.env.BRICKKIT_LEGACY_MASK;
  process.env.BRICKKIT_LEGACY_MASK = '1';
  try {
    const m = await extractPhotoMask(buf, { subject: p.subject ?? null, height: 512, elevation: p.elevation ?? null });
    const sx = m.w / p.width, sy = m.h / p.height;
    const x = Math.round(1200 * sx), y = Math.round(700 * sy);
    assert.equal(m.mask[y * m.w + x] ? 1 : 0, 0, 'legacy 模式下黑色机身应仍被判为背景');
  } finally {
    if (prev === undefined) delete process.env.BRICKKIT_LEGACY_MASK; else process.env.BRICKKIT_LEGACY_MASK = prev;
  }
});

test('M6.5：白纸背景的俯视照片不触发暗件救援（镂空/笼状模型空腔不受影响）', async () => {
  // 合成一块 64×64 的纯白背景 + 中央红色方块：无暗背景簇 ⇒ 救援必须不触发
  const sharp = (await import('sharp')).default;
  const buf = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 250, g: 250, b: 250 } } })
    .composite([{
      input: await sharp({ create: { width: 24, height: 24, channels: 3, background: { r: 200, g: 30, b: 30 } } }).png().toBuffer(),
      top: 20, left: 20,
    }])
    .png().toBuffer();
  const m = await extractPhotoMask(buf, {
    subject: [0.2, 0.2, 0.6, 0.6], height: 512, elevation: 88,
  });
  const sx = m.w / 64, sy = m.h / 64;
  const at = (X, Y) => m.mask[Math.round(Y * sy) * m.w + Math.round(X * sx)] ? 1 : 0;
  assert.equal(at(32, 32), 1, '中央红块应在前景');
  assert.equal(at(3, 3), 0, '四角白底应为背景（不得因救援被吞成前景）');
});
