// 外部实拍二值掩膜读取模块的行为测试（只断言行为，不匹配源码文本）。
//
// 全部用例都用 sharp 现场生成**真实 PNG** 照片与掩膜，覆盖：
//   · 同色实体与背景仍按掩膜保留（证明该路径不走颜色分割）；
//   · 照片字节 / 掩膜字节不符、缺哈希、缺文件 → 拒绝，且不回退、不复用旧结果；
//   · 非 PNG / 非二值 / 半透明 / 纵横比不符 / 空掩膜 / 满图掩膜 → 拒绝；
//   · degraded 默认 true、只有显式 reviewed === true 才 false、maskConfidence 恒 null；
//   · 原照片字节与 ref 对象不被修改；
//   · 反复不同掩膜不共用内容（互不串味）；
//   · 工作网格与 diff.js decodeRGBA 同口径（不改变构图）。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadExternalPhotoMask,
  ExternalPhotoMaskError,
  EXTERNAL_MASK_PATH,
  EXTERNAL_MASK_HEIGHT,
} from '../src/core/external-photo-mask.js';

const sharp = (await import('sharp')).default;

const tempDirs = [];
after(() => {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
});

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bk-extmask-' + prefix + '-'));
  tempDirs.push(dir);
  return dir;
}

/** 生成纯色 PNG 照片（三通道，真实编码）。 */
async function makePhotoPng(w, h, rgb) {
  const buf = Buffer.alloc(w * h * 3);
  for (let i = 0; i < w * h; i++) {
    buf[i * 3] = rgb[0];
    buf[i * 3 + 1] = rgb[1];
    buf[i * 3 + 2] = rgb[2];
  }
  return sharp(buf, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}

/** 生成真实 PNG 掩膜：pixelAt(x, y) 返回该像素的通道数组（长度即通道数）。 */
async function makeMaskPng(w, h, pixelAt) {
  const channels = pixelAt(0, 0).length;
  const buf = Buffer.alloc(w * h * channels);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const px = pixelAt(x, y);
      assert.equal(px.length, channels, '测试夹具的通道数必须一致');
      const base = (y * w + x) * channels;
      for (let c = 0; c < channels; c++) buf[base + c] = px[c];
    }
  }
  return sharp(buf, { raw: { width: w, height: h, channels } }).png().toBuffer();
}

/** 矩形区域 = 白（前景），其余 = 黑（背景）。 */
const rectPainter = (x0, y0, x1, y1) => (x, y) => ((x >= x0 && x < x1 && y >= y0 && y < y1) ? [255] : [0]);

function fgStats(mask, w, h) {
  let count = 0, x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (mask[y * w + x]) {
        count++;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  return { count, x0, y0, x1, y1 };
}

/** 断言调用抛出指定 code 的 ExternalPhotoMaskError，并返回该错误。 */
async function expectCode(fn, code) {
  try {
    await fn();
  } catch (e) {
    assert.ok(e instanceof ExternalPhotoMaskError, '应抛 ExternalPhotoMaskError，实际: ' + (e && e.message));
    assert.equal(e.code, code);
    return e;
  }
  assert.fail('预期抛出 ' + code + '，但调用成功返回了');
}

/** 建一个「照片 + 掩膜 + 绑定 ref」的标准夹具。 */
async function makeFixture({
  photoW = 200, photoH = 200, photoRgb = [120, 120, 120],
  maskW = photoW, maskH = photoH, paint = rectPainter(40, 40, 120, 120),
  method = 'manual-annotate', reviewed,
} = {}) {
  const dir = tempDir('ok');
  const photoBuf = await makePhotoPng(photoW, photoH, photoRgb);
  const maskBuf = await makeMaskPng(maskW, maskH, paint);
  const maskName = 'photo.mask.png';
  fs.writeFileSync(path.join(dir, maskName), maskBuf);
  const ref = { file: maskName, sha256: sha256(maskBuf), photoSha256: sha256(photoBuf), method };
  if (reviewed !== undefined) ref.reviewed = reviewed;
  return { dir, photoBuf, maskBuf, ref, maskName };
}

// ---------------------------------------------------------------- 核心行为

test('同色实体与背景：完全由掩膜决定保留区域，不走颜色分割', async () => {
  // 照片整幅同一种灰（实体与背景无任何颜色差异）。任何颜色洪泛都不可能分出这块区域，
  // 只有掩膜能。若模块偷偷跑了颜色分割，这里必然拿不到矩形前景。
  const dir = tempDir('samecolor');
  const photoBuf = await makePhotoPng(200, 200, [120, 120, 120]);
  const maskBuf = await makeMaskPng(200, 200, rectPainter(40, 60, 120, 140));
  fs.writeFileSync(path.join(dir, 'm.png'), maskBuf);
  const ref = { file: 'm.png', sha256: sha256(maskBuf), photoSha256: sha256(photoBuf), method: 'manual-annotate' };

  const out = await loadExternalPhotoMask(photoBuf, ref, dir);
  assert.equal(out.maskPath, EXTERNAL_MASK_PATH);
  assert.equal(out.w, 512);
  assert.equal(out.h, EXTERNAL_MASK_HEIGHT);
  assert.equal(out.mask.length, out.w * out.h);
  assert.equal(out.rgba.length, out.w * out.h * 4);
  assert.equal(out.maskConfidence, null);
  assert.equal(out.degraded, true, '未声明 reviewed 时必须降权');

  // 前景必须是掩膜那块矩形，比例对得上（±1% 归一化容差），而不是椭圆保底或整幅。
  const stats = fgStats(out.mask, out.w, out.h);
  assert.ok(stats.count > 0);
  const near = (actual, expected, tol, label) => {
    assert.ok(Math.abs(actual - expected) <= tol, label + ' 期望约 ' + expected + '，实际 ' + actual);
  };
  near(stats.x0 / out.w, 0.2, 0.01, '前景左边界');
  near((stats.x1 + 1) / out.w, 0.6, 0.01, '前景右边界');
  near(stats.y0 / out.h, 0.3, 0.01, '前景上边界');
  near((stats.y1 + 1) / out.h, 0.7, 0.01, '前景下边界');
  near(stats.count / (out.w * out.h), 0.16, 0.01, '前景面积比');

  // 前景之外不得有任何像素被当成前景（没有凭空扩边）。
  for (let y = 0; y < out.h; y++) {
    for (let x = 0; x < out.w; x++) {
      if (!out.mask[y * out.w + x]) continue;
      assert.ok(x >= stats.x0 && x <= stats.x1 && y >= stats.y0 && y <= stats.y1, '前景必须落在掩膜矩形内');
    }
  }
  // 缩放是最近邻的块状结果：同一行内前景列区间一致。
  const runOf = (yy) => {
    let a = -1, b = -1;
    for (let x = 0; x < out.w; x++) {
      if (out.mask[yy * out.w + x]) { if (a < 0) a = x; b = x; }
    }
    return [a, b];
  };
  assert.deepEqual(runOf(stats.y0), runOf(stats.y0 + 10));
  assert.deepEqual(runOf(stats.y0), runOf(stats.y1));

  // 掩膜值只能是 0 / 1。
  for (let i = 0; i < out.mask.length; i++) assert.ok(out.mask[i] === 0 || out.mask[i] === 1);
  assert.equal(out.bgRatio, 1 - stats.count / (out.w * out.h));
  assert.deepEqual(out.externalMask, {
    sha256: sha256(maskBuf),
    photoSha256: sha256(photoBuf),
    bytes: maskBuf.length,
    method: 'manual-annotate',
    reviewed: false,
  });
});

test('照片字节改变 → 拒绝该掩膜（不做旧掩膜回退）', async () => {
  const { dir, photoBuf, ref } = await makeFixture();
  const other = await makePhotoPng(200, 200, [121, 120, 120]);   // 只差 1 个色阶
  const err = await expectCode(() => loadExternalPhotoMask(other, ref, dir), 'photo-hash-mismatch');
  assert.ok(!err.message.includes(dir), '错误信息不应包含主机目录');
  // 原绑定仍然成立：同一份 ref 配回原照片应能读通（说明不是把 ref 弄坏了）.
  const ok = await loadExternalPhotoMask(photoBuf, ref, dir);
  assert.equal(ok.maskPath, EXTERNAL_MASK_PATH);
});

test('掩膜字节改变 → 拒绝；删除掩膜文件后也不复用上次结果', async () => {
  const { dir, photoBuf, ref, maskName } = await makeFixture();
  const first = await loadExternalPhotoMask(photoBuf, ref, dir);
  assert.ok(first.mask.length > 0);

  const tampered = await makeMaskPng(200, 200, rectPainter(10, 10, 60, 60));
  fs.writeFileSync(path.join(dir, maskName), tampered);
  await expectCode(() => loadExternalPhotoMask(photoBuf, ref, dir), 'mask-hash-mismatch');

  const fixture2 = await makeFixture();
  const ok = await loadExternalPhotoMask(fixture2.photoBuf, fixture2.ref, fixture2.dir);
  assert.ok(ok.mask.length > 0);
  fs.rmSync(path.join(fixture2.dir, fixture2.maskName));
  await expectCode(() => loadExternalPhotoMask(fixture2.photoBuf, fixture2.ref, fixture2.dir), 'mask-read-failed');
});

test('缺少绑定（无 ref / 无文件 / 缺哈希）→ 一律拒绝', async () => {
  const { dir, photoBuf, ref } = await makeFixture();
  await expectCode(() => loadExternalPhotoMask(photoBuf, null, dir), 'invalid-ref');
  await expectCode(() => loadExternalPhotoMask(photoBuf, {}, dir), 'invalid-ref');
  await expectCode(() => loadExternalPhotoMask(photoBuf, { sha256: ref.sha256, photoSha256: ref.photoSha256 }, dir), 'invalid-ref');
  await expectCode(() => loadExternalPhotoMask(photoBuf, { file: ref.file, sha256: ref.sha256 }, dir), 'missing-photo-sha256');
  await expectCode(() => loadExternalPhotoMask(photoBuf, { file: ref.file, photoSha256: ref.photoSha256 }, dir), 'missing-mask-sha256');
  await expectCode(() => loadExternalPhotoMask(photoBuf, { file: ref.file, sha256: '', photoSha256: ref.photoSha256 }, dir), 'missing-mask-sha256');
  // 有值但格式非法（不是 64 位十六进制）与「缺失」分开报，便于定位是没绑定还是绑错了。
  await expectCode(() => loadExternalPhotoMask(photoBuf, { file: ref.file, sha256: 'abc', photoSha256: ref.photoSha256 }, dir), 'invalid-sha256');
  await expectCode(() => loadExternalPhotoMask(photoBuf, { file: ref.file, sha256: ref.sha256, photoSha256: '0xdeadbeef' }, dir), 'invalid-sha256');
  await expectCode(() => loadExternalPhotoMask(photoBuf, { file: 'nope.png', sha256: ref.sha256, photoSha256: ref.photoSha256 }, dir), 'mask-read-failed');
  await expectCode(() => loadExternalPhotoMask('not-a-buffer', ref, dir), 'invalid-photo-buf');
});

test('非 PNG 掩膜 → 拒绝', async () => {
  const dir = tempDir('jpeg');
  const photoBuf = await makePhotoPng(200, 200, [90, 90, 90]);
  const jpeg = await sharp(await makeMaskPng(200, 200, rectPainter(40, 40, 120, 120))).jpeg().toBuffer();
  fs.writeFileSync(path.join(dir, 'm.jpg'), jpeg);
  const ref = { file: 'm.jpg', sha256: sha256(jpeg), photoSha256: sha256(photoBuf) };
  await expectCode(() => loadExternalPhotoMask(photoBuf, ref, dir), 'mask-not-png');
});

test('非二值（灰阶 / 彩色）→ 拒绝，不做阈值猜测', async () => {
  const dir = tempDir('nonbinary');
  const photoBuf = await makePhotoPng(200, 200, [90, 90, 90]);

  const gray = await makeMaskPng(200, 200, (x, y) => {
    if (x === 50 && y === 50) return [128];           // 一个中灰像素
    return (x >= 40 && x < 120 && y >= 40 && y < 120) ? [255] : [0];
  });
  fs.writeFileSync(path.join(dir, 'gray.png'), gray);
  await expectCode(() => loadExternalPhotoMask(photoBuf,
    { file: 'gray.png', sha256: sha256(gray), photoSha256: sha256(photoBuf) }, dir), 'mask-not-binary');

  const colored = await makeMaskPng(200, 200, (x, y) => {
    if (x === 60 && y === 60) return [255, 0, 0];      // 纯红（每通道都在 0/255，但不是黑白）
    return (x >= 40 && x < 120 && y >= 40 && y < 120) ? [255, 255, 255] : [0, 0, 0];
  });
  fs.writeFileSync(path.join(dir, 'color.png'), colored);
  await expectCode(() => loadExternalPhotoMask(photoBuf,
    { file: 'color.png', sha256: sha256(colored), photoSha256: sha256(photoBuf) }, dir), 'mask-not-binary');
});

test('含透明像素 → 拒绝非不透明掩膜', async () => {
  const dir = tempDir('alpha');
  const photoBuf = await makePhotoPng(200, 200, [90, 90, 90]);
  const rgba = await makeMaskPng(200, 200, (x, y) => {
    if (x === 60 && y === 60) return [255, 255, 255, 0];   // 前景像素但完全透明
    return (x >= 40 && x < 120 && y >= 40 && y < 120) ? [255, 255, 255, 255] : [0, 0, 0, 255];
  });
  fs.writeFileSync(path.join(dir, 'alpha.png'), rgba);
  await expectCode(() => loadExternalPhotoMask(photoBuf,
    { file: 'alpha.png', sha256: sha256(rgba), photoSha256: sha256(photoBuf) }, dir), 'mask-not-opaque');
});

test('掩膜纵横比与原照片不一致 → 拒绝（防止改变构图）', async () => {
  const dir = tempDir('aspect');
  const photoBuf = await makePhotoPng(200, 100, [90, 90, 90]);
  const wrong = await makeMaskPng(100, 100, rectPainter(20, 20, 80, 80));   // 1:1 对 2:1
  fs.writeFileSync(path.join(dir, 'wrong.png'), wrong);
  await expectCode(() => loadExternalPhotoMask(photoBuf,
    { file: 'wrong.png', sha256: sha256(wrong), photoSha256: sha256(photoBuf) }, dir), 'mask-aspect-mismatch');

  const good = await makeMaskPng(200, 100, rectPainter(40, 20, 120, 80));
  fs.writeFileSync(path.join(dir, 'good.png'), good);
  const out = await loadExternalPhotoMask(photoBuf,
    { file: 'good.png', sha256: sha256(good), photoSha256: sha256(photoBuf) }, dir);
  assert.equal(out.h, EXTERNAL_MASK_HEIGHT);
  assert.equal(out.w, 1024);   // round(200/100*512)
});

test('空掩膜与满图掩膜 → 拒绝', async () => {
  const dir = tempDir('emptyfull');
  const photoBuf = await makePhotoPng(200, 200, [90, 90, 90]);

  const empty = await makeMaskPng(200, 200, () => [0]);
  fs.writeFileSync(path.join(dir, 'empty.png'), empty);
  await expectCode(() => loadExternalPhotoMask(photoBuf,
    { file: 'empty.png', sha256: sha256(empty), photoSha256: sha256(photoBuf) }, dir), 'empty-mask');

  const full = await makeMaskPng(200, 200, () => [255]);
  fs.writeFileSync(path.join(dir, 'full.png'), full);
  await expectCode(() => loadExternalPhotoMask(photoBuf,
    { file: 'full.png', sha256: sha256(full), photoSha256: sha256(photoBuf) }, dir), 'full-frame-mask');
});

test('degraded 只认显式 reviewed === true；声明状态不伪造置信度', async () => {
  const { dir, photoBuf, ref } = await makeFixture();
  const unreviewed = await loadExternalPhotoMask(photoBuf, ref, dir);
  assert.equal(unreviewed.degraded, true);
  assert.equal(unreviewed.externalMask.reviewed, false);
  assert.equal(unreviewed.maskConfidence, null);

  // 非布尔 true 一律不算审查声明。
  for (const value of [false, 'true', 1, 'yes', null]) {
    const out = await loadExternalPhotoMask(photoBuf, { ...ref, reviewed: value }, dir);
    assert.equal(out.degraded, true, 'reviewed=' + String(value) + ' 不应解除降权');
    assert.equal(out.externalMask.reviewed, false);
  }

  const reviewed = await loadExternalPhotoMask(photoBuf, { ...ref, reviewed: true }, dir);
  assert.equal(reviewed.degraded, false);
  assert.equal(reviewed.externalMask.reviewed, true);
  assert.equal(reviewed.maskConfidence, null, '外部掩膜不得伪造 maskConfidence');
});

test('原照片字节与 ref 对象都不被修改', async () => {
  const { dir, photoBuf, ref } = await makeFixture();
  const photoBefore = Buffer.from(photoBuf);
  const photoDigest = sha256(photoBuf);
  const refSnapshot = JSON.parse(JSON.stringify(ref));
  await loadExternalPhotoMask(photoBuf, ref, dir);
  assert.deepEqual(photoBuf, photoBefore, '照片字节必须原样保留');
  assert.equal(sha256(photoBuf), photoDigest);
  assert.deepEqual(ref, refSnapshot, 'ref 不应被写入 / 补默认值');
});

test('反复使用不同掩膜不共用内容，互不串味', async () => {
  const { dir, photoBuf, ref } = await makeFixture();
  const a = await loadExternalPhotoMask(photoBuf, ref, dir);

  const otherMask = await makeMaskPng(200, 200, rectPainter(10, 10, 60, 60));
  fs.writeFileSync(path.join(dir, 'other.png'), otherMask);
  const otherRef = { file: 'other.png', sha256: sha256(otherMask), photoSha256: ref.photoSha256 };
  const b = await loadExternalPhotoMask(photoBuf, otherRef, dir);

  assert.notEqual(a.mask, b.mask);
  assert.notDeepEqual(Array.from(a.mask), Array.from(b.mask));
  assert.notEqual(a.mask.buffer, b.mask.buffer);

  // 篡改 a 的掩膜不能影响后续任何一次调用。
  const beforeB = Uint8Array.from(b.mask);
  a.mask.fill(1);
  assert.deepEqual(b.mask, beforeB, '前一次结果被改不应影响后一次结果');
  const c = await loadExternalPhotoMask(photoBuf, otherRef, dir);
  assert.deepEqual(c.mask, beforeB, '重新调用必须重新计算，不能共享被改过的内容');

  // 同一输入重复调用：内容一致但必须是新的实例（不返回共享缓存）。
  const d = await loadExternalPhotoMask(photoBuf, otherRef, dir);
  assert.notEqual(c.mask, d.mask);
  assert.deepEqual(c.mask, d.mask);
});

test('工作网格与 decodeRGBA 同口径（等比缩放到 height，不 crop）', async () => {
  const dir = tempDir('grid');
  const photoBuf = await makePhotoPng(400, 300, [70, 70, 70]);
  const maskBuf = await makeMaskPng(400, 300, rectPainter(80, 60, 240, 180));
  fs.writeFileSync(path.join(dir, 'm.png'), maskBuf);
  const ref = { file: 'm.png', sha256: sha256(maskBuf), photoSha256: sha256(photoBuf) };

  const def = await loadExternalPhotoMask(photoBuf, ref, dir);
  assert.equal(def.h, 512);
  assert.equal(def.w, Math.round((400 / 300) * 512));   // 683
  assert.equal(def.mask.length, def.w * def.h);

  const small = await loadExternalPhotoMask(photoBuf, ref, dir, { height: 64 });
  assert.equal(small.h, 64);
  assert.equal(small.w, Math.round((400 / 300) * 64));
  assert.equal(small.rgba.length, small.w * small.h * 4);
  // 同一掩膜在不同工作高度下前景占比一致（只缩放，不裁切）。
  const ratioOf = (o) => fgStats(o.mask, o.w, o.h).count / (o.w * o.h);
  assert.ok(Math.abs(ratioOf(def) - ratioOf(small)) < 0.02);
});

test('全分辨率与半分辨率掩膜都按比例缩小使用', async () => {
  const dir = tempDir('scale');
  const photoBuf = await makePhotoPng(200, 200, [80, 80, 80]);
  const full = await makeMaskPng(200, 200, rectPainter(40, 60, 120, 140));
  const half = await makeMaskPng(100, 100, rectPainter(20, 30, 60, 70));
  fs.writeFileSync(path.join(dir, 'full.png'), full);
  fs.writeFileSync(path.join(dir, 'half.png'), half);

  const a = await loadExternalPhotoMask(photoBuf,
    { file: 'full.png', sha256: sha256(full), photoSha256: sha256(photoBuf) }, dir);
  const b = await loadExternalPhotoMask(photoBuf,
    { file: 'half.png', sha256: sha256(half), photoSha256: sha256(photoBuf) }, dir);
  assert.equal(a.w, b.w);
  assert.equal(a.h, b.h);
  const ra = fgStats(a.mask, a.w, a.h);
  const rb = fgStats(b.mask, b.w, b.h);
  assert.ok(Math.abs((ra.x0 / a.w) - (rb.x0 / b.w)) < 0.02);
  assert.ok(Math.abs((ra.y0 / a.h) - (rb.y0 / b.h)) < 0.02);
  assert.ok(Math.abs((ra.count / (a.w * a.h)) - (rb.count / (b.w * b.h))) < 0.02);
});

test('真实照片是 JPEG：绑定按字节而非按像素，同一画面的 PNG 副本不算同一张照片', async () => {
  const dir = tempDir('jpeg-photo');
  // 实际拍摄照片基本都是 JPEG；解码必须走与 decodeRGBA 相同的 sharp 管线。
  const raw = Buffer.alloc(240 * 180 * 3);
  for (let i = 0; i < 240 * 180; i++) { raw[i * 3] = 80; raw[i * 3 + 1] = 80; raw[i * 3 + 2] = 80; }
  const jpegPhoto = await sharp(raw, { raw: { width: 240, height: 180, channels: 3 } })
    .jpeg({ quality: 90 }).toBuffer();
  const pngPhoto = await sharp(raw, { raw: { width: 240, height: 180, channels: 3 } }).png().toBuffer();

  const maskBuf = await makeMaskPng(240, 180, rectPainter(40, 30, 160, 130));
  fs.writeFileSync(path.join(dir, 'm.png'), maskBuf);
  const ref = { file: 'm.png', sha256: sha256(maskBuf), photoSha256: sha256(jpegPhoto) };

  const out = await loadExternalPhotoMask(jpegPhoto, ref, dir);
  assert.equal(out.h, EXTERNAL_MASK_HEIGHT);
  assert.equal(out.w, Math.round((240 / 180) * 512));   // 683
  assert.equal(out.externalMask.photoSha256, sha256(jpegPhoto));

  // 视觉上同一画面的 PNG 副本：字节不同 → 视为另一张照片，拒绝（绑定是字节级，不做图像相似度猜测）。
  await expectCode(() => loadExternalPhotoMask(pngPhoto, ref, dir), 'photo-hash-mismatch');
});

test('路径语义：相对 dir 解析，绝对路径可直接使用；错误不泄漏主机路径', async () => {
  const { dir, photoBuf, ref, maskName } = await makeFixture();
  const abs = path.join(dir, maskName);
  const withAbs = await loadExternalPhotoMask(photoBuf, { ...ref, file: abs }, null);
  assert.equal(withAbs.maskPath, EXTERNAL_MASK_PATH);

  // 相对路径但没有 dir：明确拒绝，而不是猜 cwd。
  await expectCode(() => loadExternalPhotoMask(photoBuf, ref, null), 'invalid-dir');

  // 绝对路径在错误信息里必须降级为文件名，且不含 temp 目录。
  const err = await expectCode(
    () => loadExternalPhotoMask(photoBuf, { ...ref, file: abs, sha256: 'f'.repeat(64) }, null),
    'mask-hash-mismatch',
  );
  assert.ok(err.message.includes(maskName), '错误信息应保留声明的文件名');
  assert.ok(!err.message.includes(dir), '错误信息不应包含目录');
  assert.ok(!err.message.includes(os.tmpdir()), '错误信息不应包含系统临时目录');
});
