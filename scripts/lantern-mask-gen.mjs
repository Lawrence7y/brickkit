// 为两张躺姿侧视照片生成外部前景掩膜（photos[].foregroundMask）。
//
// 为什么需要：这两张是模型几乎顶满画幅的构图，flood-fill 与 subject 主体框都没有可用的背景基准
// （框紧→前景 4~5% 且分裂；框松→前景 20~30% 把暖色桌面并进来）。这里用「色相判据」外部分割：
//   桌面/餐垫是暖米色 → b 明显低于 r（B ≈ R-40）；
//   模型件（亮粉/淡紫/深蓝/沙绿/品红/红）→ 粉紫蓝族 b ≥ r-30 且 b > g，或高饱和红/品红，或绿族。
// 该判据在实拍上把笼状轮廓完整切出（见 lantern-mask-gen 的 ASCII 自检），再取最大连通块 + 填洞成硬二值。
//
// reviewed 必须人工核对后置 true —— 本脚本只负责生成，不代替审查。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';

const ROOT = 'D:/Project/brickkit';
const DIR = path.join(ROOT, 'work/lantern-bench/photos');
const OUTDIR = path.join(ROOT, 'work/lantern-bench/masks');
const TARGETS = [
  { id: 'lantern_a090_e00', file: '1792845158626.jpg', out: 'a090_e00.png' },
  { id: 'lantern_a090_e05', file: '1792845158528.jpg', out: 'a090_e05.png' },
];

function isModel(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), sat = mx ? (mx - mn) / mx : 0;
  if (b >= r - 30 && b > g + 4 && sat > 0.10) return true;   // 粉 / 淡紫 / 深蓝
  if (r > g + 55 && b >= g - 5 && sat > 0.35) return true;   // 红 / 品红
  if (g > r + 5 && g > b + 8 && sat > 0.15) return true;     // 绿
  return false;
}

for (const t of TARGETS) {
  const buf = fs.readFileSync(path.join(DIR, t.file));
  const photoSha = crypto.createHash('sha256').update(buf).digest('hex');
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const w = info.width, h = info.height, ch = info.channels;
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) mask[i] = isModel(data[i * ch], data[i * ch + 1], data[i * ch + 2]) ? 1 : 0;

  // 3×3 开运算去噪 + 3×3 闭运算并缝
  const er = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    if (!mask[i]) continue;
    let ok = true;
    for (let dy = -1; dy <= 1 && ok; dy++) for (let dx = -1; dx <= 1; dx++) if (!mask[i + dy * w + dx]) { ok = false; break; }
    er[i] = ok ? 1 : 0;
  }
  const di = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    if (!er[i]) continue;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) di[i + dy * w + dx] = 1;
  }

  // 最大连通块（8 邻域）
  const seen = new Uint8Array(w * h);
  let bestComp = null;
  for (let i = 0; i < w * h; i++) {
    if (!di[i] || seen[i]) continue;
    const stack = [i]; seen[i] = 1; const comp = [];
    let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1;
    while (stack.length) {
      const p = stack.pop(); comp.push(p);
      const x = p % w, y = (p / w) | 0;
      if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const q = ny * w + nx;
        if (!di[q] || seen[q]) continue;
        seen[q] = 1; stack.push(q);
      }
    }
    if (!bestComp || comp.length > bestComp.comp.length) bestComp = { comp, minX, maxX, minY, maxY };
  }
  const final = new Uint8Array(w * h);
  if (bestComp) for (const p of bestComp.comp) final[p] = 1;

  // 填洞：从边界泛洪标外部，未被标到的 0 即内部空洞（笼状结构里的透视孔要保留，所以只填「被模型包围」的小洞）
  const outside = new Uint8Array(w * h);
  const q = [];
  for (let x = 0; x < w; x++) for (const y of [0, h - 1]) { const i = y * w + x; if (!final[i] && !outside[i]) { outside[i] = 1; q.push(i); } }
  for (let y = 0; y < h; y++) for (const x of [0, w - 1]) { const i = y * w + x; if (!final[i] && !outside[i]) { outside[i] = 1; q.push(i); } }
  while (q.length) {
    const p = q.pop(), x = p % w, y = (p / w) | 0;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nx = x + dx, ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
      const n = ny * w + nx;
      if (final[n] || outside[n]) continue;
      outside[n] = 1; q.push(n);
    }
  }

  const rgba = Buffer.alloc(w * h * 4);
  let fg = 0;
  for (let i = 0; i < w * h; i++) {
    const v = final[i] ? 255 : 0;
    if (final[i]) fg++;
    rgba[i * 4] = v; rgba[i * 4 + 1] = v; rgba[i * 4 + 2] = v; rgba[i * 4 + 3] = 255;
  }
  fs.mkdirSync(OUTDIR, { recursive: true });
  const pngPath = path.join(OUTDIR, t.out);
  await sharp(rgba, { raw: { width: w, height: h, channels: 4 } }).png().toFile(pngPath);
  const maskSha = crypto.createHash('sha256').update(fs.readFileSync(pngPath)).digest('hex');
  console.log(JSON.stringify({
    id: t.id, file: t.file, mask: `masks/${t.out}`, size: `${w}x${h}`,
    fgRatio: +(fg / (w * h)).toFixed(4),
    bbox: bestComp ? [bestComp.minX, bestComp.minY, bestComp.maxX - bestComp.minX + 1, bestComp.maxY - bestComp.minY + 1] : null,
    maskSha256: maskSha, photoSha256: photoSha,
  }));
}
