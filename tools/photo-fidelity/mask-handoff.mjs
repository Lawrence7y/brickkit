#!/usr/bin/env node
/**
 * 掩膜交接探针（第七轮）：在「评分函数实际收到二值掩膜」的位置记录指纹。
 *
 * 为什么需要它：第六轮用 `extractPhotoMask(buf,{subject,height,elevation})` 比较新旧掩膜得到
 * 「逐像素相同」，但**实际评分路径走的是 `--white-rescue`**，白底救援是否被接受会改变最终掩膜。
 * 探针必须按评分入口的完整参数复现，否则会得出「掩膜没变」的错误结论。
 *
 * 用法：
 *   node tools/photo-fidelity/mask-handoff.mjs --photos <photos.json> --dir <照片目录> \
 *     --photo top_88 [--white-rescue] [--legacy] [--symmetric-rescue] \
 *     [--elevation N] [--height 512] [--mask-png out.png] [--out out.json] [--pretty]
 *
 * 输出：工作尺寸、掩膜内容哈希、前景像素数、连通分量、maskPath、degraded、rescueStats
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import sharp from 'sharp';
import { extractPhotoMask } from '../../src/core/diff.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);

const photosFile = argOf('photos');
const photoDir = argOf('dir');
const photoId = argOf('photo');
if (!photosFile || !photoDir || !photoId) {
  console.error('用法：node tools/photo-fidelity/mask-handoff.mjs --photos <json> --dir <dir> --photo top_88 [--white-rescue] [--legacy]');
  process.exit(2);
}
const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const p = set.photos.find((q) => q.id === photoId);
if (!p) { console.error('找不到照片 ' + photoId); process.exit(2); }

const legacy = has('legacy');
if (legacy) process.env.BRICKKIT_LEGACY_MASK = '1';
const whiteRescue = has('white-rescue');
const symmetricRescue = has('symmetric-rescue') || whiteRescue;
const height = Number(argOf('height', 512));
const elevation = argOf('elevation') != null ? Number(argOf('elevation')) : (p.elevation ?? null);

const buf = fs.readFileSync(path.join(photoDir, p.file));
const m = await extractPhotoMask(buf, {
  subject: p.subject ?? null,
  foregroundMask: p.foregroundMask ?? null,
  dir: photoDir,
  height,
  whiteRescue,
  symmetricRescue,
  elevation,
});

// 掩膜内容哈希（只看二值内容，不含元数据）
const h = crypto.createHash('sha1');
h.update(Buffer.from(m.mask));
const maskSha1 = h.digest('hex');

let fg = 0;
for (let i = 0; i < m.mask.length; i++) if (m.mask[i]) fg++;
// 连通分量（4 邻域）——与报告里的 maskComponents 同口径
const comps = [];
{
  const W = m.w, H = m.h;
  const seen = new Uint8Array(W * H);
  const st = new Int32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i0 = y * W + x;
      if (!m.mask[i0] || seen[i0]) continue;
      let a = 0, b = 0;
      st[b++] = i0; seen[i0] = 1;
      while (a < b) {
        const cur = st[a++], cx = cur % W, cy = (cur / W) | 0;
        if (cx > 0 && m.mask[cur - 1] && !seen[cur - 1]) { seen[cur - 1] = 1; st[b++] = cur - 1; }
        if (cx < W - 1 && m.mask[cur + 1] && !seen[cur + 1]) { seen[cur + 1] = 1; st[b++] = cur + 1; }
        if (cy > 0 && m.mask[cur - W] && !seen[cur - W]) { seen[cur - W] = 1; st[b++] = cur - W; }
        if (cy < H - 1 && m.mask[cur + W] && !seen[cur + W]) { seen[cur + W] = 1; st[b++] = cur + W; }
      }
      comps.push(b);
    }
  }
}
comps.sort((x, y) => y - x);
const minSize = Math.max(8, Math.round(m.w * m.h * 0.0005));
const sum = comps.reduce((s, v) => s + v, 0) || 1;
const majorSum = comps.filter((c) => c >= sum * 0.05).reduce((s, v) => s + v, 0);

const report = {
  photoId,
  file: p.file,
  options: {
    whiteRescue, symmetricRescue, elevation, height,
    legacyEnv: legacy,
    foregroundMask: p.foregroundMask ?? null,
    subject: p.subject ?? null,
  },
  workSize: [m.w, m.h],
  maskSha1,
  fgCount: fg,
  fgRatio: +(fg / (m.w * m.h)).toFixed(4),
  components: {
    count: comps.length,
    main: +(comps[0] / sum).toFixed(6),
    major: +(majorSum / sum).toFixed(6),
    sizes: comps.slice(0, 8),
    minSize,
  },
  maskPath: m.maskPath,
  degraded: !!m.degraded,
  maskConfidence: m.maskConfidence,
  bgRatio: m.bgRatio,
  tol: m.tol ?? null,
  rescueStats: m.rescueStats ?? null,
  subjectRect: m.subject ?? null,
};

if (argOf('mask-png')) {
  const outPng = argOf('mask-png');
  fs.mkdirSync(path.dirname(path.resolve(outPng)), { recursive: true });
  const raw = Buffer.alloc(m.w * m.h * 3);
  for (let i = 0; i < m.w * m.h; i++) {
    const v = m.mask[i] ? 255 : 0;
    raw[i * 3] = v; raw[i * 3 + 1] = v; raw[i * 3 + 2] = v;
  }
  fs.writeFileSync(outPng, await sharp(raw, { raw: { width: m.w, height: m.h, channels: 3 } }).png().toBuffer());
  report.maskPng = outPng.replace(/\\/g, '/');
}

if (legacy) delete process.env.BRICKKIT_LEGACY_MASK;
const target = argOf('out');
if (target) {
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(path.resolve(target), JSON.stringify(report, null, 2));
}
console.log(has('pretty') ? JSON.stringify(report, null, 2) : JSON.stringify(report));
