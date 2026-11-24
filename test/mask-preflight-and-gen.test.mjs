// B2 单测：掩膜碎片化预检（M1-preflight）+ 外部二值掩膜生成（M3）。
//
// 全部用**程序化合成 PNG**（sharp raw → png），不依赖任何真实照片：
//   · 单块实心主体   → maskPath 走洪泛、main ≈ 1、verdict = ok
//   · 四块散落碎块   → main = 0.25、count = 4 → verdict = fragmented（两条触发都命中）
//   · 纯色满幅       → 背景建模失败 → ellipse-fallback
//   · 缺文件         → mask-missing-file
// 生成侧验证：文件落盘 / 只含 0 与 255 / sha256 与磁盘字节一致 / reviewed:false /
// 用 external-photo-mask.js 的严格读取器做往返回读（含像素逐点一致）/ 换照片后拒绝覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
import { extractPhotoMask } from '../src/core/diff/mask-extract.js';
import { loadExternalPhotoMask } from '../src/core/external-photo-mask.js';
import {
  measureMaskComponents, classifyMaskFragmentation, preflightPhotoMasks, maskAdvice,
} from '../src/core/photos/mask-preflight.js';
import {
  generateExternalMasks, maskFileName, overlayFileName, MASK_GEN_SOURCE,
} from '../src/core/photos/mask-gen.js';

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const DARK = [40, 60, 120];

/** 合成一张 200×150 的白底 PNG，用 paint 回调画前景 */
async function synthPng(paint = () => {}) {
  const w = 200, h = 150;
  const buf = Buffer.alloc(w * h * 3, 255);
  paint(buf, w, h);
  return sharp(buf, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();
}
const paintRect = (buf, w, x0, y0, rw, rh) => {
  for (let y = y0; y < y0 + rh; y++) {
    for (let x = x0; x < x0 + rw; x++) {
      const p = (y * w + x) * 3;
      buf[p] = DARK[0]; buf[p + 1] = DARK[1]; buf[p + 2] = DARK[2];
    }
  }
};
const workDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bk-mask-'));

// ── 一、纯函数：连通块度量与碎片化分类 ───────────────────────────────────────

test('[M-1] measureMaskComponents：主块占比 / 大块合计 / 块计数与 mask-extract 同口径', () => {
  const w = 20, h = 10;
  const mask = new Uint8Array(w * h);
  // 一块 4×4（16 像素）+ 两块 2×2（各 4 像素，< minSize=8 被当噪点）→ count 只数 ≥8 的块
  for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) mask[y * w + x] = 1;
  for (let y = 0; y < 2; y++) for (let x = 10; x < 12; x++) mask[y * w + x] = 1;
  for (let y = 8; y < 10; y++) for (let x = 18; x < 20; x++) mask[y * w + x] = 1;
  const c = measureMaskComponents(mask, w, h);
  assert.equal(c.total, 24, '前景总像素 16 + 4 + 4（噪点也计入 total）');
  assert.equal(c.count, 1, '小于 minSize(8) 的块不计入 count');
  assert.ok(Math.abs(c.main - 16 / 24) < 1e-4, `main = 最大块/全部前景 = ${c.main}`);
  assert.ok(Math.abs(c.major - 16 / 24) < 1e-4, `major = 最大块（唯一 ≥5% 的块）/全部前景 = ${c.major}`);

  // 两块各 8 像素 → count 2、main 0.5、major 1（都 ≥ 5%）
  const m2 = new Uint8Array(w * h);
  for (let y = 0; y < 2; y++) for (let x = 0; x < 4; x++) m2[y * w + x] = 1;
  for (let y = 0; y < 2; y++) for (let x = 8; x < 12; x++) m2[y * w + x] = 1;
  const c2 = measureMaskComponents(m2, w, h);
  assert.equal(c2.count, 2);
  assert.equal(c2.main, 0.5);
  assert.equal(c2.major, 1);

  assert.throws(() => measureMaskComponents(new Uint8Array(w * h)), /w\/h/);
  assert.deepEqual(measureMaskComponents(new Uint8Array(w * h), w, h), { total: 0, count: 0, main: 0, major: 0, largest: 0, sizes: [] }, '空掩膜不得崩');
});

test('[M-2] classifyMaskFragmentation：T1 main<0.55 / T2 count≥4&&main<0.80 / weak / ok 四档', () => {
  const f = (c, o) => classifyMaskFragmentation(c, o);
  assert.deepEqual(f({ main: 0.4, count: 2, major: 0.9 }).verdict, 'fragmented');
  assert.deepEqual(f({ main: 0.4, count: 2, major: 0.9 }).triggers, ['main-below-floor']);
  assert.deepEqual(f({ main: 0.6, count: 5, major: 1 }).triggers, ['too-many-fragments']);
  assert.equal(f({ main: 0.6, count: 5, major: 1 }).verdict, 'fragmented');
  assert.equal(f({ main: 0.6, count: 3, major: 1 }).verdict, 'weak', '0.55≤main<0.80 且 count<4 → weak');
  assert.equal(f({ main: 0.6, count: 3, major: 1 }).triggers.length, 0, 'weak 不出告警触发');
  assert.equal(f({ main: 0.9, count: 9, major: 1 }).verdict, 'ok', 'main≥0.80 时块数多也不算碎片');
  assert.equal(f({ main: 0.55, count: 1, major: 1 }).verdict, 'weak', 'main 等于地板值时不算碎片');
  // 门槛可覆盖：minMain 抬高后同一份分量变 fragmented；两个地板同时压到 0.6 才是 ok
  assert.equal(f({ main: 0.7, count: 1 }, { minMain: 0.75 }).verdict, 'fragmented');
  assert.equal(f({ main: 0.7, count: 1 }, { minMain: 0.6, weakMain: 0.6 }).verdict, 'ok');
  assert.throws(() => f(null), /components/);
});

// ── 二、preflightPhotoMasks：真实解码路径 ────────────────────────────────────

test('[M-3] preflightPhotoMasks：完整主体 → ok、脆块 → mask-fragmented、满幅 → mask-ellipse-fallback、缺文件 → mask-missing-file', async () => {
  const dir = workDir();
  const intact = await synthPng((b, w) => paintRect(b, w, 60, 30, 80, 90));
  const broken = await synthPng((b, w) => {
    paintRect(b, w, 20, 20, 30, 30);
    paintRect(b, w, 140, 20, 30, 30);
    paintRect(b, w, 20, 95, 30, 30);
    paintRect(b, w, 140, 95, 30, 30);
  });
  const full = await synthPng();   // 纯白满幅：背景建模失败
  fs.writeFileSync(path.join(dir, 'intact.png'), intact);
  fs.writeFileSync(path.join(dir, 'broken.png'), broken);
  fs.writeFileSync(path.join(dir, 'full.png'), full);

  const photosSet = {
    format: 'brickbuild-photos',
    version: '0.2',
    photos: [
      { id: 'intact', file: 'intact.png', kind: 'exterior', azimuth: 0, elevation: 5 },
      { id: 'broken', file: 'broken.png', kind: 'exterior', azimuth: 90, elevation: 5 },
      { id: 'full', file: 'full.png', kind: 'bottom', azimuth: 0, elevation: -88 },
      { id: 'gone', file: 'no-such-file.png', kind: 'detail', azimuth: 0, elevation: 5 },
      { id: 'inner', file: 'intact.png', kind: 'interior', azimuth: 0, elevation: 5 },
    ],
  };
  const res = await preflightPhotoMasks(photosSet, { dir });
  assert.equal(res.ok, false, '有警告时 ok 必须为 false');
  const byId = new Map(res.photos.map((p) => [p.id, p]));

  assert.ok(!byId.has('inner'), 'interior 局部拆解图默认不参与预检');
  assert.equal(byId.get('intact').fragmentation.verdict, 'ok');
  assert.equal(byId.get('intact').maskMainRatio, 1);
  assert.equal(byId.get('intact').advice, null, 'ok 的图不给建议');

  assert.equal(byId.get('broken').fragmentation.verdict, 'fragmented');
  assert.equal(byId.get('broken').fragmentation.count, 4, '四块散落前景应数到 4 个连通块');
  assert.ok(Math.abs(byId.get('broken').maskMainRatio - 0.25) < 1e-6);
  assert.match(byId.get('broken').advice, /mask-gen|深色/, '碎片化必须给可执行中文建议');

  assert.equal(byId.get('full').maskPath, 'ellipse-fallback');
  assert.equal(byId.get('full').action, 'ellipse-fallback');
  assert.match(byId.get('full').advice, /subject|mask-gen|底垫/);

  assert.equal(byId.get('gone').action, 'missing-file');
  assert.equal(byId.get('gone').maskPath, null);

  const codes = res.warnings.map((w) => w.code).sort();
  assert.deepEqual(codes, ['mask-ellipse-fallback', 'mask-fragmented', 'mask-missing-file'], 'warnings.code 严格限定为三个值');
  assert.equal(res.summary.checked, 4);
  assert.equal(res.summary.fragmented, 1);
  assert.equal(res.summary.fallback, 1);
  assert.equal(res.summary.missing, 1);
  assert.equal(res.summary.ok, 1);
  assert.equal(res.summary.totalPhotos, 5);
});

test('[M-4] preflightPhotoMasks：photoIds 过滤 + 全部健康时 ok:true 且 warnings 为空', async () => {
  const dir = workDir();
  fs.writeFileSync(path.join(dir, 'a.png'), await synthPng((b, w) => paintRect(b, w, 60, 30, 80, 90)));
  const photosSet = { photos: [{ id: 'a', file: 'a.png', kind: 'exterior' }, { id: 'b', file: 'a.png', kind: 'exterior' }] };
  const only = await preflightPhotoMasks(photosSet, { dir, photoIds: ['a'] });
  assert.equal(only.photos.length, 1);
  assert.equal(only.photos[0].id, 'a');
  assert.equal(only.ok, true);
  assert.deepEqual(only.warnings, []);

  const both = await preflightPhotoMasks(photosSet, { dir });
  assert.equal(both.summary.checked, 2);
  assert.equal(both.ok, true);
});

test('[M-5] preflightPhotoMasks 入参校验与 maskAdvice 的三种文案', async () => {
  await assert.rejects(() => preflightPhotoMasks(null, { dir: '.' }), /photos 数组/);
  assert.match(maskAdvice({ warning: 'mask-missing-file', dir: '/tmp/x' }), /照片文件缺失/);
  assert.match(maskAdvice({ warning: 'mask-ellipse-fallback', id: 'left_270' }), /椭圆保底/);
  assert.match(maskAdvice({ id: 'x', fragmentation: { verdict: 'weak', main: 0.6, count: 2 } }), /偏碎/);
  assert.equal(maskAdvice({ id: 'x', fragmentation: { verdict: 'ok' } }), null);
});

// ── 三、mask-gen：落盘 + 双向绑定 + 往返自检 ────────────────────────────────

test('[M-6] generateExternalMasks：写出 0/255 灰度 mask.png 与 overlay.png，sha256 与磁盘字节一致，reviewed 恒为 false', async () => {
  const dir = workDir();
  const outDir = path.join(dir, 'masks');
  const photoBuf = await synthPng((b, w) => paintRect(b, w, 60, 30, 80, 90));
  fs.writeFileSync(path.join(dir, 'front.png'), photoBuf);
  const photosSet = { format: 'brickbuild-photos', photos: [{ id: 'front_0', file: 'front.png', kind: 'exterior' }] };

  const res = await generateExternalMasks(photosSet, { dir, outDir });
  assert.deepEqual(res.failed, []);
  assert.equal(res.generated.length, 1);
  const g = res.generated[0];
  assert.equal(g.maskFile, maskFileName('front_0'));
  assert.equal(g.maskFile, 'front_0.mask.png');
  assert.ok(fs.existsSync(path.join(outDir, 'front_0.mask.png')));
  assert.ok(fs.existsSync(path.join(outDir, overlayFileName('front_0'))), 'writeOverlay 默认 true 必须写出审阅图');

  const bytes = fs.readFileSync(path.join(outDir, 'front_0.mask.png'));
  assert.equal(g.sha256, sha256(bytes), '声明 sha256 必须等于磁盘字节的 sha256');
  assert.equal(g.patch.sha256, g.sha256);
  assert.equal(g.patch.photoSha256, sha256(photoBuf), '必须同时绑定照片字节');
  assert.equal(g.patch.reviewed, false, '绝不替人签字：reviewed 一律 false');
  assert.equal(g.patch.source, MASK_GEN_SOURCE);
  assert.equal(g.patch.file, 'front_0.mask.png');
  assert.equal(g.bytes, bytes.length);

  // 像素必须是纯 0 / 255、单通道（灰度），且不透明
  const decoded = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(decoded.info.channels, 4);
  let fg = 0, bg = 0;
  for (let i = 0; i < decoded.info.width * decoded.info.height; i++) {
    const p = i * 4;
    assert.equal(decoded.data[p], decoded.data[p + 1], 'R 必须等于 G（灰度）');
    assert.equal(decoded.data[p + 1], decoded.data[p + 2], 'G 必须等于 B（灰度）');
    assert.equal(decoded.data[p + 3], 255, '必须完全不透明');
    assert.ok(decoded.data[p] === 0 || decoded.data[p] === 255, `只允许 0/255，收到 ${decoded.data[p]}`);
    if (decoded.data[p] === 255) fg++; else bg++;
  }
  assert.ok(fg > 0 && bg > 0, '掩膜必须既有前景也有背景');
});

test('[M-7] 往返自检：用 external-photo-mask.js 的严格读取器回读，掩膜像素逐点一致、maskPath 为 external-mask-png', async () => {
  const dir = workDir();
  const outDir = path.join(dir, 'masks');
  const photoBuf = await synthPng((b, w) => paintRect(b, w, 60, 30, 80, 90));
  fs.writeFileSync(path.join(dir, 'front.png'), photoBuf);
  const photosSet = { photos: [{ id: 'front', file: 'front.png', kind: 'exterior' }] };
  const { generated, updatedPhotosSet } = await generateExternalMasks(photosSet, { dir, outDir });
  const g = generated[0];
  assert.equal(g.selfCheck.ok, true, '生成即自检必须通过');
  assert.equal(g.selfCheck.maskPath, 'external-mask-png');
  assert.equal(g.selfCheck.maskConfidence, null, '外部掩膜没有可独立计算的置信度');
  assert.equal(g.selfCheck.degraded, true, 'reviewed:false → 读取侧必须降权');
  assert.equal(g.selfCheck.pixelDiff, 0, '回读掩膜必须与生成掩膜逐像素一致');

  // 直接用读取器再读一次，证明 patch 是一份合法契约（不依赖生成器内部状态）
  const back = await loadExternalPhotoMask(photoBuf, g.patch, outDir, { height: 512 });
  const orig = await extractPhotoMask(photoBuf, { height: 512 });
  assert.equal(back.w, orig.w);
  assert.equal(back.h, orig.h);
  let diff = 0;
  for (let i = 0; i < orig.w * orig.h; i++) if (back.mask[i] !== (orig.mask[i] ? 1 : 0)) diff++;
  assert.equal(diff, 0);

  // updatedPhotosSet 是新对象：原清单不得被就地修改
  assert.notEqual(updatedPhotosSet, photosSet);
  assert.equal(photosSet.photos[0].foregroundMask, undefined, '不得就地改写入参');
  assert.equal(updatedPhotosSet.photos[0].foregroundMask.sha256, g.sha256);
  assert.equal(updatedPhotosSet.format, photosSet.format);
});

test('[M-8] updatedPhotosSet 可被下一轮 preflight 直接消费（走 external-mask-png 通道）', async () => {
  const dir = workDir();
  const outDir = path.join(dir, 'masks');
  const photoBuf = await synthPng((b, w) => paintRect(b, w, 60, 30, 80, 90));
  fs.writeFileSync(path.join(dir, 'front.png'), photoBuf);
  const photosSet = { photos: [{ id: 'front', file: 'front.png', kind: 'exterior' }] };
  const { updatedPhotosSet } = await generateExternalMasks(photosSet, { dir, outDir });
  // 相对路径 + outDir：把掩膜目录与照片目录对齐后按清单消费
  const rel = updatedPhotosSet.photos[0].foregroundMask;
  assert.equal(rel.file, 'front.mask.png');
  const withRel = {
    photos: [{ ...updatedPhotosSet.photos[0], foregroundMask: { ...rel, file: path.join(outDir, rel.file) } }],
  };
  const pre = await preflightPhotoMasks(withRel, { dir });
  assert.equal(pre.photos[0].maskPath, 'external-mask-png');
  assert.equal(pre.photos[0].degraded, true, 'reviewed:false 的掩膜仍然降权（门禁生效）');
});

test('[M-9] 换照片后拒绝沿用旧掩膜：绑定 photoSha256 不一致时报 mask-photo-changed，force:true 才覆盖', async () => {
  const dir = workDir();
  const outDir = path.join(dir, 'masks');
  const v1 = await synthPng((b, w) => paintRect(b, w, 60, 30, 80, 90));
  fs.writeFileSync(path.join(dir, 'front.png'), v1);
  const photosSet = { photos: [{ id: 'front', file: 'front.png', kind: 'exterior' }] };
  const first = await generateExternalMasks(photosSet, { dir, outDir });
  assert.equal(first.generated.length, 1);

  // 换掉照片字节（同一文件名）
  const v2 = await synthPng((b, w) => paintRect(b, w, 40, 20, 60, 70));
  fs.writeFileSync(path.join(dir, 'front.png'), v2);
  const staleSet = first.updatedPhotosSet;   // 仍绑定 v1 的 photoSha256
  const blocked = await generateExternalMasks(staleSet, { dir, outDir });
  assert.equal(blocked.generated.length, 0, '换照片后必须拒绝覆盖');
  assert.equal(blocked.failed[0].error, 'mask-photo-changed');
  assert.equal(blocked.warnings[0].code, 'mask-photo-changed');
  assert.match(blocked.warnings[0].msg, /拒绝覆盖/);

  const forced = await generateExternalMasks(staleSet, { dir, outDir, force: true });
  assert.equal(forced.generated.length, 1, 'force:true 后允许覆盖');
  assert.equal(forced.generated[0].photoSha256, sha256(v2), '覆盖后绑定必须更新为新照片');
  assert.notEqual(forced.generated[0].sha256, first.generated[0].sha256);
});

test('[M-10] generateExternalMasks：photoIds 过滤、interior 默认跳过、缺文件记失败但不中断其余照片', async () => {
  const dir = workDir();
  const outDir = path.join(dir, 'masks');
  const buf = await synthPng((b, w) => paintRect(b, w, 60, 30, 80, 90));
  fs.writeFileSync(path.join(dir, 'a.png'), buf);
  fs.writeFileSync(path.join(dir, 'b.png'), buf);
  const photosSet = {
    photos: [
      { id: 'a', file: 'a.png', kind: 'exterior' },
      { id: 'b', file: 'b.png', kind: 'exterior' },
      { id: 'i', file: 'a.png', kind: 'interior' },
      { id: 'gone', file: 'nope.png', kind: 'exterior' },
    ],
  };
  const res = await generateExternalMasks(photosSet, { dir, outDir, writeOverlay: false });
  assert.deepEqual(res.generated.map((g) => g.id), ['a', 'b'], 'interior 默认跳过，缺文件不阻断其余照片');
  assert.equal(res.generated[0].overlayFile, null, 'writeOverlay:false 时不写审阅图');
  assert.ok(!fs.existsSync(path.join(outDir, overlayFileName('a'))));
  assert.equal(res.failed.length, 1);
  assert.equal(res.failed[0].id, 'gone');
  assert.equal(res.failed[0].error, 'mask-missing-file');
  assert.ok(res.warnings.some((w) => w.code === 'mask-gen-skipped' && w.photo === 'i'));

  const onlyB = await generateExternalMasks(photosSet, { dir, outDir, photoIds: ['b'] });
  assert.deepEqual(onlyB.generated.map((g) => g.id), ['b'], 'photoIds 显式指定时不受 kind 过滤影响');
});

test('[M-11] 入参校验：缺 dir / 缺 outDir / 缺 photos 都抛中文错误', async () => {
  await assert.rejects(() => generateExternalMasks({ photos: [] }, { outDir: 'x' }), /dir/);
  await assert.rejects(() => generateExternalMasks({ photos: [] }, { dir: 'x' }), /outDir/);
  await assert.rejects(() => generateExternalMasks({}, { dir: 'x', outDir: 'y' }), /photos 数组/);
});
