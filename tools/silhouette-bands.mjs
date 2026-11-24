// 归一化轮廓逐带对比：把实拍掩膜与渲染掩膜各自按**自身包围盒**归一化，
// 再按高度带比较"相对最大宽度的宽度占比"，输出可直接指导改哪一层的数字。
// 与 diff 的 structureSim 互补：那个是色块结构，这个是几何轮廓。
// 用法：node tools/silhouette-bands.mjs <model.brick.json> --photos <photos.json> --dir <照片目录>
//        [--only id1,id2] [--bands 20] [--out out/silhouette-bands.json]
import fs from 'node:fs';
import path from 'node:path';
import { createRenderSession, extractPhotoMask, extractRenderMask, maskBBox } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : (args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : true); };
const modelFile = args.find((a) => a.endsWith('.brick.json'));
const photosFile = String(flag('photos', ''));
const dir = String(flag('dir', ''));
const bands = Number(flag('bands', 20));
const only = flag('only', null) ? String(flag('only', null)).split(',') : null;
const outFile = flag('out', null);
if (!modelFile || !photosFile || !dir) {
  console.error('用法：node tools/silhouette-bands.mjs <model.brick.json> --photos <photos.json> --dir <照片目录> [--bands 20] [--only a,b] [--out x.json]');
  process.exit(2);
}
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const catalog = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const model = read(modelFile);
const set = read(photosFile);

/** 按自身包围盒归一的逐带宽度（0..1），band 0 = 顶部 */
function profile(mask, w, h, N) {
  const b = maskBBox(mask, w, h);
  if (!b) return null;
  const out = [];
  for (let k = 0; k < N; k++) {
    const y0 = Math.round(b.minY + (b.maxY - b.minY + 1) * k / N);
    const y1 = Math.round(b.minY + (b.maxY - b.minY + 1) * (k + 1) / N);
    let mw = 0;
    for (let y = y0; y < y1; y++) {
      let l = -1, r = -1;
      for (let x = b.minX; x <= b.maxX; x++) if (mask[y * w + x]) { if (l < 0) l = x; r = x; }
      if (l >= 0 && r - l + 1 > mw) mw = r - l + 1;
    }
    out.push(mw / (b.maxX - b.minX + 1));
  }
  return out;
}

const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');
const baked = buildModelGeometries(model, catalog);
const session = await createRenderSession(model, baked.parts ? baked : null);
const report = [];
try {
  for (const p of set.photos || []) {
    if (only && !only.includes(p.id)) continue;
    if (p.kind !== 'exterior') continue;
    if (p.state && p.state !== 'closed') continue;
    const f = path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
    if (!fs.existsSync(f)) continue;
    const A = await extractPhotoMask(fs.readFileSync(f), { subject: p.subject ?? null, foregroundMask: p.foregroundMask ?? null, dir });
    const buf = await session.shot({ az: p.azimuth ?? 0, el: p.elevation ?? 0, w: 512, h: 512, ortho: true });
    const B = await extractRenderMask(buf);
    const pa = profile(A.mask, A.w, A.h, bands), pb = profile(B.mask, B.w, B.h, bands);
    if (!pa || !pb) continue;
    const diffs = pa.map((v, k) => +(pb[k] - v).toFixed(3));
    const worst = diffs.map((d, k) => ({ band: k, fromTop: `${Math.round(k * 100 / bands)}-${Math.round((k + 1) * 100 / bands)}%`, photo: +pa[k].toFixed(2), render: +pb[k].toFixed(2), d }))
      .sort((a, b) => Math.abs(b.d) - Math.abs(a.d)).slice(0, 4);
    report.push({ id: p.id, az: p.azimuth, el: p.elevation, maskPath: A.maskPath, degraded: A.degraded, worst,
      photoProfile: pa.map((v) => +v.toFixed(2)), renderProfile: pb.map((v) => +v.toFixed(2)) });
  }
} finally {
  await session.close();
}
for (const r of report) {
  console.log(`\n${r.id}  az=${r.az} el=${r.el}  [${r.maskPath}${r.degraded ? ' / degraded' : ''}]`);
  console.log('  实拍  ', r.photoProfile.join(' '));
  console.log('  渲染  ', r.renderProfile.join(' '));
  console.log('  差异最大：', r.worst.map((w) => `${w.fromTop} 实拍${w.photo}→渲染${w.render}(${w.d > 0 ? '+' : ''}${w.d})`).join('；'));
}
if (outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, JSON.stringify({ generatedAt: new Date().toISOString(), bands, report }, null, 2));
  console.error(`\n明细写入 ${outFile}`);
}
