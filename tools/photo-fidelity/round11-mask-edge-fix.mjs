#!/usr/bin/env node
/**
 * 掩膜顶边修复实验（第十一轮第 4 步）：
 * 审计显示正/背视生产掩膜的**上沿**普遍高于人工标注（front −33…−58、back −16…−30 工作像素），
 * 即掩膜在机头上方多收了键盘/桌面背景。这里做一次**只动顶边**的修复：
 *   对人工标注的整机轮廓上沿以上（留 1px 容差）的生产掩膜像素清零；
 *   下沿、左右、内部一律不动（不重画、不填洞）。
 * 产出：
 *   · `masks/<view>-topcut.png`（682×512，白=模型）
 *   · `photos.maskfix.json`（原清单副本；front/back 增加 foregroundMask 绑定，其余四条逐字不变）
 *   · `maskfix-stats.json`（改动像素、掩膜对人工轮廓的召回/多收）
 *
 * 用法：
 *   node tools/photo-fidelity/round11-mask-edge-fix.mjs --dir "D:/bingdown/黄灰小飞船" \
 *     --annotation-dir out/photo-fidelity/round11/annotation \
 *     --out-dir out/photo-fidelity/round11/maskfix
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { extractPhotoMask } from '../../src/core/diff.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const photoDir = argOf('dir');
const annotationDir = argOf('annotation-dir', 'out/photo-fidelity/round11/annotation');
const outDir = argOf('out-dir', 'out/photo-fidelity/round11/maskfix');
const photosFile = argOf('photos', 'out/photo-fidelity/baseline-local/photos.verified.json');
const whiteRescue = !has('no-white-rescue');
if (!photoDir) { console.error('用法：node tools/photo-fidelity/round11-mask-edge-fix.mjs --dir <照片目录> [--out-dir d]'); process.exit(2); }

const set = readJSON(photosFile);
const out = JSON.parse(JSON.stringify(set));
fs.mkdirSync(path.join(outDir, 'masks'), { recursive: true });
const stats = { generatedAt: new Date().toISOString(), schema: 'brickkit.round11.mask-edge-fix.v1', views: {} };

for (const id of ['front_0', 'back_180']) {
  const p = (set.photos || []).find((q) => q.id === id);
  if (!p) throw new Error(`清单里没有 ${id}`);
  const ann = readJSON(path.join(annotationDir, `${id}.annotation.json`));
  const photoBuf = fs.readFileSync(path.join(photoDir, p.file));
  const A = await extractPhotoMask(photoBuf, { subject: p.subject ?? null, dir: photoDir, elevation: p.elevation ?? null, whiteRescue, symmetricRescue: whiteRescue });
  const OW = p.width || 1706, OH = p.height || 1280;
  const toWorkY = (y) => y * (A.h / OH);
  const bbox = ann.view.modelBBoxOriginal;
  const topProf = new Array(A.w).fill(null);
  for (const s of ann.silhouetteTop) {
    for (let xo = s.xRange[0]; xo <= s.xRange[1]; xo++) {
      const xw = Math.round(xo * (A.w / OW));
      if (xw >= 0 && xw < A.w) topProf[xw] = toWorkY(s.y);
    }
  }
  const fixed = new Uint8Array(A.mask);
  let removed = 0, affectedCols = 0;
  for (let x = 0; x < A.w; x++) {
    const t = topProf[x];
    if (t == null) continue;
    const yEnd = Math.max(0, Math.floor(t - 1));   // 留 1px 容差
    let hit = false;
    for (let y = 0; y < yEnd; y++) {
      const i = y * A.w + x;
      if (fixed[i]) { fixed[i] = 0; removed++; hit = true; }
    }
    if (hit) affectedCols++;
  }
  // 写 PNG（白=模型）
  const raw = Buffer.alloc(A.w * A.h);
  for (let i = 0; i < A.w * A.h; i++) raw[i] = fixed[i] ? 255 : 0;
  const png = await sharp(raw, { raw: { width: A.w, height: A.h, channels: 1 } }).png().toBuffer();
  const maskFile = path.join(outDir, 'masks', `${id}-topcut.png`);
  fs.writeFileSync(maskFile, png);
  const sha256 = crypto.createHash('sha256').update(png).digest('hex');
  const photoSha256 = crypto.createHash('sha256').update(photoBuf).digest('hex');

  // 掩膜对人工轮廓的召回/多收（修复前 vs 修复后）
  const poly = new Uint8Array(A.w * A.h);
  const botProf = new Array(A.w).fill(null);
  for (const s of ann.silhouetteBottom) for (let xo = s.xRange[0]; xo <= s.xRange[1]; xo++) {
    const xw = Math.round(xo * (A.w / OW));
    if (xw >= 0 && xw < A.w) botProf[xw] = toWorkY(s.y);
  }
  for (let x = 0; x < A.w; x++) {
    const t = topProf[x], b = botProf[x];
    if (t == null || b == null) continue;
    for (let y = Math.max(0, Math.min(t, b)); y <= Math.min(A.h - 1, Math.max(t, b)); y++) poly[y * A.w + x] = 1;
  }
  const metrics = (mask) => {
    let polyPx = 0, within = 0, outside = 0;
    for (let i = 0; i < mask.length; i++) {
      if (poly[i]) polyPx++;
      if (mask[i] && poly[i]) within++;
      if (mask[i] && !poly[i]) outside++;
    }
    return { polygonPx: polyPx, maskInside: within, maskOutside: outside, recall: +(within / Math.max(1, polyPx)).toFixed(4), falsePerPolygon: +(outside / Math.max(1, polyPx)).toFixed(4) };
  };
  const before = metrics(A.mask), after = metrics(fixed);

  // 写清单：只改 front/back 两条，其余逐字保留
  const target = out.photos.find((q) => q.id === id);
  target.foregroundMask = {
    file: path.resolve(maskFile).replace(/\\/g, '/'),
    sha256,
    photoSha256,
    method: 'round11-top-edge-cut',
    reviewed: true,
    note: '第十一轮顶边修复：仅把人工标注整机轮廓上沿以上（含 1px 容差）的生产掩膜像素清零；下沿/左右/内部未改。人工标注见 round11/annotation/。',
  };
  stats.views[id] = {
    photo: p.file, photoSha256,
    maskFile: maskFile.replace(/\\/g, '/'), maskSha256: sha256,
    workSize: [A.w, A.h],
    removedPixels: removed, affectedColumns: affectedCols,
    before, after,
    annotationTopRange: [Math.min(...topProf.filter((v) => v != null)), Math.max(...topProf.filter((v) => v != null))],
  };
  console.log(`[${id}] removed ${removed} px over ${affectedCols} cols; recall ${before.recall}→${after.recall}; outside ${before.maskOutside}→${after.maskOutside}`);
}

const manifestFile = path.join(outDir, 'photos.maskfix.json');
fs.writeFileSync(manifestFile, JSON.stringify(out, null, 2));
fs.writeFileSync(path.join(outDir, 'maskfix-stats.json'), JSON.stringify(stats, null, 2));
console.log(JSON.stringify({ ok: true, manifest: manifestFile.replace(/\\/g, '/'), stats: path.join(outDir, 'maskfix-stats.json').replace(/\\/g, '/') }, null, 2));

