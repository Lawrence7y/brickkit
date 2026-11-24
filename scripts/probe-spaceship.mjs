import fs from 'node:fs';
import sharp from 'sharp';
import { samplePhotoColor, estimateWhiteBalanceGains } from '../src/core/sample-color.js';

const DIR = 'D:/bingdown/黄灰小飞船';
const FILES = {
  front_0: '微信图片_20261118184035_386_19.jpg',
  right_90: '微信图片_20261118184032_383_19.jpg',
  back_180: '微信图片_20261118184033_384_19.jpg',
  left_270: '微信图片_20261118184034_385_19.jpg',
  top_88: '微信图片_20261118184032_382_19.jpg',
  bottom_88: '微信图片_20261118184036_387_19.jpg',
};

async function load(id) {
  const { data, info } = await sharp(`${DIR}/${FILES[id]}`).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const rgba = new Uint8Array(data);
  const gains = estimateWhiteBalanceGains(rgba, info.width, info.height, { x: 100, y: 100, w: 200, h: 200 });
  return { rgba, w: info.width, h: info.height, gains: gains.gains || gains };
}

function cls(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (mx - mn < 32) {
    if (lum > 200) return '.';
    if (lum > 140) return 'W';
    if (lum > 70) return 'g';
    return 'K';
  }
  if (b > r + 15) return 'B';
  if (r > 120 && g < 95 && b < 95) return 'R';
  if (r > 140 && g > 95 && b < 110 && r - b > 70) return 'Y';
  return '?';
}

const mode = process.argv[2] || 'map';
if (mode === 'map') {
  for (const id of (process.argv[3] ? [process.argv[3]] : ['top_88', 'back_180', 'right_90'])) {
    const { rgba, w, h, gains } = await load(id);
    const [gr, gg, gb] = gains;
    const COLS = 60, ROWS = 40;
    console.log(`== ${id} ${w}x${h} gains=${gains.map(v => v.toFixed(2))} cell=${(w / COLS).toFixed(1)}x${(h / ROWS).toFixed(1)}`);
    let out = '    ' + Array.from({ length: COLS }, (_, i) => (i % 10 === 0 ? String(i / 10) : ' ')).join('') + '\n';
    for (let ry = 0; ry < ROWS; ry++) {
      let line = String(ry).padStart(3) + ' ';
      for (let cx = 0; cx < COLS; cx++) {
        const x0 = Math.floor(cx * w / COLS), x1 = Math.floor((cx + 1) * w / COLS);
        const y0 = Math.floor(ry * h / ROWS), y1 = Math.floor((ry + 1) * h / ROWS);
        const cnt = {};
        for (let y = y0; y < y1; y += 3) for (let x = x0; x < x1; x += 3) {
          const i = (y * w + x) * 4;
          const c = cls(Math.min(255, rgba[i] * gr), Math.min(255, rgba[i + 1] * gg), Math.min(255, rgba[i + 2] * gb));
          cnt[c] = (cnt[c] || 0) + 1;
        }
        line += Object.entries(cnt).sort((a, b) => b[1] - a[1])[0][0];
      }
      out += line + '\n';
    }
    console.log(out);
  }
} else if (mode === 'sample') {
  const id = process.argv[3];
  const { rgba, w, h, gains } = await load(id);
  for (const spec of process.argv.slice(4)) {
    const [x, y, rw, rh] = spec.split(',').map(Number);
    const res = await samplePhotoColor({ rgba, w, h, rect: [x, y, rw, rh], wbRect: [100, 100, 200, 200], topK: 3 });
    console.log(spec, '->', res.srgb, res.topMatches.map(m => `${m.color}:${m.zh}:dE${m.deltaE.toFixed(1)}`).join(' | '));
  }
}