#!/usr/bin/env node
/**
 * 主翼证据的机位传递对照（第八轮）：同一张顶/底视照片，
 * 在「不传 elevation（缺省 null → 被判平视）」与「传真实 elevation」两种参数下，
 * 实际掩膜摘要的差异，以及飞行到 wing-evidence 结果上的差异。
 *
 * 用法：
 *   node tools/photo-fidelity/wing-evidence-elevation-probe.mjs \
 *     --photos <photos.json> --dir <照片目录> [--out out.json] [--pretty]
 */
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask } from '../../src/core/diff.js';
import { extractWingEvidence } from '../../src/core/convert/wing-evidence.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const photosFile = argOf('photos');
const photoDir = argOf('dir');
if (!photosFile || !photoDir) {
  console.error('用法：node tools/photo-fidelity/wing-evidence-elevation-probe.mjs --photos <photos.json> --dir <dir>');
  process.exit(2);
}
const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const planPhotos = set.photos.filter((p) => Math.abs(p.elevation ?? 0) >= 70);

const perPhoto = [];
for (const p of planPhotos) {
  const buf = fs.readFileSync(path.join(photoDir, p.file));
  const base = { subject: p.subject ?? null, foregroundMask: p.foregroundMask ?? null, dir: photoDir };
  const noEl = await extractPhotoMask(buf, { ...base });                       // 修复前：省略 elevation
  const withEl = await extractPhotoMask(buf, { ...base, elevation: p.elevation ?? null }); // 修复后
  const noElRescue = await extractPhotoMask(buf, { ...base, whiteRescue: true, symmetricRescue: true });
  const withElRescue = await extractPhotoMask(buf, { ...base, elevation: p.elevation ?? null, whiteRescue: true, symmetricRescue: true });
  const pick = (m) => m.maskDigest ? {
    sha1: m.maskDigest.maskSha1, fg: m.maskDigest.fgCount, maskPath: m.maskPath, degraded: !!m.degraded,
  } : { sha1: null, fg: null, maskPath: m.maskPath, degraded: !!m.degraded };
  perPhoto.push({
    photoId: p.id, elevation: p.elevation,
    base: { before: pick(noEl), after: pick(withEl), identical: pick(noEl).sha1 === pick(withEl).sha1 },
    rescue: { before: pick(noElRescue), after: pick(withElRescue), identical: pick(noElRescue).sha1 === pick(withElRescue).sha1 },
  });
}

// 端到端：修复前后 extractWingEvidence 的结果差异（用临时降级开关模拟 before 不可行，
// 因此这里报告 after 的实际取值，并在报告中与上一轮的落档值对照）
const dims = { xStuds: 13, zStuds: 15, yPlates: 15 };
const cat = JSON.parse(fs.readFileSync(new URL('../../catalog/parts.json', import.meta.url), 'utf8'));
const ev = await extractWingEvidence({ photoSet: set, photoDir, dims, catalog: cat, opts: { whiteRescue: true } });

const summary = {
  photos: perPhoto.map((r) => ({
    photoId: r.photoId, elevation: r.elevation,
    baseBefore: r.base.before.maskPath, baseAfter: r.base.after.maskPath,
    baseFgBefore: r.base.before.fg, baseFgAfter: r.base.after.fg, baseIdentical: r.base.identical,
    rescueBefore: r.rescue.before.maskPath, rescueAfter: r.rescue.after.maskPath,
    rescueFgBefore: r.rescue.before.fg, rescueFgAfter: r.rescue.after.fg, rescueIdentical: r.rescue.identical,
  })),
  wingEvidence: {
    ok: !!ev.ok,
    reason: ev.reason ?? null,
    warnings: ev.warnings ?? [],
    chosen: Object.fromEntries(Object.entries(ev.chosen || {}).map(([k, v]) => [k, {
      photoId: v.photoId, part: v.part, spanStuds: v.spanStuds, chordStuds: v.chordStuds, tipLeans: v.tipLeans,
    }])),
    sides: Object.fromEntries(Object.entries(ev.sides || {}).map(([k, v]) => [k, {
      spanStuds: v.spanStuds ?? null, chordStuds: v.chordStuds ?? null, hasSlantEdge: v.hasSlantEdge ?? null,
    }])),
  },
};

const target = argOf('out');
if (target) {
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  fs.writeFileSync(path.resolve(target), JSON.stringify({ ...summary, perPhoto }, null, 2));
}
console.log(has('pretty') ? JSON.stringify(summary, null, 2) : JSON.stringify(summary));
