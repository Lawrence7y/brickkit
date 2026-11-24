#!/usr/bin/env node
/**
 * 顶边切除的得失核算（第十一轮第 4 步的证据）：
 * 顶边修复从生产掩膜里删掉的像素，有多少落在**渲染模型**上、多少落在背景上？
 * 落在模型上的部分原本计入交集 → 删掉它会同时减少交并，IoU 可能反而下降。
 *
 * 口径：固定投影（基线 contextFit 相机 + 质心/面积比尺度），**不启用透视配准**，
 * 与 round11-boundary-audit 的 renderPhoto 完全一致。
 *
 * 用法：
 *   node tools/photo-fidelity/round11-topcut-overlap.mjs --dir "D:/bingdown/黄灰小飞船" \
 *     --photos-fixed out/photo-fidelity/round11/maskfix/photos.maskfix.json \
 *     --out out/photo-fidelity/round11/maskfix/topcut-overlap.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask, prepareRender, maskCentroid, padMask } from '../../src/core/diff.js';
import { createRenderSession, getModelGeometries } from '../../src/core/diff/render-session.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const photoDir = argOf('dir');
const outFile = argOf('out', 'out/photo-fidelity/round11/maskfix/topcut-overlap.json');
const fixedSet = JSON.parse(fs.readFileSync(argOf('photos-fixed', 'out/photo-fidelity/round11/maskfix/photos.maskfix.json'), 'utf8'));
const baseSet = JSON.parse(fs.readFileSync(argOf('photos-base', 'out/photo-fidelity/baseline-local/photos.verified.json'), 'utf8'));
const modelFile = argOf('model', 'out/photo-fidelity/round8/regen/model.brick.json');
if (!photoDir) { console.error('用法：node tools/photo-fidelity/round11-topcut-overlap.mjs --dir <照片目录>'); process.exit(2); }

const model = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
const cat = JSON.parse(fs.readFileSync('catalog/parts.json', 'utf8'));
const session = await createRenderSession(model, await getModelGeometries(model, cat));
const report = { generatedAt: new Date().toISOString(), schema: 'brickkit.round11.topcut-overlap.v1', model: modelFile, views: {} };

for (const id of ['front_0', 'back_180']) {
  const p = baseSet.photos.find((x) => x.id === id);
  const q = fixedSet.photos.find((x) => x.id === id);
  const buf = fs.readFileSync(path.join(photoDir, p.file));
  const A = await extractPhotoMask(buf, { subject: p.subject ?? null, dir: photoDir, elevation: p.elevation ?? null, whiteRescue: true, symmetricRescue: true });
  const B = await extractPhotoMask(buf, { foregroundMask: q.foregroundMask, dir: photoDir, elevation: p.elevation ?? null });
  const P = await prepareRender(await session.shot({ az: p.azimuth, el: p.elevation, w: 640, h: 640, ortho: true }));
  const W = Math.max(A.w, P.w), H = Math.max(A.h, P.h);
  const ca = maskCentroid(padMask(A.mask, A.w, A.h, W, H), W, H);
  const cb = maskCentroid(padMask(P.mask, P.w, P.h, W, H), W, H);
  let aA = 0, aB = 0;
  for (let i = 0; i < A.mask.length; i++) aA += A.mask[i];
  for (let i = 0; i < P.mask.length; i++) aB += P.mask[i];
  const scale = Math.sqrt(aA / Math.max(1, aB));
  const modelMask = new Uint8Array(A.w * A.h);
  for (let y = 0; y < A.h; y++) for (let x = 0; x < A.w; x++) {
    const qx = Math.round(cb.x + (x - ca.x) / scale), qy = Math.round(cb.y + (y - ca.y) / scale);
    if (qx >= 0 && qx < P.w && qy >= 0 && qy < P.h && P.mask[qy * P.w + qx]) modelMask[y * A.w + x] = 1;
  }
  let interA = 0, unionA = 0, interB = 0, unionB = 0, removed = 0, removedOnModel = 0, removedOnBg = 0;
  for (let i = 0; i < A.mask.length; i++) {
    const a = A.mask[i], b = B.mask[i], mo = modelMask[i];
    if (a && mo) interA++;
    if (a || mo) unionA++;
    if (b && mo) interB++;
    if (b || mo) unionB++;
    if (a && !b) { removed++; if (mo) removedOnModel++; else removedOnBg++; }
  }
  const r = {
    photo: p.file,
    workSize: [A.w, A.h],
    removedPixels: removed,
    removedOnModelPx: removedOnModel,
    removedOnBackgroundPx: removedOnBg,
    overlapShare: +(removedOnModel / Math.max(1, removed)).toFixed(4),
    iouOfficialMask: +(interA / Math.max(1, unionA)).toFixed(4),
    iouTopcutMask: +(interB / Math.max(1, unionB)).toFixed(4),
    intersectionDrop: interA - interB,
    unionDrop: unionA - unionB,
    note: '固定投影（质心+面积比尺度，不启用透视配准）；iou 两列与 fixed 模式 diff 的差异来自后者仍可能启用相机配准。',
  };
  report.views[id] = r;
  console.log(id, JSON.stringify(r));
  void H;
}
await session.close();
fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
fs.writeFileSync(path.resolve(outFile), JSON.stringify(report, null, 2));
console.log(JSON.stringify({ ok: true, out: path.resolve(outFile).replace(/\\/g, '/') }, null, 2));
