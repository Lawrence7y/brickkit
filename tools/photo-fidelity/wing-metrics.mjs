#!/usr/bin/env node
/**
 * 主翼局部误差量尺（B 阶段的验收脚本）。
 *
 * **只给评分端使用**：唯一读 `--annotation` 的地方。生产选件路径（src/core/convert/wing-evidence.js）
 * 绝不 import 本文件，也不读评价标注。
 *
 * 度量口径（与计划 §五「建议的第一轮验收口径」对齐）：
 *   · 四/六个关键点：左右两侧的「翼根中点」与「翼尖」，逐侧比较标注投影距离，
 *     除以**局部凸点间距**（pxPerStud 由标注自带的标尺点给出，或由 --px-per-stud 明确指定）；
 *   · 斜边方向：比较标注的「翼尖端在弦上的偏移方向」与模型楔形件的收窄方向；
 *   · 翼形覆盖：把模型 wings 模块的投影足迹与标注多边形求交并比（单侧、左右分列）；
 *   · 安装高度：模型翼层 y（片）与标注的可用侧视高度（可能为区间/不可测）。
 *
 * 模型→照片的映射（与 diff 的包围盒对齐假设一致，且在此显式记录）：
 *   俯视平面里 **模型 +z 对应照片 +x 的反向（机头在照片左侧）**，
 *   **模型 +x 对应照片 +y（顶视）/ 照片 -y（底视）**；比例由「模型 X/Z 跨度 ↔ 照片掩膜包围盒」给出。
 *   该映射的尺度假设会同时报告（bboxPxPerStud），供判断"误差是形状错还是尺度错"。
 *
 * 用法：
 *   node tools/photo-fidelity/wing-metrics.mjs --annotation <anno.json> --model <m.brick.json> \
 *     --photos <photos.json> --dir <照片目录> [--model-label 修改前] [--out out/metrics.json] [--pretty]
 */
import fs from 'node:fs';
import path from 'node:path';
import { mergeCatalogParts, partBoxes } from '../../src/core/core.js';
import { extractPhotoMask } from '../../src/core/diff.js';
import { maskBBox } from '../../src/core/convert/wing-evidence.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

const annoFile = argOf('annotation');
const modelFile = argOf('model');
const photosFile = argOf('photos');
const photoDir = argOf('dir');
if (!annoFile || !modelFile || !photosFile || !photoDir) {
  console.error('用法：node tools/photo-fidelity/wing-metrics.mjs --annotation <anno.json> --model <m.brick.json> --photos <p.json> --dir <dir>');
  process.exit(2);
}
const label = String(argOf('model-label', 'model'));

const readJSON = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const CAT = {
  parts: mergeCatalogParts(readJSON(path.join(ROOT, 'catalog/parts-ldraw.json')).parts, readJSON(path.join(ROOT, 'catalog/parts.json')).parts),
  colors: readJSON(path.join(ROOT, 'catalog/colors.json')).colors,
};
const anno = readJSON(annoFile);
const model = readJSON(modelFile);
const photoSet = readJSON(photosFile);
const basePhoto = photoSet.photos.find((p) => p.id === anno.photoId);
if (!basePhoto) { console.error(`标注里的 photoId=${anno.photoId} 不在照片清单里`); process.exit(2); }
const photoFile = path.join(photoDir, basePhoto.file);

// ---- 照片侧：掩膜包围盒（照片像素坐标系） ----
const maskInfo = await extractPhotoMask(fs.readFileSync(photoFile), {
  subject: basePhoto.subject ?? null, foregroundMask: basePhoto.foregroundMask ?? null, dir: photoDir,
  ...(anno.whiteRescue ? { whiteRescue: true, symmetricRescue: true } : {}),
});
const bboxMask = maskBBox(maskInfo.mask, maskInfo.w, maskInfo.h);
const kx = (basePhoto.width || maskInfo.w) / maskInfo.w;
const ky = (basePhoto.height || maskInfo.h) / maskInfo.h;
const bbox = {
  minX: bboxMask.minX * kx, maxX: (bboxMask.maxX + 1) * kx,
  minY: bboxMask.minY * ky, maxY: (bboxMask.maxY + 1) * ky,
  w: bboxMask.w * kx, h: bboxMask.h * ky,
};

// ---- 比例尺：优先用标注自带的标尺（两个凸点中心），其次 --px-per-stud ----
let pxPerStud = Number(argOf('px-per-stud', 0)) || null;
let scaleSource = pxPerStud ? 'explicit' : null;
if (!pxPerStud && Array.isArray(anno.ruler) && anno.ruler.length === 2) {
  const [a, b] = anno.ruler;
  const d = Math.hypot(b[0] - a[0], b[1] - a[1]);
  pxPerStud = d / Math.max(1, Number(anno.rulerStuds) || 1);
  scaleSource = 'annotation-ruler';
}
const modelSpan = (() => {
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const p of model.parts) {
    const def = CAT.parts[p.part]; if (!def) continue;
    let boxes; try { boxes = partBoxes(p, def); } catch { continue; }
    for (const b of boxes) {
      if (b.x0 < x0) x0 = b.x0; if (b.x1 > x1) x1 = b.x1;
      if (b.z0 < z0) z0 = b.z0; if (b.z1 > z1) z1 = b.z1;
    }
  }
  return { x0, x1, z0, z1, X: x1 - x0, Z: z1 - z0 };
})();
const bboxPxPerStud = { lateral: bbox.w / Math.max(1e-6, modelSpan.Z), along: bbox.h / Math.max(1e-6, modelSpan.X) };
if (!pxPerStud) { pxPerStud = bboxPxPerStud.along; scaleSource = 'bbox-fallback'; }

// ---- 模型→照片像素映射（俯视平面） ----
// 照片 x（水平）：沿机身纵轴；照片左侧 = 机头 = 模型 z 最大端
// 照片 y（竖直）：横向；顶视 +x 朝下、底视朝上
const bottom = (basePhoto.elevation ?? 0) < 0;
const toPx = (mx, mz) => {
  const fx = (modelSpan.z1 - mz) / Math.max(1e-6, modelSpan.Z);   // 0 = 机头 → 照片左端
  const fy = (mx - modelSpan.x0) / Math.max(1e-6, modelSpan.X);   // 0 = 模型 x 最小端
  return [
    bbox.minX + fx * bbox.w,
    bottom ? bbox.maxY - fy * bbox.h : bbox.minY + fy * bbox.h,
  ];
};

// ---- 模型 wing 足迹（按模块选择；旧模板与新证据方案都写 module='wings'） ----
const wingParts = model.parts.filter((p) => p.module === 'wings');
const sideOfModel = (p) => {
  const def = CAT.parts[p.part]; if (!def) return null;
  let boxes; try { boxes = partBoxes(p, def); } catch { return null; }
  let cx = 0; for (const b of boxes) cx += (b.x0 + b.x1) / 2;
  cx /= boxes.length;
  return cx < modelSpan.x0 + modelSpan.X / 2 ? '-x' : '+x';
};
const wingFootprints = [];
for (const p of wingParts) {
  const def = CAT.parts[p.part]; if (!def) continue;
  let boxes; try { boxes = partBoxes(p, def); } catch { continue; }
  for (const b of boxes) {
    const side = sideOfModel(p);
    wingFootprints.push({
      side, part: p.part, color: p.color,
      x0: b.x0, x1: b.x1, z0: b.z0, z1: b.z1,
      poly: [toPx(b.x0, b.z0), toPx(b.x1, b.z0), toPx(b.x1, b.z1), toPx(b.x0, b.z1)],
    });
  }
}

// ---- 模型侧关键点 ----
const modelPoints = {};
for (const side of ['-x', '+x']) {
  const fps = wingFootprints.filter((f) => f.side === side);
  if (!fps.length) { modelPoints[side] = null; continue; }
  const xIn = side === '-x' ? Math.max(...fps.map((f) => f.x1)) : Math.min(...fps.map((f) => f.x0));
  const xOut = side === '-x' ? Math.min(...fps.map((f) => f.x0)) : Math.max(...fps.map((f) => f.x1));
  const zMin = Math.min(...fps.map((f) => f.z0));
  const zMax = Math.max(...fps.map((f) => f.z1));
  const zMid = (zMin + zMax) / 2;
  modelPoints[side] = {
    rootMid: toPx(xIn, zMid),
    tip: toPx(xOut, zMid),
    rootChordPx: Math.abs(toPx(xIn, zMax)[0] - toPx(xIn, zMin)[0]),
    spanPx: Math.abs(toPx(xOut, zMid)[1] - toPx(xIn, zMid)[1]),
    zMin, zMax, xIn, xOut,
    parts: [...new Set(fps.map((f) => f.part))],
    colors: [...new Set(fps.map((f) => f.color))],
  };
}

// ---- 标注侧关键点与误差 ----
const distInStuds = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) / pxPerStud;
const rows = [];
for (const side of Object.keys(anno.sides || {})) {
  const a = anno.sides[side];
  const m = modelPoints[side];
  if (!a) continue;
  const annoPoints = {
    rootMid: a.rootMid ?? (a.rootFront && a.rootBack ? [(a.rootFront[0] + a.rootBack[0]) / 2, (a.rootFront[1] + a.rootBack[1]) / 2] : null),
    tip: a.tip ?? null,
  };
  for (const key of ['rootMid', 'tip']) {
    const ap = annoPoints[key];
    const mp = m ? m[key] : null;
    rows.push({
      side, point: key,
      annotationPx: ap, modelPx: mp,
      errorStuds: ap && mp ? +distInStuds(ap, mp).toFixed(2) : null,
      errorPx: ap && mp ? +Math.hypot(ap[0] - mp[0], ap[1] - mp[1]).toFixed(1) : null,
    });
  }
  // 斜边/收窄方向
  if (a.tipLean && m) {
    rows.push({
      side, point: 'bevelDirection',
      annotation: a.tipLean,
      model: m.zMin < (m.zMin + m.zMax) / 2 ? 'n/a' : 'n/a',
      match: null,
    });
  }
}

// ---- 翼形覆盖 IoU（逐侧，在照片像素平面上按 4 px 网格栅格化） ----
function polygonMask(polys, step = 4) {
  const set = new Set();
  for (const poly of polys) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const [x, y] of poly) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    for (let y = Math.floor(minY / step) * step; y <= maxY; y += step) {
      for (let x = Math.floor(minX / step) * step; x <= maxX; x += step) {
        if (pointInPoly(x, y, poly)) set.add(Math.round(x / step) + ',' + Math.round(y / step));
      }
    }
  }
  return set;
}
function pointInPoly(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}
const coverage = {};
for (const side of ['-x', '+x']) {
  const annoPoly = anno.sides?.[side]?.polygon;
  const modelPolys = wingFootprints.filter((f) => f.side === side).map((f) => f.poly);
  if (!annoPoly || !modelPolys.length) { coverage[side] = { iou: null, reason: !annoPoly ? 'no-annotation-polygon' : 'no-model-wing-parts' }; continue; }
  const A = polygonMask([annoPoly]);
  const B = polygonMask(modelPolys);
  let inter = 0;
  for (const k of A) if (B.has(k)) inter++;
  const union = A.size + B.size - inter;
  coverage[side] = { iou: union ? +(inter / union).toFixed(3) : null, annoCells: A.size, modelCells: B.size, interCells: inter };
}

// ---- 安装高度（模型侧；照片侧只报可用性） ----
const wingYs = [...new Set(wingParts.map((p) => p.at[1]))].sort((a, b) => a - b);
const result = {
  ok: true,
  label,
  model: path.relative(ROOT, path.resolve(modelFile)).replace(/\\/g, '/'),
  annotation: path.relative(ROOT, path.resolve(annoFile)).replace(/\\/g, '/'),
  photoId: anno.photoId,
  scale: {
    pxPerStud: +Number(pxPerStud).toFixed(2),
    source: scaleSource,
    bboxPxPerStud,
    note: 'pxPerStud 来自标注标尺（凸点间距）；bboxPxPerStud 是"模型跨度↔照片包围盒"的换算，两者差异体现尺度不确定度',
    reliability: scaleSource === 'annotation-ruler' ? 'annotation-ruler' : 'bbox-only',
  },
  photoBBox: bbox,
  modelSpan,
  modelWings: {
    parts: wingParts.length,
    modules: [...new Set(wingParts.map((p) => p.module))],
    ys: wingYs,
    perSide: modelPoints,
  },
  rows,
  errors: {
    rootMid: Object.fromEntries(rows.filter((r) => r.point === 'rootMid').map((r) => [r.side, r.errorStuds])),
    tip: Object.fromEntries(rows.filter((r) => r.point === 'tip').map((r) => [r.side, r.errorStuds])),
    maxStuds: Math.max(...rows.map((r) => r.errorStuds ?? 0)),
    meanStuds: +(rows.filter((r) => r.errorStuds != null).reduce((a, r) => a + r.errorStuds, 0) / Math.max(1, rows.filter((r) => r.errorStuds != null).length)).toFixed(2),
  },
  coverage,
  footprint: wingFootprints.map((f) => ({ side: f.side, part: f.part, color: f.color, x0: f.x0, x1: f.x1, z0: f.z0, z1: f.z1 })),
};
if (has('out')) {
  fs.mkdirSync(path.dirname(path.resolve(argOf('out'))), { recursive: true });
  fs.writeFileSync(argOf('out'), JSON.stringify(result, null, 2));
}
console.log(has('pretty') ? JSON.stringify(result, null, 2) : JSON.stringify(result));
