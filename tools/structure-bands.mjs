// 结构分层诊断：把实拍掩膜与渲染掩膜的包围盒都按高度切成 N 带，逐带比较
// 「前景占比 + 粗色类构成」，输出哪一层差异最大以及差异是什么。
// diff 只给一个 structureSim 总分，无法告诉你该改哪一层；这个工具补的就是那一步，
// 是"按照片迭代模型"的直接输入（不是验收结论）。
// 用法：node tools/structure-bands.mjs <model.brick.json> --photos <photos.json> --dir <照片目录>
//        [--bands 10] [--az-offset 0] [--only id1,id2] [--out out/structure-bands.json]
import fs from 'node:fs';
import path from 'node:path';
import { createRenderSession, extractPhotoMask, extractRenderMask, maskBBox, colorClassImage, colorClass } from '../src/core/diff.js';

const CLASSES = ['黑', '灰', '白', '红', '橙黄', '绿', '蓝', '紫', '粉'];

/** 逐带统计：返回 [{ y0, y1, fgRatio, dist: [9 类占比] }] */
function bandStats(mask, w, h, rgb, bands) {
  const box = maskBBox(mask, w, h);
  if (!box) return [];
  const classes = colorClassImage(rgb, w * h);
  const out = [];
  for (let k = 0; k < bands; k++) {
    const y0 = Math.round(box.minY + (box.maxY - box.minY + 1) * k / bands);
    const y1 = Math.round(box.minY + (box.maxY - box.minY + 1) * (k + 1) / bands);
    const dist = new Array(CLASSES.length).fill(0);
    let fg = 0, total = 0;
    for (let y = y0; y < y1; y++) for (let x = box.minX; x <= box.maxX; x++) {
      total++;
      const i = y * w + x;
      if (!mask[i]) continue;
      fg++; dist[classes[i]]++;
    }
    const norm = dist.map((v) => (fg ? v / fg : 0));
    out.push({ y0, y1, fgRatio: total ? fg / total : 0, dist: norm.map((v) => Math.round(v * 100) / 100) });
  }
  return out;
}

/** 两带分布的总变差距离（0 = 完全一致，1 = 没有共同色类） */
function tvd(a, b) {
  let s = 0;
  for (let i = 0; i < Math.max(a.length, b.length); i++) s += Math.abs((a[i] || 0) - (b[i] || 0));
  return s / 2;
}

const args = process.argv.slice(2);
const flag = (name, def) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const modelFile = args.find((a) => a.endsWith('.brick.json'));
const photosFile = String(flag('photos', ''));
const dir = String(flag('dir', ''));
const bands = Number(flag('bands', 10));
const azOffset = Number(flag('az-offset', 0));
const only = flag('only', null) ? String(flag('only', null)).split(',') : null;
const outFile = flag('out', null);
if (!modelFile || !photosFile || !dir) {
  console.error('用法：node tools/structure-bands.mjs <model.brick.json> --photos <photos.json> --dir <照片目录> [--bands 10] [--az-offset N] [--only a,b] [--out x.json]');
  process.exit(2);
}
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const { mergeCatalogParts } = await import('../src/core/core.js');
const catalog = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const model = read(modelFile);
const set = read(photosFile);
const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');
const baked = buildModelGeometries(model, catalog);
const session = await createRenderSession(model, baked.parts ? baked : null);
const report = [];
try {
  for (const p of set.photos || []) {
    if (only && !only.includes(p.id)) continue;
    if (p.kind !== 'exterior' && p.kind !== 'detail') continue;
    if (p.state && p.state !== 'closed') continue;
    const file = path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
    if (!fs.existsSync(file)) { report.push({ id: p.id, error: `找不到 ${p.file}` }); continue; }
    const A = await extractPhotoMask(fs.readFileSync(file), { subject: p.subject ?? null, foregroundMask: p.foregroundMask ?? null, dir });
    const az = ((p.azimuth ?? 0) + azOffset + 360) % 360;
    const buf = await session.shot({ az, el: p.elevation ?? 0, w: 512, h: 512, ortho: true });
    const B = await extractRenderMask(buf);
    const ba = bandStats(A.mask, A.w, A.h, A.rgba, bands);
    const bb = bandStats(B.mask, B.w, B.h, B.rgba, bands);
    const rows = ba.map((a, k) => {
      const b = bb[k] || { fgRatio: 0, dist: [] };
      const distDiff = tvd(a.dist, b.dist);
      const fgDiff = Math.abs(a.fgRatio - b.fgRatio);
      // 面积权重：这一带在整幅画面里占多少。没有它，"最差的带"经常是画面里只有几十像素的
      // 边缘条——改那里对总分几乎没影响（实测补足底部黄板：该带色差 0.88 → 总分仅 ±0.003）。
      // areaShare = 该带占两张掩膜包围盒面积的比例（取两者较大者，避免漏掉只在一边出现的带）。
      // 用**整幅画面**做分母，而不是掩膜包围盒：包围盒只占画面的一部分，
      // 拿它归一化会把'画面里很小的底部条'算成 20% 面积。
      const bandH = Math.max(1, Math.round(a.y1 - a.y0));
      const areaShare = bandH / Math.max(1, A.h);
      return {
        band: k, fromTop: `${Math.round(k * 100 / bands)}-${Math.round((k + 1) * 100 / bands)}%`,
        photo: a.dist, render: b.dist, photoFg: +a.fgRatio.toFixed(2), renderFg: +b.fgRatio.toFixed(2),
        colorDiff: +distDiff.toFixed(3), fgDiff: +fgDiff.toFixed(3),
        areaShare: +areaShare.toFixed(3),
        // weight = 色差 × 面积占比：这才是"修这一带能把总分拉多少"的量级参考
        weight: +((distDiff + fgDiff * 0.5) * areaShare).toFixed(3),
        rawDiff: +(distDiff + fgDiff * 0.5).toFixed(3),
        // 逐类差异，只列差值 > 0.15 的，便于直接看出"这一层该换成什么色"
        delta: CLASSES.map((name, i) => ({ name, d: +((b.dist[i] || 0) - a.dist[i]).toFixed(2) })).filter((x) => Math.abs(x.d) > 0.15),
      };
    });
    const worst = [...rows].sort((x, y) => y.weight - x.weight).slice(0, 3);
    report.push({ id: p.id, az, el: p.elevation ?? 0, maskPath: A.maskPath, degraded: A.degraded, worst, bands: rows });
  }
} finally {
  await session.close();
}
const summary = report.filter((r) => !r.error).map((r) => ({
  id: r.id, az: r.az, el: r.el, degraded: r.degraded,
  worstBands: r.worst.map((w) => `${w.fromTop}(${w.weight})`).join(' '),
  hints: r.worst.flatMap((w) => w.delta.map((d) => `${w.fromTop}:${d.d>0?'多':'少'}${d.name}${Math.abs(d.d)}`)).slice(0, 8).join('; '),
}));
console.log(JSON.stringify({ ok: true, bands, photos: summary }, null, 2));
if (outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify({ generatedAt: new Date().toISOString(), bands, report }, null, 2));
  console.error(`明细已写入 ${outFile}`);
}
