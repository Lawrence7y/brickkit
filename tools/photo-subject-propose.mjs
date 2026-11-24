// 主体框提议器：对每张照片算一个“模型在哪”的候选框，写进 photos.json 的 subject 字段前
// 必须先经 tools/photo-subject-preview.mjs 人工核对。这里只做提议，不写回文件。
// 做法：以外带像素的众数色为背景基准，算每个像素到基准的最小 Lab 色差 → Otsu 二分阈值 →
// 取最大连通前景分量 → 以其 bbox 外扩 3% 作为候选框。
// 用法：node tools/photo-subject-propose.mjs <照片目录> <photos.json> [--out out/subject-proposal.json]
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { rgbaToLab } from '../src/core/diff.js';

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : 'out/subject-proposal.json';
const [dir, photosFile] = args.slice(0, 2);
const H = 384;

function otsu(hist, n) {
  let sum = 0; for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, best = -1, thr = 0;
  for (let t = 0; t < 256; t++) {
    wB += hist[t]; if (!wB) continue;
    const wF = n - wB; if (!wF) break;
    sumB += t * hist[t];
    const between = wB * wF * Math.pow(sumB / wB - (sum - sumB) / wF, 2);
    if (between > best) { best = between; thr = t; }
  }
  return thr;
}

const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const proposals = {};
for (const p of set.photos || []) {
  const file = path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
  if (!fs.existsSync(file)) continue;
  const meta = await sharp(file).metadata();
  const w = Math.max(1, Math.round((meta.width / meta.height) * H)), h = H;
  const { data } = await sharp(file).resize(w, h, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const lab = rgbaToLab(data, w * h), n = w * h;
  // 外带众数背景
  const band = Math.max(8, Math.round(Math.min(w, h) * 0.04));
  const buckets = new Map();
  const idx = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!(x < band || x >= w - band || y < band || y >= h - band)) continue;
    const i = y * w + x; idx.push(i);
    const key = ((lab[i * 3] / 10) | 0) * 10000 + (((lab[i * 3 + 1] + 128) / 10) | 0) * 100 + (((lab[i * 3 + 2] + 128) / 10) | 0);
    const b = buckets.get(key) || { n: 0, L: 0, a: 0, b: 0 };
    b.n++; b.L += lab[i * 3]; b.a += lab[i * 3 + 1]; b.b += lab[i * 3 + 2]; buckets.set(key, b);
  }
  const refs = [...buckets.values()].sort((a, b) => b.n - a.n).slice(0, 10).filter((b) => b.n >= 8)
    .map((b) => [b.L / b.n, b.a / b.n, b.b / b.n]);
  const dist = new Float32Array(n);
  let maxD = 1;
  for (let i = 0; i < n; i++) {
    let best = Infinity;
    for (const r of refs) {
      const dl = lab[i * 3] - r[0], da = lab[i * 3 + 1] - r[1], db = lab[i * 3 + 2] - r[2];
      const d = dl * dl + da * da + db * db;
      if (d < best) best = d;
    }
    dist[i] = Math.sqrt(best); if (dist[i] > maxD) maxD = dist[i];
  }
  const hist = new Int32Array(256);
  for (let i = 0; i < n; i++) hist[Math.min(255, Math.round((dist[i] / maxD) * 255))]++;
  const thr = (otsu(hist, n) / 255) * maxD;
  const fg = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (dist[i] > thr) fg[i] = 1;
  // 中心连通分量
  const cx = w >> 1, cy = h >> 1;
  let seed = -1;
  outer: for (let rad = 0; rad < Math.min(w, h) / 2; rad += 2) {
    for (let dy = -rad; dy <= rad; dy += 2) for (let dx = -rad; dx <= rad; dx += 2) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      if (fg[y * w + x]) { seed = y * w + x; break outer; }
    }
  }
  if (seed < 0) continue;
  const keep = new Uint8Array(n), q = new Int32Array(n);
  let a = 0, b = 0;
  keep[seed] = 1; q[b++] = seed;
  let minX = w, minY = h, maxX = -1, maxY = -1;
  while (a < b) {
    const c2 = q[a++], x = c2 % w, y = (c2 / w) | 0;
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (x > 0 && fg[c2 - 1] && !keep[c2 - 1]) { keep[c2 - 1] = 1; q[b++] = c2 - 1; }
    if (x < w - 1 && fg[c2 + 1] && !keep[c2 + 1]) { keep[c2 + 1] = 1; q[b++] = c2 + 1; }
    if (c2 >= w && fg[c2 - w] && !keep[c2 - w]) { keep[c2 - w] = 1; q[b++] = c2 - w; }
    if (c2 + w < n && fg[c2 + w] && !keep[c2 + w]) { keep[c2 + w] = 1; q[b++] = c2 + w; }
  }
  const pad = 0.03;
  const round2 = (v) => Math.round(v * 100) / 100;
  proposals[p.id] = {
    subject: [
      round2(Math.max(0, minX / w - pad)), round2(Math.max(0, minY / h - pad)),
      round2(Math.min(1, (maxX - minX + 1) / w + pad * 2)), round2(Math.min(1, (maxY - minY + 1) / h + pad * 2)),
    ],
    debug: { threshold: round2(thr), refs: refs.length },
  };
}
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, JSON.stringify(proposals, null, 2));
console.log(JSON.stringify({ ok: true, file: outFile, photos: Object.keys(proposals).length }));
