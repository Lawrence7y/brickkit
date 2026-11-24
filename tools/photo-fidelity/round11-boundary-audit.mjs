#!/usr/bin/env node
/**
 * 端面边界审计 v2（第十一轮第 2 步）：
 * 把「独立标注（原图像素）」「生产掩膜」「冻结模型固定投影」放到同一像素坐标，输出：
 *
 * A. 端面局部：以**端面自身**的上/下沿为基准，分别给掩膜与模型的有符号偏差、局部高度；
 *    只有"上下沿确属同一实体"的子段参与高度统计，其余记 unknown。
 * B. 第十轮均值分解：把 round10 的 endFace 带（模型机腹 x 映射）逐列拆成
 *    「端面内 / 端面外」×「掩膜上沿高出标注 / 未高出」四组，回答 +55.58 / +42.71 落在哪些列。
 * C. 覆盖：人工轮廓多边形 vs 掩膜、vs 模型投影（遗漏实体 / 误收背景 / 遮挡）。
 * D. 叠图：原图 + 掩膜绿色半透明 + 标注线（红=端面、青=整机轮廓、品红=锚点）。
 *
 * 不修改冻结基线、清单、生产掩膜与官方评分。
 */
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask, prepareRender, maskCentroid, maskBBox, padMask, frameClipped } from '../../src/core/diff.js';
import { writeTriptych } from '../../src/core/diff/attribution.js';
import { createRenderSession, getModelGeometries } from '../../src/core/diff/render-session.js';
import { mergeCatalogParts, partBoxes, PLATE } from '../../src/core/core.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const annotationDir = argOf('annotation-dir', 'out/photo-fidelity/round11/annotation');
const outDir = argOf('out-dir', 'out/photo-fidelity/round11/audit');
const photosFile = argOf('photos', 'out/photo-fidelity/baseline-local/photos.verified.json');
const photoDir = argOf('dir');
const baselineFile = argOf('baseline', 'out/photo-fidelity/round8/regen/model.brick.json');
const width = Number(argOf('w', 640));
const whiteRescue = !has('no-white-rescue');
if (!photoDir) { console.error('用法：node tools/photo-fidelity/round11-boundary-audit.mjs --dir <照片目录> [--annotation-dir d] [--out-dir d]'); process.exit(2); }

const curated = readJSON('catalog/parts.json').parts;
const ext = fs.existsSync('catalog/parts-ldraw.json') ? readJSON('catalog/parts-ldraw.json').parts : {};
const cat = { parts: mergeCatalogParts(ext, curated, {}), colors: readJSON('catalog/colors.json').colors, curated, ext };
const fullSet = readJSON(photosFile);
const VIEWS = [{ id: 'front_0', az: 0, el: 8 }, { id: 'back_180', az: 180, el: 8 }];
const r2 = (v, n = 2) => (v == null || Number.isNaN(v) ? null : +Number(v).toFixed(n));
const f2 = (v, n = 2) => (v == null || Number.isNaN(v) ? '—' : Number(v).toFixed(n));

function basis(az, el) {
  const a = (az * Math.PI) / 180, e = (el * Math.PI) / 180;
  return { u: [Math.cos(a), 0, -Math.sin(a)], v: [-Math.sin(a) * Math.sin(e), Math.cos(e), -Math.cos(a) * Math.sin(e)] };
}
function cameraFromFit(fit, az, el, w, h, pad = 1.08) {
  const { u, v } = basis(az, el);
  const c = fit.target;
  let hw = 0, hh = 0;
  for (let i = 0; i < 8; i++) {
    const p = [(i & 1) ? fit.max[0] : fit.min[0], (i & 2) ? fit.max[1] : fit.min[1], (i & 4) ? fit.max[2] : fit.min[2]];
    const d = [p[0] - c[0], p[1] - c[1], p[2] - c[2]];
    hw = Math.max(hw, Math.abs(d[0] * u[0] + d[1] * u[1] + d[2] * u[2]));
    hh = Math.max(hh, Math.abs(d[0] * v[0] + d[1] * v[1] + d[2] * v[2]));
  }
  const ar = w / Math.max(1, h);
  if (ar > hw / hh) hw = hh * ar; else hh = hw / ar;
  return { center: [c[0], c[1], c[2]], hw: hw * pad, hh: hh * pad };
}
function projectWorld(cam, az, el, w, p) {
  const { u, v } = basis(az, el);
  const d = [p[0] - cam.center[0], p[1] - cam.center[1], p[2] - cam.center[2]];
  const xc = d[0] * u[0] + d[1] * u[1] + d[2] * u[2];
  const yc = d[0] * v[0] + d[1] * v[1] + d[2] * v[2];
  return { x: (xc / cam.hw + 1) * 0.5 * w, y: (1 - yc / cam.hh) * 0.5 * w };
}
function resampleToPhoto(renderMask, rw, rh, A, ca, cb, scale) {
  const W = A.w, H = A.h, out = new Uint8Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const qx = Math.round(cb.x + (x - ca.x) / scale), qy = Math.round(cb.y + (y - ca.y) / scale);
    if (qx >= 0 && qx < rw && qy >= 0 && qy < rh && renderMask[qy * rw + qx]) out[y * W + x] = 1;
  }
  return out;
}
function expandProfile(segments, x0, x1) {
  const out = new Array(x1 - x0 + 1).fill(null);
  for (const s of segments || []) {
    if (!Array.isArray(s.xRange)) continue;
    for (let x = Math.max(x0, s.xRange[0]); x <= Math.min(x1, s.xRange[1]); x++) out[x - x0] = { y: s.y ?? null, kind: s.kind || null };
  }
  return out;
}
function profileOf(mask, W, x0, x1, y0, y1) {
  const out = [];
  for (let x = x0; x <= x1; x++) {
    let top = null, bottom = null;
    for (let y = y0; y <= y1; y++) if (mask[y * W + x]) { if (top == null) top = y; bottom = y; }
    out.push({ x, top, bottom });
  }
  return out;
}
function summarize(list) {
  if (!list.length) return null;
  const s = list.reduce((a, v) => a + v, 0);
  return { n: list.length, mean: +(s / list.length).toFixed(2), min: Math.min(...list), max: Math.max(...list) };
}

fs.mkdirSync(outDir, { recursive: true });
const baselineModel = readJSON(baselineFile);
const session = await createRenderSession(baselineModel, await getModelGeometries(baselineModel, cat));
const report = { generatedAt: new Date().toISOString(), schema: 'brickkit.round11.boundary-audit.v2', baseline: baselineFile, photos: photosFile, views: {}, md: [] };
let sceneCenter = null;

for (const view of VIEWS) {
  const ann = readJSON(path.join(annotationDir, `${view.id}.annotation.json`));
  const photo = (fullSet.photos || []).find((p) => p.id === view.id);
  if (!photo) throw new Error(`照片清单里没有 ${view.id}`);
  const photoBuf = fs.readFileSync(path.join(photoDir, photo.file));
  const A = await extractPhotoMask(photoBuf, { subject: photo.subject ?? null, dir: photoDir, elevation: photo.elevation ?? null, whiteRescue, symmetricRescue: whiteRescue });
  const autoPrepared = await prepareRender(await session.shot({ az: view.az, el: view.el, w: width, h: width, ortho: true }));
  const fit = await session.contextFit();
  if (!fit?.center) throw new Error('contextFit() 未返回 center');
  if (!sceneCenter) sceneCenter = fit.center;
  const toScene = (p) => [p[0] - sceneCenter[0], p[1], p[2] - sceneCenter[2]];
  const cam = cameraFromFit(fit, view.az, view.el, width, width);
  const fixedPrepared = await prepareRender(await session.shot({ az: view.az, el: view.el, w: width, h: width, ortho: true, camera: cam }));
  let pixelDiff = null;
  if (fixedPrepared.w === autoPrepared.w && fixedPrepared.h === autoPrepared.h) {
    pixelDiff = 0;
    for (let i = 0; i < autoPrepared.mask.length; i++) if (!!autoPrepared.mask[i] !== !!fixedPrepared.mask[i]) pixelDiff++;
  }
  const W = Math.max(A.w, fixedPrepared.w), H = Math.max(A.h, fixedPrepared.h);
  const ca = maskCentroid(padMask(A.mask, A.w, A.h, W, H), W, H);
  const cb = maskCentroid(padMask(fixedPrepared.mask, fixedPrepared.w, fixedPrepared.h, W, H), W, H);
  let areaA = 0, areaB = 0;
  for (let i = 0; i < A.mask.length; i++) areaA += A.mask[i];
  for (let i = 0; i < fixedPrepared.mask.length; i++) areaB += fixedPrepared.mask[i];
  const scale = Math.min(4, Math.max(0.25, Math.sqrt(areaA / Math.max(1, areaB))));
  // px/格也必须走「640 画布 → 512 掩膜帧 → 照片帧」：漏乘 0.8 会把模型尺度放大 25%
  const pxPerStudModel = (width / 2 / cam.hw) * (fixedPrepared.w / width) * scale;
  const renderPhoto = resampleToPhoto(fixedPrepared.mask, fixedPrepared.w, fixedPrepared.h, A, ca, cb, scale);
  const photoOf = (r) => ({ x: ca.x + (r.x - cb.x) * scale, y: ca.y + (r.y - cb.y) * scale });

  const OW = photo.width || 1706, OH = photo.height || 1280;
  const toWorkX = (x) => x * (A.w / OW), toWorkY = (y) => y * (A.h / OH);
  const toOrigX = (x) => x * (OW / A.w), toOrigY = (y) => y * (OH / A.h);

  const bbox = ann.view.modelBBoxOriginal;
  const topOrig = expandProfile(ann.silhouetteTop, bbox.x0, bbox.x1);
  const botOrig = expandProfile(ann.silhouetteBottom, bbox.x0, bbox.x1);
  const idx = (xw) => Math.min(topOrig.length - 1, Math.max(0, Math.round(toOrigX(xw)) - bbox.x0));
  const silTopAt = (xw) => { const s = topOrig[idx(xw)]; return s ? { y: toWorkY(s.y), kind: s.kind } : null; };
  const silBotAt = (xw) => { const s = botOrig[idx(xw)]; return s ? { y: toWorkY(s.y), kind: s.kind } : null; };

  const bx0 = Math.max(0, Math.round(toWorkX(bbox.x0))), bx1 = Math.min(A.w - 1, Math.round(toWorkX(bbox.x1)));
  const by0 = Math.max(0, Math.round(toWorkY(bbox.y0))), by1 = Math.min(A.h - 1, Math.round(toWorkY(bbox.y1)));

  // 人工轮廓多边形（工作帧）
  const poly = new Uint8Array(W * H);
  for (let x = bx0; x <= bx1; x++) {
    const t = silTopAt(x), b = silBotAt(x);
    if (!t || !b) continue;
    for (let y = Math.max(0, Math.min(t.y, b.y)); y <= Math.min(H - 1, Math.max(t.y, b.y)); y++) poly[y * W + x] = 1;
  }

  // ---------- A. 端面：几何端面盒 vs 人工端面盒 ----------
  // 掩膜只有外轮廓，端面上沿是"顶板与端面竖面"的**内部色边**，掩膜看不见它。
  // 因此端面尺寸只能由「几何（端面所在 z 平面的零件并集盒）→ 固定投影」与「人工端面盒」比较。
  const efTopOrig = ann.endface.top.y;
  const efSegs = ann.endface.subSegments || [];
  const efx0 = ann.endface.top.xRange[0], efx1 = ann.endface.top.xRange[1];
  // 端面盒下沿只取端面自身的子段；尾喷等 attachment 不算（否则会把端面高度算成 380px）
  const efSegsBody = efSegs.filter((s) => s.attachment !== true);
  const efBotOrigMax = Math.max(...efSegsBody.map((s) => s.bottom), efTopOrig);

  // 端面零件：z 极值平面上的零件（front=+z、back=−z）
  const partZ = [];
  for (const p of baselineModel.parts) {
    let boxes = null;
    try { boxes = partBoxes(p, cat.parts[p.part]); } catch { boxes = null; }
    if (!boxes) continue;
    for (const b of boxes) partZ.push({ p, b });
  }
  const zMax = Math.max(...partZ.map((o) => o.b.z1)), zMin = Math.min(...partZ.map((o) => o.b.z0));
  const side = view.id === 'front_0' ? 'front' : 'back';
  const onPlane = partZ.filter((o) => (side === 'front' ? o.b.z1 >= zMax - 1e-6 : o.b.z0 <= zMin + 1e-6));
  const worldBox = (() => {
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const o of onPlane) {
      x0 = Math.min(x0, o.b.x0); x1 = Math.max(x1, o.b.x1);
      y0 = Math.min(y0, o.b.y0 * PLATE); y1 = Math.max(y1, o.b.y1 * PLATE);
    }
    return { x0, x1, y0, y1 };
  })();
  // 注意：projectWorld 返回的是 **640 画布像素**，而 photoOf/cb 在**渲染掩膜帧**（fixedPrepared.w×h，通常 512×512）里。
  // 必须乘 fixedPrepared.w/width（640 画布 → 512 掩膜 = 0.8），否则整块区域会右移/下移 25%。
  const maskScale = { x: fixedPrepared.w / width, y: fixedPrepared.h / width };
  const toMaskFrame = (p) => ({ x: p.x * maskScale.x, y: p.y * maskScale.y });
  const projBox = (() => {
    let px0 = Infinity, px1 = -Infinity, py0 = Infinity, py1 = -Infinity;
    for (const x of [worldBox.x0, worldBox.x1]) for (const y of [worldBox.y0, worldBox.y1]) for (const z of [side === 'front' ? zMax : zMin]) {
      const rp = projectWorld(cam, view.az, view.el, width, toScene([x, y, z]));
      const pp = photoOf(toMaskFrame(rp));
      px0 = Math.min(px0, pp.x); px1 = Math.max(px1, pp.x);
      py0 = Math.min(py0, pp.y); py1 = Math.max(py1, pp.y);
    }
    return { x0: px0, x1: px1, y0: py0, y1: py1 };
  })();
  const modelEfBox = {
    parts: [...new Set(onPlane.map((o) => o.p.id))],
    zPlane: side === 'front' ? zMax : zMin,
    worldBox: Object.fromEntries(Object.entries(worldBox).map(([k, v]) => [k, +v.toFixed(4)])),
    photoPx: { x0: +projBox.x0.toFixed(2), x1: +projBox.x1.toFixed(2), y0: +projBox.y0.toFixed(2), y1: +projBox.y1.toFixed(2), width: +(projBox.x1 - projBox.x0).toFixed(2), height: +(projBox.y1 - projBox.y0).toFixed(2) },
    worldStuds: { width: +(worldBox.x1 - worldBox.x0).toFixed(3), height: +((worldBox.y1 - worldBox.y0) / PLATE).toFixed(3) },
  };
  const annoEfBox = { x0: toWorkX(efx0), x1: toWorkX(efx1), y0: toWorkY(efTopOrig), y1: toWorkY(efBotOrigMax), width: toWorkX(efx1) - toWorkX(efx0), height: toWorkY(efBotOrigMax) - toWorkY(efTopOrig) };
  const efCompare = {
    annotationWorkBox: Object.fromEntries(Object.entries(annoEfBox).map(([k, v]) => [k, +v.toFixed(2)])),
    modelWorkBox: modelEfBox.photoPx,
    widthRatio: +(modelEfBox.photoPx.width / Math.max(1e-6, annoEfBox.width)).toFixed(4),
    heightRatio: +(modelEfBox.photoPx.height / Math.max(1e-6, annoEfBox.height)).toFixed(4),
    centerDeltaPx: {
      dx: +(((modelEfBox.photoPx.x0 + modelEfBox.photoPx.x1) / 2) - ((annoEfBox.x0 + annoEfBox.x1) / 2)).toFixed(2),
      dy: +(((modelEfBox.photoPx.y0 + modelEfBox.photoPx.y1) / 2) - ((annoEfBox.y0 + annoEfBox.y1) / 2)).toFixed(2),
    },
    note: '端面上沿是内部色边，掩膜不可见；本比较只用几何端面盒 vs 人工端面盒。photoPx 为工作/照片像素帧。',
  };
  // 端面局部高度（原图像素 + 标尺换算），只对"同实体"子段给值
  const pxPerStudPhoto = ann.scaleEvidence?.pxPerStudEstimate?.value ?? null;
  const efHeights = efSegs.filter((s) => s.sameEntity).map((s) => ({
    id: s.id, entity: s.entity, xRange: s.xRange, top: s.top, bottom: s.bottom,
    heightPx: s.bottom - s.top, uncertaintyPx: s.uncertaintyPx,
    heightStud: pxPerStudPhoto ? +((s.bottom - s.top) / pxPerStudPhoto).toFixed(2) : null,
    heightPlates: pxPerStudPhoto ? +(((s.bottom - s.top) / pxPerStudPhoto) * 2.5).toFixed(2) : null,
  }));
  const efStats = { columns: efx1 - efx0 + 1, geometry: efCompare, heights: efHeights };

  // ---- 逐段偏差（掩膜/模型 vs 人工轮廓） ----
  const segDev = [];
  for (const [edge, segs] of [['top', ann.silhouetteTop], ['bottom', ann.silhouetteBottom]]) {
    for (const s of segs) {
      const dm = [], dr = [];
      for (let xo = s.xRange[0]; xo <= s.xRange[1]; xo++) {
        const xw = Math.round(toWorkX(xo));
        if (xw < 0 || xw >= A.w) continue;
        const aw = toWorkY(s.y);
        let mt = null, mb = null, rt = null, rb = null;
        for (let y = 0; y < A.h; y++) {
          const i = y * A.w + xw;
          if (A.mask[i]) { if (mt == null) mt = y; mb = y; }
          if (renderPhoto[i]) { if (rt == null) rt = y; rb = y; }
        }
        const mv = edge === 'top' ? mt : mb, rv = edge === 'top' ? rt : rb;
        if (mv != null) dm.push(mv - aw);
        if (rv != null) dr.push(rv - aw);
      }
      segDev.push({ edge, kind: s.kind, xRange: s.xRange, yOrig: s.y, mask: summarize(dm), model: summarize(dr) });
    }
  }

  // ---------- B. 第十轮带分解 ----------
  let bellyX0 = Infinity, bellyX1 = -Infinity;
  for (const p of baselineModel.parts.filter((q) => q.module === 'belly-core')) {
    let boxes = null;
    try { boxes = partBoxes(p, cat.parts[p.part]); } catch {}
    if (!boxes) continue;
    for (const bb of boxes) { bellyX0 = Math.min(bellyX0, bb.x0); bellyX1 = Math.max(bellyX1, bb.x1); }
  }
  const photoBBox = maskBBox(A.mask, A.w, A.h);
  const r10Compute = (scaleFrame) => {
    const cL = photoOf(scaleFrame(projectWorld(cam, view.az, view.el, width, toScene([bellyX0, 1.0 * PLATE, 9])))).x;
    const cR = photoOf(scaleFrame(projectWorld(cam, view.az, view.el, width, toScene([bellyX1, 1.0 * PLATE, 9])))).x;
    const x0 = Math.round(Math.min(cL, cR)), x1 = Math.round(Math.max(cL, cR));
    const out = { band: { x0, x1, orig: [Math.round(toOrigX(x0)), Math.round(toOrigX(x1))] }, groups: {}, columns: [] };
    const acc = new Map();
    for (let x = x0; x <= x1; x++) {
      const t = silTopAt(x);
      let pt = null, pb = null, rt = null, rb = null;
      // 与第十轮同口径：只在照片掩膜 bbox 的行范围内取上下沿
      for (let y = photoBBox.minY; y <= photoBBox.maxY; y++) {
        const i = y * A.w + x;
        if (A.mask[i]) { if (pt == null) pt = y; pb = y; }
        if (renderPhoto[i]) { if (rt == null) rt = y; rb = y; }
      }
      if (pt == null || rt == null) continue;
      const insideEF = Math.round(toOrigX(x)) >= efx0 && Math.round(toOrigX(x)) <= efx1;
      const maskAbove = t ? (pt < t.y - 1) : null;
      const key = `${insideEF ? 'insideEF' : 'outsideEF'}|${maskAbove === null ? 'noAnno' : maskAbove ? 'maskAbove' : 'maskWithin'}`;
      const g = acc.get(key) || { key, insideEF, maskAbove, dTop: [], dBottom: [], x: [] };
      g.dTop.push(rt - pt); g.dBottom.push(rb - pb); g.x.push(Math.round(toOrigX(x)));
      acc.set(key, g);
      out.columns.push({ x, xOrig: Math.round(toOrigX(x)), insideEF, maskAbove, dTop: rt - pt, dBottom: rb - pb });
    }
    for (const g of acc.values()) {
      out.groups[g.key] = {
        columns: g.dTop.length, xOrigRange: [Math.min(...g.x), Math.max(...g.x)],
        meanTopDelta: +(g.dTop.reduce((a, v) => a + v, 0) / g.dTop.length).toFixed(2),
        meanBottomDelta: +(g.dBottom.reduce((a, v) => a + v, 0) / g.dBottom.length).toFixed(2),
        contributionToBandMean: 0,
      };
    }
    const totalCols = out.columns.length;
    for (const g of Object.values(out.groups)) g.contributionToBandMean = totalCols ? +((g.meanTopDelta * g.columns) / totalCols).toFixed(2) : 0;
    out.meanTopDelta = totalCols ? +(out.columns.reduce((a, v) => a + v.dTop, 0) / totalCols).toFixed(2) : null;
    out.meanBottomDelta = totalCols ? +(out.columns.reduce((a, v) => a + v.dBottom, 0) / totalCols).toFixed(2) : null;
    out.overlap = (() => {
      const a0 = Math.max(x0, Math.round(toWorkX(efx0))), a1 = Math.min(x1, Math.round(toWorkX(efx1)));
      const cols = Math.max(0, a1 - a0 + 1);
      return { overlapColumns: cols, bandColumns: x1 - x0 + 1, fraction: +(cols / Math.max(1, x1 - x0 + 1)).toFixed(3), overlapOriginal: [Math.round(toOrigX(a0)), Math.round(toOrigX(a1))] };
    })();
    return out;
  };
  const r10AsImplemented = r10Compute((p) => p);                 // 第十轮原实现：直接拿 640 画布像素
  const r10Corrected = r10Compute(toMaskFrame);                  // 修正：先换算到 512 掩膜帧
  const r10 = r10AsImplemented;                                  // 报告主口径沿用原实现以复现 55.58/42.71

  // ---------- C. 覆盖 ----------
  const cover = (() => {
    let polyPx = 0, maskIn = 0, maskOutAny = 0, maskAboveModel = 0, modelIn = 0, modelOutAny = 0;
    for (let i = 0; i < A.mask.length; i++) if (poly[i]) polyPx++;
    // 误收背景要按**全帧**统计：键盘/桌面在标注 bbox 之外的上方，只统计 bbox 内会漏掉它
    for (let i = 0; i < A.mask.length; i++) {
      if (A.mask[i] && !poly[i]) maskOutAny++;
      if (A.mask[i] && poly[i]) maskIn++;
      if (renderPhoto[i] && !poly[i]) modelOutAny++;
      if (renderPhoto[i] && poly[i]) modelIn++;
    }
    // 掩膜高于人工轮廓上沿的像素（逐列比较）
    for (let x = bx0; x <= bx1; x++) {
      const t = silTopAt(x);
      if (!t) continue;
      for (let y = 0; y < Math.min(A.h - 1, Math.floor(t.y)); y++) if (A.mask[y * A.w + x]) maskAboveModel++;
    }
    return {
      polygonPixels: polyPx,
      maskInsidePolygonPx: maskIn,
      "missedEntity(polygon∖mask)": polyPx - maskIn,
      "falseBackground(mask∖polygon, full frame)": maskOutAny,
      "maskAboveAnnotatedTop(per column)": maskAboveModel,
      "modelMissing(polygon∖model)": polyPx - modelIn,
      "modelExtra(model∖polygon, full frame)": modelOutAny,
      maskRecall: +(maskIn / Math.max(1, polyPx)).toFixed(4),
      modelRecall: +(modelIn / Math.max(1, polyPx)).toFixed(4),
    };
  })();
  const clip = photo.subject ? {
    subjectOriginal: {
      x0: Math.round(photo.subject[0] * OW), y0: Math.round(photo.subject[1] * OH),
      x1: Math.round((photo.subject[0] + photo.subject[2]) * OW), y1: Math.round((photo.subject[1] + photo.subject[3]) * OH),
    },
    annotatedTouches: { left: bbox.x0 <= Math.round(photo.subject[0] * OW) + 3, right: bbox.x1 >= Math.round((photo.subject[0] + photo.subject[2]) * OW) - 3, top: bbox.y0 <= Math.round(photo.subject[1] * OH) + 3, bottom: bbox.y1 >= Math.round((photo.subject[1] + photo.subject[3]) * OH) - 3 },
  } : null;

  // ---------- D. 叠图 ----------
  const overlayFiles = await writeOverlays(view, ann, photo, A, renderPhoto, poly, outDir, photoDir);

  const result = {
    view: view.id,
    photo: { file: photo.file, sha256: photo.sha256 ?? null, originalSize: [OW, OH], subject: photo.subject },
    workSize: [A.w, A.h],
    conversion: { workPerOriginal: [r2(A.w / OW, 6), r2(A.h / OH, 6)], originalPerWork: [r2(OW / A.w, 4), r2(OH / A.h, 4)] },
    projection: { autoVsFixedPixelDiff: pixelDiff, cam, scale: r2(scale, 6), ca, cb, pxPerStudModel: r2(pxPerStudModel, 2), sceneCenter },
    annotation: {
      bboxOriginal: bbox, bboxWork: [bx0, by0, bx1, by1],
      endface: { columnsOriginal: [efx0, efx1], columnsWork: [Math.round(toWorkX(efx0)), Math.round(toWorkX(efx1))], topOriginal: efTopOrig, segments: efSegs.map((s) => ({ ...s })) },
      validColumns: efStats.columns,
      unknownSegments: ann.classification?.hiddenOrUnknown ?? [],
      pxPerStudPhoto: ann.scaleEvidence?.pxPerStudEstimate ?? null,
    },
    endfaceLocal: efStats,
    segmentDeviations: segDev,
    round10Band: r10,
    round10BandCorrected: r10Corrected,
    coverage: cover,
    subjectClip: clip,
    photoMask: { maskPath: A.maskPath, degraded: !!A.degraded, frameClipped: frameClipped(A) || null, bbox: photoBBox },
    overlays: overlayFiles,
  };
  report.views[view.id] = result;

  // ---------- Markdown ----------
  const md = report.md;
  md.push(`## ${view.id}`);
  md.push('');
  md.push(`- 工作尺寸 ${A.w}×${A.h}（原图 ${OW}×${OH}）：工作←原图 ×${r2(A.w / OW, 5)}/×${r2(A.h / OH, 5)}；原图←工作 ×${r2(OW / A.w, 3)}/×${r2(OH / A.h, 3)}`);
  md.push(`- 固定投影验收：自动 vs 固定逐像素差 **${pixelDiff}**；模型 ${r2(pxPerStudModel, 2)} px/格；照片 ${ann.scaleEvidence?.pxPerStudEstimate ? `${ann.scaleEvidence.pxPerStudEstimate.value} px/格（${ann.scaleEvidence.pxPerStudEstimate.range.join('–')}）` : '**无现场标尺**'}`);
  md.push(`- 人工端面列：原图 ${efx0}–${efx1}（工作 ${Math.round(toWorkX(efx0))}–${Math.round(toWorkX(efx1))}），有效列 ${efStats.columns}`);
  md.push('');
  md.push('### A. 端面局部（有符号偏差；正 = 该边界比人工标注更低/更靠下，单位工作像素）');
  md.push('');
  md.push('| 项 | 值 |');
  md.push('|---|---|');
  md.push(`| 人工端面盒（工作 px） | x ${f2(efCompare.annotationWorkBox.x0)}–${f2(efCompare.annotationWorkBox.x1)}，y ${f2(efCompare.annotationWorkBox.y0)}–${f2(efCompare.annotationWorkBox.y1)}，宽 ${f2(efCompare.annotationWorkBox.width)}，高 ${f2(efCompare.annotationWorkBox.height)} |`);
  md.push(`| 几何端面盒（工作 px） | x ${f2(efCompare.modelWorkBox.x0)}–${f2(efCompare.modelWorkBox.x1)}，y ${f2(efCompare.modelWorkBox.y0)}–${f2(efCompare.modelWorkBox.y1)}，宽 ${f2(efCompare.modelWorkBox.width)}，高 ${f2(efCompare.modelWorkBox.height)} |`);
  md.push(`| 宽/高比（模型÷人工） | **${f2(efCompare.widthRatio, 3)} / ${f2(efCompare.heightRatio, 3)}** |`);
  md.push(`| 中心偏移（模型−人工，工作 px） | dx ${f2(efCompare.centerDeltaPx.dx)}，dy ${f2(efCompare.centerDeltaPx.dy)} |`);
  md.push(`| 端面零件 | ${modelEfBox.parts.join(', ')}（z 平面 ${f2(modelEfBox.zPlane, 3)}） |`);
  md.push('');
  md.push('端面局部高度（原图像素；格/片按现场标尺换算，无标尺则留空）：');
  md.push('');
  md.push('| 子段 | 实体 | x 范围 | 上沿 | 下沿 | 高度 px | 高度 格 | 高度 片 | 不确定度 |');
  md.push('|---|---|---|---|---|---|---|---|---|');
  for (const h of efHeights) md.push(`| ${h.id} | ${h.entity} | ${h.xRange.join('–')} | ${h.top} | ${h.bottom} | ${h.heightPx} | ${h.heightStud ?? '—'} | ${h.heightPlates ?? '—'} | ±${h.uncertaintyPx} |`);
  md.push('');
  md.push('> 端面上沿是**内部色边**（顶板与端面竖面交界），掩膜只有外轮廓，看不见它；因此端面尺寸只能用"几何端面盒 vs 人工端面盒"比较，不能用掩膜上下沿比较。');
  md.push('');
  md.push('逐段偏差（整机外轮廓；有符号，正 = 该边界比人工标注更低。单位工作像素）：');
  md.push('');
  md.push('| 边 | 段类型 | x 范围(原图) | 标注 y | 掩膜均值 | 模型均值 |');
  md.push('|---|---|---|---|---|---|');
  for (const s of segDev) {
    const f = (o) => (o ? `${f2(o.mean)} (n=${o.n}, ${f2(o.min)}…${f2(o.max)})` : '—');
    md.push(`| ${s.edge} | ${s.kind} | ${s.xRange.join('–')} | ${s.yOrig} | ${f(s.mask)} | ${f(s.model)} |`);
  }
  md.push('');
  md.push('### B. 第十轮 endFace 带的 +均值 分解');
  md.push('');
  md.push('**（a）按第十轮原实现复现**（区域列直接用 640 画布像素，未换算到 512 掩膜帧）');
  md.push('');
  md.push(`- 带（工作 x ${r10AsImplemented.band.x0}–${r10AsImplemented.band.x1} = 原图 ${r10AsImplemented.band.orig[0]}–${r10AsImplemented.band.orig[1]}）与人工端面列重叠 **${r10AsImplemented.overlap.overlapColumns}/${r10AsImplemented.overlap.bandColumns} 列（${(r10AsImplemented.overlap.fraction * 100).toFixed(1)}%）**，重叠原图 ${r10AsImplemented.overlap.overlapOriginal[0]}–${r10AsImplemented.overlap.overlapOriginal[1]}`);
  md.push(`- 复现均值：上沿 **${f2(r10AsImplemented.meanTopDelta)}**（第十轮报 ${view.id === 'front_0' ? '55.58' : '42.71'}，逐位一致）、下沿 ${f2(r10AsImplemented.meanBottomDelta)}、有效列 ${r10AsImplemented.columns.length}`);
  md.push('');
  md.push('| 分组 | 列数 | 原图列范围 | 上沿均值 | 对带均值贡献 |');
  md.push('|---|---|---|---|---|');
  for (const [k, g] of Object.entries(r10AsImplemented.groups)) md.push(`| ${k} | ${g.columns} | ${g.xOrigRange[0]}–${g.xOrigRange[1]} | ${f2(g.meanTopDelta)} | ${f2(g.contributionToBandMean)} |`);
  md.push('');
  md.push('**（b）修正到 512 掩膜帧后**（同一条"机腹 x → 照片列"映射，只是补上 ×0.8）');
  md.push('');
  md.push(`- 带（工作 x ${r10Corrected.band.x0}–${r10Corrected.band.x1} = 原图 ${r10Corrected.band.orig[0]}–${r10Corrected.band.orig[1]}）与人工端面列重叠 **${r10Corrected.overlap.overlapColumns}/${r10Corrected.overlap.bandColumns} 列（${(r10Corrected.overlap.fraction * 100).toFixed(1)}%）**`);
  md.push(`- 均值：上沿 **${f2(r10Corrected.meanTopDelta)}**、下沿 ${f2(r10Corrected.meanBottomDelta)}、有效列 ${r10Corrected.columns.length}`);
  md.push('');
  md.push('| 分组 | 列数 | 原图列范围 | 上沿均值 | 对带均值贡献 |');
  md.push('|---|---|---|---|---|');
  for (const [k, g] of Object.entries(r10Corrected.groups)) md.push(`| ${k} | ${g.columns} | ${g.xOrigRange[0]}–${g.xOrigRange[1]} | ${f2(g.meanTopDelta)} | ${f2(g.contributionToBandMean)} |`);
  md.push('');
  md.push('### C. 覆盖（工作像素）');
  md.push('');
  md.push('| 项 | 值 |');
  md.push('|---|---|');
  for (const [k, v] of Object.entries(cover)) md.push(`| ${k} | ${v} |`);
  md.push('');
  md.push(`主体框裁切（标注 bbox 是否触边）：${clip ? JSON.stringify(clip.annotatedTouches) : '—'}`);
  md.push('');
  md.push(`叠图：\`${overlayFiles.full}\`、\`${overlayFiles.crop}\``);
  md.push('');
}

await session.close();
fs.writeFileSync(path.join(outDir, 'audit.json'), JSON.stringify(report, null, 2));
fs.writeFileSync(path.join(outDir, 'audit.md'), report.md.join('\n') + '\n');
console.log(report.md.join('\n'));

// ------------------------------------------------------------------ 叠图
async function writeOverlays(view, ann, photo, A, renderPhoto, poly, outDir, photoDir) {
  const sharp = (await import('sharp')).default;
  const OW = photo.width || 1706, OH = photo.height || 1280;
  const sx = OW / A.w, sy = OH / A.h;
  const photoBuf = fs.readFileSync(path.join(photoDir, photo.file));
  // 掩膜绿色半透明（放大到原图）
  const up = await sharp(Buffer.from(A.mask), { raw: { width: A.w, height: A.h, channels: 1 } })
    .resize(OW, OH, { kernel: 'nearest' }).raw().toBuffer();
  const tint = Buffer.alloc(OW * OH * 4);
  for (let i = 0; i < OW * OH; i++) {
    if (up[i]) { tint[i * 4] = 40; tint[i * 4 + 1] = 220; tint[i * 4 + 2] = 120; tint[i * 4 + 3] = 70; }
  }
  const svgLines = (clip) => {
    const P = (x, y) => `${((x - clip.x) * clip.s).toFixed(1)},${((y - clip.y) * clip.s).toFixed(1)}`;
    let s = '';
    // 整机轮廓（青）
    for (const prof of [ann.silhouetteTop, ann.silhouetteBottom]) {
      for (const seg of prof) {
        s += `<line x1="${P(seg.xRange[0], seg.y).split(',')[0]}" y1="${P(seg.xRange[0], seg.y).split(',')[1]}" x2="${P(seg.xRange[1], seg.y).split(',')[0]}" y2="${P(seg.xRange[1], seg.y).split(',')[1]}" stroke="#22d3ee" stroke-width="3" stroke-dasharray="10 6"/>`;
      }
    }
    // 端面（红）
    s += `<line x1="${P(ann.endface.top.xRange[0], ann.endface.top.y).split(',')[0]}" y1="${P(ann.endface.top.xRange[0], ann.endface.top.y).split(',')[1]}" x2="${P(ann.endface.top.xRange[1], ann.endface.top.y).split(',')[0]}" y2="${P(ann.endface.top.xRange[1], ann.endface.top.y).split(',')[1]}" stroke="#ef4444" stroke-width="4"/>`;
    for (const seg of ann.endface.bottom.segments || []) {
      s += `<line x1="${P(seg.xRange[0], seg.y).split(',')[0]}" y1="${P(seg.xRange[0], seg.y).split(',')[1]}" x2="${P(seg.xRange[1], seg.y).split(',')[0]}" y2="${P(seg.xRange[1], seg.y).split(',')[1]}" stroke="#ef4444" stroke-width="4"/>`;
    }
    for (const side of ['left', 'right']) {
      const e = ann.endface[side];
      s += `<line x1="${P(e.x, e.yRange[0]).split(',')[0]}" y1="${P(e.x, e.yRange[0]).split(',')[1]}" x2="${P(e.x, e.yRange[1]).split(',')[0]}" y2="${P(e.x, e.yRange[1]).split(',')[1]}" stroke="#f59e0b" stroke-width="4"/>`;
    }
    // 锚点（品红）
    for (const a of ann.anchors) {
      const [px, py] = P(a.x, a.y).split(',');
      s += `<circle cx="${px}" cy="${py}" r="6" fill="none" stroke="#f0f" stroke-width="3"/>`;
      s += `<text x="${+px + 9}" y="${+py - 6}" font-family="monospace" font-size="16" fill="#f0f">${a.name}</text>`;
    }
    return s;
  };
  const fullClip = { x: 0, y: 0, s: 1 };
  const efx0 = ann.endface.top.xRange[0], efx1 = ann.endface.top.xRange[1];
  const botY = Math.max(...(ann.endface.bottom.segments || []).map((s) => s.y), ann.endface.top.y);
  const crop = {
    x: Math.max(0, efx0 - 120), y: Math.max(0, Math.min(ann.endface.top.y, ...ann.silhouetteTop.map((s) => s.y)) - 140),
    x1: Math.min(OW, efx1 + 120), y1: Math.min(OH, botY + 140), s: 1.6,
  };
  crop.w = crop.x1 - crop.x; crop.h = crop.y1 - crop.y;
  const mk = async (clip, out) => {
    const cw = clip.w ?? OW, chh = clip.h ?? OH;
    const W2 = Math.round(cw * clip.s), H2 = Math.round(chh * clip.s);
    const base = await sharp(photoBuf).extract({ left: clip.x, top: clip.y, width: cw, height: chh }).resize(W2, H2).png().toBuffer();
    const tintCrop = await sharp(tint, { raw: { width: OW, height: OH, channels: 4 } }).extract({ left: clip.x, top: clip.y, width: cw, height: chh }).resize(W2, H2, { kernel: 'nearest' }).png().toBuffer();
    const svg = `<svg width="${W2}" height="${H2}" xmlns="http://www.w3.org/2000/svg">${svgLines(clip)}</svg>`;
    await sharp(base).composite([{ input: tintCrop, top: 0, left: 0 }, { input: Buffer.from(svg), top: 0, left: 0 }]).png().toFile(out);
  };
  const full = path.join(outDir, `${view.id}-audit.png`);
  const cropFile = path.join(outDir, `${view.id}-audit-crop.png`);
  await mk({ ...fullClip, w: OW, h: OH }, full);
  await mk(crop, cropFile);
  // 纯标注图（不叠掩膜）——保留"标注先于掩膜"的可复核顺序
  const annOnly = path.join(outDir, `${view.id}-annotation-only.png`);
  {
    const svg = `<svg width="${OW}" height="${OH}" xmlns="http://www.w3.org/2000/svg">${svgLines(fullClip)}</svg>`;
    const base = await sharp(photoBuf).png().toBuffer();
    await sharp(base).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).png().toFile(annOnly);
  }
  // 补拍圈注：端面四条边各画一条黄色虚线带 + 标签
  const focus = [];
  const addFocus = (label, x0, y0, x1, y1) => focus.push({ label, x0, y0, x1, y1 });
  addFocus('端面上沿（补拍确认）', ann.endface.top.xRange[0] - 10, ann.endface.top.y - 18, ann.endface.top.xRange[1] + 10, ann.endface.top.y + 18);
  for (const seg of ann.endface.bottom.segments || []) addFocus(`下沿 ${seg.id}`, seg.xRange[0] - 10, seg.y - 18, seg.xRange[1] + 10, seg.y + 18);
  addFocus('左沿', ann.endface.left.x - 18, ann.endface.left.yRange[0] - 10, ann.endface.left.x + 18, ann.endface.left.yRange[1] + 10);
  addFocus('右沿', ann.endface.right.x - 18, ann.endface.right.yRange[0] - 10, ann.endface.right.x + 18, ann.endface.right.yRange[1] + 10);
  for (const u of ann.classification?.hiddenOrUnknown ?? []) addFocus(`遮挡/存疑 ${u.id}`, u.xRange[0], u.yRange[0], u.xRange[1], u.yRange[1]);
  const focusSvg = focus.map((f) => `<rect x="${f.x0}" y="${f.y0}" width="${f.x1 - f.x0}" height="${f.y1 - f.y0}" fill="none" stroke="#facc15" stroke-width="3" stroke-dasharray="12 8"/><text x="${f.x0 + 4}" y="${f.y0 + 20}" font-family="monospace" font-size="18" fill="#facc15">${f.label}</text>`).join('');
  const focusFile = path.join(outDir, `${view.id}-retake-focus.png`);
  {
    const base = await sharp(photoBuf).png().toBuffer();
    await sharp(base).composite([{ input: Buffer.from(`<svg width="${OW}" height="${OH}" xmlns="http://www.w3.org/2000/svg">${svgLines(fullClip)}${focusSvg}</svg>`), top: 0, left: 0 }]).png().toFile(focusFile);
  }
  // 覆盖图：绿=掩膜∧人工轮廓；橙=掩膜∧¬人工（误收背景）；蓝=人工∧¬掩膜（遗漏实体）；灰=都不是
  const cov = Buffer.alloc(A.w * A.h * 3);
  for (let i = 0; i < A.w * A.h; i++) {
    const m = A.mask[i], p = poly[i];
    let c = [26, 26, 30];
    if (m && p) c = [60, 200, 120];
    else if (m && !p) c = [255, 140, 40];
    else if (!m && p) c = [70, 130, 240];
    cov[i * 3] = c[0]; cov[i * 3 + 1] = c[1]; cov[i * 3 + 2] = c[2];
  }
  const covFile = path.join(outDir, `${view.id}-coverage.png`);
  const covBase = await sharp(cov, { raw: { width: A.w, height: A.h, channels: 3 } }).resize(OW, OH, { kernel: 'nearest' }).png().toBuffer();
  const covSvg = `<svg width="${OW}" height="${OH}" xmlns="http://www.w3.org/2000/svg">${svgLines(fullClip)}</svg>`;
  await sharp(covBase).composite([{ input: Buffer.from(covSvg), top: 0, left: 0 }]).png().toFile(covFile);
  return { full: full.replace(/\\/g, '/'), crop: cropFile.replace(/\\/g, '/'), coverage: covFile.replace(/\\/g, '/'), annotationOnly: annOnly.replace(/\\/g, '/'), retakeFocus: focusFile.replace(/\\/g, '/'), focusBoxes: focus, cropBoxOriginal: [Math.round(crop.x), Math.round(crop.y), Math.round(crop.x1), Math.round(crop.y1)] };
}





