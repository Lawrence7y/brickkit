/**
 * @fileoverview 乐高拼装说明书页面（白底/统一底/淡色背板/高亮Callout框）专用掩膜提取。
 */

import { rgbaToLab, MASK_HEIGHT, decodeRGBA, borderBackgroundRatio, sweepTolerances } from './mask-extract.js';

// ---- 说明书页（kind:'manual'，白底/彩色统一底官方渲染图）常量，可调 ----
const MANUAL_BG_MIN_L = 95;    // 近白判据：Lab 明度下限（255 白=100、#F4F4F4≈95.8、232 灰≈92 → 灰背景落选，退回照片管线）
const MANUAL_BG_MAX_AB = 4;    // 近白判据：|a|、|b| 彩度上限（白/米白页底算近白；有彩色零件都不算）
const MANUAL_BORDER_OK = 0.95; // 四条边近白占比达到该值才接受“白底假设”，否则退回实拍 flood-fill 管线
const MANUAL_UNIFORM_MIN = 0.60; // 边框一致度（与 bg 色差 ΔE<10 的边框像素占比）超过它才认定“彩色统一页底”
const MANUAL_UNIFORM_DE = 10;    // “同色”判据的 Lab 欧氏色差上限（一致度统计与泛洪同口径，避免两套阈值打架）
const BG_BUCKET_SHIFT = 4;       // 背景众数统计的 RGB 量化桶：每通道右移 4 位（16 级），抗 JPEG/抗锯齿抖动
const MANUAL_PALETTE_SHIFT = 3;  // 面板/背板识别用的细量化桶：每通道右移 3 位（32 级），比背景众数桶更细
// ---- 说明书页 UI 杂质剥离阈值（全部按页面积/包围盒归一，不含任何硬编码底色作主判据）----
const MANUAL_FRAME_HOLE = 0.25;   // 空心框：包围盒内“被框住的页底”占比下限
const MANUAL_FRAME_BAND = 0.35;   // 空心框：组件像素落在包围盒 4px 边带上的占比下限（把稀疏模型与框线分开）
const MANUAL_PANEL_FILL = 0.85;   // 平涂面板：包围盒填充率下限（近实心矩形）
const MANUAL_PANEL_DOM = 0.55;    // 平涂面板：众数色占组件比例下限（强平涂）
const MANUAL_PANEL_DOM_PALE = 0.30;  // 淡色背板：众数色占比下限（背板上画着零件图，众数比例天然偏低）
const MANUAL_PANEL_MIN_AREA = 0.002; // 平涂面板：最小面积占比
const MANUAL_BACKDROP_MIN_AREA = 0.04;    // 淡色背板：该色总像素占页面积下限
const MANUAL_BACKDROP_MIN_BBOX = 0.12;    // 淡色背板：最大连通块包围盒占页面积下限（只吸收“整块示意面板”级别）
const MANUAL_BACKDROP_MIN_FILL = 0.25;    // 淡色背板：包围盒填充率下限（背板上画着零件，不会很实心）
const MANUAL_NEUTRAL_SPAN_W = 0.85;       // 中性满版色带（封面插画的天/地面）：该色横跨页宽比例下限
const MANUAL_NEUTRAL_MIN_FILL = 0.45;     // 中性满版色带：包围盒填充率下限（平涂色带，不是零散灰）
const MANUAL_NEUTRAL_MIN_AREA = 0.08;     // 中性满版色带：占页面积下限
const MANUAL_NEUTRAL_MAX_CHROMA = 8;      // 中性满版色带：彩度上限（有彩色大块按淡色背板规则处理）
const MANUAL_NEUTRAL_MAX_SET = 2;         // 中性满版色带：最多吸收几种（天空 + 地面）
const MANUAL_PANEL_PALE_L = 78;   // 淡色背板：明度下限（深色零件不可能是背板）
const MANUAL_BACKDROP_MAX_DE = 26; // 淡色背板：与页底的色差上限（再远就不是“同族淡色”了）
const MANUAL_BACKDROP_MAX_SET = 4; // 淡色背板：最多吸收几种基准色（防止把模型色也当背景）
const MANUAL_PANEL_CHROMA_SLACK = 14; // 淡色背板：彩度上限 = 页底彩度 + 该松弛量
const MANUAL_PANEL_HUE_DEG = 25;  // 淡色背板：与页底色相夹角上限（度）
const MANUAL_PANEL_ACCENT_L = 70, MANUAL_PANEL_ACCENT_C = 50; // 高彩度 UI 框（亮黄 callout 底）判据
const MANUAL_PANEL_LIGHT_L = 88, MANUAL_PANEL_LIGHT_C = 30;   // 浅色 UI 面板（米白清单框）判据
const MANUAL_MODAL_DE = 6;        // 擦面板底色时的色差上限：只擦平涂底色，画在其上的零件像素保留
const MANUAL_CALLOUT_FILL = 0.55;  // 高彩度 callout 框：框底 + 放大零件图的整体填充率下限
const MANUAL_CALLOUT_DOM = 0.45;   // 高彩度 callout 框：框底色占组件比例下限
const MANUAL_CALLOUT_MIN_BBOX = 0.02; // 高彩度 callout 框：包围盒占页面积下限
const MANUAL_CALLOUT_L = 65;       // 高彩度 callout 框：框底明度下限（暗红/深蓝零件不在此列）
const MANUAL_CALLOUT_C = 45;       // 高彩度 callout 框：框底彩度下限（亮黄 #FFCC01 / 亮品红）
const MANUAL_FOOTER_BAND = 0.88, MANUAL_FOOTER_MAX = 0.005, MANUAL_SPECK_MAX = 0.00015; // 页码/噪点
const MANUAL_DIVIDER_COV = 0.88;  // 分栏竖线：该列的纵向前景覆盖率下限
export const MANUAL_EL_FROM = 5, MANUAL_EL_TO = 40, MANUAL_EL_STEP = 5; // manual elevation 扫描默认范围（opts.manualEls 可覆盖）

/** 近白像素判定图：L ≥ MANUAL_BG_MIN_L 且 |a|、|b| ≤ MANUAL_BG_MAX_AB。
 *  255 纯白 L=100，#F4F4F4 L≈95.8 都在内；灰 232 背景 L≈92 落选（灰底是照片，不是说明书页）。 */
export function nearWhiteMap(lab, n) {
  const m = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    if (lab[i * 3] >= MANUAL_BG_MIN_L && Math.abs(lab[i * 3 + 1]) <= MANUAL_BG_MAX_AB && Math.abs(lab[i * 3 + 2]) <= MANUAL_BG_MAX_AB) m[i] = 1;
  }
  return m;
}

/** 从四条边出发、只穿过近白像素做 4 连通洪泛 → 背景图（1 = 背景）。
 *  页底与连通到边界的近白算背景；模型内部孤立的近白（白色零件）不与边界连通，保留为前景。 */
export function floodFillNearWhite(white, w, h) {
  const n = w * h, bg = new Uint8Array(n), queue = new Int32Array(n);
  let qh = 0, qt = 0, count = 0;
  const join = (i) => {
    if (bg[i] || !white[i]) return;
    bg[i] = 1; count++; queue[qt++] = i;
  };
  for (let x = 0; x < w; x++) { join(x); join((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { join(y * w); join(y * w + w - 1); }
  while (qh < qt) {
    const i = queue[qh++], x = i % w;
    if (x > 0) join(i - 1);
    if (x < w - 1) join(i + 1);
    if (i >= w) join(i - w);
    if (i + w < n) join(i + w);
  }
  return { bg, count };
}

/** 说明书页背景基准自适应估计：统计四条边框像素的 RGB 众数（每通道量化 16 级分桶抗抖动），
 *  桶内取实际像素均值得到 bg，再算边框一致度 borderUniformity =（与 bg 的 Lab 色差 < MANUAL_UNIFORM_DE
 *  的边框像素占比）。取代旧实现的「单像素 (5,5) 当基准 + 硬编码 RGB 阈值」——旧法遇到封面满版彩图
 *  或页脚色条会把某个角落的颜色当成整页底色。
 *  返回 { r, g, b, L, a, b, uniformity }（Lab 字段与 srgb 同名冲突时用 l/a/b 之外的命名见实现）。 */
export function estimateManualBackground(rgba, lab, w, h) {
  const buckets = new Map();   // 量化键 → 像素计数
  const border = [];
  const push = (i) => border.push(i);
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { push(y * w); push(y * w + w - 1); }
  const key = (i) => ((rgba[i * 4] >> BG_BUCKET_SHIFT) << 8) | ((rgba[i * 4 + 1] >> BG_BUCKET_SHIFT) << 4) | (rgba[i * 4 + 2] >> BG_BUCKET_SHIFT);
  for (const i of border) buckets.set(key(i), (buckets.get(key(i)) || 0) + 1);
  let modeKey = -1, modeCount = -1;
  for (const [k, c] of buckets) if (c > modeCount || (c === modeCount && k < modeKey)) { modeKey = k; modeCount = c; }
  // 众数桶内取实际 RGB 均值（桶宽 16，均值比桶中心更贴近真实底色）
  let sr = 0, sg = 0, sb = 0, cnt = 0;
  for (const i of border) {
    if (key(i) !== modeKey) continue;
    sr += rgba[i * 4]; sg += rgba[i * 4 + 1]; sb += rgba[i * 4 + 2]; cnt++;
  }
  const r = Math.round(sr / Math.max(1, cnt)), g = Math.round(sg / Math.max(1, cnt)), b = Math.round(sb / Math.max(1, cnt));
  const bgLab = rgbaToLab(new Uint8Array([r, g, b, 255]), 1);
  const t2 = MANUAL_UNIFORM_DE * MANUAL_UNIFORM_DE;
  let uni = 0;
  for (const i of border) {
    const dl = lab[i * 3] - bgLab[0], da = lab[i * 3 + 1] - bgLab[1], db = lab[i * 3 + 2] - bgLab[2];
    if (dl * dl + da * da + db * db <= t2) uni++;
  }
  return {
    r, g, b, L: bgLab[0], a: bgLab[1], bb: bgLab[2],
    uniformity: border.length ? uni / border.length : 0,
  };
}

/** 以给定背景 Lab 为基准、从四条边做 4 邻域泛洪（色差 ≤ de 即并入背景）；返回 { bg, count }。
 *  与 floodFillBackground 的区别：基准来自 estimateManualBackground 的众数（不是逐通道中位数），
 *  且只在 4 邻域内传播，页内同色的孤立块（例如与页底同色的零件高光）不会被误判为背景。 */
export function floodFillUniformBg(lab, w, h, bg, de = MANUAL_UNIFORM_DE) {
  const n = w * h, out = new Uint8Array(n), queue = new Int32Array(n), t2 = de * de;
  let qh = 0, qt = 0, count = 0;
  const join = (i) => {
    if (out[i]) return;
    const dl = lab[i * 3] - bg.L, da = lab[i * 3 + 1] - bg.a, db = lab[i * 3 + 2] - bg.bb;
    if (dl * dl + da * da + db * db > t2) return;
    out[i] = 1; count++; queue[qt++] = i;
  };
  for (let x = 0; x < w; x++) { join(x); join((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { join(y * w); join(y * w + w - 1); }
  while (qh < qt) {
    const i = queue[qh++], x = i % w;
    if (x > 0) join(i - 1);
    if (x < w - 1) join(i + 1);
    if (i >= w) join(i - w);
    if (i + w < n) join(i + w);
  }
  return { bg: out, count };
}

// ------------------------------------------------------------------ 说明书页 UI 杂质剥离
/** 4 邻域连通分量（限定在 mask 为 1 的像素上），返回 [{ pixels, size, minX, minY, maxX, maxY }] 按大小降序。 */
function maskComponents(mask, w, h) {
  const n = w * h, vis = new Uint8Array(n), queue = new Int32Array(n), out = [];
  for (let i = 0; i < n; i++) {
    if (!mask[i] || vis[i]) continue;
    let qh = 0, qt = 0;
    queue[qt++] = i; vis[i] = 1;
    let minX = i % w, maxX = minX, minY = (i / w) | 0, maxY = minY;
    while (qh < qt) {
      const cur = queue[qh++], cx = cur % w, cy = (cur / w) | 0;
      if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
      if (cx > 0 && mask[cur - 1] && !vis[cur - 1]) { vis[cur - 1] = 1; queue[qt++] = cur - 1; }
      if (cx < w - 1 && mask[cur + 1] && !vis[cur + 1]) { vis[cur + 1] = 1; queue[qt++] = cur + 1; }
      if (cy > 0 && mask[cur - w] && !vis[cur - w]) { vis[cur - w] = 1; queue[qt++] = cur - w; }
      if (cy < h - 1 && mask[cur + w] && !vis[cur + w]) { vis[cur + w] = 1; queue[qt++] = cur + w; }
    }
    out.push({ pixels: queue.slice(0, qt), size: qt, minX, minY, maxX, maxY });
  }
  return out.sort((a, b) => b.size - a.size);
}

/** 组件内像素的颜色众数（每通道量化 16 级）+ 其 Lab。用于判定“整块平涂的框底色”。
 *  返回 frac（众数桶占组件比例）、分量实际均值色 rgb 与 Lab（比桶中心更贴近真实底色）。 */
function dominantLab(rgba, pixels) {
  const hist = new Map();
  for (const p of pixels) {
    const k = ((rgba[p * 4] >> 4) << 8) | ((rgba[p * 4 + 1] >> 4) << 4) | (rgba[p * 4 + 2] >> 4);
    hist.set(k, (hist.get(k) || 0) + 1);
  }
  let bestK = 0, bestC = -1;
  for (const [k, c] of hist) if (c > bestC) { bestC = c; bestK = k; }
  let sr = 0, sg = 0, sb = 0, cnt = 0;
  for (const p of pixels) {
    const k = ((rgba[p * 4] >> 4) << 8) | ((rgba[p * 4 + 1] >> 4) << 4) | (rgba[p * 4 + 2] >> 4);
    if (k !== bestK) continue;
    sr += rgba[p * 4]; sg += rgba[p * 4 + 1]; sb += rgba[p * 4 + 2]; cnt++;
  }
  const r = Math.round(sr / Math.max(1, cnt)), g = Math.round(sg / Math.max(1, cnt)), b = Math.round(sb / Math.max(1, cnt));
  const lab = rgbaToLab(new Uint8Array([r, g, b, 255]), 1);
  return { frac: bestC / Math.max(1, pixels.length), r, g, b, L: lab[0], a: lab[1], bb: lab[2], chroma: Math.hypot(lab[1], lab[2]) };
}

/** 背景色判定（与 bg 的 Lab 色差 ≤ de）。说明书页的“页底像素”统一用它，避免 RGB 阈值各写一套。 */
function makeBgTest(lab, bg, de) {
  const t2 = de * de;
  return (i) => {
    const dl = lab[i * 3] - bg.L, da = lab[i * 3 + 1] - bg.a, db = lab[i * 3 + 2] - bg.bb;
    return dl * dl + da * da + db * db <= t2;
  };
}

/** 2π 圆周上的最小夹角（弧度）。用于把“色相相近”与“色相差很远”区分开。 */
function hueDelta(a1, a2) {
  let d = Math.abs(a1 - a2) % (2 * Math.PI);
  return d > Math.PI ? 2 * Math.PI - d : d;
}

/** 淡色背板识别：说明书里“浅蓝/浅紫的步骤示意图底”常常和页底同色族、只差一点明度与彩度。
 *  机械页底泛洪（MANUAL_UNIFORM_DE=10）吞不掉它们，于是整块示意图底被当成前景，前景占比飙到 0.6~0.8。
 *  这里按 32 级量化桶找出「占据大块包围盒 + 与页底同色相、更淡」的大面积平涂色，
 *  作为**额外的背景基准色族**交给多基准泛洪吸收（不是直接擦像素——背板上画着的零件图仍需保留）。
 *  注意不用“矩形度”当门槛：背板上必然画着零件，桶内最大连通块不会接近实心矩形，
 *  改为要求该连通块的**包围盒**够大（≥ MANUAL_BACKDROP_MIN_BBOX 页面积），这样小的 BOM 清单框
 *  （约占页 3%）不会被误吸收——它们另有平涂面板规则整块处理。
 *  返回 [{ r, g, b, L, a, bb, area }]，按面积降序；空数组表示本页没有这类背板。 */
export function detectManualBackdrops(rgba, lab, w, h, bgInfo) {
  const n = w * h;
  if (n === 0) return [];
  const bgChroma = Math.hypot(bgInfo.a, bgInfo.bb);
  const bgHue = Math.atan2(bgInfo.bb, bgInfo.a);
  const hist = new Map();   // 量化键 → 像素数
  for (let i = 0; i < n; i++) {
    const k = ((rgba[i * 4] >> MANUAL_PALETTE_SHIFT) << 10) | ((rgba[i * 4 + 1] >> MANUAL_PALETTE_SHIFT) << 5) | (rgba[i * 4 + 2] >> MANUAL_PALETTE_SHIFT);
    hist.set(k, (hist.get(k) || 0) + 1);
  }
  const out = [];
  for (const [k, tot] of hist) {
    if (tot < n * MANUAL_BACKDROP_MIN_AREA) continue;
    const pred = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const ki = ((rgba[i * 4] >> MANUAL_PALETTE_SHIFT) << 10) | ((rgba[i * 4 + 1] >> MANUAL_PALETTE_SHIFT) << 5) | (rgba[i * 4 + 2] >> MANUAL_PALETTE_SHIFT);
      pred[i] = ki === k ? 1 : 0;
    }
    const big = maskComponents(pred, w, h)[0];
    if (!big || big.size < n * MANUAL_BACKDROP_MIN_AREA) continue;
    const bw = big.maxX - big.minX + 1, bh = big.maxY - big.minY + 1;
    const bboxArea = (bw * bh) / n;
    if (bboxArea < MANUAL_BACKDROP_MIN_BBOX) continue;   // 只吸收“整块示意面板”级别的大色块
    if (big.size / (bw * bh) < MANUAL_BACKDROP_MIN_FILL) continue; // 稀疏零散的同色像素不是平涂背板
    if (bw < w * 0.15 || bh < h * 0.10) continue;
    let sr = 0, sg = 0, sb = 0, cnt = 0;
    for (let i = 0; i < n; i++) if (pred[i]) { sr += rgba[i * 4]; sg += rgba[i * 4 + 1]; sb += rgba[i * 4 + 2]; cnt++; }
    const r = Math.round(sr / cnt), g = Math.round(sg / cnt), b = Math.round(sb / cnt);
    const cLab = rgbaToLab(new Uint8Array([r, g, b, 255]), 1);
    const chroma = Math.hypot(cLab[1], cLab[2]);
    const de = Math.hypot(cLab[0] - bgInfo.L, cLab[1] - bgInfo.a, cLab[2] - bgInfo.bb);
    // 与页底太近 → 主泛洪已覆盖；差太远 → 是模型/UI 面板而不是同族淡色背板
    if (de <= MANUAL_UNIFORM_DE || de > MANUAL_BACKDROP_MAX_DE) continue;
    if (cLab[0] < MANUAL_PANEL_PALE_L) continue;                                   // 深色块不是背板
    if (chroma > bgChroma + MANUAL_PANEL_CHROMA_SLACK) continue;                    // 比页底更艳 → 是彩色零件/亮黄框
    if (chroma < 3) continue;                                                       // 中性白/灰 → 交给 near-white 或面板规则
    if (hueDelta(Math.atan2(cLab[2], cLab[1]), bgHue) > MANUAL_PANEL_HUE_DEG * Math.PI / 180) continue;
    out.push({ r, g, b, L: cLab[0], a: cLab[1], bb: cLab[2], area: big.size });
  }
  out.sort((a, b) => b.area - a.area);
  return out.slice(0, MANUAL_BACKDROP_MAX_SET);
}

/** 中性满版色带识别（封面插画的天空/地面这类大面积平涂中性色）：横跨页宽 + 够平涂 + 中性 + 面积够大，
 *  就当作额外背景基准吸收。与淡色背板分开写：淡色背板要求“与页底同色相”，封面色带本来就不同色相，
 *  但它是插画背景而不是零件，混进掩膜会把封面轮廓撑满整页（实测 fg 涨到 0.66~0.88）。
 *  只吸收中性色（彩度 ≤ MANUAL_NEUTRAL_MAX_CHROMA）：彩色大块可能真是模型，交给淡色背板/面板规则。
 *  返回 [{ r, g, b, L, a, bb, area }]，面积降序。 */
export function detectManualNeutralBands(rgba, lab, w, h, bgInfo) {
  const n = w * h;
  if (n === 0) return [];
  const hist = new Map();
  for (let i = 0; i < n; i++) {
    const k = ((rgba[i * 4] >> MANUAL_PALETTE_SHIFT) << 10) | ((rgba[i * 4 + 1] >> MANUAL_PALETTE_SHIFT) << 5) | (rgba[i * 4 + 2] >> MANUAL_PALETTE_SHIFT);
    hist.set(k, (hist.get(k) || 0) + 1);
  }
  const out = [];
  for (const [k, tot] of hist) {
    if (tot < n * MANUAL_NEUTRAL_MIN_AREA) continue;
    const pred = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const ki = ((rgba[i * 4] >> MANUAL_PALETTE_SHIFT) << 10) | ((rgba[i * 4 + 1] >> MANUAL_PALETTE_SHIFT) << 5) | (rgba[i * 4 + 2] >> MANUAL_PALETTE_SHIFT);
      pred[i] = ki === k ? 1 : 0;
    }
    const big = maskComponents(pred, w, h)[0];
    if (!big || big.size < n * MANUAL_NEUTRAL_MIN_AREA) continue;
    const bw = big.maxX - big.minX + 1, bh = big.maxY - big.minY + 1;
    if (bw / w < MANUAL_NEUTRAL_SPAN_W) continue;                     // 必须横跨页宽
    if (big.size / (bw * bh) < MANUAL_NEUTRAL_MIN_FILL) continue;      // 必须够平涂
    let sr = 0, sg = 0, sb = 0, cnt = 0;
    for (let i = 0; i < n; i++) if (pred[i]) { sr += rgba[i * 4]; sg += rgba[i * 4 + 1]; sb += rgba[i * 4 + 2]; cnt++; }
    const r = Math.round(sr / cnt), g = Math.round(sg / cnt), b = Math.round(sb / cnt);
    const cLab = rgbaToLab(new Uint8Array([r, g, b, 255]), 1);
    if (Math.hypot(cLab[1], cLab[2]) > MANUAL_NEUTRAL_MAX_CHROMA) continue;   // 有彩色大块不算背景带
    const de = Math.hypot(cLab[0] - bgInfo.L, cLab[1] - bgInfo.a, cLab[2] - bgInfo.bb);
    if (de <= MANUAL_UNIFORM_DE) continue;                                    // 与页底同色 → 主泛洪已覆盖
    out.push({ r, g, b, L: cLab[0], a: cLab[1], bb: cLab[2], area: big.size });
  }
  out.sort((a, b) => b.area - a.area);
  return out.slice(0, MANUAL_NEUTRAL_MAX_SET);
}

/** 多基准 4 邻域泛洪：任一基准色（页底 + 淡色背板）色差 ≤ de 即并入背景。
 *  背板由此被吸收，但画在背板上的零件（与背板色差大）仍留在前景。返回 { bg, count }。 */
export function floodFillMultiBg(lab, w, h, colors, de = MANUAL_UNIFORM_DE) {
  const n = w * h, out = new Uint8Array(n), queue = new Int32Array(n), t2 = de * de;
  const sets = colors.map((c) => [c.L, c.a, c.bb]);
  const match = (i) => {
    const p = i * 3, L = lab[p], A = lab[p + 1], B = lab[p + 2];
    for (const s of sets) {
      const dl = L - s[0], da = A - s[1], db = B - s[2];
      if (dl * dl + da * da + db * db <= t2) return true;
    }
    return false;
  };
  let qh = 0, qt = 0, count = 0;
  const join = (i) => { if (out[i] || !match(i)) return; out[i] = 1; count++; queue[qt++] = i; };
  for (let x = 0; x < w; x++) { join(x); join((h - 1) * w + x); }
  for (let y = 1; y < h - 1; y++) { join(y * w); join(y * w + w - 1); }
  while (qh < qt) {
    const i = queue[qh++], x = i % w;
    if (x > 0) join(i - 1);
    if (x < w - 1) join(i + 1);
    if (i >= w) join(i - w);
    if (i + w < n) join(i + w);
  }
  return { bg: out, count };
}

/** 说明书页 UI 杂质剥离，全部判据按页面积/包围盒归一（没有“BOM 蓝=某 RGB”这类硬编码主判据）：
 *  - 细指引线：宽度 ≤ 2·THIN_PROBE 的竖直/水平细条（两侧都是背景）。必须先做——否则一条指引线会把
 *    一侧的 BOM 框“桥”到中间模型上，连成一个整体包围盒，后续所有形状判据全部失真；
 *  - 分栏竖线：某列纵向前景覆盖率 ≥ MANUAL_DIVIDER_COV 且左右 3 列基本干净 → 清左侧更早的示意；
 *  - 空心框：包围盒内“被框住页底”≥ MANUAL_FRAME_HOLE **且**像素聚集在包围盒 4px 边带上
 *    （≥ MANUAL_FRAME_BAND）→ 只擦框线本身，框内零件图另有独立连通块，保留；
 *  - 平涂面板：填充率 ≥ MANUAL_PANEL_FILL、众数色占比 ≥ MANUAL_PANEL_DOM、面积达标，且众数色属
 *    “UI 面板色”（浅色 L≥MANUAL_PANEL_LIGHT_L / 高彩度 C≥MANUAL_PANEL_ACCENT_C / 中明度有彩）——
 *    只擦**该面板底色像素**（色差 ≤ MANUAL_MODAL_DE），画在面板上的零件像素保留；
 *  - 页脚孤立小块（页码、指引碎片）与全图微噪点。
 *  待擦像素仍叠加“包围盒里该色够多（≥0.30 包围盒面积）”这一条，防止把整块模型误当面板。
 *  保守模式 conservative=true 跳过“清左栏”与“擦面板”，用于掩膜被擦空的兜底重试。
 *  返回 { mask, stats, dropped }，stats 逐项记录剥离像素数，不做静默删除。 */
function stripManualChrome(mask, rgba, lab, w, h, n, bg, { conservative = false } = {}) {
  const isBg = makeBgTest(lab, bg, MANUAL_UNIFORM_DE);
  const stats = { thinPx: 0, dividerPx: 0, framePx: 0, panelPx: 0, footerPx: 0, speckPx: 0, droppedPx: 0 };
  const dropped = [];   // 每个被判定为杂质的连通分量摘要（kind/bbox/size），供报告逐页复核

  // 0) 细指引线先剥（理由见函数头）
  const THIN_PROBE = 3;
  for (let pass = 0; pass < 2; pass++) {
    const next = new Uint8Array(mask);
    for (let y = THIN_PROBE; y < h - THIN_PROBE; y++) {
      for (let x = THIN_PROBE; x < w - THIN_PROBE; x++) {
        const i = y * w + x;
        if (!mask[i]) continue;
        let thin = false;
        for (let d = 1; d <= THIN_PROBE && !thin; d++) {
          if (!mask[i - d] && !mask[i + d]) thin = true;
          else if (!mask[i - d * w] && !mask[i + d * w]) thin = true;
        }
        if (thin) { next[i] = 0; stats.thinPx++; }
      }
    }
    mask.set(next);
  }

  // 1) 分栏竖线：纵向覆盖率 ≥ MANUAL_DIVIDER_COV 且左右各 3 列覆盖率低（细线而非宽面板）
  const colCov = (x) => { let c = 0; for (let y = 0; y < h; y++) if (mask[y * w + x]) c++; return c / h; };
  const cov = new Float64Array(w);
  for (let x = 0; x < w; x++) cov[x] = colCov(x);
  let divX = -1;
  for (let x = Math.max(3, Math.floor(w * 0.10)); x < Math.floor(w * 0.70); x++) {
    if (cov[x] < MANUAL_DIVIDER_COV) continue;
    const l = Math.max(cov[x - 1] ?? 0, cov[x - 2] ?? 0, cov[x - 3] ?? 0);
    const r = Math.max(cov[x + 1] ?? 0, cov[x + 2] ?? 0, cov[x + 3] ?? 0);
    if (l <= 0.15 || r <= 0.15) { divX = x; break; }
  }
  if (divX > 0 && !conservative) {
    for (let y = 0; y < h; y++) for (let x = 0; x <= Math.min(w - 1, divX + 4); x++) {
      if (mask[y * w + x]) { mask[y * w + x] = 0; stats.dividerPx++; }
    }
    dropped.push({ kind: 'divider', x: divX, px: stats.dividerPx });
  }

  // 2) 空心框 / 平涂面板
  const BAND = 4;
  for (const c of maskComponents(mask, w, h)) {
    const bw = c.maxX - c.minX + 1, bh = c.maxY - c.minY + 1;
    const area = bw * bh, fill = c.size / area;
    // 包围盒内既不是本组件、又是页底色的像素 = 被框住的空洞
    let holes = 0;
    for (let y = c.minY; y <= c.maxY; y++) {
      for (let x = c.minX; x <= c.maxX; x++) {
        const i = y * w + x;
        if (!mask[i] && isBg(i)) holes++;
      }
    }
    const holeRatio = holes / area;
    let bandPx = 0;
    for (const p of c.pixels) {
      const x = p % w, y = (p / w) | 0;
      if (x - c.minX < BAND || c.maxX - x < BAND || y - c.minY < BAND || c.maxY - y < BAND) bandPx++;
    }
    const bandFrac = bandPx / c.size;
    // 空心框：被框住页底够多 + 像素集中在边带（稀疏模型不会同时满足这两条）
    if (holeRatio >= MANUAL_FRAME_HOLE && bandFrac >= MANUAL_FRAME_BAND) {
      for (const p of c.pixels) mask[p] = 0;
      stats.framePx += c.size;
      dropped.push({ kind: 'frame', size: c.size, bbox: [c.minX, c.minY, c.maxX, c.maxY] });
      continue;
    }
    if (conservative) continue;
    const dom = dominantLab(rgba, c.pixels);
    if (c.size < n * MANUAL_PANEL_MIN_AREA) continue;
    // 高彩度 callout 框（亮黄/亮品红底的“放大看这里”标注）先判：判据比通用面板松（框里还画着放大零件图，
    // 整体填充率与底色占比都被拉低）。整块擦除——那是 UI 标注而非模型视图，混进掩膜会系统性拉偏 IoU。
    const accentBox = dom.L >= MANUAL_CALLOUT_L && dom.chroma >= MANUAL_CALLOUT_C
      && fill >= MANUAL_CALLOUT_FILL && dom.frac >= MANUAL_CALLOUT_DOM && area >= n * MANUAL_CALLOUT_MIN_BBOX;
    if (accentBox) {
      let hit = 0;
      for (let y = c.minY; y <= c.maxY; y++) for (let x = c.minX; x <= c.maxX; x++) {
        const i = y * w + x;
        if (mask[i]) { mask[i] = 0; hit++; }
      }
      stats.panelPx += hit;
      dropped.push({ kind: 'callout', size: c.size, erased: hit, bbox: [c.minX, c.minY, c.maxX, c.maxY], rgb: [dom.r, dom.g, dom.b] });
      continue;
    }
    // 面板色分类：淡色（近白/浅灰蓝）/ 高彩度（亮黄 callout）/ 中明度有彩（浅蓝 BOM 底）
    const pale = dom.L >= MANUAL_PANEL_LIGHT_L && dom.chroma <= MANUAL_PANEL_LIGHT_C;
    const accent = dom.L >= MANUAL_PANEL_ACCENT_L && dom.chroma >= MANUAL_PANEL_ACCENT_C;
    const midTone = dom.L >= MANUAL_PANEL_LIGHT_L - 18 && dom.chroma >= 5;
    if (!pale && !accent && !midTone) continue;
    if (fill < MANUAL_PANEL_FILL) continue;
    // 该色在包围盒里的占比：面板底几乎铺满包围盒；模型内部某色只会零散出现
    const t2 = MANUAL_MODAL_DE * MANUAL_MODAL_DE;
    let domInBox = 0;
    for (let y = c.minY; y <= c.maxY; y++) {
      for (let x = c.minX; x <= c.maxX; x++) {
        const i = y * w + x;
        const dl = lab[i * 3] - dom.L, da = lab[i * 3 + 1] - dom.a, db = lab[i * 3 + 2] - dom.bb;
        if (dl * dl + da * da + db * db <= t2) domInBox++;
      }
    }
    const fracNeeded = Math.min(MANUAL_PANEL_DOM_PALE, MANUAL_PANEL_DOM);
    if (dom.frac < fracNeeded || domInBox / area < 0.30) continue;
    // 只擦面板底色像素：面板上画的零件（与底色反差大）不在此列
    let hit = 0;
    for (let y = c.minY; y <= c.maxY; y++) {
      for (let x = c.minX; x <= c.maxX; x++) {
        const i = y * w + x;
        if (!mask[i]) continue;
        const dl = lab[i * 3] - dom.L, da = lab[i * 3 + 1] - dom.a, db = lab[i * 3 + 2] - dom.bb;
        if (dl * dl + da * da + db * db <= t2) { mask[i] = 0; hit++; }
      }
    }
    stats.panelPx += hit;
    dropped.push({ kind: 'panel', size: c.size, erased: hit, bbox: [c.minX, c.minY, c.maxX, c.maxY], rgb: [dom.r, dom.g, dom.b] });
  }

  // 3) 底部孤立小块（页码 / 指引箭头碎片）与全图微噪点
  for (const c of maskComponents(mask, w, h)) {
    const inFooter = c.minY > h * MANUAL_FOOTER_BAND;
    const tiny = c.size < n * MANUAL_FOOTER_MAX;
    const speck = c.size < n * MANUAL_SPECK_MAX;
    if ((inFooter && tiny) || speck) {
      for (const p of c.pixels) mask[p] = 0;
      stats.footerPx += inFooter && tiny ? c.size : 0;
      stats.speckPx += speck ? c.size : 0;
      dropped.push({ kind: speck ? 'speck' : 'footer', size: c.size, bbox: [c.minX, c.minY, c.maxX, c.maxY] });
    }
  }
  // 微噪点可能把统计里的 dropped 列表撑爆（一页上百个 3px 点），报告只留前 12 条 + 汇总计数
  stats.droppedPx = stats.thinPx + stats.dividerPx + stats.framePx + stats.panelPx + stats.footerPx + stats.speckPx;
  return { mask, stats, dropped };
}

/** 某一行里为 1 的像素数 */
function solidRow(mask, w, y) {
  let c = 0;
  for (let x = 0; x < w; x++) c += mask[y * w + x];
  return c;
}

/** 彩色统一页底（浅蓝 #D4EDFC、浅紫等）说明书页：以四边众数色为基准、叠加同族淡色背板色一起做
 *  4 邻域泛洪去背，再剥离空心框线 / 平涂面板（BOM 蓝框、黄 callout 框）/ 分栏竖线 / 页码 / 微噪点，只保留零件图。
 *  判据全部来自本页像素统计（borderUniformity + bg 非近白），不含任何硬编码底色作主判据。
 *  返回 null 表示“不是彩色统一页底”，由调用方继续往下退。 */
function extractUniformBgManualMask(rgba, lab, w, h, bgInfo) {
  const n = w * h;
  if (w < 64 || h < 64) return null;
  if (bgInfo.uniformity < MANUAL_UNIFORM_MIN) return null;
  // bg 是近白也走本路（以前这里直接 return null 交给 ①，但 ① 的门槛是“四条边近白 ≥0.95”：
  // 白底封面页常有一条满版色带压住页边（实测 60239 封面一致度 0.908），于是 ① 不成立、
  // ② 又主动弃权，最终掉进 ③ 容差扫描，把满版彩图整片算成前景（fg 0.66）。
  // 现在改用“白底 + 多基准泛洪 + UI 剥离”：白零件靠“不与边界连通”保留，与 ① 同性质，且能剥掉色带/面板。
  // 同族淡色背板（步骤示意面板底）并入背景基准：否则整块面板底会被算成前景
  const backdrops = detectManualBackdrops(rgba, lab, w, h, bgInfo);
  // 中性满版色带（封面插画的天/地面）：满版彩图页上它是“背景”而不是零件
  const neutralBands = detectManualNeutralBands(rgba, lab, w, h, bgInfo);
  const bases = [{ L: bgInfo.L, a: bgInfo.a, bb: bgInfo.bb }, ...backdrops, ...neutralBands];
  const { bg: bgPix, count } = bases.length > 1
    ? floodFillMultiBg(lab, w, h, bases, MANUAL_UNIFORM_DE)
    : floodFillUniformBg(lab, w, h, bgInfo, MANUAL_UNIFORM_DE);
  const raw = new Uint8Array(n);
  for (let i = 0; i < n; i++) raw[i] = bgPix[i] ? 0 : 1;
  const rawFg = countFg(raw);
  // 泛洪把整页都吞进背景（bg 估错）或前景几乎占满（页底未被去背）→ 判失败，让调用方继续退
  if (rawFg < n * 0.002 || rawFg > n * 0.85) return null;
  const { mask, stats, dropped, mode } = stripManualChromeSafely(raw, rgba, lab, w, h, n, bgInfo);
  return {
    mask, rgba, w, h, bgRatio: 1 - countFg(mask) / n, count, chrome: stats, chromeMode: mode, chromeDropped: dropped.slice(0, 12),
    backdrops: backdrops.map((b) => ({ r: b.r, g: b.g, b: b.b })),
    neutralBands: neutralBands.map((b) => ({ r: b.r, g: b.g, b: b.b })),
    maskConfidence: bgInfo.uniformity, degraded: false, manual: true,
    maskPath: 'uniform-bg-flood',
    bg: { r: bgInfo.r, g: bgInfo.g, b: bgInfo.b },
    borderUniformity: bgInfo.uniformity,
  };
}

/** 掩膜前景像素数 */
function countFg(mask) {
  let c = 0;
  for (let i = 0; i < mask.length; i++) c += mask[i];
  return c;
}

/** 对已泛洪出的前景掩膜跑 UI 杂质剥离，带“擦空”兜底：标准模式擦得几乎为空时退回保守模式，
 *  仍为空则原样返回泛洪结果。三条说明书页路径共用（白底页也有 BOM 蓝框 / 黄 callout / 页码）。
 *  返回 { mask, stats, dropped, mode }。 */
function stripManualChromeSafely(rawMask, rgba, lab, w, h, n, bgInfo) {
  const rawFg = countFg(rawMask);
  let mask = new Uint8Array(rawMask);
  let { stats, dropped } = stripManualChrome(mask, rgba, lab, w, h, n, bgInfo);
  let fg = countFg(mask);
  let mode = 'standard';
  if (fg < n * 0.005) {
    mask = new Uint8Array(rawMask);
    ({ stats, dropped } = stripManualChrome(mask, rgba, lab, w, h, n, bgInfo, { conservative: true }));
    fg = countFg(mask);
    mode = 'conservative';
  }
  if (fg === 0) {   // 兜底：保守模式仍为空 → 直接用泛洪结果（不做任何剥离）
    mask = new Uint8Array(rawMask);
    fg = rawFg;
    mode = 'raw';
  }
  return { mask, stats, dropped, mode, fg };
}

/** 说明书页（kind:'manual'）前景掩膜。三条路径按数据判定，返回值用 maskPath 区分：
 *  ① 'near-white-flood'：四条边近白占比 ≥ MANUAL_BORDER_OK（白底页），泛洪近白区域取反为前景；
 *     泛洪后同样跑 UI 杂质剥离——白底官方说明书页一样有 BOM 蓝框 / 黄 callout / 分栏竖线 / 页码，
 *     不剥离就会把这些 UI 当零件（合成页实测 IoU 只有 0.54）。
 *  ② 'uniform-bg-flood'：边框一致度 ≥ MANUAL_UNIFORM_MIN 的统一页底（浅蓝/浅紫/白底封面等）——
 *     背景基准取四边像素众数色，并把同族淡色背板 / 中性满版色带并入基准做多基准泛洪，
 *     之后剥离空心框线 / 平涂面板 / 高彩度 callout 框 / 分栏竖线 / 页码 / 指引线 / 微噪点；
 *  ③ 'photo-sweep-fallback'：以上均不成立（页边被满版彩图打乱、一致度 < 0.60），退回实拍容差扫描。
 *  三条路径都跳过照片专用的椭圆窗保底与 degraded 标记（说明书页掩膜可用于打分）。
 *  返回值额外带 bg（边界众数色 RGB）、borderUniformity（边框一致度）与 maskPath，便于逐页复核走了哪条路。 */
export async function extractManualMask(photoBuf, { height = MASK_HEIGHT } = {}) {
  const { data: rgba, w, h } = await decodeRGBA(photoBuf, height);
  const lab = rgbaToLab(rgba, w * h);
  const n = w * h;
  // 背景基准一次估出来，三条路径共用（诊断字段 bg / borderUniformity 也从这里出）
  const bgInfo = estimateManualBackground(rgba, lab, w, h);
  const diag = { bg: { r: bgInfo.r, g: bgInfo.g, b: bgInfo.b }, borderUniformity: bgInfo.uniformity };
  // ① 白底：四条边近白占比达标 → 近白泛洪去背（白零件靠“不与边界连通”保留），再剥 UI 杂质
  const white = nearWhiteMap(lab, n);
  const border = borderBackgroundRatio(white, w, h);
  if (border >= MANUAL_BORDER_OK) {
    const { bg, count } = floodFillNearWhite(white, w, h);
    const raw = new Uint8Array(n);
    for (let i = 0; i < n; i++) raw[i] = bg[i] ? 0 : 1;
    const { mask, stats, dropped, mode } = stripManualChromeSafely(raw, rgba, lab, w, h, n, bgInfo);
    return { mask, rgba, w, h, bgRatio: 1 - countFg(mask) / n, count, maskConfidence: border, degraded: false, manual: true,
      chrome: stats, chromeMode: mode, chromeDropped: dropped.slice(0, 12), ...diag, maskPath: 'near-white-flood' };
  }
  // ② 统一页底（浅蓝/浅紫/白底封面等）：众数色（+ 淡色背板 / 中性满版色带）泛洪 + UI 杂质剥离
  const uniform = extractUniformBgManualMask(rgba, lab, w, h, bgInfo);
  if (uniform) return { ...uniform, ...diag };
  // ③ 前两张假设都不成立：退回实拍容差扫描，但仍不用椭圆保底、不标 degraded
  const { accepted, best } = sweepTolerances(lab, w, h);
  const use = accepted ?? best;
  const raw = new Uint8Array(n);
  for (let i = 0; i < n; i++) raw[i] = use.bg[i] ? 0 : 1;
  const { mask, stats, dropped, mode } = stripManualChromeSafely(raw, rgba, lab, w, h, n, bgInfo);
  return { mask, rgba, w, h, tol: use.tol, bgRatio: 1 - countFg(mask) / n, maskConfidence: use.border, degraded: false, manual: true,
    chrome: stats, chromeMode: mode, chromeDropped: dropped.slice(0, 12),
    whiteFallback: true, ...diag, maskPath: 'photo-sweep-fallback' };
}

