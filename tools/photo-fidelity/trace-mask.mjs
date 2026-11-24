#!/usr/bin/env node
/**
 * 掩膜漏检追踪（第六轮）：把「哪个阶段把暗件判成背景」逐点钉死。
 *
 * 沿 extractPhotoMask → subjectMask → 框边洪泛 → 孔洞剥离 → 形态学重开 → 可选白底修复，
 * 对指定的原图坐标记录：Lab、到最近背景基准簇的距离、阴影判据、以及每一步的掩膜值。
 *
 * 用法：
 *   node tools/photo-fidelity/trace-mask.mjs --photos <photos.json> --dir <照片目录> \
 *     --photo right_90 --points points.json [--white-rescue] [--out out.json] [--pretty]
 *
 * points.json: [{ "x":1200, "y":700, "label":"blackBody", "expect":"fg" }, ...]
 *   坐标为**原图像素**；工具内部按工作分辨率换算。
 */
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask } from '../../src/core/diff.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);

const photosFile = argOf('photos');
const photoDir = argOf('dir');
const photoId = argOf('photo');
const pointsFile = argOf('points');
if (!photosFile || !photoDir || !photoId || !pointsFile) {
  console.error('用法：node tools/photo-fidelity/trace-mask.mjs --photos <photos.json> --dir <dir> --photo right_90 --points points.json');
  process.exit(2);
}
const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const p = set.photos.find((q) => q.id === photoId);
if (!p) { console.error('找不到照片 ' + photoId); process.exit(2); }
const buf = fs.readFileSync(path.join(photoDir, p.file));
const pts = JSON.parse(fs.readFileSync(pointsFile, 'utf8'));

// 先跑一次拿到工作分辨率，再把原图坐标换算到工作坐标；然后带 trace 重跑
const probe = await extractPhotoMask(buf, { subject: p.subject ?? null, height: 512, whiteRescue: has('white-rescue'), symmetricRescue: has('white-rescue') });
const sx = probe.w / p.width, sy = probe.h / p.height;
const trace = {
  points: pts.map((q) => ({ x: q.x * sx, y: q.y * sy, label: q.label, srcX: q.x, srcY: q.y, expect: q.expect })),
};
const res = await extractPhotoMask(buf, {
  subject: p.subject ?? null, height: 512, trace,
  whiteRescue: has('white-rescue'), symmetricRescue: has('white-rescue'),
});

const mt = res.maskTrace || { iterations: [] };
const accepted = mt.acceptedTol;
const pick = accepted != null
  ? mt.iterations.find((it) => it.tol === accepted)
  : mt.iterations[mt.iterations.length - 1];

// 最终掩膜（含白底修复后）在这些点的取值
const finalAt = (X, Y) => {
  const x = Math.min(res.w - 1, Math.max(0, Math.round(X * sx)));
  const y = Math.min(res.h - 1, Math.max(0, Math.round(Y * sy)));
  return res.mask[y * res.w + x] ? 1 : 0;
};

const rows = pts.map((q, k) => {
  const it = pick?.points?.[k] || null;
  return {
    label: q.label,
    src: [q.x, q.y],
    work: [Math.round(q.x * sx), Math.round(q.y * sy)],
    expect: q.expect ?? null,
    lab: it?.lab ?? null,
    distToBgRef: it?.distToBgRef ?? null,
    inRect: it?.inRect ?? null,
    shadowedBg: it?.shadowedBg ?? null,
    fgAfterFlood: it?.fgAfterFlood ?? null,
    fgPreHole: it?.fgPreHole ?? null,
    fgPostHole: it?.fgPostHole ?? null,
    fgFinal: it?.fgFinal ?? null,
    finalMaskWithRescue: finalAt(q.x, q.y),
    ok: q.expect == null ? null : (q.expect === 'fg' ? finalAt(q.x, q.y) === 1 : finalAt(q.x, q.y) === 0),
  };
});

const out = {
  photoId,
  file: p.file,
  srcSize: [p.width, p.height],
  workSize: [res.w, res.h],
  scaleToWork: [+sx.toFixed(6), +sy.toFixed(6)],
  subjectNorm: p.subject,
  subjectRectWork: mt.rect ?? res.subject ?? null,
  maskPath: res.maskPath,
  degraded: !!res.degraded,
  acceptedTol: accepted,
  tolUsed: res.tol ?? null,
  tolSweep: mt.iterations.map((it) => ({ tol: it.tol, refCount: it.refCount, fill: it.fill, major: it.major })),
  bgRefsUsed: pick?.refs ?? [],
  rescue: mt.rescue ?? null,
  rescuePoints: mt.rescuePoints ?? null,
  rows,
  summary: { n: rows.length, graded: rows.filter((r) => r.ok != null).length, okCount: rows.filter((r) => r.ok === true).length },
};

const target = argOf('out');
if (target) {
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(path.resolve(target), JSON.stringify(out, null, 2));
}
console.log(has('pretty') ? JSON.stringify(out, null, 2) : JSON.stringify(out));
