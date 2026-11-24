/**
 * @fileoverview L4 拆层照的**同色砖缝**检测（阶段 D）。
 *
 * 背景：`l4-layers.js` 的 `inferCellGridFromRgba()` 每格只采样格内 20%~80% 区域（刻意避开格线），
 * 于是「同色相邻两格之间那道可见缝」在 `color2D` 上完全不存在；`cellGradientFromColor2D()` 只能
 * 给出「相邻格颜色不同」的边界。结果 4×2 的同色区域无论中间有没有缝都铺成一块 3001。
 *
 * 本模块补的正是这条缺失证据：**回到原始像素，在预测格线两侧取窄带**，量亮度跃变的
 *   ① 幅度（相对格内噪声基线）② 宽度（是否为窄带边缘）③ 沿格线的连续长度（是否成"一道缝"）
 * 三个判据同时成立才算该格线段有缝；一小段印刷线/贴纸短线不会扩成整排，凸点圆弧因"宽且短"被排除。
 *
 * 输出的 `{ xGrad, zGrad }` 与 `cellGradientFromColor2D()` 同形状（0..1 强度数组），
 * 可直接作为 `tileRegion` 的 `seamCtx.edgeGradient`（visual-hull.js 侧的 `crossGrad*12` 会消费它）。
 */

/** 与 l4-layers.js 的 inferCellGridFromRgba 完全一致的主体矩形换算（保证格线配准同一套坐标）。 */
export function subjectRectPx(photo, width, height, W, D) {
  const sub = Array.isArray(photo?.subject) && photo.subject.length === 4 ? photo.subject : [0.1, 0.1, 0.8, 0.8];
  const rx = Math.max(0, Math.round(sub[0] * width));
  const ry = Math.max(0, Math.round(sub[1] * height));
  const rw = Math.max(W, Math.round(sub[2] * width));
  const rh = Math.max(D, Math.round(sub[3] * height));
  return { rx, ry, rw, rh };
}

/**
 * 逐像素亮度口径：**不能只用 Rec.709 亮度的 Y**。
 * 深红色 (200,30,30) 的 Y≈66，而同图上的深灰缝 (60,60,60) 的 Y=60 —— 差 6，几乎测不到。
 * 这里用「0.6·max(R,G,B) + 0.4·mean」的明度近似：红色 → 0.6·200+0.4·86.7 = 155，深灰 → 60，
 * 对比度 95，足以稳定检出；同时对白/浅灰/彩色都保持单调可比，且计算便宜（原图逐像素调用）。
 */
const luminance = (rgba, i) => {
  const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
  const mean = (r + g + b) / 3;
  const maxc = r > g ? (r > b ? r : b) : (g > b ? g : b);
  return 0.6 * maxc + 0.4 * mean;
};

/**
 * 检测预测格线处的窄带亮度跃变。
 *
 * @param {{rgba:Uint8Array|Uint8ClampedArray, width:number, height:number}} decoded 原图 RGBA
 * @param {object} photo photos.json 条目（用 subject 决定格网配准）
 * @param {number} W 格数（x）
 * @param {number} D 格数（z）
 * @param {object} [opts]
 *  - `tolerance` 格线偏移容差（按格距归一，默认 0.18 格）
 *  - `bandFrac`   采样半带宽（按格距归一，默认 0.22 格）
 *  - `noiseFactor` 幅度门槛 = noiseFactor × 格内噪声基线（默认 2.6）
 *  - `narrowRatio` 窄带判据：跃变过渡宽度 ≤ narrowRatio × 格距（默认 0.34）
 *  - `minRunFrac` 连续段门槛：连续成缝的段长 ≥ minRunFrac × 该格线覆盖的段数（默认 0.5，且至少 2 段）
 * @returns {{xGrad:Float64Array, zGrad:Float64Array, segments:object, diagnostics:object}}
 */
export function detectGridSeamGradients(decoded, photo, W, D, opts = {}) {
  const { rgba, width, height } = decoded || {};
  const xGrad = new Float64Array(W + 1);
  const zGrad = new Float64Array(D + 1);
  const segments = { x: [], z: [] };
  const diagnostics = { method: 'narrow-band-luminance', planes: [], noise: null, reason: null };

  if (!rgba || !width || !height || W < 2 || D < 2) {
    diagnostics.reason = 'missing-image-or-too-small-grid';
    return { xGrad, zGrad, segments, diagnostics };
  }
  const { rx, ry, rw, rh } = subjectRectPx(photo, width, height, W, D);
  const pitchX = rw / W;
  const pitchZ = rh / D;
  const pitch = Math.min(pitchX, pitchZ);
  const tolerance = Number.isFinite(opts.tolerance) ? opts.tolerance : 0.20;
  const bandFrac = Number.isFinite(opts.bandFrac) ? opts.bandFrac : 0.12;
  const noiseFactor = Number.isFinite(opts.noiseFactor) ? opts.noiseFactor : 2.6;
  const narrowRatio = Number.isFinite(opts.narrowRatio) ? opts.narrowRatio : 0.34;
  const minRunFrac = Number.isFinite(opts.minRunFrac) ? opts.minRunFrac : 0.5;

  const lumaAt = (x, y) => {
    const xi = Math.max(0, Math.min(width - 1, Math.round(x)));
    const yi = Math.max(0, Math.min(height - 1, Math.round(y)));
    return luminance(rgba, (yi * width + xi) * 4);
  };

  // ---- 格内噪声基线：取每格中心 40% 区域内的亮度标准差（跨所有格取中位数） ----
  const cellSds = [];
  for (let z = 0; z < D; z++) {
    for (let x = 0; x < W; x++) {
      const x0 = rx + (x + 0.3) * pitchX, x1 = rx + (x + 0.7) * pitchX;
      const y0 = ry + (z + 0.3) * pitchZ, y1 = ry + (z + 0.7) * pitchZ;
      let s = 0, s2 = 0, n = 0;
      for (let py = Math.floor(y0); py <= Math.ceil(y1); py++) {
        for (let px = Math.floor(x0); px <= Math.ceil(x1); px++) {
          const v = lumaAt(px, py);
          s += v; s2 += v * v; n++;
        }
      }
      if (n > 4) cellSds.push(Math.sqrt(Math.max(0, s2 / n - (s / n) ** 2)));
    }
  }
  cellSds.sort((a, b) => a - b);
  const noise = cellSds.length ? cellSds[Math.floor(cellSds.length / 2)] : 0;
  diagnostics.noise = +noise.toFixed(2);
  // 噪声极低（<2）时用 2.0 作地板，避免"完美纯净的合成图"把门槛压到 0 而把 JPEG 噪声当缝
  const noiseFloor = Math.max(2.0, noise);
  const minAmplitude = noiseFactor * noiseFloor;

  /**
   * 在一条格线的一段上量「窄带阶跃」。
   *
   * 关键判据不是"对比度大"而是**阶跃性（steepness = 跨线差值 / 剖面动态范围）**：
   *   · 真实砖缝：格线一侧整体亮、另一侧整体暗 ⇒ step 接近 range ⇒ steepness≈1；
   *   · 凸点圆弧：格线两侧都被照亮、中间是亮环 ⇒ 剖面是"鼓包"而非阶跃 ⇒ steepness≈0；
   *   · 孤立阴影：局部暗斑，两侧同亮 ⇒ 同样是鼓包。
   * 再叠加「过渡窄」（10%~90% 跨度 ≤ narrowRatio×格距）排除缓变光照。
   *
   * @param {number} segPitch 该方向格距（像素，用于归一）
   * @param {(d:number, t:number)=>number} sample d = 跨格线偏移，t = 沿格线偏移（都为像素）
   */
  const measureSegment = (segPitch, sample) => {
    const maxShift = Math.max(1, Math.round(tolerance * segPitch));
    // 半带宽必须同时容纳「窄带采样」与「偏移搜索」：否则 ±maxShift 的偏移会因窗口越界被整段跳过
    // （实测这正是「格线轻微偏移的细缝」探测不到的原因）。
    const half = Math.max(3, maxShift + 3, Math.round(bandFrac * segPitch));    const prof = [];
    for (let d = -half; d <= half; d++) {
      let s = 0, n = 0;
      for (let t = -half; t <= half; t += Math.max(1, Math.round(half / 3))) {
        s += sample(d, t);
        n++;
      }
      prof.push(n ? s / n : 0);
    }
    const mid = half;
    let best = { amp: 0, steepness: 0, mode: null, width: Infinity, shift: 0, score: 0 };
    for (let shift = -maxShift; shift <= maxShift; shift++) {
      const i = mid + shift;
      if (i - 3 < 0 || i + 3 >= prof.length) continue;
      const c = prof[i];
      // 两侧窗口**排除中心像素**：阶跃 = 左右整体不同；凹陷 = 中心比两侧都暗
      const sL = (prof[i - 3] + prof[i - 2] + prof[i - 1]) / 3;
      const sR = (prof[i + 1] + prof[i + 2] + prof[i + 3]) / 3;
      const step = Math.abs(sR - sL);
      const range = Math.max(...prof) - Math.min(...prof);
      const steep = range > 1e-6 ? step / range : 0;
      const dip = Math.min(sL - c, sR - c);            // 中心比两侧暗多少（暗线缝）
      const dipNarrow = dip > 0 && Math.abs(sR - sL) < dip * 1.2;  // 两侧近似同亮 ⇒ 是真的"线"而不是阶跃
      const cand = [];
      if (step > 0) cand.push({ amp: step, steepness: steep, mode: 'step', score: step * steep });
      if (dip > 0 && dipNarrow) cand.push({ amp: dip, steepness: 1, mode: 'dip', score: dip * 1.0 });
      if (!cand.length) continue;
      const use = cand.sort((a, b) => b.score - a.score)[0];
      if (use.score <= best.score) continue;
      // 过渡宽度：剖面从 10% 到 90% 的跨度（窄 = 真缝，宽 = 渐变/凸点圆弧）
      const lo = Math.min(...prof), hi = Math.max(...prof);
      const t10 = lo + (hi - lo) * 0.1, t90 = lo + (hi - lo) * 0.9;
      let i10 = -1, i90 = -1;
      for (let k = 0; k < prof.length; k++) {
        if (i10 < 0 && prof[k] >= t10) i10 = k;
        if (prof[k] >= t90) { i90 = k; break; }
      }
      const width = (i90 >= 0 && i10 >= 0) ? Math.abs(i90 - i10) : Infinity;
      best = { amp: use.amp, steepness: +use.steepness.toFixed(3), mode: use.mode, width, shift, score: use.score };
    }
    const narrow = Number.isFinite(best.width) && best.width <= Math.max(2, narrowRatio * segPitch);
    return {
      amplitude: +best.amp.toFixed(2),
      steepness: best.steepness,
      mode: best.mode,
      widthPx: Number.isFinite(best.width) ? best.width : null,
      narrow,
      // 阶跃（两侧整体不同）或窄暗线（中心比两侧暗）都算"像缝"；鼓包/缓变都不算
      stepLike: best.mode === 'step' ? best.steepness >= 0.55 : best.mode === 'dip',
      aboveNoise: best.amp >= minAmplitude,
      shiftPx: best.shift,
    };
  };

  // ---- x 向格线：x = k（k=1..W-1），逐 z 段测量（沿格线 = y，跨格线 = x）----
  for (let k = 1; k < W; k++) {
    const lineX = rx + k * pitchX;
    const segList = [];
    const zSegs = Math.max(2, Math.min(D, 8));
    for (let s = 0; s < zSegs; s++) {
      const z0 = ry + (s / zSegs) * rh;
      const z1 = ry + ((s + 1) / zSegs) * rh;
      const yMid = (z0 + z1) / 2;
      const m = measureSegment(pitchX, (d, t) => lumaAt(lineX + d, yMid + t));
      segList.push({ from: +((s / zSegs) * D).toFixed(2), to: +(((s + 1) / zSegs) * D).toFixed(2), ...m });
    }
    const { strength, run, covered } = summarizeRun(segList, minRunFrac);
    xGrad[k] = strength;
    segments.x.push({ k, strength, run, covered, segments: segList });
  }

  // ---- z 向格线：z = k，逐 x 段测量（沿格线 = x，跨格线 = y）----
  for (let k = 1; k < D; k++) {
    const lineY = ry + k * pitchZ;
    const segList = [];
    const xSegs = Math.max(2, Math.min(W, 8));
    for (let s = 0; s < xSegs; s++) {
      const x0 = rx + (s / xSegs) * rw;
      const x1 = rx + ((s + 1) / xSegs) * rw;
      const xMid = (x0 + x1) / 2;
      const m = measureSegment(pitchZ, (d, t) => lumaAt(xMid + t, lineY + d));
      segList.push({ from: +((s / xSegs) * W).toFixed(2), to: +(((s + 1) / xSegs) * W).toFixed(2), ...m });
    }
    const { strength, run, covered } = summarizeRun(segList, minRunFrac);
    zGrad[k] = strength;
    segments.z.push({ k, strength, run, covered, segments: segList });
  }

  diagnostics.planes = {
    x: segments.x.filter((s) => s.strength > 0).map((s) => ({ k: s.k, strength: s.strength, run: s.run, covered: s.covered })),
    z: segments.z.filter((s) => s.strength > 0).map((s) => ({ k: s.k, strength: s.strength, run: s.run, covered: s.covered })),
  };
  diagnostics.minAmplitude = +minAmplitude.toFixed(2);
  return { xGrad, zGrad, segments, diagnostics };
}

/**
 * 从「逐段测量」归约出该格线的强度：
 *   · 只有 窄带 ∧ 高于噪声 的段才算「缝段」；
 *   · 要求这些段在该格线上**连续**成 run（局部一小段印刷线不得扩成整排）；
 *   · 强度 = run 内平均归一幅度（0..1），并按 run 覆盖率打折。
 */
function summarizeRun(segList, minRunFrac) {
  // 一段算「缝段」需要同时满足：窄带 ∧ 阶跃性 ∧ 高于噪声
  const flagged = segList.map((s) => (s.narrow && s.stepLike && s.aboveNoise));
  let best = { len: 0, from: -1, sum: 0 };
  let cur = { len: 0, from: -1, sum: 0 };
  for (let i = 0; i < flagged.length; i++) {
    if (flagged[i]) {
      if (cur.len === 0) cur = { len: 0, from: i, sum: 0 };
      cur.len++;
      // 归一：阶跃幅度 90 级以上 + 阶跃性 1.0 视为最强（重复的清晰缝）
      cur.sum += Math.min(1, (segList[i].amplitude / 90) * Math.min(1, segList[i].steepness));
      if (cur.len > best.len) best = { ...cur };
    } else {
      cur = { len: 0, from: -1, sum: 0 };
    }
  }
  const need = Math.max(2, Math.round(minRunFrac * segList.length));
  if (best.len < need) return { strength: 0, run: best.len, covered: 0 };
  const avg = best.sum / best.len;
  const cover = best.len / segList.length;
  return {
    strength: +Math.min(1, avg * (0.6 + 0.4 * cover)).toFixed(3),
    run: best.len,
    covered: +cover.toFixed(2),
  };
}
