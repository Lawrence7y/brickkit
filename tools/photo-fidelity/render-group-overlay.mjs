import fs from 'node:fs';
import sharp from 'sharp';

const ann = JSON.parse(fs.readFileSync('out/photo-fidelity/round5/annotation/right90-silhouette.annotation.json', 'utf8'));
const G = JSON.parse(fs.readFileSync('out/photo-fidelity/round5/groups/groups.json', 'utf8')).groups;
let cal = { sc: 32.25, off: -60 };
try { cal = JSON.parse(fs.readFileSync('out/photo-fidelity/round5/groups/per-segment.json', 'utf8')).calibration; } catch {}

const zMax = 15, xNose = 62, xTail = 1560;
const yBottom = Math.max(...ann.samples.map((s) => s.bottom));
const xOfZ = (z) => xTail - (z / zMax) * (xTail - xNose);
const yOfTop = (z, grp) => {
  const s = grp.silhouette[Math.min(grp.silhouette.length - 1, Math.max(0, Math.round(z)))];
  return s.top == null ? null : yBottom - s.top * cal.sc - cal.off;
};

// 裁剪原点到 (60,330)，SVG 坐标 = 原图坐标 − (60,330)
const OX = 60, OY = 330;
const p = (x, y) => `${Math.round(x - OX)},${Math.round(y - OY)}`;

let svg = '';
svg += `<polyline points="${ann.samples.map((s) => p(s.x, s.top)).join(' ')}" fill="none" stroke="#2563eb" stroke-width="3"/>`;
svg += `<polyline points="${ann.samples.map((s) => p(s.x, s.bottom)).join(' ')}" fill="none" stroke="#2563eb" stroke-width="3" stroke-dasharray="9 6"/>`;

const cols = { original: '#f59e0b', 'nose-only': '#16a34a', both: '#7c3aed' };
for (const [k, col] of Object.entries(cols)) {
  const pts = [];
  for (let z = 0; z <= zMax; z += 0.25) {
    const y = yOfTop(z, G[k]);
    if (y != null) pts.push(p(xOfZ(z), y));
  }
  svg += `<polyline points="${pts.join(' ')}" fill="none" stroke="${col}" stroke-width="2.4"/>`;
}
svg += `<rect x="8" y="440" width="1080" height="120" fill="white" opacity="0.88" stroke="#94a3b8"/>`;
const legend = [
  ['#2563eb', '蓝实线 = 冻结目视上沿标注；蓝虚线 = 下沿标注'],
  ['#f59e0b', '橙 = 原始机身 99 件（Y=11）'],
  ['#16a34a', '绿 = 只改机头 92 件'],
  ['#7c3aed', '紫 = 两端都改 87 件'],
];
legend.forEach(([c, t], i) => {
  svg += `<text x="18" y="${462 + i * 26}" font-size="19" font-family="monospace" fill="${c}">${t}</text>`;
});

const out = 'out/photo-fidelity/round5/anno/group-overlay-right90.png';
await sharp('D:/bingdown/黄灰小飞船/微信图片_20261118184032_383_19.jpg')
  .extract({ left: OX, top: OY, width: 1520, height: 600 })
  .composite([{ input: Buffer.from(`<svg width="1520" height="600" xmlns="http://www.w3.org/2000/svg">${svg}</svg>`), top: 0, left: 0 }])
  .png()
  .toFile(out);
console.log(JSON.stringify({ ok: true, out, calibration: cal }));
