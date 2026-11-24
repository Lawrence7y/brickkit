// 用可重复的乐高凸点阵列做像素→格标定，把实拍每层宽度换算成"格"。
// 用法：node tools/stud-scale.mjs <image> [--roi x,y,w,h] [--pitch N]
// 找到图像中前景区域内沿水平方向的最强周期性（凸点间距），并按它把包围盒宽度/高度换算成格数。
import fs from 'node:fs';
import sharp from 'sharp';
import { extractPhotoMask } from '../src/core/diff.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };
const file = args.find((a) => !a.startsWith('--') && /\.(jpe?g|png)$/i.test(a));
if (!file) { console.error('用法：node tools/stud-scale.mjs <image> [--height 512]'); process.exit(2); }
const H = Number(flag('height', 512));
const subjectArg = flag('subject', null);
const subject = subjectArg ? String(subjectArg).split(',').map(Number) : null;

const buf = fs.readFileSync(file);
const meta = await sharp(buf).metadata();
const w = Math.max(1, Math.round((meta.width / meta.height) * H)), h = H;
const { data } = await sharp(buf).resize(w, h, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const m = await extractPhotoMask(buf, { subject, height: H });
const W = m.w, HH = m.h;
// 逐行前景亮度剖面（只统计掩膜内）
const rowProfiles = [];
for (let y = 0; y < HH; y++) {
  const row = [];
  for (let x = 0; x < W; x++) {
    const i = y * W + x;
    if (!m.mask[i]) { row.push(null); continue; }
    const r = data[i * 4], g = data[i * 4 + 1], b = data[i * 4 + 2];
    row.push(0.299 * r + 0.587 * g + 0.114 * b);
  }
  rowProfiles.push(row);
}
// 自相关找主周期：在所有连续前景段上算一维自相关，累加
const maxPitch = Math.round(W / 3);
const ac = new Float64Array(maxPitch + 1);
let segs = 0;
for (const row of rowProfiles) {
  let x = 0;
  while (x < W) {
    if (row[x] === null) { x++; continue; }
    let e = x;
    while (e < W && row[e] !== null) e++;
    const len = e - x;
    if (len >= 12) {
      segs++;
      const mean = row.slice(x, e).reduce((a, v) => a + v, 0) / len;
      const vals = row.slice(x, e).map((v) => v - mean);
      for (let k = 3; k <= Math.min(maxPitch, len - 3); k++) {
        let s = 0, n = 0;
        for (let t = 0; t + k < len; t++) { s += vals[t] * vals[t + k]; n++; }
        ac[k] += n ? s / n : 0;
      }
    }
    x = e;
  }
}
let bestK = 0, bestV = -Infinity;
for (let k = 3; k <= maxPitch; k++) if (ac[k] > bestV) { bestV = ac[k]; bestK = k; }
// 包围盒
let minX = W, maxX = -1, minY = HH, maxY = -1;
for (let y = 0; y < HH; y++) for (let x = 0; x < W; x++) if (m.mask[y * W + x]) {
  if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
}
const bw = maxX - minX + 1, bh = maxY - minY + 1;
console.log(JSON.stringify({
  ok: true, file, work: { w: W, h: HH }, maskPath: m.maskPath, degraded: m.degraded,
  studPitchPx: bestK, segments: segs,
  bboxPx: { w: bw, h: bh },
  bboxStuds: { w: +(bw / bestK).toFixed(2), h: +(bh / bestK).toFixed(2) },
  aspectStuds: +(bw / bh).toFixed(3),
}, null, 2));
