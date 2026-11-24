#!/usr/bin/env node
/**
 * 评价标注预览 / 叠图工具（只给评分端使用，不参与生产选件）。
 *
 * 在实拍原图上裁出指定区域（原图像素坐标），叠加等间距网格 + 标注点/线段/折线，
 * 输出一张可直接目视读数的 PNG。用于：
 *   ① 标出左右翼根前后端、翼尖、斜边、机身中轴、机头方向（--points / --segments / --polylines）；
 *   ② 交付报告里的「标点图」「局部重叠图」（--overlay 叠加另一张图，例如模型投影或修改后叠图）。
 *
 * 用法：
 *   node tools/photo-fidelity/annotate-preview.mjs --photo <原图> --rect 500,150,700,800 \
 *     --grid 50 --points '790,250,tip;820,470,root' --out out/anno.png [--scale 1]
 *   --points     'x,y,label[;x,y,label...]'      点（原图像素坐标）
 *   --segments   'x1,y1,x2,y2,label[;...]'       线段（翼根/斜边）
 *   --polylines  'label:x1,y1 x2,y2 x3,y3[;...]' 折线（翼面轮廓）
 *   --boxes      <json 文件> 矩形列表 [{x,y,w,h,label?,color?}]（原图像素坐标），
 *                可直接吃 tools/photo-fidelity/wing-evidence.mjs 的 --boxes-out 产物
 *   --overlay    <另一张 PNG> 以 --alpha 叠加（默认 0.45），用于模型投影 / 修改后叠图
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const photo = argOf('photo');
const outFile = argOf('out');
if (!photo || !outFile) {
  console.error('用法：node tools/photo-fidelity/annotate-preview.mjs --photo <原图> --rect x,y,w,h --out <png> [--grid 50] [--points ...]');
  process.exit(2);
}
const sharp = (await import('sharp')).default;
const grid = Number(argOf('grid', 0)) || 0;
const scale = Number(argOf('scale', 1)) || 1;
const meta = await sharp(photo).metadata();
const W = meta.width, H = meta.height;
const rect = (argOf('rect') || `0,0,${W},${H}`).split(',').map(Number);
const [rx, ry, rw, rh] = rect;
const overlay = argOf('overlay');
const alpha = Number(argOf('alpha', 0.45));

const svgParts = [];
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
// 叠加层画在**裁剪图**上，因此所有原图坐标都必须减去裁剪原点（rx, ry）再乘缩放。
// 旧版直接用了原图坐标 ⇒ 叠加层整体偏移裁剪原点，肉眼读数系统性错位（本工具自查发现）。
const toX = (x) => (Number(x) - rx) * scale;
const toY = (y) => (Number(y) - ry) * scale;

if (grid > 0) {
  const startX = Math.ceil(rx / grid) * grid;
  for (let x = startX; x < rx + rw; x += grid) {
    const sx = toX(x);
    svgParts.push(`<line x1="${sx}" y1="0" x2="${sx}" y2="${(rh * scale)}" stroke="rgba(0,120,255,0.35)" stroke-width="1"/>`);
    svgParts.push(`<text x="${sx + 2}" y="11" font-size="11" fill="rgba(0,90,200,0.95)" font-family="monospace">${x}</text>`);
  }
  const startY = Math.ceil(ry / grid) * grid;
  for (let y = startY; y < ry + rh; y += grid) {
    const sy = toY(y);
    svgParts.push(`<line x1="0" y1="${sy}" x2="${(rw * scale)}" y2="${sy}" stroke="rgba(0,120,255,0.35)" stroke-width="1"/>`);
    svgParts.push(`<text x="1" y="${sy - 2}" font-size="11" fill="rgba(0,90,200,0.95)" font-family="monospace">${y}</text>`);
  }
}

for (const spec of String(argOf('points', '') || '').split(';').filter(Boolean)) {
  const [x, y, label] = spec.split(',');
  const px = toX(x), py = toY(y);
  svgParts.push(`<circle cx="${px}" cy="${py}" r="4" fill="none" stroke="#e11d48" stroke-width="2"/>`);
  svgParts.push(`<circle cx="${px}" cy="${py}" r="1.2" fill="#e11d48"/>`);
  if (label) svgParts.push(`<text x="${px + 6}" y="${py - 6}" font-size="13" fill="#e11d48" font-family="monospace" stroke="#fff" stroke-width="2.5" paint-order="stroke">${esc(label)}</text>`);
}
for (const spec of String(argOf('segments', '') || '').split(';').filter(Boolean)) {
  const [x1, y1, x2, y2, label] = spec.split(',');
  svgParts.push(`<line x1="${toX(x1)}" y1="${toY(y1)}" x2="${toX(x2)}" y2="${toY(y2)}" stroke="#16a34a" stroke-width="2"/>`);
  if (label) svgParts.push(`<text x="${(toX(x1) + toX(x2)) / 2 + 4}" y="${(toY(y1) + toY(y2)) / 2 - 4}" font-size="13" fill="#16a34a" font-family="monospace" stroke="#fff" stroke-width="2.5" paint-order="stroke">${esc(label)}</text>`);
}
for (const block of String(argOf('polylines', '') || '').split(';').filter(Boolean)) {
  const [label, ptsRaw] = block.split(':');
  const pts = ptsRaw.trim().split(/\s+/).map((p) => p.split(',').map((v) => [toX(p.split(',')[0]), toY(p.split(',')[1])]));
  if (pts.length < 2) continue;
  svgParts.push(`<polyline points="${pts.map(([x, y]) => `${x},${y}`).join(' ')}" fill="none" stroke="#f59e0b" stroke-width="2" stroke-dasharray="6 4"/>`);
}
const boxesFile2 = argOf('boxes');
if (boxesFile2 && fs.existsSync(boxesFile2)) {
  const list = JSON.parse(fs.readFileSync(boxesFile2, 'utf8'));
  for (const b of Array.isArray(list) ? list : (list.boxes || [])) {
    const col = b.color || '#7c3aed';
    svgParts.push(`<rect x="${toX(b.x)}" y="${toY(b.y)}" width="${b.w * scale}" height="${b.h * scale}" fill="none" stroke="${col}" stroke-width="2" stroke-dasharray="5 3"/>`);
    if (b.label) svgParts.push(`<text x="${toX(b.x) + 3}" y="${toY(b.y) - 4}" font-size="12" fill="${col}" font-family="monospace" stroke="#fff" stroke-width="2.5" paint-order="stroke">${esc(b.label)}</text>`);
  }
}

const overlaySvg = `<svg width="${Math.round(rw * scale)}" height="${Math.round(rh * scale)}" xmlns="http://www.w3.org/2000/svg">${svgParts.join('')}</svg>`;

let img = sharp(photo).extract({ left: Math.round(rx), top: Math.round(ry), width: Math.round(rw), height: Math.round(rh) });
if (scale !== 1) img = img.resize({ width: Math.round(rw * scale), kernel: 'lanczos3' });
let base = await img.png().toBuffer();

if (overlay && fs.existsSync(overlay)) {
  const ov = await sharp(overlay)
    .resize({ width: Math.round(rw * scale), height: Math.round(rh * scale), fit: 'fill' })
    .ensureAlpha(alpha).png().toBuffer();
  base = await sharp(base).composite([{ input: ov, blend: 'over' }]).png().toBuffer();
}

const composed = await sharp(base)
  .composite([{ input: Buffer.from(overlaySvg), top: 0, left: 0 }])
  .png().toBuffer();
fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
fs.writeFileSync(outFile, composed);
console.log(JSON.stringify({ ok: true, out: outFile.replace(/\\/g, '/'), rect: [rx, ry, rw, rh], photoSize: [W, H] }));
