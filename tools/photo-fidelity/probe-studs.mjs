// 凸点检测探针：在真实顶视图上找凸点、拟合格点阵列，并输出叠图供肉眼核对。
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { detectStudCenters, fitLattice } from './lib/lattice.mjs';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const photo = process.argv[2] || 'D:/bingdown/黄灰小飞船/微信图片_20261118184032_382_19.jpg';
const outDir = process.argv[3] || path.join(ROOT, 'out/photo-fidelity/round2/calib');
fs.mkdirSync(outDir, { recursive: true });

const { data, info } = await sharp(photo).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const decoded = { rgba: data, width: info.width, height: info.height };

// 机身黄色条带（顶视）：由 round2 的放大图读出，避开两侧白翼
const region = { x0: 690, y0: 560, x1: 1010, y1: 760 };
const pts = detectStudCenters(decoded, region, { minRadius: 9, maxRadius: 20, minScore: 5 });
const fit = fitLattice(pts, {});

const overlay = [];
for (const p of pts) {
  overlay.push(`<circle cx="${p.x}" cy="${p.y}" r="5" fill="none" stroke="#dc2626" stroke-width="1.6"/>`);
}
if (fit.ok) {
  // 画出拟合格线（用拟合基向量外推）
  for (let i = -2; i <= 12; i++) {
    const a = { x: fit.origin.x + i * fit.U.x - 3 * fit.V.x, y: fit.origin.y + i * fit.U.y - 3 * fit.V.y };
    const b = { x: fit.origin.x + i * fit.U.x + 5 * fit.V.x, y: fit.origin.y + i * fit.U.y + 5 * fit.V.y };
    overlay.push(`<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="rgba(22,163,74,0.55)" stroke-width="1"/>`);
  }
  for (let j = -3; j <= 5; j++) {
    const a = { x: fit.origin.x - 2 * fit.U.x + j * fit.V.x, y: fit.origin.y - 2 * fit.U.y + j * fit.V.y };
    const b = { x: fit.origin.x + 12 * fit.U.x + j * fit.V.x, y: fit.origin.y + 12 * fit.U.y + j * fit.V.y };
    overlay.push(`<line x1="${a.x}" y1="${a.y}" x2="${b.x}" y2="${b.y}" stroke="rgba(22,163,74,0.55)" stroke-width="1"/>`);
  }
}
const svg = `<svg width="${info.width}" height="${info.height}" xmlns="http://www.w3.org/2000/svg">${overlay.join('')}</svg>`;
await sharp(photo).composite([{ input: Buffer.from(svg), top: 0, left: 0 }]).png().toFile(path.join(outDir, 'studs-overlay.png'));

const report = {
  region,
  detected: pts.length,
  points: pts.slice(0, 40),
  fit: fit.ok ? {
    ok: true, pitchU: fit.pitchU, pitchV: fit.pitchV, angleDeg: fit.angleDeg,
    count: fit.count, rmsPx: fit.rmsPx, maxPx: fit.maxPx, origin: fit.origin,
    worst: fit.residualPerPoint.slice().sort((a, b) => b.residualPx - a.residualPx).slice(0, 6),
  } : fit,
};
fs.writeFileSync(path.join(outDir, 'studs-report.json'), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2).slice(0, 2500));
