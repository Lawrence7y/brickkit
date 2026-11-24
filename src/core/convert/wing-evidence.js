/**
 * @fileoverview 主翼局部证据提取（B1~B3）。
 *
 * 目的：让**实拍照片**决定主翼的选件、位置、朝向和颜色，而不是让模板按「剩余空间」猜。
 * 本模块只读照片与照片清单（生产可用输入），不读任何人工评价标注，也不读渲染结果；
 * 评价标注只由 tools/photo-fidelity/wing-metrics.mjs 读取。
 *
 * 坐标系约定（用 out/photo-fidelity/_calib 的不对称标定模型实测）：
 *   · 相机 az=0, el=+88（顶视）时渲染画面里 **+z 朝下、+x 朝右**；
 *   · brickkit 的 diff 把**渲染图**按 photos[].roll 旋转后与原始照片对账；
 *     roll=-90 等价于把画面旋转 90° 逆时针 ⇒ 顶视照片里 **+z 朝左（机头）、+x 朝下**；
 *   · 底视（el=-88）上下镜像 ⇒ **+z 朝左、+x 朝上**。
 *   因此：顶视 photo-up 侧 = model -x，photo-down 侧 = model +x；底视相反。
 *
 * 尺度口径（重要）：实拍是手机斜拍，绝对尺度只能估到区间，因此
 *   · **主尺度 = 轮廓包围盒归一化比例**（与 diff 自身的对齐假设一致：模型轮廓 ↔ 照片轮廓）；
 *   · 凸点间距（自相关）只作**交叉校验**，比值偏离 1 超过 ±35% 时标记尺度存疑，
 *     并在输出的 `scale` 里同时给出两种换算与「可能格数」区间（plan §七 要求尺度欠定时输出误差区间）。
 *
 * 输出（`extractWingEvidence`）：scale / planPhotos / sides / candidates / chosen / warnings。
 */
import fs from 'node:fs';
import path from 'node:path';
import { extractPhotoMask } from '../diff.js';
import { matchLdrawColors, srgbToLab } from '../sample-color.js';

export const WING_EVIDENCE_VERSION = 2;

/** 候选件形状指纹（与 core.js partBoxes 实测一致，见 test/wing-evidence.test.mjs）：
 *  span = 沿翼展方向格数；chordRoot/chordTip = 根部/翼尖弦长；
 *  taper: 'lo' = 向坐标小端收窄；'none' = 不收窄；hand: 手性（镜像件必须成对）。 */
export const WING_SHAPE_FINGERPRINTS = {
  54383: { span: 6, chordRoot: 3, chordTip: 1, taper: 'lo', hand: 'R' },
  54384: { span: 6, chordRoot: 3, chordTip: 1, taper: 'lo', hand: 'L' },
  41769: { span: 4, chordRoot: 2, chordTip: 1, taper: 'lo', hand: 'R' },
  41770: { span: 4, chordRoot: 2, chordTip: 1, taper: 'lo', hand: 'L' },
  43722: { span: 3, chordRoot: 2, chordTip: 1, taper: 'lo', hand: 'R' },
  43723: { span: 3, chordRoot: 2, chordTip: 1, taper: 'lo', hand: 'L' },
  43719: { span: 4, chordRoot: 2, chordTip: 2, taper: 'none', hand: null },
  3020: { span: 4, chordRoot: 2, chordTip: 2, taper: 'none', hand: null },
  3021: { span: 3, chordRoot: 2, chordTip: 2, taper: 'none', hand: null },
};

const WING_CANDIDATE_POOL = ['54383', '54384', '41769', '41770', '43722', '43723', '43719', '3020', '3021'];

const lumaAt = (rgba, i) => 0.2126 * rgba[i] + 0.7152 * rgba[i + 1] + 0.0722 * rgba[i + 2];

/** 掩膜包围盒（掩膜像素坐标） */
export function maskBBox(mask, w, h) {
  let minX = w, maxX = -1, minY = h, maxY = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX) return null;
  return { minX, maxX, minY, maxY, w: maxX - minX + 1, h: maxY - minY + 1 };
}

/**
 * 凸点间距自相关（只作交叉校验）：在机身中段做一阶差分自相关，取最高峰。
 * 实测在「反凸点阵」清晰的底视上可用，在白翼/黄砖混杂的顶视上易落到谐波，
 * 因此返回值带 confidence，调用方不得单独依赖它。
 */
export function estimateStudPitch(rgba, mask, w, h, box, { minPx = 8, maxFrac = 0.4 } = {}) {
  const x0 = Math.max(1, Math.round(box.minX + (box.maxX - box.minX) * 0.15));
  const x1 = Math.min(w - 2, Math.round(box.minX + (box.maxX - box.minX) * 0.85));
  const y0 = Math.max(1, Math.round(box.minY + (box.maxY - box.minY) * 0.15));
  const y1 = Math.min(h - 2, Math.round(box.minY + (box.maxY - box.minY) * 0.85));
  const spanPx = Math.max(1, Math.min(x1 - x0, y1 - y0));
  const maxLag = Math.max(minPx + 2, Math.round(spanPx * maxFrac));
  const d1 = (x, y) => lumaAt(rgba, (y * w + x) * 4 + 4) - lumaAt(rgba, (y * w + x) * 4 - 4);
  const score = (lag) => {
    let s = 0, n = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x + lag < x1; x++) {
        if (!mask[y * w + x] || !mask[y * w + x + lag]) continue;
        if (x - 1 < 0) continue;
        s += d1(x, y) * d1(x + lag, y);
        n++;
      }
    }
    return n > 30 ? s / n : 0;
  };
  const peaks = [];
  for (let lag = minPx; lag <= maxLag; lag++) peaks.push({ lag, s: score(lag) });
  if (!peaks.length) return { pxPerStud: null, confidence: 0, peaks: [] };
  const best = peaks.slice().sort((a, b) => b.s - a.s)[0];
  const mean = peaks.reduce((a, p) => a + p.s, 0) / peaks.length;
  const sd = Math.sqrt(peaks.reduce((a, p) => a + (p.s - mean) ** 2, 0) / peaks.length) || 1e-9;
  return {
    pxPerStud: best.lag,
    confidence: +Math.max(0, Math.min(1, (best.s - mean) / sd / 6)).toFixed(3),
    peaks: peaks.slice().sort((a, b) => b.s - a.s).slice(0, 5).map((p) => ({ lag: p.lag, z: +((p.s - mean) / sd).toFixed(2) })),
  };
}

/**
 * 沿机身纵轴量横向跨度剖面，并识别每侧横向外伸区（outliers）。
 * along = 包围盒较长边（机身纵轴）；lateral = 另一轴。
 */
export function measureLateralProfile(mask, w, h, box, { minRun = 3 } = {}) {
  const along = box.w >= box.h ? 'x' : 'y';
  const lateral = along === 'x' ? 'y' : 'x';
  const alongLen = along === 'x' ? box.w : box.h;
  const alongStart = along === 'x' ? box.minX : box.minY;
  const latStart = lateral === 'x' ? box.minX : box.minY;
  const latEnd = lateral === 'x' ? box.maxX : box.maxY;
  const profile = [];
  for (let a = 0; a < alongLen; a++) {
    let lo = Infinity, hi = -Infinity;
    for (let v = latStart; v <= latEnd; v++) {
      const x = lateral === 'x' ? v : alongStart + a;
      const y = lateral === 'y' ? v : alongStart + a;
      if (x < 0 || y < 0 || x >= w || y >= h) continue;
      if (!mask[y * w + x]) continue;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    profile.push(hi >= lo ? { a, lo, hi, span: hi - lo + 1 } : { a, lo: null, hi: null, span: 0 });
  }
  const spans = profile.filter((p) => p.span > 0).map((p) => p.span).sort((x, y) => x - y);
  const median = spans.length ? spans[Math.floor(spans.length / 2)] : 0;
  const center = (latStart + latEnd) / 2;
  const bodyHalf = median / 2;
  const sideOf = (p, side) => {
    if (p.span === 0) return 0;
    return side === '+' ? Math.max(0, p.hi - (center + bodyHalf)) : Math.max(0, (center - bodyHalf) - p.lo);
  };
  const extProfile = {
    '+': profile.map((p) => ({ a: p.a, ext: sideOf(p, '+'), span: p.span })),
    '-': profile.map((p) => ({ a: p.a, ext: sideOf(p, '-'), span: p.span })),
  };
  const outliers = [];
  for (const side of ['+', '-']) {
    let run = null;
    for (const p of extProfile[side]) {
      const isOut = p.ext >= Math.max(3, bodyHalf * 0.22);
      if (isOut) {
        if (!run) run = { side, from: p.a, to: p.a, maxExt: p.ext, peakAt: p.a };
        else { run.to = p.a; if (p.ext > run.maxExt) { run.maxExt = p.ext; run.peakAt = p.a; } }
      } else if (run) {
        if (run.to - run.from + 1 >= minRun) outliers.push(run);
        run = null;
      }
    }
    if (run && run.to - run.from + 1 >= minRun) outliers.push(run);
  }

  // ---- 锥度分析：把每例外伸按「横向距离」分 5 箱，量该横向距离处的纵向弦长 ----
  // 主翼（楔形/后掠）的特征是弦长随横向距离**递减**（连续斜边）；
  // 矩形尾块 / 侧舱舱体的弦长基本不变 —— 这是把「主翼」与「尾翼/侧舱」区分开的可复核判据。
  // 注意：最外一箱取 0.8×maxExt，避免「羽化成 0」把锥度判据退化成恒为 0。
  for (const o of outliers) {
    const steps = 5;
    const bins = [];
    for (let i = 0; i < steps; i++) {
      const d = (o.maxExt * (i + 1)) / steps;
      let chord = 0;
      for (const p of extProfile[o.side]) {
        if (p.a < o.from || p.a > o.to) continue;
        if (p.ext >= d) chord++;
      }
      bins.push({ lateralPx: +d.toFixed(1), chord });
    }
    const inner = bins[0]?.chord ?? 0;
    const outer = bins[steps - 1]?.chord ?? 0;
    o.taperRatio = inner > 0 ? +(outer / inner).toFixed(3) : null;
    o.chordBins = bins;
    o.hasSlantEdge = o.taperRatio != null && o.taperRatio <= 0.7;

    // 斜边朝哪一端：比较「最外 25% 横向」与「最内 25% 横向」处的 along 区间中点。
    // along 索引增大 = 远离机头（照片左侧为机头），故 delta > 0 ⇒ 翼尖向机尾一侧偏移。
    const chordRangeAt = (latPx) => {
      let lo = Infinity, hi = -Infinity;
      for (const p of extProfile[o.side]) {
        if (p.a < o.from || p.a > o.to) continue;
        if (p.ext < latPx) continue;
        if (p.a < lo) lo = p.a;
        if (p.a > hi) hi = p.a;
      }
      return hi >= lo ? { lo, hi, mid: (lo + hi) / 2 } : null;
    };
    const rInner = chordRangeAt(o.maxExt * 0.25);
    const rOuter = chordRangeAt(o.maxExt * 0.85);
    o.tipChordMidDeltaPx = rInner && rOuter ? +(rOuter.mid - rInner.mid).toFixed(2) : null;
    o.tipLeans = o.tipChordMidDeltaPx == null ? null : (o.tipChordMidDeltaPx > 1 ? 'tail' : o.tipChordMidDeltaPx < -1 ? 'nose' : 'even');
  }

  return { along, lateral, alongLen, center, bodyHalf, medianSpan: median, profile, outliers };
}

/** 粗色类名（只作人读说明，不参与选件打分） */
export function colorClassName(rgb) {
  if (!rgb) return null;
  const [L, a, b] = srgbToLab(rgb[0], rgb[1], rgb[2]);
  if (L > 78 && Math.hypot(a, b) < 24) return '白';
  if (L < 32) return '黑';
  if (Math.hypot(a, b) < 16) return '灰';
  if (b < -14) return '蓝';
  if (b > 22 && a > 8) return '橙黄';
  if (a > 26) return '红';
  return '其它';
}

/** 区域内主导 LDraw 色号（用区域内最亮 5% 像素做白点，消暖光偏色） */
function dominantColorInRegion(rgba, mask, w, h, box, colors) {
  const samples = [];
  for (let y = Math.max(0, Math.round(box.minY)); y <= Math.min(h - 1, Math.round(box.maxY)); y++) {
    for (let x = Math.max(0, Math.round(box.minX)); x <= Math.min(w - 1, Math.round(box.maxX)); x++) {
      if (!mask[y * w + x]) continue;
      const i = (y * w + x) * 4;
      samples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
  }
  const n = samples.length;
  if (!n) return { color: null, votes: [], purity: 0, sampleCount: 0 };
  const sorted = samples.slice().sort((a, b) => (b[0] + b[1] + b[2]) - (a[0] + a[1] + a[2]));
  const topN = Math.max(1, Math.round(n * 0.05));
  let wr = 0, wg = 0, wb = 0;
  for (let i = 0; i < topN; i++) { wr += sorted[i][0]; wg += sorted[i][1]; wb += sorted[i][2]; }
  wr /= topN; wg /= topN; wb /= topN;
  const target = 245;
  const gr = Math.max(0.5, Math.min(2.0, target / Math.max(12, wr)));
  const gg = Math.max(0.5, Math.min(2.0, target / Math.max(12, wg)));
  const gb = Math.max(0.5, Math.min(2.0, target / Math.max(12, wb)));
  const hist = new Map();
  let meanR = 0, meanG = 0, meanB = 0;
  for (const [r, g, b] of samples) {
    const cr = Math.min(255, Math.round(r * gr));
    const cg = Math.min(255, Math.round(g * gg));
    const cb = Math.min(255, Math.round(b * gb));
    meanR += cr; meanG += cg; meanB += cb;
    const m = matchLdrawColors([cr, cg, cb], { colors, topK: 1 });
    const id = m[0] ? m[0].color : -1;
    hist.set(id, (hist.get(id) || 0) + 1);
  }
  const votes = [...hist.entries()].sort((a, b) => b[1] - a[1]).map(([color, count]) => ({ color, count, ratio: +(count / n).toFixed(4) }));
  return {
    color: votes[0]?.color ?? null,
    votes: votes.slice(0, 4),
    purity: votes[0]?.ratio ?? 0,
    sampleCount: n,
    meanRgb: [Math.round(meanR / n), Math.round(meanG / n), Math.round(meanB / n)],
    className: colorClassName([meanR / n, meanG / n, meanB / n]),
  };
}

/**
 * 主入口：从照片清单提取每侧主翼证据（不含任何人工标注）。
 *
 * @returns {object} 见文件头注释
 */
export async function extractWingEvidence({ photoSet, photoDir, dims, catalog, opts = {} } = {}) {
  const warnings = [];
  const photos = Array.isArray(photoSet?.photos) ? photoSet.photos : [];
  const X = Math.max(2, Math.round(dims?.xStuds ?? 0) || 2);
  const Z = Math.max(2, Math.round(dims?.zStuds ?? 0) || 2);
  const colors = catalog?.colors || {};

  const planPhotos = photos.filter((p) => p && Math.abs(p.elevation ?? 0) >= 70);
  const analyzed = [];

  for (const p of planPhotos) {
    const bottom = (p.elevation ?? 0) < 0;
    const file = p.file && !path.isAbsolute(p.file) ? path.join(photoDir, p.file) : p.file;
    if (!file || !fs.existsSync(file)) { analyzed.push({ id: p.id, usable: false, reason: '缺文件' }); continue; }
    const buf = fs.readFileSync(file);
    // 机位必须传下去：extractPhotoMask 的 elevation 缺省为 null，此时内部 isLevelView 会判 true，
    // 于是「暗件救援 / 暖色收窄 / 冷投影剥离」这些**平视专用**分支会被套到俯视图上，
    // 掩膜边界随之改变（第六轮 Z:15→19 就是这条路径）。翼形证据跑的是 |el|≥70 的顶/底视，
    // 因此两条分支都必须显式携带真实 elevation。
    const photoEl = p.elevation ?? null;
    let info = await extractPhotoMask(buf, { subject: p.subject ?? null, foregroundMask: p.foregroundMask ?? null, dir: photoDir, elevation: photoEl });
    let rescueUsed = false;
    if (info.degraded || opts.whiteRescue) {
      const alt = await extractPhotoMask(buf, {
        subject: p.subject ?? null, foregroundMask: p.foregroundMask ?? null, dir: photoDir, elevation: photoEl,
        whiteRescue: true, symmetricRescue: true,
      });
      if (info.degraded && alt && !alt.degraded) { info = alt; rescueUsed = true; }
      else if (opts.whiteRescue && alt && !alt.degraded && alt.maskPath !== info.maskPath) { info = alt; rescueUsed = true; }
    }
    if (info.degraded) {
      analyzed.push({ id: p.id, usable: false, degraded: true, maskPath: info.maskPath, reason: '掩膜降级（前景不可信），不作翼形几何证据' });
      continue;
    }
    const { mask, w, h } = info;
    const box = maskBBox(mask, w, h);
    if (!box) { analyzed.push({ id: p.id, usable: false, reason: '掩膜为空' }); continue; }
    const fgRatio = mask.reduce((a, v) => a + v, 0) / (w * h);
    if (fgRatio < 0.02) { analyzed.push({ id: p.id, usable: false, fgRatio: +fgRatio.toFixed(4), reason: '前景占比过低（模型被裁切或只剩阴影）' }); continue; }

    const prof = measureLateralProfile(mask, w, h, box);
    const pitch = estimateStudPitch(info.rgba, mask, w, h, box);
    const bboxPxPerStud = {
      along: (box[prof.along === 'x' ? 'w' : 'h']) / Z,
      lateral: (box[prof.lateral === 'x' ? 'w' : 'h']) / X,
    };
    analyzed.push({
      id: p.id, file: p.file, kind: p.kind, elevation: p.elevation ?? 0, bottom, usable: true,
      maskPath: info.maskPath, rescueUsed, fgRatio: +fgRatio.toFixed(4), maskSize: [w, h], boxPx: box,
      info, prof, pitch, bboxPxPerStud,
      scaleRatio: pitch.pxPerStud ? +(pitch.pxPerStud / Math.max(1e-6, bboxPxPerStud.lateral)).toFixed(3) : null,
    });
  }

  const usable = analyzed.filter((a) => a.usable);
  if (!usable.length) {
    return {
      ok: false, version: WING_EVIDENCE_VERSION, reason: 'no-usable-plan-photo',
      planPhotos: analyzed.map((a) => ({ id: a.id, usable: a.usable, reason: a.reason, maskPath: a.maskPath })),
      sides: {}, candidates: [], chosen: {}, warnings: ['没有任何一张顶/底视照片的掩膜可信：主翼几何证据缺失，需要补拍或用外部掩膜（foregroundMask）'],
    };
  }

  // ---- 每张照片的每侧主翼测量（归一化比例 → 用模型 dims 换算成格） ----
  const perPhoto = usable.map((a) => {
    const { prof, boxPx } = a;
    const alongLenPx = prof.alongLen;
    const latLenPx = boxPx[prof.lateral === 'x' ? 'w' : 'h'];
    const sides = {};
    for (const side of ['+', '-']) {
      const modelSide = a.bottom ? (side === '+' ? '+x' : '-x') : (side === '+' ? '-x' : '+x');
      const cand = (prof.outliers || []).filter((o) => o.side === side);
      // 选主翼：① 有连续斜边（弦长向外递减）；② 同一 along 区间在对侧也有对应外伸（左右对称的证据）；
      //           ③ 其次才比外伸量大小。这样不会把「矩形尾块」当成主翼。
      const opposite = (o) => (prof.outliers || []).some((q) => q.side !== side
        && Math.abs((q.from + q.to) / 2 - (o.from + o.to) / 2) <= prof.alongLen * 0.08);
      const rank = cand.map((o) => ({
        o,
        slant: o.hasSlantEdge ? 2 : 0,
        symmetric: opposite(o) ? 1 : 0,
        span: o.maxExt,
      })).sort((u, v) => (v.slant - u.slant) || (v.symmetric - u.symmetric) || (v.span - u.span));
      const best = rank[0]?.o || null;
      if (!best) { sides[modelSide] = null; continue; }
      // 归一化：沿轴从机头端（along 索引小的一侧 = 照片左侧 = +z）算起
      const alongFromNoseFrac = { from: best.from / alongLenPx, to: (best.to + 1) / alongLenPx };
      const chordFrac = (best.to - best.from + 1) / alongLenPx;
      const spanFrac = best.maxExt / Math.max(1, latLenPx);
      // 换算成格（主尺度 = 包围盒归一化比例）
      const rootZ1 = +(Z * (1 - alongFromNoseFrac.from)).toFixed(2);
      const rootZ0 = +(Z * (1 - alongFromNoseFrac.to)).toFixed(2);
      const chordStuds = +(chordFrac * Z).toFixed(2);
      const spanStuds = +(spanFrac * X).toFixed(2);
      // 凸点间距交叉校验的换算法（只用于报告区间）
      const alt = a.pitch.pxPerStud
        ? {
          spanStuds: +(best.maxExt / a.pitch.pxPerStud).toFixed(2),
          chordStuds: +((best.to - best.from + 1) / a.pitch.pxPerStud).toFixed(2),
          pxPerStud: a.pitch.pxPerStud,
          confidence: a.pitch.confidence,
        }
        : null;
      sides[modelSide] = {
        photoId: a.id, bottom: a.bottom, photoSide: side,
        rootZ0, rootZ1, chordStuds, spanStuds,
        rawPx: { spanPx: +best.maxExt.toFixed(1), chordPx: best.to - best.from + 1, alongLenPx, latLenPx },
        fractions: { span: +spanFrac.toFixed(4), chord: +chordFrac.toFixed(4), alongFromNose: [+(alongFromNoseFrac.from).toFixed(4), +(alongFromNoseFrac.to).toFixed(4)] },
        taperPeakOffsetFrac: +((best.peakAt - (best.from + best.to) / 2) / alongLenPx).toFixed(4),
        taperRatio: best.taperRatio,
        hasSlantEdge: best.hasSlantEdge,
        tipLeans: best.tipLeans ?? null,
        tipChordMidDeltaPx: best.tipChordMidDeltaPx ?? null,
        pitchBased: alt,
        outlierCount: cand.length,
        alternatives: rank.slice(1, 3).map((r) => ({
          from: r.o.from, to: r.o.to,
          spanFrac: +(r.o.maxExt / Math.max(1, latLenPx)).toFixed(4),
          spanStuds: +(r.o.maxExt / Math.max(1, latLenPx) * X).toFixed(2),
          taperRatio: r.o.taperRatio, hasSlantEdge: r.o.hasSlantEdge, symmetric: r.symmetric === 1,
        })),
      };
    }
    return {
      id: a.id, bottom: a.bottom, sides,
      scale: { bboxPxPerStud: { along: +a.bboxPxPerStud.along.toFixed(2), lateral: +a.bboxPxPerStud.lateral.toFixed(2) }, pitch: a.pitch, scaleRatio: a.scaleRatio },
    };
  });

  // ---- 合并两侧：取 span 最大者为该侧主证据，另一张作交叉校验 ----
  const sides = {};
  for (const side of ['+x', '-x']) {
    const votes = perPhoto.filter((ph) => ph.sides[side]).map((ph) => ({ photoId: ph.id, ...ph.sides[side] }));
    if (!votes.length) { sides[side] = null; continue; }
    votes.sort((a, b) => b.spanStuds - a.spanStuds);
    const primary = votes[0];
    const secondary = votes[1] || null;
    const disagreement = secondary
      ? {
        spanStuds: +(secondary.spanStuds - primary.spanStuds).toFixed(2),
        chordStuds: +(secondary.chordStuds - primary.chordStuds).toFixed(2),
        rootZ0: +(secondary.rootZ0 - primary.rootZ0).toFixed(2),
        rootZ1: +(secondary.rootZ1 - primary.rootZ1).toFixed(2),
      }
      : null;
    if (disagreement && Math.abs(disagreement.spanStuds) >= 1.5) {
      warnings.push(`${side} 侧两张平面照片翼展相差 ${disagreement.spanStuds} 格（${primary.photoId} vs ${secondary.photoId}）：可能是透视尺度差或掩膜粘连；取 span 较大者，需补拍确认`);
    }
    sides[side] = {
      ...primary,
      crossCheck: secondary ? { photoId: secondary.photoId, spanStuds: secondary.spanStuds, chordStuds: secondary.chordStuds, rootZ0: secondary.rootZ0, rootZ1: secondary.rootZ1 } : null,
      disagreement,
    };
  }

  // ---- 颜色：**逐照片**取色（上翼面看顶视、下翼面看底视，二者本就不同：实物是白色上盖 + 深蓝底） ----
  // 只采「本张照片里该侧主翼外伸区」的像素；翼尖端饰取外 20% 段。
  for (const a of usable) {
    const { info, prof, boxPx } = a;
    const { along, lateral } = prof;
    const latMin = boxPx[lateral === 'x' ? 'minX' : 'minY'];
    const latMax = boxPx[lateral === 'x' ? 'maxX' : 'maxY'];
    const alongStart = boxPx[along === 'x' ? 'minX' : 'minY'];
    const bodyHalfPx = prof.bodyHalf;
    const latCenter = (latMin + latMax) / 2;
    for (const side of ['+', '-']) {
      const modelSide = a.bottom ? (side === '+' ? '+x' : '-x') : (side === '+' ? '-x' : '+x');
      const sideEv = perPhoto.find((p) => p.id === a.id)?.sides?.[modelSide];
      if (!sideEv) continue;
      const sideSign = side === '+' ? 1 : -1;
      const alongFrom = alongStart + Math.round(sideEv.fractions.alongFromNose[0] * prof.alongLen);
      const alongTo = alongStart + Math.round(sideEv.fractions.alongFromNose[1] * prof.alongLen) - 1;
      const relSpanPx = Math.abs(sideEv.rawPx.spanPx);
      const mkBox = (innerFrac, outerFrac) => {
        const l0 = latCenter + sideSign * (bodyHalfPx + relSpanPx * innerFrac);
        const l1 = latCenter + sideSign * (bodyHalfPx + relSpanPx * outerFrac);
        const b = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
        if (along === 'x') { b.minX = alongFrom; b.maxX = alongTo; } else { b.minY = alongFrom; b.maxY = alongTo; }
        if (lateral === 'x') { b.minX = Math.min(l0, l1); b.maxX = Math.max(l0, l1); } else { b.minY = Math.min(l0, l1); b.maxY = Math.max(l0, l1); }
        return b;
      };
      const wingCol = dominantColorInRegion(info.rgba, info.mask, info.w, info.h, mkBox(0.05, 1.0), colors);
      const tipCol = dominantColorInRegion(info.rgba, info.mask, info.w, info.h, mkBox(0.8, 1.0), colors);
      // 机身相邻区域（同 along 区间、以机身中线为中心），用于对比「翼面 vs 机身」颜色
      const bodyBox = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
      if (along === 'x') { bodyBox.minX = alongFrom; bodyBox.maxX = alongTo; } else { bodyBox.minY = alongFrom; bodyBox.maxY = alongTo; }
      if (lateral === 'x') { bodyBox.minX = Math.round(latCenter - bodyHalfPx * 0.5); bodyBox.maxX = Math.round(latCenter + bodyHalfPx * 0.5); } else { bodyBox.minY = Math.round(latCenter - bodyHalfPx * 0.5); bodyBox.maxY = Math.round(latCenter + bodyHalfPx * 0.5); }
      const bodyCol = dominantColorInRegion(info.rgba, info.mask, info.w, info.h, bodyBox, colors);
      if (!sides[modelSide]) continue;
      sides[modelSide].colorsByPhoto = sides[modelSide].colorsByPhoto || {};
      sides[modelSide].colorsByPhoto[a.id] = {
        surface: a.bottom ? 'underside' : 'topside',
        wing: wingCol, tip: tipCol, bodyAdjacent: bodyCol,
        tipDiffersFromWing: wingCol.color != null && tipCol.color != null && wingCol.color !== tipCol.color,
      };
    }
  }
  // 主用色：上层（顶视）与底层（底视）分别取对应照片的翼面主色；缺哪张就用另一张兜底
  for (const side of ['+x', '-x']) {
    const ev = sides[side];
    if (!ev) continue;
    const byPhoto = ev.colorsByPhoto || {};
    const top = Object.entries(byPhoto).find(([, v]) => v.surface === 'topside');
    const bottom = Object.entries(byPhoto).find(([, v]) => v.surface === 'underside');
    ev.colors = {
      top: top ? top[1] : null,
      bottom: bottom ? bottom[1] : null,
      // 兼容字段：colors.wing 指"最终用作翼面主色"的那一侧证据（优先顶视）
      wing: (top ? top[1].wing : (bottom ? bottom[1].wing : null)),
      tip: (top ? top[1].tip : (bottom ? bottom[1].tip : null)),
      layers: {
        topColor: top ? top[1].wing.color : null,
        topPurity: top ? top[1].wing.purity : null,
        underColor: bottom ? bottom[1].wing.color : null,
        underPurity: bottom ? bottom[1].wing.purity : null,
      },
    };
  }

  // ---- B3：候选件打分（每侧独立；两侧不一致不强制镜像） ----
  const candidates = [];
  const chosen = {};
  for (const side of ['+x', '-x']) {
    const ev = sides[side];
    if (!ev) { chosen[side] = null; continue; }
    const hand = side === '+x' ? 'R' : 'L';
    const scored = [];
    for (const part of WING_CANDIDATE_POOL) {
      const fp = WING_SHAPE_FINGERPRINTS[part];
      if (!fp) continue;
      if (fp.hand && fp.hand !== hand) { scored.push({ part, rejected: `手性不符（该侧应为 ${hand}）` }); continue; }
      // 实测 span 是「机身外」的可见外伸；翼件的 span 含被机身盖住的根部 ~1 格
      const spanErr = Math.abs(fp.span - (ev.spanStuds + 1));
      const rootErr = Math.abs(fp.chordRoot - ev.chordStuds);
      const taperPenalty = fp.taper === 'none' ? 1.2 : 0;
      scored.push({ part, spanErr: +spanErr.toFixed(2), rootErr: +rootErr.toFixed(2), taperPenalty, score: +(spanErr + rootErr * 1.4 + taperPenalty).toFixed(3) });
    }
    const ranked = scored.filter((s) => s.score != null).sort((a, b) => a.score - b.score);
    const best = ranked[0] || null;
    const second = ranked[1] || null;
    const wingColor = ev.colors?.wing?.color ?? null;
    const tipColor = ev.colors?.tip?.color ?? null;
    chosen[side] = best ? {
      part: best.part, color: wingColor, score: best.score,
      spanStuds: WING_SHAPE_FINGERPRINTS[best.part].span,
      rootChordStuds: WING_SHAPE_FINGERPRINTS[best.part].chordRoot,
      rootZ0: ev.rootZ0, rootZ1: ev.rootZ1,
      tipOrnament: (wingColor != null && tipColor != null && wingColor !== tipColor)
        ? { part: '3023', color: tipColor, reason: '翼尖端饰与翼面主色不同（实拍可见深色端饰）' }
        : null,
      colorEvidence: { wing: ev.colors?.wing ?? null, tip: ev.colors?.tip ?? null },
      alternatives: ranked.slice(1, 3).map((r) => ({ part: r.part, score: r.score })),
      evidence: { photoId: ev.photoId, spanStuds: ev.spanStuds, chordStuds: ev.chordStuds, fractions: ev.fractions },
      scoreMargin: second ? +(second.score - best.score).toFixed(3) : null,
    } : null;
    candidates.push({ side, ranked, rejected: scored.filter((s) => s.rejected) });
    if (best && second && Math.abs(second.score - best.score) < 0.35) {
      warnings.push(`${side} 侧候选近似同分（${best.part}=${best.score} vs ${second.part}=${second.score}）：保留 alternatives，需补拍翼根底面接口以区分`);
    }
  }

  // 翼尖饰件色：取翼尖段主导色（带纯度门槛：过低视为同一片表面被光照拉开，不当作独立端饰）
  const tipVotes = ['+x', '-x'].map((s) => sides[s]?.colors?.tip).filter((t) => t && t.color != null && t.purity > 0.25);
  const unifiedTipColor = tipVotes.length
    ? tipVotes.slice().sort((a, b) => b.purity - a.purity)[0].color
    : null;

  // ---- 统一颜色：同一实物左右翼必须同色；受光差异让 Q 值不同，这里按**纯度加权**定一个 LDraw 色号 ----
  const pickUnified = (list) => {
    const acc = new Map();
    for (const v of list) {
      if (!v || v.color == null) continue;
      acc.set(v.color, (acc.get(v.color) || 0) + (v.purity ?? 0));
    }
    if (!acc.size) return null;
    return [...acc.entries()].sort((a, b) => b[1] - a[1])[0][0];
  };
  const perSideLayers = {};
  for (const side of ['+x', '-x']) {
    perSideLayers[side] = {
      top: sides[side]?.colors?.layers?.topColor ?? null,
      under: sides[side]?.colors?.layers?.underColor ?? null,
      topPurity: sides[side]?.colors?.layers?.topPurity ?? null,
      underPurity: sides[side]?.colors?.layers?.underPurity ?? null,
    };
  }
  const unifiedTopColor = pickUnified(Object.values(sides).map((s) => s?.colors?.top?.wing ?? null));
  const unifiedUnderColor = pickUnified(Object.values(sides).map((s) => s?.colors?.bottom?.wing ?? null));

  // 左右是否"真的不同色"：两侧上翼面都有较高纯度却给出不同色号 ⇒ 这是实物上的非对称涂装，
  // **不得**用统一值抹平（计划 B5 要求"仅单侧换色"时该侧颜色能合理变化）。
  const topPurities = ['+x', '-x'].map((s) => perSideLayers[s].topPurity ?? 0);
  const topColors = ['+x', '-x'].map((s) => perSideLayers[s].top);
  const trulyAsymmetric = topColors[0] != null && topColors[1] != null && topColors[0] !== topColors[1]
    && Math.min(topPurities[0], topPurities[1]) >= 0.55;
  const rawVals = [perSideLayers['+x'].top, perSideLayers['-x'].top, perSideLayers['+x'].under, perSideLayers['-x'].under].filter((v) => v != null);
  if (new Set(rawVals).size > 1) {
    warnings.push(`左右/上下翼面取色不一致（${rawVals.join('/')}）；已按纯度加权统一为 上翼面 ${unifiedTopColor}、下翼面 ${unifiedUnderColor}。受光与白平衡差异所致，需补拍同光位对照`);
  }

  for (const side of ['+x', '-x']) {
    const c = chosen[side];
    if (!c) continue;
    const raw = perSideLayers[side];
    // 归一化失败（例如只有顶视、底视缺文件）时逐级回退，绝不落 null：
    //   统一值 → 该侧原始读数 → 该侧候选自带的颜色 → 上翼面色 → 15(白) 兜底
    // 实物两侧确实不同色（trulyAsymmetric）时保留分侧颜色，不统一。
    c.topColor = trulyAsymmetric ? (raw.top ?? unifiedTopColor ?? 15) : (unifiedTopColor ?? raw.top ?? c.color ?? 15);
    c.underColor = unifiedUnderColor ?? raw.under ?? c.topColor ?? c.color ?? 15;
    c.rawColors = raw;
    if (c.underColor == null) {
      c.underColor = c.topColor;
      warnings.push(`${side} 侧下翼面取色缺失（缺底视照片或掩膜不可用），已回退为与上翼面同色 ${c.topColor}`);
    }
    c.tipOrnament = (unifiedTipColor != null && c.topColor != null && unifiedTipColor !== c.topColor)
      ? { part: '3023', color: unifiedTipColor, reason: `顶视翼尖端饰主导色 ${unifiedTipColor} 与上翼面主色 ${c.topColor} 不同` }
      : null;
  }
  if (trulyAsymmetric) {
    warnings.push(`左右上翼面色号不同且两侧纯度都 ≥0.55（${topColors[0]} vs ${topColors[1]}）：按实测**分侧上色**，未做统一；如属光照误判请补拍同光位对照`);
  }
  const cp = ['+x', '-x'].map((s) => chosen[s]?.part).filter(Boolean);
  const symmetric = cp.length === 2 && (
    cp[0] === cp[1] || ['54383/54384', '41769/41770', '43722/43723'].some((pair) => pair === [cp[0], cp[1]].sort().join('/') || pair.split('/').reverse().join('/') === [cp[0], cp[1]].join('/'))
  );

  const spans = ['+x', '-x'].map((s) => WING_SHAPE_FINGERPRINTS[chosen[s]?.part]?.span ?? 0);
  const requiredSpanStuds = Math.max(0, ...spans);
  const keelW = Math.min(3, Math.max(2, X - 4));
  const minXStuds = requiredSpanStuds > 0 ? requiredSpanStuds * 2 + keelW : null;

  if (minXStuds != null && minXStuds > X) {
    warnings.push(`翼展证据要求整机宽 ≥ ${minXStuds} 格（龙骨 ${keelW} + 两侧 ${requiredSpanStuds}×2），当前解 ${X} 格偏窄：规划层会按证据把 X 提到 ${minXStuds} 格并记录 dimsCorrection`);
  }

  return {
    ok: true,
    version: WING_EVIDENCE_VERSION,
    dims: { xStuds: X, zStuds: Z },
    frame: {
      along: 'z', lateral: 'x',
      assumption: '顶视照片 +z 朝左（机头在左）、+x 朝下；底视上下镜像。机位不是 0/180 约定时纵向位置会整体镜像。',
      calibration: 'out/photo-fidelity/_calib/axis-top.png（az=0,el=88 实测：+z 朝下、+x 朝右）',
    },
    scale: {
      perPhoto: perPhoto.map((p) => ({ photoId: p.id, bboxPxPerStud: p.scale.bboxPxPerStud, pitch: p.scale.pitch, ratioVsBbox: p.scale.scaleRatio })),
      primary: 'bbox-fractions',
      reliable: perPhoto.every((p) => p.scale.scaleRatio == null || Math.abs(p.scale.scaleRatio - 1) <= 0.35),
      note: '主尺度 = 轮廓包围盒归一化比例（与 diff 对齐假设一致）；凸点自相关只作交叉校验，比值偏离 1 超过 ±35% 即标记存疑',
    },
    planPhotos: analyzed.map((a) => ({
      id: a.id, usable: a.usable, reason: a.reason, maskPath: a.maskPath, rescueUsed: a.rescueUsed,
      fgRatio: a.fgRatio, degraded: a.degraded, boxPx: a.boxPx, maskSize: a.maskSize ?? null,
      bodyHalfPx: a.prof?.bodyHalf ?? null, outliers: a.prof?.outliers ?? null,
      medianSpanPx: a.prof?.medianSpan ?? null, along: a.prof?.along ?? null, lateral: a.prof?.lateral ?? null,
    })),
    perPhoto: perPhoto.map((p) => ({ id: p.id, bottom: p.bottom, sides: p.sides, scale: p.scale })),
    sides,
    candidates,
    chosen,
    symmetric,
    requiredSpanStuds,
    keelW,
    minXStuds,
    warnings,
  };
}
