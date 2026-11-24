#!/usr/bin/env node
/**
 * 主翼证据探针：直接跑 extractWingEvidence 并把关键量打印成表，便于对着原图核对。
 *
 * 用法：
 *   node tools/photo-fidelity/wing-evidence.mjs --photos <photos.json> --dir <照片目录> \
 *     [--dims 13x22x15] [--white-rescue] [--json out/evidence.json] [--pretty]
 *
 * dims 省略时用「按包围盒比例反解」的粗估，仅用于把像素换算成格；
 * 正式规划路径里 dims 来自 diagnoseConversion 的 solvedDimensions。
 */
import fs from 'node:fs';
import path from 'node:path';
import { mergeCatalogParts } from '../../src/core/core.js';
import { extractWingEvidence } from '../../src/core/convert/wing-evidence.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const photosFile = argOf('photos');
const photoDir = argOf('dir');
if (!photosFile || !photoDir) {
  console.error('用法：node tools/photo-fidelity/wing-evidence.mjs --photos <photos.json> --dir <照片目录> [--dims WxDxH]');
  process.exit(2);
}
const dimsArg = String(argOf('dims', '13x22x15')).split(/[x×,]/).map(Number);
const dims = { xStuds: dimsArg[0] || 13, zStuds: dimsArg[1] || 22, yPlates: dimsArg[2] || 15 };

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const catalog = {
  parts: mergeCatalogParts(
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'parts-ldraw.json'), 'utf8')).parts || {},
    JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'parts.json'), 'utf8')).parts || {},
  ),
  colors: JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog', 'colors.json'), 'utf8')).colors || {},
};
const photoSet = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const ev = await extractWingEvidence({
  photoSet, photoDir, dims, catalog,
  opts: { whiteRescue: has('white-rescue') },
});
if (has('json')) {
  fs.mkdirSync(path.dirname(path.resolve(argOf('json'))), { recursive: true });
  fs.writeFileSync(argOf('json'), JSON.stringify(ev, null, 2));
}
if (has('boxes-out')) {
  // 把「机身带 / 每例外伸区（按 along 区间 × 横向外伸）」换算回**原图像素**，供 annotate-preview --boxes 叠图核对。
  const sx = (ev.dims && 1) || 1;
  const boxes = [];
  const photoMeta = new Map((photoSet.photos || []).map((p) => [p.id, p]));
  for (const p of ev.perPhoto || []) {
    const meta = photoMeta.get(p.id);
    if (!meta) continue;
    const ph = ev.planPhotos.find((x) => x.id === p.id);
    if (!ph || !ph.usable) continue;
    const sc = { x: (meta.width || 0) / (ph.maskSize?.[0] || 0), y: (meta.height || 0) / (ph.maskSize?.[1] || 0) };
    const kx = sc.x || 2.5, ky = sc.y || 2.5;
    const box = ph.boxPx;
    if (box) {
      boxes.push({
        x: +(box.minX * kx).toFixed(0), y: +(box.minY * ky).toFixed(0),
        w: +(box.w * kx).toFixed(0), h: +(box.h * ky).toFixed(0),
        label: `${p.id} silhouette`, color: '#64748b',
      });
    }
    for (const o of ph.outliers || []) {
      // 外伸区的 along 区间 × 横向（从 center±bodyHalf 到 center±(bodyHalf+maxExt)）
      const a0 = box[ph.lateral === 'x' ? 'minX' : 'minY'] + 0; // 占位，真实计算见下
      const alongAxis = p.sides && Object.values(p.sides)[0] ? (ph.along || 'x') : 'x';
      const lateralAxis = alongAxis === 'x' ? 'y' : 'x';
      const alongStart = alongAxis === 'x' ? box.minX : box.minY;
      const latCenter = (lateralAxis === 'x' ? (box.minX + box.maxX) / 2 : (box.minY + box.maxY) / 2);
      const bodyHalf = ph.bodyHalfPx || 0;
      const sign = o.side === '+' ? 1 : -1;
      const alongFrom = alongStart + o.from;
      const alongTo = alongStart + o.to + 1;
      const latA = latCenter + sign * bodyHalf;
      const latB = latCenter + sign * (bodyHalf + o.maxExt);
      const rect = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
      if (alongAxis === 'x') { rect.minX = alongFrom; rect.maxX = alongTo; } else { rect.minY = alongFrom; rect.maxY = alongTo; }
      if (lateralAxis === 'x') { rect.minX = Math.min(latA, latB); rect.maxX = Math.max(latA, latB); } else { rect.minY = Math.min(latA, latB); rect.maxY = Math.max(latA, latB); }
      boxes.push({
        x: +(rect.minX * kx).toFixed(0), y: +(rect.minY * ky).toFixed(0),
        w: +((rect.maxX - rect.minX) * kx).toFixed(0), h: +((rect.maxY - rect.minY) * ky).toFixed(0),
        label: `${p.id} ${o.side} taper=${o.taperRatio ?? 'n/a'} slant=${o.hasSlantEdge}`,
        color: o.hasSlantEdge ? '#16a34a' : '#dc2626',
      });
    }
  }
  fs.mkdirSync(path.dirname(path.resolve(argOf('boxes-out'))), { recursive: true });
  fs.writeFileSync(argOf('boxes-out'), JSON.stringify(boxes, null, 2));
}
const pretty = {
  ok: ev.ok,
  scale: ev.scale,
  planPhotos: (ev.planPhotos || []).map((p) => ({ id: p.id, usable: p.usable, reason: p.reason, maskPath: p.maskPath, rescueUsed: p.rescueUsed, fgRatio: p.fgRatio, degraded: p.degraded, box: p.boxPx, bodyHalfPx: p.bodyHalfPx, outliers: p.outliers })),
  sides: ev.sides,
  chosen: ev.chosen,
  requiredSpanStuds: ev.requiredSpanStuds,
  minXStuds: ev.minXStuds,
  warnings: ev.warnings,
};
console.log(has('pretty') ? JSON.stringify(pretty, null, 2) : JSON.stringify(pretty));
