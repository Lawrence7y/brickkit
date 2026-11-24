// 分离测量：逐行看实拍正视的宽度，找出"比主体宽"的那些行 —— 那才是翼。
// 用法：node tools/wing-profile.mjs <dir> <photos.json> <photoId>
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask } from '../src/core/diff.js';

const [dir, photosFile, photoId] = process.argv.slice(2);
if (!photoId) { console.error('用法：node tools/wing-profile.mjs <dir> <photos.json> <photoId>'); process.exit(2); }
const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const p = set.photos.find((x) => x.id === photoId);
const f = path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
const m = await extractPhotoMask(fs.readFileSync(f), { subject: p.subject ?? null });

const rows = [];
let top = Infinity, bot = -Infinity;
for (let y = 0; y < m.h; y++) {
  let l = Infinity, r = -1;
  for (let x = 0; x < m.w; x++) if (m.mask[y * m.w + x]) { if (x < l) l = x; if (x > r) r = x; }
  if (l <= r) { rows.push({ y, l, r, w: r - l + 1 }); top = Math.min(top, y); bot = Math.max(bot, y); }
}
const ws = rows.map((o) => o.w).sort((a, b) => a - b);
const median = ws[Math.floor(ws.length / 2)];
const maxW = ws[ws.length - 1];
// 翼 = 比中位宽度大 5% 以上的行
const wingRows = rows.filter((o) => o.w > median * 1.05);
const H = bot - top + 1;
console.log(JSON.stringify({
  photo: photoId, az: p.azimuth, el: p.elevation,
  maskPath: m.maskPath, degraded: m.degraded,
  heightPx: H, medianWidth: median, maxWidth: maxW,
  wingRows: wingRows.length,
  wingBand: wingRows.length ? {
    fromTopPct: +((Math.min(...wingRows.map((o) => o.y)) - top) / H * 100).toFixed(1),
    toTopPct: +((Math.max(...wingRows.map((o) => o.y)) - top) / H * 100).toFixed(1),
    spanPctOfHeight: +(((Math.max(...wingRows.map((o) => o.y)) - Math.min(...wingRows.map((o) => o.y)) + 1) / H * 100)).toFixed(1),
  } : null,
  // 每 5% 高度带：宽度 / 中位宽
  profile: Array.from({ length: 20 }, (_, k) => {
    const y0 = Math.round(top + H * k / 20), y1 = Math.round(top + H * (k + 1) / 20);
    let mx = 0;
    for (const o of rows) if (o.y >= y0 && o.y < y1) mx = Math.max(mx, o.w);
    return +(mx / median).toFixed(2);
  }),
}, null, 2));
