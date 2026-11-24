/**
 * @fileoverview 固定标尺投影的标定件：凸点检测 + 凸点阵列拟合。
 *
 * 目的：给「主翼局部误差」提供一套**独立于候选模型**的尺度、方向与原点。
 * 旧量尺（tools/photo-fidelity/wing-metrics.mjs）把每个候选模型自身的整机 x/z 跨度
 * 分别线性拉伸到照片前景包围盒，于是「翼件最外坐标」必然落在包围盒边缘，
 * 翼尖横向误差被结构性压到接近 0 —— 1 格的翼展差异根本测不出来。
 *
 * 这里改成：
 *   · 尺度 pxPerStud —— 来自照片上**可重复定位的凸点阵列**间距（物理量，与模型无关）；
 *   · 方向 angleRad —— 来自凸点阵列的长轴方向；
 *   · 原点 originPx —— 机头（非机翼锚点），配合模型自身的机头位置。
 * 三者一旦确定即冻结：整机长度、翼展、机尾长度变化都不会重新缩放主翼读数。
 */

/** 提取像素亮度（与 l4-seams 同口径：对彩色件更稳） */
function luma(rgba, i) {
  const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
  const mean = (r + g + b) / 3;
  const maxc = r > g ? (r > b ? r : b) : (g > b ? g : b);
  return 0.6 * maxc + 0.4 * mean;
}

/**
 * 在指定矩形区域内检测「凸点中心」。
 *
 * 判据：凸点是圆形平台上的一块**相对更亮的圆盘**，其亮度显著高于周围环带；
 * 用「中心均值 − 环带均值」的环形对比度做响应图，再做 3×3 非极大值抑制 + 圆度过滤。
 *
 * @returns {Array<{x:number,y:number,score:number}>} 原图像素坐标
 */
export function detectStudCenters(decoded, region, opts = {}) {
  const { rgba, width, height } = decoded;
  const r = {
    x0: Math.max(0, Math.round(region?.x0 ?? 0)),
    y0: Math.max(0, Math.round(region?.y0 ?? 0)),
    x1: Math.min(width - 1, Math.round(region?.x1 ?? width - 1)),
    y1: Math.min(height - 1, Math.round(region?.y1 ?? height - 1)),
  };
  const minR = Math.max(2, Math.round(opts.minRadius ?? 8));
  const maxR = Math.max(minR + 1, Math.round(opts.maxRadius ?? 22));
  const minScore = Number(opts.minScore ?? 6);
  const L = (x, y) => {
    const xi = Math.max(0, Math.min(width - 1, x));
    const yi = Math.max(0, Math.min(height - 1, y));
    return luma(rgba, (yi * width + xi) * 4);
  };
  // 预先把区域内的亮度取出来，减少重复全局索引
  const W = r.x1 - r.x0 + 1, H = r.y1 - r.y0 + 1;
  const buf = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) buf[y * W + x] = L(r.x0 + x, r.y0 + y);

  const resp = new Float32Array(W * H);
  // 环带半径与中心半径按候选半径比例取；对每个半径都算一次，取最大响应
  for (let rad = minR; rad <= maxR; rad++) {
    const rc = Math.max(1, Math.round(rad * 0.45));
    const rin = Math.max(rc + 1, Math.round(rad * 0.80));
    const rout = Math.max(rin + 1, Math.round(rad * 1.15));
    for (let y = rout; y < H - rout; y++) {
      for (let x = rout; x < W - rout; x++) {
        let cSum = 0, cN = 0;
        for (let dy = -rc; dy <= rc; dy++) for (let dx = -rc; dx <= rc; dx++) {
          if (dx * dx + dy * dy > rc * rc) continue;
          cSum += buf[(y + dy) * W + (x + dx)]; cN++;
        }
        let rSum = 0, rN = 0;
        for (let dy = -rout; dy <= rout; dy++) for (let dx = -rout; dx <= rout; dx++) {
          const d2 = dx * dx + dy * dy;
          if (d2 < rin * rin || d2 > rout * rout) continue;
          rSum += buf[(y + dy) * W + (x + dx)]; rN++;
        }
        if (!cN || !rN) continue;
        const score = cSum / cN - rSum / rN;
        if (score > resp[y * W + x]) resp[y * W + x] = score;
      }
    }
  }

  // 非极大值抑制
  const peaks = [];
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const v = resp[y * W + x];
      if (v < minScore) continue;
      let isMax = true;
      for (let dy = -1; dy <= 1 && isMax; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          if (resp[(y + dy) * W + (x + dx)] > v) { isMax = false; break; }
        }
      }
      if (isMax) peaks.push({ x: r.x0 + x, y: r.y0 + y, score: +v.toFixed(2) });
    }
  }
  // 距离去重：同一颗凸点的环带会产生多个峰，因此 NMS 半径必须与**凸点直径**同量级。
  // LEGO 凸点直径 ≈ 0.6×格距，实测格距 ~60px ⇒ 直径 ~36px；默认取 0.5×pitchHint，
  // 没有 hint 时退回 2.2×minRadius（保守，宁多勿漏，后续由格点拟合剔除离群）。
  peaks.sort((a, b) => b.score - a.score);
  const kept = [];
  const minDist = Math.max(
    Math.round(opts.nmsPx ?? 0) || Math.round(2.2 * minR),
    Math.round((opts.pitchHint ?? 0) * 0.5),
  );
  for (const p of peaks) {
    if (kept.some((q) => Math.hypot(q.x - p.x, q.y - p.y) < minDist)) continue;
    kept.push(p);
  }
  return kept;
}

/**
 * 用**周期性自相关**估计凸点阵列的格距与倾角（不依赖逐点定位）。
 *
 * 为什么不用逐点检测：机身顶面是黄砖 + 黄凸点，凸点与底面的对比度很低，
 * 逐点环形检测会把砖缝、凸点上的 LEGO 浮雕当成候选（实测 161 个候选、拟合残差 10–16px）。
 * 周期性方法只看「沿某个方向平移 n 个格距后图案是否重合」，对低对比度更稳健。
 *
 * @returns {{ok:boolean, pitchU:number, pitchV:number, angleRad:number, angleDeg:number,
 *            axis:'x'|'y', u:{x,y}, v:{x,y}, peakContrast:number, reason?:string}}
 */
export function estimateLatticeAutocorr(decoded, region, opts = {}) {
  const { rgba, width } = decoded;
  const x0 = Math.max(0, Math.round(region.x0)), y0 = Math.max(0, Math.round(region.y0));
  const x1 = Math.min(decoded.width - 1, Math.round(region.x1)), y1 = Math.min(decoded.height - 1, Math.round(region.y1));
  const W = x1 - x0 + 1, H = y1 - y0 + 1;
  if (W < 40 || H < 40) return { ok: false, reason: 'region-too-small' };
  const L = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) L[y * W + x] = luma(rgba, ((y0 + y) * width + (x0 + x)) * 4);

  // 2D 去趋势：减去行均值与列均值，避免大片平滑亮度梯度把自相关抬到 ~0.99（实测踩到）
  {
    for (let y = 0; y < H; y++) {
      let s = 0; for (let x = 0; x < W; x++) s += L[y * W + x];
      const m = s / W; for (let x = 0; x < W; x++) L[y * W + x] -= m;
    }
    for (let x = 0; x < W; x++) {
      let s = 0; for (let y = 0; y < H; y++) s += L[y * W + x];
      const m = s / H; for (let y = 0; y < H; y++) L[y * W + x] -= m;
    }
  }

  const minLag = Math.max(12, Math.round(opts.minLag ?? 35));
  const maxLag = Math.min(Math.round(opts.maxLag ?? 100), Math.floor(Math.min(W, H) / 2));

  /** 沿单一方向（axis='x' 或 'y'）求归一化自相关（先做行/列均值去趋势） */
  const ac1d = (axis) => {
    const out = [];
    const n = axis === 'x' ? W : H;
    const m = axis === 'x' ? H : W;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let s = 0, s1 = 0, s2 = 0, cnt = 0;
      for (let a = 0; a < m; a++) {
        for (let k = 0; k + lag < n; k++) {
          const i1 = axis === 'x' ? (a * W + k) : (k * W + a);
          const i2 = axis === 'x' ? (a * W + k + lag) : ((k + lag) * W + a);
          const u = L[i1], v = L[i2];
          s += u * v; s1 += u * u; s2 += v * v; cnt++;
        }
      }
      out.push({ lag, r: cnt && s1 && s2 ? s / Math.sqrt(s1 * s2) : 0 });
    }
    return out;
  };

  const pickPeak = (curve) => {
    // 取第一个明显局部极大（避免 2× 谐波被当作基音）
    let best = null;
    for (let i = 1; i < curve.length - 1; i++) {
      if (curve[i].r > curve[i - 1].r && curve[i].r >= curve[i + 1].r && curve[i].r > 0.15) {
        if (!best || curve[i].r > best.r + 0.05) best = curve[i];
        if (best) break;
      }
    }
    if (!best) {
      const sorted = curve.slice().sort((a, b) => b.r - a.r);
      best = sorted[0] || null;
    }
    return best;
  };

  const cx = ac1d('x');
  const cy = ac1d('y');
  const px = pickPeak(cx);
  const py = pickPeak(cy);
  if (!px || !py || px.r < 0.12 || py.r < 0.12) return { ok: false, reason: 'no-periodicity', px, py };

  // 方向：在 ±20° 内扫描「沿该方向的投影自相关峰高度」，取最尖锐者。
  // 旧的「平移 6 行看峰位移」估计在小角度下分母趋零，实测给出 26.6° 的荒谬角。
  const testAngle = (theta) => {
    const c = Math.cos(theta), s = Math.sin(theta);
    const diag = Math.hypot(W, H);
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0, s1 = 0, s2 = 0, cnt = 0;
      // 沿方向 theta 采样：把区域拉成 (沿向, 横向) 两轴
      const nAlong = Math.floor(diag);
      for (let n = 0; n < nAlong; n += 2) {
        for (let m = -Math.floor(diag / 2); m < Math.floor(diag / 2); m += 2) {
          const ax = Math.round(m * -s + n * c + W / 2);
          const ay = Math.round(m * c + n * s + H / 2);
          const bx = Math.round(ax + lag * c);
          const by = Math.round(ay + lag * s);
          if (ax < 0 || ay < 0 || bx < 0 || by < 0 || ax >= W || ay >= H || bx >= W || by >= H) continue;
          const u = L[ay * W + ax], v = L[by * W + bx];
          sum += u * v; s1 += u * u; s2 += v * v; cnt++;
        }
      }
      const r = cnt && s1 && s2 ? sum / Math.sqrt(s1 * s2) : 0;
      if (r > best) best = r;
    }
    return best;
  };
  let bestAngle = 0, bestScore = -1;
  const scan = [];
  for (let deg = -20; deg <= 20; deg += 1) {
    const th = (deg * Math.PI) / 180;
    const sc = testAngle(th);
    scan.push({ deg, score: +sc.toFixed(4) });
    if (sc > bestScore) { bestScore = sc; bestAngle = th; }
  }
  const angleRad = bestAngle;

  return {
    ok: true,
    pitchU: +px.lag.toFixed(2),
    pitchV: +py.lag.toFixed(2),
    peakContrast: { x: +px.r.toFixed(3), y: +py.r.toFixed(3) },
    angleRad,
    angleDeg: +(angleRad * 180 / Math.PI).toFixed(3),
    u: { x: Math.cos(angleRad), y: Math.sin(angleRad) },
    v: { x: -Math.sin(angleRad), y: Math.cos(angleRad) },
    curves: { x: cx.map((c) => +c.r.toFixed(3)), y: cy.map((c) => +c.r.toFixed(3)) },
    lags: cx.map((c) => c.lag),
  };
}

/**
 * 把「观测到的凸点中心」吸附到由 (origin,U,V) 定义的格点上，返回残差。
 * 用于校验自相关得到的格距/角度是否与真实凸点位置一致。
 */
export function latticeResiduals(observed, { origin, U, V }) {
  const det = U.x * V.y - U.y * V.x;
  if (Math.abs(det) < 1e-9) return { ok: false, reason: 'degenerate-basis' };
  const rows = observed.map((p) => {
    const dx = p.x - origin.x, dy = p.y - origin.y;
    const i = Math.round((dx * V.y - dy * V.x) / det);
    const j = Math.round((U.x * dy - U.y * dx) / det);
    const fx = origin.x + i * U.x + j * V.x;
    const fy = origin.y + i * U.y + j * V.y;
    return { i, j, observed: { x: p.x, y: p.y }, snapped: { x: +fx.toFixed(2), y: +fy.toFixed(2) }, residualPx: +Math.hypot(fx - p.x, fy - p.y).toFixed(2) };
  });
  const rms = Math.sqrt(rows.reduce((a, r) => a + r.residualPx ** 2, 0) / Math.max(1, rows.length));
  return { ok: true, rows, rmsPx: +rms.toFixed(2), maxPx: +Math.max(...rows.map((r) => r.residualPx)).toFixed(2) };
}

/**
 * 把一组近格点拟合到二维**格点阵列**（整数索引 × 两个基向量）——逐点检测路径用。
 *
 * 做法：先用最近邻间距的中位数估一个初始间距，再以「最小邻近点方向」为 u 轴，
 * 把每个点投到 u/perp 两个方向取整得索引，最后用最小二乘解
 *   p ≈ origin + i·U + j·V
 * 迭代两轮（用上一轮的 U/V 重算索引），输出残差。
 *
 * @returns {{ok:boolean, reason?:string, origin:{x,y}|null, U:{x,y}, V:{x,y},
 *            pitchU:number, pitchV:number, angleRad:number, count:number,
 *            rmsPx:number, maxPx:number, residualPerPoint:Array}}
 */
export function fitLattice(points, opts = {}) {
  const pts = (points || []).filter((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y));
  if (pts.length < 4) return { ok: false, reason: 'too-few-points', count: pts.length, residualPerPoint: [] };

  // 1) 最近邻间距中位数
  const nn = [];
  for (const a of pts) {
    let best = Infinity;
    for (const b of pts) {
      if (a === b) continue;
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      if (d < best) best = d;
    }
    if (Number.isFinite(best)) nn.push(best);
  }
  nn.sort((x, y) => x - y);
  const pitch0 = nn.length ? nn[Math.floor(nn.length / 2)] : 0;
  if (!(pitch0 > 2)) return { ok: false, reason: 'degenerate-pitch', count: pts.length, residualPerPoint: [] };

  // 2) 初始 u 轴：所有「距离≈pitch0」的邻对的平均方向（mod 180°）
  let ux = 1, uy = 0;
  {
    let sumX = 0, sumY = 0, n = 0;
    for (const a of pts) {
      for (const b of pts) {
        if (a === b) continue;
        const dx = b.x - a.x, dy = b.y - a.y;
        const d = Math.hypot(dx, dy);
        if (Math.abs(d - pitch0) > pitch0 * 0.25) continue;
        // 归一到 0..180°（同一条边只算一次方向）
        let ang = Math.atan2(dy, dx);
        if (ang < 0) ang += Math.PI;
        sumX += Math.cos(2 * ang); sumY += Math.sin(2 * ang); n++;
      }
    }
    if (n) {
      const ang = 0.5 * Math.atan2(sumY, sumX);
      ux = Math.cos(ang); uy = Math.sin(ang);
    }
  }

  let U = { x: ux * pitch0, y: uy * pitch0 };
  let V = { x: -uy * pitch0, y: ux * pitch0 };
  let origin = { x: pts[0].x, y: pts[0].y };
  let rms = Infinity;
  let residualPerPoint = [];

  for (let iter = 0; iter < 4; iter++) {
    // 3) 取整索引：解 [[Ux,Vx],[Uy,Vy]]·[i,j]^T = p - origin
    const det = U.x * V.y - U.y * V.x;
    if (Math.abs(det) < 1e-6) return { ok: false, reason: 'degenerate-basis', count: pts.length, residualPerPoint: [] };
    const idx = pts.map((p) => {
      const dx = p.x - origin.x, dy = p.y - origin.y;
      const i = (dx * V.y - dy * V.x) / det;
      const j = (U.x * dy - U.y * dx) / det;
      return { p, i: Math.round(i), j: Math.round(j) };
    });
    // 4) 最小二乘重解 origin/U/V（i、j 固定）
    //    模型：p = origin + i·U + j·V，对 4 个未知量线性求解（x/y 独立）
    const n = idx.length;
    if (n < 4) return { ok: false, reason: 'too-few-after-index', count: n, residualPerPoint: [] };
    const solve = (vals) => {
      // 正规方程：A·[ox,Ux,Vx]^T = b
      let S = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
      let b = [0, 0, 0];
      for (let k = 0; k < n; k++) {
        const f = [1, idx[k].i, idx[k].j];
        for (let a = 0; a < 3; a++) {
          for (let c = 0; c < 3; c++) S[a][c] += f[a] * f[c];
          b[a] += f[a] * vals[k];
        }
      }
      // 3×3 求逆（克拉默）
      const d = S[0][0] * (S[1][1] * S[2][2] - S[1][2] * S[2][1])
        - S[0][1] * (S[1][0] * S[2][2] - S[1][2] * S[2][0])
        + S[0][2] * (S[1][0] * S[2][1] - S[1][1] * S[2][0]);
      if (Math.abs(d) < 1e-9) return null;
      const inv = (m) => [
        [(m[1][1] * m[2][2] - m[1][2] * m[2][1]) / d, (m[0][2] * m[2][1] - m[0][1] * m[2][2]) / d, (m[0][1] * m[1][2] - m[0][2] * m[1][1]) / d],
        [(m[1][2] * m[2][0] - m[1][0] * m[2][2]) / d, (m[0][0] * m[2][2] - m[0][2] * m[2][0]) / d, (m[0][2] * m[1][0] - m[0][0] * m[1][2]) / d],
        [(m[1][0] * m[2][1] - m[1][1] * m[2][0]) / d, (m[0][1] * m[2][0] - m[0][0] * m[2][1]) / d, (m[0][0] * m[1][1] - m[0][1] * m[1][0]) / d],
      ];
      const M = inv(S);
      return [
        M[0][0] * b[0] + M[0][1] * b[1] + M[0][2] * b[2],
        M[1][0] * b[0] + M[1][1] * b[1] + M[1][2] * b[2],
        M[2][0] * b[0] + M[2][1] * b[1] + M[2][2] * b[2],
      ];
    };
    const sx = solve(idx.map((q) => q.p.x));
    const sy = solve(idx.map((q) => q.p.y));
    if (!sx || !sy) return { ok: false, reason: 'singular-normal-equations', count: n, residualPerPoint: [] };
    origin = { x: sx[0], y: sy[0] };
    U = { x: sx[1], y: sy[1] };
    V = { x: sx[2], y: sy[2] };
    // 5) 残差
    residualPerPoint = idx.map((q) => {
      const px = origin.x + q.i * U.x + q.j * V.x;
      const py = origin.y + q.i * U.y + q.j * V.y;
      return {
        i: q.i, j: q.j,
        observed: { x: +q.p.x.toFixed(2), y: +q.p.y.toFixed(2) },
        fitted: { x: +px.toFixed(2), y: +py.toFixed(2) },
        residualPx: +Math.hypot(px - q.p.x, py - q.p.y).toFixed(2),
      };
    });
    rms = Math.sqrt(residualPerPoint.reduce((a, q) => a + q.residualPx ** 2, 0) / residualPerPoint.length);
    // 交换 U/V 使 U 是较长的一条（机身长轴方向通常与 U 对齐）
  }
  const pitchU = Math.hypot(U.x, U.y);
  const pitchV = Math.hypot(V.x, V.y);
  return {
    ok: true,
    origin,
    U, V,
    pitchU: +pitchU.toFixed(3),
    pitchV: +pitchV.toFixed(3),
    angleRad: +Math.atan2(U.y, U.x).toFixed(6),
    angleDeg: +(Math.atan2(U.y, U.x) * 180 / Math.PI).toFixed(3),
    count: residualPerPoint.length,
    rmsPx: +rms.toFixed(2),
    maxPx: +Math.max(...residualPerPoint.map((q) => q.residualPx)).toFixed(2),
    residualPerPoint,
  };
}
