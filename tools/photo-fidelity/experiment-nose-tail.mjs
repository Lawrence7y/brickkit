#!/usr/bin/env node
/**
 * 右视「独立评价轮廓」对账 + 机头/机尾配对实验（第五轮）。
 *
 * 两个子命令：
 *   compare  —— 把**冻结的目视标注**与自动掩膜逐段对账（上/下沿偏差、漏/多覆盖面积、IoU），
 *               并统计两种自动提取方法（mask / solid）的分歧落在哪一段。
 *   groups   —— 生成 4 组配对候选（原始机身 / 只改机头 / 只改机尾 / 两端都改），
 *               保持 X、Z、整机最大高度、主翼、相机、投影一致，用 Builder 合法落盘，
 *               再按同一坐标系与冻结标注比对逐段指标。
 *
 * 用法：
 *   node tools/photo-fidelity/experiment-nose-tail.mjs compare \
 *     --photos out/photo-fidelity/baseline-local/photos.verified.json --dir "D:\bingdown\黄灰小飞船" \
 *     --annotation out/photo-fidelity/round5/annotation/right90-silhouette.annotation.json \
 *     --out out/photo-fidelity/round5/compare.json [--pretty]
 *
 *   node tools/photo-fidelity/experiment-nose-tail.mjs groups \
 *     --base out/photo-fidelity/round4/Y/y11/model.brick.json \
 *     --annotation out/photo-fidelity/round5/annotation/right90-silhouette.annotation.json \
 *     --out-dir out/photo-fidelity/round5/groups --nose-drop 4 --tail-drop 3 [--pretty]
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { extractPhotoMask } from '../../src/core/diff.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const cmd = argv[0];
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const writeJson = (target, obj) => {
  if (!target) return;
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(path.resolve(target), JSON.stringify(obj, null, 2));
};

const annotation = JSON.parse(fs.readFileSync(argOf('annotation'), 'utf8'));
const samples = annotation.samples;

/** 分段归属 */
function segOf(x) {
  for (const s of annotation.segments) if (x >= s.x0 && x < s.x1) return s.name;
  return x < annotation.segments[0].x1 ? 'nose' : 'tail';
}
/** 该 x 是否落在「不可判断」里 —— 落在里面的样本不计入边界偏差统计 */
function undecidableAt(x, y) {
  return (annotation.undecidable?.regions || []).some((r) => x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1);
}

// ------------------------------------------------------------------ compare
if (cmd === 'compare') {
  const photosFile = argOf('photos');
  const photoDir = argOf('dir');
  const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
  const p = set.photos.find((q) => q.id === annotation.photoId);
  const file = path.join(photoDir, p.file);
  const buf = fs.readFileSync(file);

  const variants = {};
  for (const [label, opts] of [['mask', {}], ['whiteRescue', { whiteRescue: true, symmetricRescue: true }]]) {
    const m = await extractPhotoMask(buf, { subject: p.subject ?? null, height: 512, ...opts });
    const sx = (p.width || m.w) / m.w, sy = (p.height || m.h) / m.h;
    const colTop = new Map(), colBot = new Map();
    for (let x = 0; x < m.w; x++) {
      for (let y = 0; y < m.h; y++) {
        if (!m.mask[y * m.w + x]) continue;
        if (!colTop.has(x)) colTop.set(x, y);
        colBot.set(x, y);
      }
    }
    const at = (X, want) => {
      const mx = Math.round(X / sx);
      const v = (want === 'top' ? colTop : colBot).get(mx);
      return v == null ? null : Math.round((v + (want === 'top' ? 0 : 1)) * sy);
    };
    variants[label] = { at, meta: { degraded: !!m.degraded, maskPath: m.maskPath, maskConfidence: m.maskConfidence } };
  }

  // solid 口径（与 refine-silhouette 同判据）
  const { data, info } = await sharp(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  const sTop = new Int32Array(W).fill(-1), sBot = new Int32Array(W).fill(-1);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) {
      const i = (y * W + x) * 4;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      if (!((mx - mn) >= 30 || mx <= 90)) continue;
      if (sTop[x] < 0) sTop[x] = y;
      sBot[x] = y;
    }
  }
  variants.solid = {
    at: (X, want) => { const v = (want === 'top' ? sTop : sBot)[Math.round(X)]; return v == null || v < 0 ? null : v; },
    meta: { maskPath: 'solid-criterion' },
  };

  const perSample = samples.map((s) => {
    const rec = { x: s.x, seg: segOf(s.x), annTop: s.top, annBottom: s.bottom, topClass: s.topClass };
    for (const [k, v] of Object.entries(variants)) {
      rec[k] = { top: v.at(s.x, 'top'), bottom: v.at(s.x, 'bottom') };
      rec[k].dTop = rec[k].top == null ? null : rec[k].top - s.top;      // 负 = 自动边界在标注之上（多覆盖）
      rec[k].dBottom = rec[k].bottom == null ? null : rec[k].bottom - s.bottom; // 正 = 自动边界在标注之下（多覆盖）
    }
    return rec;
  });

  // 逐段汇总
  const perSegment = {};
  for (const seg of annotation.segments) {
    const rows = perSample.filter((r) => r.seg === seg.name);
    const agg = (key, field) => {
      const vals = rows.map((r) => r[key]?.[field]).filter((v) => v != null);
      if (!vals.length) return null;
      return {
        n: vals.length,
        mean: +(vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(1),
        min: Math.min(...vals), max: Math.max(...vals),
        meanAbs: +(vals.reduce((a, b) => a + Math.abs(b), 0) / vals.length).toFixed(1),
      };
    };
    // 上/下沿偏差只统计「标注该处为 solid」的行，避免把不可判断处算进去
    const solidRows = rows.filter((r) => r.topClass === 'solid');
    const aggSolid = (key) => {
      const v = solidRows.map((r) => r[key]?.dTop).filter((x) => x != null);
      if (!v.length) return null;
      return { n: v.length, mean: +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1), meanAbs: +(v.reduce((a, b) => a + Math.abs(b), 0) / v.length).toFixed(1) };
    };
    perSegment[seg.name] = {
      xRange: [seg.x0, seg.x1],
      samples: rows.length,
      solidSamplesForTop: solidRows.length,
      maskTopVsAnnotation: aggSolid('mask'),
      solidTopVsAnnotation: aggSolid('solid'),
      maskBottomVsAnnotation: agg('mask', 'dBottom'),
      solidBottomVsAnnotation: agg('solid', 'dBottom'),
    };
  }

  // 两种自动口径之间的分歧（回答「86px 落在哪一段」）
  const disagreement = {};
  for (const seg of annotation.segments) {
    const rows = perSample.filter((r) => r.seg === seg.name);
    const d = rows.map((r) => (r.mask.top != null && r.solid.top != null) ? r.mask.top - r.solid.top : null).filter((v) => v != null);
    disagreement[seg.name] = d.length ? {
      n: d.length,
      mean: +(d.reduce((a, b) => a + b, 0) / d.length).toFixed(1),
      max: Math.max(...d), min: Math.min(...d),
    } : null;
  }

  const out = {
    photoId: annotation.photoId,
    annotationFrozenAt: annotation.frozenAt,
    maskMeta: variants.mask.meta,
    whiteRescueMeta: variants.whiteRescue.meta,
    perSample,
    perSegment,
    maskVsSolidDisagreement: disagreement,
    conclusion: {
      note: 'mask.automask 上沿与 solid 口径的差值集中在哪些段，就说明那段的自动提取不可靠',
    },
  };
  writeJson(argOf('out'), out);
  console.log(has('pretty') ? JSON.stringify(out, null, 2) : JSON.stringify(out));
  process.exit(0);
}

// ------------------------------------------------------------------- groups
if (cmd === 'groups') {
  const baseFile = argOf('base');
  const outDir = argOf('out-dir', 'out/photo-fidelity/round5/groups');
  const noseDrop = Number(argOf('nose-drop', 4));
  const tailDrop = Number(argOf('tail-drop', 3));
  const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'catalog/parts.json'), 'utf8')).parts;
  const base = JSON.parse(fs.readFileSync(baseFile, 'utf8'));

  const dimOf = (id) => {
    const e = catalog[String(id)];
    if (!e) return { w: 1, d: 1, h: 1 };
    const w = Array.isArray(e.size) ? e.size[0] : (e.w ?? 1);
    const d = Array.isArray(e.size) ? e.size[1] : (e.d ?? 1);
    return { w, d, h: e.h ?? (e.category === 'plate' ? 1 : 3) };
  };
  const box = (pt) => {
    const { w, d, h } = dimOf(pt.part);
    const rot = ((pt.rot ?? 0) % 360 + 360) % 360;
    const bw = (rot === 90 || rot === 270) ? d : w;
    const bd = (rot === 90 || rot === 270) ? w : d;
    const [x, y, z] = pt.at;
    return { x0: x, x1: x + bw, y0: y, y1: y + h, z0: z, z1: z + bd };
  };
  const boxes = base.parts.map((pt) => ({ pt, b: box(pt) }));
  const allY = boxes.flatMap((o) => [o.b.y0, o.b.y1]);
  const maxY = Math.max(...allY);
  const minY = Math.min(...allY);
  const allZ = boxes.flatMap((o) => [o.b.z0, o.b.z1]);
  const maxZ = Math.max(...allZ);
  const minZ = Math.min(...allZ);

  // 机头在 +z 端（front='+z'），机尾在 −z 端（背视图看到 z=0 端面）
  const noseBand = [maxZ - 4, maxZ];
  const tailBand = [minZ, minZ + 4];
  const inBand = (b, [lo, hi]) => b.z1 > lo && b.z0 < hi;
  const isUpper = (b) => b.y0 >= maxY - noseDrop;

  const keepers = {
    original: () => true,
    'nose-only': (o) => !(inBand(o.b, noseBand) && isUpper(o.b)),
    'tail-only': (o) => !(inBand(o.b, tailBand) && isUpper(o.b)),
    both: (o) => !((inBand(o.b, noseBand) || inBand(o.b, tailBand)) && isUpper(o.b)),
  };

  const results = {};
  for (const [label, keep] of Object.entries(keepers)) {
    const kept = boxes.filter(keep);
    const removed = boxes.filter((o) => !keep(o));
    const parts = kept.map((o) => o.pt);
    const model = { ...base, parts };
    const dir = path.join(outDir, label);
    fs.mkdirSync(dir, { recursive: true });
    const modelFile = path.join(dir, 'model.brick.json');
    fs.writeFileSync(modelFile, JSON.stringify(model, null, 2));
    // 侧视轮廓（z, y 占用）—— 与相机无关，直接由零件包围盒得到
    const occ = [];
    const gy = Math.ceil(maxY - minY), gz = Math.ceil(maxZ - minZ);
    for (let z = 0; z < gz; z++) {
      let top = null, bottom = null;
      for (const o of kept) {
        if (!(o.b.z1 > minZ + z && o.b.z0 < minZ + z + 1)) continue;
        if (top == null || o.b.y1 > top) top = o.b.y1;
        if (bottom == null || o.b.y0 < bottom) bottom = o.b.y0;
      }
      occ.push({ z: minZ + z, top, bottom });
    }
    results[label] = {
      label,
      modelFile: modelFile.replace(/\\/g, '/'),
      parts: parts.length,
      removedParts: removed.length,
      removedIds: removed.map((o) => o.pt.id),
      maxYPlates: maxY,
      zRange: [minZ, maxZ],
      silhouette: occ,
    };
    console.log('[' + label + '] parts', parts.length, 'removed', removed.length, '-> ' + modelFile);
  }
  const out = {
    base: baseFile.replace(/\\/g, '/'),
    baseParts: base.parts.length,
    maxYPlates: maxY,
    noseBand, tailBand, noseDrop, tailDrop,
    note: '机头在 +z 端、机尾在 −z 端（front=+z，背视图看到 z=0 端面）',
    groups: results,
  };
  writeJson(path.join(outDir, 'groups.json'), out);
  console.log(has('pretty') ? JSON.stringify(out, null, 2) : JSON.stringify(out));
  process.exit(0);
}

console.error('未知子命令：' + cmd + '（可用 compare / groups）');
process.exit(2);
