#!/usr/bin/env node
/**
 * 掩膜质量评估（第六轮）：在**同一照片、同一分辨率、同一有效区域**上，
 * 报告暗实体召回、暗背景/阴影误纳、真实孔洞保留，以及机头/中段/机尾上下边界误差。
 *
 * 该工具只读掩膜，不参与打分。开发样本与留出样本分别输出。
 *
 * 用法：
 *   node tools/photo-fidelity/mask-eval.mjs --samples out/photo-fidelity/round6/mask-eval-samples.json \
 *     --photos out/photo-fidelity/baseline-local/photos.verified.json --dir <照片目录> \
 *     --label before|after [--out out.json] [--overlay out.png] [--pretty]
 */
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { extractPhotoMask } from '../../src/core/diff.js';

const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);
const samplesFile = argOf('samples');
const photosFile = argOf('photos');
const photoDir = argOf('dir');
const label = argOf('label', 'current');
if (!samplesFile || !photosFile || !photoDir) {
  console.error('用法：node tools/photo-fidelity/mask-eval.mjs --samples <json> --photos <json> --dir <dir> --label before|after');
  process.exit(2);
}
const S = JSON.parse(fs.readFileSync(samplesFile, 'utf8'));
const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
const byId = new Map(set.photos.map((p) => [p.id, p]));
const H = S.workingResolution?.height ?? 512;

function inUnknown(list, x, y) {
  return (list || []).some((u) => x >= u.x0 && x <= u.x1 && y >= u.y0 && y <= u.y1);
}

async function evalPhoto(spec) {
  const p = byId.get(spec.photoId);
  const buf = fs.readFileSync(path.join(photoDir, p.file));
  const res = await extractPhotoMask(buf, { subject: p.subject ?? null, height: H });
  const sx = res.w / p.width, sy = res.h / p.height;
  const at = (X, Y) => {
    const x = Math.min(res.w - 1, Math.max(0, Math.round(X * sx)));
    const y = Math.min(res.h - 1, Math.max(0, Math.round(Y * sy)));
    return res.mask[y * res.w + x] ? 1 : 0;
  };
  const rows = (spec.points || []).map((q) => {
    const excluded = q.review !== 'pixel' || inUnknown(spec.unknown, q.x, q.y);
    const v = at(q.x, q.y);
    return {
      id: q.id, x: q.x, y: q.y, class: q.class, expect: q.expect,
      mask: v, excluded,
      hit: excluded ? null : (q.expect === 'fg' ? v === 1 : v === 0),
    };
  });
  const graded = rows.filter((r) => !r.excluded);
  const group = (cls) => graded.filter((r) => r.class === cls);
  const rate = (arr, want) => arr.length ? +(arr.filter((r) => r.mask === want).length / arr.length).toFixed(4) : null;
  const metrics = {
    darkRecall: rate(group('dark'), 1),
    lightRecall: rate(group('light'), 1),
    solidRecall: rate(group('solid'), 1),
    bgFalseInclusion: rate(group('bgDark'), 1),
    shadowFalseInclusion: rate(group('shadow'), 1),
    falseInclusion: (() => {
      const g = [...group('bgDark'), ...group('shadow')];
      return g.length ? +(g.filter((r) => r.mask === 1).length / g.length).toFixed(4) : null;
    })(),
    counts: {
      dark: group('dark').length, light: group('light').length, solid: group('solid').length,
      bgDark: group('bgDark').length, shadow: group('shadow').length,
      excluded: rows.filter((r) => r.excluded).length, total: rows.length,
    },
    overallAccuracy: graded.length ? +(graded.filter((r) => r.hit).length / graded.length).toFixed(4) : null,
  };
  return { photoId: spec.photoId, maskPath: res.maskPath, degraded: !!res.degraded, tol: res.tol ?? null, metrics, rows, w: res.w, h: res.h, sx, sy, mask: res.mask };
}

const dev = await evalPhoto(S.devSamples);
const ho = await evalPhoto(S.holdoutSamples);

const report = {
  label,
  samplesFrozenAt: S.frozenAt,
  workingHeight: H,
  dev: { photoId: dev.photoId, maskPath: dev.maskPath, degraded: dev.degraded, tol: dev.tol, metrics: dev.metrics, failures: dev.rows.filter((r) => r.hit === false) },
  holdout: { photoId: ho.photoId, maskPath: ho.maskPath, degraded: ho.degraded, tol: ho.tol, metrics: ho.metrics, failures: ho.rows.filter((r) => r.hit === false) },
};

// 叠图：找回的暗件（绿）/ 仍漏（红）/ 新增背景误报（洋红）
if (argOf('overlay')) {
  const p = byId.get(dev.photoId);
  const buf = fs.readFileSync(path.join(photoDir, p.file));
  const parts = [];
  for (const r of dev.rows) {
    const col = r.excluded ? '#94a3b8'
      : (r.expect === 'fg' ? (r.mask === 1 ? '#16a34a' : '#dc2626')
        : (r.mask === 1 ? '#db2777' : '#0ea5e9'));
    parts.push(`<circle cx="${r.x}" cy="${r.y}" r="16" fill="none" stroke="${col}" stroke-width="5"/>`);
    parts.push(`<text x="${r.x + 20}" y="${r.y + 6}" font-size="17" font-family="monospace" fill="${col}" stroke="#fff" stroke-width="3" paint-order="stroke">${r.id}</text>`);
  }
  // 掩膜外轮廓
  for (let x = 0; x < dev.w; x++) {
    let t = -1, b = -1;
    for (let y = 0; y < dev.h; y++) { if (dev.mask[y * dev.w + x]) { if (t < 0) t = y; b = y; } }
    if (t < 0) continue;
    const X = Math.round(x / dev.sx), Yt = Math.round(t / dev.sy), Yb = Math.round(b / dev.sy);
    parts.push(`<circle cx="${X}" cy="${Yt}" r="1.6" fill="#f59e0b"/>`);
    parts.push(`<circle cx="${X}" cy="${Yb}" r="1.6" fill="#f59e0b"/>`);
  }
  parts.push(`<rect x="12" y="40" width="760" height="132" fill="white" opacity="0.9" stroke="#94a3b8"/>`);
  const leg = [
    ['#16a34a', '绿色圈 = 应为前景且已在前景（正确找回）'],
    ['#dc2626', '红色圈 = 应为前景但仍在背景（漏检）'],
    ['#0ea5e9', '蓝色圈 = 应为背景且正确排除'],
    ['#db2777', '洋红圈 = 应为背景却被纳入（误报）'],
    ['#f59e0b', '橙点 = 掩膜上下沿'],
  ];
  leg.forEach(([c, t], i) => { parts.push(`<text x="22" y="${66 + i * 24}" font-size="17" font-family="monospace" fill="${c}">${t}</text>`); });
  const svg = `<svg width="${p.width}" height="${p.height}" xmlns="http://www.w3.org/2000/svg">${parts.join('')}</svg>`;
  const outPng = argOf('overlay');
  fs.mkdirSync(path.dirname(path.resolve(outPng)), { recursive: true });
  fs.writeFileSync(outPng, await sharp(buf).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).png().toBuffer());
  report.overlay = outPng.replace(/\\/g, '/');
}

const target = argOf('out');
if (target) {
  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  const slim = JSON.parse(JSON.stringify(report));
  fs.writeFileSync(path.resolve(target), JSON.stringify(slim, null, 2));
}
console.log(has('pretty') ? JSON.stringify(report, null, 2) : JSON.stringify(report));
