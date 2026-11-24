/**
 * 平视轮廓的**独立复核**（评价端）：用与自动掩膜不同的判据估计实体包围盒。
 *
 * 自动掩膜走的是「背景色洪泛 + 主体框」，会把阴影（低饱和灰）和背景杂物一起吞进来；
 * 这里改用「实体像素 = 明显彩色（高饱和）或明显偏暗」的判据，逐列/逐行统计后取分位数外沿，
 * 得到一份**独立于自动掩膜**的实体包围盒与左右/上下边界证据。
 *
 * 只在评价端使用，不进入生产选件路径。
 *
 * 用法：
 *   node tools/photo-fidelity/refine-silhouette.mjs --photos <photos.json> --dir <照片目录> \
 *     [--photo front_0] [--out out.json] [--pretty]
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { extractPhotoMask } from '../../src/core/diff.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);

const photosFile = argOf('photos');
const photoDir = argOf('dir');
const only = argOf('photo');
if (!photosFile || !photoDir) {
  console.error('用法：node tools/photo-fidelity/refine-silhouette.mjs --photos <photos.json> --dir <照片目录> [--photo id]');
  process.exit(2);
}
const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const photos = (set.photos || []).filter((p) => !only || p.id === only);

/**
 * 实体像素判据：
 *  - 彩色件：max-min 通道差 ≥ 30（红/黄/蓝/绿都能过）
 *  - 深色件：亮度 V ≤ 90 且饱和度低（黑/深灰）
 * 纸面（V≈200+、chroma≈0）与浅灰阴影（V 150–200、chroma 小）都被排除。
 */
function isSolid(r, g, b) {
  const maxc = Math.max(r, g, b), minc = Math.min(r, g, b);
  const chroma = maxc - minc;
  const v = maxc;
  if (chroma >= 30) return true;                  // 明显彩色
  if (v <= 90) return true;                       // 深色
  return false;
}

const out = [];
for (const p of photos) {
  const file = p.file && !path.isAbsolute(p.file) ? path.join(photoDir, p.file) : p.file;
  if (!file || !fs.existsSync(file)) { out.push({ id: p.id, error: 'missing-file' }); continue; }
  const buf = fs.readFileSync(file);
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  // 只在主体框内统计（避免背景键盘/桌面）
  const sub = Array.isArray(p.subject) ? p.subject : [0, 0, 1, 1];
  const rx = Math.round(sub[0] * W), ry = Math.round(sub[1] * H);
  const rw = Math.round(sub[2] * W), rh = Math.round(sub[3] * H);

  const colCount = new Uint32Array(W);
  const rowCount = new Uint32Array(H);
  for (let y = ry; y < Math.min(H, ry + rh); y++) {
    for (let x = rx; x < Math.min(W, rx + rw); x++) {
      const i = (y * W + x) * 4;
      if (isSolid(data[i], data[i + 1], data[i + 2])) { colCount[x]++; rowCount[y]++; }
    }
  }
  // 分位数外沿：取累计达到「峰值 8%」的最外位置，抗孤立噪点
  const edge = (counts, from, to) => {
    let peak = 0;
    for (let i = from; i < to; i++) peak = Math.max(peak, counts[i]);
    const th = Math.max(3, peak * 0.08);
    let lo = null, hi = null;
    for (let i = from; i < to; i++) if (counts[i] >= th) { lo = i; break; }
    for (let i = to - 1; i >= from; i--) if (counts[i] >= th) { hi = i; break; }
    return { lo, hi, peak };
  };
  const xe = edge(colCount, rx, Math.min(W, rx + rw));
  const ye = edge(rowCount, ry, Math.min(H, ry + rh));

  // 自动掩膜（同口径：subject）
  const m = await extractPhotoMask(buf, { subject: p.subject ?? null, height: 512 });
  let mM = { minX: m.w, maxX: -1, minY: m.h, maxY: -1 };
  for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) {
    if (!m.mask[y * m.w + x]) continue;
    if (x < mM.minX) mM.minX = x; if (x > mM.maxX) mM.maxX = x;
    if (y < mM.minY) mM.minY = y; if (y > mM.maxY) mM.maxY = y;
  }
  const sx = W / m.w, sy = H / m.h;
  const maskBox = {
    x0: +(mM.minX * sx).toFixed(1), x1: +((mM.maxX + 1) * sx).toFixed(1),
    y0: +(mM.minY * sy).toFixed(1), y1: +((mM.maxY + 1) * sy).toFixed(1),
  };
  maskBox.w = +(maskBox.x1 - maskBox.x0).toFixed(1);
  maskBox.h = +(maskBox.y1 - maskBox.y0).toFixed(1);

  const solidBox = xe.lo == null || ye.lo == null ? null : {
    x0: xe.lo, x1: xe.hi + 1, y0: ye.lo, y1: ye.hi + 1,
    w: xe.hi + 1 - xe.lo, h: ye.hi + 1 - ye.lo,
  };
  out.push({
    id: p.id,
    elevation: p.elevation ?? 0,
    azimuth: p.azimuth ?? 0,
    degraded: !!m.degraded,
    maskPath: m.maskPath,
    autoMaskBox: maskBox,
    solidBox,
    deltaPx: solidBox ? {
      top: +(maskBox.y0 - solidBox.y0).toFixed(1),
      bottom: +(solidBox.y1 - maskBox.y1).toFixed(1),
      left: +(maskBox.x0 - solidBox.x0).toFixed(1),
      right: +(solidBox.x1 - maskBox.x1).toFixed(1),
    } : null,
    aspect: {
      autoMask: +(maskBox.w / maskBox.h).toFixed(3),
      solid: solidBox ? +(solidBox.w / solidBox.h).toFixed(3) : null,
    },
    peakCounts: { col: xe.peak, row: ye.peak },
  });
}

const target = argOf('out');
if (target) {
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(path.resolve(target), JSON.stringify(out, null, 2));
}
console.log(has('pretty') ? JSON.stringify(out, null, 2) : JSON.stringify(out));
