#!/usr/bin/env node
/**
 * 端面凸点探针（评价端量具）：在背视图的**端面**上分离蓝色零件，测出
 * ① 零件外形包围盒（px）② 盘状特征中心（px）③ 同一列两中心的像素间距。
 *
 * 为什么单独写一支：`refine-silhouette.mjs` 的实体判据会把背景里
 * 「高饱和杂物」一起算进去，无法回答「这一列凸点间距是多少像素」。
 * 这里按**颜色族**做连通域，只保留指定色族的连通块，几何量自成闭环。
 *
 * 用法：
 *   node tools/photo-fidelity/probe-endface-studs.mjs --photo <原图> \
 *     --rect 600,440,700,320 [--family blue|darkblue|lightblue|any] [--min-area 1500] \
 *     [--stud-radius 10,30] [--out out.json] [--pretty]
 *
 * 输出（原图像素坐标）：{ components:[{label,bbox,area,aspect,studs:[{x,y,score}],spacing:{dy,dx}}] }
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { detectStudCenters } from './lib/lattice.mjs';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const photo = argOf('photo');
if (!photo) {
  console.error('用法：node tools/photo-fidelity/probe-endface-studs.mjs --photo <原图> --rect x,y,w,h [--family blue] [--out out.json]');
  process.exit(2);
}
const rect = (argOf('rect') || '').split(',').map(Number);
const family = String(argOf('family', 'blue'));
const minArea = Number(argOf('min-area', 1500));
const [rMin, rMax] = (argOf('stud-radius', '10,30')).split(',').map(Number);

const { data, info } = await sharp(photo).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const W = info.width, H = info.height;
const px = (x, y) => {
  const i = (y * W + x) * 4;
  return [data[i], data[i + 1], data[i + 2]];
};

/** 色族判据：只用「相对通道差」，不吃绝对亮度，避免把白纸/阴影算进来 */
function inFamily(r, g, b, fam) {
  const db = b - Math.max(r, g);
  if (fam === 'blue') return db >= 22 && b >= 60;
  if (fam === 'darkblue') return db >= 22 && b >= 45 && b <= 135;   // 深蓝（亮度低）
  if (fam === 'lightblue') return db >= 18 && b > 135;              // 浅蓝/天蓝
  if (fam === 'any') return true;
  return false;
}

const x0 = Math.max(0, Math.round(rect[0] ?? 0));
const y0 = Math.max(0, Math.round(rect[1] ?? 0));
const x1 = Math.min(W - 1, Math.round(rect[0] + rect[2] - 1 ?? W - 1));
const y1 = Math.min(H - 1, Math.round(rect[1] + rect[3] - 1 ?? H - 1));

// ---- 1) 色族掩膜 + 连通域
const mask = new Uint8Array(W * H);
let fgCount = 0;
for (let y = y0; y <= y1; y++) {
  for (let x = x0; x <= x1; x++) {
    const [r, g, b] = px(x, y);
    if (inFamily(r, g, b, family)) { mask[y * W + x] = 1; fgCount++; }
  }
}
const label = new Int32Array(W * H).fill(-1);
const comps = [];
const stack = [];
for (let y = y0; y <= y1; y++) {
  for (let x = x0; x <= x1; x++) {
    if (!mask[y * W + x] || label[y * W + x] >= 0) continue;
    const id = comps.length;
    let minX = x, maxX = x, minY = y, maxY = y, area = 0;
    stack.length = 0; stack.push(y * W + x); label[y * W + x] = id;
    while (stack.length) {
      const p = stack.pop();
      const cy = (p / W) | 0, cx = p - cy * W;
      area++;
      if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
      const nb = [[cx - 1, cy], [cx + 1, cy], [cx, cy - 1], [cx, cy + 1]];
      for (const [nx, ny] of nb) {
        if (nx < x0 || nx > x1 || ny < y0 || ny > y1) continue;
        const q = ny * W + nx;
        if (mask[q] && label[q] < 0) { label[q] = id; stack.push(q); }
      }
    }
    comps.push({ id, area, minX, maxX, minY, maxY });
  }
}
const big = comps.filter((c) => c.area >= minArea).sort((a, b) => b.area - a.area);

// ---- 2) 盘状特征（凸点/圆片顶面）中心
const decoded = { rgba: data, width: W, height: H };
function findDiscs(c) {
  const region = { x0: c.minX, y0: c.minY, x1: c.maxX, y1: c.maxY };
  const opts = { minRadius: rMin, maxRadius: rMax, minScore: 3, pitchHint: 0, nmsPx: 22 };
  const bright = detectStudCenters(decoded, region, opts);
  // 反向（暗盘亮底）同样算一遍：蓝件上的凸点在某些光位下是暗的
  const inv = Buffer.alloc(W * H * 4);
  for (let i = 0; i < W * H * 4; i += 4) {
    inv[i] = 255 - data[i]; inv[i + 1] = 255 - data[i + 1]; inv[i + 2] = 255 - data[i + 2]; inv[i + 3] = 255;
  }
  const dark = detectStudCenters({ rgba: inv, width: W, height: H }, region, opts)
    .map((p) => ({ ...p, polarity: 'dark' }));
  const merged = [...bright.map((p) => ({ ...p, polarity: 'bright' })), ...dark]
    .sort((a, b) => b.score - a.score);
  // 只保留分隔 ≥18px 的峰
  const kept = [];
  for (const p of merged) {
    if (kept.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < 18)) continue;
    kept.push(p);
  }
  return kept;
}

const out = big.slice(0, 6).map((c, i) => {
  const w = c.maxX - c.minX + 1, h = c.maxY - c.minY + 1;
  const discs = findDiscs(c);
  // 取分数最高的两颗，且要求大致同列（|dx| ≤ w*0.5）
  let pair = null;
  const sorted = discs.slice().sort((a, b) => b.score - a.score);
  for (let a = 0; a < sorted.length && !pair; a++) {
    for (let b = a + 1; b < sorted.length; b++) {
      const A = sorted[a], B = sorted[b];
      if (Math.abs(A.x - B.x) > w * 0.6) continue;
      if (Math.abs(A.y - B.y) < h * 0.25) continue;
      pair = [A, B].sort((p, q) => p.y - q.y);
      break;
    }
  }
  const spacing = pair ? {
    dy: +(pair[1].y - pair[0].y).toFixed(2),
    dx: +(pair[1].x - pair[0].x).toFixed(2),
    dist: +Math.hypot(pair[1].y - pair[0].y, pair[1].x - pair[0].x).toFixed(2),
    dyRelHeight: +((pair[1].y - pair[0].y) / h).toFixed(4),
  } : null;
  return {
    label: `C${i}`,
    bbox: { x0: c.minX, y0: c.minY, x1: c.maxX, y1: c.maxY, w, h },
    area: c.area,
    aspect: +(w / h).toFixed(4),
    discs,
    pair,
    spacing,
  };
});

const report = {
  photo: path.basename(photo),
  rect: [x0, y0, x1 - x0 + 1, y1 - y0 + 1],
  family, minArea,
  fgRatio: +(fgCount / ((x1 - x0 + 1) * (y1 - y0 + 1))).toFixed(4),
  components: out,
};
const target = argOf('out');
if (target) {
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(path.resolve(target), JSON.stringify(report, null, 2));
}
console.log(has('pretty') ? JSON.stringify(report, null, 2) : JSON.stringify(report));
