// 照片测量探针：把「目测数数 / 估颜色 / 判姿态」变成可复核的数字与标注图。
// 设计原则：只给出测量结果、候选与置信度，不替 Harness 做零件识别；每条结论都落一张标注图供目视复核。
//
//   node tools/photo-probe.mjs color   <photo> --rect x,y,w,h [--roll 90] [--top 3]
//       取区域平均色（Lab 中位数），返回目录里最近的 N 个 LDraw 颜色与 ΔE。ΔE<6 可信，>12 说明光照/白平衡偏移大，需换参照区。
//   node tools/photo-probe.mjs profile <photo> --rect x,y,w,h --axis y|x [--roll 90] [--out out/profile.png]
//       沿轴向做颜色剖面，给出两条独立估计：① 色差边界数（分段数）② 自相关周期（段数 = 长度 / 周期）。
//       两者一致才算「数得稳」；不一致时如实报 agree:false，Harness 必须看标注图自行裁决，禁止取其一当真值。
//   node tools/photo-probe.mjs orient  --photos <photos.json> --dir <照片目录> --out out/orient.png
//       按清单里的 roll 把每张照片转正后拼成一张联系图，标注 id / azimuth / elevation / roll，用于核对「躺姿照片是否已转正」。
//
// 坐标系：像素坐标，原点左上；先按 --roll 顺时针旋转整图，再取 rect（即 rect 是转正后图像里的坐标）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCanvas, loadImage, GlobalFonts } from '@napi-rs/canvas';
for (const f of ['C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/simhei.ttf']) { try { GlobalFonts.registerFromPath(f); break; } catch {} }

const SELF_PATH = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(SELF_PATH), '..');

// ---- 色彩：sRGB → CIELAB（D65），与 diff.js 同口径 ----
const lin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const f = (t) => (t > 0.008856451679035631 ? Math.cbrt(t) : (903.2962962 * t + 16) / 116);
export function rgbToLab(r, g, b) {
  const R = lin(r), G = lin(g), B = lin(b);
  const x = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) / 0.95047;
  const y = 0.2126729 * R + 0.7151522 * G + 0.0721750 * B;
  const z = (0.0193339 * R + 0.1191920 * G + 0.9503041 * B) / 1.08883;
  return [116 * f(y) - 16, 500 * (f(x) - f(y)), 200 * (f(y) - f(z))];
}
export const dE = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
const hexToRgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

export function loadColors(root = ROOT) {
  const raw = JSON.parse(fs.readFileSync(path.join(root, 'catalog/colors.json'), 'utf8')).colors;
  return Object.entries(raw).map(([code, c]) => ({ code: Number(code), name: c.name, zh: c.zh, hex: c.hex, lab: rgbToLab(...hexToRgb(c.hex)) }));
}
export function nearestColors(lab, colors, n = 3) {
  return colors.map((c) => ({ code: c.code, name: c.name, zh: c.zh, hex: c.hex, dE: +dE(lab, c.lab).toFixed(1) })).sort((a, b) => a.dE - b.dE).slice(0, n);
}

// ---- 图像读取：sharp 解码 + 转正 ----
async function loadRaw(file, roll = 0, maxSide = 1600) {
  const sharp = (await import('sharp')).default;
  let img = sharp(file).rotate(); // 先按 EXIF 方向纠正
  if (roll) img = img.rotate(roll);
  const meta = await img.clone().toBuffer({ resolveWithObject: true }).then((r) => r.info);
  const scale = Math.min(1, maxSide / Math.max(meta.width, meta.height));
  const w = Math.round(meta.width * scale), h = Math.round(meta.height * scale);
  const { data, info } = await img.resize(w, h).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return { data, w: info.width, h: info.height, scale };
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };

function parseRect(s, W, H) {
  const v = String(s || '').split(',').map(Number);
  if (v.length !== 4 || v.some((x) => !Number.isFinite(x))) throw new Error('--rect 需要 x,y,w,h（转正后、缩放后图像的像素坐标）');
  const [x, y, w, h] = v.map(Math.round);
  return { x: Math.max(0, x), y: Math.max(0, y), w: Math.min(W - Math.max(0, x), w), h: Math.min(H - Math.max(0, y), h) };
}

// ---- color ----
export async function probeColor(file, rect, { roll = 0, top = 3, colors = loadColors() } = {}) {
  const img = await loadRaw(file, roll);
  const r = parseRect(rect, img.w, img.h);
  const L = [], A = [], B = [];
  for (let y = r.y; y < r.y + r.h; y++) for (let x = r.x; x < r.x + r.w; x++) {
    const i = (y * img.w + x) * 4; const lab = rgbToLab(img.data[i], img.data[i + 1], img.data[i + 2]);
    L.push(lab[0]); A.push(lab[1]); B.push(lab[2]);
  }
  const lab = [median(L), median(A), median(B)].map((v) => +v.toFixed(1));
  const near = nearestColors(lab, colors, top);
  const spread = +Math.sqrt(L.reduce((s, v) => s + (v - lab[0]) ** 2, 0) / L.length).toFixed(1);
  return {
    image: { w: img.w, h: img.h, roll }, rect: r, lab, lumaSpread: spread,
    nearest: near,
    confidence: near[0].dE < 6 ? 'high' : near[0].dE < 12 ? 'medium' : 'low',
    nearestByHueChroma: nearestColors([lab[0] * 0 + 50, lab[1], lab[2]], colors.map((c) => ({ ...c, lab: [50, c.lab[1], c.lab[2]] })), top),
    note: '光照/白平衡会让整体色相偏移；对比同一张图里已知颜色的区域（如桌面）可判断偏移方向。nearest[0] 与 [1] 的 ΔE 接近时不要硬选。nearestByHueChroma 忽略明度，只比色相与饱和度，用来排除高光/阴影造成的误判。颜色无法区分透明件与不透明件（如 Trans Red 与 Red），须看质感或凸点是否透光。',
  };
}

// ---- profile ----
function smooth(a, k) { return a.map((_, i) => { let s = 0, n = 0; for (let j = Math.max(0, i - k); j <= Math.min(a.length - 1, i + k); j++) { s += a[j]; n++; } return s / n; }); }

/** 在 1D 信号里找周期：返回归一化自相关最强的滞后（像素），要求 ≥ minLag 且峰值明显 */
export function estimatePeriod(sig, minLag = 4) {
  const n = sig.length; const m = sig.reduce((s, v) => s + v, 0) / n; const x = sig.map((v) => v - m);
  const den = x.reduce((s, v) => s + v * v, 0) || 1; const ac = [];
  for (let lag = 0; lag < n / 2; lag++) { let s = 0; for (let i = 0; i + lag < n; i++) s += x[i] * x[i + lag]; ac.push(s / den); }
  let best = null;
  for (let lag = Math.max(minLag, 2); lag < ac.length - 1; lag++) {
    if (ac[lag] > ac[lag - 1] && ac[lag] >= ac[lag + 1] && ac[lag] > 0.15 && (!best || ac[lag] > best.r)) best = { lag, r: ac[lag] };
  }
  return best;
}

export async function probeProfile(file, rect, { axis = 'y', roll = 0, out, colors = loadColors(), minDE = 5 } = {}) {
  const img = await loadRaw(file, roll);
  const r = parseRect(rect, img.w, img.h);
  const len = axis === 'y' ? r.h : r.w, wid = axis === 'y' ? r.w : r.h;
  const prof = [];
  for (let t = 0; t < len; t++) {
    const L = [], A = [], B = [];
    for (let u = 0; u < wid; u++) {
      const x = axis === 'y' ? r.x + u : r.x + t, y = axis === 'y' ? r.y + t : r.y + u; const i = (y * img.w + x) * 4;
      const lab = rgbToLab(img.data[i], img.data[i + 1], img.data[i + 2]); L.push(lab[0]); A.push(lab[1]); B.push(lab[2]);
    }
    prof.push([median(L), median(A), median(B)]);
  }
  const sm = [0, 1, 2].map((c) => smooth(prof.map((p) => p[c]), 2));
  const sp = prof.map((_, i) => [sm[0][i], sm[1][i], sm[2][i]]);
  // ① 边界：相邻 4 像素窗口的色差峰值（非极大抑制）
  const step = 3; const grad = sp.map((p, i) => (i < step || i >= sp.length - step ? 0 : dE(sp[i - step], sp[i + step])));
  const bounds = [];
  for (let i = 1; i < grad.length - 1; i++) if (grad[i] >= minDE && grad[i] >= grad[i - 1] && grad[i] > grad[i + 1] && (!bounds.length || i - bounds[bounds.length - 1] > 4)) bounds.push(i);
  const edges = [0, ...bounds, len];
  const segments = [];
  for (let s = 0; s < edges.length - 1; s++) {
    const a = edges[s] + (s ? 2 : 0), b = edges[s + 1] - (s < edges.length - 2 ? 2 : 0); if (b - a < 3) continue;
    const mean = [0, 1, 2].map((c) => median(sp.slice(a, b).map((p) => p[c])));
    segments.push({ from: a, to: b, len: b - a, lab: mean.map((v) => +v.toFixed(1)), nearest: nearestColors(mean, colors, 2) });
  }
  // ② 自相关周期（用 L 通道 + b 通道叠加，避免只有色相变化时失效）
  const sig = sp.map((p) => p[0] + Math.abs(p[2]));
  const per = estimatePeriod(sig, Math.max(4, Math.round(len / 40)));
  // 周期法数的是「周期」不是「段」：红粉交替时一个周期含 2 段，ring 纹细柱一个周期含 1 段。
  // 所以用「每周期几段」(1/2/3) 去换算，换算后与边界法差 ≤ 1 段（或 15%）才算一致。
  // 注意这是个弱一致性检验（任何整数比都可能凑上），它只能排除「严重矛盾」，不能证明数对。
  const cycles = per ? len / per.lag : null;
  let segsPerCycle = null, agree = false;
  if (per && segments.length) {
    for (const k of [1, 2, 3]) {
      const expect = cycles * k;
      if (Math.abs(expect - segments.length) <= Math.max(1, 0.15 * segments.length) && (segsPerCycle === null || Math.abs(expect - segments.length) < Math.abs(cycles * segsPerCycle - segments.length))) { segsPerCycle = k; agree = true; }
    }
  }
  const byPeriod = cycles;
  const res = {
    image: { w: img.w, h: img.h, roll }, rect: r, axis, length: len,
    estimates: {
      byBoundaries: { count: segments.length, boundaries: bounds },
      byAutocorrelation: per ? { periodPx: per.lag, peakR: +per.r.toFixed(2), cycles: +cycles.toFixed(2), impliedSegmentsPerCycle: segsPerCycle } : null,
    },
    agree,
    verdict: agree ? `边界法 ${segments.length} 段，周期法 ${cycles.toFixed(1)} 周期×${segsPerCycle} 段/周期，无严重矛盾（弱一致，仍须目视标注图；首尾可能含杆头/背景碎段）` : '两种估计矛盾或没有周期：不要采信任何单一数字，必须看标注图自行裁决（或换一个更干净的区域/补拍）',
    segments,
    note: '这是测量不是识别：段数 ≠ 零件数（相邻同色零件会合并成一段；一个零件可能被反光劈成两段）。',
  };
  if (out) {
    const canvas = createCanvas(Math.max(r.w, 360) * 2 + 40, Math.max(r.h, 120) + 70);
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#16181c'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const crop = createCanvas(img.w, img.h); const cc = crop.getContext('2d'); const idata = cc.createImageData(img.w, img.h); idata.data.set(img.data); cc.putImageData(idata, 0, 0);
    ctx.drawImage(crop, r.x, r.y, r.w, r.h, 10, 50, r.w, r.h);
    ctx.strokeStyle = '#ffeb3b'; ctx.lineWidth = 1; ctx.fillStyle = '#ffeb3b'; ctx.font = '13px "Microsoft YaHei", sans-serif';
    bounds.forEach((b, i) => { ctx.beginPath(); if (axis === 'y') { ctx.moveTo(10, 50 + b); ctx.lineTo(10 + r.w, 50 + b); } else { ctx.moveTo(10 + b, 50); ctx.lineTo(10 + b, 50 + r.h); } ctx.stroke(); });
    ctx.fillStyle = '#fff'; ctx.font = 'bold 15px "Microsoft YaHei", sans-serif';
    ctx.fillText(`${path.basename(file)}  axis=${axis}  边界法=${segments.length}  周期法=${per ? byPeriod.toFixed(1) : '无'}  ${agree ? '一致' : '不一致→请目视'}`, 10, 28);
    // 剖面曲线
    const gx = r.w + 30; ctx.strokeStyle = '#4fc3f7'; ctx.beginPath();
    const mx = Math.max(...grad, 1);
    grad.forEach((g, i) => { const px = gx + (g / mx) * 300, py = 50 + (axis === 'y' ? i : (i / len) * r.h); i ? ctx.lineTo(px, py) : ctx.moveTo(px, py); });
    ctx.stroke();
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, canvas.toBuffer('image/png')); res.annotated = out;
  }
  return res;
}

// ---- orient ----
export async function probeOrient(photosFile, dir, out) {
  const set = JSON.parse(fs.readFileSync(photosFile, 'utf8'));
  const photos = (set.photos || []).filter((p) => p.file);
  const CW = 360, CH = 420, cols = Math.min(5, photos.length || 1), rows = Math.ceil(photos.length / cols);
  const canvas = createCanvas(cols * CW, rows * CH + 36); const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#101114'; ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#fff'; ctx.font = 'bold 18px "Microsoft YaHei", sans-serif';
  ctx.fillText('姿态核对：每张已按清单 roll 转正。若某张看起来仍躺着/倒着，给它的 photos[].roll 填 90/180/270 后重跑', 10, 24);
  const report = [];
  for (const [i, p] of photos.entries()) {
    const file = path.isAbsolute(p.file) ? p.file : path.join(dir, p.file);
    if (!fs.existsSync(file)) { report.push({ id: p.id, missing: true }); continue; }
    const img = await loadRaw(file, Number(p.roll || 0), 800);
    const c = createCanvas(img.w, img.h); const cc = c.getContext('2d'); const d = cc.createImageData(img.w, img.h); d.data.set(img.data); cc.putImageData(d, 0, 0);
    const s = Math.min((CW - 8) / img.w, (CH - 30) / img.h); const x0 = (i % cols) * CW + 4, y0 = 36 + Math.floor(i / cols) * CH + 26;
    ctx.drawImage(c, x0, y0, img.w * s, img.h * s);
    ctx.fillStyle = '#ffeb3b'; ctx.font = '13px "Microsoft YaHei", sans-serif';
    ctx.fillText(`${p.id}  az=${p.azimuth ?? '?'} el=${p.elevation ?? '?'} roll=${p.roll ?? 0} ${p.kind || ''}`, x0, y0 - 8);
    report.push({ id: p.id, roll: p.roll ?? 0, azimuth: p.azimuth, elevation: p.elevation });
  }
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, canvas.toBuffer('image/png'));
  return { ok: true, annotated: out, photos: report, note: '工具只负责转正与排版；是否已转正由你目视确认，不做自动判定。' };
}

// ---- CLI ----
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF_PATH)) {
  const args = process.argv.slice(2); const cmd = args.shift();
  const flag = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : args[i + 1]; };
  const pos = args.find((a) => !a.startsWith('--') && (args.indexOf(a) === 0 || !args[args.indexOf(a) - 1].startsWith('--')));
  try {
    let res;
    if (cmd === 'color') res = await probeColor(pos, flag('rect'), { roll: Number(flag('roll', 0)), top: Number(flag('top', 3)) });
    else if (cmd === 'profile') res = await probeProfile(pos, flag('rect'), { axis: flag('axis', 'y'), roll: Number(flag('roll', 0)), out: flag('out') });
    else if (cmd === 'orient') res = await probeOrient(flag('photos'), flag('dir', '.'), flag('out', 'out/orient.png'));
    else { console.error('用法：photo-probe.mjs color|profile|orient ...（见文件头注释）'); process.exit(2); }
    console.log(JSON.stringify(res, null, 2));
  } catch (e) { console.error(JSON.stringify({ ok: false, error: e.message })); process.exit(1); }
}
