// diff 三类结构级自然语言处方引擎（M9）：把「分数低」翻译成「该改哪里、怎么改」。
//
// 为什么单独成模块：`attribution.js` 做的是「差异归因到零件」，本模块做的是「归因到可执行处方」，
// 两者输入输出与失败模式都不同；混在一起会让「只报高置信度」的收敛准则无法独立测试。
//
// 三条纪律（比命中率优先）：
//   1) **零高置信度异常必须返回 []**。宁可漏报，不可编造——处方会被大模型当成修改指令直接执行，
//      一条幻觉处方等于让模型去改一个本来正确的零件。
//   2) 每个判据都要**同时**满足「照片侧成立」与「渲染侧确实不成立」，单侧统计不足以判缺陷。
//   3) 不参与评分：本模块不写 score / structuralGate，只输出诊断。调用方（diff.js）自行决定是否落盘。
//
// 三个 detector：
//   missing-hand   照片左右半区近似对称、渲染同一划分明显单侧残缺 → 缺哪一侧 + 用 addMirroredPair 补
//   slope-vs-stair 照片外缘有连续斜线段、渲染同区段是轴对齐阶梯 → 换楔形板（54383/54384、41769/41770…）
//   color-shift    交集内的差异区块，实拍与渲染主色 Lab 色差 ≥ 10 且落在不同 LDraw 色号 → 具体色号偏移

import { samplePhotoColor } from '../sample-color.js';
import { maskBBox, maskSymmetry } from './metrics.js';

/** 三类处方 code（下游按 code 分支，不解析文案） */
export const PRESCRIPTION_CODES = Object.freeze(['missing-hand', 'slope-vs-stair', 'color-shift']);

/** 判据阈值集中在一处，便于用同一组数字写测试与文档（不散落在各分支里） */
export const PRESCRIPTION_THRESHOLDS = Object.freeze({
  // missing-hand
  photoHalfBalance: 0.08,      // 照片左右半区面积差 ≤ 8% 视为近似对称
  renderHalfImbalance: 0.20,   // 渲染半区面积差 ≥ 20% 视为单侧残缺
  symmetryGap: 0.25,           // 或 photoSym - renderSym > 0.25
  minDeficitRatio: 0.02,       // 缺失侧至少占照片前景 2%，否则只是噪声
  // slope-vs-stair
  slopeMin: 0.4,
  slopeMax: 2.5,
  segmentMinPx: 12,
  segmentResidualPx: 1.5,
  segmentMinRisePx: 10,
  stairPlateauFrac: 0.55,      // 渲染外缘「平台段」占比 ≥ 55% 即视为轴对齐阶梯
  stairMinJump: 3,             // 阶梯必须有 ≥3px 的跳变（否则只是一条粗糙直线）
  shadowBandStd: 14,           // 段内明度标准差 ≥ 14 判为阴影/背景过渡带，不出处方
  // color-shift
  colorDeltaE: 10,
  colorBlockGrid: 8,
  colorMinBlocks: 2,
  colorMinAreaRatio: 0.01,
});

const num = (v, d = 0) => (Number.isFinite(v) ? v : d);
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const normBBox = (bb, w, h) => (bb ? {
  x: +(bb.minX / w).toFixed(4),
  y: +(bb.minY / h).toFixed(4),
  w: +((bb.maxX - bb.minX + 1) / w).toFixed(4),
  h: +((bb.maxY - bb.minY + 1) / h).toFixed(4),
} : null);

/** 掩膜入参归一：既接受 Uint8Array，也接受 { mask, w, h } 包装（diff 内部对象的常见形态） */
function asMask(input, w, h) {
  if (!input) return null;
  if (input.mask && typeof input.mask.length === 'number') {
    return { mask: input.mask, w: input.w ?? w, h: input.h ?? h };
  }
  if (typeof input.length === 'number') return { mask: input, w, h };
  return null;
}

/** 左右半区前景像素数 */
function halfCounts(mask, w, h) {
  let left = 0, right = 0;
  const mid = w / 2;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) if (mask[row + x]) (x < mid ? left++ : right++);
  }
  return { left, right };
}

/**
 * 外缘采样：沿某条边逐行/逐列取最外侧前景坐标。
 * side 'left' → 逐行最小 x；'right' → 逐行最大 x；'top' → 逐列最小 y；'bottom' → 逐列最大 y。
 * 返回 [{ t, s }]（t 为行/列号，s 为外缘坐标；只含有前景的位置），天然按 t 升序。
 */
function edgeOutline(mask, w, h, side) {
  const out = [];
  if (side === 'left' || side === 'right') {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      let found = -1;
      if (side === 'left') { for (let x = 0; x < w; x++) if (mask[row + x]) { found = x; break; } }
      else { for (let x = w - 1; x >= 0; x--) if (mask[row + x]) { found = x; break; } }
      if (found >= 0) out.push({ t: y, s: found });
    }
  } else {
    for (let x = 0; x < w; x++) {
      let found = -1;
      if (side === 'top') { for (let y = 0; y < h; y++) if (mask[y * w + x]) { found = y; break; } }
      else { for (let y = h - 1; y >= 0; y--) if (mask[y * w + x]) { found = y; break; } }
      if (found >= 0) out.push({ t: x, s: found });
    }
  }
  return out;
}

/** 最小二乘拟合 s = k*t + b，返回斜率/截距/平均绝对残差 */
function fitLine(points) {
  const n = points.length;
  if (n < 2) return null;
  let st = 0, ss = 0, stt = 0, sts = 0;
  for (const p of points) { st += p.t; ss += p.s; stt += p.t * p.t; sts += p.t * p.s; }
  const denom = n * stt - st * st;
  if (!denom) return null;
  const k = (n * sts - st * ss) / denom;
  const b = (ss - k * st) / n;
  let resid = 0;
  for (const p of points) resid += Math.abs(p.s - (k * p.t + b));
  return { k, b, meanAbsResidual: resid / n };
}

/** 外缘「阶梯化」程度：平台段占比 + 最大跳变 + 整体斜率 */
function stairness(points) {
  if (points.length < 2) return { plateauFrac: 0, maxJump: 0, slope: 0 };
  let same = 0, maxJump = 0;
  for (let i = 1; i < points.length; i++) {
    const d = Math.abs(points[i].s - points[i - 1].s);
    if (d === 0) same++;
    if (d > maxJump) maxJump = d;
  }
  const fit = fitLine(points);
  return { plateauFrac: same / (points.length - 1), maxJump, slope: fit ? Math.abs(fit.k) : 0 };
}

/** 段内明度标准差（阴影/背景过渡带守卫）：沿外缘向内取 3px 带，只统计掩膜内像素 */
function edgeBandLumaStd(rgba, mask, w, h, side, t0, t1) {
  const Ls = [];
  const inward = (x, y) => {
    if (side === 'left') return [x + 1, x + 2, x + 3].map((d) => [d, y]);
    if (side === 'right') return [x - 1, x - 2, x - 3].map((d) => [d, y]);
    if (side === 'top') return [y + 1, y + 2, y + 3].map((d) => [x, d]);
    return [y - 1, y - 2, y - 3].map((d) => [x, d]);
  };
  for (let t = Math.max(0, Math.ceil(t0)); t <= Math.min((side === 'left' || side === 'right' ? h : w) - 1, Math.floor(t1)); t++) {
    for (let u = 0; u < (side === 'left' || side === 'right' ? w : h); u++) {
      const x = side === 'left' || side === 'right' ? u : t;
      const y = side === 'left' || side === 'right' ? t : u;
      if (!mask[y * w + x]) continue;
      for (const [px, py] of inward(x, y)) {
        if (px < 0 || px >= w || py < 0 || py >= h) continue;
        const i = (py * w + px) * 4;
        if ((rgba[i + 3] ?? 255) < 8) continue;
        // sRGB → 近似相对明度（够用即可，这里只做「是不是阴影带」的粗判）
        Ls.push(0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2]);
      }
      break;   // 每行/列只取外缘那一处
    }
  }
  if (Ls.length < 4) return null;
  const mean = Ls.reduce((a, b) => a + b, 0) / Ls.length;
  const varr = Ls.reduce((a, b) => a + (b - mean) * (b - mean), 0) / Ls.length;
  return Math.sqrt(varr);
}

/** 在掩膜交集上按 8×8 网格找色差显著的区块（供 color-shift 定位差异区） */
function colorDiffBlocks(photoRgba, renderRgba, photoMask, renderMask, w, h, grid) {
  const bw = Math.max(1, Math.floor(w / grid));
  const bh = Math.max(1, Math.floor(h / grid));
  const blocks = [];
  const srgbToLabLocal = (r, g, b) => {
    const lin = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
    const lr = lin(r), lg = lin(g), lb = lin(b);
    const X = (0.4124564 * lr + 0.3575761 * lg + 0.1804375 * lb) / 0.95047;
    const Y = 0.2126729 * lr + 0.7151522 * lg + 0.0721750 * lb;
    const Z = (0.0193339 * lr + 0.1191920 * lg + 0.9503041 * lb) / 1.08883;
    const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
    const fx = f(X), fy = f(Y), fz = f(Z);
    return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
  };
  for (let by = 0; by < h; by += bh) {
    for (let bx = 0; bx < w; bx += bw) {
      const rs = [];
      const gs = [];
      const bs = [];
      const rs2 = [];
      const gs2 = [];
      const bs2 = [];
      let inter = 0;
      for (let y = by; y < Math.min(h, by + bh); y++) {
        for (let x = bx; x < Math.min(w, bx + bw); x++) {
          const i = y * w + x;
          if (!photoMask[i] || !renderMask[i]) continue;
          inter++;
          const p = i * 4;
          rs.push(photoRgba[p]); gs.push(photoRgba[p + 1]); bs.push(photoRgba[p + 2]);
          rs2.push(renderRgba[p]); gs2.push(renderRgba[p + 1]); bs2.push(renderRgba[p + 2]);
        }
      }
      if (inter < 12) continue;
      const median = (arr) => { const a = [...arr].sort((x, y) => x - y); return a[Math.floor(a.length / 2)]; };
      const pLab = srgbToLabLocal(median(rs), median(gs), median(bs));
      const rLab = srgbToLabLocal(median(rs2), median(gs2), median(bs2));
      const dE = Math.hypot(pLab[0] - rLab[0], pLab[1] - rLab[1], pLab[2] - rLab[2]);
      blocks.push({ bx, by, bw: Math.min(w, bx + bw) - bx, bh: Math.min(h, by + bh) - by, inter, deltaE: dE });
    }
  }
  return blocks;
}

/**
 * 生成处方。
 *
 * ⚠️ 异步：`color-shift` 需要调用 `samplePhotoColor`（内部要解码/统计像素），因此本函数返回 Promise。
 *
 * @param {object}   args
 * @param {object}   [args.row]        diff.js 的照片行（可选；有 row.photoSymmetry/renderSymmetry 时优先用）
 * @param {object}   [args.pair]       diff.js 的 pair（可选；同上）
 * @param {object}   [args.model]      当前 3D 模型（仅用于文案与左右 id 提示，可省略）
 * @param {object}   [args.catalog]    目录（取颜色名；省略时色名退化为色号）
 * @param {Uint8Array|{mask:Uint8Array}} args.photoMask   实拍前景掩膜（1 = 前景）
 * @param {Uint8Array|{mask:Uint8Array}} args.renderMask  渲染前景掩膜
 * @param {Uint8Array} [args.photoRgba]  实拍 RGBA（w×h，用于阴影带守卫与颜色采样）
 * @param {Uint8Array} [args.renderRgba] 渲染 RGBA
 * @param {number}   args.w
 * @param {number}   args.h
 * @param {object}   [args.wbRect]     白平衡参考框（透传给 samplePhotoColor）
 * @returns {Promise<Array<{code: string, severity: string, msg: string, region: object|null,
 *                            evidence: object, action: string}>>}
 */
export async function buildPrescriptions({
  row = null, pair = null, model = null, catalog = null,
  photoMask = null, renderMask = null,
  photoRgba = null, renderRgba = null, w = 0, h = 0, wbRect = null,
} = {}) {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`buildPrescriptions：必须传入正整数 w/h（掩膜网格尺寸），收到 ${JSON.stringify([w, h])}`);
  }
  const pm = asMask(photoMask, w, h);
  const rm = asMask(renderMask, w, h);
  if (!pm || !rm) throw new Error('buildPrescriptions：photoMask 与 renderMask 都必须提供（1 = 前景的二值掩膜）');
  const M = { photo: pm.mask, render: rm.mask, w, h };
  const T = PRESCRIPTION_THRESHOLDS;
  const out = [];

  // ── 1) missing-hand：照片对称、渲染单侧残缺 ────────────────────────────────
  const ph = halfCounts(M.photo, w, h);
  const rh = halfCounts(M.render, w, h);
  const photoTotal = ph.left + ph.right;
  const renderTotal = rh.left + rh.right;
  const photoImbalance = photoTotal ? Math.abs(ph.left - ph.right) / photoTotal : 0;
  const renderImbalance = renderTotal ? Math.abs(rh.left - rh.right) / renderTotal : 0;
  const photoSym = Number.isFinite(row?.photoSymmetry) ? row.photoSymmetry
    : Number.isFinite(pair?.photoSymmetry) ? pair.photoSymmetry : maskSymmetry(M.photo, w, h);
  const renderSym = Number.isFinite(row?.renderSymmetry) ? row.renderSymmetry
    : Number.isFinite(pair?.renderSymmetry) ? pair.renderSymmetry : maskSymmetry(M.render, w, h);
  const symGap = photoSym - renderSym;
  const photoBalanced = photoImbalance <= T.photoHalfBalance;
  const renderOneSided = renderImbalance >= T.renderHalfImbalance;
  const symTrigger = symGap > T.symmetryGap;
  if (photoTotal > 0 && renderTotal > 0 && photoBalanced && (renderOneSided || symTrigger)) {
    // 缺失侧 = 渲染比照片少得更多的那一半
    const leftDeficit = (ph.left / Math.max(1, photoTotal)) - (rh.left / Math.max(1, renderTotal));
    const rightDeficit = (ph.right / Math.max(1, photoTotal)) - (rh.right / Math.max(1, renderTotal));
    const side = leftDeficit >= rightDeficit ? 'left' : 'right';
    const deficit = Math.max(leftDeficit, rightDeficit);
    if (deficit >= T.minDeficitRatio) {
      // 缺失区 = 照片有、渲染没有的前景（落在缺失侧的那一半里）
      let minX = Infinity, minY = Infinity, maxX = -1, maxY = -1;
      const mid = w / 2;
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = y * w + x;
          if (!M.photo[i] || M.render[i]) continue;
          if (side === 'left' ? x >= mid : x < mid) continue;
          if (x < minX) minX = x; if (x > maxX) maxX = x;
          if (y < minY) minY = y; if (y > maxY) maxY = y;
        }
      }
      const region = maxX >= 0
        ? normBBox({ minX, minY, maxX, maxY }, w, h)
        : (side === 'left'
          ? { x: 0, y: 0, w: +(mid / w).toFixed(4), h: 1 }
          : { x: +(mid / w).toFixed(4), y: 0, w: +(1 - mid / w).toFixed(4), h: 1 });
      const sideZh = side === 'left' ? '左' : '右';
      const triggers = [];
      if (renderOneSided) triggers.push('render-half-imbalance');
      if (symTrigger) triggers.push('symmetry-gap');
      out.push({
        code: 'missing-hand',
        severity: 'warning',
        msg: `实拍在左右两半区近似对称（面积差 ${(photoImbalance * 100).toFixed(1)}%），`
          + `但渲染呈单侧残缺：${sideZh}半区少了约 ${(deficit * 100).toFixed(1)}% 的前景`
          + `（渲染左右差 ${(renderImbalance * 100).toFixed(1)}%，对称度 ${renderSym.toFixed(3)} vs 实拍 ${photoSym.toFixed(3)}）。`
          + `这是「只拼了一侧机翼/只装了一只手」的典型形态，不是轮廓整体缩放问题。`,
        region,
        evidence: {
          missingSide: side,
          photoHalfArea: { left: ph.left, right: ph.right, imbalance: +photoImbalance.toFixed(4) },
          renderHalfArea: { left: rh.left, right: rh.right, imbalance: +renderImbalance.toFixed(4) },
          photoSymmetry: +photoSym.toFixed(4),
          renderSymmetry: +renderSym.toFixed(4),
          triggers,
        },
        action: `把 ${sideZh}侧缺失的件用 b.addMirroredPair(part, color, { at, centerX }) 成对补齐`
          + '（自动镜像 X 坐标、rot 与 SNOT 朝向，并换手性件号：41769↔41770 / 54383↔54384 / 24299↔24307）；'
          + '若该侧确实只有一件（非对称设计），请给这条照片写 subject 框或跳过该处方。',
      });
    }
  }

  // ── 2) slope-vs-stair：照片外缘斜线段 vs 渲染轴对齐阶梯 ────────────────────
  // 需要实拍像素做阴影带守卫，否则宁可不判（避免把照片边缘的阴影过渡当斜边）
  if (photoRgba && photoRgba.length >= w * h * 4) {
    const sides = ['left', 'right', 'top', 'bottom'];
    const candidates = [];
    for (const side of sides) {
      const photoEdge = edgeOutline(M.photo, w, h, side);
      const renderEdge = edgeOutline(M.render, w, h, side);
      const axisLen = (side === 'left' || side === 'right') ? h : w;
      const segLen = Math.max(T.segmentMinPx, Math.round(axisLen * 0.12));
      if (photoEdge.length < segLen || renderEdge.length < segLen) continue;
      const renderByT = new Map(renderEdge.map((p) => [p.t, p.s]));
      for (let start = 0; start + segLen <= photoEdge.length; start += Math.max(1, Math.floor(segLen / 3))) {
        const seed = photoEdge.slice(start, start + segLen);
        const seedFit = fitLine(seed);
        if (!seedFit) continue;
        const absSeedK = Math.abs(seedFit.k);
        if (absSeedK < T.slopeMin || absSeedK > T.slopeMax) continue;
        if (seedFit.meanAbsResidual > T.segmentResidualPx) continue;
        // 区域生长：把种子窗口沿同一斜率扩到整条连续斜线，避免「同一条边报好几段」
        const dev = (p) => Math.abs(p.s - (seedFit.k * p.t + seedFit.b));
        let lo = start, hi = start + segLen - 1;
        while (lo - 1 >= 0 && photoEdge[lo - 1].t === photoEdge[lo].t - 1 && dev(photoEdge[lo - 1]) <= T.segmentResidualPx * 1.5) lo--;
        while (hi + 1 < photoEdge.length && photoEdge[hi + 1].t === photoEdge[hi].t + 1 && dev(photoEdge[hi + 1]) <= T.segmentResidualPx * 1.5) hi++;
        const seg = photoEdge.slice(lo, hi + 1);
        const fit = fitLine(seg) || seedFit;
        const absK = Math.abs(fit.k);
        if (absK < T.slopeMin || absK > T.slopeMax) continue;
        if (fit.meanAbsResidual > T.segmentResidualPx) continue;
        const rise = Math.abs(seg[seg.length - 1].s - seg[0].s);
        if (rise < T.segmentMinRisePx) continue;
        if (seg.length < segLen) continue;
        // 渲染侧同区段：必须存在足够采样、且呈阶梯平台
        const rPts = [];
        for (const p of seg) {
          const s = renderByT.get(p.t);
          if (s !== undefined) rPts.push({ t: p.t, s });
        }
        if (rPts.length < segLen * 0.8) continue;
        // 渲染本来也是同斜率的平滑斜边 → 这是「两边都斜」，不是缺陷
        const rFit = fitLine(rPts);
        if (rFit && rFit.meanAbsResidual <= T.segmentResidualPx && Math.abs(rFit.k) >= T.slopeMin * 0.8) continue;
        // 轴对齐阶梯的判据是「大量同值平台 + 明显跳变」。
        // 注意：阶梯整体做直线拟合的斜率≈原斜边斜率，所以**不能**用「整体斜率接近 0」判定轴对齐。
        const st = stairness(rPts);
        if (st.plateauFrac < T.stairPlateauFrac) continue;
        if (st.maxJump < T.stairMinJump) continue;
        // 阴影/背景过渡带守卫：段内明度标准差过大 → 判为阴影，不出处方
        const std = edgeBandLumaStd(photoRgba, M.photo, w, h, side, seg[0].t, seg[seg.length - 1].t);
        if (std === null || std >= T.shadowBandStd) continue;
        const horizontal = side === 'left' || side === 'right';
        const sMin = Math.min(...seg.map((p) => p.s));
        const sMax = Math.max(...seg.map((p) => p.s));
        // 该斜边实际占据的像素区域：同一个凸出角从「右缘」和「上缘」看是**同一条边**，
        // 用区域重叠去重，避免对同一个斜角报两条处方。
        const regionPx = horizontal
          ? { minX: sMin, maxX: sMax, minY: seg[0].t, maxY: seg[seg.length - 1].t }
          : { minX: seg[0].t, maxX: seg[seg.length - 1].t, minY: sMin, maxY: sMax };
        candidates.push({
          side,
          length: segLen,
          slope: +fit.k.toFixed(3),
          residual: +fit.meanAbsResidual.toFixed(3),
          rise,
          renderStair: { plateauFrac: +st.plateauFrac.toFixed(3), maxJump: st.maxJump, slope: +st.slope.toFixed(3) },
          lumaStd: +std.toFixed(2),
          t0: seg[0].t,
          t1: seg[seg.length - 1].t,
          regionPx,
        });
      }
    }
    // 按跨度降序，跳过与已采纳区段重叠的候选（同一斜角的重复表征）
    candidates.sort((a, b) => b.rise - a.rise);
    const overlap = (a, b) => {
      // 容差 = 半个分段长：同一条斜线的相邻生长窗口只交错一部分，按严格相交会漏判
      const pad = Math.max(4, Math.round(T.segmentMinPx / 2));
      const ix = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX) + pad;
      const iy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY) + pad;
      if (ix <= 0 || iy <= 0) return false;
      const area = (r) => (r.maxX - r.minX) * (r.maxY - r.minY);
      return ix * iy >= 0.3 * Math.min(area(a), area(b));
    };
    const picked = [];
    const sameEdge = (a, c) => {
      // 同一侧、t 区间重叠 → 是同一条边的两个滑动窗口，不是两处缺陷
      if (a.side === c.side) {
        const ov = Math.min(a.t1, c.t1) - Math.max(a.t0, c.t0) + 1;
        if (ov >= 0.5 * Math.min(a.t1 - a.t0 + 1, c.t1 - c.t0 + 1)) return true;
      }
      return overlap(a.regionPx, c.regionPx);
    };
    for (const c of candidates) {
      if (picked.some((p) => sameEdge(p, c))) continue;
      picked.push(c);
      if (picked.length >= 2) break;
    }
    for (const best of picked) {
      const sideZh = { left: '左缘', right: '右缘', top: '上缘', bottom: '下缘' }[best.side];
      out.push({
        code: 'slope-vs-stair',
        severity: 'warning',
        msg: `实拍${sideZh}有一段连续斜边（斜率 ${best.slope}、跨度 ${best.rise}px、拟合残差 ${best.residual}px），`
          + `渲染同区段却是轴对齐阶梯（平台段占比 ${(best.renderStair.plateauFrac * 100).toFixed(0)}%、`
          + `单次跳变 ${best.renderStair.maxJump}px）：说明该斜角被拆成了多块平板/砖的直角阶梯。`,
        region: normBBox(best.regionPx, w, h),
        evidence: {
          side: best.side,
          segment: { t0: best.t0, t1: best.t1, lengthPx: best.length, slope: best.slope, risePx: best.rise, residualPx: best.residual },
          renderStair: best.renderStair,
          lumaStd: best.lumaStd,
        },
        action: '把该区段的直角件换成同跨度的楔形板：3 格用 43722/43723，4 格用 41769/41770，'
          + '6×3 用 54383/54384，2×2 用 24299/24307；先 `brickkit catalog wedge` 确认真实编号与尺寸，'
          + '再用 b.addMirroredPair 成对替换（左右手性自动互换）。',
      });
    }
  }

  // ── 3) color-shift：差异区块主色 Lab 偏移 ─────────────────────────────────
  if (photoRgba && renderRgba && photoRgba.length >= w * h * 4 && renderRgba.length >= w * h * 4) {
    let interCount = 0;
    for (let i = 0; i < w * h; i++) if (M.photo[i] && M.render[i]) interCount++;
    const blocks = colorDiffBlocks(photoRgba, renderRgba, M.photo, M.render, w, h, T.colorBlockGrid)
      .filter((b) => b.deltaE >= T.colorDeltaE);
    const hotArea = blocks.reduce((a, b) => a + b.bw * b.bh, 0);
    if (blocks.length >= T.colorMinBlocks && interCount > 0 && hotArea / interCount >= T.colorMinAreaRatio) {
      const minX = Math.min(...blocks.map((b) => b.bx));
      const minY = Math.min(...blocks.map((b) => b.by));
      const maxX = Math.max(...blocks.map((b) => b.bx + b.bw - 1));
      const maxY = Math.max(...blocks.map((b) => b.by + b.bh - 1));
      const rect = { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 };
      let photoSample = null;
      let renderSample = null;
      try {
        photoSample = await samplePhotoColor({ rgba: photoRgba, w, h, rect, wbRect, topK: 3 });
      } catch { photoSample = null; }
      try {
        renderSample = await samplePhotoColor({ rgba: renderRgba, w, h, rect, topK: 3 });
      } catch { renderSample = null; }
      if (photoSample && renderSample) {
        const pl = photoSample.lab;
        const rl = renderSample.lab;
        const dE = Math.hypot(pl[0] - rl[0], pl[1] - rl[1], pl[2] - rl[2]);
        const photoColor = photoSample.topMatches?.[0] ?? null;
        const renderColor = renderSample.topMatches?.[0] ?? null;
        // 双重门禁：Lab 色差显著 **且** 落在不同 LDraw 色号（同类色号的深浅差不算处方）
        if (dE >= T.colorDeltaE && photoColor && renderColor && photoColor.color !== renderColor.color) {
          const nameOf = (id, fallback) => {
            const entry = catalog?.colors?.[String(id)];
            if (!entry) return fallback ? `${fallback}(${id})` : `色号 ${id}`;
            return `${entry.name}(${id})${entry.zh ? `/${entry.zh}` : ''}`;
          };
          const photoName = nameOf(photoColor.color, photoColor.name);
          const renderName = nameOf(renderColor.color, renderColor.name);
          out.push({
            code: 'color-shift',
            severity: 'warning',
            msg: `差异区（归一化 ${rect.x}/${w}…）实拍主色采样为 ${photoName}（ΔE 基准 ${photoSample.lab.map((v) => v.toFixed(1)).join(',')}），`
              + `当前渲染为 ${renderName}（${renderSample.lab.map((v) => v.toFixed(1)).join(',')}），`
              + `两色 Lab 距离 ${dE.toFixed(1)} ≥ ${T.colorDeltaE}：该区段的色号选错了。`,
            region: normBBox({ minX, minY, maxX, maxY }, w, h),
            evidence: {
              deltaE: +dE.toFixed(2),
              sampled: { color: photoColor.color, name: photoName, deltaE: photoColor.deltaE, hex: photoSample.hex, purity: photoSample.purity },
              rendered: { color: renderColor.color, name: renderName, deltaE: renderColor.deltaE, hex: renderSample.hex, purity: renderSample.purity },
              blocks: blocks.length,
              hotAreaRatio: +(hotArea / Math.max(1, interCount)).toFixed(4),
              whiteBalance: photoSample.whiteBalance?.applied ? photoSample.whiteBalance : null,
            },
            action: `把该区段的颜色从 ${renderColor.color} 改成 ${photoColor.color}（${photoName}）；`
              + `若实拍受环境光影响（whiteBalance.applied=false），先给照片写 wbRect 白平衡参考框再复测。`,
          });
        }
      }
    }
  }

  // 处方按严重度/面积排序：region 大者优先（先修影响面最大的）
  out.sort((a, b) => {
    const areaA = a.region ? a.region.w * a.region.h : 0;
    const areaB = b.region ? b.region.w * b.region.h : 0;
    return areaB - areaA;
  });
  return out;
}
