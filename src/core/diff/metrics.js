/**
 * @fileoverview 掩膜几何度量、粗色分类网格结构分、联合分数公式、对称度与内部边缘梯度分。
 */

export const CLIP_EDGE_RATIO = 0.15;  // 画幅裁切判据：某条边上前景像素占比超过它即视为模型被拍出画面

const srgbToLin = (c8) => { const c = c8 / 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const labF = (t) => (t > 0.008856451679035631 ? Math.cbrt(t) : (903.2962962 * t + 16) / 116);
const LIN_TABLE = new Float64Array(256);
for (let c8 = 0; c8 < 256; c8++) LIN_TABLE[c8] = srgbToLin(c8);

/** RGBA 原始字节 → Float64Array 的 CIELAB（L=0..100，a/b 为真实有符号值，步长 3） */
export function rgbaToLab(rgba, n) {
  const lab = new Float64Array(n * 3);
  for (let i = 0; i < n; i++) {
    const r = LIN_TABLE[rgba[i * 4]], g = LIN_TABLE[rgba[i * 4 + 1]], b = LIN_TABLE[rgba[i * 4 + 2]];
    const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
    const y = 0.2126729 * r + 0.7151522 * g + 0.0721750 * b;
    const z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883;
    const fx = labF(x), fy = labF(y), fz = labF(z);
    lab[i * 3] = 116 * fy - 16;
    lab[i * 3 + 1] = 500 * (fx - fy);
    lab[i * 3 + 2] = 200 * (fy - fz);
  }
  return lab;
}

export function maskCentroid(mask, w, h) {   // 掩膜质心（像素坐标）；空掩膜返回 null
  let sx = 0, sy = 0, n = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) { sx += x; sy += y; n++; }
  return n ? { x: sx / n, y: sy / n, count: n } : null;
}

export function maskBBox(mask, w, h) {   // 掩膜包围盒 { minX, minY, maxX, maxY }；空掩膜返回 null
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return minX === Infinity ? null : { minX, minY, maxX, maxY };
}

export function maskAspect(mask, w, h) {   // 掩膜包围盒长宽比（宽/高）
  const b = maskBBox(mask, w, h);
  return b ? (b.maxX - b.minX + 1) / (b.maxY - b.minY + 1) : null;
}

/** 说明书页右下角页码字形是否残留：找出**完全落在**页码窄带（x ≥ 0.94w、y ≥ 0.93h）内
 *  且面积 < 1.5% 页面积的连通分量，返回它们覆盖的像素数之和（0 = 干净）。
 *  只统计“整块都在带内的小分量”——模型/插画伸进页角的像素属于大分量，不算页码。
 *  窄带取自 60239 实测：页码字形落在 x∈[0.955,0.978]w、y∈[0.938,0.960]h。 */
export function manualPageNumberPixels(mask, w, h) {
  const n = w * h;
  if (!n) return 0;
  const x0 = Math.floor(w * 0.94), y0 = Math.floor(h * 0.93);
  const maxSize = n * 0.015;
  const vis = new Uint8Array(n), queue = new Int32Array(n);
  let total = 0;
  for (let s = y0 * w + x0; s < n; s++) {
    if (!mask[s] || vis[s]) continue;
    let qh = 0, qt = 0;
    queue[qt++] = s; vis[s] = 1;
    let minX = s % w, maxX = minX, minY = (s / w) | 0, maxY = minY;
    while (qh < qt) {
      const c = queue[qh++], cx = c % w, cy = (c / w) | 0;
      if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
      if (cx > 0 && mask[c - 1] && !vis[c - 1]) { vis[c - 1] = 1; queue[qt++] = c - 1; }
      if (cx < w - 1 && mask[c + 1] && !vis[c + 1]) { vis[c + 1] = 1; queue[qt++] = c + 1; }
      if (cy > 0 && mask[c - w] && !vis[c - w]) { vis[c - w] = 1; queue[qt++] = c - w; }
      if (cy < h - 1 && mask[c + w] && !vis[c + w]) { vis[c + w] = 1; queue[qt++] = c + w; }
    }
    if (minX >= x0 && minY >= y0 && qt < maxSize) total += qt;
  }
  return total;
}

export function aspectSim(a1, a2) {   // 长宽比相似度 0–1
  return a1 > 0 && a2 > 0 ? Math.min(a1, a2) / Math.max(a1, a2) : 0;
}

/** 把 b 平移 (dx, dy) 后与 a 在同一 w×h 画布上算 IoU（平移出界的部分丢弃） */
export function shiftedIoU(a, b, w, h, dx = 0, dy = 0) {
  let na = 0, nb = 0, inter = 0;
  for (let i = 0; i < a.length; i++) { na += a[i]; nb += b[i]; }
  if (!na || !nb) return 0;
  for (let y = 0; y < h; y++) {
    const by = y - dy;
    if (by < 0 || by >= h) continue;
    for (let x = 0; x < w; x++) {
      const bx = x - dx;
      if (bx < 0 || bx >= w) continue;
      if (a[y * w + x] && b[by * w + bx]) inter++;
    }
  }
  return inter / (na + nb - inter);
}

/** 尺度归一 IoU：b 以自身质心 cb 为中心缩放 s、再平移使 cb 对齐 a 的质心 ca 后与 a 求交并。
 *  实拍中模型占幅由拍摄距离决定、渲染按包围盒取景，二者天然不同；不归一会让 IoU 度量“取景”
 *  而不是“形状”。并集用变换后掩膜的实际像素数（近似 s²·|b|）。 */
export function scaledShiftedIoU(a, b, w, h, ca, cb, s = 1) {
  let na = 0;
  for (let i = 0; i < a.length; i++) na += a[i];
  if (!na) return 0;
  // 逆映射构造变换后掩膜：目标像素 (x,y) 属于 T(B) 当且仅当其原像落在 b 内。
  // （正映射按源像素打点在 s>1 时会留下稀疏空洞，不是实心区域。）
  const tb = new Uint8Array(w * h);
  let ntb = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const qx = Math.round(cb.x + (x - ca.x) / s), qy = Math.round(cb.y + (y - ca.y) / s);
    if (qx < 0 || qx >= w || qy < 0 || qy >= h) continue;
    if (b[qy * w + qx]) { tb[y * w + x] = 1; ntb++; }
  }
  if (!ntb) return 0;
  let inter = 0;
  for (let i = 0; i < a.length; i++) if (a[i] && tb[i]) inter++;
  return inter / (na + ntb - inter);
}

export function rgbHistogram(rgba, w, h, mask) {   // 掩膜内 RGB 4×4×4 直方图（归一化）；空掩膜返回 null
  const hist = new Float64Array(64);
  let n = 0;
  for (let i = 0; i < w * h; i++) if (mask[i]) {
    hist[(rgba[i * 4] >> 6) * 16 + (rgba[i * 4 + 1] >> 6) * 4 + (rgba[i * 4 + 2] >> 6)]++;
    n++;
  }
  if (!n) return null;
  for (let i = 0; i < 64; i++) hist[i] /= n;
  return hist;
}

export function cosineSim(a, b) {   // 余弦相似度
  if (!a || !b) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

// ------------------------------------------------------------------ 粗色类（色块结构度量的基础）
// 9 类：黑/灰/白（无彩色，按 L 分）+ 红（含深红）/ 橙黄（含黄与棕=深橙黄）/ 绿 / 蓝（含深蓝）/ 紫 / 粉。
// 紫与粉必须分家：灯笼照片里淡紫板与粉件是关键区分项——粉落在红区高明度侧（b≈0），
// 紫落在蓝侧（b<0）；淡紫（低饱和高明度）与真蓝靠 L/彩度再细分。
export const COLOR_CLASS_NAMES = ['黑', '灰', '白', '红', '橙黄', '绿', '蓝', '紫', '粉'];

/** Lab → 粗色类索引（纯函数，阈值见注释）：
 *  彩度 c<10 视为无彩色按 L 分黑(<25)/灰/白(>75)；
 *  有彩色按色相角 h=atan2(b,a)（0°=+a 红方向，90°=+b 黄方向）分区：
 *  h<20∪h≥336 → 粉（红—品红区高明度侧，含亮粉/深粉/品红≈337°；目录内红色全部落在 h 24°~40°，不受影响）；
 *  20≤h<45 → 红（含深红）；45≤h<102 → 橙黄（黄≈93°、亮浅黄≈98°、橙≈55°、棕=深橙黄≈50°）；102≤h<195 → 绿；
 *  195≤h<270 → 蓝；270≤h<310 且 L≥55 且 c<45 → 紫（淡紫），否则蓝；310≤h<336 → 紫。 */
export function labColorClass(L, a, b) {
  const c = Math.sqrt(a * a + b * b);
  if (c < 10) return L < 25 ? 0 : L > 75 ? 2 : 1;
  const h = (Math.atan2(b, a) * 180 / Math.PI + 360) % 360;
  if (h < 20 || h >= 336) return 8;                       // 粉（亮粉/深粉/品红，与红按色相角分家）
  if (h < 45) return 3;                                   // 红（含深红）
  if (h < 102) return 4;                                  // 橙黄（含亮浅黄≈98°、棕=深橙黄）
  if (h < 195) return 5;                                  // 绿（含黄绿、-a 纯绿 180° 与偏光薄荷绿/青绿 h<195°）
  if (h < 270) return 6;                                  // 蓝
  if (h < 310) return L >= 55 && c < 45 ? 7 : 6;          // 淡紫 vs 真蓝
  return 7;                                               // 紫
}

/** RGB → 粗色类名称字符串（复用 rgbaToLab 做 sRGB→Lab 换算） */
export function colorClass(r, g, b) {
  const lab = rgbaToLab(new Uint8Array([r, g, b, 255]), 1);
  return COLOR_CLASS_NAMES[labColorClass(lab[0], lab[1], lab[2])];
}

/** 整图 RGBA（n 像素）→ 粗色类索引数组（与像素一一对应的 Uint8Array） */
export function colorClassImage(rgba, n) {
  const lab = rgbaToLab(rgba, n);
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = labColorClass(lab[i * 3], lab[i * 3 + 1], lab[i * 3 + 2]);
  return out;
}

/** 掩膜内 9 类 CIELAB 感知色类直方图（归一化）：消除实拍白平衡/曝光在 RGB 64/128/192 硬分桶边界上的阶跃断崖 */
export function colorClassHistogram(classes, mask) {
  const hist = new Float64Array(COLOR_CLASS_NAMES.length);
  let n = 0;
  for (let i = 0; i < mask.length; i++) if (mask[i]) { hist[classes[i]]++; n++; }
  if (!n) return null;
  for (let i = 0; i < hist.length; i++) hist[i] /= n;
  return hist;
}

/** 色块结构相似度：两图掩膜按现有质心+面积比尺度对齐后，取对齐掩膜的并集 bbox 划 16×16 网格；
 *  每格分别统计两图格内掩膜像素的众数粗色类（格内无该图掩膜像素记“空”），
 *  structureSim = 众数色类相同的非空格数 / 非空格总数（双空格不计入分母）。
 *  A/B 形如 { mask: Uint8Array, classes: Uint8Array(colorClassImage 输出), w, h }，纯函数可单测。 */
export function gridStructureSim(A, B, { grid = 16, aligned = false } = {}) {
  const W = Math.max(A.w, B.w), H = Math.max(A.h, B.h);
  const ma = padMask(A.mask, A.w, A.h, W, H), mb = padMask(B.mask, B.w, B.h, W, H);
  let tb, tcb;
  if (aligned && B.w === W && B.h === H) {
    tb = mb;
    tcb = B.classes;
  } else {
    const ca = maskCentroid(ma, W, H), cb = maskCentroid(mb, W, H);
    if (!ca || !cb) return 0;
    let areaA = 0, areaB = 0;
    for (let i = 0; i < ma.length; i++) { areaA += ma[i]; areaB += mb[i]; }
    const scale = Math.min(4, Math.max(0.25, Math.sqrt(areaA / Math.max(1, areaB))));
    // 与 scaledShiftedIoU 同一变换（逆映射）：画布像素 p 属于 T(B) 当且仅当其原像落在 B 掩膜内，同时搬运色类索引
    tb = new Uint8Array(W * H); tcb = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const qx = Math.round(cb.x + (x - ca.x) / scale), qy = Math.round(cb.y + (y - ca.y) / scale);
      if (qx < 0 || qx >= W || qy < 0 || qy >= H) continue;
      if (mb[qy * W + qx]) { tb[y * W + x] = 1; tcb[y * W + x] = B.classes[qy * B.w + qx]; }
    }
  }
  const ba = maskBBox(ma, W, H), bb2 = maskBBox(tb, W, H);
  if (!ba || !bb2) return 0;
  const minX = Math.min(ba.minX, bb2.minX), minY = Math.min(ba.minY, bb2.minY);
  const spanX = Math.max(ba.maxX, bb2.maxX) - minX + 1, spanY = Math.max(ba.maxY, bb2.maxY) - minY + 1;
  const votesA = new Int32Array(COLOR_CLASS_NAMES.length), votesB = new Int32Array(COLOR_CLASS_NAMES.length);
  let match = 0, total = 0;
  for (let gy = 0; gy < grid; gy++) {
    const y0 = minY + Math.floor(gy * spanY / grid), y1 = minY + Math.floor((gy + 1) * spanY / grid);
    for (let gx = 0; gx < grid; gx++) {
      const x0 = minX + Math.floor(gx * spanX / grid), x1 = minX + Math.floor((gx + 1) * spanX / grid);
      votesA.fill(0); votesB.fill(0);
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
        const i = y * W + x;
        if (ma[i]) votesA[A.classes[y * A.w + x]]++;
        if (tb[i]) votesB[tcb[i]]++;
      }
      const mode = (v) => { let best = -1, n = 0; for (let k = 0; k < v.length; k++) if (v[k] > n) { n = v[k]; best = k; } return best; };
      const clsA = mode(votesA), clsB = mode(votesB);   // -1 = 空
      if (clsA < 0 && clsB < 0) continue;               // 双空格不计
      total++;
      if (clsA >= 0 && clsA === clsB) match++;
    }
  }
  return total ? match / total : 0;
}

/** 圆周加权中位数（角度单位度，返回规范角 [0,360)）：最小化 Σ w_i·circDist(δ, δ_i) 的 δ。
 *  候选集 = 各样本角 + 相邻候选（圆周排序后）的正向中点，保证跨 0° 环绕时也能取到短弧上的解
 *  （线性中位数会把 [350,356,4,10] 排到 180° 的背面）；平局取规范角最小者，确定性可单测。
 *  joint 模式用它估计全组共享的全局 yaw 偏移 Δ，样本权重 = 各照片粗扫最优分数。 */
export function weightedCircularMedian(samples) {
  const valid = (samples || []).filter((s) => Number.isFinite(s.delta) && Number.isFinite(s.weight) && s.weight > 0);
  if (!valid.length) return 0;
  const norm = (d) => ((d % 360) + 360) % 360;
  if (valid.length === 1) return norm(valid[0].delta);
  const cand = new Set(valid.map((s) => norm(s.delta)));
  const sorted = [...cand].sort((x, y) => x - y);
  for (let i = 0; i < sorted.length; i++) {   // 相邻候选的正向弧中点（含首尾环绕）
    const a = sorted[i], b = sorted[(i + 1) % sorted.length];
    cand.add(norm(a + ((b - a + 360) % 360) / 2));
  }
  const dist = (x, y) => { const d = Math.abs(x - y) % 360; return Math.min(d, 360 - d); };
  let best = null;
  for (const c of cand) {
    let cost = 0;
    for (const s of valid) cost += s.weight * dist(c, norm(s.delta));
    if (!best || cost < best.cost - 1e-9 || (Math.abs(cost - best.cost) <= 1e-9 && c < best.at)) best = { at: c, cost };
  }
  return best.at;
}

/** 圆周加权众数（角度单位度）：把样本按 15° 量化投票（roll 只有 0/90/180/270 四档），
 *  取权重最大的档；平票取较小编号（0 < 90 < 180 < 270），确定性可单测。
 *  joint 模式用它把"相机滚转"作为一个全组共享量来定，而不是逐照片择优。 */
/** 圆周离散度（度）：各样本与加权圆周中位数的圆周距离的加权平均。
 *  0 = 所有照片给出的偏移完全一致；数值越大说明"这组照片的偏移"根本不是同一个量。
 *  joint 模式用它决定是否采纳全局 yaw 偏移（见 runDiff）。 */
export function circularDispersion(samples) {
  const valid = (samples || []).filter((s) => Number.isFinite(s.delta) && Number.isFinite(s.weight) && s.weight > 0);
  if (valid.length < 2) return 0;
  const center = weightedCircularMedian(valid);
  const norm = (d) => ((d % 360) + 360) % 360;
  const dist = (x, y) => { const d = Math.abs(norm(x) - norm(y)) % 360; return Math.min(d, 360 - d); };
  let s = 0, w = 0;
  for (const v of valid) { s += dist(v.delta, center) * v.weight; w += v.weight; }
  return w ? s / w : 0;
}

export function weightedCircularMode(samples, bin = 15) {
  const valid = (samples || []).filter((s) => Number.isFinite(s.delta) && Number.isFinite(s.weight) && s.weight > 0);
  if (!valid.length) return 0;
  const norm = (d) => ((d % 360) + 360) % 360;
  const buckets = new Map();
  for (const s of valid) {
    const k = Math.round(norm(s.delta) / bin) * bin % 360;
    buckets.set(k, (buckets.get(k) || 0) + s.weight);
  }
  let bestKey = null, bestW = -1;
  for (const [k, w] of [...buckets].sort((a, b) => a[0] - b[0])) {
    if (w > bestW + 1e-9) { bestW = w; bestKey = k; }
  }
  return bestKey ?? 0;
}

/** 画幅裁切检测：掩膜贴到图像边界（某条边上前景占比 > 50%）即判定"模型被拍出画面"。
 *  返回贴边的方向数组（如 ['-x','+x']），未贴边返回 null。裁切照片的轮廓长宽比会偏小/偏大，
 *  比例罚分与长宽比相似度反映的是取景而不是模型几何——迭代模型前应先把这类照片补拍或重新取景。 */
export function frameClipped(maskInfo) {
  const { mask, w, h } = maskInfo;
  if (!mask || !w || !h) return null;
  const edges = [];
  const ratio = (test) => { let hit = 0; for (let t = 0; t < test.length; t++) hit += test[t]; return hit / Math.max(1, test.length); };
  const top = [], bottom = [], left = [], right = [];
  for (let x = 0; x < w; x++) { top.push(mask[x]); bottom.push(mask[(h - 1) * w + x]); }
  for (let y = 0; y < h; y++) { left.push(mask[y * w]); right.push(mask[y * w + w - 1]); }
  if (ratio(top) > CLIP_EDGE_RATIO) edges.push('+y');
  if (ratio(bottom) > CLIP_EDGE_RATIO) edges.push('-y');
  if (ratio(left) > CLIP_EDGE_RATIO) edges.push('-x');
  if (ratio(right) > CLIP_EDGE_RATIO) edges.push('+x');
  return edges.length ? edges : null;
}

/** 照片粗扫 roll 与全局 roll 的分歧度：返回 { disagree, total, ids } —— 与全局 roll 不同的
 *  照片数与照片总数。roll 分歧不为 0 说明这组照片的拍摄方向不统一（有人横着拍），
 *  joint 仍按全局 roll 统一打分，但报告要如实标出来，不能假装一致。 */
export function rollDisagreement(items, globalRoll) {
  const norm = (d) => ((d % 360) + 360) % 360;
  const ids = items.filter((it) => !isTopDown(it.row, it.coarse) && norm(it.coarse.roll) !== norm(globalRoll)).map((it) => it.row.id);
  return { disagree: ids.length, total: items.filter((it) => !isTopDown(it.row, it.coarse)).length, ids };
}

/** 俯视/仰视照片（|elevation| ≥ 70°）对相机滚转本身不敏感——绕视线转 90° 得到的是同一张俯视图，
 *  粗扫选出的 roll 只是得分噪声。它们不参与全局 roll 投票，也不计入 roll 分歧。 */
export function isTopDown(row, coarse) {
  const el = Number(coarse?.el ?? row.elevation ?? 0);
  return Math.abs(el) >= 70;
}

// ------------------------------------------------------------------ 打分
// 联合总分权重（joint/fixed 模式，和 = 1）：
// 严格执行“零件位置与几何结构占绝对大头（95%），颜色仅作辅助参考（5%）”原则：
//  0.45 轮廓位置 IoU（silhouetteIoU，质心+面积比尺度归一）—— 零件投影位置第一主信号
//  0.18 未归一原始位置 IoU（silhouetteIoURaw）—— 绝对位置与整体长宽胖瘦比例惩罚
//  0.22 空间结构与外围构件位置度（structureSim：实拍对账下 75% 为外围悬臂/立柱位置重合度 + 16×16 网格占空比 + 轴对称度，25% 为局部色块拓扑）
//  0.10 包围盒长宽比相似度（bboxAspectSim）—— 整体几何比例
//  0.05 掩膜内颜色直方图余弦（colorSim）—— 颜色仅占 5%，彻底杜绝靠凑颜色掩盖零件位置错位
// sweep 模式沿用旧公式 0.5*IoU + 0.2*aspect + 0.3*color（pairWith 返回的 score 字段）。
export const JOINT_W = { iou: 0.45, aspect: 0.10, color: 0.05, structure: 0.22, rawIou: 0.18 };

/** joint/fixed 模式的总分（纯函数，输入 pairWith/scorePair 返回的度量对象） */
export function jointScore(m) {
  return JOINT_W.iou * m.silhouetteIoU + JOINT_W.aspect * m.bboxAspectSim + JOINT_W.color * m.colorSim
    + JOINT_W.structure * (m.structureSim ?? 0) + JOINT_W.rawIou * m.silhouetteIoURaw;
}

/** 掩膜绕质心的 4 轴镜像对称度（0~1）：分别计算水平/垂直（0°/90°）与两条对角线（±45°）镜像翻转后的平均 IoU，取较优正交轴对。
 *  正交十字/对称主体无论正放（+）还是 45° 斜放（X），其主轴镜像 IoU 均高达 0.80~0.98；
 *  若模型把居中悬臂拼成“风车状错位”（四条臂各偏一侧，仅有旋转对称而无镜像对称），镜像翻转后四臂彼此错开，对称度骤降。 */
export function maskSymmetry(mask, w, h, c = null) {
  return maskSymmetryAxes(mask, w, h, c).symmetry;
}

/** maskSymmetry 的**逐轴**版本（同一算法，数值口径不变）：返回四个镜像轴的 IoU 与融合值。
 *  - x：水平镜像（左右翻转，绕竖直轴）
 *  - y：垂直镜像（上下翻转，绕水平轴）
 *  - d1/d2：两条对角镜像
 *  symmetry = max(0.5*(x+y), 0.5*(d1+d2))，与 maskSymmetry 逐位相同。
 *  纯诊断用途：底视 roll=90/270 时「两侧对称」到底指哪条轴，只有逐轴数值能说清。 */
export function maskSymmetryAxes(mask, w, h, c = null) {
  const cent = c || maskCentroid(mask, w, h);
  if (!cent) return { x: 0, y: 0, d1: 0, d2: 0, symmetry: 0 };
  const cx = cent.x, cy = cent.y;
  // 四个镜像轴各自一趟全图。**不做逐像素数组分配**（更早的实现 mapFn 返回 [rx, ry] 小数组，
  // 349696 像素 × 4 轴 = 每次 140 万个临时数组，是 GC 的主要来源）。
  // 实测「四轴融合成单趟」反而更慢（每像素多算 3 组镜像坐标，四个累加器让寄存器溢出），
  // 所以保持四趟、但把水平/垂直镜像的边界检查收敛成单轴判断。
  const reflIoU = (mode) => {
    let inter = 0, union = 0;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const a = mask[row + x];
        let rx, ry;
        if (mode === 0) { rx = Math.round(2 * cx - x); ry = y; }                            // 水平镜像
        else if (mode === 1) { rx = x; ry = Math.round(2 * cy - y); }                        // 垂直镜像
        else if (mode === 2) { rx = Math.round(cx + (y - cy)); ry = Math.round(cy + (x - cx)); }  // 主对角
        else { rx = Math.round(cx - (y - cy)); ry = Math.round(cy - (x - cx)); }              // 副对角
        const b = (rx >= 0 && rx < w && ry >= 0 && ry < h) ? mask[ry * w + rx] : 0;
        if (a || b) {
          union++;
          if (a && b) inter++;
        }
      }
    }
    return union > 0 ? inter / union : 0;
  };
  const symX = reflIoU(0);
  const symY = reflIoU(1);
  const symD1 = reflIoU(2);
  const symD2 = reflIoU(3);
  return {
    x: symX, y: symY, d1: symD1, d2: symD2,
    symmetry: Math.max(0.5 * (symX + symY), 0.5 * (symD1 + symD2)),
  };
}

/** 纯几何零件位置深度度量（0% 颜色依赖）：
 *  1) peripheralIoU（外围悬臂/立柱/端头位置重合度）：统计质心外围区（r ≥ 0.42·r_rms）的精确 IoU，防止靠中心大块重合掩盖四周悬臂错位；
 *  2) cellOccupancySim（16×16 空间网格零件占空比一致度）：每个非空网格内前景填充率之差的补数 1 - |fa - fb|；
 *  3) photoSymmetry / renderSymmetry / chiralMismatch（轴对称与防风车错位检测）。 */
export function computePositionMetrics(ma, mb, W, H, ca, cb, scale, { grid = 16 } = {}) {
  if (!ca || !cb) {
    return { positionSim: 0, peripheralIoU: 0, cellOccupancySim: 0, photoSymmetry: 0, renderSymmetry: 0, chiralMismatch: false, symmetryAxes: null };
  }
  const tb = new Uint8Array(W * H);
  let r2Sum = 0, na = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (ma[i]) {
        na++;
        const dx = x - ca.x, dy = y - ca.y;
        r2Sum += dx * dx + dy * dy;
      }
      const qx = Math.round(cb.x + (x - ca.x) / scale), qy = Math.round(cb.y + (y - ca.y) / scale);
      if (qx >= 0 && qx < W && qy >= 0 && qy < H && mb[qy * W + qx]) tb[i] = 1;
    }
  }
  if (!na) {
    return { positionSim: 0, peripheralIoU: 0, cellOccupancySim: 0, photoSymmetry: 0, renderSymmetry: 0, chiralMismatch: false, symmetryAxes: null };
  }
  const rCut2 = 0.65 * 0.65 * (r2Sum / na);
  let pInter = 0, pUnion = 0, allInter = 0, allUnion = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x, a = ma[i], b = tb[i];
      if (!a && !b) continue;
      allUnion++;
      if (a && b) allInter++;
      const dx = x - ca.x, dy = y - ca.y;
      if (dx * dx + dy * dy >= rCut2) {
        pUnion++;
        if (a && b) pInter++;
      }
    }
  }
  const peripheralIoU = pUnion > 0 ? pInter / pUnion : (allUnion > 0 ? allInter / allUnion : 0);

  const ba = maskBBox(ma, W, H), bb2 = maskBBox(tb, W, H);
  let cellOccupancySim = 0;
  if (ba && bb2) {
    const minX = Math.min(ba.minX, bb2.minX), minY = Math.min(ba.minY, bb2.minY);
    const spanX = Math.max(ba.maxX, bb2.maxX) - minX + 1, spanY = Math.max(ba.maxY, bb2.maxY) - minY + 1;
    let occSum = 0, activeCells = 0;
    for (let gy = 0; gy < grid; gy++) {
      const y0 = minY + Math.floor(gy * spanY / grid), y1 = Math.max(y0 + 1, minY + Math.floor((gy + 1) * spanY / grid));
      for (let gx = 0; gx < grid; gx++) {
        const x0 = minX + Math.floor(gx * spanX / grid), x1 = Math.max(x0 + 1, minX + Math.floor((gx + 1) * spanX / grid));
        let caCnt = 0, cbCnt = 0, cellArea = 0;
        for (let y = y0; y < y1 && y < H; y++) {
          for (let x = x0; x < x1 && x < W; x++) {
            const i = y * W + x;
            cellArea++;
            if (ma[i]) caCnt++;
            if (tb[i]) cbCnt++;
          }
        }
        if (!caCnt && !cbCnt) continue;
        activeCells++;
        occSum += 1 - Math.abs(caCnt - cbCnt) / Math.max(1, cellArea);
      }
    }
    cellOccupancySim = activeCells > 0 ? occSum / activeCells : 0;
  }

  const photoAxes = maskSymmetryAxes(ma, W, H, ca);
  const renderAxes = maskSymmetryAxes(tb, W, H, ca);
  const photoSymmetry = photoAxes.symmetry;
  const renderSymmetry = renderAxes.symmetry;
  const symDrop = photoSymmetry - renderSymmetry;
  const chiralMismatch = photoSymmetry >= 0.72 && symDrop >= 0.10;
  const symSim = chiralMismatch
    ? Math.max(0, 1 - 2.2 * symDrop)
    : Math.max(0, 1 - Math.abs(symDrop));

  const positionSim = 0.45 * peripheralIoU + 0.35 * cellOccupancySim + 0.20 * symSim;
  // symmetryAxes 是**旁挂诊断**（不参与 positionSim / jointScore 的任何一项）：
  // 报告里要区分「底视 roll=90 时左右镜像是哪条轴」，只有逐轴数值能回答。
  return { positionSim, peripheralIoU, cellOccupancySim, photoSymmetry, renderSymmetry, chiralMismatch, symmetryAxes: { photo: photoAxes, render: renderAxes } };
}

// ------------------------------------------------------------------ 内部砖缝/纹理梯度相似度（纯诊断旁挂）
/**
 * internalEdgeSim：前景交集内部的**砖缝/纹理梯度分布**相似度（0..1，纯诊断字段）。
 *
 * 为什么要它：现有 silhouetteIoU / structureSim 只看「外形轮廓 + 色块占位」，
 * 一个把顶盖铺成整块大板、或把砖缝全部错成同一方向的模型，轮廓与色块可能都很像，
 * 但实拍里密布的砖缝（Sobel 边缘）在渲染里根本不存在。把它作为旁挂指标，
 * 可以在 diff 报告里一眼看出「轮廓对上了，但缝的纹理对不上」。
 *
 * 口径：
 *  1. 只在**前景交集**（photoMask && renderMask）里统计，并向内收缩 2px 以排除外轮廓本身的强梯度
 *     （外轮廓已经由 silhouetteIoU / peripheralIoU 负责，重复计权会让指标变成第二个 IoU）；
 *  2. 对两图各自算 Sobel 水平/垂直梯度幅值（在灰度图上），二值化成「边缘像素」（幅值 ≥ 内区分位数阈值）；
 *  3. 按 8×8 网格统计**边缘像素密度**（边缘数 / 有效交集像素数），比较两图密度分布的相似度：
 *     逐格 1 - |da - db| / max(da, db, eps)，再按格内有效像素数加权平均。
 *
 * **绝对不参与 jointScore / structureSim / score 的任何一项**（JOINT_W 权重由 P2 锁定），
 * 只在报告里作为诊断字段，方便人工判断「缝对不对」。
 *
 * @param {{mask:Uint8Array,rgba:Uint8Array,w:number,h:number}} A 实拍侧（未补边，左上角对齐）
 * @param {{mask:Uint8Array,rgba:Uint8Array,w:number,h:number}} B 渲染侧
 * @param {Uint8Array} ma 补边到 W×H 的照片掩膜
 * @param {Uint8Array} mb 补边到 W×H 的渲染掩膜
 * @param {{grid?:number,inset?:number,edgeFrac?:number}} opts grid=8 网格边长、inset=2 外轮廓内缩像素、
 *        edgeFrac=0.5 阈值取「合并 P95 强边缘」的多少比例
 */
export function internalEdgeSim(A, B, ma, mb, W, H, { grid = 8, inset = 2, edgeFrac = 0.5 } = {}) {
  const empty = { internalEdgeSim: null, edgeDensityA: null, edgeDensityB: null, edgeCells: 0 };
  if (!A || !B || !ma || !mb || W <= 2 * inset + 1 || H <= 2 * inset + 1) return empty;
  const n = W * H;

  // 1) 交集 + 向内收缩（4 邻域全在交集内才算内部；足以剔除 1~2px 的外轮廓带）
  //    同时记录内区 bbox：Sobel 与网格统计都只扫这块，避免在整张 350k 像素上白算。
  const inter = new Uint8Array(n);
  let interCount = 0;
  for (let i = 0; i < n; i++) if (ma[i] && mb[i]) { inter[i] = 1; interCount++; }
  if (interCount < 64) return empty;
  const inner = new Uint8Array(n);
  let innerCount = 0;
  let bx0 = W, by0 = H, bx1 = -1, by1 = -1;
  for (let y = inset; y < H - inset; y++) {
    const row = y * W;
    for (let x = inset; x < W - inset; x++) {
      const i = row + x;
      if (!inter[i]) continue;
      if (!inter[i - 1] || !inter[i + 1] || !inter[i - W] || !inter[i + W]) continue;
      inner[i] = 1;
      innerCount++;
      if (x < bx0) bx0 = x;
      if (x > bx1) bx1 = x;
      if (y < by0) by0 = y;
      if (y > by1) by1 = y;
    }
  }
  if (innerCount < 32 || bx1 < bx0 || by1 < by0) return empty;

  // 2) 两图的 Sobel 梯度幅值（只算内区 bbox 外扩 1px 的窗口：3×3 核所需邻居都在）
  //    只保留平方幅值做阈值比较，最后不开方（单调变换，分位数与比较结果完全不变）。
  const gradA = sobelMagSqPadded(A, ma, W, H, bx0 - 1, by0 - 1, bx1 + 1, by1 + 1);
  const gradB = sobelMagSqPadded(B, mb, W, H, bx0 - 1, by0 - 1, bx1 + 1, by1 + 1);

  // 3) 自适应阈值：**两图合并**的「强边缘水平」的一半（thr = 0.5 × pooledP95）。
  //    为什么不用分位数当阈值：
  //      · 各取各的分位数（如各自的 28% 分位）会让「边缘像素占比」恒等于 28%，密度差永远是 0；
  //      · 合并取分位数在**双峰**分布（平坦区 + 砖缝线）上也退化：两图的缝像素总数一旦正好落在
  //        分位点上，两边密度会同时被截成同一比例，密度差异被抹平。
  //    用 P95（强边缘，即砖缝/零件轮廓）的一半当门槛是「随对比度自适应、但密度仍由实际边缘量决定」
  //    的折中：高对比/多缝的一侧密度可达 0.2~0.35，低对比/光滑的一侧会显著更低。
  //    仍用直方图求分位，不做 70 万元素排序（旧实现实测单图 300~900ms）。
  const hist = new Uint32Array(GRAD_BINS);
  let histTotal = 0;
  for (let y = by0; y <= by1; y++) {
    const row = y * W;
    for (let x = bx0; x <= bx1; x++) {
      const i = row + x;
      if (!inner[i]) continue;
      hist[gradBin(gradA[i])]++;
      hist[gradBin(gradB[i])]++;
      histTotal += 2;
    }
  }
  if (!histTotal) return empty;
  const p95Bin = quantileBin(hist, histTotal, 0.95);
  const thrBin = Math.max(1, Math.floor(p95Bin * edgeFrac));

  // 4) 8×8 网格的边缘密度分布比较（按格内有效像素加权；网格仍按整幅 W×H 均分，只是跳过内区外）
  let wSum = 0, acc = 0, edgeCells = 0;
  let totEdgeA = 0, totInner = 0, totEdgeB = 0;
  for (let gy = 0; gy < grid; gy++) {
    const y0 = Math.max(by0, Math.floor(gy * H / grid));
    const y1 = Math.min(by1 + 1, Math.max(y0 + 1, Math.floor((gy + 1) * H / grid)));
    for (let gx = 0; gx < grid; gx++) {
      const x0 = Math.max(bx0, Math.floor(gx * W / grid));
      const x1 = Math.min(bx1 + 1, Math.max(x0 + 1, Math.floor((gx + 1) * W / grid)));
      let c = 0, ea = 0, eb = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * W;
        for (let x = x0; x < x1; x++) {
          const i = row + x;
          if (!inner[i]) continue;
          c++;
          if (gradBin(gradA[i]) >= thrBin) ea++;
          if (gradBin(gradB[i]) >= thrBin) eb++;
        }
      }
      if (!c) continue;
      totInner += c; totEdgeA += ea; totEdgeB += eb;
      if (ea > 0 || eb > 0) edgeCells++;
      const da = ea / c, db = eb / c;
      acc += (1 - Math.abs(da - db) / Math.max(da, db, 1e-6)) * c;
      wSum += c;
    }
  }
  if (!wSum || !totInner) return empty;
  return {
    internalEdgeSim: Math.max(0, Math.min(1, acc / wSum)),
    edgeDensityA: +(totEdgeA / totInner).toFixed(4),
    edgeDensityB: +(totEdgeB / totInner).toFixed(4),
    edgeCells,
  };
}

// Sobel 幅值上限 = 4 × 255 = 1020（gx、gy 各最大 1020，平方和后开方再取整后落在 0..1023）
const GRAD_BINS = 1024;
/** 平方幅值 → 幅值分桶（开方一次，单调不变序；只用于分位数与阈值比较） */
function gradBin(magSq) {
  const v = Math.sqrt(magSq);
  return v >= GRAD_BINS - 1 ? GRAD_BINS - 1 : (v | 0);
}
/** 直方图上的 q 分位分桶号（累加计数首次超过 q·total 的桶） */
function quantileBin(hist, total, q) {
  const target = Math.floor(total * q);
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i];
    if (acc > target) return i;
  }
  return hist.length - 1;
}

/** 把源图（src.w×src.h）的掩膜内灰度映射到 W×H 画布（左上角对齐，与 padMask 同规则），
 *  只在 [x0,x1]×[y0,y1] 窗口内做 Sobel，返回**平方梯度幅值**（未开方，调用方自行分桶）。
 *  灰度取 L 近似 0.299R + 0.587G + 0.114B；掩膜外恒 0（不参与内区统计）。 */
function sobelMagSqPadded(src, paddedMask, W, H, x0, y0, x1, y1) {
  const ax0 = Math.max(0, x0), ay0 = Math.max(0, y0);
  const ax1 = Math.min(W - 1, x1), ay1 = Math.min(H - 1, y1);
  const out = new Float32Array(W * H);
  const { rgba, w, h } = src;
  if (!rgba || ax1 < ax0 || ay1 < ay0) return out;
  // 灰度只需 Sobel 窗口 ±1 的邻域
  const gx0 = Math.max(0, ax0 - 1), gy0 = Math.max(0, ay0 - 1);
  const gx1 = Math.min(W - 1, ax1 + 1), gy1 = Math.min(H - 1, ay1 + 1);
  const gw = gx1 - gx0 + 1;
  const g = new Float32Array(gw * (gy1 - gy0 + 1));
  const cw = Math.min(w, gx1 + 1), ch = Math.min(h, gy1 + 1);
  for (let y = gy0; y < ch; y++) {
    const srow = y * w, grow = (y - gy0) * gw - gx0;
    for (let x = gx0; x < cw; x++) {
      if (!paddedMask[y * W + x]) continue;      // 用补边后的掩膜（与 inter/inner 同一坐标系）
      const si = (srow + x) * 4;
      g[grow + x] = 0.299 * rgba[si] + 0.587 * rgba[si + 1] + 0.114 * rgba[si + 2];
    }
  }
  for (let y = ay0; y <= ay1; y++) {
    const r0 = (y - 1 - gy0) * gw - gx0, r1 = (y - gy0) * gw - gx0, r2 = (y + 1 - gy0) * gw - gx0;
    const drow = y * W;
    for (let x = ax0; x <= ax1; x++) {
      const p00 = g[r0 + x - 1], p10 = g[r0 + x], p20 = g[r0 + x + 1];
      const p01 = g[r1 + x - 1], p21 = g[r1 + x + 1];
      const p02 = g[r2 + x - 1], p12 = g[r2 + x], p22 = g[r2 + x + 1];
      const dx = (p20 + 2 * p21 + p22) - (p00 + 2 * p01 + p02);
      const dy = (p02 + 2 * p12 + p22) - (p00 + 2 * p10 + p20);
      out[drow + x] = dx * dx + dy * dy;
    }
  }
  return out;
}

export function padMask(m, w, h, W, H) {   // 左上角对齐补零到 W×H
  if (w === W && h === H) return m;
  const out = new Uint8Array(W * H);
  for (let y = 0; y < h; y++) out.set(m.subarray(y * w, y * w + w), y * W);
  return out;
}

/** 根据背景白色/浅灰纸面中位数自动做白平衡归一化（仅当背景有明显色偏或开启提亮时生效），
 *  纯中性灰（Δ < 2 且无提亮需求）或透明渲染图原样返回，保证既有数值基准稳定。 */
export function normalizePhotoWhiteBalance(rgba, w, h, mask, { liftExposure = false } = {}) {
  if (!rgba || !mask || !w || !h) {
    return { applied: false, rgba, gains: [1, 1, 1], bgMedianRgb: null };
  }
  const n = w * h;
  const rs = [], gs = [], bs = [];
  let bgTotal = 0;
  for (let i = 0; i < n; i++) {
    if (mask[i]) continue;
    bgTotal++;
    const o = i * 4;
    if (rgba[o + 3] < 200) continue;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
    const mn = Math.min(r, g, b), mx = Math.max(r, g, b);
    if (mn >= 120 && mx <= 250 && (mx - mn) <= 45) {
      rs.push(r); gs.push(g); bs.push(b);
    }
  }
  if (bgTotal < 64 || rs.length < bgTotal * 0.20) {
    return { applied: false, rgba, gains: [1, 1, 1], bgMedianRgb: null };
  }
  rs.sort((a, b) => a - b); gs.sort((a, b) => a - b); bs.sort((a, b) => a - b);
  const mid = rs.length >> 1;
  const rBg = rs[mid], gBg = gs[mid], bBg = bs[mid];
  const m = (rBg + gBg + bBg) / 3;
  const spread = Math.max(rBg, gBg, bBg) - Math.min(rBg, gBg, bBg);
  if (spread < 2 && !(liftExposure && m < 218)) {
    return { applied: false, rgba, gains: [1, 1, 1], bgMedianRgb: [rBg, gBg, bBg] };
  }
  const target = (liftExposure && m < 218) ? Math.min(220, m * 1.15) : m;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const gR = clamp(target / Math.max(1, rBg), 0.82, 1.32);
  const gG = clamp(target / Math.max(1, gBg), 0.82, 1.32);
  const gB = clamp(target / Math.max(1, bBg), 0.82, 1.32);
  if (Math.abs(gR - 1) < 1e-3 && Math.abs(gG - 1) < 1e-3 && Math.abs(gB - 1) < 1e-3) {
    return { applied: false, rgba, gains: [1, 1, 1], bgMedianRgb: [rBg, gBg, bBg] };
  }
  const out = new Uint8Array(rgba.length);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    out[o] = Math.min(255, Math.max(0, Math.round(rgba[o] * gR)));
    out[o + 1] = Math.min(255, Math.max(0, Math.round(rgba[o + 1] * gG)));
    out[o + 2] = Math.min(255, Math.max(0, Math.round(rgba[o + 2] * gB)));
    out[o + 3] = rgba[o + 3];
  }
  return {
    applied: true,
    rgba: out,
    gains: [+gR.toFixed(4), +gG.toFixed(4), +gB.toFixed(4)],
    bgMedianRgb: [rBg, gBg, bBg],
  };
}

/** 实拍手机近摄透视/倾角与微滚转 + 多尺度视差深度流场配准（Camera Perspective & Depth-Parallax Registration）：
 *  只在未配准前模型已通过结构预门禁（unwarpedIoU >= 0.56 && unwarpedPeriph >= 0.44 && !chiralMismatch）时启用，
 *  确保任何结构错误（以板代砖、风车偏置、立柱/悬臂缺失）绝不会被配准掩盖：
 *    Stage 1: 全局仿射/透视对齐（平移 dx/dy、手持平面滚转 theta、倾角各向异性缩放 kx/ky）；
 *    Stage 2: 多尺度平滑双线性控制网格（G=6 -> 12 -> 20，带邻域平滑正则与色类一致性引导），消除 3D 远近景深视差与近摄镜头畸变。 */
