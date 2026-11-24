#!/usr/bin/env node
/**
 * 照片几何探针（B1 的落地工具）：把掩膜坐标换回**原图像素**，输出前景包围盒、
 * 逐行/逐列前景跨度剖面，用于判断主翼沿机身纵向的起止、外伸与斜边。
 *
 * 用法：
 *   node tools/photo-fidelity/photo-geometry.mjs --photos <photos.json> --dir <照片目录> \
 *     [--photo top_88] [--rows 40] [--cols 40] [--white-rescue] [--mask-png out/x.png] [--ascii] [--pretty]
 *
 *   --white-rescue  与 `brickkit diff --white-rescue` 同口径（白翼贴白底时必须开）
 *   --mask-png      把掩膜按半透明绿色叠回**原图**输出 PNG（核对掩膜是否真的抓住了白翼）
 *   --ascii         打印掩膜 ASCII 缩略图（# = 前景），不依赖看图工具
 *
 * 输出（每张照片）：{ id, kind, azimuth, elevation, roll, originalSize, maskSize, bboxPx, bboxAspect,
 *                    degraded, maskPath, fgRatio, rows:[{y0,y1,left,right,width}], cols:[...] }
 * 行的 y 与列的 x 都是**原图像素**（已按掩膜高度比例回放），可直接与 annotate-preview 的网格读数对照。
 */
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask } from '../../src/core/diff.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const photosFile = argOf('photos');
const photoDir = argOf('dir');
if (!photosFile || !photoDir) {
  console.error('用法：node tools/photo-fidelity/photo-geometry.mjs --photos <photos.json> --dir <照片目录> [--photo id] [--rows 40] [--cols 40]');
  process.exit(2);
}
const only = argOf('photo');
const nRows = Number(argOf('rows', 0)) || 0;
const nCols = Number(argOf('cols', 0)) || 0;
const whiteRescue = has('white-rescue');
const maskPng = argOf('mask-png');
const ascii = has('ascii');
const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const photos = (set.photos || []).filter((p) => !only || p.id === only);

const out = [];
for (const p of photos) {
  const file = p.file && !path.isAbsolute(p.file) ? path.join(photoDir, p.file) : p.file;
  if (!file || !fs.existsSync(file)) { out.push({ id: p.id, error: 'missing-file' }); continue; }
  const m = await extractPhotoMask(fs.readFileSync(file), {
    subject: p.subject ?? null,
    foregroundMask: p.foregroundMask ?? null,
    dir: photoDir,
    ...(whiteRescue ? { whiteRescue: true, symmetricRescue: true } : {}),
  });
  const { mask, w, h } = m;
  // 掩膜是按高度等比缩放的：换算回原图像素的比例
  const sx = (p.width || w) / w;
  const sy = (p.height || h) / h;
  let minX = w, maxX = -1, minY = h, maxY = -1, fg = 0;
  const rowExtents = [];
  const colExtents = [];
  for (let y = 0; y < h; y++) {
    let l = w, r = -1;
    for (let x = 0; x < w; x++) {
      if (mask[y * w + x]) {
        fg++;
        if (x < l) l = x;
        if (x > r) r = x;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
    if (r >= 0) rowExtents.push({ y, left: l, right: r });
  }
  for (let x = 0; x < w; x++) {
    let t = h, b = -1;
    for (let y = 0; y < h; y++) if (mask[y * w + x]) { if (y < t) t = y; if (y > b) b = y; }
    if (b >= 0) colExtents.push({ x, top: t, bottom: b });
  }
  const rec = {
    id: p.id,
    kind: p.kind,
    azimuth: p.azimuth ?? 0,
    elevation: p.elevation ?? 0,
    roll: p.roll ?? 0,
    originalSize: [p.width ?? Math.round(w * sx), p.height ?? Math.round(h * sy)],
    maskSize: [w, h],
    scaleToOriginal: [sx, sy],
    bboxPx: {
      minX: +(minX * sx).toFixed(1), maxX: +((maxX + 1) * sx).toFixed(1),
      minY: +(minY * sy).toFixed(1), maxY: +((maxY + 1) * sy).toFixed(1),
      w: +((maxX + 1 - minX) * sx).toFixed(1), h: +((maxY + 1 - minY) * sy).toFixed(1),
    },
    bboxAspect: +((maxX + 1 - minX) / Math.max(1, maxY + 1 - minY)).toFixed(4),
    degraded: !!m.degraded,
    maskPath: m.maskPath,
    maskConfidence: m.maskConfidence,
    fgRatio: +(fg / (w * h)).toFixed(4),
  };
  if (nRows > 0) {
    const span = Math.max(1, maxY + 1 - minY);
    rec.rows = [];
    for (let b = 0; b < nRows; b++) {
      const y0 = minY + Math.floor((b / nRows) * span);
      const y1 = minY + Math.floor(((b + 1) / nRows) * span);
      let l = w, r = -1, any = false;
      for (const e of rowExtents) {
        if (e.y >= y0 && e.y < y1) { any = true; if (e.left < l) l = e.left; if (e.right > r) r = e.right; }
      }
      rec.rows.push(any
        ? { y0: +(y0 * sy).toFixed(0), y1: +(y1 * sy).toFixed(0), left: +(l * sx).toFixed(0), right: +((r + 1) * sx).toFixed(0), width: +((r + 1 - l) * sx).toFixed(0) }
        : { y0: +(y0 * sy).toFixed(0), y1: +(y1 * sy).toFixed(0), left: null, right: null, width: 0 });
    }
  }
  if (nCols > 0) {
    const span = Math.max(1, maxX + 1 - minX);
    rec.cols = [];
    for (let b = 0; b < nCols; b++) {
      const x0 = minX + Math.floor((b / nCols) * span);
      const x1 = minX + Math.floor(((b + 1) / nCols) * span);
      let t = h, bt = -1, any = false;
      for (const e of colExtents) {
        if (e.x >= x0 && e.x < x1) { any = true; if (e.top < t) t = e.top; if (e.bottom > bt) bt = e.bottom; }
      }
      rec.cols.push(any
        ? { x0: +(x0 * sx).toFixed(0), x1: +(x1 * sx).toFixed(0), top: +(t * sy).toFixed(0), bottom: +((bt + 1) * sy).toFixed(0), height: +((bt + 1 - t) * sy).toFixed(0) }
        : { x0: +(x0 * sx).toFixed(0), x1: +(x1 * sx).toFixed(0), top: null, bottom: null, height: 0 });
    }
  }
  if (ascii) {
    const cols = 78;
    const rows = Math.max(1, Math.round((cols * h) / (w * 2)));
    const lines = [];
    for (let ry = 0; ry < rows; ry++) {
      let line = '';
      for (let rx = 0; rx < cols; rx++) {
        const x0 = Math.floor((rx / cols) * w), x1 = Math.max(x0 + 1, Math.floor(((rx + 1) / cols) * w));
        const y0 = Math.floor((ry / rows) * h), y1 = Math.max(y0 + 1, Math.floor(((ry + 1) / rows) * h));
        let n = 0, tot = 0;
        for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) { tot++; if (mask[y * w + x]) n++; }
        line += (tot && n / tot > 0.35) ? '#' : (n > 0 ? '.' : ' ');
      }
      lines.push(line);
    }
    rec.ascii = lines;
  }
  if (maskPng) {
    const sharp = (await import('sharp')).default;
    const photoBuf = fs.readFileSync(file);
    const meta = await sharp(photoBuf).metadata();
    const pw = p.width || meta.width, ph = p.height || meta.height;
    // 掩膜放大回原图尺寸后做绿色半透明叠色
    const upMask = await sharp(Buffer.from(mask), { raw: { width: w, height: h, channels: 1 } })
      .resize({ width: pw, height: ph, kernel: 'nearest' }).raw().toBuffer();
    const tint = Buffer.alloc(pw * ph * 4);
    for (let i = 0; i < pw * ph; i++) {
      const on = upMask[i] > 127;
      tint[i * 4] = 0; tint[i * 4 + 1] = on ? 255 : 0; tint[i * 4 + 2] = 0;
      tint[i * 4 + 3] = on ? 90 : 0;
    }
    const outPng = maskPng.replace(/\.png$/i, '') + '_' + p.id + '.png';
    fs.mkdirSync(path.dirname(path.resolve(outPng)), { recursive: true });
    fs.writeFileSync(outPng, await sharp(photoBuf)
      .composite([{ input: tint, raw: { width: pw, height: ph, channels: 4 }, blend: 'over' }])
      .png().toBuffer());
    rec.maskPng = outPng.replace(/\\/g, '/');
  }
  out.push(rec);
}
console.log(has('pretty') ? JSON.stringify(out, null, 2) : JSON.stringify(out));
