// A4 可打印 BrickKit 标定垫生成器（M17a）：把「照片里的像素」锚定到「现实里的毫米」。
//
// 为什么需要它：`diff` 的所有 IoU 都建立在「模型在画幅里占多大、格距多少」的估计上，
// 而估计的起点是掩膜。给用户一张打印出来就是实寸的垫子，相机拍下去那一刻就同时带上了
//   · 4 个唯一编码的定位标靶（解平面单应 / 校正镜头畸变与透视）
//   · 8mm 乐高凸点网格（格距 = Stud Pitch，直接给出 px/mm）
//   · 50mm 校验标尺（用直尺量一下就知道打印机有没有偷偷缩放）
//   · 8 格 LDraw 标准参考色块（下游自动白平衡的色卡）
// 这些量都在 metadata 里以 mm 给出，SVG 与 metadata 共用同一份布局（单一数据源）。
//
// 两条硬约束：
//   1) **1 用户单位 = 1mm**，viewBox 固定 `0 0 297 210`，物理尺寸写 `width="297mm" height="210mm"`。
//      打印对话框中选「实际大小 / 100%」即得实寸；任何缩放都会被 50mm 标尺当场抓到。
//   2) 底色避开乐高高频色：白/黑/浅灰是零件主色，垫子必须与它们都拉开对比，否则掩膜会把
//      垫子并进模型（或把白件并进垫子）。三个主题都取中明度、低饱和。
//
// 生成是纯函数（同参数 → 逐字节相同），不读时间、不读随机数、不联网。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** 标定垫 schema：语义变更时递增，解析侧据此判断字段口径 */
export const CALIBRATION_MAT_SCHEMA = 'brickkit-calibration-mat/1';

/** A4 横版物理尺寸（mm） */
export const A4_LANDSCAPE = Object.freeze({ widthMm: 297, heightMm: 210 });

/** 乐高凸点标准间距（mm）：1 格 = 8mm，1 板 = 3.2mm */
export const STUD_PITCH_MM = 8;

/**
 * 底色主题。三者都取中明度（L* ≈ 45–55）低饱和色：
 *   · 中性灰 #6E747B —— 与白(244)/黑(27)/浅灰(150)/深灰(100) 都有 ≥ 12 的明度差；
 *   · 色度绿 #4A6B52 / 色度蓝 #3E5A78 —— 进一步把垫子推到「零件几乎不会出现」的色相，
 *     白件与浅灰件在掩膜里更容易与背景分离（但仍保持低饱和，避免给下游颜色采样染色）。
 */
export const MAT_THEMES = Object.freeze({
  'neutral-gray': Object.freeze({ bg: '#6E747B', ink: '#F4F6F8', accent: '#2B3238', label: '中性灰' }),
  'chroma-green': Object.freeze({ bg: '#4A6B52', ink: '#EEF4EF', accent: '#22301F', label: '色度绿' }),
  'chroma-blue': Object.freeze({ bg: '#3E5A78', ink: '#EDF2F8', accent: '#1B2836', label: '色度蓝' }),
});

/**
 * 参考色块（8 格）：选色原则是「覆盖明度轴两端 + 两个中性灰 + 三个高饱和基色」，
 * 这样白平衡既能看到中性轴（灰阶），也能看到色相偏差（红/黄/蓝）。
 */
export const REFERENCE_COLORS = Object.freeze([15, 71, 72, 0, 4, 14, 19, 1]);

/**
 * 四角 4×4 编码标靶。设计要求（由 test/calibration-mat.test.mjs 逐条断言）：
 *   · 每块 6~8 个黑格（太稀疏定位不稳、太密集与背景难分）；
 *   · 四块**两两汉明距 = 6**（远高于 ≥4 的下限，抗局部遮挡与印刷噪点）；
 *   · 互不落在对方的旋转/镜像族里 → 相机把垫子转 90°/180°/翻面后依然能唯一确定「这是哪个角、有没有装反」。
 * 四个矩阵由「4×4 两两距离 ≥6 且旋转镜像去重」的穷举搜索得到（见提交说明），不是随手画的。
 */
export const FIDUCIAL_MATRICES = Object.freeze([
  Object.freeze([[1, 0, 1, 0], [1, 1, 1, 1], [0, 0, 0, 0], [0, 0, 0, 0]]),   // ID 0（6 格）
  Object.freeze([[1, 0, 1, 0], [1, 0, 0, 0], [1, 1, 1, 0], [0, 0, 0, 0]]),   // ID 1（6 格）
  Object.freeze([[1, 0, 1, 0], [0, 1, 0, 0], [1, 0, 0, 1], [1, 0, 0, 0]]),   // ID 2（6 格）
  Object.freeze([[1, 0, 1, 0], [0, 0, 1, 1], [0, 1, 1, 1], [1, 0, 0, 0]]),   // ID 3（8 格）
]);

const r3 = (v) => Math.round(v * 1000) / 1000;

let colorCache = null;
/** 读仓库自带颜色表（catalog/colors.json）：参考色块的 sRGB 必须与全仓唯一来源逐字一致 */
function colorTable() {
  if (colorCache) return colorCache;
  const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'catalog', 'colors.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  colorCache = raw.colors || raw;
  return colorCache;
}

/** 取某 LDraw 色号的 { name, zh, hex }（缺色时返回占位对象，不让 SVG 出现 undefined） */
export function referenceColorEntry(colorId) {
  const entry = colorTable()[String(colorId)];
  if (!entry) return { color: colorId, name: `Color ${colorId}`, zh: null, hex: '#808080', known: false };
  return { color: colorId, name: entry.name || `Color ${colorId}`, zh: entry.zh || null, hex: entry.hex || '#808080', known: true };
}

/**
 * 计算标定垫的完整布局（mm）。
 * 这是唯一的数据源：`generateCalibrationMatSvg()` 只渲染这里给出的坐标，不再自己算一遍。
 *
 * @param {{theme?: string, marginMm?: number, studCols?: number, studRows?: number}} opts
 * @returns {object} 见文件头注释中的 schema
 */
export function getCalibrationMatMetadata(opts = {}) {
  const themeName = opts.theme ?? 'neutral-gray';
  const theme = MAT_THEMES[themeName];
  if (!theme) {
    throw new Error(`generateCalibrationMatSvg：未知主题 ${JSON.stringify(themeName)}，可选 ${Object.keys(MAT_THEMES).join(' / ')}`);
  }
  const W = A4_LANDSCAPE.widthMm;
  const H = A4_LANDSCAPE.heightMm;
  const margin = Number.isFinite(opts.marginMm) ? opts.marginMm : 10;

  // ── 四角标靶：4 格编码 + 2 格静区 → 外框 8 格见方 ────────────────────────
  const cellMm = 3.5;
  const quietCells = 2;
  const outerMm = (4 + quietCells * 2) * cellMm;      // 28mm
  const insetMm = Math.max(4, margin - 6);            // 4mm：留出打印不裁边
  const corners = [
    { id: 0, corner: 'top-left', cx: insetMm + outerMm / 2, cy: insetMm + outerMm / 2 },
    { id: 1, corner: 'top-right', cx: W - insetMm - outerMm / 2, cy: insetMm + outerMm / 2 },
    { id: 2, corner: 'bottom-left', cx: insetMm + outerMm / 2, cy: H - insetMm - outerMm / 2 },
    { id: 3, corner: 'bottom-right', cx: W - insetMm - outerMm / 2, cy: H - insetMm - outerMm / 2 },
  ];
  const fiducials = corners.map((c) => {
    const matrix = FIDUCIAL_MATRICES[c.id];
    return {
      id: c.id,
      corner: c.corner,
      matrix: matrix.map((row) => [...row]),
      cellMm,
      quietCells,
      quietZoneMm: r3(quietCells * cellMm),
      sizeMm: r3(outerMm),
      // 静区外框左上角（mm）
      originMm: [r3(c.cx - outerMm / 2), r3(c.cy - outerMm / 2)],
      centerMm: [r3(c.cx), r3(c.cy)],
    };
  });

  // ── 中央 8mm 凸点网格：整格数、居中摆放 ──────────────────────────────────
  const cols = Number.isInteger(opts.studCols) && opts.studCols > 0 ? opts.studCols : 24;
  const rows = Number.isInteger(opts.studRows) && opts.studRows > 0 ? opts.studRows : 16;
  const gridW = cols * STUD_PITCH_MM;
  const gridH = rows * STUD_PITCH_MM;
  // 纵向居中略偏上，把底部让给 50mm 标尺与色块带
  const gridX = r3((W - gridW) / 2);
  const gridY = r3((H - gridH) / 2 - 8);
  const studGrid = {
    stepMm: STUD_PITCH_MM,
    originMm: [gridX, gridY],
    endMm: [r3(gridX + gridW), r3(gridY + gridH)],
    cols,
    rows,
    majorEvery: 5,
    majorStepMm: STUD_PITCH_MM * 5,
  };

  // ── 50mm 打印校验标尺（放在网格下方，两端带端点刻线） ────────────────────
  const rulerLengthMm = 50;
  const rulerY = r3(gridY + gridH + 9);
  const ruler = {
    lengthMm: rulerLengthMm,
    startMm: [gridX, rulerY],
    endMm: [r3(gridX + rulerLengthMm), rulerY],
    tickMm: 2,          // 端点竖刻线半高
  };

  // ── 8 格参考色块带（页面底部，避开四角标靶的 x 区间） ───────────────────
  const patchW = 24;
  const patchH = 14;
  const patchGap = 2;
  const patchY = r3(H - margin - patchH);              // 186
  const bandWidth = REFERENCE_COLORS.length * patchW + (REFERENCE_COLORS.length - 1) * patchGap;
  const patchX0 = r3((W - bandWidth) / 2);
  const referencePatches = REFERENCE_COLORS.map((color, i) => {
    const x = r3(patchX0 + i * (patchW + patchGap));
    const entry = referenceColorEntry(color);
    return {
      color,
      name: entry.name,
      zh: entry.zh,
      hex: entry.hex,
      centerMm: [r3(x + patchW / 2), r3(patchY + patchH / 2)],
      originMm: [x, patchY],
      sizeMm: [patchW, patchH],
    };
  });

  return {
    schema: CALIBRATION_MAT_SCHEMA,
    paper: { widthMm: W, heightMm: H, orientation: 'landscape' },
    theme: { name: themeName, bgHex: theme.bg, inkHex: theme.ink, accentHex: theme.accent, label: theme.label },
    printScale: 1,
    fiducials,
    studGrid,
    ruler,
    referencePatches,
  };
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const r2 = (v) => (Math.round(v * 100) / 100).toString();

/**
 * 生成 A4 横版标定垫 SVG（字符串）。所有坐标来自 getCalibrationMatMetadata()。
 *
 * @param {{theme?: string, marginMm?: number, studCols?: number, studRows?: number, title?: string}} opts
 * @returns {string} SVG 文本（1 用户单位 = 1mm）
 */
export function generateCalibrationMatSvg(opts = {}) {
  const meta = getCalibrationMatMetadata(opts);
  const { widthMm: W, heightMm: H } = meta.paper;
  const theme = MAT_THEMES[meta.theme.name];
  const out = [];
  const push = (s) => out.push(s);

  push(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}mm" height="${H}mm" viewBox="0 0 ${W} ${H}" `
    + 'version="1.1" shape-rendering="geometricPrecision">');
  push(`<title>${esc(opts.title ?? 'BrickKit A4 标定垫 / calibration mat')}</title>`);
  push(`<desc>${esc(`A4 横版 ${W}mm × ${H}mm，1 单位 = 1mm。打印缩放必须为 100%：用底部 ${meta.ruler.lengthMm}mm 标尺核对。`)}</desc>`);

  // 底色
  push(`<rect id="mat-bg" x="0" y="0" width="${W}" height="${H}" fill="${theme.bg}"/>`);

  // ── 四角标靶：白静区 + 4×4 编码格 ────────────────────────────────────────
  for (const f of meta.fiducials) {
    const [ox, oy] = f.originMm;
    push(`<g id="fiducial-${f.id}" data-fiducial-id="${f.id}" data-corner="${f.corner}">`);
    push(`<rect id="fiducial-quiet-${f.id}" x="${r2(ox)}" y="${r2(oy)}" width="${r2(f.sizeMm)}" height="${r2(f.sizeMm)}" fill="#FFFFFF"/>`);
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) {
        if (!f.matrix[r][c]) continue;
        const x = r2(ox + (c + f.quietCells) * f.cellMm);
        const y = r2(oy + (r + f.quietCells) * f.cellMm);
        push(`<rect class="fiducial-cell" data-fiducial="${f.id}" x="${x}" y="${y}" width="${r2(f.cellMm)}" height="${r2(f.cellMm)}" fill="#111111"/>`);
      }
    }
    push('</g>');
  }

  // ── 中央 8mm 凸点网格 ───────────────────────────────────────────────────
  const g = meta.studGrid;
  const [gx, gy] = g.originMm;
  const [gx1, gy1] = g.endMm;
  push(`<g id="stud-grid" data-step-mm="${g.stepMm}" data-cols="${g.cols}" data-rows="${g.rows}">`);
  push(`<rect id="stud-grid-area" x="${r2(gx)}" y="${r2(gy)}" width="${r2(gx1 - gx)}" height="${r2(gy1 - gy)}" fill="none" stroke="${theme.ink}" stroke-width="0.8"/>`);
  for (let i = 1; i < g.cols; i++) {
    const x = r2(gx + i * g.stepMm);
    const major = i % g.majorEvery === 0;
    push(`<line class="stud-grid-line${major ? ' major' : ''}" x1="${x}" y1="${r2(gy)}" x2="${x}" y2="${r2(gy1)}" `
      + `stroke="${theme.ink}" stroke-width="${major ? 0.7 : 0.25}" stroke-opacity="${major ? 1 : 0.55}"/>`);
  }
  for (let k = 1; k < g.rows; k++) {
    const y = r2(gy + k * g.stepMm);
    const major = k % g.majorEvery === 0;
    push(`<line class="stud-grid-line${major ? ' major' : ''}" x1="${r2(gx)}" y1="${y}" x2="${r2(gx1)}" y2="${y}" `
      + `stroke="${theme.ink}" stroke-width="${major ? 0.7 : 0.25}" stroke-opacity="${major ? 1 : 0.55}"/>`);
  }
  // 每 5 格标注格数（横向标在网格上缘外侧，纵向标在网格左缘外侧）
  for (let i = 0; i <= g.cols; i += g.majorEvery) {
    const x = r2(gx + i * g.stepMm);
    push(`<text class="grid-label" x="${x}" y="${r2(gy - 1.6)}" font-family="Helvetica, Arial, sans-serif" font-size="3.2" `
      + `fill="${theme.ink}" text-anchor="middle">${i}</text>`);
  }
  for (let k = 0; k <= g.rows; k += g.majorEvery) {
    const y = r2(gy + k * g.stepMm + 1.1);
    push(`<text class="grid-label" x="${r2(gx - 3.5)}" y="${y}" font-family="Helvetica, Arial, sans-serif" font-size="3.2" `
      + `fill="${theme.ink}" text-anchor="middle">${k}</text>`);
  }
  push('</g>');

  // ── 50mm 校验标尺 ───────────────────────────────────────────────────────
  const ru = meta.ruler;
  const [sx, sy] = ru.startMm;
  const [ex, ey] = ru.endMm;
  push('<g id="ruler">');
  push(`<line id="ruler-line" x1="${r2(sx)}" y1="${r2(sy)}" x2="${r2(ex)}" y2="${r2(ey)}" stroke="${theme.ink}" stroke-width="0.8"/>`);
  for (const [px, tx] of [[sx, 'start'], [ex, 'end']]) {
    push(`<line class="ruler-tick" data-tick="${tx}" x1="${r2(px)}" y1="${r2(sy - ru.tickMm)}" x2="${r2(px)}" y2="${r2(sy + ru.tickMm)}" stroke="${theme.ink}" stroke-width="0.8"/>`);
  }
  push(`<text class="ruler-label" x="${r2((sx + ex) / 2)}" y="${r2(sy - 3.2)}" font-family="Helvetica, Arial, sans-serif" font-size="4" `
    + `fill="${theme.ink}" text-anchor="middle">${ru.lengthMm} mm 打印校验（用直尺量，必须正好 ${ru.lengthMm}mm）</text>`);
  push('</g>');

  // ── 8 格 LDraw 标准参考色块 ─────────────────────────────────────────────
  push('<g id="reference-patches">');
  for (const patch of meta.referencePatches) {
    const [px, py] = patch.originMm;
    const [pw, ph] = patch.sizeMm;
    push(`<rect class="reference-patch" data-color="${patch.color}" x="${r2(px)}" y="${r2(py)}" width="${r2(pw)}" height="${r2(ph)}" `
      + `fill="${patch.hex}" stroke="${theme.accent}" stroke-width="0.3"/>`);
    const [cx, cy] = patch.centerMm;
    const textFill = patch.color === 71 || patch.color === 15 || patch.color === 14 || patch.color === 19 ? '#111111' : '#FFFFFF';
    push(`<text class="patch-label" x="${r2(cx)}" y="${r2(cy + 1.2)}" font-family="Helvetica, Arial, sans-serif" font-size="3.4" `
      + `fill="${textFill}" text-anchor="middle">${patch.color} ${esc(patch.name)}</text>`);
  }
  push('</g>');

  // 页脚：一眼看出这是哪份标定垫、该怎么打印
  push(`<text id="mat-footer" x="${r2(W / 2)}" y="${r2(H - 3)}" font-family="Helvetica, Arial, sans-serif" font-size="3.4" `
    + `fill="${theme.ink}" text-anchor="middle">${esc('BrickKit calibration mat · A4 landscape 297×210mm · print at 100% (actual size)')}</text>`);

  push('</svg>');
  return out.join('\n');
}
