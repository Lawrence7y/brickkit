/**
 * 平视三视角叠图：原图 | 前景边界（自动掩膜轮廓） | 同机位渲染叠图。
 * 用于把「掩膜问题」与「模型/相机问题」分开看。
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { extractPhotoMask } from '../../src/core/diff.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const OUT = path.join(ROOT, 'out/photo-fidelity/round4/overlays');
const PHOTOS = path.join(ROOT, 'out/photo-fidelity/baseline-local/photos.verified.json');
const DIR = 'D:\\bingdown\\黄灰小飞船';
const model = process.argv[2] || path.join(ROOT, 'out/photo-fidelity/round3/D/model.brick.json');
const ids = ['front_0', 'right_90', 'back_180'];

fs.mkdirSync(OUT, { recursive: true });
const set = JSON.parse(fs.readFileSync(PHOTOS, 'utf8'));

// 渲染同机位图（调用 CLI render，LDraw 几何）
const { spawnSync } = await import('node:child_process');
const CLI = path.join(ROOT, 'cli/brickkit.mjs');

for (const id of ids) {
  const p = set.photos.find((x) => x.id === id);
  const file = path.join(DIR, p.file);
  const buf = fs.readFileSync(file);
  const meta = await sharp(buf).metadata();
  const W = meta.width, H = meta.height;

  // 1) 自动掩膜轮廓（叠成红色细边）
  const m = await extractPhotoMask(buf, { subject: p.subject ?? null });
  const sx = W / m.w, sy = H / m.h;
  const edges = [];
  for (let y = 0; y < m.h; y++) {
    for (let x = 0; x < m.w; x++) {
      const on = m.mask[y * m.w + x];
      if (!on) continue;
      const isEdge = !(x > 0 && m.mask[y * m.w + x - 1]) || !(x + 1 < m.w && m.mask[y * m.w + x + 1])
        || !(y > 0 && m.mask[(y - 1) * m.w + x]) || !(y + 1 < m.h && m.mask[(y + 1) * m.w + x]);
      if (isEdge) edges.push(`<rect x="${(x * sx).toFixed(0)}" y="${(y * sy).toFixed(0)}" width="${Math.ceil(sx)}" height="${Math.ceil(sy)}" fill="rgba(220,38,38,0.55)"/>`);
    }
  }
  // bbox 框
  let minX = W, maxX = -1, minY = H, maxY = -1;
  for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) {
    if (!m.mask[y * m.w + x]) continue;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  const bb = { x0: minX * sx, x1: (maxX + 1) * sx, y0: minY * sy, y1: (maxY + 1) * sy };

  const svg1 = `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${edges.join('')}
    <rect x="${bb.x0}" y="${bb.y0}" width="${bb.x1 - bb.x0}" height="${bb.y1 - bb.y0}" fill="none" stroke="#2563eb" stroke-width="3"/>
    <text x="${bb.x0 + 6}" y="${bb.y0 - 8}" font-size="26" font-family="sans-serif" fill="#2563eb">auto-mask bbox ${Math.round(bb.x1 - bb.x0)}x${Math.round(bb.y1 - bb.y0)} aspect ${((bb.x1 - bb.x0) / (bb.y1 - bb.y0)).toFixed(2)}${m.degraded ? ' (DEGRADED)' : ''}</text></svg>`;
  const panel1 = await sharp(buf).composite([{ input: Buffer.from(svg1), top: 0, left: 0 }]).png().toBuffer();

  // 2) 同机位渲染
  const shotFile = path.join(OUT, `${id}.render.png`);
  spawnSync(process.execPath, [CLI, 'render', model, '-o', shotFile,
    '--az', String(p.azimuth ?? 0), '--el', String(p.elevation ?? 0), '--w', '900', '--h', '900'], { cwd: ROOT, timeout: 600000 });
  const renderBuf = fs.existsSync(shotFile) ? await sharp(shotFile).resize({ width: W, height: H, fit: 'contain', background: '#ffffff' }).png().toBuffer() : null;

  // 3) 渲染轮廓叠原图（绿）
  let panel2 = await sharp(buf).png().toBuffer();
  if (renderBuf) {
    const rm = await sharp(renderBuf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    const re = [];
    for (let y = 0; y < rm.info.height; y += 2) {
      for (let x = 0; x < rm.info.width; x += 2) {
        const i = (y * rm.info.width + x) * 4;
        if (rm.data[i + 3] < 40) continue;
        const on = (xx, yy) => xx >= 0 && yy >= 0 && xx < rm.info.width && yy < rm.info.height && rm.data[(yy * rm.info.width + xx) * 4 + 3] >= 40;
        if (!on(x - 2, y) || !on(x + 2, y) || !on(x, y - 2) || !on(x, y + 2)) {
          re.push(`<rect x="${x}" y="${y}" width="3" height="3" fill="rgba(22,163,74,0.85)"/>`);
        }
      }
    }
    panel2 = await sharp(buf).composite([{ input: Buffer.from(`<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${re.join('')}</svg>`), top: 0, left: 0 }]).png().toBuffer();
  }

  // 三联
  const label = (t) => Buffer.from(`<svg width="${W}" height="48" xmlns="http://www.w3.org/2000/svg"><rect width="${W}" height="48" fill="#fff"/><text x="8" y="34" font-size="26" font-family="sans-serif" fill="#111">${t}</text></svg>`);
  const panel = async (buf2, t) => sharp({ create: { width: W, height: H + 48, channels: 3, background: '#fff' } })
    .composite([{ input: label(t), top: 0, left: 0 }, { input: buf2, top: 48, left: 0 }]).png().toBuffer();
  const panels = await Promise.all([
    panel(await sharp(buf).png().toBuffer(), `${id} 原图`),
    panel(panel1, `${id} 自动掩膜边界（红）+ bbox（蓝）`),
    panel(panel2, `${id} 同机位渲染轮廓（绿）叠原图`),
  ]);
  const Wtot = W * 3 + 80, Htot = H + 68;
  await sharp({ create: { width: Wtot, height: Htot, channels: 3, background: '#eee' } })
    .composite([{ input: panels[0], top: 10, left: 20 }, { input: panels[1], top: 10, left: W + 40 }, { input: panels[2], top: 10, left: W * 2 + 60 }])
    .png().toFile(path.join(OUT, `${id}.compare.png`));
  console.log(id, 'ok', `bbox ${Math.round(bb.x1 - bb.x0)}x${Math.round(bb.y1 - bb.y0)}`, m.degraded ? 'DEGRADED' : '', renderBuf ? 'render ok' : 'render MISSING');
}
