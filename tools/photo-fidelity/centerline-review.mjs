/**
 * 翼尖横向误差的**独立中线复核**（评价端）。
 *
 * 与 wing-metrics-v2 的区别：v2 用「标注里的机头点 + 照片坐标轴」建立坐标系；
 * 这里**只用非机翼上的可见点**重建机身中线（至少两点，越多越稳），
 * 再在统一的照片横轴上量左右翼尖，避免把标注的轴线误差混进横向读数。
 *
 * 输出：
 *   · 中线（两点式）与基线角
 *   · 左右翼尖在照片横轴上的坐标与「相对中线的横向距离」
 *   · 翼尖中点相对中线的偏移（应≈0 才说明左右对称）
 *   · 总翼展（左右翼尖在横轴上的投影距离）
 * 并列出 v2 结果做并列比较。
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes('--' + k);

const annoFile = argOf('annotation');
const v2File = argOf('v2');
const outFile = argOf('out');
const anno = JSON.parse(fs.readFileSync(annoFile, 'utf8'));
const v2 = v2File && fs.existsSync(v2File) ? JSON.parse(fs.readFileSync(v2File, 'utf8')) : null;

// --- 非机翼锚点：机身中线上的两个（或多个）可见点 ---
// 来源：标注的 axis 字段（机头/机尾在**中轴**上），并在本轮复核里加入两个额外的非机翼点。
const anchors = anno.axis?.centerlineAnchors
  ?? [[anno.axis.noseTipPx[0], anno.axis.noseTipPx[1]], [anno.axis.tailPx[0], anno.axis.tailPx[1]]];
if (anchors.length < 2) {
  console.log(JSON.stringify({ ok: false, reason: 'need-at-least-2-nonwing-anchors' }));
  process.exit(0);
}

/** 两点式中线：返回 {u:单位方向, n:单位法向, p0} */
const p0 = anchors[0];
const p1 = anchors[anchors.length - 1];
const dx = p1[0] - p0[0], dy = p1[1] - p0[1];
const len = Math.hypot(dx, dy) || 1;
const u = { x: dx / len, y: dy / len };
const n = { x: -u.y, y: u.x };
const angDeg = Math.atan2(dy, dx) * 180 / Math.PI;

/** 点到中线的有符号法向距离（+n 方向） */
const lateralOf = (pt) => (pt[0] - p0[0]) * n.x + (pt[1] - p0[1]) * n.y;
/** 点沿中线的投影位置 */
const alongOf = (pt) => (pt[0] - p0[0]) * u.x + (pt[1] - p0[1]) * u.y;

// 用全部锚点做最小二乘拟合（>2 点时更稳），并给残差
let fit = { intercept: 0, slope: 0, rms: 0 };
if (anchors.length >= 2) {
  const xs = anchors.map((a) => alongOf(a));
  const ys = anchors.map((a) => lateralOf(a));
  const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
  const my = ys.reduce((a, b) => a + b, 0) / ys.length;
  let sxy = 0, sxx = 0;
  for (let i = 0; i < xs.length; i++) { sxy += (xs[i] - mx) * (ys[i] - my); sxx += (xs[i] - mx) ** 2; }
  const slope = sxx > 1e-9 ? sxy / sxx : 0;
  const intercept = my - slope * mx;
  const resid = ys.map((y, i) => y - (intercept + slope * xs[i]));
  fit = { intercept: +intercept.toFixed(2), slope: +slope.toFixed(5), rms: +Math.sqrt(resid.reduce((a, r) => a + r * r, 0) / resid.length).toFixed(2), n: anchors.length };
}

const pxPerStud = Number(anno.pxPerStudOverride ?? 64);
const rows = [];
for (const side of ['-x', '+x']) {
  const a = anno.sides?.[side];
  if (!a?.tip) continue;
  const lat = lateralOf(a.tip);
  // −x 侧在照片上侧（lat<0），+x 侧在下侧（lat>0）；统一成"相对中线的绝对横向距离"
  rows.push({
    side,
    tipPx: a.tip,
    tipAlongPx: +alongOf(a.tip).toFixed(1),
    tipLateralSignedPx: +lat.toFixed(1),
    tipLateralStuds: +(Math.abs(lat) / pxPerStud).toFixed(2),
    sideOfCenterline: lat < 0 ? '-x' : '+x',
  });
}

const L = rows.find((r) => r.side === '-x');
const R = rows.find((r) => r.side === '+x');
const report = {
  ok: rows.length === 2,
  method: '非机翼锚点两点式/最小二乘中线（不含任何机翼评价点）',
  anchors,
  fit,
  baselineAngleDeg: +angDeg.toFixed(3),
  pxPerStud,
  centerlineOffsetPx: fit.intercept,
  tips: rows,
  symmetry: L && R ? {
    // 两侧横向距离之差：理想应为 0；正=右翼尖更远
    lateralAsymmetryStuds: +(((Math.abs(R.tipLateralSignedPx) - Math.abs(L.tipLateralSignedPx)) / pxPerStud)).toFixed(2),
    // 翼尖中点相对中线的偏移（横向）
    tipMidpointOffsetPx: +(((L.tipLateralSignedPx + R.tipLateralSignedPx) / 2)).toFixed(1),
    tipMidpointOffsetStuds: +(((L.tipLateralSignedPx + R.tipLateralSignedPx) / 2) / pxPerStud).toFixed(2),
    totalSpanStuds: +((Math.abs(R.tipLateralSignedPx) + Math.abs(L.tipLateralSignedPx)) / pxPerStud).toFixed(2),
  } : null,
  v2Comparison: v2 ? {
    note: 'v2 的横向误差是"模型预测点 vs 标注点"沿 v2 自建坐标轴的差值；本复核是"标注点相对独立中线"的绝对位置，两者口径不同，不可直接相减',
    v2tipLateral: Object.fromEntries(Object.entries(v2.sides || {}).map(([k, v]) => [k, v?.tip?.error?.lateralStuds ?? null])),
    v2tipTotal: Object.fromEntries(Object.entries(v2.sides || {}).map(([k, v]) => [k, v?.tip?.error?.totalStuds ?? null])),
    v2span: Object.fromEntries(Object.entries(v2.sides || {}).map(([k, v]) => [k, v?.spanStuds ?? null])),
  } : null,
  signConvention: {
    longitudinalPositive: '沿机身轴指向机尾为正（axisU 由机头指向机尾）',
    lateralPositive: '远离机身中线（偏外）为正；v2 已按侧别做过符号归一',
    note: '本轮已核对：v2 的 longitudinalStuds = (模型点 along − 标注点 along)/pxPerStud，along 由机头指向机尾 ⇒ 正 = 偏机尾，与元数据一致',
  },
};
if (outFile) {
  fs.mkdirSync(path.dirname(path.resolve(outFile)), { recursive: true });
  fs.writeFileSync(path.resolve(outFile), JSON.stringify(report, null, 2));
}
console.log(has('pretty') ? JSON.stringify(report, null, 2) : JSON.stringify(report));
