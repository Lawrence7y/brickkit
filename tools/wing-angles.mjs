// 从俯视图测四片翼的方位角：以机身中心为原点，找四个方向上的翼形色块，
// 输出每片翼的角位置与伸出长度。用来决定翼该朝哪个方向装。
// 用法：node tools/wing-angles.mjs <dir> <photos.json> <topPhotoId>
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask, colorClassImage, maskCentroid } from '../src/core/diff.js';

const [dir, photosFile, photoId] = process.argv.slice(2);
const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const p = set.photos.find((x) => x.id === photoId);
const file = path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
const m = await extractPhotoMask(fs.readFileSync(file), { subject: p.subject ?? null });
const classes = colorClassImage(m.rgba, m.w * m.h);
const c = maskCentroid(m.mask, m.w, m.h);

// 颜色类索引见 diff.js labColorClass：3=红 4=橙黄 5=绿 6=蓝
const NAMES = ['黑', '灰', '白', '红', '橙黄', '绿', '蓝', '紫', '粉'];
// 对每个前景像素计算极角（俯视：图像 y 向下 = -z，图像 x 向右 = +x）
const buckets = new Map();  // 每 15° 一档
for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) {
  const i = y * m.w + x;
  if (!m.mask[i]) continue;
  const dx = x - c.x, dy = y - c.y;
  const r = Math.hypot(dx, dy);
  const deg = ((Math.atan2(-dy, dx) * 180 / Math.PI) + 360) % 360;   // 逆时针为正，0°=+x
  const k = Math.round(deg / 15) * 15 % 360;
  const b = buckets.get(k) || { r: 0, n: 0, cls: new Map() };
  if (r > b.r) b.r = r;
  b.n++;
  const cl = classes[i];
  b.cls.set(cl, (b.cls.get(cl) || 0) + 1);
  buckets.set(k, b);
}
const rows = [...buckets].sort((a, b) => a[0] - b[0]).map(([deg, b]) => {
  const top = [...b.cls].sort((x, y) => y[1] - x[1])[0];
  return { deg, reach: Math.round(b.r), px: b.n, mainColor: NAMES[top[0]] };
});
// 只保留"伸出最远"的方位：翼尖所在的角
const maxReach = Math.max(...rows.map((r) => r.reach));
console.log(JSON.stringify({
  photo: photoId, az: p.azimuth, el: p.elevation, maskPath: m.maskPath, degraded: m.degraded,
  centerPx: { x: Math.round(c.x), y: Math.round(c.y) },
  maxReach,
  // 伸出超过 85% 最大半径的方位 = 翼尖方向
  wingDirections: rows.filter((r) => r.reach > maxReach * 0.85),
}, null, 2));
