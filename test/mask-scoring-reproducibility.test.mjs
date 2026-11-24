/**
 * 第七轮：评分链可复现性 + 掩膜/白底救援耦合的定向回归。
 *
 * 背景（实测因果链）：第六轮顶视 IoU 从 0.914 掉到 0.477，根因**不是模型**，而是
 * `rescueWhiteBgMask` 的硬门 `baseFrag.verdict !== 'fragmented' → reject`：
 * 上半段流程一旦把底掩膜整合成 3 块 / 主块 0.72（verdict='weak'），白底救援就被直接拒掉，
 * 最终评分退回到「白件仍粘在白纸上」的碎片化掩膜；随后 joint 粗扫在坏掩膜上
 * 把姿态漂到 az=30/roll=270，两个因素叠加成 −0.437。
 *
 * 本测试锁住三件事：
 *   M7.1 该硬门已降级为快速路径：weak（非 fragmented）且 main<0.98 时不得拒掉白底救援；
 *   M7.2 掩膜摘要（实现版本 / 选项 / 内容哈希）必须随掩膜输出；
 *   M7.3 缓存键必须区分 whiteRescue —— 否则同图不同选项互相污染。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  classifyFragmentation, rescueWhiteBgMask, rgbaToLab, MASK_IMPL_VERSION, MASK_HEIGHT,
} from '../src/core/diff/mask-extract.js';
import { extractPhotoMaskCached } from '../src/core/diff.js';

test('M7.1：底掩膜判 weak（非 fragmented）时不得拒掉白底救援 —— 第六轮 0.914→0.477 的耦合点', async () => {
  // 第六轮那份坏结果的实际形状：count=3, main=0.7208 → classifyFragmentation 判为 'weak'
  const shape = { count: 3, main: 0.7207649949671384, major: 1 };
  const frag = classifyFragmentation(shape);
  assert.equal(frag.verdict, 'weak',
    '前提校验：3 块 / main=0.72 应判 weak（旧硬门 verdict!=="fragmented" 正是在这里拒掉救援的）');

  // 构造同形状的底掩膜：3 个连通块，主块约占 72%
  const W = 200, H = 120;
  const rgb = Buffer.alloc(W * H * 3, 250);
  for (let y = 30; y < 90; y++) for (let x = 40; x < 160; x++) {
    const i = (y * W + x) * 3; rgb[i] = 200; rgb[i + 1] = 30; rgb[i + 2] = 30;
  }
  const { data: rgba } = await sharp(rgb, { raw: { width: W, height: H, channels: 3 } })
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const lab = rgbaToLab(rgba, W * H);

  const baseMask = new Uint8Array(W * H);
  const fillRect = (x0, y0, w, h) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) baseMask[y * W + x] = 1;
  };
  fillRect(40, 30, 120, 60);     // 主块 7200 px
  fillRect(10, 40, 14, 14);      // 碎块
  fillRect(170, 60, 14, 14);     // 碎块
  const total = 7200 + 196 + 196;
  assert.ok(7200 / total < 0.98, '底掩膜主块占比必须 < 0.98（"未满"前提）');

  const res = rescueWhiteBgMask(rgba, lab, W, H, baseMask, { maskPath: 'subject-flood' });
  assert.notEqual(res.rescueStats.reason, 'not-fragmented',
    'weak 底掩膜不得仅因 verdict 被直接拒（旧硬门行为）；应交给 newMain>baseMain+0.08 自行判定');
});

test('M7.2：掩膜摘要必须含实现版本、选项与内容哈希', async () => {
  assert.match(MASK_IMPL_VERSION, /^mask-impl\//, '实现版本常量必须存在且带前缀');
  const buf = await sharp({ create: { width: 96, height: 96, channels: 3, background: { r: 250, g: 250, b: 250 } } })
    .composite([{
      input: await sharp({ create: { width: 40, height: 40, channels: 3, background: { r: 190, g: 40, b: 40 } } }).png().toBuffer(),
      top: 28, left: 28,
    }]).png().toBuffer();
  const m = await extractPhotoMaskCached(buf, { subject: [0.15, 0.15, 0.7, 0.7], height: MASK_HEIGHT, elevation: 0 });
  assert.ok(m.maskDigest, '必须输出 maskDigest');
  assert.equal(m.maskDigest.implVersion, MASK_IMPL_VERSION);
  assert.equal(m.maskDigest.height, MASK_HEIGHT);
  assert.match(String(m.maskDigest.maskSha1), /^[0-9a-f]{40}$/, '内容哈希必须是 40 位 sha1');
  assert.ok(m.maskDigest.fgCount > 0);
  assert.equal(typeof m.maskDigest.options.whiteRescue, 'boolean');
  assert.ok('elevation' in m.maskDigest.options);
});

test('M7.3：缓存键区分 whiteRescue，同图不同选项不得互相污染', async () => {
  const W = 128, H = 128;
  const rgb = Buffer.alloc(W * H * 3, 252);
  for (let y = 40; y < 88; y++) for (let x = 40; x < 88; x++) {
    const i = (y * W + x) * 3; rgb[i] = 30; rgb[i + 1] = 60; rgb[i + 2] = 190;
  }
  const buf = await sharp(rgb, { raw: { width: W, height: H, channels: 3 } }).png().toBuffer();
  const subject = [0.12, 0.12, 0.76, 0.76];

  const a = await extractPhotoMaskCached(buf, { subject, height: MASK_HEIGHT, elevation: 0 });
  const b = await extractPhotoMaskCached(buf, { subject, height: MASK_HEIGHT, elevation: 0 });
  assert.equal(a.maskDigest.maskSha1, b.maskDigest.maskSha1, '同选项重复调用必须一致');

  const c = await extractPhotoMaskCached(buf, { subject, height: MASK_HEIGHT, elevation: 0, whiteRescue: true, symmetricRescue: true });
  assert.equal(c.maskDigest.options.whiteRescue, true, '开了 whiteRescue 的摘要必须记录为 true');
  assert.equal(a.maskDigest.options.whiteRescue, false, '未开 whiteRescue 的摘要必须记录为 false');
});
