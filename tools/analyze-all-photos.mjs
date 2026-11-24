import fs from 'node:fs';
import path from 'node:path';
import { createRenderSession, extractPhotoMask, extractRenderMask, colorClassImage, maskCentroid, maskBBox, shiftedIoU, scaledShiftedIoU, maskAspect, aspectSim, rgbHistogram, cosineSim, gridStructureSim, jointScore } from '../src/core/diff.js';
import { mergeCatalogParts } from '../src/core/core.js';

const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const cat = { parts: mergeCatalogParts(read('catalog/parts-ldraw.json').parts, read('catalog/parts.json').parts), colors: read('catalog/colors.json').colors };
const model = read('examples/mecha.brick.json');
const photos = read('examples/mecha.reference.photos.json');
const dir = 'D:/bingdown';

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
  return { score: jointScore({ silhouetteIoU: iou, silhouetteIoURaw: raw, bboxAspectSim: asp, colorSim: col, structureSim: st }), iou, raw, asp, col, st };
}

for (const p of photos.photos) {
  if (p.kind !== 'exterior') continue;
  const f = path.join(dir, p.file);
  const A = await extractPhotoMask(fs.readFileSync(f), { subject: p.subject ?? null });
  // evaluate at labeled pose:
  const curBuf = await session.shot({ az: p.azimuth, el: p.elevation, w: 320, h: 320, ortho: true });
  const cur = await score(A, curBuf);
  
  // Sweep az in range [az - 40 .. az + 40] and el in range [el - 15 .. el + 15]
  let best = { score: 0 };
  let bestAz = p.azimuth, bestEl = p.elevation;
  for (let daz = -40; daz <= 40; daz += 5) {
    const az = (p.azimuth + daz + 360) % 360;
    for (let del of [-10, -5, 0, 5, 10]) {
      const el = Math.max(-85, Math.min(88, p.elevation + del));
      const buf = await session.shot({ az, el, w: 320, h: 320, ortho: true });
      const res = await score(A, buf);
      if (res.score > best.score) {
        best = res;
        bestAz = az;
        bestEl = el;
      }
    }
  }
  console.log(`${p.id} (labeled az=${p.azimuth}, el=${p.elevation}):`);
  console.log(`  Current: score=${cur.score.toFixed(3)} (iou=${cur.iou.toFixed(3)}, raw=${cur.raw.toFixed(3)}, asp=${cur.asp.toFixed(3)}, col=${cur.col.toFixed(3)}, st=${cur.st.toFixed(3)})`);
  console.log(`  Optimal: az=${bestAz}, el=${bestEl} -> score=${best.score.toFixed(3)} (iou=${best.iou.toFixed(3)}, raw=${best.raw.toFixed(3)}, asp=${best.asp.toFixed(3)}, col=${best.col.toFixed(3)}, st=${best.st.toFixed(3)})`);
}

await session.close();
