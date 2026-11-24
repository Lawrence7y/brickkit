#!/usr/bin/env node
/**
 * 侧视上下边界剖面（评价端的骨干量具）。
 *
 * 对同一张实拍同时算出**两种**边界：
 *   mask  —— `extractPhotoMask` 自动掩膜的逐列上下沿（就是 `brickkit diff` 评分用的那一条）
 *   solid —— 颜色/暗度判据（与 `refine-silhouette.mjs` 同口径：高饱和或明显偏暗即算实体）
 * 两种口径的差值就是「提取方法之间的分歧」，按纵向分段汇总后能直接回答
 * 「上边界差 86 px 到底落在哪一段/哪些零件上」。
 *
 * 另外把两条边界画回原图（PNG），供人工判定每一段属于
 * 实体 / 受白件影响 / 受黑件影响 / 桌面阴影 / 遮挡 / 不可判断。
 *
 * 用法：
 *   node tools/photo-fidelity/side-boundary.mjs --photos <photos.json> --dir <照片目录> \
 *     --photo right_90 [--samples 24] [--white-rescue] [--overlay out/x.png] \
 *     [--out out.json] [--pretty]
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { extractPhotoMask } from '../../src/core/diff.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);

const photosFile = argOf('photos');
const photoDir = argOf('dir');
const only = argOf('photo');
if (!photosFile || !photoDir || !only) {
  console.error('用法：node tools/photo-fidelity/side-boundary.mjs --photos <photos.json> --dir <照片目录> --photo right_90 [--samples 24]');
  process.exit(2);
}
const samples = Number(argOf('samples', 24));
const whiteRescue = has('white-rescue');
const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const p = (set.photos || []).find((q) => q.id === only);
if (!p) { console.error('找不到照片 ' + only); process.exit(2); }
const file = p.file && !path.isAbsolute(p.file) ? path.join(photoDir, p.file) : p.file;
const buf = fs.readFileSync(file);

const m = await extractPhotoMask(buf, {
  subject: p.subject ?? null,
  foregroundMask: p.foregroundMask ?? null,
  dir: photoDir,
  ...(whiteRescue ? { whiteRescue: true, symmetricRescue: true } : {}),
});
const sx = (p.width || m.w) / m.w, sy = (p.height || m.h) / m.h;

// ---- mask 口径：逐列（mask 空间）上下沿
const colTop = new Int32Array(m.w).fill(-1), colBot = new Int32Array(m.w).fill(-1);
let mx0 = m.w, mx1 = -1, my0 = m.h, my1 = -1;
for (let x = 0; x < m.w; x++) {
  for (let y = 0; y < m.h; y++) {
    if (!m.mask[y * m.w + x]) continue;
    if (colTop[x] < 0) colTop[x] = y;
    colBot[x] = y;
    if (x < mx0) mx0 = x; if (x > mx1) mx1 = x;
    if (y < my0) my0 = y; if (y > my1) my1 = y;
  }
}

// ---- solid 口径：原图逐列上下沿（高饱和或明显偏暗）
const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const W = info.width, H = info.height;
const sub = Array.isArray(p.subject) ? p.subject : [0, 0, 1, 1];
const rx = Math.round(sub[0] * W), ry = Math.round(sub[1] * H);
const rw = Math.round(sub[2] * W), rh = Math.round(sub[3] * H);
const isSolid = (r, g, b) => {
  const maxc = Math.max(r, g, b), minc = Math.min(r, g, b);
  const chroma = maxc - minc, v = maxc;
  return chroma >= 30 || v <= 90;
};
const sTop = new Int32Array(W).fill(-1), sBot = new Int32Array(W).fill(-1);
for (let x = rx; x < Math.min(W, rx + rw); x++) {
  for (let y = ry; y < Math.min(H, ry + rh); y++) {
    const i = (y * W + x) * 4;
    if (!isSolid(data[i], data[i + 1], data[i + 2])) continue;
    if (sTop[x] < 0) sTop[x] = y;
    sBot[x] = y;
  }
}

// ---- 统一到原图坐标的 x 采样
const x0px = Math.round(mx0 * sx), x1px = Math.round((mx1 + 1) * sx);
const bands = [];
for (let k = 0; k < samples; k++) {
  const xa = Math.round(x0px + ((x1px - x0px) * k) / samples);
  const xb = Math.round(x0px + ((x1px - x0px) * (k + 1)) / samples) - 1;
  // mask 口径：在该 x 区间内取「最上/最下」的前景行（与原图坐标对齐）
  let mTop = null, mBot = null;
  const mxa = Math.floor(xa / sx), mxb = Math.min(m.w - 1, Math.floor(xb / sx));
  for (let x = Math.max(0, mxa); x <= mxb; x++) {
    if (colTop[x] < 0) continue;
    const t = colTop[x] * sy, b = (colBot[x] + 1) * sy;
    if (mTop == null || t < mTop) mTop = t;
    if (mBot == null || b > mBot) mBot = b;
  }
  // solid 口径：同一 x 区间
  let sTopB = null, sBotB = null, any = 0;
  for (let x = xa; x <= xb; x++) {
    if (x < 0 || x >= W || sTop[x] < 0) continue;
    any++;
    if (sTopB == null || sTop[x] < sTopB) sTopB = sTop[x];
    if (sBotB == null || sBot[x] > sBotB) sBotB = sBot[x];
  }
  bands.push({
    k, xa, xb,
    mid: Math.round((xa + xb) / 2),
    pos: +((k + 0.5) / samples).toFixed(4),
    mask: { top: mTop == null ? null : Math.round(mTop), bottom: mBot == null ? null : Math.round(mBot) },
    solid: { top: sTopB, bottom: sBotB, columnsWithSignal: any },
    delta: {
      top: (sTopB != null && mTop != null) ? Math.round(mTop - sTopB) : null,
      bottom: (sBotB != null && mBot != null) ? Math.round(sBotB - mBot) : null,
    },
  });
}

const report = {
  photoId: only,
  file: path.basename(file),
  originalSize: [p.width ?? W, p.height ?? H],
  pose: { azimuth: p.azimuth, elevation: p.elevation, roll: p.roll },
  maskedBoxPx: { x0: x0px, x1: x1px, y0: Math.round(my0 * sy), y1: Math.round((my1 + 1) * sy) },
  maskMeta: { degraded: !!m.degraded, maskPath: m.maskPath, maskConfidence: m.maskConfidence },
  samples,
  bands,
  summary: {
    topDeltaMin: Math.min(...bands.map((b) => b.delta.top).filter((v) => v != null)),
    topDeltaMax: Math.max(...bands.map((b) => b.delta.top).filter((v) => v != null)),
    bottomDeltaMin: Math.min(...bands.map((b) => b.delta.bottom).filter((v) => v != null)),
    bottomDeltaMax: Math.max(...bands.map((b) => b.delta.bottom).filter((v) => v != null)),
  },
};

// ---- 叠图：mask 边界（绿）+ solid 边界（洋红）
if (argOf('overlay')) {
  const parts = [];
  for (let x = x0px; x < x1px; x++) {
    const mx = Math.round(x / sx);
    if (mx < 0 || mx >= m.w || colTop[mx] < 0) continue;
    parts.push(`<circle cx="${x}" cy="${Math.round(colTop[mx] * sy)}" r="1.1" fill="#16a34a"/>`);
    parts.push(`<circle cx="${x}" cy="${Math.round((colBot[mx] + 1) * sy)}" r="1.1" fill="#16a34a"/>`);
  }
  for (let x = x0px; x < x1px; x++) {
    if (x < 0 || x >= W || sTop[x] < 0) continue;
    parts.push(`<circle cx="${x}" cy="${sTop[x]}" r="1.1" fill="#e11d48"/>`);
    parts.push(`<circle cx="${x}" cy="${sBot[x]}" r="1.1" fill="#e11d48"/>`);
  }
  const svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${parts.join('')}</svg>`;
  const outPng = argOf('overlay');
  fs.mkdirSync(path.dirname(path.resolve(outPng)), { recursive: true });
  fs.writeFileSync(outPng, await sharp(buf).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).png().toBuffer());
  report.overlay = outPng.replace(/\\/g, '/');
}

const target = argOf('out');
if (target) {
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(path.resolve(target), JSON.stringify(report, null, 2));
}
console.log(has('pretty') ? JSON.stringify(report, null, 2) : JSON.stringify(report));
