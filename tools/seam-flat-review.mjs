/** Phase 18-E1。只复核新增缝的平坦否决，不给候选投支持票。 */
import { measureSeamProfile } from './seam-profile.mjs';

const reject = (reason) => ({ valid: false, score: 0, reason });
const text = (s) => typeof s === 'string' && s.trim().length > 0;
const vector = (v, n) => Array.isArray(v) && v.length === n && v.every(Number.isFinite)
  && Number.isFinite(Math.hypot(...v));

// B1 检查横跨向量全长，B2 额外检查垂直分量和夹角。合法的斜视窗口可能只有 B1 可测。
function validFrame(frame) {
  if (![frame?.p0, frame?.p1, frame?.cross].every((p) => vector(p, 2))) return false;
  const { p0, p1, cross: [u, v] } = frame;
  const dx = p1[0] - p0[0], dy = p1[1] - p0[1], det = dx * v - dy * u;
  return Number.isFinite(det) && det !== 0 && Math.hypot(dx, dy) >= 6 && Math.hypot(u, v) >= 10;
}

// 覆盖 B1 的 ±7px 和 B2 的面内剖面（垂距 ≤18px、≤0.70 格）。反投影整数像素，
// 各轴多留一个像素的插值余量。只有整段同一种失真才撤销否决，局部亮斑不算。
function lossOfContrast({ w, h, mask, colorImg }, { p0: [x, y], p1, cross: [u, v] }) {
  const dx = p1[0] - x, dy = p1[1] - y, det = dx * v - dy * u;
  const length = Math.hypot(dx, dy), cell = Math.hypot(u, v);
  const span = Math.max(7 / cell, Math.min(0.70, 18 * length / Math.abs(det)));
  const bounds = (a, b, c) => [Math.floor(Math.min(a, b) - Math.abs(c) * span) - 1,
    Math.ceil(Math.max(a, b) + Math.abs(c) * span) + 1];
  const [x0, x1] = bounds(x, p1[0], u), [y0, y1] = bounds(y, p1[1], v);
  if (x0 < 1 || y0 < 1 || x1 >= w - 1 || y1 >= h - 1 || (x1 - x0 + 1) * (y1 - y0 + 1) > 16384) return null;

  const stride = colorImg.length / (w * h);
  let dark = true, white = true, translucent = true, count = 0;
  for (let j = y0; j <= y1; j++) for (let i = x0; i <= x1; i++) {
    const t = ((i - x) * v - (j - y) * u) / det;
    const s = ((j - y) * dx - (i - x) * dy) / det;
    if (Math.abs(t - 0.5) > 0.5 + (Math.abs(u) + Math.abs(v)) / Math.abs(det)
      || Math.abs(s) > span + (Math.abs(dx) + Math.abs(dy)) / Math.abs(det)) continue;
    const k = j * w + i, p = stride * k;
    if (![k, k - 1, k + 1, k - w, k + w].every((q) => mask[q] > 0)) return null;
    const a = stride === 4 ? colorImg[p + 3] : 255;
    const rgb = [colorImg[p], colorImg[p + 1], colorImg[p + 2]];
    if (!Number.isFinite(a) || a <= 0 || a > 255 || !rgb.every((n) => Number.isFinite(n) && n >= 0 && n <= 255)) return null;
    // sRGB 16 的 L* < 5，暗到纯黑也达不到 B2 所需谷深。过曝须三通道全截顶。
    dark &&= a >= 250 && Math.max(...rgb) <= 16;
    white &&= a >= 250 && Math.min(...rgb) === 255;
    // B1 接受任意正 alpha；几乎全透明的 RGB 无法代表不透明砖面。
    translucent &&= a <= 32;
    if (!dark && !white && !translucent) return null;
    count++;
  }
  return count ? (dark ? 'underexposed' : white ? 'saturated' : 'translucent') : null;
}

function review({ grid, inspection }) {
  if (inspection?.reason !== 'ok' || !Array.isArray(inspection.groups)) return reject('invalid-inspection');
  if (!Array.isArray(grid?.colorViews)) return reject('invalid-views');
  const views = new Map();
  for (const v of grid.colorViews) if (text(v?.photoId) && !views.has(v.photoId)) views.set(v.photoId, v);
  const keys = new Set();
  const details = { observations: 0, conflicts: 0, underexposed: 0, saturated: 0, translucent: 0, retained: 0 };
  for (const group of inspection.groups) {
    if (group?.change === 'gone') continue;
    if (group?.change !== 'new' || !text(group.key) || keys.has(group.key)
      || !Array.isArray(group.observations) || !group.observations.length) return reject('invalid-group');
    keys.add(group.key);
    for (const obs of group.observations) {
      const view = views.get(obs?.photoId);
      if (!view || !vector(obs.dir, 3) || !Math.hypot(...obs.dir) || !text(obs.why)) return reject('invalid-observation');
      const { state, frame } = obs;
      if (state === 'unusable' && frame === null && obs.why !== 'ok') continue;
      if (!['flat', 'strong', 'unclear'].includes(state) || obs.why !== 'ok' || !validFrame(frame)) {
        return reject('invalid-observation');
      }
      const profile = measureSeamProfile({ view, frame });
      if (['invalid-input', 'invalid-pixel'].includes(profile.reason)) {
        return reject('invalid-measurement');
      }
      details.observations++;
      // B3 的纠正只在同一段生效。另一机位或同机位另一段均不可抵消反证。
      const corrected = profile.state === 'seam' && profile.score >= 0.5;
      if (profile.state !== 'flat' && (state !== 'flat' || corrected)) continue;
      details.conflicts++;
      details[lossOfContrast(view, frame) ?? 'retained']++;
    }
  }
  if (!keys.size) return reject('no-new-seam');
  if (!details.conflicts) return { valid: true, score: 1, reason: 'no-flat-conflict' };
  if (details.retained) return { ...reject('flat-not-excluded'), details };
  // 仅排除反证，可信度低于原本无冲突；独立支持由后续检查判定。
  return { valid: true, score: 0.5, reason: 'flat-contrast-lost', details };
}

/** 接受完整的重放上下文；仅使用 B1 原始检查和对应视图，模型与候选分数不参与。 */
export function reviewFlatEvidence(input) {
  try {
    return review(input);
  } catch {
    return reject('invalid-input');
  }
}
