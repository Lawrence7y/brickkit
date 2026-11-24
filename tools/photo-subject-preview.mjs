// 给 photos.json 的条目批量画主体框（photos[].subject = [x, y, w, h] 归一化），
// 便于人工核对框是否把模型完整框住、且不把旁边杂物框进来。
// 用法：node tools/photo-subject-preview.mjs <照片目录> <photos.json> [--out out/subject-preview.png]
import fs from 'node:fs';
import path from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';

const args = process.argv.slice(2);
const [dir, photosFile] = args;
const outIdx = args.indexOf('--out');
const outFile = outIdx >= 0 ? args[outIdx + 1] : 'out/subject-preview.png';
if (!dir || !photosFile) {
  console.error('用法：node tools/photo-subject-preview.mjs <照片目录> <photos.json> [--out out/subject-preview.png]');
  process.exit(2);
}
const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const items = (set.photos || []).filter((p) => p.subject);
if (!items.length) {
  console.error('photos.json 里没有任何带 subject 字段的条目');
  process.exit(2);
}
const COLS = Math.min(4, items.length);
const CW = 360, CH = 460;
const ROWS = Math.ceil(items.length / COLS);
const canvas = createCanvas(COLS * CW, ROWS * CH);
const ctx = canvas.getContext('2d');
ctx.fillStyle = '#111'; ctx.fillRect(0, 0, canvas.width, canvas.height);
for (const [i, p] of items.entries()) {
  const file = path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
  if (!fs.existsSync(file)) { console.error(`${p.id}: 找不到 ${file}`); continue; }
  const img = await loadImage(file);
  const s = Math.min(CW / img.width, (CH - 28) / img.height);
  const x0 = (i % COLS) * CW, y0 = Math.floor(i / COLS) * CH;
  ctx.drawImage(img, x0, y0 + 28, img.width * s, img.height * s);
  const [rx, ry, rw, rh] = p.subject;
  ctx.strokeStyle = '#23d18b'; ctx.lineWidth = 3;
  ctx.strokeRect(x0 + rx * img.width * s, y0 + 28 + ry * img.height * s, rw * img.width * s, rh * img.height * s);
  ctx.fillStyle = '#fff'; ctx.font = '15px Arial';
  ctx.fillText(`${p.id}  [${p.subject.map((v) => v.toFixed(2)).join(', ')}]`, x0 + 6, y0 + 20);
}
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, canvas.toBuffer('image/png'));
console.log(JSON.stringify({ ok: true, file: outFile, items: items.length }));
