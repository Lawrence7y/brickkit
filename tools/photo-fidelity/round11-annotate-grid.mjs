#!/usr/bin/env node
/**
 * 独立标注用网格放大图（第十一轮第 1 步）：
 * 在**原图**上裁一块区域、叠加 25px 细网格 + 100px 主网格与坐标标签，便于逐像素读数。
 * 只画网格与刻度，不叠加任何掩膜/模型投影——标注必须在看模型叠图之前完成。
 *
 * 用法：
 *   node tools/photo-fidelity/round11-annotate-grid.mjs \
 *     --photo "D:/bingdown/黄灰小飞船/微信图片_20261118184035_386_19.jpg" \
 *     --crop 350,300,1400,1050 --out out/photo-fidelity/round11/annotation/prep/front_0-grid.png \
 *     [--grid 25] [--major 100] [--scale 1.5]
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const photo = argOf('photo');
const out = argOf('out');
const cropRaw = argOf('crop');
if (!photo || !out || !cropRaw) { console.error('用法：--photo <原图> --crop x0,y0,x1,y1 --out <png> [--grid 25] [--major 100] [--scale 1.5]'); process.exit(2); }
const [x0, y0, x1, y1] = cropRaw.split(',').map(Number);
if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) { console.error('--crop 需要 x0,y0,x1,y1 且 x1>x0,y1>y0'); process.exit(2); }
const grid = Number(argOf('grid', 25));
const major = Number(argOf('major', 100));
const scale = Number(argOf('scale', 1));

const meta = await sharp(photo).metadata();
const cw = Math.min(x1, meta.width) - x0;
const ch = Math.min(y1, meta.height) - y0;
const W = Math.round(cw * scale), H = Math.round(ch * scale);

// 网格与标签画在裁剪图坐标里，但标签写**原图**坐标
let svg = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">`;
for (let gx = Math.ceil(x0 / grid) * grid; gx <= x0 + cw; gx += grid) {
  const px = (gx - x0) * scale;
  const isMajor = gx % major === 0;
  svg += `<line x1="${px.toFixed(1)}" y1="0" x2="${px.toFixed(1)}" y2="${H}" stroke="${isMajor ? '#0ea5e9' : '#94a3b8'}" stroke-width="${isMajor ? 1.4 : 0.6}" opacity="${isMajor ? 0.9 : 0.55}"/>`;
  if (isMajor) {
    svg += `<text x="${(px + 2).toFixed(1)}" y="13" font-family="monospace" font-size="12" fill="#0b3b4f">${gx}</text>`;
    svg += `<text x="${(px + 2).toFixed(1)}" y="${(H - 4).toFixed(1)}" font-family="monospace" font-size="12" fill="#0b3b4f">${gx}</text>`;
  }
}
for (let gy = Math.ceil(y0 / grid) * grid; gy <= y0 + ch; gy += grid) {
  const py = (gy - y0) * scale;
  const isMajor = gy % major === 0;
  svg += `<line x1="0" y1="${py.toFixed(1)}" x2="${W}" y2="${py.toFixed(1)}" stroke="${isMajor ? '#0ea5e9' : '#94a3b8'}" stroke-width="${isMajor ? 1.4 : 0.6}" opacity="${isMajor ? 0.9 : 0.55}"/>`;
  if (isMajor) {
    svg += `<text x="3" y="${(py - 3).toFixed(1)}" font-family="monospace" font-size="12" fill="#0b3b4f">${gy}</text>`;
    svg += `<text x="${(W - 42).toFixed(1)}" y="${(py - 3).toFixed(1)}" font-family="monospace" font-size="12" fill="#0b3b4f">${gy}</text>`;
  }
}
svg += `<rect x="0" y="0" width="${W}" height="${H}" fill="none" stroke="#111827" stroke-width="1.5"/></svg>`;

const base = await sharp(photo).extract({ left: x0, top: y0, width: cw, height: ch }).resize(W, H, { kernel: 'nearest' }).png().toBuffer();
fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
await sharp(base).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).png().toFile(out);
console.log(JSON.stringify({
  ok: true, out: out.replace(/\\/g, '/'), photo, originalSize: [meta.width, meta.height],
  crop: { x0, y0, x1: x0 + cw, y1: y0 + ch }, scale, grid, major,
}, null, 2));
