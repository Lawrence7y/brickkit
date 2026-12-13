/**
 * 多假设二维差异图：一张 PNG 里放同一裁剪、同一缩放的「原图局部 + 每套方案的几何轮廓/砖缝」。
 *
 * 输入只有 A 放在 `diag.visualHull` 非枚举属性 `hypothesisPreview` 上的真实数据
 * （照片 4 通道像素 + 每套方案同机位同尺度的 mask / edges），不读照片文件、不重算几何、
 * 不联网。所有方案共用同一个裁剪框与同一个缩放系数，所以画面里的形状差异只可能来自候选
 * 几何本身。图上只写 A/B/C 字母（顺序 = candidates 顺序），不写方案 id、不写件号、
 * 也不标哪一套是基线；同一份输入两次出图逐字节相同。
 */
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
import { encodePngForMcp } from '../core/mcp-visual.js';

const WIDTH = 744, OUTER = 12, HEADER_H = 52, FOOTER_H = 28;
const COL_GAP = 12, ROW_GAP = 12, LABEL_H = 24, MAX_COLS = 3;
const MAX_PANEL_H = 420, MAX_ZOOM = 5, MAX_TOTAL_H = 1400;
const MIN_CROP_SIDE = 96, DIFF_PAD = 6, MIN_DIFF_PIXELS = 16;
const LETTERS = 'ABCDEFGH';           // 正常最多 3 套，多留几位只为不静默截断
const BG = '#eef2f7', HEADER_BG = '#173450', HEADER_FG = '#ffffff', HEADER_HINT = '#bcd7ea';
const BADGE_BG = '#ffffff', BADGE_BORDER = '#b7c6d6', BADGE_FG = '#173450';
const PANEL_BORDER = '#93a7bb';
// 两档中性灰：深灰是方案轮廓（mask 边界），中灰是砖缝（edges）。同一套灰阶，不按方案换色。
const SILHOUETTE_RGB = [30, 38, 50], SEAM_RGB = [112, 124, 140];

const CJK_FONTS = ['Microsoft YaHei', 'Noto Sans SC', 'Noto Sans CJK SC', 'PingFang SC', 'SimHei'];
const INSTALLED = new Set(GlobalFonts.families.map((f) => f.family));
const HAS_CJK = CJK_FONTS.some((f) => INSTALLED.has(f));
const FONT = `${CJK_FONTS.map((f) => `"${f}"`).join(', ')}, sans-serif`;

const TEXT = HAS_CJK ? {
  ref: '原图', title: (photoId) => (photoId ? `几何方案对照 · ${photoId}` : '几何方案对照'),
  hint: '同一裁剪、同一缩放；灰线是该方案的几何轮廓与砖缝',
  footer: 'A/B/C 的顺序与 candidates 数组一一对应；同一投影下内部结构不可辨，本图只比外形',
} : {
  ref: 'REF', title: (photoId) => (photoId ? `Geometry comparison · ${photoId}` : 'Geometry comparison'),
  hint: 'Same crop and scale; gray lines are that option silhouette and seams',
  footer: 'A/B/C follow the candidates array; internal structure is not visible in this projection',
};

/** 版式常量（测试据此核对格子位置与留白，出图与校验共用同一套数）。 */
export const HYPOTHESIS_SHEET_METRICS = Object.freeze({
  WIDTH, OUTER, HEADER_H, FOOTER_H, COL_GAP, ROW_GAP, LABEL_H, MAX_COLS,
  MAX_PANEL_H, MAX_ZOOM, MAX_TOTAL_H, MIN_CROP_SIDE, MIN_DIFF_PIXELS,
});

/** 图上只用这三种颜色：两种中性灰（轮廓/砖缝）与底色。测试与文档都引用这里，不另抄一套数。 */
export const HYPOTHESIS_SHEET_COLORS = Object.freeze({
  silhouette: SILHOUETTE_RGB, seam: SEAM_RGB, background: BG,
});

/** 通道数组一律按「长度必须等于 w*h（mask/edges）或 w*h*4（rgba）」核对，长度不对就是上游接线错误。 */
function assertChannel(value, length, label) {
  const ok = value && typeof value.length === 'number' && value.length === length;
  if (!ok) throw new Error(`${label} 的长度应为 ${length}，实际 ${value?.length}`);
  return value;
}

function normalizePreview(preview) {
  if (!preview || typeof preview !== 'object') throw new Error('hypothesisPreview 缺失');
  const { w, h, rgba, options } = preview;
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`hypothesisPreview 尺寸非法：${w}x${h}`);
  }
  const total = w * h;
  assertChannel(rgba, total * 4, 'hypothesisPreview.rgba');
  if (!Array.isArray(options) || options.length === 0) throw new Error('hypothesisPreview.options 为空');
  if (options.length > LETTERS.length) throw new Error(`最多支持 ${LETTERS.length} 套方案`);
  const normalized = options.map((option, i) => ({
    // id 只用来核对顺序，**绝不进图**：图上泄露内容摘要等于泄露方案身份。
    id: String(option?.id ?? ''),
    mask: assertChannel(option?.mask, total, `第 ${i + 1} 个方案的 mask`),
    edges: assertChannel(option?.edges, total, `第 ${i + 1} 个方案的 edges`),
  }));
  return { w, h, total, rgba, options: normalized, photoId: String(preview.photoId ?? '') };
}

/**
 * 有意义的差异 = 至少一套方案有、但不是每套都有的像素（mask 与 edges 分开统计再取并集）。
 * 用「0 < 命中套数 < 套数」而不是两两 XOR：三套方案时任一被孤立出来的像素都会被收进来。
 */
function differenceBounds({ w, h, total, options }) {
  const n = options.length;
  const maskCount = new Uint8Array(total), edgeCount = new Uint8Array(total);
  for (const { mask, edges } of options) {
    for (let i = 0; i < total; i++) {
      if (mask[i]) maskCount[i]++;
      if (edges[i]) edgeCount[i]++;
    }
  }
  let minX = w, minY = h, maxX = -1, maxY = -1, count = 0, maskDiff = 0, edgeDiff = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const maskDifferent = maskCount[i] > 0 && maskCount[i] < n;
      const edgeDifferent = edgeCount[i] > 0 && edgeCount[i] < n;
      if (!maskDifferent && !edgeDifferent) continue;
      count++;
      if (maskDifferent) maskDiff++;
      if (edgeDifferent) edgeDiff++;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
    }
  }
  return { minX, minY, maxX, maxY, count, maskDiff, edgeDiff };
}

/** 围绕差异包围盒取共同裁剪：先加边距，再补到最小边长，最后整体夹进照片内。 */
function cropFor(diff, w, h) {
  const bw = diff.maxX - diff.minX + 1, bh = diff.maxY - diff.minY + 1;
  const pad = Math.max(DIFF_PAD, Math.round(Math.max(bw, bh) * 0.06));
  const cx = (diff.minX + diff.maxX + 1) / 2, cy = (diff.minY + diff.maxY + 1) / 2;
  const cw = Math.round(Math.min(w, Math.max(bw + 2 * pad, MIN_CROP_SIDE)));
  const ch = Math.round(Math.min(h, Math.max(bh + 2 * pad, MIN_CROP_SIDE)));
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  return { x: clamp(Math.round(cx - cw / 2), 0, w - cw), y: clamp(Math.round(cy - ch / 2), 0, h - ch), w: cw, h: ch };
}

/**
 * 单列 / 两列 / 三列里挑面板面积最大的排法（同面积优先列数少，竖排最好比对）。
 * 这一步只保证「裁同一块、用同一个缩放」，排几列纯看哪块画得大。
 */
function chooseGrid(crop, cells) {
  let best = null;
  for (let cols = 1; cols <= Math.min(MAX_COLS, cells); cols++) {
    const rows = Math.ceil(cells / cols);
    const cellW = Math.floor((WIDTH - 2 * OUTER - (cols - 1) * COL_GAP) / cols);
    const budget = MAX_TOTAL_H - HEADER_H - FOOTER_H - rows * LABEL_H - (rows - 1) * ROW_GAP;
    const cellH = Math.min(MAX_PANEL_H, Math.floor(budget / rows));
    if (!(cellW > 0) || !(cellH > 0)) continue;
    const scale = Math.min(cellW / crop.w, cellH / crop.h, MAX_ZOOM);
    if (!(scale > 0)) continue;
    const w = Math.max(1, Math.round(crop.w * scale)), h = Math.max(1, Math.round(crop.h * scale));
    if (!best || w * h > best.w * best.h) best = { cols, rows, cellW, scale, w, h };
  }
  return best;
}

function buildPlan(source) {
  const { w, h, photoId, options } = source;
  const base = { width: WIDTH, height: 0, photoId, crop: null, scale: 0, cols: 0, panels: [], reason: null };
  if (options.length < 2) return { ...base, reason: 'single-option' };
  const diff = differenceBounds(source);
  if (diff.count < MIN_DIFF_PIXELS) return { ...base, reason: 'no-meaningful-difference', diff };

  const crop = cropFor(diff, w, h);
  const cells = options.length + 1;                      // 第一格是原图局部，其余逐方案
  const grid = chooseGrid(crop, cells);
  if (!grid) return { ...base, reason: 'empty-crop', diff };
  const { cols, rows, cellW, scale, w: panelW, h: panelH } = grid;
  const panels = [];
  for (let cell = 0; cell < cells; cell++) {
    const col = cell % cols, row = Math.floor(cell / cols);
    const x = OUTER + col * (cellW + COL_GAP) + Math.floor((cellW - panelW) / 2);
    const y = HEADER_H + row * (panelH + LABEL_H + ROW_GAP) + LABEL_H;
    panels.push({ index: cell - 1, label: cell === 0 ? TEXT.ref : LETTERS[cell - 1], x, y, w: panelW, h: panelH });
  }
  const height = HEADER_H + rows * (panelH + LABEL_H) + (rows - 1) * ROW_GAP + FOOTER_H;
  return { width: WIDTH, height, photoId, crop, scale, cols, panelW, panelH, panels, reason: null, diff };
}

/** 只算版式：返回共同裁剪框、统一缩放与每行像素矩形；无可见差异时 `panels` 为空。 */
export function planHypothesisSheet(preview) {
  return buildPlan(normalizePreview(preview));
}

/** mask 边界（4 邻域内有背景即算边界）+ edges，合成一张 0/1/2 的墨迹层。 */
function inkOf(source, option) {
  const { w, h, total } = source;
  const ink = new Uint8Array(total);
  if (!option) return ink;
  for (let i = 0; i < total; i++) if (option.edges[i]) ink[i] = 1;
  const { mask } = option;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      const left = x === 0 || !mask[i - 1];
      const right = x === w - 1 || !mask[i + 1];
      const up = y === 0 || !mask[i - w];
      const down = y === h - 1 || !mask[i + w];
      if (left || right || up || down) ink[i] = 2;
    }
  }
  return ink;
}

/**
 * 把照片裁剪 + 墨迹写进一格：照片按源像素覆盖面积取均值（放大时即最近邻，带透明度的先合到白底），
 * 墨迹用全窗最大值，保证降采样时细砖缝也不会被抹掉——画面里的每条灰线都对应真实的 mask/edges 非零像素。
 */
function paintPanel(imageData, source, plan, ink) {
  const { rgba, w, h } = source;
  const { crop, panelW, panelH } = plan;
  const data = imageData.data;
  for (let py = 0; py < panelH; py++) {
    const fy0 = crop.y + (py * crop.h) / panelH, fy1 = crop.y + ((py + 1) * crop.h) / panelH;
    const iy0 = Math.max(0, Math.floor(fy0)), iy1 = Math.min(h - 1, Math.ceil(fy1) - 1);
    for (let px = 0; px < panelW; px++) {
      const fx0 = crop.x + (px * crop.w) / panelW, fx1 = crop.x + ((px + 1) * crop.w) / panelW;
      const ix0 = Math.max(0, Math.floor(fx0)), ix1 = Math.min(w - 1, Math.ceil(fx1) - 1);

      let inkMax = 0;
      for (let yy = iy0; yy <= iy1 && inkMax < 2; yy++) {
        const row = yy * w;
        for (let xx = ix0; xx <= ix1; xx++) {
          const v = ink ? ink[row + xx] : 0;
          if (v > inkMax) inkMax = v;
        }
      }

      let r, g, b;
      if (inkMax === 2) [r, g, b] = SILHOUETTE_RGB;
      else if (inkMax === 1) [r, g, b] = SEAM_RGB;
      else {
        const area = (ix1 - ix0 + 1) * (iy1 - iy0 + 1);
        const step = area > 4096 ? Math.ceil(Math.sqrt(area / 4096)) : 1;
        let sr = 0, sg = 0, sb = 0, n = 0;
        for (let yy = iy0; yy <= iy1; yy += step) {
          const row = yy * w;
          for (let xx = ix0; xx <= ix1; xx += step) {
            const i = (row + xx) * 4;
            const alpha = rgba[i + 3] / 255;            // 不透明照片 alpha=255，与直接用原值等价
            sr += rgba[i] * alpha + 255 * (1 - alpha);
            sg += rgba[i + 1] * alpha + 255 * (1 - alpha);
            sb += rgba[i + 2] * alpha + 255 * (1 - alpha);
            n++;
          }
        }
        r = sr / n; g = sg / n; b = sb / n;
      }
      const o = (py * panelW + px) * 4;
      data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = 255;
    }
  }
}

/**
 * 渲染对照图。返回 `encodePngForMcp` 的结果，或 `null`（不足两套方案 / 无可见差异）——
 * 后者让调用方不出图，而不是拿一张两行一模一样的图冒充证据。
 */
export async function renderHypothesisSheet(preview, { maxBytes } = {}) {
  const source = normalizePreview(preview);
  const plan = buildPlan(source);
  if (!plan.panels.length) return null;

  const canvas = createCanvas(plan.width, plan.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = BG;
  ctx.fillRect(0, 0, plan.width, plan.height);
  ctx.fillStyle = HEADER_BG;
  ctx.fillRect(0, 0, plan.width, HEADER_H);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.font = `bold 17px ${FONT}`;
  ctx.fillStyle = HEADER_FG;
  ctx.fillText(TEXT.title(plan.photoId), OUTER, 19, plan.width - 2 * OUTER);
  ctx.font = `13px ${FONT}`;
  ctx.fillStyle = HEADER_HINT;
  ctx.fillText(TEXT.hint, OUTER, 38, plan.width - 2 * OUTER);

  for (const panel of plan.panels) {
    const ink = panel.index < 0 ? null : inkOf(source, source.options[panel.index]);
    const imageData = ctx.createImageData(panel.w, panel.h);
    paintPanel(imageData, source, plan, ink);
    ctx.putImageData(imageData, panel.x, panel.y);
    ctx.strokeStyle = PANEL_BORDER;
    ctx.lineWidth = 1;
    ctx.strokeRect(panel.x - 0.5, panel.y - 0.5, panel.w + 1, panel.h + 1);

    // 字母标在面板正上方的标签条里，绝不盖住照片像素，避免遮掉真实差异。
    const bx = panel.x, by = panel.y - LABEL_H + 2;
    ctx.fillStyle = BADGE_BG;
    ctx.fillRect(bx, by, 30, 19);
    ctx.strokeStyle = BADGE_BORDER;
    ctx.lineWidth = 1;
    ctx.strokeRect(bx + 0.5, by + 0.5, 29, 18);
    ctx.font = `bold ${panel.index < 0 ? 12 : 15}px ${FONT}`;
    ctx.fillStyle = BADGE_FG;
    ctx.textAlign = 'center';
    ctx.fillText(panel.label, bx + 15, by + 10, 26);
    ctx.textAlign = 'left';
  }

  ctx.font = `12px ${FONT}`;
  ctx.fillStyle = '#4a5f75';
  ctx.fillText(TEXT.footer, OUTER, plan.height - FOOTER_H / 2, plan.width - 2 * OUTER);

  const png = canvas.toBuffer('image/png');
  return encodePngForMcp(png, maxBytes ? { maxBytes } : {});
}
