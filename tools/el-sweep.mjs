// 俯仰角扫描：给定照片，在若干 (az 偏移, el) 组合下渲染并与照片打分，用来核对清单里标注的 elevation。
// 复用照片掩膜（只解码一次），比 calibrate 快得多。
// 用法：node tools/el-sweep.mjs <model.brick.json> --photos <photos.json> --dir <照片目录> --ids a,b [--els 0,10,20,30,40]
import fs from 'node:fs';
import path from 'node:path';
import { createRenderSession, extractPhotoMask, extractRenderMask, colorClassImage, maskCentroid, maskBBox, shiftedIoU, scaledShiftedIoU, maskAspect, aspectSim, rgbHistogram, cosineSim, gridStructureSim, jointScore } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const args = process.argv.slice(2);
const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
const modelFile = args.find((a) => a.endsWith('.brick.json'));
const photosFile = flag('photos', '');
const dir = flag('dir', '');
const ids = String(flag('ids', '')).split(',').filter(Boolean);
const els = String(flag('els', '0,10,15,20,25,30,35,40,45')).split(',').map(Number);
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const model = read(modelFile), set = read(photosFile);
const { buildModelGeometries } = await import('../src/ldraw/loader.mjs');
const baked = buildModelGeometries(model, cat);
const session = await createRenderSession(model, baked.parts ? baked : null);

function pad(m, w, h, W, H) { if (w === W && h === H) return m; const o = new Uint8Array(W * H); for (let y = 0; y < h; y++) o.set(m.subarray(y * w, y * w + w), y * W); return o; }
async function score(A, rbuf) {
  const B = await extractRenderMask(rbuf);
  const W = Math.max(A.w, B.w), H = Math.max(A.h, B.h);
  const ma = pad(A.mask, A.w, A.h, W, H), mb = pad(B.mask, B.w, B.h, W, H);
  const ca = maskCentroid(ma, W, H), cb = maskCentroid(mb, W, H);
  let areaA = 0, areaB = 0; for (let i = 0; i < ma.length; i++) { areaA += ma[i]; areaB += mb[i]; }
  const scale = Math.min(4, Math.max(0.25, Math.sqrt(areaA / Math.max(1, areaB))));
  const raw = shiftedIoU(ma, mb, W, H, Math.round(ca.x - cb.x), Math.round(ca.y - cb.y));
  const iou = scaledShiftedIoU(ma, mb, W, H, ca, cb, scale);
  const asp = aspectSim(maskAspect(A.mask, A.w, A.h), maskAspect(B.mask, B.w, B.h));
  const col = cosineSim(rgbHistogram(A.rgba, A.w, A.h, A.mask), rgbHistogram(B.rgba, B.w, B.h, B.mask));
  if (!A.classes) A.classes = colorClassImage(A.rgba, A.w * A.h);
  const cb2 = colorClassImage(B.rgba, B.w * B.h);
  const st = gridStructureSim({ mask: A.mask, classes: A.classes, w: A.w, h: A.h }, { mask: B.mask, classes: cb2, w: B.w, h: B.h });
  return jointScore({ silhouetteIoU: iou, silhouetteIoURaw: raw, bboxAspectSim: asp, colorSim: col, structureSim: st });
}
for (const id of ids) {
  const p = set.photos.find((x) => x.id === id);
  if (!p) continue;
  const f = path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
  const A = await extractPhotoMask(fs.readFileSync(f), { subject: p.subject ?? null });
  const rows = [];
  for (const el of els) {
    let best = 0, bestAz = 0;
    for (const d of [-20, -10, 0, 10, 20]) {
      const sc = await score(A, await session.shot({ az: (p.azimuth + d + 360) % 360, el, w: 320, h: 320, ortho: true }));
      if (sc > best) { best = sc; bestAz = (p.azimuth + d + 360) % 360; }
    }
    rows.push({ el, az: bestAz, score: +best.toFixed(3) });
  }
  rows.sort((a, b) => b.score - a.score);
  console.log(`${id}  标注 el=${p.elevation} az=${p.azimuth}  →  最佳 ${JSON.stringify(rows.slice(0, 3))}`);
}
await session.close();
