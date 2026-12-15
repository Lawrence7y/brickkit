/**
 * @fileoverview 通用离线实拍前景增强（auto-foreground）的**特征与颜色模型层**。
 *
 * 为什么单独一个文件：这一层只做「把像素变成可比较的数」——Lab 特征、梯度、采样区、
 * 确定性的 k-means 聚类与 GMM 代价。它不认识掩膜、不写盘、不做标签决策，因此可以
 * 单独被测试（同一组像素同一 seed 必须给出逐位相同的簇中心）。
 *
 * 三条边界（与 auto-foreground.js / auto-foreground-region.js 的约定）：
 *   1) **只用原图与粗主体框**：本层不接收任何人工轮廓、渲染参考、模型几何或外部掩膜；
 *      照片清单里除 `subject`（归一化粗框）以外的字段一律不参与计算。
 *   2) **确定性**：聚类初始化用固定种子的 xorshift，采样用整数步长，不用 Math.random，
 *      所以同一张照片同样的参数在任意机器上得到同样的掩膜（可复核、可回归）。
 *   3) **不猜阈值**：本层只产出连续代价（越小越像该类），二值决策全部留给上层精修，
 *      便于把「为什么这块被判成前景」逐项打印出来。
 */

/** 特征/模型层的版本号。任何改变代价口径的修改都必须 +1（掩膜 method 字段据此回指）。 */
export const AF_MODEL_VERSION = 'af-model/1';

/** Phase 29 策略层的版本号：软证据前景模型 / 证据强度分诊 / 细脊救援的语义变更都必须 +1。 */
export const AF_POLICY_VERSION = 'af-policy-p29/1';

/** Lab 空间的簇方差下限：k-means 偶尔会聚出只剩 1~2 个点的簇，
 *  σ→0 会让代价函数变成 delta 函数（一个像素独占一类），必须抬到地板。 */
export const AF_SIGMA_FLOOR = 3.0;

/** 单光源下整幅照片的 Lab 距离尺度（单位近似 ΔE）：用于把梯度归一化到 0..1。 */
export const AF_EDGE_SCALE = 26;

/** xorshift32：确定性伪随机（Math.random 不可复现，回归测试会漂）。 */
export function createRng(seed) {
  let s = (Number.isFinite(seed) ? Math.abs(Math.trunc(seed)) : 1) >>> 0;
  if (s === 0) s = 0x9e3779b9;
  return function rng() {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/** 等步长采样（确定性）：indices 长度超过 maxSamples 时按整数步长抽稀，保留首尾附近样本。 */
export function strideSample(indices, maxSamples) {
  const n = indices.length;
  if (!Number.isFinite(maxSamples) || maxSamples <= 0 || n <= maxSamples) return indices;
  const step = Math.ceil(n / maxSamples);
  const out = [];
  for (let i = 0; i < n; i += step) out.push(indices[i]);
  return out;
}

/**
 * 把清单里的粗主体框换算成工作分辨率下的整数矩形。
 *
 * 契约：`subject` 是归一化 [x, y, w, h]（左上角原点），来自照片清单，语义是「模型大致在这块里」，
 * 不保证贴边精确。返回的 code 让上层如实报告「这份掩膜在什么前提下算出来的」：
 *   ok / missing（清单没给 subject）/ invalid-rect（给了但不是合法四元组）/ rect-too-small（< 8×8 px）/
 *   full-frame（框等于整幅）。
 * 上层对 missing/full-frame 不会报错，而是改用画面边框做背景种子并把可信度降级——「整幅都是主体」
 * 在照片清单里是合法输入（局部特写照常这么标），只是它不携带位置信息。
 */
export function rectFromSubject(subject, w, h) {
  const full = { x0: 0, y0: 0, x1: w - 1, y1: h - 1 };
  if (subject == null) {
    return { rect: full, code: 'missing', reason: '照片清单没有给 coarse subject（缺省按整幅处理，位置先验失效，可信度降级）' };
  }
  const arr = Array.isArray(subject) ? subject : null;
  if (!arr || arr.length < 4 || !arr.slice(0, 4).every(Number.isFinite)) {
    return { rect: full, code: 'invalid-rect', reason: 'subject 不是合法的归一化 [x,y,w,h]（缺省按整幅处理，可信度降级）' };
  }
  const [rx, ry, rw, rh] = arr;
  if (rw <= 0 || rh <= 0) {
    return { rect: full, code: 'invalid-rect', reason: 'subject 的宽或高不是正数（缺省按整幅处理，可信度降级）' };
  }
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const x0 = clamp(Math.round(rx * w), 0, w - 1);
  const y0 = clamp(Math.round(ry * h), 0, h - 1);
  const x1 = clamp(Math.round((rx + rw) * w) - 1, 0, w - 1);
  const y1 = clamp(Math.round((ry + rh) * h) - 1, 0, h - 1);
  const rect = { x0: Math.min(x0, x1), y0: Math.min(y0, y1), x1: Math.max(x0, x1), y1: Math.max(y0, y1) };
  if (rect.x1 - rect.x0 < 7 || rect.y1 - rect.y0 < 7) {
    return { rect: full, code: 'rect-too-small', reason: 'subject 换算到工作分辨率后不足 8×8 px（缺省按整幅处理，可信度降级）' };
  }
  const covers = (rect.x1 - rect.x0 + 1) * (rect.y1 - rect.y0 + 1) >= w * h * 0.995;
  if (covers) {
    return { rect, code: 'full-frame', reason: 'subject 覆盖整幅（框外没有背景环带）：背景种子只能用画面边框，位置先验失效，可信度降级' };
  }
  return { rect, code: 'ok', reason: null };
}

/**
 * 依据主体框构造三个采样区（Uint8Array 掩码，1 = 属于该区）：
 *   ring   —— 主体框**外**一圈（宽度 = 框短边 × ringRatio，夹在 [4, 60] px）。
 *             这是「模型旁边的背景」：桌面、桌布、键盘、纸面。背景颜色模型只从这里学。
 *   core   —— 主体框中心收缩 coreInset 后的区域。前景颜色模型只从这里学
 *             （离开中心太近的框边会切到背景，把背景色学成前景色）。
 *   border —— 画面最外一圈（borderBand 比例）。用于兜底背景种子与「是否被裁切」的判据。
 *
 * full-frame 时 ring 退化为 border —— 此时没有任何"框外"像素可用，只能假设画面四边是背景；
 * 该假设是否成立由上层用环形区域的稳定性指标检验，并在不可信时如实降级。
 */
export function buildSeedRegions({
  w, h, rect, ringRatio = 0.12, ringMax = 60, coreInset = 0.25, borderBand = 0.02,
}) {
  const n = w * h;
  const body = rect.x1 - rect.x0 + 1;
  const bd = rect.y1 - rect.y0 + 1;
  const ringW = Math.max(4, Math.min(ringMax, Math.round(Math.min(body, bd) * ringRatio)));
  const ring = new Uint8Array(n);
  const bx = Math.max(1, Math.round(w * borderBand));
  const by = Math.max(1, Math.round(h * borderBand));
  const border = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    const edgeY = y < by || y >= h - by;
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (edgeY || x < bx || x >= w - bx) border[i] = 1;
      const outside = x < rect.x0 || x > rect.x1 || y < rect.y0 || y > rect.y1;
      if (outside && x >= rect.x0 - ringW && x <= rect.x1 + ringW && y >= rect.y0 - ringW && y <= rect.y1 + ringW) ring[i] = 1;
    }
  }
  let ringCount = 0;
  for (let i = 0; i < n; i++) ringCount += ring[i];
  if (ringCount < Math.max(64, Math.round(n * 0.01))) {
    // 环带几乎没有（框贴满画面）：退回画面边框，并由上层标注 'ring-fallback'
    ring.set(border);
    ringCount = 0;
    for (let i = 0; i < n; i++) ringCount += ring[i];
  }
  const core = new Uint8Array(n);
  const ix = Math.round((rect.x1 - rect.x0) * coreInset);
  const iy = Math.round((rect.y1 - rect.y0) * coreInset);
  const cx0 = rect.x0 + ix, cx1 = rect.x1 - ix, cy0 = rect.y0 + iy, cy1 = rect.y1 - iy;
  let coreCount = 0;
  for (let y = cy0; y <= cy1; y++) {
    for (let x = cx0; x <= cx1; x++) { core[y * w + x] = 1; coreCount++; }
  }
  let borderCount = 0;
  for (let i = 0; i < n; i++) borderCount += border[i];
  return { ring, core, border, ringWidth: ringW, ringCount, coreCount, borderCount };
}

/** 收集采样区里所有像素下标（采样区本身用掩码表示，避免重复存大数组）。 */
export function indicesOf(region, n) {
  const out = [];
  for (let i = 0; i < n; i++) if (region[i]) out.push(i);
  return out;
}

/**
 * 确定性 k-means++（Lab 三通道）。
 *
 * 返回 `{ k, centers, sigmas, weights }`：
 *   centers[c*3..] 簇中心（Lab），sigmas[c] 簇内均方根半径（≥ AF_SIGMA_FLOOR），
 *   weights[c] 该簇占样本比例。空簇会被丢弃（k 可能小于请求值）。
 * 这套返回结构直接供 `gmmCostMap` 使用：cost(x) = min_c [ d²/(2σ_c²) − ln w_c ]。
 */
export function clusterLab(lab, indices, k, { seed = 7, iterations = 12, maxSamples = 48000 } = {}) {
  const samples = strideSample(indices, maxSamples);
  if (!samples.length) return { k: 0, centers: new Float64Array(0), sigmas: new Float64Array(0), weights: new Float64Array(0) };
  const K = Math.max(1, Math.min(Math.round(k) || 1, samples.length));
  const rng = createRng(seed);
  const centers = [];
  // ---- k-means++ 初始化 ----
  const first = samples[Math.min(samples.length - 1, Math.floor(rng() * samples.length))];
  centers.push([lab[first * 3], lab[first * 3 + 1], lab[first * 3 + 2]]);
  const best = new Float64Array(samples.length).fill(Infinity);
  while (centers.length < K) {
    let total = 0;
    for (let s = 0; s < samples.length; s++) {
      const i = samples[s];
      const dl = lab[i * 3] - centers[centers.length - 1][0];
      const da = lab[i * 3 + 1] - centers[centers.length - 1][1];
      const db = lab[i * 3 + 2] - centers[centers.length - 1][2];
      const d2 = dl * dl + da * da + db * db;
      if (d2 < best[s]) best[s] = d2;
      total += best[s];
    }
    if (!(total > 1e-9)) {   // 样本全都重合：剩下的簇无从初始化，直接停止
      break;
    }
    let pick = -1;
    let acc = 0;
    const r = rng() * total;
    for (let s = 0; s < samples.length; s++) { acc += best[s]; if (acc >= r) { pick = s; break; } }
    if (pick < 0) pick = samples.length - 1;
    const pi = samples[pick];
    centers.push([lab[pi * 3], lab[pi * 3 + 1], lab[pi * 3 + 2]]);
  }
  const K2 = centers.length;
  const assign = new Int32Array(samples.length).fill(-1);
  for (let it = 0; it < iterations; it++) {
    // ---- 分配 ----
    let moved = 0;
    for (let s = 0; s < samples.length; s++) {
      const i = samples[s];
      let bi = 0, bd = Infinity;
      for (let c = 0; c < K2; c++) {
        const dl = lab[i * 3] - centers[c][0];
        const da = lab[i * 3 + 1] - centers[c][1];
        const db = lab[i * 3 + 2] - centers[c][2];
        const d = dl * dl + da * da + db * db;
        if (d < bd) { bd = d; bi = c; }
      }
      if (assign[s] !== bi) { assign[s] = bi; moved++; }
    }
    // ---- 更新 ----
    const sum = Array.from({ length: K2 }, () => [0, 0, 0, 0]);
    for (let s = 0; s < samples.length; s++) {
      const i = samples[s], c = assign[s];
      sum[c][0] += lab[i * 3]; sum[c][1] += lab[i * 3 + 1]; sum[c][2] += lab[i * 3 + 2]; sum[c][3]++;
    }
    for (let c = 0; c < K2; c++) {
      if (sum[c][3] === 0) continue;
      centers[c][0] = sum[c][0] / sum[c][3];
      centers[c][1] = sum[c][1] / sum[c][3];
      centers[c][2] = sum[c][2] / sum[c][3];
    }
    if (moved === 0) break;
  }
  // ---- 紧凑化：丢掉空簇，统计簇内半径与权重 ----
  const kept = [];
  const sq = Array.from({ length: K2 }, () => 0);
  const cnt = new Array(K2).fill(0);
  for (let s = 0; s < samples.length; s++) {
    const i = samples[s], c = assign[s];
    const dl = lab[i * 3] - centers[c][0];
    const da = lab[i * 3 + 1] - centers[c][1];
    const db = lab[i * 3 + 2] - centers[c][2];
    sq[c] += dl * dl + da * da + db * db;
    cnt[c]++;
  }
  for (let c = 0; c < K2; c++) {
    if (!cnt[c]) continue;
    kept.push({
      c: centers[c],
      sigma: Math.max(AF_SIGMA_FLOOR, Math.sqrt(sq[c] / cnt[c])),
      weight: cnt[c] / samples.length,
    });
  }
  const out = {
    k: kept.length,
    centers: new Float64Array(kept.length * 3),
    sigmas: new Float64Array(kept.length),
    weights: new Float64Array(kept.length),
  };
  for (let c = 0; c < kept.length; c++) {
    out.centers[c * 3] = kept[c].c[0];
    out.centers[c * 3 + 1] = kept[c].c[1];
    out.centers[c * 3 + 2] = kept[c].c[2];
    out.sigmas[c] = kept[c].sigma;
    out.weights[c] = Math.max(1e-4, kept[c].weight);
  }
  return out;
}

/** 逐像素 GMM 代价图：cost[i] = min_c [ Δ²/(2σ_c²) − ln w_c ]（越小越像该模型）。
 *  `opts.biasExtra`（可选，长度 = model.k）会加到对应簇的代价上：Phase 29 用它给
 *  「颜色上几乎等于背景」的前景簇一个可调的软惩罚，替代「按绝对阈值整簇丢弃」。 */
export function gmmCostMapWithBias(lab, n, model, out = null) {
  const bias = model && model.biasExtra;
  if (!bias || !model.k) return gmmCostMap(lab, n, model, out);
  const dst = out || new Float32Array(n);
  const cx = model.centers, sg = model.sigmas, wt = model.weights;
  const K = model.k;
  const inv = new Float64Array(K);
  const base = new Float64Array(K);
  for (let c = 0; c < K; c++) {
    inv[c] = 1 / (2 * sg[c] * sg[c]);
    base[c] = -Math.log(wt[c]) + (bias[c] || 0);
  }
  for (let i = 0; i < n; i++) {
    const L = lab[i * 3], A = lab[i * 3 + 1], B = lab[i * 3 + 2];
    let best = Infinity;
    for (let c = 0; c < K; c++) {
      const dl = L - cx[c * 3], da = A - cx[c * 3 + 1], db = B - cx[c * 3 + 2];
      const cost = (dl * dl + da * da + db * db) * inv[c] + base[c];
      if (cost < best) best = cost;
    }
    dst[i] = best;
  }
  return dst;
}

/** 逐像素 GMM 代价图：cost[i] = min_c [ Δ²/(2σ_c²) − ln w_c ]（越小越像该模型）。 */
export function gmmCostMap(lab, n, model, out = null) {
  const dst = out || new Float32Array(n);
  const K = model && model.k ? model.k : 0;
  if (!K) { dst.fill(1e6); return dst; }
  const cx = model.centers, sg = model.sigmas, wt = model.weights;
  const inv = new Float64Array(K);
  const bias = new Float64Array(K);
  for (let c = 0; c < K; c++) {
    inv[c] = 1 / (2 * sg[c] * sg[c]);
    bias[c] = -Math.log(wt[c]);
  }
  for (let i = 0; i < n; i++) {
    const L = lab[i * 3], A = lab[i * 3 + 1], B = lab[i * 3 + 2];
    let best = Infinity;
    for (let c = 0; c < K; c++) {
      const dl = L - cx[c * 3], da = A - cx[c * 3 + 1], db = B - cx[c * 3 + 2];
      const cost = (dl * dl + da * da + db * db) * inv[c] + bias[c];
      if (cost < best) best = cost;
    }
    dst[i] = best;
  }
  return dst;
}

/** Lab 梯度图：每像素取水平/垂直 Lab 差中较大者（0..∞，AF_EDGE_SCALE 约等于"一眼可见的边界"）。 */
export function labGradient(lab, w, h) {
  const n = w * h;
  const g = new Float32Array(n);
  const dist = (i, j) => {
    const dl = lab[i * 3] - lab[j * 3], da = lab[i * 3 + 1] - lab[j * 3 + 1], db = lab[i * 3 + 2] - lab[j * 3 + 2];
    return Math.sqrt(dl * dl + da * da + db * db);
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      let m = 0;
      if (x > 0) m = Math.max(m, dist(i, i - 1));
      if (y > 0) m = Math.max(m, dist(i, i - w));
      g[i] = m;
    }
  }
  return g;
}

/**
 * 最小最大屏障（minimax barrier）：从背景种子出发，**恰好只需要跨过多强的边缘**才能到达某像素。
 *
 * d[i] = min over paths( ring → i ) of max( 沿途梯度 )。
 * 这就是"空间连通"的定量形式，也是对付"模型浅色件 vs 浅色桌面"的关键信号：
 *   · 桌面上的像素只经过平滑区域 → d 很小（几 ΔE）；
 *   · 模型内部的像素无论颜色多像桌面，都得先跨过模型轮廓上那条阴影/色差边 → d 明显更大。
 * 与「累加最短路径」相比，minimax 不会被"路径越长代价越大"污染（沿桌面走 300 像素不会累加成大值），
 * 因此尺度无关，不需要按图像尺寸调参。
 *
 * 实现：Prim/最小生成树式的最大堆优先队列（惰性删除），单次 512 高工作图约 100~150 ms。
 *
 * ## 精度铁律（历史 bug，勿回退）
 * `dist` 与堆**必须同为 Float64**。曾经 `dist` 是 Float32Array、堆是 Float64Array：
 * 把一个 Float64 值写进 Float32 会就近舍入，回读时 `dv > dist[i]` 可能误判成"堆里是旧的大值"
 * 而直接 `continue`——该节点于是永不扩展，可达像素被留成 Infinity（实测 `[0,74.3234559,0]`
 * 的三像素样例会丢掉末点）。反过来在零代价边上游走时，Float32 相对误差（值大时远大于 1e-6）
 * 会让 `nd < dist[j] - 1e-6` 反复成立，造成同一节点无穷重复入队。
 * 因此：**统一 Float64 存储 + 严格递减判据（默认 tol=0）+ settled 位图 + 出队/入队双上限**。
 * settled 位图同时保证每个像素最多扩展一次（第一次出队即最终值，Dijkstra 的单调性）。
 *
 * @param {Float32Array|Float64Array} gradient 每像素边界高度（Lab ΔE 量级）
 * @param {number} w @param {number} h
 * @param {Uint8Array} seeds 种子掩膜（1 = 种子，屏障为 0）
 * @param {{guard?: object, maxPops?: number, heapCapacity?: number, relaxTol?: number}} [opts]
 *   `guard` 会被填入 `{ pops, pushes, capped, overflow, peak }`：capped/overflow 为真时说明撞上了
 *   有界保护（返回值不完整，调用方应把这些像素当作"不可达"处理）。默认上限 `8n+64` 次出队、
 *   `4n+8` 容量，正常图远达不到；它们只是防止算法退化成死循环，而不是调参手段。
 * @returns {Float64Array} 每像素屏障高度（与种子同区为 0，不可达为 Infinity）
 */
export function minimaxBarrier(gradient, w, h, seeds, opts = {}) {
  if (!(Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0)) {
    throw new Error('minimaxBarrier：宽高必须为正整数');
  }
  const n = w * h;
  if (!gradient || gradient.length < n) throw new Error(`minimaxBarrier：gradient 长度不足 ${n}`);
  if (!seeds || seeds.length < n) throw new Error(`minimaxBarrier：seeds 长度不足 ${n}`);
  const cap = Number.isFinite(opts.heapCapacity) ? Math.max(16, Math.floor(opts.heapCapacity)) : 4 * n + 8;
  const maxPops = Number.isFinite(opts.maxPops) ? Math.max(1, Math.floor(opts.maxPops)) : 8 * n + 64;
  const relaxTol = Number.isFinite(opts.relaxTol) ? Math.max(0, opts.relaxTol) : 0;
  const dist = new Float64Array(n).fill(Infinity);
  const settled = new Uint8Array(n);
  const heapV = new Float64Array(cap);
  const heapI = new Int32Array(cap);
  let size = 0;
  let pushes = 0;
  let pops = 0;
  let peak = 0;
  let overflow = false;                       // 堆容量撞顶：入队失败
  let capped = false;                         // 出队次数撞顶：有界保护
  const push = (i, v) => {
    if (size >= cap) return false;
    pushes++;
    let k = size++;
    if (size > peak) peak = size;
    heapV[k] = v; heapI[k] = i;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (heapV[p] <= heapV[k]) break;
      const tv = heapV[p], ti = heapI[p];
      heapV[p] = heapV[k]; heapI[p] = heapI[k];
      heapV[k] = tv; heapI[k] = ti;
      k = p;
    }
    return true;
  };
  const pop = () => {
    const topV = heapV[0], topI = heapI[0];
    size--;
    if (size > 0) {
      heapV[0] = heapV[size]; heapI[0] = heapI[size];
      let k = 0;
      for (;;) {
        const l = 2 * k + 1, r = l + 1;
        let m = k;
        if (l < size && heapV[l] < heapV[m]) m = l;
        if (r < size && heapV[r] < heapV[m]) m = r;
        if (m === k) break;
        const tv = heapV[m], ti = heapI[m];
        heapV[m] = heapV[k]; heapI[m] = heapI[k];
        heapV[k] = tv; heapI[k] = ti;
        k = m;
      }
    }
    return [topV, topI];
  };
  for (let i = 0; i < n; i++) if (seeds[i]) { dist[i] = 0; if (!push(i, 0)) { overflow = true; break; } }
  if (!overflow) {
    while (size > 0) {
      if (pops >= maxPops) { capped = true; break; }
      const [dv, i] = pop();
      pops++;
      if (settled[i]) continue;              // 同一像素重复入队：第一次出队即最终值
      if (dv > dist[i]) continue;            // 惰性删除：堆里可能有旧的更大值（Float64 下比较是精确的）
      settled[i] = 1;
      const x = i % w;
      const y = (i - x) / w;
      // 进入邻居 j 的代价 = max(当前屏障, 跨到 j 的梯度)
      if (x > 0) { const j = i - 1; const nd = Math.max(dv, gradient[j]); if (nd < dist[j] - relaxTol) { dist[j] = nd; if (!push(j, nd)) { overflow = true; break; } } }
      if (x < w - 1) { const j = i + 1; const nd = Math.max(dv, gradient[j]); if (nd < dist[j] - relaxTol) { dist[j] = nd; if (!push(j, nd)) { overflow = true; break; } } }
      if (y > 0) { const j = i - w; const nd = Math.max(dv, gradient[j]); if (nd < dist[j] - relaxTol) { dist[j] = nd; if (!push(j, nd)) { overflow = true; break; } } }
      if (y < h - 1) { const j = i + w; const nd = Math.max(dv, gradient[j]); if (nd < dist[j] - relaxTol) { dist[j] = nd; if (!push(j, nd)) { overflow = true; break; } } }
    }
  }
  if (opts.guard && typeof opts.guard === 'object') {
    opts.guard.pops = pops;
    opts.guard.pushes = pushes;
    opts.guard.peak = peak;
    opts.guard.capped = capped;
    opts.guard.overflow = overflow;
  }
  return dist;
}

/**
 * Otsu 阈值（两类间方差最大）：把屏障图分成"与背景只隔一层薄边界"和"被真实轮廓隔开"两族。
 * 自适应而非死阈值——不同光照/背景复杂度下，"一眼看得见的边缘"对应的 ΔE 并不相同。
 * 输入先截断到 maxValue 以防个别极值把直方图撑散。
 */
export function otsuThreshold(values, { bins = 64, maxValue = 40 } = {}) {
  if (!values.length) return maxValue / 4;
  const hist = new Float64Array(bins);
  let count = 0;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    const b = Math.min(bins - 1, Math.max(0, Math.floor((v / maxValue) * bins)));
    hist[b]++; count++;
  }
  if (!count) return maxValue / 4;
  let sum = 0;
  for (let b = 0; b < bins; b++) sum += b * hist[b];
  let sumB = 0, wB = 0, best = 0, bestVar = -1;
  for (let t = 0; t < bins; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = count - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > bestVar) { bestVar = between; best = t; }
  }
  return ((best + 1) / bins) * maxValue;
}

/** 用当前标签重估模型采样：只取标签为某类、且落在允许区内的像素。
 *  这是"迭代精修"的输入来源——GrabCut 式的两三轮重估能显著纠正第一轮的颜色混淆。 */
export function relabelSamples(labels, w, h, cls, { inside = null, outside = null, stride = 1, limit = 60000 } = {}) {
  const n = w * h;
  const out = [];
  const step = Math.max(1, Math.round(stride));
  for (let i = 0; i < n; i += step) {
    if ((labels[i] ? 1 : 0) !== cls) continue;
    if (inside && !inside[i]) continue;
    if (outside && outside[i]) continue;
    out.push(i);
    if (out.length >= limit) break;
  }
  return out;
}

export default {
  AF_MODEL_VERSION, AF_POLICY_VERSION, AF_SIGMA_FLOOR, AF_EDGE_SCALE,
  createRng, strideSample, rectFromSubject, buildSeedRegions, indicesOf,
  clusterLab, gmmCostMap, gmmCostMapWithBias, labGradient, minimaxBarrier, otsuThreshold, relabelSamples,
  medianOf, quantileOf, bgDeviationMap, clusterBackgroundDevs, dominantClusterIndex, softForegroundModel,
};

// ─────────────────────────── Phase 29：软证据前景模型 ───────────────────────────

/** 中位数（不修改输入；空数组返回 NaN，不伪装 0）。 */
export function medianOf(values) {
  if (!values || !values.length) return NaN;
  const a = [...values].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

/** 分位数（p ∈ [0,1]，最近序号取样；空数组返回 NaN）。 */
export function quantileOf(values, p) {
  if (!values || !values.length) return NaN;
  const a = [...values].sort((x, y) => x - y);
  const i = Math.min(a.length - 1, Math.max(0, Math.floor(a.length * p)));
  return a[i];
}

/**
 * 逐像素「离最近背景簇中心的 Lab 距离」图。
 *
 * 它回答的是一个与 GMM 代价不同的问题：**这个像素的颜色本身是不是背景色**。
 * GMM 代价里含 `−ln w`：背景簇权重被摊薄后，即使颜色完全等于背景也会得到 2~3 的能量；
 * 而 `devPx` 只看颜色差，所以适合用来做「颜色闸门」（例如：孔洞像素的 devPx≈0，
 * 它不该因为落在粗框中心就被框中心先验判成前景）。
 */
export function bgDeviationMap(lab, n, bgModel) {
  const dst = new Float32Array(n);
  const K = bgModel && bgModel.k ? bgModel.k : 0;
  if (!K) { dst.fill(Infinity); return dst; }
  for (let i = 0; i < n; i++) {
    const L = lab[i * 3], A = lab[i * 3 + 1], B = lab[i * 3 + 2];
    let best = Infinity;
    for (let c = 0; c < K; c++) {
      const dl = L - bgModel.centers[c * 3];
      const da = A - bgModel.centers[c * 3 + 1];
      const db = B - bgModel.centers[c * 3 + 2];
      const d = dl * dl + da * da + db * db;
      if (d < best) best = d;
    }
    dst[i] = Math.sqrt(best);
  }
  return dst;
}

/** 每个前景簇到「最近背景簇中心」的 Lab 距离（与 dropBackgroundLikeClusters 同口径）。 */
export function clusterBackgroundDevs(fgModel, bgModel) {
  const out = new Float64Array(fgModel && fgModel.k ? fgModel.k : 0);
  for (let c = 0; c < out.length; c++) {
    let best = Infinity;
    for (let b = 0; b < (bgModel && bgModel.k ? bgModel.k : 0); b++) {
      const dl = fgModel.centers[c * 3] - bgModel.centers[b * 3];
      const da = fgModel.centers[c * 3 + 1] - bgModel.centers[b * 3 + 1];
      const db = fgModel.centers[c * 3 + 2] - bgModel.centers[b * 3 + 2];
      const d = dl * dl + da * da + db * db;
      if (d < best) best = d;
    }
    // 背景模型为空：前景簇无从比较，返回 Infinity 而不是 0（0 会被误读成「完全等于背景」）
    out[c] = bgModel && bgModel.k ? Math.sqrt(best) : Infinity;
  }
  return out;
}

/** 权重最大的前景簇下标（空模型返回 -1，不返回 0 假装有簇）。 */
export function dominantClusterIndex(fgModel) {
  if (!fgModel || !fgModel.k) return -1;
  let best = 0;
  for (let c = 1; c < fgModel.k; c++) if (fgModel.weights[c] > fgModel.weights[best]) best = c;
  return best;
}

/**
 * Phase 29 软证据前景模型：**不用绝对颜色阈值整簇丢弃**，改为按「离背景色多近」给逐簇偏置惩罚。
 *
 * 为什么要换掉旧的 `dropBackgroundLikeClusters`：它的 `minSep = 7`（Lab 单位）是一个**绝对阈值**，
 * 隐含假设「零件至少比背景差 7 ΔE」。白底浅色件（ΔE 3~8）、浅灰件压阴影（ΔE ~1~4）恰好活在这条线以下，
 * 于是**零件自己的主导颜色簇被整簇丢掉**，只剩深色小配件当"前景"——实测 white-light 夹具
 * 掩膜只剩深色锚点（IoU 0.061）却仍报置信度 1.0。
 *
 * 软模型保留所有占比 ≥ `minWeight` 的簇，并按
 *   `penalty_c = penScale · exp(−(dev_c / devScale)²)`，`devScale = max(2, devScaleK × median(dev))`
 * 给偏置：颜色越接近背景，代价越会被抬到与背景代价同一量级，于是**由空间证据（屏障 + 框中心先验）
 * 而不是一个绝对色差阈值**来决定这些簇的像素归属。
 *
 * @param {object} fgModel clusterLab 的结果
 * @param {object} bgModel 背景模型
 * @param {{penScale?:number, devScaleK?:number, minWeight?:number}} [opts]
 * @returns {{model: object|null, devs: Float64Array, dominantDev: number, devScale: number, kept: number}}
 */
export function softForegroundModel(fgModel, bgModel, { penScale = 2.0, devScaleK = 0.6, minWeight = 0.015 } = {}) {
  const empty = { model: null, devs: new Float64Array(0), dominantDev: 0, devScale: 2, kept: 0 };
  if (!fgModel || !fgModel.k) return empty;
  const devs = clusterBackgroundDevs(fgModel, bgModel);
  const dom = dominantClusterIndex(fgModel);
  const dominantDev = dom >= 0 && Number.isFinite(devs[dom]) ? devs[dom] : 0;
  const finite = Array.from(devs).filter((d) => Number.isFinite(d));
  const devScale = Math.max(2, devScaleK * (finite.length ? medianOf(finite) : 0));
  const keep = [];
  for (let c = 0; c < fgModel.k; c++) if (fgModel.weights[c] >= minWeight) keep.push(c);
  if (!keep.length) return { ...empty, devs, dominantDev, devScale };
  const model = {
    k: keep.length,
    centers: new Float64Array(keep.length * 3),
    sigmas: new Float64Array(keep.length),
    weights: new Float64Array(keep.length),
    biasExtra: new Float64Array(keep.length),
  };
  let wsum = 0;
  for (const c of keep) wsum += fgModel.weights[c];
  keep.forEach((c, j) => {
    model.centers[j * 3] = fgModel.centers[c * 3];
    model.centers[j * 3 + 1] = fgModel.centers[c * 3 + 1];
    model.centers[j * 3 + 2] = fgModel.centers[c * 3 + 2];
    model.sigmas[j] = fgModel.sigmas[c];
    model.weights[j] = fgModel.weights[c] / wsum;
    const r = Number.isFinite(devs[c]) ? devs[c] / devScale : 1e6;
    model.biasExtra[j] = penScale * Math.exp(-r * r);
  });
  return { model, devs, dominantDev, devScale, kept: keep.length };
}
